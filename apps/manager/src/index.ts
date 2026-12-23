import { readFileSync } from "node:fs";
import { deviceAccess } from "./devices";
import { groundAccess } from "./ground";
import Fastify from "fastify";
import cookie from "@fastify/cookie";
import rateLimit from "@fastify/rate-limit";
import serve from "@fastify/static";
import { randomBytes, createHash, X509Certificate } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { db, initialize, subscribe, deviceId, nodeSchema, identifier } from "./store";

type User = { username: string; admin: boolean };
declare module "fastify" {
  interface FastifyRequest {
    user: User;
  }
}
const digest = (key = "") => createHash("sha256").update(key).digest("hex");
const credentials = z.object({
  username: identifier,
  password: z
    .string()
    .min(12)
    .refine((s) => Buffer.byteLength(s) <= 72 && !s.includes("\0")),
});
async function addUser(data: unknown, admin = false) {
  const { username, password } = credentials.parse(data);
  return db.query(
    `INSERT INTO users VALUES ($1,crypt($2,gen_salt('bf',12)),$3) ON CONFLICT DO NOTHING`,
    [username, password, admin],
  );
}

async function start() {
  await initialize();
  await db.query("CREATE EXTENSION IF NOT EXISTS pgcrypto");
  if (!(await db.query("SELECT 1 FROM users WHERE admin")).rowCount)
    await addUser(
      {
        username: process.env.ADMIN_USER || "admin",
        password: process.env.ADMIN_PASSWORD,
      },
      true,
    );

  const broker = subscribe();
  const devices = deviceAccess(broker);
  const certDir = process.env.CERT_DIR || "certs";
  const https = {
    cert: readFileSync(join(certDir, "server.crt")),
    key: readFileSync(join(certDir, "server.key")),
  };
  const pin = createHash("sha256")
    .update(
      new X509Certificate(https.cert).publicKey.export({
        type: "spki",
        format: "der",
      }),
    )
    .digest("base64");
  const app = Fastify({
    bodyLimit: 16384,
    https,
    trustProxy: (_address, hop) =>
      process.env.BEHIND_REVERSE_PROXY === "true" && hop === 0,
  });
  await app.register(cookie);
  await app.register(rateLimit, { global: false });
  await app.register(serve, { root: join(__dirname, "public") });
  app.setErrorHandler((err: any, req, res) => {
    if (err instanceof z.ZodError)
      return res
        .code(400)
        .send({ error: "Invalid " + err.issues[0].path.join(".") });
    if (err.code === "23505")
      return res.code(409).send({ error: "IP address already assigned" });
    if (err.statusCode && err.statusCode < 500)
      return res.code(err.statusCode).send({ error: err.message });
    req.log.error(err);
    return res.code(500).send({ error: "Server error" });
  });
  app.addHook("onRequest", async (req, res) => {
    if (!req.routeOptions.url?.startsWith("/api/")) return;
    res.header("Cache-Control", "no-store");
    if (req.method !== "GET" && req.headers["x-aerosentinel"] !== "1")
      return res.code(403).send({ error: "Missing request header" });
    if (["/api/login", "/api/enroll", "/api/ground-enroll"].includes(req.routeOptions.url)) return;
    const { rows } = await db.query(
      `SELECT username,admin FROM sessions JOIN users USING(username)
      WHERE digest=$1 AND expires>now()`,
      [digest(req.cookies.session)],
    );
    if (!rows.length) return res.code(401).send({ error: "Sign in required" });
    req.user = rows[0];
  });
  app.post(
    "/api/login",
    { config: { rateLimit: { max: 12, timeWindow: "1 minute" } } },
    async (req, res) => {
      const { username, password } = credentials.parse(req.body);
      const { rows } = await db.query(
        "SELECT username,admin FROM users WHERE username=$1 AND password_hash=crypt($2,password_hash)",
        [username, password],
      );
      if (!rows.length)
        return res.code(401).send({ error: "Invalid credentials" });
      const key = randomBytes(32).toString("hex");
      await db.query("DELETE FROM sessions WHERE expires<=now()");
      await db.query(
        "INSERT INTO sessions VALUES ($1,$2,now()+interval '8 hours')",
        [digest(key), username],
      );
      res.setCookie("session", key, {
        path: "/",
        httpOnly: true,
        sameSite: "strict",
        secure: process.env.SECURE_COOKIE === "true",
        maxAge: 28800,
      });
      return rows[0];
    },
  );
  app.post("/api/logout", async (req, res) => {
    await db.query("DELETE FROM sessions WHERE digest=$1", [
      digest(req.cookies.session),
    ]);
    res.clearCookie("session", { path: "/" });
    return {};
  });
  app.post("/api/users", async (req, res) => {
    if (!req.user.admin)
      return res.code(403).send({ error: "Administrator required" });
    if (!(await addUser(req.body)).rowCount)
      return res.code(409).send({ error: "Username in use" });
    return {};
  });
  app.get("/mqtt-ca.crt", async (_, res) =>
    res
      .type("application/x-pem-file")
      .send(readFileSync(join(certDir, "ca.crt"))),
  );
  app.post(
    "/api/enroll",
    { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } },
    async (req, res) => {
      const { token } = z
        .object({ token: z.string().regex(/^[a-f0-9]{64}$/) })
        .parse(req.body);
      return {
        ...(await devices.enroll(token)),
        port: Number(process.env.MQTT_PUBLIC_PORT || 8883),
      };
    },
  );
  app.post("/api/nodes/:device/:action", async (req, res) => {
    if (!req.user.admin)
      return res.code(403).send({ error: "Administrator required" });
    const { device, action } = z
      .object({
        device: deviceId,
        action: z.enum(["token", "rotate", "disable"]),
      })
      .parse(req.params);
    const token = await devices.manage(device, action);
    return { token: token && pin + "." + token };
  });
  app.put("/api/nodes", async (req, res) => {
    if (!req.user.admin)
      return res.code(403).send({ error: "Administrator required" });
    const node = nodeSchema.parse(req.body);
    await db.query(
      `INSERT INTO nodes(device_id,zone_id,ip) VALUES ($1,$2,$3)
      ON CONFLICT(device_id) DO UPDATE SET ip=excluded.ip, zone_id=excluded.zone_id`,
      [node.device_id, node.zone_id, node.ip],
    );
    return {};
  });
  app.get("/api/dashboard", async (req) => {
    const nodes = await db.query(
      "SELECT device_id,zone_id,host(ip) ip,last_seen,pending,enabled,enrolled_at,token_expires FROM nodes ORDER BY device_id",
    );
    const cases = await db.query(`SELECT i.*,
      (SELECT json_agg(json_build_object('asset_id',asset_id,'state',state)) FROM assets WHERE incident_id=i.id) assets,
      (SELECT json_agg(r ORDER BY r.id DESC) FROM revisions r WHERE incident_id=i.id) history
      FROM incidents i ORDER BY id DESC LIMIT 100`);
    const groundStations = req.user.admin
      ? (await db.query(
          `SELECT station_id, password_hash IS NOT NULL AS enrolled, enrollment_expires
           FROM ground_stations ORDER BY station_id`,
        )).rows
      : [];
    return {
      groundStations,
      user: req.user,
      connected: broker.connected,
      nodes: nodes.rows,
      cases: cases.rows,
    };
  });
  app.post("/api/incidents/:id", async (req, res) => {
    const { id } = z
      .object({ id: z.coerce.number().int().positive() })
      .parse(req.params);
    const { status, note } = z
      .object({
        status: z.enum(["Acknowledged", "Under review", "Closed"]),
        note: z.string().trim().min(1).max(2000),
      })
      .parse(req.body);
    const result = await db.query(
      `WITH changed AS (
      UPDATE incidents SET status=$1 WHERE id=$2 AND status!='Closed' RETURNING id)
      INSERT INTO revisions(incident_id,username,status,note) SELECT id,$3,$1,$4 FROM changed`,
      [status, id, req.user.username, note],
    );
    if (!result.rowCount)
      return res.code(409).send({ error: "Case closed or unavailable" });
    return {};
  });
  app.get("/api/internal/fpv-viewer", async (_req, res) => {
    const password = process.env.MEDIA_VIEW_PASSWORD;
    if (!password) return res.code(503).send();
    const credentials = Buffer.from("staff-viewer:" + password).toString("base64");
    return res.header("X-FPV-Authorization", "Basic " + credentials).code(204).send();
  });
  groundAccess(app, pin);
  await app.listen({ host: "0.0.0.0", port: 1831 });
}
start().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
