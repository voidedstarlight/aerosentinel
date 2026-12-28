import { Connectivity, ServiceStatus, type Service } from "./Connectivity";
import { GroundStations } from "./GroundStations";
import { Severity } from "./Severity";
import { onNotice } from "./updates";
import { IncidentLink } from "./IncidentLink";
import { SensorCameras, FpvCamera, LoiterCamera } from "./SensorCameras";
import {
  CampusMap,
  DronePin,
  Mini,
  Pin,
  FitSensors,
  SensorLocation,
} from "./CampusMap";
import { lazy, Suspense, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  IncidentList,
  SensorList,
  useSensors,
  sensorStatus,
  Registration,
  uptime,
} from "./inventory";
import { ArrowLeft, Menu, X, LogOut } from "lucide-react";
import { api, AccountForm, Settings, type Account } from "./accounts";
import { incidents, sensors, type Incident, type Sensor } from "./mock";
import { Missions, Details, Status, Token } from "./panels";
import pages from "./pages.json";
import "@fontsource-variable/geologica/index.css";
import "./style.css";

const DroneCharts = lazy(async () => ({ default: (await import("./SensorCharts")).DroneCharts }));
const SensorCharts = lazy(() => import("./SensorCharts"));

function App() {
  const [user, set] = useState<Account | null>();
  useEffect(() => {
    const expire = () => set(null);
    const check = () => api("session").then(set).catch(expire);
    check();
    window.addEventListener("expired", expire);
    window.addEventListener("focus", check);
    const timer = setInterval(check, 60000);
    return () => {
      clearInterval(timer);
      window.removeEventListener("expired", expire);
      window.removeEventListener("focus", check);
    };
  }, []);
  if (user === undefined) return null;
  return user ? (
    <Website key={user.username + user.role} user={user} />
  ) : (
    <main className="login">
      <AccountForm login done={set} />
    </main>
  );
}
function ChangeNotice({ go }: { go: (url: string) => void }) {
  const [messages, setMessages] = useState<{ message: string; incidentId?: number }[]>([]);
  useEffect(() => {
    let timer: number;
    const stop = onNotice((message, incidentId) => {
      setMessages((previous) => [...previous.slice(-2), { message, incidentId }]);
      clearTimeout(timer);
      timer = window.setTimeout(() => setMessages([]), 5000);
    });
    return () => {
      clearTimeout(timer);
      stop();
    };
  }, []);
  return (
    <div className="change-notice" role="status" aria-live="polite">
      {messages.map(({ message, incidentId }, index) => (
        <div key={index}>
          {incidentId === undefined ? message : (
            <IncidentLink id={incidentId} go={go}>{message}</IncidentLink>
          )}
        </div>
      ))}
    </div>
  );
}

type Flight = {
  incident_id: number;
  sensor_id: string;
  state: string;
  requested_at: string;
  latitude: number;
  longitude: number;
  verify_only: boolean;
  readback: "px4" | "both" | null;
};

function FlightStatus({ flight }: { flight: Flight }) {
  const readback = flight.readback === "both" ? "PX4 and companion verified"
    : flight.readback === "px4" ? "PX4 verified · Companion unconfirmed"
    : flight.state === "failed" ? "PX4 readback unconfirmed" : "";
  return (
    <span>
      {flight.verify_only && "Assignment check · "}{flight.state}
      {readback && " · " + readback}
      <br />
      {flight.latitude}, {flight.longitude} · Requested {new Date(flight.requested_at).toLocaleString()}
    </span>
  );
}
type Telemetry = {
  mission: Flight | null;
  recent: Flight[];
  ground: Service;
  companion: Service;
  battery: { voltageMv?: number | null; percent: number | null; currentMa: number | null } | null;
  position: { longitude: number; latitude: number } | null;
};

function useTelemetry(active: boolean) {
  const [reading, setReading] = useState<Telemetry | null>();
  useEffect(() => {
    if (!active) {
      setReading(undefined);
      return;
    }
    const controller = new AbortController();
    let timer: number;
    async function refresh() {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(2000)]);
      try {
        const data = await api("drone/telemetry", undefined, "GET", signal);
        if (!controller.signal.aborted) setReading(data);
      } catch {
        if (!controller.signal.aborted) setReading(null);
      }
      if (!controller.signal.aborted) timer = window.setTimeout(refresh, 1000);
    }
    refresh();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [active]);
  return reading;
}

function DroneBattery({ reading }: { reading: Telemetry["battery"] }) {
  const voltage = reading?.voltageMv;
  const current = reading?.currentMa;
  return (
    <div className="battery">
      <strong>{voltage == null ? "Voltage unavailable" : `${(voltage / 1000).toFixed(2)} V`}</strong>
      <small>{current == null ? "Current unavailable" : `Drawing ${current} mA`}</small>
    </div>
  );
}

