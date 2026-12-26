import { api } from "./accounts";
import { useEffect, useState, type ReactNode } from "react";
import {
  ChevronsLeft,
  ChevronLeft,
  ChevronsRight,
  ChevronRight,
  CircleAlert,
} from "lucide-react";

type Row = {
  id: string | number;
  cells: ReactNode[];
  filters: Record<string, string>;
};
const widths: Record<string, number[]> = {
  "All incidents": [190, 90, 335, 350, 215, 170, 185, 210, 93],
  Sensors: [120, 101, 254, 186, 339, 120, 268, 186, 193],
};
function Inventory({
  title,
  summary,
  action,
  columns,
  rows,
  select,
}: {
  title: string;
  summary: ReactNode;
  action?: ReactNode;
  columns: string[];
  rows: Row[];
  select?: (id: Row["id"]) => void;
}) {
  const [filters, apply] = useState<Record<string, string>>({});
  const [page, setPage] = useState(1);
  const [limit, setLimit] = useState(15);
  const matches = rows.filter((row) =>
    Object.entries(filters).every(
      ([key, value]) => !value || row.filters[key] === value,
    ),
  );
  const pages = Math.max(1, Math.ceil(matches.length / limit));
  const current = Math.min(page, pages);
  return (
    <div className="inventory">
      <header>
        <div>
          <h1>{title}</h1>
          <div aria-live="polite">{summary}</div>
        </div>
        {action}
      </header>
      <div className="filters">
        Filter by:
        {Object.keys(rows[0]?.filters ?? {}).map((key) => (
          <select
            key={key}
            aria-label={key}
            value={filters[key] ?? ""}
            onChange={(e) => {
              apply({ ...filters, [key]: e.target.value });
              setPage(1);
            }}
          >
            <option value="">{key}</option>
            {[...new Set(rows.map((r) => r.filters[key]))].map((value) => (
              <option key={value}>{value}</option>
            ))}
          </select>
        ))}
      </div>
      <div className="scroll">
        <table aria-label={title}>
          <colgroup>
            {widths[title].map((width, i) => (
              <col key={columns[i]} style={{ width: width / 18.38 + "%" }} />
            ))}
          </colgroup>
          <thead>
            <tr>
              {columns.map((c) => (
                <th key={c}>{c}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {matches
              .slice((current - 1) * limit, current * limit)
              .map((row) => (
                <tr key={row.id} onClick={select && (() => select(row.id))}>
                  {row.cells.map((cell, i) => (
                    <td key={columns[i]}>
                      {select && i === 1 ? (
                        <button className="plain" aria-label={"View " + row.id}>
                          {cell}
                        </button>
                      ) : (
                        cell
                      )}
                    </td>
                  ))}
                </tr>
              ))}
          </tbody>
        </table>
      </div>
      {!matches.length && <p>No matching records</p>}
      <footer>
        <label>
          Showing{" "}
          <select
            aria-label="Rows per page"
            value={limit}
            onChange={(e) => {
              setLimit(+e.target.value);
              setPage(1);
            }}
          >
            {[15, 30, 60].map((n) => (
              <option key={n}>{n}</option>
            ))}
          </select>{" "}
          per page
        </label>
        <div className="pagination">
          <button
            disabled={current === 1}
            aria-label="First page"
            onClick={() => setPage(1)}
          >
            <ChevronsLeft />
          </button>
          <button
            disabled={current === 1}
            aria-label="Previous page"
            onClick={() => setPage(current - 1)}
          >
            <ChevronLeft />
          </button>
          {Array.from({ length: pages }, (_, i) => i + 1).map((n) => (
            <button
              key={n}
              aria-current={current === n ? "page" : undefined}
              onClick={() => setPage(n)}
            >
              {n}
            </button>
          ))}
          <button
            disabled={current === pages}
            aria-label="Next page"
            onClick={() => setPage(current + 1)}
          >
            <ChevronRight />
          </button>
          <button
            disabled={current === pages}
            aria-label="Last page"
            onClick={() => setPage(pages)}
          >
            <ChevronsRight />
          </button>
        </div>
      </footer>
    </div>
  );
}

type IncidentRecord = {
  id: number;
  status: string;
  device_id: string;
  observed_at: string;
  zone_id: string;
  rule_revision: string;
  temperature: number;
  artifacts: number;
};

export function IncidentList() {
  const [cases, setCases] = useState<IncidentRecord[]>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let stopped = false;
    let timer: number;
    async function refresh() {
      try {
        const records = await api("incidents");
        if (!stopped) {
          setCases(records);
          setFailed(false);
        }
      } catch {
        if (!stopped) setFailed(true);
      } finally {
        if (!stopped) timer = window.setTimeout(refresh, 10000);
      }
    }
    refresh();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, []);
  if (!cases)
    return (
      <p role="status">
        {failed ? "Unable to load incidents. Retrying…" : "Loading incidents…"}
      </p>
    );
  const open = cases.filter((c) => c.status !== "Closed").length;
  return (
    <Inventory
      title="All incidents"
      summary={
        <>
          <span className={open ? "hot" : "ok"}>{open} open</span>,{" "}
          {cases.length} total, {cases.reduce((sum, c) => sum + c.artifacts, 0)}{" "}
          media artifacts
          {failed && (
            <span className="hot">
              {" "}
              · Refresh failed. Showing last known data.
            </span>
          )}
        </>
      }
      columns={[
        "Status",
        "ID",
        "Timestamp",
        "Incident Type",
        "Area",
        "Temperature",
        "Sensor ID",
        "Rule",
        "Media",
      ]}
      rows={cases.map((c) => {
        const title =
          c.rule_revision === "thermal-human-v1"
            ? "Possible human activity"
            : "Surface temperature";
        return {
          id: c.id,
          filters: {
            Status: c.status,
            "Sensor ID": c.device_id,
            Area: c.zone_id,
            "Incident Type": title,
          },
          cells: [
            <span className={c.status === "Closed" ? "ok" : "hot"}>
              {c.status.toUpperCase()}
            </span>,
            c.id,
            new Date(c.observed_at).toLocaleString(),
            title,
            c.zone_id,
            c.temperature.toFixed(2) + " °C",
            c.device_id,
            c.rule_revision,
            c.artifacts,
          ],
        };
      })}
    />
  );
}
type SensorRecord = {
  device_id: string;
  zone_id: string;
  ip: string;
  enabled: boolean;
  online: boolean;
  incidents: number[];
  system_info: {
    sources: { description: string }[];
    version: string;
    cpu_count: number | null;
  } | null;
  metrics: {
    host_uptime_seconds: number;
    load_average: number[];
    memory_used_bytes: number;
    memory_available_bytes: number;
  } | null;
};

function uptime(seconds: number) {
  if (seconds < 60) return seconds + "s";
  if (seconds < 3600) return Math.floor(seconds / 60) + "m";
  const hours = Math.floor(seconds / 3600);
  return hours < 24
    ? hours + "h"
    : Math.floor(hours / 24) + "d " + (hours % 24) + "h";
}

export function SensorList({
  manage,
  go,
}: {
  manage: boolean;
  go: (url: string) => void;
}) {
  const [devices, setDevices] = useState<SensorRecord[]>();
  const [failed, setFailed] = useState(false);
  const [revision, refresh] = useState(0);
  useEffect(() => {
    let stopped = false;
    let timer: number;
    async function refresh() {
      try {
        const records = await api("sensors");
        if (!stopped) {
          setDevices(records);
          setFailed(false);
        }
      } catch {
        if (!stopped) setFailed(true);
      } finally {
        if (!stopped) timer = window.setTimeout(refresh, 5000);
      }
    }
    refresh();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [revision]);

  if (failed || !devices)
    return (
      <p role="status">
        {failed ? "Sensor data unavailable. Retrying…" : "Loading sensors…"}
      </p>
    );

  async function connect() {
    const device_id = prompt("Sensor ID")?.trim();
    if (!device_id) return;
    if (devices?.some((d) => d.device_id === device_id))
      return alert("Sensor already registered");
    const zone_id = prompt("Area ID")?.trim();
    if (!zone_id) return;
    const ip = prompt("Sensor IP address")?.trim();
    if (!ip) return;
    try {
      await api("nodes", { device_id, zone_id, ip }, "POST");
      refresh((value) => value + 1);
    } catch (error) {
      alert(String(error));
    }
  }
  return (
    <Inventory
      title="Sensors"
      summary={
        <>
          <span className="ok">
            {devices.filter((d) => d.online).length} online
          </span>
          , {devices.length} total
        </>
      }
      action={manage && <button onClick={connect}>+ Connect sensor</button>}
      columns={[
        "Status",
        "ID",
        "Area",
        "Open Incidents",
        "Sources",
        "Uptime",
        "Load average/CPUs",
        "Memory Usage",
        "Software Version",
      ]}
      select={(id) => go("/sensors?id=" + id)}
      rows={devices.map((d) => {
        const info = d.system_info;
        const sources = info
          ? info.sources.map((s) => s.description).join(", ") || "None"
          : "—";
        const m = d.metrics;
        const total = m && m.memory_used_bytes + m.memory_available_bytes;
        const memory =
          m && total ? Math.round((100 * m.memory_used_bytes) / total) : null;
        return {
          id: d.device_id,
          filters: { Area: d.zone_id, Sources: sources },
          cells: [
            <span className={d.online ? "ok" : ""}>
              {d.online ? "ONLINE" : d.enabled ? "OFFLINE" : "DISABLED"}
            </span>,
            <span title={d.ip}>{d.device_id}</span>,
            d.zone_id,
            d.incidents.length ? (
              d.incidents.map((id) => (
                <button
                  key={id}
                  className="plain hot"
                  onClick={(e) => {
                    e.stopPropagation();
                    go("/incidents?id=" + id);
                  }}
                >
                  #{id}
                </button>
              ))
            ) : (
              <span className="muted">None</span>
            ),
            sources,
            m ? uptime(m.host_uptime_seconds) : "—",
            m
              ? m.load_average.map((n) => n.toFixed(2)).join(" ") +
                "/" +
                (info?.cpu_count ?? "—")
              : "—",
            memory === null ? (
              "—"
            ) : (
              <>
                {memory >= 70 && <CircleAlert aria-label="High memory usage" />}{" "}
                {memory}%
              </>
            ),
            info?.version ?? "—",
          ],
        };
      })}
    />
  );
}
