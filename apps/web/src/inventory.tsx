import { api } from "./accounts";
import { useEffect, useState, type ReactNode } from "react";
import {
  ChevronsLeft,
  ChevronLeft,
  ChevronsRight,
  ChevronRight,
  CircleAlert,
} from "lucide-react";
import type { Incident, Sensor } from "./mock";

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

type Props = {
  cases: Incident[];
  devices: Sensor[];
  go: (url: string) => void;
};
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
export function SensorList({
  cases,
  devices,
  go,
  children,
}: Props & { children: ReactNode }) {
  return (
    <Inventory
      title="Sensors"
      summary={
        <>
          <span className="ok">
            {devices.filter((d) => !d.archived).length} online
          </span>
          , {devices.length} total
        </>
      }
      action={children}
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
        const open = cases.filter((c) => c.open && c.sensor === d.id);
        return {
          id: d.id,
          filters: { Area: d.area, Sources: d.sources },
          cells: [
            <span className={d.archived ? "" : "ok"}>
              {d.archived ? "ARCHIVED" : "ONLINE"}
            </span>,
            d.name,
            d.area,
            open.length ? (
              open.map((c) => (
                <button
                  key={c.id}
                  className="plain hot"
                  onClick={(e) => {
                    e.stopPropagation();
                    go("/incidents?id=" + c.id);
                  }}
                >
                  #{c.id}
                </button>
              ))
            ) : (
              <span className="muted">None</span>
            ),
            d.sources,
            d.uptime + " days",
            "0.15 0.34 0.22/4",
            <>
              {d.memory >= 70 && <CircleAlert aria-label="High memory usage" />}{" "}
              {d.memory}%
            </>,
            <>
              {d.version !== "1.0.24" && (
                <CircleAlert aria-label="Update available" />
              )}{" "}
              {d.version}
            </>,
          ],
        };
      })}
    />
  );
}
