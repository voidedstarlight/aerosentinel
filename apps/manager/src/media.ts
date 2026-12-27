import { createHash, randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { MqttClient } from "mqtt";
import { z } from "zod";
import { authenticateStation } from "./ground";
import { db, identifier, deviceId, commandSchema, streamFps } from "./store";

export const groundPath = identifier.parse(process.env.GROUND_STREAM_ID ?? "fpv");
const secret = () => randomBytes(32).toString("hex");
const now = () => Math.floor(Date.now() / 1000);

export function mediaAccess(app: FastifyInstance, broker: MqttClient) {
  type Viewer = { fps: z.infer<typeof streamFps>; expires: number };
  const leases = new Map<string, { token: string; expires: number; viewers: Map<string, Viewer> }>();
  const grants = new Map<string, { path: string; expires: number }>();
  const cleanup = setInterval(() => {
    for (const [path, lease] of leases)
      if (lease.expires <= now()) leases.delete(path);
    for (const [key, grant] of grants)
      if (grant.expires <= now()) grants.delete(key);
  }, 30000);
  app.addHook("onClose", async () => { clearInterval(cleanup); });

  // Overlapping viewer renewals share one publisher.
  app.post("/api/streams/:device/:source", async (req, res) => {
    const { device, source } = z.object({ device: deviceId, source: identifier }).parse(req.params);
    const { viewer, fps } = z.strictObject({
      viewer: identifier.default("legacy"),
      fps: streamFps.default(0.2),
    }).parse(req.body ?? {});
    const { rowCount } = await db.query(
      `SELECT 1 FROM nodes WHERE enabled AND device_id=$1 AND last_seen>now()-interval '90 seconds'
       AND sources @> $2::jsonb`,
      [device, JSON.stringify([{ name: source, streamable: true, status: "ready" }])],
    );
    if (!rowCount || !broker.connected)
      return res.code(503).send({ error: "Source unavailable" });
    const path = createHash("sha256").update(device + "/" + source).digest("hex");
    if (path === groundPath) return res.code(409).send({ error: "Reserved stream" });
    const current = leases.get(path);
    const timestamp = now();
    const active = current && current.expires > timestamp ? current : undefined;
    const token = active?.token ?? secret();
    const expires = timestamp + 30;
    const viewers = active?.viewers ?? new Map<string, Viewer>();
    viewers.set(viewer, { fps, expires });
    let rate = fps;
    for (const [id, request] of viewers) {
      if (request.expires <= timestamp) viewers.delete(id);
      else if (request.fps > rate) rate = request.fps;
    }
    leases.set(path, { token, expires, viewers });
    broker.publish("aerosentinel/sensors/" + device + "/commands",
      JSON.stringify(commandSchema.parse({ type: "stream", source, path, token, expires, fps: rate })),
      { qos: 1, retain: false, properties: { messageExpiryInterval: 30 } });
    return { path };
  });

  app.get("/api/internal/media-viewer", async (req, res) => {
    const uri = String(req.headers["x-original-uri"] ?? "");
    const path = /^\/media\/view\/([a-zA-Z0-9_-]{1,64})\//.exec(uri)?.[1];
    if (!path || (path !== groundPath && (leases.get(path)?.expires ?? 0) <= now()))
      return res.code(403).send();
    const key = secret();
    grants.set(key, { path, expires: now() + 10 });
    const credentials = Buffer.from("viewer:" + key).toString("base64");
    return res.header("X-Media-Authorization", "Basic " + credentials).code(204).send();
  });

  app.post("/internal/media-auth", async (req, res) => {
    const parsed = z.object({
      user: z.string(), password: z.string(), path: identifier,
      action: z.enum(["publish", "read"]), protocol: z.literal("webrtc"),
    }).safeParse(req.body);
    if (!parsed.success) return res.code(401).send();
    const { user, password, action, path } = parsed.data;
    const lease = leases.get(path);
    if (action === "read") {
      const grant = grants.get(password);
      if (user === "viewer" && grant?.path === path && grant.expires > now())
        return res.code(204).send();
    } else if (path === groundPath ? await authenticateStation(user, password)
      : user === "source" && lease && lease.expires > now() && password === lease.token) {
      return res.code(204).send();
    }
    return res.code(401).send();
  });
}
