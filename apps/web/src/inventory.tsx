import { Connectivity } from "./Connectivity";
import { Severity } from "./Severity";
import { subscribe } from "./updates";
import type { NodeInfo } from "@aerosentinel/types";
import { LocationPicker } from "./CampusMap";
import { api } from "./accounts";
import { IncidentLink } from "./IncidentLink";
import { useEffect, useRef, useState, type ReactNode } from "react";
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
  "All incidents": [115, 60, 245, 320, 186, 218, 145, 140, 155, 170, 84],
  Sensors: [170, 101, 254, 186, 339, 120, 268, 186, 193],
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
  priority: string | null;
  assessment_statement: string | null;
  id: number;
  status: string;
  device_id: string;
  observed_at: string;
  zone_id: string;
  rule_revision: string;
  type: string;
  temperature: number | null;
  artifacts: number;
};

export function incidentTitle(type: string) {
  return ({
    "thermal.temperature_anomaly": "Temperature anomaly",
    "visible.person_detected": "Person detected",
    "visible.large_motion": "Large movement",
    "audio.level_anomaly": "Sound level anomaly",
  } as Record<string, string>)[type] ?? type;
}

export function useRecords<T>(resource: "incidents" | "sensors", path: string | null, revision = 0) {
  const [snapshot, setSnapshot] = useState<{ path: string; records: T }>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!path) return;
    const key = path;
    const endpoint = resource === "sensors" ? "sensors" : path;
    let stopped = false;
    let fetching = false;
    let queued = false;
    let retry: number;
    async function refresh() {
      if (fetching) {
        queued = true;
        return;
      }
      clearTimeout(retry);
      fetching = true;
      try {
        const records = await api(endpoint);
        if (!stopped) {
          setSnapshot({ path: key, records });
          setFailed(false);
        }
      } catch {
        if (!stopped) {
          setFailed(true);
          retry = window.setTimeout(refresh, 5000);
        }
      } finally {
        fetching = false;
        if (queued && !stopped) {
          queued = false;
          void refresh();
        }
      }
    }
    const unsubscribe = subscribe(resource, refresh);
    return () => {
      stopped = true;
      clearTimeout(retry);
      unsubscribe();
    };
  }, [path, resource, revision]);
  return { records: snapshot?.path === path ? snapshot.records : undefined, failed };
}

export function IncidentList({ device, go }: { device?: string; go: (url: string) => void }) {
  const path = device ? "incidents?device=" + encodeURIComponent(device) : "incidents";
  const { records: cases, failed } = useRecords<IncidentRecord[]>("incidents", path);
  if (!cases)
    return (
      <p role="status">
        {failed ? "Unable to load incidents. Retrying…" : "Loading incidents…"}
      </p>
    );
  if (device)
    return (
      <>
        {failed && <p role="status">Refresh failed. Showing last known data.</p>}
        {cases.length === 0 ? (
          <p className="muted">No incidents recorded for this sensor.</p>
        ) : (
          <ul className="sensor-incidents">
            {cases.map((c) => (
              <li key={c.id} className="case">
                <IncidentLink id={c.id} go={go}>
                  #{c.id} {c.assessment_statement || incidentTitle(c.type)}
                </IncidentLink>
                <span>
                  <b className={c.status === "Closed" ? "ok" : "hot"}>{c.status}</b>
                  {" · "}{new Date(c.observed_at).toLocaleString()}
                </span>
              </li>
            ))}
          </ul>
        )}
      </>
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
        "Incident",
        "Severity",
        "Detection Type",
        "Area",
        "Temperature",
        "Sensor ID",
        "Rule",
        "Media",
      ]}
      rows={cases.map((c) => {
        const title = incidentTitle(c.type);
        return {
          id: c.id,
          filters: {
            Status: c.status,
            "Sensor ID": c.device_id,
            Area: c.zone_id,
            "Detection Type": title,
            Severity: c.priority ?? "Undetermined",
          },
          cells: [
            <span className={c.status === "Closed" ? "ok" : "hot"}>
              {c.status.toUpperCase()}
            </span>,
            <IncidentLink id={c.id} go={go}>{c.id}</IncidentLink>,
            new Date(c.observed_at).toLocaleString(),
            c.assessment_statement || "—",
            <Severity value={c.priority} />,
            title,
            c.zone_id,
            c.temperature == null ? "—" : c.temperature.toFixed(2) + " °C",
            c.device_id,
            c.rule_revision,
            c.artifacts,
          ],
        };
      })}
    />
  );
}
export type SensorRecord = Pick<NodeInfo, "sources"> & {
  device_id: string;
  zone_id: string;
  ip: string;
  longitude: number | null;
  latitude: number | null;
  enrolled_at: string | null;
  enabled: boolean;
  online: boolean;
  incidents: number[];
  system_info: {
    sources: { name: string; description: string }[];
    version: string;
    memory_total_bytes: number | null;
    cpu_count: number | null;
  } | null;
  metrics: {
    host_uptime_seconds: number;
    one_way_ms?: number | null;
    clock_skew?: boolean;
    load_average: number[];
    memory_used_bytes: number;
    memory_available_bytes: number;
  } | null;
};

