import { z } from "zod";

const count = z.int().nonnegative();
export const hostMetrics = z.object({
  cpu_count: z.int().positive(),
  cpu_percent: z.number().min(0).max(100),
  memory_used_bytes: count,
  memory_total_bytes: z.int().positive(),
  load_average: z.array(z.number().nonnegative()).length(3),
  host_uptime_seconds: count,
  temperature_c: z.number().min(-50).max(150).nullish(),
  sampled_ms: count.optional(),
});
export const companionMetrics = hostMetrics.extend({
  temperature_c: z.number().min(-50).max(150).nullable(),
  storage_free_bytes: count.nullable(),
  sent_at_ms: count,
  ground_at_ms: count,
});

type Host = z.infer<typeof hostMetrics>;
type Air = z.infer<typeof companionMetrics>;
type Source = "ground" | "companion";
const delay = (from: number, to: number) => to >= from ? to - from : null;

export function latency(sample: Air, received: number) {
  return {
    radio_ms: delay(sample.sent_at_ms, sample.ground_at_ms),
    uplink_ms: delay(sample.ground_at_ms, received),
    total_ms: delay(sample.sent_at_ms, received),
  };
}

type Sample = Host & { received: number } & Partial<Air & ReturnType<typeof latency>>;
const windowMs = 2 * 60 * 60 * 1000;

export class DroneMetrics {
  private station?: string;
  private samples: Record<Source, Sample[]> = { ground: [], companion: [] };

  connect(station: string) {
    if (station !== this.station) this.samples = { ground: [], companion: [] };
    this.station = station;
  }

  record(ground: Host | undefined, companion: Air | undefined, received: number) {
    if (ground) this.push("ground", { ...ground, received, uplink_ms: ground.sampled_ms == null ? null : delay(ground.sampled_ms, received) });
    if (companion && companion.sent_at_ms !== this.samples.companion.at(-1)?.sent_at_ms)
      this.push("companion", { ...companion, ...latency(companion, received), received });
  }

  private push(source: Source, sample: Sample) {
    const rows = this.samples[source];
    rows.push(sample);
    while (rows.length > 720 || rows[0].received <= sample.received - windowMs) rows.shift();
  }

  current(source: Source) {
    const row = this.samples[source].at(-1);
    if (!row || Date.now() - row.received >= 30000) return null;
    return {
      cpu_count: row.cpu_count,
      memory_total_bytes: row.memory_total_bytes,
      host_uptime_seconds: row.host_uptime_seconds,
      storage_free_bytes: row.storage_free_bytes,
    };
  }

  history(source: Source, after?: number) {
    const end = Date.now();
    const start = end - windowMs;
    const rows = this.samples[source].filter(row => row.received > start);
    const cursor = rows.findIndex(row => row.received === after);
    return { start, end, reset: cursor < 0, samples: rows.slice(cursor + 1) };
  }
}