function ManagerStatus() {
  const [version, setVersion] = useState<string>();
  const [latency, setLatency] = useState<number | null>();
  useEffect(() => {
    const controller = new AbortController();
    let timer: number;
    async function measure() {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(4000)]);
      const start = performance.now();
      try {
        const result = await api("manager/ping", undefined, "GET", signal);
        if (controller.signal.aborted) return;
        setLatency(Math.round(performance.now() - start));
        setVersion(result.version);
      } catch {
        if (controller.signal.aborted) return;
        setLatency(null);
      }
      timer = window.setTimeout(measure, 5000);
    }
    measure();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, []);
  return (
    <div className="manager-status">
      <strong>AeroSentinel</strong>
      <span title={version}>{version ?? "—"}</span>
      <span title="Incident manager round-trip time">
        ({latency === undefined ? "…" : latency === null ? "Unavailable" : `${latency} ms`})
      </span>
    </div>
  );
}

function Website({ user }: { user: Account }) {
  const [path, route] = useState(location.pathname + location.search);
  const [menu, toggle] = useState(false);
  const [devices, setDevices] = useState(sensors);
  const cases = incidents;


  const url = new URL(path, location.origin);
  const page = url.pathname.split("/")[1],
    id = url.searchParams.get("id");
  const admin = user.role === "administrator",
    manage = user.role !== "reviewer";
  const telemetry = useTelemetry(!page || page === "drone");
  const position = telemetry?.position;
  const drone: [number, number] | null = position
    ? [position.longitude, position.latitude]
    : null;
  const inventory = useSensors(!page || page === "sensors" ? path : null);
  const record = inventory.devices?.find((d) => d.device_id === id);
  const [registration, setRegistration] = useState<string>();
  // Device Actions owns the one-time token once the detail view mounts.
  useEffect(() => {
    if (record) setRegistration(undefined);
  }, [record]);
  const sensor = devices.find((d) => d.id === id);
  function reset() {
    setRegistration(undefined);
    route(location.pathname + location.search);
    toggle(false);

    scrollTo(0, 0);
  }
  function go(url: string) {
    history.pushState(null, "", url);
    reset();
  }
  useEffect(() => {
    window.onpopstate = reset;
    return () => {
      window.onpopstate = null;
    };
  }, []);
  function link(label: string, url: string) {
    return (
      <a
        href={url}
        onClick={(e) => {
          if (!e.ctrlKey && !e.metaKey) {
            e.preventDefault();
            go(url);
          }
        }}
      >
        {label}
      </a>
    );
  }
  function label(d: Pick<Sensor, "name" | "area">) {
    return d.name + " (" + d.area + ")";
  }
  function name(key: string) {
    const d = devices.find((d) => d.id === key);
    return d ? label(d) : key + " (deleted)";
  }
  function list(rows: Incident[]) {
    return rows.map((c) => (
      <IncidentLink className="case" key={c.id} id={c.id} go={go}>
        #{c.id} {c.title} {!sensor && name(c.sensor)}
        <span>
          <Status open={c.open} />  | {" "}
          <Severity value={c.priority} />  |  {c.date}
        </span>
      </IncidentLink>
    ));
  }
  function content() {
    if (page === "settings") return <Settings user={user} />;
    if (page === "incidents") {
      const incidentId = Number(id);
      if (Number.isSafeInteger(incidentId) && incidentId > 0 && String(incidentId) === id) {
        return <Details key={id} id={incidentId} back={() => go("/incidents")}
          manage={manage} username={user.username} go={go} />;
      }
      return <IncidentList go={go} />;
    }
    if (page === "sensors") {
      if (!inventory.devices)
        return (
          <p role="status">
            {inventory.failed
              ? "Sensor data unavailable. Retrying…"
              : "Loading sensors…"}
          </p>
        );
      if (!id)
        return (
          <SensorList
            devices={inventory.devices}
            manage={manage}
            go={go}
            created={(device, token) => {
              go("/sensors?id=" + encodeURIComponent(device));
              setRegistration(token);
            }}
          />
        );
      if (record || sensor) {
        const info = record?.system_info;
        const pending = record && !record.enrolled_at;
        const patch = (data: Partial<Sensor>) =>
          setDevices(
            devices.map((d) => (d === sensor ? { ...d, ...data } : d)),
          );
        return (
          <div className="columns sensor-detail">
            <div>
              <h1 className="title">
                <button
                  className="plain"
                  aria-label="Back to sensors"
                  onClick={() => go("/sensors")}
                >
                  <ArrowLeft />
                </button>
                Sensor {record?.device_id ?? sensor?.name}
              </h1>
              {record ? (
                <p className="muted">
                  {sensorStatus(record)}  |  {record.zone_id}  |  {record.ip}
                  <br />
                  Sensor → manager {record.metrics?.clock_skew
                    ? "unavailable (check clock sync)"
                    : record.metrics?.one_way_ms == null
                      ? "unavailable"
                      : `${record.metrics.one_way_ms} ms`}
                  {record.metrics && (
                    <>  |  Up {uptime(record.metrics.host_uptime_seconds)}</>
                  )}
                  {info && (
                    <>
                      <br />
                      Sources:{" "}
                      {info.sources
                        .map((source) => source.description)
                        .join(", ") || "None"}
                      <br />
                      Software version {info.version}
                      {info.cpu_count != null && (
                        <>  |  CPUs: {info.cpu_count}</>
                      )}
                      {info.memory_total_bytes != null && (
                        <>
                            |  Memory:{" "}
                          {(info.memory_total_bytes / 2 ** 30).toFixed(2)} GiB
                        </>
                      )}
                    </>
                  )}
                </p>
              ) : (
                sensor && (
                  <p className="muted">
                    {sensor.archived ? "Archived" : <Connectivity online />}  | {" "}
                    {sensor.sources}  |  Up {sensor.uptime} days
                    <br />
                    172.20.1.82  |  Software version {sensor.version}
                  </p>
                )
              )}
              {pending ? (
                manage ? (
                  <>
                    <h2>Register this sensor</h2>
                    <ol>
                      <li>
                        Download{" "}
                        <a href="https://github.com/voidedstarlight/aerosentinel/releases/latest/download/install-sensor.sh">
                          install-sensor.sh
                        </a>{" "}
                        to an empty directory on the sensor.
                      </li>
                      <li>
                        In that directory, run{" "}
                        <code>bash install-sensor.sh</code>.
                      </li>
                      <li>
                        Enter the manager address (
                        <code>{location.hostname}</code>) when prompted.
                      </li>
                      <li>
                        Copy the entire registration token from Device Actions
                        below and paste it at the token prompt. Generate a token
                        first if needed.
                      </li>
                    </ol>
                  </>
                ) : (
                  <p>
                    Ask a maintenance user or administrator to register this
                    sensor.
                  </p>
                )
              ) : (
                <Suspense fallback={<p>Loading metrics…</p>}>
                  <SensorCharts key={id} device={id} />
                </Suspense>
              )}
              {manage && record && (
                <Registration
                  key={id + (pending ? ":new" : ":registered")}
                  record={record}
                  initial={pending ? registration : undefined}
                  admin={admin}
                  go={go}
                  refresh={inventory.refresh}
                />
              )}
              {manage && !record && sensor && (
                <section>
                  <h2>Device Actions</h2>
                  {(["name", "area"] as const).map((field) => (
                    <div className="action" key={field}>
                      {field === "name" ? "Sensor" : "Area"} name:{" "}
                      <mark>{sensor[field]}</mark>
                      <button
                        onClick={() => {
                          const value = prompt("Rename", sensor[field])?.trim();
                          if (value) patch({ [field]: value });
                        }}
                      >
                        Rename
                      </button>
                    </div>
                  ))}
                  <Token key={sensor.id} />
                  <p>
                    <button
                      className="amber"
                      onClick={() => patch({ archived: !sensor.archived })}
                    >
                      {sensor.archived ? "Restore" : "Archive"} sensor
                    </button>
                  </p>
                  {admin && (
                    <button
                      className="danger"
                      onClick={() => {
                        if (confirm("Delete this sensor?")) {
                          setDevices(devices.filter((d) => d !== sensor));
                          go("/sensors");
                        }
                      }}
                    >
                      Delete sensor
                    </button>
                  )}
                </section>
              )}
            </div>
            <div>
              {record ? (
                record.longitude != null && record.latitude != null ? (
                  <SensorLocation
                    zone={record.zone_id}
                    hasOpenIncidents={record.incidents.length > 0}
                    point={[record.longitude, record.latitude]}
                  />
                ) : (
                  !pending && <p>Location unavailable</p>
                )
              ) : (
                <>
                  <h2>{sensor?.area}</h2>
                  <Mini kind={id} />
                </>
              )}
              {!pending && (
                <>
                  <h2>Incidents on this sensor</h2>
                  {record ? (
                    <IncidentList key={id} device={id} go={go} />
                  ) : (
                    list(cases.filter((c) => c.sensor === id))
                  )}
                  {record && <SensorCameras sensor={record} />}
                </>
              )}
            </div>
          </div>
        );
      }
      return <p>Sensor not found.</p>;
    }
    const mission = telemetry?.mission;
    if (page === "drone")
      return (
        <div className={mission ? "columns mission" : "columns"}>
          <div>
            <h1>Drone {mission?.verify_only ? "assignment check" : mission ? "on Mission" : !telemetry?.ground.online ? "status unavailable" : "on Standby"}</h1>
            <ServiceStatus name="Companion computer" service={telemetry && telemetry.companion} />
            <ServiceStatus name="Ground station" service={telemetry && telemetry.ground} />
            <GroundStations user={user} />
            {mission ? (
              <>
                <h2>{mission.verify_only ? "Verifying assignment" : "Current mission"}</h2>
                <button
                  className="case plain"
                  onClick={() => go("/incidents?id=" + mission.incident_id)}
                >
                  #{mission.incident_id} {mission.sensor_id}
                  <FlightStatus flight={mission} />
                </button>
                {mission.state === "unconfirmed" && <p role="alert">Launch unconfirmed. Check aircraft and arming state in QGroundControl.</p>}
                <FpvCamera />
                {mission.verify_only
                  ? <p>Keep PX4 disarmed until both readbacks finish.</p>
                  : <p>Monitor PX4 and use the ground station for manual override.</p>}
              </>
            ) : (
              <>
                <h2>Recent missions</h2>
                <Missions rows={(telemetry?.recent ?? []).map((row) => (
                  <IncidentLink className="case" key={row.requested_at} id={row.incident_id} go={go}>
                    #{row.incident_id} {row.sensor_id}
                    <FlightStatus flight={row} />
                  </IncidentLink>
                ))} />
              </>
            )}

          </div>
          <div>
            <h2>Drone GPS</h2>
            <CampusMap mini>
              {drone && <DronePin point={drone} follow />}
            </CampusMap>
            <small>
              {position
                ? `${position.latitude.toFixed(6)}, ${position.longitude.toFixed(6)}`
                : "GPS unavailable"}
            </small>
            <h2>Battery</h2>
            <DroneBattery reading={telemetry?.battery ?? null} />
            {mission ? (
              <h2>{mission.verify_only ? "Loiter preview paused during assignment check." : "Loiter preview paused during mission. Recording starts automatically."}</h2>
            ) : (
              <>
                <FpvCamera />
                <LoiterCamera />
              </>
            )}
          </div>
          <Suspense fallback={<p>Loading metrics…</p>}>
            <DroneCharts />
          </Suspense>
        </div>
      );
    const mapped = (inventory.devices ?? []).flatMap((d) =>
      d.longitude == null || d.latitude == null
        ? []
        : [
            {
              id: d.device_id,
              area: d.zone_id,
              name: d.device_id,
              point: [d.longitude, d.latitude] as [number, number],
              incidents: d.incidents.length,
            },
          ],
    );
    return (
      <CampusMap>
        <FitSensors points={mapped.map((d) => d.point)} drone={drone} />
        {drone && <DronePin point={drone} />}
        {mapped.map((d) => {
          const n = d.incidents;
          return (
            <Pin key={d.id} id={d.id} point={d.point}>
              <button
                className={"marker " + (n ? "alert" : "normal")}
                onClick={() => go("/sensors?id=" + encodeURIComponent(d.id))}
                aria-label={label(d)}
              >
                <span>
                  <img
                    src={"/assets/" + (n ? "red" : "green") + ".svg"}
                    alt=""
                  />
                  {label(d)}
                  <small>
                    {n} open incident{n === 1 ? "" : "s"}
                  </small>
                </span>
              </button>
            </Pin>
          );
        })}
      </CampusMap>
    );
  }
  return (
    <>
      <ChangeNotice go={go} />
      <nav className={(menu ? "expanded " : "") + (!page ? "onmap" : "")}>
        <div className="nav-heading">
          <button
            aria-label="Menu"
            aria-expanded={menu}
            className="plain"
            onClick={() => toggle(!menu)}
          >
            {menu ? <X /> : page ? <Menu /> : null}
          </button>
          {menu && <ManagerStatus />}
        </div>
        {menu && (
          <div className="nav-links">
            {Object.entries({ "": "Map", ...pages }).map(([key, title]) => (
              <span key={key} className={page === key ? "active" : ""}>
                {link(title, "/" + key)}
              </span>
            ))}
            <button
              className="plain"
              aria-label="Sign out"
              onClick={async () => {
                await api("logout", {});
                location.assign("/");
              }}
            >
              <LogOut />
            </button>
          </div>
        )}
      </nav>
      <main
        key={path}
        className={page ? "page" : "atlas"}
        onClick={() => toggle(false)}
      >
        {content()}
      </main>
    </>
  );
}
createRoot(document.getElementById("root")!).render(<App />);
