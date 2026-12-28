import { useEffect, useRef, useState } from "react";
import Chart from "chart.js/auto";
import { api } from "./accounts";

type Sample = {
  received: number;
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
    const chart = new Chart(canvas.current!, {
      type: "line",
      data: {
        datasets: series.map(({ label, color, value }) => ({
          label,
          data: samples.map(s => ({ x: s.received, y: value(s) })),
          borderColor: color,
          backgroundColor: area ? color + "55" : color,
          borderWidth: 1.5,
          fill: area,
          cubicInterpolationMode: "monotone" as const,
          spanGaps: 15000,
          pointRadius: samples.map((s, i) =>
            s.received - (samples[i - 1]?.received ?? 0) > 15000 &&
            (samples[i + 1]?.received ?? Infinity) - s.received > 15000 ? 2 : 0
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
              label: item => item.dataset.label + ": " + item.parsed.y!.toFixed(2),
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
              callback: value => value + (series === cpu ? "%" : series === memory ? " GiB" : series === latency ? " ms" : ""),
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

export default function SensorCharts({ device }: { device: string }) {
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
          "sensors/" + encodeURIComponent(device) + "/metrics" + (after ? "?after=" + after : ""),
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
  }, [device]);

  if (failed) return <p role="status">Metrics unavailable. Retrying…</p>;
  if (!history) return <p role="status">Loading metrics…</p>;
  if (!history.samples.length) return <p>No metrics in the last two hours.</p>;
  return (
    <>
      <Graph title="CPU Usage" history={history} series={cpu} />
      <Graph title="Memory Usage" history={history} series={memory} />
      <Graph title="Load Average" history={history} series={load} />
      {history.samples.some(s => s.one_way_ms != null) && (
        <Graph title="Sensor → Manager Latency" history={history} series={latency} />
      )}
    </>
  );
}
