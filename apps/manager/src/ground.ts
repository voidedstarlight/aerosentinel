import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { db, identifier } from "./store";

const secret = () => randomBytes(32).toString("hex");
const digest = (value: string) => createHash("sha256").update(value).digest();
const hash = (value: string) => digest(value).toString("hex");
const tokenSchema = z.string().regex(/^[a-f0-9]{64}$/);

function matches(password: string, expected?: string) {
  return !!expected && timingSafeEqual(digest(password), digest(expected));
}

export function groundAccess(app: FastifyInstance, pin: string) {
  app.post("/api/ground-stations", async (req, res) => {
    if (!req.user.admin)
      return res.code(403).send({ error: "Administrator required" });
    const { station_id } = z.object({ station_id: identifier }).parse(req.body);
    const token = secret();
    const { rows } = await db.query(
      `INSERT INTO ground_stations(station_id, enrollment_hash, enrollment_expires)
       VALUES($1, $2, now() + interval '15 minutes')
       ON CONFLICT(station_id) DO UPDATE SET enrollment_hash=excluded.enrollment_hash,
         enrollment_expires=excluded.enrollment_expires
       RETURNING enrollment_expires`,
      [station_id, hash(token)],
    );
    return { bundle: pin + "." + token, expires: rows[0].enrollment_expires };
  });

  app.post("/api/ground-stations/:station/revoke", async (req, res) => {
    if (!req.user.admin)
      return res.code(403).send({ error: "Administrator required" });
    const { station } = z.object({ station: identifier }).parse(req.params);
    const { rowCount } = await db.query(
      `UPDATE ground_stations SET password_hash=NULL,
       enrollment_hash=NULL, enrollment_expires=NULL WHERE station_id=$1`,
      [station],
    );
    if (!rowCount) return res.code(404).send({ error: "Unknown ground station" });
    return {};
  });

  app.post(
    "/api/ground-enroll",
    { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } },
    async (req, res) => {
      const { token } = z.object({ token: tokenSchema }).parse(req.body);
      const password = secret();
      const { rows } = await db.query(
        `UPDATE ground_stations SET password_hash=$2,
         enrollment_hash=NULL, enrollment_expires=NULL
         WHERE enrollment_hash=$1 AND enrollment_expires>now()
         RETURNING station_id`,
        [hash(token), hash(password)],
      );
      if (!rows.length)
        return res.code(403).send({ error: "Invalid or expired enrollment code" });
      return { username: "station-" + rows[0].station_id, password };
    },
  );

  // Called by MediaMTX over the private Docker network.
  app.post("/internal/media-auth", async (req, res) => {
    const result = z.object({
      user: z.string(),
      password: z.string(),
      action: z.enum(["publish", "read"]),
      path: z.literal("fpv"),
      protocol: z.literal("webrtc"),
    }).safeParse(req.body);
    if (!result.success) return res.code(401).send();
    const { user, password, action } = result.data;
    if (action === "read" && user === "staff-viewer" &&
        matches(password, process.env.MEDIA_VIEW_PASSWORD)) return res.code(204).send();
    if (action === "publish") {
      if (user === "ground-station" &&
          matches(password, process.env.MEDIA_PUBLISH_PASSWORD)) return res.code(204).send();
      const station = identifier.safeParse(user.slice("station-".length));
      if (user.startsWith("station-") && station.success && tokenSchema.safeParse(password).success) {
        const { rowCount } = await db.query(
          "SELECT 1 FROM ground_stations WHERE station_id=$1 AND password_hash=$2",
          [station.data, hash(password)],
        );
        if (rowCount) return res.code(204).send();
      }
    }
    return res.code(401).send();
  });
}
