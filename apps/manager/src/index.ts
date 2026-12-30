import { fpvRecorder } from "./fpv";
import { missionOverview, previewStatus, flightStatus, updateFlight, captureStatus, updateCapture } from "./missions";
import { DroneMetrics, companionMetrics, hostMetrics } from "./droneMetrics";
import { recordingRoutes } from "./recordings";
import { incidentRoutes } from "./incidents";
import { broadcast as notify, revoke, watch, checkOrigin, sessionViewer } from "./notifications";
import { readFileSync } from "node:fs";
import { deviceAccess } from "./devices";
import { mediaAccess, groundPath } from "./media";
import { groundAccess, authenticateStation } from "./ground";
import websocket from "@fastify/websocket";
import type { WebSocket } from "ws";
import Fastify from "fastify";
import cookie from "@fastify/cookie";
import rateLimit from "@fastify/rate-limit";
import serve from "@fastify/static";
import { randomBytes, createHash, X509Certificate } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import {
  db,
  initialize,
  recentMetrics,
  metricHistory,
  subscribe,
  deviceId,
  nodeSchema,
  identifier,
  streamFps,
} from "./store";

const roles = z.enum(["administrator", "maintenance", "reviewer"]);
type User = { role: z.infer<typeof roles>; username: string; admin: boolean };
declare module "fastify" {
  interface FastifyRequest {
    user: User;
    sessionExpires?: Date;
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
async function addUser(data: unknown) {
  const { username, password, role } = credentials
    .extend({ role: roles })
    .parse(data);
  return db.query(
    `INSERT INTO users(username,password_hash,admin,role) VALUES ($1,crypt($2,gen_salt('bf',12)),$3,$4) ON CONFLICT DO NOTHING`,
    [username, password, role === "administrator", role],
  );
}

async function start() {
  await initialize();
  await db.query("CREATE EXTENSION IF NOT EXISTS pgcrypto");
  if (!(await db.query("SELECT 1 FROM users WHERE admin")).rowCount)
    await addUser({
      username: process.env.ADMIN_USER || "Administrator",
      role: "administrator",
      password: process.env.ADMIN_PASSWORD,
    });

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
    logger: { level: "error" },
    bodyLimit: 16384,
    https,
    trustProxy: (_address, hop) =>
      process.env.BEHIND_REVERSE_PROXY === "true" && hop === 0,
  });
  await app.register(cookie);
  await app.register(websocket, { options: { maxPayload: 4096 } });
  await app.register(rateLimit, { global: false });
  await app.register(serve, { root: join(__dirname, "public") });
  app.setErrorHandler((err: any, req, res) => {
    if (err instanceof z.ZodError)
      return res
        .code(400)
        .send({ error: "Invalid " + err.issues[0].path.join(".") });
    if (err.constraint === "nodes_pkey")
      return res.code(409).send({ error: "Sensor ID already assigned" });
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
    if (
      [
        "/api/login",
        "/api/recordings",
        "/api/loiter/:mission",
        "/api/enroll",
        "/api/ground-enroll",
        "/api/companion-enroll",
        "/api/companion/preview",
        "/api/loiter/:mission/authorize",
        "/api/ground/socket",
      ].includes(req.routeOptions.url)
    )
      return;
    const { rows } = await db.query(
      `SELECT username,role,admin,expires FROM sessions JOIN users USING(username)
      WHERE digest=$1 AND expires>now()`,
      [digest(req.cookies.session)],
    );
    if (!rows.length) return res.code(401).send({ error: "Sign in required" });
    req.user = {
      username: rows[0].username,
      role: rows[0].role,
      admin: rows[0].admin,
    };
    req.sessionExpires = rows[0].expires;
  });
  app.post(
    "/api/login",
    { config: { rateLimit: { max: 12, timeWindow: "1 minute" } } },
    async (req, res) => {
      const { username, password } = credentials.parse(req.body);
      const { rows } = await db.query(
        "UPDATE users SET last_login=now() WHERE username=$1 AND password_hash=crypt($2,password_hash) RETURNING username,role,admin",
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
  app.get("/api/session", (req) => req.user);
  app.get("/api/manager/ping", async (_, reply) => {
    reply.header("Cache-Control", "no-store");
    return { version: process.env.MANAGER_VERSION || "local" };
  });
  app.get("/api/campus-context", async () => {
    return (await db.query("SELECT context FROM campus_settings")).rows[0];
  });
  app.put("/api/campus-context", async (req, res) => {
    if (req.user.role === "reviewer")
      return res.code(403).send({ error: "Maintenance access required" });
    const { context } = z.strictObject({
      context: z.string().regex(/^[^\0]*$/),
    }).parse(req.body);
    return (await db.query(
      "UPDATE campus_settings SET context=$1 RETURNING context",
      [context],
    )).rows[0];
  });
  app.get("/api/users", async (req) => {
    const fields =
      req.user.role === "reviewer"
        ? "username,role"
        : "username,role,last_login";
    return (await db.query(`SELECT ${fields} FROM users ORDER BY username`))
      .rows;
  });
  app.patch("/api/users/:username", async (req, res) => {
    if (!req.user.admin)
      return res.code(403).send({ error: "Administrator required" });
    const { username } = z.object({ username: identifier }).parse(req.params);
    const { role, password } = z
      .object({ role: roles, password: credentials.shape.password.optional() })
      .parse(req.body);
    if (username === req.user.username && role !== "administrator")
      return res.code(400).send({ error: "Cannot demote yourself" });
    const updated = await db.query(
      `WITH changed AS (
      UPDATE users SET role=$2,admin=($2='administrator'),
      password_hash=coalesce(crypt($3,gen_salt('bf',12)),password_hash)
      WHERE username=$1 RETURNING username
    ), revoked AS (DELETE FROM sessions WHERE username IN (SELECT username FROM changed))
    SELECT username FROM changed`,
      [username, role, password],
    );
    if (!updated.rowCount) return res.code(404).send({ error: "Unknown user" });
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
    if (req.user.role === "reviewer")
      return res.code(403).send({ error: "Maintenance access required" });
    const { device, action } = z
      .object({
        device: deviceId,
        action: z.enum(["token", "rotate", "disable"]),
      })
      .parse(req.params);
    const token = await devices.manage(device, action);
    return { token: token && pin + "." + token };
  });
  const positionSchema = z.object({
    latitude: z.number().min(-90).max(90),
    longitude: z.number().min(-180).max(180),
  });
  app.route({
    method: ["PUT", "POST"],
    url: "/api/nodes",
    handler: async (req, res) => {
      if (req.user.role === "reviewer")
        return res.code(403).send({ error: "Maintenance access required" });
      const node = nodeSchema
        .extend(positionSchema.partial().shape)
        .refine(
          (n) =>
            (n.longitude != null && n.latitude != null) ||
            (req.method === "PUT" && n.longitude == null && n.latitude == null),
          {
            path: ["coordinates"],
          },
        )
        .parse(req.body);
      const token =
        req.method === "POST" ? randomBytes(32).toString("hex") : null;
      const conflict =
        req.method === "POST"
          ? "DO NOTHING"
          : "DO UPDATE SET ip=excluded.ip, zone_id=excluded.zone_id, longitude=COALESCE(excluded.longitude,nodes.longitude), latitude=COALESCE(excluded.latitude,nodes.latitude)";
      const result = await db.query(
        `INSERT INTO nodes(device_id,zone_id,ip,token_hash,token_expires,longitude,latitude)
      VALUES ($1,$2,$3,$4,CASE WHEN $4::text IS NOT NULL THEN now()+interval '15 minutes' END,$5,$6)
      ON CONFLICT(device_id) ${conflict} RETURNING system_info`,
        [
          node.device_id,
          node.zone_id,
          node.ip,
          token && digest(token),
          node.longitude,
          node.latitude,
        ],
      );
      if (!result.rowCount)
        return res.code(409).send({ error: "Sensor already registered" });
      // Recover a retained snapshot published before local device registration.
      if (broker.connected && !result.rows[0].system_info) {
        const topic = "aerosentinel/sensors/" + node.device_id + "/info";
        broker.subscribe(topic, { qos: 1 }, () => broker.unsubscribe(topic));
      }
      return token ? { token: pin + "." + token } : {};
    },
  });
  app.patch("/api/nodes/:device", async (req, res) => {
    if (req.user.role === "reviewer")
      return res.code(403).send({ error: "Maintenance access required" });
    const { device } = z.object({ device: deviceId }).parse(req.params);
    const identity = nodeSchema
      .pick({ device_id: true, zone_id: true })
      .partial()
      .strict();
    const edit = z.union([identity, positionSchema.strict()]).parse(req.body);
    if ("longitude" in edit) {
      const result = await db.query(
        "UPDATE nodes SET longitude=$2, latitude=$3 WHERE device_id=$1",
        [device, edit.longitude, edit.latitude],
      );
      if (!result.rowCount) return res.code(404).send({ error: "Unknown sensor" });
    } else {
      await devices.change(device, edit);
    }
    return {};
  });
  app.delete("/api/nodes/:device", async (req, res) => {
    if (req.user.role !== "administrator")
      return res.code(403).send({ error: "Administrator access required" });
    const { device } = z.object({ device: deviceId }).parse(req.params);
    await devices.change(device, null);
    return {};
  });
  type FeedStatus = "off" | "starting" | "live" | "interrupted";
  const batterySchema = z.object({
    voltageMv: z.number().int().positive().max(14 * 65534).nullish(),
    percent: z.number().int().min(0).max(100).nullable(),
    currentMa: z.number().int().nonnegative().nullable(),
  });
  type Battery = z.infer<typeof batterySchema>;
  const serviceVersion = z.string().min(1).max(128);
  const companionSchema = z.object({ online: z.boolean(), version: serviceVersion.nullable() });
  type Feed = {
    ip: string;
    station: string;
    socket: WebSocket;
    status: FeedStatus;
    updatedAt: string;
    battery: Battery | null;
    position: z.infer<typeof positionSchema> | null;
    groundVersion: string | null;
    companion: z.infer<typeof companionSchema> | null;
    missions?: boolean;
    verifyMission?: boolean;
    previewMission?: "hitl" | "physical";
    preview?: z.infer<typeof previewStatus>;
    telemetryAt: number;
  };
  const droneMetrics = new DroneMetrics();
  let feed: Feed | undefined;
  const requests = new Map<string, { fps: number; expires: number }>();
  let recordingFpv = false;
  const reconcileFpv = fpvRecorder(app, recording => {
    recordingFpv = recording;
    updateRate();
  });
  let currentRate = 0;
  function updateRate() {
    let rate = recordingFpv ? 8 : 0;
    for (const [viewer, request] of requests) {
      if (request.expires <= Date.now()) requests.delete(viewer);
      else rate = Math.max(rate, request.fps);
    }
    if (feed && currentRate !== rate) {
      feed.socket.send(JSON.stringify({ fps: rate }));
      currentRate = rate;
    }
  }
  const expiry = setInterval(updateRate, 1000);
  expiry.unref();
  app.addHook("onClose", async () => clearInterval(expiry));
  app.post("/api/drone/stream", async (req, res) => {
    const { viewer, fps } = z.strictObject({ viewer: identifier, fps: streamFps }).parse(req.body);
    if (!feed) return res.code(503).send({ error: "Ground station offline" });
    requests.set(viewer, { fps, expires: Date.now() + 30000 });
    updateRate();
    return { path: groundPath, fps: currentRate };
  });
  function telemetry() {
    const wifiIp = companionWifi();
    const fresh = feed && Date.now() - feed.telemetryAt < 3500 ? feed : null;
    return {
      battery: feed && Date.now() - feed.telemetryAt < 6000 ? feed.battery : null,
      position: fresh?.position ?? null,
      ground: {
        ip: fresh?.ip ?? null, online: !!fresh, version: fresh?.groundVersion ?? null,
        metrics: fresh ? droneMetrics.current("ground") : null,
      },
      companion: {
        ip: wifiIp, wifi: !!wifiIp, online: fresh?.companion?.online || !!wifiIp, version: fresh?.companion?.version ?? null,
        metrics: fresh?.companion?.online ? droneMetrics.current("companion") : null,
      },
    };
  }
  app.get("/api/drone/metrics/:source", async (req, reply) => {
    const { source } = z.object({ source: z.enum(["companion", "ground"]) }).parse(req.params);
    const { after } = z.object({ after: z.coerce.number().int().nonnegative().optional() }).parse(req.query);
    reply.header("Cache-Control", "no-store");
    return droneMetrics.history(source, after);
  });
  app.get("/api/drone/battery", async () => ({ battery: telemetry().battery }));
  app.get("/api/drone/history", async (_, reply) => {
    reply.header("Cache-Control", "no-store");
    return (await missionOverview(true)).recent;
  });
  app.get("/api/drone/telemetry", async (_, reply) => {
    reply.header("Cache-Control", "no-store");
    const overview = await missionOverview();
    const preview = feed?.preview;
    if (preview && overview.mission?.state === "preview" && preview.mission_id === overview.mission.mission_id)
      overview.mission.preview = preview;
    return {...telemetry(), ...overview};
  });
  async function listGroundStations(user: User) {
    if (user.role === "reviewer") return [];
    const { rows } = await db.query(
      `SELECT station_id, password_hash IS NOT NULL AS enrolled, enrollment_expires
       FROM ground_stations
       WHERE password_hash IS NOT NULL OR enrollment_expires > now()
       ORDER BY station_id`,
    );
    return rows;
  }
  app.get("/api/ground-stations", async (req) => {
    const stations = await listGroundStations(req.user);
    return {
      connected: !!feed,
      registration: (await db.query(`SELECT
        EXISTS(SELECT FROM ground_stations WHERE password_hash IS NOT NULL) AS ground,
        EXISTS(SELECT FROM companion_access WHERE password_hash IS NOT NULL) AS companion`)).rows[0],
      recorder: req.user.role === "reviewer" ? null : (await db.query(
        "SELECT password_hash IS NOT NULL AS enrolled,enrollment_expires FROM companion_access"
      )).rows[0] ?? null,
      stations: stations.map((row) => ({
        ...row,
        online: telemetry().ground.online && feed?.station === "station-" + row.station_id,
      })),
    };
  });
  async function dashboard(user: User) {
    const nodes = await db.query(
      "SELECT device_id,zone_id,sources,host(ip) ip,last_seen,pending,enabled,enrolled_at,token_expires FROM nodes ORDER BY device_id",
    );
    const cases =
      await db.query(`SELECT i.id, i.event_id, i.observation-'upload_hash' AS observation, i.status, i.received_at,
      COALESCE(i.device_id, 'Deleted sensor') AS device_id,
      (SELECT json_agg(json_build_object('asset_id',asset_id,'state',state)) FROM assets WHERE incident_id=i.id) assets,
      (SELECT json_agg(r ORDER BY r.id DESC) FROM revisions r WHERE incident_id=i.id) history
      FROM incidents i ORDER BY id DESC LIMIT 100`);
    const groundStations = await listGroundStations(user);
    return {
      groundStations,
      user,
      feeds: feed ? [{
        station: feed.station, status: feed.status, updatedAt: feed.updatedAt,
      }] : [],
      connected: broker.connected,
      groundPath,
      nodes: nodes.rows,
      cases: cases.rows,
    };
  }
  app.get("/api/updates/socket", { websocket: true, preValidation: checkOrigin },
    (socket, req) => watch(socket, sessionViewer(req), req.sessionExpires!));
  app.get("/api/sensors/:device/metrics", async (req) => {
    const { device } = z.object({ device: deviceId }).parse(req.params);
    const { after } = z.object({
      after: z.coerce.number().int().nonnegative().optional(),
    }).parse(req.query);
    return metricHistory(device, after);
  });
  app.get("/api/sensors", async () => {
    const { rows } = await db.query(`
      SELECT device_id, zone_id, host(ip) AS ip, longitude, latitude, enabled, enrolled_at, system_info, sources,
        COALESCE(health_until > now(), false) AS recent,
        ARRAY(SELECT id FROM incidents i WHERE i.device_id=n.device_id
              AND status <> 'Closed' AND observation->>'mock' IS DISTINCT FROM 'true'
              ORDER BY id DESC) AS incidents
      FROM nodes n ORDER BY device_id`);
    return rows.map(({ recent, ...node }) => {
      const online = node.enabled && broker.connected && recent;
      const sample = recentMetrics(node.device_id).at(-1);
      const metrics =
        online &&
        sample &&
        sample.run_id === node.system_info?.run_id &&
        Date.now() - sample.received < 15000
          ? sample
          : null;
      return { ...node, online, metrics };
    });
  });
  app.get("/api/incidents", async (req) => {
    const { device } = z.object({ device: deviceId.optional() }).parse(req.query);
    const { rows } = await db.query(`
      SELECT i.id, COALESCE(i.device_id, 'Deleted sensor') AS device_id, i.status,
             i.priority,r.assessment #>> '{assessment,assessment_statement}' AS assessment_statement,
             i.observation->>'observed_at' AS observed_at,
             i.observation->>'zone_id' AS zone_id,
             i.observation->>'rule_revision' AS rule_revision,
             i.observation->>'type' AS type,
             i.observation->'data'->'temperature_c' AS temperature,
             (SELECT count(*)::integer FROM assets WHERE incident_id=i.id) AS artifacts
      FROM incidents i LEFT JOIN LATERAL (SELECT assessment FROM incident_reports WHERE incident_id=i.id AND pdf IS NOT NULL ORDER BY version DESC LIMIT 1) r ON true
      WHERE i.observation->>'mock' IS DISTINCT FROM 'true'
        AND ($1::text IS NULL OR EXISTS (SELECT FROM observations WHERE incident_id=i.id AND device_id=$1))
      ORDER BY i.id DESC`, [device ?? null]);
    return rows;
  });
  app.get("/api/dashboard", (req) => dashboard(req.user));

  for (const event of ["connect", "close"] as const)
    broker.on(event, () => notify("sensors", broker.connected ? "Sensor broker connected" : "Sensor broker disconnected"));
  app.addHook("onResponse", async (req, res) => {
    if (
      req.method !== "GET" &&
      req.url.startsWith("/api/") &&
      res.statusCode < 300
    ) {
      const route = req.routeOptions.url;
      if (route === "/api/logout") revoke("session", digest(req.cookies.session));
      if (route === "/api/users/:username")
        revoke("username", (req.params as { username: string }).username);
      if (route === "/api/nodes/:device")
        notify("inventory", req.method === "DELETE" ? "Sensor removed" : "Sensor updated");
      else if (route === "/api/enroll" || route?.startsWith("/api/nodes"))
        notify("sensors", route === "/api/enroll" ? "Sensor enrolled" :
          route === "/api/nodes" && req.method === "POST" ? "Sensor registered" : "Sensor updated");
      if (req.routeOptions.url === "/api/ground-stations/:station/revoke") {
        const { station } = req.params as { station: string };
        if (feed?.station === "station-" + station) feed.socket.close(1008, "Station revoked");
      }
    }
  });
  app.get(
    "/api/ground/socket",
    {
      websocket: true,
      preValidation: async (req, res) => {
        const match = /^Basic ([A-Za-z0-9+/=]+)$/.exec(
          req.headers.authorization ?? "",
        );
        const credentials =
          match &&
          /^([^:]+):(.+)$/.exec(Buffer.from(match[1], "base64").toString());
        if (!credentials) return res.code(401).send();
        const [, user, password] = credentials;
        if (!(await authenticateStation(user, password)))
          return res.code(401).send();
        if (feed) return res.code(409).send({ error: "Ground station already connected" });
        req.user = { username: user, role: "reviewer", admin: false };
      },
    },
    (socket, req) => {
      const station = req.user.username;
      // Two upgrades may pass preValidation before either handler takes the slot.
      if (feed) return socket.close(1008, "Ground station already connected");
      const entry: Feed = {
        ip: req.ip,
        station,
        socket,
        status: "off" as FeedStatus,
        battery: null as Battery | null,
        position: null,
        groundVersion: null,
        companion: null,
        telemetryAt: 0,
        updatedAt: new Date().toISOString(),
      };
      droneMetrics.connect(station);
      feed = entry;
      currentRate = 0;
      updateRate();
      let timeout: ReturnType<typeof setTimeout>;
      const arm = () => {
        clearTimeout(timeout);
        timeout = setTimeout(() => socket.terminate(), 45_000);
        timeout.unref();
      };
      arm();
      socket.on("message", (payload) => {
        const received = Date.now();
        let message: unknown;
        try {
          message = JSON.parse(payload.toString());
        } catch {
          return socket.close(1008, "Invalid feed report");
        }
        const report = z
          .object({
            status: z.enum(["off", "starting", "live", "interrupted"]),
            battery: batterySchema.nullish(),
            position: positionSchema.nullish(),
            missions: z.boolean().optional(),
            verifyMission: z.boolean().optional(),
            previewMission: z.enum(["hitl", "physical"]).optional(),
            preview: previewStatus.optional(),
            flight: flightStatus.optional(),
            capture: captureStatus.optional(),
            groundVersion: serviceVersion.optional(),
            companion: companionSchema.optional(),
            groundMetrics: hostMetrics.optional(),
            companionMetrics: companionMetrics.optional(),
          })
          .safeParse(message);
        if (!report.success) return socket.close(1008, "Invalid feed report");
        arm();
        entry.battery = report.data.battery ?? null;
        entry.position = report.data.position ?? null;
        entry.groundVersion = report.data.groundVersion ?? null;
        entry.companion = report.data.companion ?? null;
        entry.telemetryAt = received;
        entry.missions = report.data.missions;
        entry.verifyMission = report.data.verifyMission;
        entry.previewMission = report.data.previewMission;
        entry.preview = report.data.preview;
        if (report.data.capture) updateCapture(station, report.data.capture).catch(e => app.log.error(e));
        if (report.data.flight)
          updateFlight(station, report.data.flight)
            .then(changed => { if (changed) reconcileFpv(); })
            .catch(e => app.log.error(e));
        droneMetrics.record(report.data.groundMetrics, report.data.companionMetrics, received);
        if (entry.status === report.data.status) return;
        entry.status = report.data.status;
        entry.updatedAt = new Date().toISOString();
      });
      socket.on("error", () => socket.terminate());
      socket.on("close", () => {
        clearTimeout(timeout);
        if (feed === entry) feed = undefined;
      });
    },
  );
  setInterval(() => notify("heartbeat"), 20000).unref();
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
    if (status === "Closed" && req.user.role === "reviewer")
      return res.code(403).send({ error: "Maintenance access required" });
    const result = await db.query(
      `WITH changed AS (
      UPDATE incidents SET status=$1 WHERE id=$2 AND status!='Closed' RETURNING id)
      INSERT INTO revisions(incident_id,username,status,note) SELECT id,$3,$1,$4 FROM changed`,
      [status, id, req.user.username, note],
    );
    if (!result.rowCount)
      return res.code(409).send({ error: "Case closed or unavailable" });
    notify("incidents", "Incident #" + id + " updated", id);
    return {};
  });
  const companionWifi = mediaAccess(app, broker, (station) => feed?.station === station);
  incidentRoutes(app, () => feed?.missions && telemetry().ground.online && feed.socket.readyState===1 ? feed : undefined);
  recordingRoutes(app);
  groundAccess(app, pin, groundPath);
  await app.listen({ host: "0.0.0.0", port: 1831 });
}
start().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
