import { Pool } from "pg";
import { z } from "zod";
import { readFileSync } from "node:fs";
import { EventEmitter } from "node:events";
import mqtt from "mqtt";

export const updates = new EventEmitter();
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
export const eventSchema = z.object({
  schema_version: z.literal(1),
  device_id: sensorId,
  zone_id: sensorId,
  event_id: identifier,
  observed_at: z.iso.datetime({ offset: true }),
  type: z.literal("surface_temperature"),
  value: z.number().min(-273.15).max(2000),
  unit: z.literal("degC"),
  quality: z.object({ clock_synced: z.boolean(), calibration: identifier }),
  rule_revision: identifier,
  asset_ids: z.array(identifier).max(100),
  mock: z.boolean().optional(),
});

export const sourceSchema = z.object({
  name: identifier,
  streamable: z.boolean(),
  status: z.enum(["starting", "ready", "fault"]),
  stream: z.enum(["idle", "starting", "live", "failed"]),
});
export const healthSchema = z.object({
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
        description: z.string().min(1).max(128),
      }),
    )
    .max(64),
});
const load = z.number().nonnegative();
export const metricsSchema = z.object({
  ...run,
  observed_at: z.iso.datetime(),
  cpu_percent: z.number().min(0).max(100),
  memory_used_bytes: bytes,
  memory_available_bytes: bytes,
  load_average: z.array(load).length(3),
  host_uptime_seconds: z.int().nonnegative(),
  sources: z.array(sourceSchema).max(64),
});

type Sample = z.infer<typeof metricsSchema> & { received: number };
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
setInterval(() => {
  for (const device of history.keys()) recentMetrics(device);
}, 60000).unref();

export function clearMetrics(device: string) {
  history.delete(device);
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
}

export async function ingest(topic: string, payload: Buffer) {
  const [, , device, kind] = topic.split("/");
  const body = JSON.parse(payload.toString());
  if (body.device_id !== device) throw Error("Topic mismatch");
  if (kind === "info") {
    const info = infoSchema.parse(body);
    await db.query(
      `UPDATE nodes SET system_info=$2, sources='[]'
       WHERE device_id=$1 AND enabled AND
       (system_info IS NULL OR (system_info->>'started_at')::timestamptz < $3::timestamptz)`,
      [device, info, info.started_at],
    );
    return;
  }
  if (kind === "metrics") {
    const sample = { ...metricsSchema.parse(body), received: Date.now() };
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
    if (samples.length > 1440) samples.shift();
    history.set(device, samples);
    return;
  }
  if (kind === "health") {
    const health = healthSchema.parse(body);
    await db.query(
      "UPDATE nodes SET last_seen=now(), pending=$1 WHERE device_id=$2 AND enabled",
      [health.pending, device],
    );
    return;
  }
  if (kind !== "events") throw Error("Unknown topic");
  const event = eventSchema.parse(body);
  // One statement commits the observation and its references together.
  const result = await db.query(
    `
    WITH added AS (
      INSERT INTO incidents(device_id,event_id,observation)
      SELECT device_id,$2,$3 FROM nodes WHERE device_id=$1 AND zone_id=$4 AND enabled
      ON CONFLICT DO NOTHING RETURNING id
    ), refs AS (
      INSERT INTO assets(incident_id,asset_id)
      SELECT id,unnest($5::text[]) FROM added ON CONFLICT DO NOTHING
    )
    SELECT id FROM added UNION ALL
    SELECT id FROM incidents WHERE device_id=$1 AND event_id=$2 AND observation=$3::jsonb
  `,
    [device, event.event_id, event, event.zone_id, event.asset_ids],
  );
  if (!result.rowCount)
    throw Error("Unknown node, zone mismatch or conflicting event");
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
    if (
      topic.startsWith("$") ||
      (packet.retain && !topic.endsWith("/info")) ||
      payload.length > 65536
    )
      return;
    try {
      const ack = await ingest(topic, payload);
      if (topic.endsWith("/metrics")) return;
      updates.emit("change");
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
