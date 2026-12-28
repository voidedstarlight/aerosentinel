import { useEffect, useRef, useState } from "react";
import Chart from "chart.js/auto";
import { api } from "./accounts";

type Sample = {
  received: number;
  temperature_c?: number | null;
  storage_free_bytes?: number | null;
  radio_ms?: number | null;
  uplink_ms?: number | null;
  total_ms?: number | null;
  cpu_percent: number;
  one_way_ms?: number | null;
  memory_used_bytes: number;
  load_average: number[];
};
type History = { start: number; end: number; samples: Sample[] };
type Series = { label: string; color: string; value: (s: Sample) => number };

const cpu: Series[] = [
  { label: "CPU (%)", color: "#f1a478", value: s => s.cpu_percent },
];
const latency: Series[] = [
  { label: "Sensor → manager (ms)", color: "#168253", value: s => s.one_way_ms ?? NaN },
];
const flightLatency: Series[] = [
  { label: "Companion → ground", color: "#168253", value: s => s.radio_ms ?? NaN },
  { label: "Ground → manager", color: "#3268b8", value: s => s.uplink_ms ?? NaN },
  { label: "Companion → manager", color: "#c25923", value: s => s.total_ms ?? NaN },
];
const temperature: Series[] = [
  { label: "CPU (°C)", color: "#d45632", value: s => s.temperature_c ?? NaN },
];
const storage: Series[] = [
  { label: "Free (GiB)", color: "#865bc5", value: s => (s.storage_free_bytes ?? NaN) / 2 ** 30 },
];
const memory: Series[] = [
  { label: "Used (GiB)", color: "#8de6aa", value: s => s.memory_used_bytes / 2 ** 30 },
];
const load: Series[] = [1, 5, 15].map((minutes, i) => ({
  label: minutes + " min",
  color: ["#ef898f", "#7ba1ea", "#c699fc"][i],
  value: s => s.load_average[i],
}));
const time = new Intl.DateTimeFormat(undefined, {
  hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});

function Graph({ title, series, history }: {
  title: string;
  series: Series[];
  history: History;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const { start, end, samples } = history;
    const area = series.length === 1;
    const gap = samples[0]?.one_way_ms !== undefined ? 15000 : 30000;
    const latest = samples.at(-1);
    const current = latest && end - latest.received < gap ? latest : null;
    const unit = series === cpu ? "%" : series === temperature ? " °C" :
      series === memory || series === storage ? " GiB" :
      series === latency || series === flightLatency ? " ms" : "";
    const chart = new Chart(canvas.current!, {
      type: "line",
      data: {
        datasets: series.map(({ label, color, value }) => ({
          label: series === flightLatency && current && Number.isFinite(value(current))
            ? label + "  " + value(current) + " ms" : label,
          data: samples.map(s => ({ x: s.received, y: value(s) })),
          borderColor: color,
          borderDash: series === flightLatency && label === flightLatency[0].label ? [6, 4] : [],
          backgroundColor: area ? color + "55" : color,
          borderWidth: 1.5,
          fill: area,
          cubicInterpolationMode: "monotone" as const,
          spanGaps: gap,
          pointRadius: samples.map((s, i) =>
            s.received - (samples[i - 1]?.received ?? 0) > gap &&
            (samples[i + 1]?.received ?? Infinity) - s.received > gap ? 2 : 0
          ),
        })),
      },
      options: {
        maintainAspectRatio: false,
        animation: false,
        interaction: { mode: "index", intersect: false },
        plugins: {
          legend: { display: !area, labels: { boxWidth: 10 } },
          tooltip: {
            callbacks: {
              title: items => new Date(items[0].parsed.x!).toLocaleTimeString(),
              label: item => series[item.datasetIndex].label + ": " + item.parsed.y!.toFixed(2) + (series === flightLatency ? " ms" : ""),
            },
          },
        },
        scales: {
          x: {
            type: "linear", min: start, max: end,
            grid: { display: false },
            ticks: {
              stepSize: 600000, maxRotation: 0, font: { size: 10 },
              callback: value => time.format(Number(value)),
            },
          },
          y: {
            beginAtZero: true,
            ticks: {
              maxTicksLimit: 5, font: { size: 10 },
              callback: value => value + unit,
            },
          },
        },
      },
    });
    return () => chart.destroy();
  }, [history, series]);

  return (
    <section>
      <h3>{title}</h3>
      <div className="chart">
        <canvas ref={canvas} role="img" aria-label={title + " over the last two hours"} />
      </div>
    </section>
  );
}

function useHistory(endpoint: string) {
  const [history, setHistory] = useState<History>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let stopped = false;
    let timer: number;
    let samples: Sample[] = [];
    async function refresh() {
      const after = samples.at(-1)?.received;
      try {
        const result: History & { reset: boolean } = await api(
          endpoint + (after ? "?after=" + after : ""),
        );
        if (stopped) return;
        samples = result.reset ? result.samples :
          samples.filter(s => s.received > result.start).concat(result.samples);
        setHistory({ ...result, samples });
        setFailed(false);
      } catch {
        if (!stopped) setFailed(true);
      }
      if (!stopped) timer = window.setTimeout(refresh, 5000);
    }
    refresh();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [endpoint]);

  return { history, failed };
}

function Resources({ history, suffix = "" }: { history: History; suffix?: string }) {
  return (
    <>
      <Graph title={"CPU Usage" + suffix} history={history} series={cpu} />
      <Graph title={"Memory Usage" + suffix} history={history} series={memory} />
      <Graph title={"Load Average" + suffix} history={history} series={load} />
    </>
  );
}

export default function SensorCharts({ device }: { device: string }) {
  const { history, failed } = useHistory("sensors/" + encodeURIComponent(device) + "/metrics");
  if (failed) return <p role="status">Metrics unavailable. Retrying…</p>;
  if (!history) return <p role="status">Loading metrics…</p>;
  if (!history.samples.length) return <p>No metrics in the last two hours.</p>;
  return (
    <>
      <Graph title="Sensor → Manager Latency" history={history} series={latency} />
      <Resources history={history} />
      <Graph title="CPU Temperature" history={history} series={temperature} />
      {history.samples.at(-1)?.temperature_c == null && <small>CPU temperature unavailable</small>}
    </>
  );
}

export function DroneCharts() {
  const air = useHistory("drone/metrics/companion");
  const ground = useHistory("drone/metrics/ground");
  const latest = air.history?.samples.at(-1);
  return (
    <section className="drone-metrics">
      <h2>System metrics</h2>
      {air.failed || ground.failed ? <p role="status">Metrics unavailable. Retrying…</p> : null}
      {air.history && <Graph title="Latency (ms)" history={air.history} series={flightLatency} />}
      {latest && (latest.radio_ms == null || latest.uplink_ms == null || latest.total_ms == null) &&
        <p>Some timestamps are out of order. Check clock synchronization.</p>}
      <div className="columns">
        <div>
          {air.history && <>
            <Resources history={air.history} suffix=" (companion)" />
            <Graph title="CPU Temperature (companion)" history={air.history} series={temperature} />
          </>}
        </div>
        <div>
          {ground.history && <Resources history={ground.history} suffix=" (ground station)" />}
          {air.history && <Graph title="Free Storage (companion)" history={air.history} series={storage} />}
        </div>
      </div>
    </section>
  );
}
