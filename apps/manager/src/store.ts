import { broadcast, sensorsChanged } from "./notifications";
import { Pool } from "pg";
import { z } from "zod";
import { readFileSync } from "node:fs";
import mqtt from "mqtt";

export const db = new Pool();
db.on("error", (e) => console.error(e.message));
export const identifier = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/);
export const sensorId = z
  .string()
  .regex(/^[a-zA-Z0-9_-](?:[a-zA-Z0-9_ -]{0,62}[a-zA-Z0-9_-])?$/);
export const deviceId = sensorId.refine(
  (id) => !["manager", "incident-manager", "Deleted sensor"].includes(id),
);
export const nodeSchema = z.object({
  device_id: deviceId,
  zone_id: sensorId,
  ip: z.union([z.ipv4(), z.ipv6()]),
});
const ratio = z.number().min(0).max(1);
const boxes = z.array(z.strictObject({
  x: ratio, y: ratio, width: ratio.positive(), height: ratio.positive(),
}).refine(b => b.x + b.width <= 1 + 1e-9 && b.y + b.height <= 1 + 1e-9)).min(1).max(256);
const temperature = z.number().min(-273.15).max(2000);
const observation = z.strictObject({
  schema_version: z.literal(2),
  device_id: sensorId,
  zone_id: sensorId,
  event_id: identifier,
  observed_at: z.iso.datetime({ offset: true }),
  source_id: identifier,
  rule_revision: identifier,
  upload_hash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  asset_ids: z.array(identifier).max(100),
  mock: z.boolean(),
});
export const eventSchema = z.discriminatedUnion("type", [
  observation.extend({
    type: z.literal("thermal.temperature_anomaly"),
    source_type: z.literal("thermal"),
    data: z.strictObject({
      temperature_c: temperature,
      background_c: temperature,
      delta_c: z.number(),
      threshold_c: z.number().positive(),
      bounding_boxes: boxes,
    }),
  }),
  observation.extend({
    type: z.literal("visible.person_detected"),
    source_type: z.literal("visible"),
    data: z.strictObject({
      count: z.int().positive(), confidence: ratio, bounding_boxes: boxes,
    }),
  }),
  observation.extend({
    type: z.literal("visible.large_motion"),
    source_type: z.literal("visible"),
    data: z.strictObject({
      changed_area_ratio: ratio, threshold_ratio: ratio, duration_ms: z.int().nonnegative(),
    }),
  }),
  observation.extend({
    type: z.literal("audio.level_anomaly"),
    source_type: z.literal("audio"),
    data: z.strictObject({
      peak_dbfs: z.number().max(0), background_dbfs: z.number().max(0),
      delta_db: z.number(), duration_ms: z.int().nonnegative(),
    }),
  }),
]);

export const streamFps = z.literal([0.2, 2, 8]);

export const commandSchema = z.strictObject({
  type: z.literal("stream"),
  fps: streamFps.optional(),
  source: identifier,
  path: z.string().regex(/^[a-f0-9]{64}$/),
  token: z.string().regex(/^[a-f0-9]{64}$/),
  expires: z.int().positive(),
});

export const sourceSchema = z.object({
  name: identifier,
  streamable: z.boolean(),
  aspect_ratio: z.number().positive().nullish(),
  status: z.enum(["starting", "ready", "fault"]),
  stream: z.enum(["idle", "starting", "live", "failed"]),
});
export const healthSchema = z.object({
  run_id: z.uuid().optional(),
  device_id: sensorId,
  observed_at: z.iso.datetime(),
  pending: z.number().int().nonnegative(),
  mqtt_connected: z.boolean().optional(),
});
const run = { device_id: sensorId, run_id: z.uuid() };
const bytes = z.int().nonnegative();
export const infoSchema = z.object({
  ...run,
  started_at: z.iso.datetime(),
  version: z.string().min(1).max(128),
  cpu_count: z.int().positive().nullable(),
  memory_total_bytes: bytes,
  sources: z
    .array(
      z.object({
        name: identifier,
        recording_title: z.string().trim().min(1).max(100).nullish(),
        description: z.string().min(1).max(128),
      }),
    )
    .max(64),
});
const load = z.number().nonnegative();
export const metricsSchema = z.object({
  ...run,
  observed_at: z.iso.datetime(),
  sent_at_ms: z.int().nonnegative().optional(),
  temperature_c: z.number().min(-50).max(150).nullish(),
  cpu_percent: z.number().min(0).max(100),
  memory_used_bytes: bytes,
  memory_available_bytes: bytes,
  load_average: z.array(load).length(3),
  host_uptime_seconds: z.int().nonnegative(),
  sources: z.array(sourceSchema).max(64),
});