export function uptime(seconds: number) {
  if (seconds < 60) return seconds + "s";
  if (seconds < 3600) return Math.floor(seconds / 60) + "m";
  const hours = Math.floor(seconds / 3600);
  return hours < 24
    ? hours + "h"
    : Math.floor(hours / 24) + "d " + (hours % 24) + "h";
}

export function sensorStatus(d: SensorRecord) {
  if (!d.enrolled_at) return "Not registered";
  return d.enabled ? <Connectivity online={d.online} /> : "Disabled";
}

function ConnectSensor({
  created,
}: {
  created: (id: string, token: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  return (
    <>
      <button
        onClick={() => {
          setError("");
          dialog.current?.showModal();
          setOpen(true);
        }}
      >
        + Connect sensor
      </button>
      <dialog
        className="connect-sensor"
        onClose={() => setOpen(false)}
        ref={dialog}
        aria-labelledby="connect-title"
        onCancel={(e) => {
          if (busy) e.preventDefault();
        }}
      >
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            const data = new FormData(e.currentTarget);
            const device_id = String(data.get("device_id")).trim();
            const zone_id = String(data.get("zone_id")).trim();
            const ip = String(data.get("ip")).trim();
            setBusy(true);
            setError("");
            try {
              const { token } = await api("nodes", {
                device_id,
                zone_id,
                ip,
                longitude: Number(data.get("longitude")),
                latitude: Number(data.get("latitude")),
              });
              created(device_id, token);
            } catch (err) {
              setError(String(err));
            } finally {
              setBusy(false);
            }
          }}
        >
          <h2 id="connect-title">Connect sensor</h2>
          <label>
            Sensor ID
            <input name="device_id" required pattern="[a-zA-Z0-9_ \-]{1,64}" />
          </label>
          <label>
            Zone ID
            <input name="zone_id" required pattern="[a-zA-Z0-9_ \-]{1,64}" />
          </label>
          <label>
            Sensor IP address
            <input name="ip" required />
          </label>
          {open && <LocationPicker />}
          {error && <p role="alert">{error}</p>}
          <button
            type="button"
            className="plain"
            disabled={busy}
            onClick={() => dialog.current?.close()}
          >
            Cancel
          </button>{" "}
          <button disabled={busy}>Generate token</button>
        </form>
      </dialog>
    </>
  );
}

