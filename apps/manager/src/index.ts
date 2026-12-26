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
  subscribe,
  updates,
  deviceId,
  nodeSchema,
  identifier,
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
        "/api/enroll",
        "/api/ground-enroll",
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
  app.route({
    method: ["PUT", "POST"],
    url: "/api/nodes",
    handler: async (req, res) => {
      if (req.user.role === "reviewer")
        return res.code(403).send({ error: "Maintenance access required" });
      const node = nodeSchema
        .extend({
          longitude: z.number().min(-180).max(180).optional(),
          latitude: z.number().min(-90).max(90).optional(),
        })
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
    const edit = nodeSchema
      .pick({ device_id: true, zone_id: true })
      .partial()
      .strict()
      .parse(req.body);
    await devices.change(device, edit);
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
  const feeds = new Map<
    string,
    { socket: WebSocket; status: FeedStatus; updatedAt: string }
  >();
  async function dashboard(user: User) {
    const nodes = await db.query(
      "SELECT device_id,zone_id,sources,host(ip) ip,last_seen,pending,enabled,enrolled_at,token_expires FROM nodes ORDER BY device_id",
    );
    const cases =
      await db.query(`SELECT i.id, i.event_id, i.observation, i.status, i.received_at,
      COALESCE(i.device_id, 'Deleted sensor') AS device_id,
      (SELECT json_agg(json_build_object('asset_id',asset_id,'state',state)) FROM assets WHERE incident_id=i.id) assets,
      (SELECT json_agg(r ORDER BY r.id DESC) FROM revisions r WHERE incident_id=i.id) history
      FROM incidents i ORDER BY id DESC LIMIT 100`);
    const groundStations =
      user.role !== "reviewer"
        ? (
            await db.query(
              `SELECT station_id, password_hash IS NOT NULL AS enrolled, enrollment_expires
           FROM ground_stations ORDER BY station_id`,
            )
          ).rows
        : [];
    return {
      groundStations,
      user,
      feeds: [...feeds.entries()].map(([station, { status, updatedAt }]) => ({
        station,
        status,
        updatedAt,
      })),
      connected: broker.connected,
      groundPath,
      nodes: nodes.rows,
      cases: cases.rows,
    };
  }
  app.get("/api/sensors", async () => {
    const { rows } = await db.query(`
      SELECT device_id, zone_id, host(ip) AS ip, longitude, latitude, enabled, enrolled_at, system_info, sources,
        COALESCE(last_seen > now() - interval '90 seconds', false) AS recent,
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
             i.observation->>'observed_at' AS observed_at,
             i.observation->>'zone_id' AS zone_id,
             i.observation->>'rule_revision' AS rule_revision,
             i.observation->>'type' AS type,
             i.observation->'data'->'temperature_c' AS temperature,
             (SELECT count(*)::integer FROM assets WHERE incident_id=i.id) AS artifacts
      FROM incidents i
      WHERE i.observation->>'mock' IS DISTINCT FROM 'true'
        AND ($1::text IS NULL OR i.device_id = $1)
      ORDER BY i.id DESC`, [device ?? null]);
    return rows;
  });
  app.get("/api/dashboard", (req) => dashboard(req.user));

  const viewers = new Map<WebSocket, () => void>();
  async function sendDashboard(socket: WebSocket, session: string) {
    try {
      const { rows } = await db.query(
        `SELECT username,role,admin FROM sessions JOIN users USING(username)
         WHERE digest=$1 AND expires>now()`,
        [session],
      );
      if (!rows.length) {
        socket.close(1008, "Sign in required");
      } else {
        const snapshot = await dashboard(rows[0]);
        if (socket.readyState !== socket.OPEN) return;
        if (socket.bufferedAmount >= 1048576) {
          socket.terminate();
          return;
        }
        socket.send(JSON.stringify(snapshot));
      }
    } catch (error) {
      app.log.error(error);
      socket.close(1011, "Dashboard unavailable");
    }
  }
  function broadcast() {
    for (const refresh of viewers.values()) refresh();
  }
  updates.on("change", broadcast);
  for (const event of ["connect", "close"] as const)
    broker.on(event, () => updates.emit("change"));
  app.addHook("onResponse", async (req, res) => {
    if (
      req.method !== "GET" &&
      req.url.startsWith("/api/") &&
      res.statusCode < 300
    ) {
      if (req.routeOptions.url === "/api/ground-stations/:station/revoke") {
        const { station } = req.params as { station: string };
        feeds.get("station-" + station)?.socket.close(1008, "Station revoked");
      }
      updates.emit("change");
    }
  });
  app.get(
    "/api/dashboard/socket",
    {
      websocket: true,
      preValidation: async (req, res) => {
        if (req.headers.origin !== "https://" + req.headers.host)
          return res.code(403).send();
      },
    },
    (socket, req) => {
      const session = digest(req.cookies.session);
      let queued = false;
      let sending = false;
      async function refresh() {
        queued = true;
        if (sending) return;
        sending = true;
        while (queued && socket.readyState === socket.OPEN) {
          queued = false;
          await sendDashboard(socket, session);
        }
        sending = false;
      }
      viewers.set(socket, refresh);
      const expiry = setTimeout(
        () => socket.close(1008, "Sign in required"),
        Math.max(0, (req.sessionExpires?.getTime() ?? 0) - Date.now()),
      );
      socket.on("close", () => {
        clearTimeout(expiry);
        viewers.delete(socket);
      });
      socket.on("error", () => socket.terminate());
      void refresh();
    },
  );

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
        req.user = { username: user, role: "reviewer", admin: false };
      },
    },
    (socket, req) => {
      const station = req.user.username;
      const previous = feeds.get(station);
      if (previous) previous.socket.close(1000, "Replaced");
      const entry = {
        socket,
        status: "off" as FeedStatus,
        updatedAt: new Date().toISOString(),
      };
      feeds.set(station, entry);
      let timeout: ReturnType<typeof setTimeout>;
      const arm = () => {
        clearTimeout(timeout);
        timeout = setTimeout(() => socket.terminate(), 45_000);
        timeout.unref();
      };
      arm();
      updates.emit("change");
      socket.on("message", (payload) => {
        let message: unknown;
        try {
          message = JSON.parse(payload.toString());
        } catch {
          return socket.close(1008, "Invalid feed report");
        }
        const report = z
          .object({
            status: z.enum(["off", "starting", "live", "interrupted"]),
          })
          .safeParse(message);
        if (!report.success) return socket.close(1008, "Invalid feed report");
        arm();
        if (entry.status === report.data.status) return;
        entry.status = report.data.status;
        entry.updatedAt = new Date().toISOString();
        updates.emit("change");
      });
      socket.on("error", () => socket.terminate());
      socket.on("close", () => {
        clearTimeout(timeout);
        if (feeds.get(station) !== entry) return;
        feeds.delete(station);
        updates.emit("change");
      });
    },
  );
  const heartbeat = setInterval(() => {
    for (const socket of viewers.keys())
      if (socket.readyState === socket.OPEN) socket.ping();
  }, 20_000);
  heartbeat.unref();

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
    return {};
  });
  mediaAccess(app, broker);
  groundAccess(app, pin, groundPath);
  await app.listen({ host: "0.0.0.0", port: 1831 });
}
start().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