type Sample = z.infer<typeof metricsSchema> & {
  received: number;
  one_way_ms: number | null;
  clock_skew: boolean;
};
const history = new Map<string, Sample[]>();
const windowMs = 2 * 60 * 60 * 1000;

export function recentMetrics(device: string, now = Date.now()) {
  const samples = history.get(device);
  if (!samples) return [];
  while (samples.length && samples[0].received <= now - windowMs)
    samples.shift();
  if (!samples.length) history.delete(device);
  return samples;
}
export function metricHistory(device: string, after?: number) {
  const end = Date.now();
  const samples = recentMetrics(device, end);
  // A missing cursor means the history expired or was cleared.
  const cursor = samples.findIndex((sample) => sample.received === after);
  return {
    start: end - windowMs,
    end,
    reset: cursor < 0,
    samples: samples.slice(cursor + 1).map(
      ({ received, cpu_percent, memory_used_bytes, load_average, temperature_c, one_way_ms }) => ({
        received, cpu_percent, memory_used_bytes, load_average, temperature_c, one_way_ms,
      }),
    ),
  };
}

setInterval(() => {
  for (const device of history.keys()) recentMetrics(device);
}, 60000).unref();

// A silent device produces no MQTT message when its data goes stale.
const deadlines = new Map<string, NodeJS.Timeout>();
function expire(key: string, delay: number) {
  clearTimeout(deadlines.get(key));
  deadlines.set(key, setTimeout(() => {
    deadlines.delete(key);
    if (key.startsWith("health:")) broadcast("sensors", key.slice(7) + " went offline");
    else sensorsChanged();
  }, delay).unref());
}

export function clearMetrics(device: string) {
  history.delete(device);
  for (const key of ["health:" + device, "metrics:" + device]) {
    clearTimeout(deadlines.get(key));
    deadlines.delete(key);
  }
}

export const acknowledgmentSchema = z.object({
  device_id: sensorId,
  event_id: identifier,
  status: z.literal("accepted"),
});

export async function initialize() {
  await db.query(
    readFileSync(__dirname + "/migrations/001-initial.sql", "utf8"),
  );
  const { rows } = await db.query(
    `SELECT device_id, extract(epoch FROM health_until - now()) * 1000 AS remaining
     FROM nodes WHERE enabled AND health_until > now()`,
  );
  for (const row of rows) expire("health:" + row.device_id, Math.ceil(row.remaining));
}

