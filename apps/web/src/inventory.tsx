import { useState, type ReactNode } from "react";
import {
  ChevronDown,
  ChevronsDown,
  ChevronUp,
  ChevronsUp,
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
  "All incidents": [120, 61, 199, 380, 258, 139, 291, 125, 265],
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
  select: (id: Row["id"]) => void;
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
                <tr key={row.id} onClick={() => select(row.id)}>
                  {row.cells.map((cell, i) => (
                    <td key={columns[i]}>
                      {i === 1 ? (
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
export function IncidentList({ cases, devices, go }: Props) {
  const open = cases.filter((c) => c.open).length;
  return (
    <Inventory
      title="All incidents"
      summary={
        <>
          <span className={open ? "hot" : "ok"}>{open} open</span>,{" "}
          {cases.length} total, {cases.reduce((sum, c) => sum + c.artifacts, 0)}{" "}
          media artifacts
        </>
      }
      columns={[
        "Status",
        "ID",
        "Timestamp",
        "Incident Type",
        "Area",
        "Severity",
        "Response Stage",
        "Sensor ID",
        "Sensor Source",
      ]}
      select={(id) => go("/incidents?id=" + id)}
      rows={cases.map((c) => {
        const sensor = devices.find((d) => d.id === c.sensor);
        const area = sensor?.area ?? "Deleted sensor",
          name = sensor?.name ?? c.sensor,
          status = c.open ? "Open" : "Closed";
        const Icon =
          c.priority === "Critical"
            ? ChevronsUp
            : c.priority === "High"
              ? ChevronUp
              : c.priority === "Medium"
                ? ChevronDown
                : ChevronsDown;
        return {
          id: c.id,
          filters: {
            Status: status,
            "Sensor ID": name,
            Area: area,
            Severity: c.priority,
            Source: c.source,
          },
          cells: [
            <span className={c.open ? "hot" : "ok"}>
              {status.toUpperCase()}
            </span>,
            c.id,
            c.date,
            c.title,
            area,
            <span className={c.priority}>
              <Icon /> {c.priority.toUpperCase()}
            </span>,
            c.stage,
            name,
            c.source,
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
