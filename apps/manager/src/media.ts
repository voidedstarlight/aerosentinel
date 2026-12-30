import { createHash, randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { MqttClient } from "mqtt";
import { z } from "zod";
import type { WebSocket } from "ws";
import { checkOrigin, registerSocket, sessionViewer } from "./notifications";
import { authenticateStation } from "./ground";
import { db, identifier, deviceId, commandSchema, streamFps } from "./store";

export const groundPath = identifier.parse(process.env.GROUND_STREAM_ID ?? "fpv");
export const recorderKey = randomBytes(32).toString("hex");
const loiterPath = groundPath === "loiter" ? "loiter-camera" : "loiter";
const secret = () => randomBytes(32).toString("hex");
const now = () => Math.floor(Date.now() / 1000);

export function mediaAccess(app: FastifyInstance, broker: MqttClient, connected: (station: string) => boolean) {
  type Viewer = {
    fps: z.infer<typeof streamFps>;
    expires: number;
    socket?: WebSocket;
    lastSlot?: number;
  };
  type Lease = {
    token: string;
    expires: number;
    viewers: Map<string, Viewer>;
    rate: number;
    latest?: { data: Buffer; time: number };
  };
  const leases = new Map<string, Lease>();
  const grants = new Map<string, { path: string; expires: number }>();
  const loiterViewers = new Map<string, { fps: number; expires: number }>();
  let wifiUntil = 0;
  let companionIp: string | null = null;
  let publishKey = "";
  function loiterRate() {
    let rate = 0;
    for (const [id, request] of loiterViewers) {
      if (request.expires <= now()) loiterViewers.delete(id);
      else rate = Math.max(rate, request.fps);
    }
    return rate;
  }

  async function missionActive() {
    const { rowCount } = await db.query(
      "SELECT 1 FROM missions WHERE state NOT IN ('failed','landed','verified','preview','cancelled') LIMIT 1",
    );
    if (rowCount) loiterViewers.clear();
    return !!rowCount;
  }

  async function loiterAvailable() {
    return wifiUntil > now() && loiterRate() > 0 && !(await missionActive());
  }

  // Only the WiFi-connected recorder polls. Keep its enrollment secret out of MediaMTX.
  app.post("/api/companion/preview", async (req, res) => {
    const password = /^Bearer ([a-f0-9]{64})$/.exec(req.headers.authorization ?? "")?.[1];
    if (!password) return res.code(403).send();
    const { rowCount } = await db.query(
      "SELECT 1 FROM companion_access WHERE password_hash=$1",
      [createHash("sha256").update(password).digest("hex")],
    );
    if (!rowCount) return res.code(403).send();
    if (await missionActive()) {
      wifiUntil = 0;
      return { fps: 0 };
    }
    if (wifiUntil <= now()) publishKey = secret();
    companionIp = req.ip;
    wifiUntil = now() + 5;
    return { path: loiterPath, fps: loiterRate(), token: publishKey };
  });

  app.post("/api/drone/loiter", async (req, res) => {
    const { viewer, fps } = z.strictObject({ viewer: identifier, fps: streamFps }).parse(req.body);
    if (wifiUntil <= now() || await missionActive()) return res.code(503).send({ error: "Loiter camera offline" });
    loiterViewers.set(viewer, { fps, expires: now() + 30 });
    return { path: loiterPath, fps: loiterRate() };
  });

  const cleanup = setInterval(() => {
    loiterRate();
    for (const [path, lease] of leases) {
      for (const [id, viewer] of lease.viewers) {
        if (viewer.expires <= now()) {
          viewer.socket?.close();
          lease.viewers.delete(id);
        }
      }
      if (lease.expires <= now()) leases.delete(path);
    }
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
      `SELECT 1 FROM nodes WHERE enabled AND device_id=$1 AND health_until>now()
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
    if (current && !active)
      for (const old of current.viewers.values()) old.socket?.close();
    const token = active?.token ?? secret();
    const expires = timestamp + 30;
    const viewers = active?.viewers ?? new Map<string, Viewer>();
    const previous = viewers.get(viewer);
    viewers.set(viewer, {
      fps, expires, socket: previous?.socket,
      lastSlot: previous?.fps === fps ? previous.lastSlot : undefined,
    });
    let rate = fps;
    for (const [id, request] of viewers) {
      if (request.expires <= timestamp) {
        request.socket?.close();
        viewers.delete(id);
      } else if (request.fps > rate) rate = request.fps;
    }
    leases.set(path, { token, expires, viewers, rate, latest: active?.latest });
    broker.publish("aerosentinel/sensors/" + device + "/commands",
      JSON.stringify(commandSchema.parse({ type: "stream", source, path, token, expires, fps: rate })),
      { qos: 1, retain: false, properties: { messageExpiryInterval: 30 } });
    return { path };
  });

  app.get("/api/streams/:path/:viewer/socket", {
    websocket: true, preValidation: checkOrigin,
  }, (socket, req) => {
    const { path, viewer } = req.params as { path: string; viewer: string };
    const lease = leases.get(path);
    const request = lease?.viewers.get(viewer);
    if (!request || request.expires <= now()) return socket.close(1008);
    registerSocket(socket, sessionViewer(req), req.sessionExpires!);
    request.socket?.close();
    request.socket = socket;
    request.lastSlot = undefined;
    if (lease?.latest && Date.now() - lease.latest.time < 5000)
      socket.send(lease.latest.data);
  });

  app.addContentTypeParser("image/jpeg", { parseAs: "buffer", bodyLimit: 1024 * 1024 },
    (_req, body, done) => done(null, body));
  app.post("/preview/:path", async (req, res) => {
    const { path } = req.params as { path: string };
    const lease = leases.get(path);
    if (!lease || lease.expires <= now() ||
        req.headers.authorization !== "Bearer " + lease.token)
      return res.code(401).send();
    const data = req.body;
    if (!Buffer.isBuffer(data) || data.length < 4 ||
        data.readUInt16BE(0) !== 0xffd8 || data.readUInt16BE(data.length - 2) !== 0xffd9)
      return res.code(400).send();
    const ms = Date.now();
    lease.latest = { data, time: ms };
    for (const viewer of lease.viewers.values()) {
      const socket = viewer.socket;
      if (!socket || socket.readyState !== socket.OPEN || socket.bufferedAmount ||
          viewer.expires <= now()) continue;
      const slot = Math.floor(ms * viewer.fps / 1000);
      if (viewer.fps < lease.rate && viewer.lastSlot === slot) continue;
      socket.send(data);
      viewer.lastSlot = slot;
    }
    return res.code(204).send();
  });

  app.get("/api/internal/media-viewer", async (req, res) => {
    const uri = String(req.headers["x-original-uri"] ?? "");
    const path = /^\/media\/view\/([a-zA-Z0-9_-]{1,64})\//.exec(uri)?.[1];
    if (!path || (path === loiterPath ? !(await loiterAvailable())
      : path !== groundPath && (leases.get(path)?.expires ?? 0) <= now()))
      return res.code(403).send();
    const key = secret();
    grants.set(key, { path, expires: now() + 10 });
    const credentials = Buffer.from("viewer:" + key).toString("base64");
    return res.header("X-Media-Authorization", "Basic " + credentials).code(204).send();
  });

  app.post("/internal/media-auth", async (req, res) => {
    const parsed = z.object({
      user: z.string(), password: z.string(), path: identifier,
      action: z.enum(["publish", "read"]), protocol: z.enum(["webrtc", "rtsp"]),
    }).safeParse(req.body);
    if (!parsed.success) return res.code(401).send();
    const { user, password, action, path } = parsed.data;
    if (parsed.data.protocol === "rtsp") {
      if (action === "read" && path === groundPath && user === "recorder" && password === recorderKey)
        return res.code(204).send();
      return res.code(401).send();
    }
    const lease = leases.get(path);
    if (action === "read") {
      const grant = grants.get(password);
      if (user === "viewer" && grant?.path === path && grant.expires > now() &&
          (path !== loiterPath || await loiterAvailable()))
        return res.code(204).send();
    } else if (path === groundPath ? await authenticateStation(user, password) && connected(user)
      : path === loiterPath ? user === "companion" && password === publishKey && await loiterAvailable()
      : user === "source" && lease && lease.expires > now() && password === lease.token) {
      return res.code(204).send();
    }
    return res.code(401).send();
  });
  return () => wifiUntil > now() ? companionIp : null;
}