export async function ingest(topic: string, payload: Buffer, receivedAt = Date.now()) {
  const [, , device, kind] = topic.split("/");
  const body = JSON.parse(payload.toString());
  if (body.device_id !== device) throw Error("Topic mismatch");
  if (kind === "info") {
    const info = infoSchema.parse(body);
    const result = await db.query(
      `UPDATE nodes SET system_info=$2, sources='[]'
       WHERE device_id=$1 AND enabled AND
       (system_info IS NULL OR (system_info->>'started_at')::timestamptz < $3::timestamptz)`,
      [device, info, info.started_at],
    );
    if (result.rowCount) broadcast("sensors", device + " information updated");
    return;
  }
  if (kind === "metrics") {
    const metrics = metricsSchema.parse(body);
    const delay = metrics.sent_at_ms == null ? null : receivedAt - metrics.sent_at_ms;
    // A negative transit time indicates clock skew. Preserve the other metrics.
    const sample: Sample = {
      ...metrics,
      received: receivedAt,
      one_way_ms: delay != null && delay >= 0 ? delay : null,
      clock_skew: delay != null && delay < 0,
    };
    const last = recentMetrics(device).at(-1);
    // Keep the stream authorization state current without writing every sample.
    if (
      last?.run_id !== sample.run_id ||
      JSON.stringify(last.sources) !== JSON.stringify(sample.sources)
    ) {
      const result = await db.query(
        `UPDATE nodes SET sources=$2 WHERE device_id=$1 AND enabled
         AND system_info->>'run_id'=$3`,
        [device, JSON.stringify(sample.sources), sample.run_id],
      );
      if (!result.rowCount) return;
    }
    const samples = recentMetrics(device);
    if ((samples.at(-1)?.received ?? 0) > sample.received) return;
    samples.push(sample);
    if (samples.length > windowMs / 5000) samples.shift();
    history.set(device, samples);
    expire("metrics:" + device, 15000);
    sensorsChanged();
    return;
  }
  if (kind === "health") {
    const health = healthSchema.parse(body);
    const key = "health:" + device;
    if (health.mqtt_connected === false) {
      // A late disconnect from a replaced process must not hide its successor.
      const result = await db.query(
        `UPDATE nodes SET health_until=NULL WHERE device_id=$1 AND enabled
         AND health_until IS NOT NULL AND ($2::text IS NULL OR system_info->>'run_id'=$2)`,
        [device, health.run_id],
      );
      if (result.rowCount) {
        clearTimeout(deadlines.get(key));
        deadlines.delete(key);
        broadcast("sensors", device + " went offline");
      }
      return;
    }
    // Older sensors without a run ID still report every 30 seconds.
    const seconds = health.run_id ? 15 : 90;
    const result = await db.query(
      `UPDATE nodes SET last_seen=now(), pending=$1, health_until=now()+make_interval(secs=>$3)
       WHERE device_id=$2 AND enabled AND ($4::text IS NULL OR system_info->>'run_id'=$4)`,
      [health.pending, device, seconds, health.run_id],
    );
    if (result.rowCount) {
      if (!deadlines.has(key)) broadcast("sensors", device + " came online");
      else sensorsChanged();
      expire(key, seconds * 1000);
    }
    return;
  }
  if (kind !== "events") throw Error("Unknown topic");
  const event = eventSchema.parse(body);
  const result = await db.query("SELECT * FROM accept_observation($1::jsonb,$2)", [event, !!process.env.OPENAI_KEY]);
  if (!result.rowCount)
    throw Error("Unknown node, zone mismatch or conflicting event");
  const { id, created, merged } = result.rows[0];
  if (created && !event.mock)
    broadcast("incidents", (merged ? "Observation merged into #" : "New incident #") + id + " from " + device, id);
  return acknowledgmentSchema.parse({
    device_id: device,
    event_id: event.event_id,
    status: "accepted",
  });
}

export function subscribe() {
  const cert = (file: string) =>
    readFileSync((process.env.CERT_DIR || "certs") + "/" + file);
  const client = mqtt.connect({
    protocol: "mqtts",
    host: process.env.MQTT_HOST || "broker",
    port: Number(process.env.MQTT_PORT || 8883),
    protocolVersion: 5,
    clientId: "incident-manager",
    ca: cert("ca.crt"),
    username: "manager",
    password: process.env.MQTT_PASSWORD,
    queueQoSZero: false,
    reconnectPeriod: 5000,
  });
  client.on("error", (e) => console.error("Broker:", e.message));
  client.on("connect", () =>
    client.subscribe(
      [
        "$CONTROL/dynamic-security/v1/response",
        "aerosentinel/sensors/+/events",
        "aerosentinel/sensors/+/health",
        "aerosentinel/sensors/+/info",
        "aerosentinel/sensors/+/metrics",
      ],
      { qos: 1 },
    ),
  );
  client.on("message", async (topic, payload, packet) => {
    const receivedAt = Date.now(); // Before JSON parsing, validation and database writes.
    if (
      topic.startsWith("$") ||
      (packet.retain && !topic.endsWith("/info")) ||
      payload.length > 65536
    )
      return;
    try {
      const ack = await ingest(topic, payload, receivedAt);
      if (ack)
        client.publish(
          "aerosentinel/sensors/" + ack.device_id + "/acks",
          JSON.stringify(ack),
          { qos: 1 },
        );
    } catch (e) {
      console.warn(
        "Observation rejected",
        e instanceof z.ZodError
          ? e.issues[0].path
          : e instanceof SyntaxError
            ? "Invalid JSON"
            : (e as Error).message,
      );
    }
  });
  return client;
}