export function Registration({
  record,
  initial,
  admin,
  go,
  refresh,
}: {
  record: SensorRecord;
  initial?: string;
  admin: boolean;
  go: (url: string) => void;
  refresh: () => void;
}) {
  const id = record.device_id;
  const endpoint = "nodes/" + encodeURIComponent(id);
  const dialog = useRef<HTMLDialogElement>(null);
  const [locating, setLocating] = useState(false);
  const [edit, setEdit] = useState<"device_id" | "zone_id" | "delete" | null>(
    null,
  );
  const [copied, setCopied] = useState(false);
  const [token, setToken] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!token) return;
    const timer = setTimeout(() => setToken(undefined), 15 * 60 * 1000);
    return () => clearTimeout(timer);
  }, [token]);
  return (
    <section>
      <h2>Device Actions</h2>
      <div className="action">
        <button disabled={busy} onClick={() => setEdit("device_id")}>
          Edit sensor ID
        </button>
        <button disabled={busy} onClick={() => setEdit("zone_id")}>
          Edit zone ID
        </button>
        <button
          disabled={busy}
          onClick={() => {
            setEdit(null);
            setError("");
            dialog.current?.showModal();
            setLocating(true);
          }}
        >
          Edit coordinates
        </button>
        {admin && (
          <button
            className="danger"
            disabled={busy}
            onClick={() => setEdit("delete")}
          >
            Delete sensor
          </button>
        )}
      </div>
      <dialog
        ref={dialog}
        className="connect-sensor"
        aria-labelledby="coordinates-title"
        onClose={() => {
          setLocating(false);
          setError("");
        }}
        onCancel={(e) => {
          if (busy) e.preventDefault();
        }}
      >
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            const data = new FormData(e.currentTarget);
            setBusy(true);
            setError("");
            try {
              await api(endpoint, {
                longitude: Number(data.get("longitude")),
                latitude: Number(data.get("latitude")),
              }, "PATCH");
              dialog.current?.close();
              refresh();
            } catch (err) {
              setError(String(err));
            } finally {
              setBusy(false);
            }
          }}
        >
          <h2 id="coordinates-title">Edit coordinates</h2>
          {locating && (
            <LocationPicker
              initial={
                record.longitude != null && record.latitude != null
                  ? [record.longitude, record.latitude]
                  : undefined
              }
            />
          )}
          {error && <p role="alert">{error}</p>}
          <button
            type="button"
            className="plain"
            disabled={busy}
            onClick={() => dialog.current?.close()}
          >
            Cancel
          </button>{" "}
          <button disabled={busy}>Save</button>
        </form>
      </dialog>
      {edit && (
        <form
          key={edit}
          onSubmit={async (e) => {
            e.preventDefault();
            const value = String(
              new FormData(e.currentTarget).get("value") ?? "",
            ).trim();
            setBusy(true);
            setError("");
            try {
              if (edit === "delete") {
                await api(endpoint, {}, "DELETE");
                go("/sensors");
              } else {
                if (value !== record[edit]) {
                  await api(endpoint, { [edit]: value }, "PATCH");
                  setToken(undefined);
                  if (edit === "device_id")
                    go("/sensors?id=" + encodeURIComponent(value));
                  else refresh();
                }
              }
              setEdit(null);
            } catch (err) {
              setError(String(err));
            } finally {
              setBusy(false);
            }
          }}
        >
          {edit === "delete" ? (
            <p>
              Delete {id}? All incidents started by this sensor will be kept
              with the sensor ID “Deleted sensor”. This cannot be undone.
            </p>
          ) : (
            <>
              <label>
                {edit === "device_id" ? "Sensor ID" : "Zone ID"}
                <input
                  autoFocus
                  name="value"
                  required
                  maxLength={64}
                  defaultValue={record[edit]}
                  pattern="[a-zA-Z0-9_ \-]{1,64}"
                />
              </label>
              <p>
                Saving a change invalidates the current token.{" "}
                {record.enrolled_at && "The sensor will disconnect. "}Generate a
                new token and run the installer again to register it.
              </p>
            </>
          )}
          <button
            type="button"
            disabled={busy}
            className="plain"
            onClick={() => setEdit(null)}
          >
            Cancel
          </button>{" "}
          <button disabled={busy} className={edit === "delete" ? "danger" : ""}>
            {edit === "delete" ? "Confirm deletion" : "Save"}
          </button>
        </form>
      )}

      {token && (
        <div>
          <label htmlFor="registration-token">Registration token</label>
          <div className="token-row">
            <input
              id="registration-token"
              readOnly
              value={token}
              onFocus={(e) => e.target.select()}
            />
            <button
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(token);
                  setCopied(true);
                  setError("");
                  setTimeout(() => setCopied(false), 2000);
                } catch {
                  setError(
                    "Copy failed. Select the token and copy it manually.",
                  );
                }
              }}
            >
              {copied ? "Copied" : "Copy"}
            </button>
          </div>
        </div>
      )}
      <p>
        Tokens work once and expire after 15 minutes. Generating a new token
        invalidates the previous one.
      </p>
      {!locating && error && <p role="alert">{error}</p>}
      <button
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          setError("");
          try {
            const result = await api(endpoint + "/token", {});
            setCopied(false);
            setToken(result.token);
          } catch (err) {
            setError(String(err));
          } finally {
            setBusy(false);
          }
        }}
      >
        {token ? "Replace token" : "Generate token"}
      </button>
    </section>
  );
}

export function useSensors(path: string | null) {
  const [revision, reload] = useState(0);
  const { records: devices, failed } = useRecords<SensorRecord[]>("sensors", path, revision);
  return { refresh: () => reload((n) => n + 1), devices, failed };
}

export function SensorList({
  devices,
  manage,
  go,
  created,
}: {
  devices: SensorRecord[];
  manage: boolean;
  go: (url: string) => void;
  created: (id: string, token: string) => void;
}) {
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
      action={manage && <ConnectSensor created={created} />}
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
      select={(id) => go("/sensors?id=" + encodeURIComponent(id))}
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
            sensorStatus(d),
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
