import React, { useState, useEffect } from "react";
import { createRoot } from "react-dom/client";
import {
  Radar,
  RadioTower,
  Layers,
  LogOut,
  ArrowRight,
  Plus,
  ShieldCheck,
  UserPlus,
  Thermometer,
  Pencil,
  X,
  Activity,
  Video,
  KeyRound,
} from "lucide-react";
import "./style.css";
import pages from "./pages.json";

import type { NodeInfo, Dashboard } from "@aerosentinel/types";
type Page = keyof typeof pages;
const pageIcons = {
  incidents: Layers,
  "edge-nodes": RadioTower,
  drone: Video,
  "ground-stations": KeyRound,
  staff: UserPlus,
};
const pageIds = Object.keys(pages) as Page[];
const page = pageIds.find((id) =>
  [`/${id}`, `/${id}/`, `/${id}/index.html`].includes(location.pathname),
) ?? "incidents";
const requiresAdmin = (id: Page) => id === "ground-stations" || id === "staff";
const date = (time: string) => new Date(time).toLocaleString();
function Brand() {
  return (
    <strong className="brand">
      <Radar />
      AeroSentinel
    </strong>
  );
}
function Illustration() {
  return (
    <svg className="radar" viewBox="-320 -320 640 640" aria-hidden>
      <defs>
        <pattern id="grid" width="40" height="40" patternUnits="userSpaceOnUse">
          <path d="M40 0H0V40" stroke="#9bf3ed" opacity=".12" fill="none" />
        </pattern>
        <linearGradient id="beam" x2="1" y2=".5">
          <stop stopColor="#49ffde" stopOpacity="0" />
          <stop offset="1" stopColor="#49ffde" stopOpacity=".36" />
        </linearGradient>
      </defs>
      <circle r="310" fill="url(#grid)" />
      <g stroke="#69eede" fill="none" opacity=".38">
        {[60, 120, 180, 240, 300].map((r) => (
          <circle key={r} r={r} />
        ))}
        <path d="M-310 0H310M0 -310V310" strokeDasharray="5 6" />
        {Array.from({ length: 120 }, (_, i) => (
          <path
            key={i}
            transform={"rotate(" + i * 3 + ")"}
            d={i % 5 ? "M0 -292v5" : "M0 -295v14"}
          />
        ))}
      </g>
      <path d="M0 0L-60 -294A300 300 0 0 1 260 -150Z" fill="url(#beam)" />
      <path d="M0 0L260 -150" stroke="#54ebca" strokeWidth="2" />
      {[
        [0, 0],
        [143, -115],
        [-95, -69],
        [62, 136],
        [-165, 80],
      ].map(([x, y]) => (
        <g key={x} transform={"translate(" + x + " " + y + ")"} fill="#6bffe0">
          <circle r="17" opacity=".18" />
          <circle r="6" />
        </g>
      ))}
    </svg>
  );
}

function LiveStreamPlayer({ path, title }: { path: string; title: string }) {
  return <iframe className="stream-viewer" title={title}
    src={`/media/view/${encodeURIComponent(path)}/?muted=true&autoplay=true&playsInline=true`}
    allow="autoplay; fullscreen" allowFullScreen />;
}

function SourceViewer({ device, source }: {
  device: string;
  source: NodeInfo["sources"][number];
}) {
  const [watch, setWatch] = useState(false);
  const [path, setPath] = useState("");
  const [error, setError] = useState("");
  const name = source.name;
  useEffect(() => {
    if (!watch) return;
    const controller = new AbortController();
    async function renew() {
      try {
        const response = await fetch(`/api/streams/${device}/${name}`, {
          method: "POST", headers: { "X-AeroSentinel": "1" }, signal: controller.signal,
        });
        if (!response.ok) throw Error();
        const result = await response.json();
        setPath(result.path);
        setError("");
      } catch {
        if (!controller.signal.aborted) setError("Source unavailable. Retrying…");
      }
    }
    void renew();
    const timer = window.setInterval(renew, 10000);
    return () => {
      controller.abort();
      window.clearInterval(timer);
    };
  }, [device, name, watch]);

  return <section>
    <div className="row">
      <h3>{device} · {name}</h3>
      <button onClick={() => {
        setWatch(!watch);
        setError("");
        setPath("");
      }} disabled={!watch && source.status !== "ready"}>
        {watch ? "Close" : "View live"}
      </button>
    </div>
    <p>{source.status} · {source.stream}</p>
    {watch && (error ? <p>{error}</p> : path && source.stream === "live"
      ? <LiveStreamPlayer path={path} title={device + " " + name} />
      : <p>{source.stream === "failed" ? "Connection failed. Retrying…" : "Connecting…"}</p>)}
  </section>;
}

function App() {
  const [data, set] = useState<Dashboard | null>(null),
    [error, fail] = useState(""),
    [selected, select] = useState<number>(),
    [edit, open] = useState<Partial<NodeInfo>>(),
    [filter, filterBy] = useState("All");
  const [enrollment, showEnrollment] = useState<{
    device: string;
    token: string;
  }>();
  const [busy, setBusy] = useState(false);
  const [groundBundle, showGroundBundle] = useState<{
    station: string;
    bundle: string;
    expires: string;
  }>();
  const [groundBusy, setGroundBusy] = useState(false);

  async function manageGround(station: string, revoke = false) {
    fail("");
    showGroundBundle(undefined);
    setGroundBusy(true);
    try {
      if (revoke) {
        await api("ground-stations/" + encodeURIComponent(station) + "/revoke", {});
      } else {
        const { bundle, expires } = await api("ground-stations", { station_id: station });
        showGroundBundle({ station, bundle, expires });
      }
    } catch (err) {
      fail((err as Error).message);
    } finally {
      setGroundBusy(false);
    }
  }
  async function manage(
    device: string,
    action: "token" | "disable" | "rotate",
  ) {
    if (
      action !== "token" &&
      !window.confirm(
        action === "disable"
          ? "Disconnect " + device + " and revoke its access?"
          : "Disconnect " +
              device +
              " now? Run the installer with the new token to reconnect.",
      )
    )
      return;
    fail("");
    showEnrollment(undefined);
    setBusy(true);
    try {
      const { token } = await api("nodes/" + device + "/" + action, {});
      if (token) showEnrollment({ device, token });
    } catch (err) {
      fail((err as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function api(url: string, body?: object, method = "POST") {
    const response = await fetch(
      "/api/" + url,
      body
        ? {
            method,
            headers: {
              "Content-Type": "application/json",
              "X-AeroSentinel": "1",
            },
            body: JSON.stringify(body),
          }
        : {},
    );
    if (response.status === 401) {
      set(null);
      showEnrollment(undefined);
      showGroundBundle(undefined);
    }
    const result = await response.json();
    if (!response.ok) throw Error(result.error);
    return result;
  }
  async function load() {
    try {
      const result: Dashboard = await api("dashboard");
      set(result);
    } catch (e) {
      if ((e as Error).message !== "Sign in required")
        fail("Could not refresh dashboard");
    }
  }
  const [updatesOnline, setUpdatesOnline] = useState(false);
  const signedIn = !!data;
  const accessDenied = !!data && !data.user.admin && requiresAdmin(page);
  useEffect(() => {
    if (accessDenied) location.replace("/incidents");
  }, [accessDenied]);
  useEffect(() => {
    if (!signedIn) {
      void load();
      return;
    }
    let stopped = false;
    let socket: WebSocket;
    let retry: ReturnType<typeof setTimeout>;
    function connect() {
      socket = new WebSocket("wss://" + location.host + "/api/dashboard/socket");
      socket.onmessage = (event) => {
        if (stopped) return;
        const snapshot: Dashboard = JSON.parse(event.data);
        set(snapshot);
        setUpdatesOnline(true);
      };
      socket.onclose = (event) => {
        if (stopped) return;
        setUpdatesOnline(false);
        if (event.code === 1008) {
          set(null);
          showGroundBundle(undefined);
          showEnrollment(undefined);
        } else {
          retry = setTimeout(connect, 2000);
        }
      };
    }
    connect();
    return () => {
      stopped = true;
      clearTimeout(retry);
      socket.close();
    };
  }, [signedIn]);
  function submit(path: string, done?: () => void) {
    return async (e: React.FormEvent<HTMLFormElement>) => {
      e.preventDefault();
      const form = e.currentTarget;
      fail("");
      try {
        await api(
          path,
          Object.fromEntries(new FormData(form)),
          path === "nodes" ? "PUT" : "POST",
        );
        form.reset();
        done?.();
        if (path === "login") await load();
      } catch (e) {
        fail((e as Error).message);
      }
    };
  }
  const fields = (
    <>
      <label>
        Username
        <input name="username" autoComplete="username" required />
      </label>
      <label>
        Password
        <input
          name="password"
          type="password"
          autoComplete={data ? "new-password" : "current-password"}
          minLength={12}
          required
        />
      </label>
    </>
  );
  const warning = error && <p role="alert">{error}</p>;
  if (accessDenied) return null;
  if (!data)
    return (
      <div className="login">
        <aside>
          <Brand />
          <Illustration />
          <small>01 &nbsp; / &nbsp; CAMPUS SECURITY</small>
        </aside>
        <main>
          <form onSubmit={submit("login")}>
            <ShieldCheck size={34} color="#087969" />
            <h1>Staff sign in</h1>
            <p>Access the AeroSentinel incident manager.</p>
            {fields}
            {warning}
            <button>
              Sign in <ArrowRight />
            </button>
          </form>
        </main>
      </div>
    );
  const { nodes, cases, user } = data;
  const pendingGroundBundle = groundBundle &&
    Date.parse(groundBundle.expires) > Date.now() &&
    data.groundStations?.some((station) =>
      station.station_id === groundBundle.station &&
      station.enrollment_expires === groundBundle.expires,
    ) ? groundBundle : undefined;
  const visible = cases.filter((c) => filter === "All" || filter === c.status);
  const active = visible.find((c) => c.id === selected) ?? visible[0];

  const obs = active?.observation;
  return (
    <>
      <header>
        <Brand />
        <nav>
          {pageIds.filter((id) => user.admin || !requiresAdmin(id)).map((id) => {
            const Icon = pageIcons[id];
            return (
              <a key={id} href={`/${id}`} aria-current={page === id ? "page" : undefined}>
                <Icon />
                {pages[id]}
              </a>
            );
          })}
        </nav>
        <span>{user.username}</span>
        <button
          aria-label="Sign out"
          onClick={async () => {
            try {
              await api("logout", {});
              location.reload();
            } catch {
              fail("Sign out failed");
            }
          }}
        >
          <LogOut />
        </button>
      </header>
      <main className="dashboard">
        <div className="row">
          <h1>{pages[page]}</h1>
          <span className={"badge " + (data.connected ? "live" : "")}>
            <Activity /> MQTT {data.connected ? "connected" : "offline"}
          </span>
        </div>
        {warning}
        {page === "incidents" ? (
          <>
            <div className="row">
              <p>Latest 100 observations · {updatesOnline ? "Live updates" : "Reconnecting"}</p>
              <select
                aria-label="Filter cases"
                value={filter}
                onChange={(e) => {
                  filterBy(e.target.value);
                  select(undefined);
                }}
              >
                {["All", "Open", "Acknowledged", "Under review", "Closed"].map(
                  (s) => (
                    <option key={s}>{s}</option>
                  ),
                )}
              </select>
            </div>
            {!active ? (
              <section>
                <Layers />
                <h2>No matching incidents</h2>
                <p>
                  {nodes.length
                    ? "Waiting for matching sensor observations."
                    : "Register a device in Edge nodes to receive observations."}
                </p>
              </section>
            ) : (
              <div className="split">
                <div className="feed">
                  {visible.map((c) => (
                    <button
                      key={c.id}
                      className={active.id === c.id ? "chosen" : ""}
                      onClick={() => select(c.id)}
                    >
                      <div className="row">
                        #{c.id} · {c.observation.zone_id}
                        <span className="badge">{c.status}</span>
                      </div>
                      <p>
                        {c.observation.value} °C · {c.device_id} ·{" "}
                        {date(c.received_at)}
                      </p>
                    </button>
                  ))}
                </div>
                <section key={active.id}>
                  <small>
                    INCIDENT #{active.id} {obs.mock ? " / MOCK" : ""}
                  </small>
                  <h2>
                    <Thermometer /> Surface temperature · {obs.value} °C
                  </h2>
                  <p>
                    {active.device_id} / {obs.zone_id} · {obs.rule_revision}
                  </p>
                  <p>
                    Observed {date(obs.observed_at)}
                    <br />
                    Received {date(active.received_at)}
                    <br />
                    Calibration {obs.quality.calibration} · Clock{" "}
                    {obs.quality.clock_synced ? "synced" : "unsynced"}
                  </p>
                  <h3>Asset references</h3>
                  {active.assets?.map((a) => (
                    <p key={a.asset_id}>
                      {a.asset_id} · {a.state}
                    </p>
                  )) ?? <p>No assets attached</p>}
                  {active.status !== "Closed" && (
                    <form
                      onFocus={() => select(active.id)}
                      onSubmit={submit("incidents/" + active.id)}
                    >
                      <label>
                        Review note
                        <textarea
                          required
                          name="note"
                          maxLength={2000}
                        />
                      </label>
                      <div className="row">
                        <select
                          name="status"
                          aria-label="Case status"
                          defaultValue={
                            active.status === "Open"
                              ? "Acknowledged"
                              : active.status
                          }
                        >
                          <option>Acknowledged</option>
                          <option>Under review</option>
                          <option>Closed</option>
                        </select>
                        <button>Save review</button>
                      </div>
                    </form>
                  )}
                  {active.history?.map((r, i) => (
                    <article key={i}>
                      <b>
                        {r.status} · {r.username}
                      </b>
                      <p>
                        {date(r.updated_at)} — {r.note}
                      </p>
                    </article>
                  ))}
                </section>
              </div>
            )}
          </>
        ) : page === "ground-stations" ? (
          <>
            <section>
              <h2>Enroll a ground station</h2>
              <form onSubmit={(event) => {
                event.preventDefault();
                const station = new FormData(event.currentTarget).get("station_id");
                if (typeof station === "string") void manageGround(station);
              }}>
                <label>
                  Station ID
                  <input name="station_id" required maxLength={64}
                    pattern="[A-Za-z0-9_\-]+" placeholder="ground-01" />
                </label>
                <button disabled={groundBusy}>Generate enrollment bundle</button>
              </form>
              {pendingGroundBundle && (
                <article>
                  <p>Single-use bundle for {pendingGroundBundle.station} expires {date(pendingGroundBundle.expires)}.</p>
                  <p>Run the installer on the ground station and paste the bundle when prompted.</p>
                  <label>
                    Install command
                    <textarea readOnly onFocus={(event) => event.target.select()}
                      value={"bash ~/Downloads/install-ground.sh " + window.location.hostname.replace(/[\[\]]/g, "")} />
                  </label>
                  <label>
                    Enrollment bundle
                    <textarea readOnly onFocus={(event) => event.target.select()} value={pendingGroundBundle.bundle} />
                  </label>
                  <button onClick={() => showGroundBundle(undefined)}>Hide bundle</button>
                </article>
              )}
            </section>
            {data.groundStations?.map((station) => {
              const pending = station.enrollment_expires &&
                Date.parse(station.enrollment_expires) > Date.now();
              return (
                <section key={station.station_id}>
                  <div className="row">
                    <h2>{station.station_id}</h2>
                    <span className="badge">
                      {station.enrolled ? "Enrolled" : pending ? "Awaiting enrollment" : "Inactive"}
                    </span>
                  </div>
                  <div className="device-actions">
                    <button disabled={groundBusy} onClick={() => manageGround(station.station_id)}>
                      Issue new bundle
                    </button>
                    {(station.enrolled || pending) && (
                      <button className="revoke" disabled={groundBusy} onClick={() => {
                        if (window.confirm("Revoke access for " + station.station_id + "?")) {
                          void manageGround(station.station_id, true);
                        }
                      }}>
                        Revoke access
                      </button>
                    )}
                  </div>
                </section>
              );
            })}
          </>
        ) : page === "drone" ? (
          <>
            <section>
              <h2>Live FPV</h2>
              {!updatesOnline ? <p>Reconnecting to status updates</p> :
                data.feeds?.length ? data.feeds.map((feed) => (
                  <p key={feed.station}>
                    {feed.station} · {({
                      off: "Off", starting: "Starting", live: "Publishing", interrupted: "Interrupted",
                    })[feed.status]}
                  </p>
                )) : <p>No ground station connected</p>}
              <LiveStreamPlayer path={data.groundPath} title="Live drone FPV" />
            </section>
            {nodes.filter(n => n.enabled).flatMap(n => n.sources.filter(s => s.streamable).map(s =>
              <SourceViewer key={n.device_id + "/" + s.name} device={n.device_id} source={s} />
            ))}
            <section>
              <div className="row">
                <h2>Drone 01</h2>
                <span className="badge">Simulated data</span>
              </div>
              <dl className="drone-status">
                <div><dt>Flight status</dt><dd>Grounded</dd></div>
                <div><dt>Battery</dt><dd>92%</dd></div>
              </dl>
            </section>
          </>
        ) : page === "edge-nodes" ? (
          <>
            <div className="row">
              <p>{nodes.length} registered devices</p>
              {user.admin && (
                <button onClick={() => open({})}>
                  <Plus /> Add node
                </button>
              )}
            </div>
            {edit && (
              <section key={edit.device_id ?? "new"}>
                <div className="row">
                  <h2>{edit.device_id ? "Edit" : "Register"} node</h2>
                  <button aria-label="Cancel" onClick={() => open(undefined)}>
                    <X />
                  </button>
                </div>
                <form onSubmit={submit("nodes", () => open(undefined))}>
                  <label>
                    Device ID
                    <input
                      required
                      name="device_id"
                      readOnly={!!edit.device_id}
                      defaultValue={edit.device_id}
                      placeholder="pi07"
                    />
                  </label>
                  <label>
                    Observation zone
                    <input
                      required
                      name="zone_id"
                      defaultValue={edit.zone_id}
                      placeholder="east-yard"
                    />
                  </label>
                  <label>
                    IP address
                    <input
                      required
                      name="ip"
                      defaultValue={edit.ip}
                      placeholder="192.168.1.7"
                    />
                  </label>
                  <button>Save node</button>
                </form>
              </section>
            )}
            {nodes.map((n) => (
              <section key={n.device_id}>
                <div className="row">
                  <h2>
                    <RadioTower /> {n.device_id}
                  </h2>
                  {user.admin && (
                    <button onClick={() => open(n)}>
                      <Pencil /> Edit
                    </button>
                  )}
                </div>
                <p>
                  {n.ip} · {n.zone_id}
                </p>
                {n.sources.map(source => <p key={source.name}>
                  {source.name} · {n.enabled && n.last_seen && Date.now() - Date.parse(n.last_seen) < 90000
                    ? source.status : "unknown"}
                </p>)}
                <div className="row">
                  <span
                    className={
                      "badge " +
                      (n.enabled &&
                      n.last_seen &&
                      Date.now() - Date.parse(n.last_seen) < 90000
                        ? "live"
                        : "")
                    }
                  >
                    {!n.enabled
                      ? "Disabled"
                      : n.last_seen
                        ? Date.now() - Date.parse(n.last_seen) < 90000
                          ? "Online"
                          : "Offline"
                        : n.enrolled_at
                          ? "Awaiting heartbeat"
                          : "Awaiting enrollment"}
                  </span>
                  <span>
                    Last heartbeat {n.last_seen ? date(n.last_seen) : "never"} ·
                    Pending {n.pending ?? "—"}
                  </span>
                </div>
                {user.admin && (
                  <>
                    <div className="device-actions">
                      <button
                        disabled={busy}
                        onClick={() => manage(n.device_id, "token")}
                      >
                        Generate enrollment token
                      </button>
                      {n.enabled && (
                        <button
                          disabled={busy}
                          onClick={() => manage(n.device_id, "rotate")}
                        >
                          Rotate credentials
                        </button>
                      )}
                      {(n.enabled ||
                        (n.token_expires &&
                          Date.parse(n.token_expires) > Date.now())) && (
                        <button
                          className="revoke"
                          disabled={busy}
                          onClick={() => manage(n.device_id, "disable")}
                        >
                          {n.enabled ? "Disable node" : "Cancel enrollment"}
                        </button>
                      )}
                    </div>
                    {n.token_expires &&
                      Date.parse(n.token_expires) > Date.now() && (
                        <article>
                          <p>
                            Single-use token expires {date(n.token_expires)}.
                            Redeeming it replaces the password and enables this
                            node.
                          </p>
                          {enrollment?.device === n.device_id && (
                            <>
                              <label>
                                Sensor installation command
                                <textarea
                                  readOnly
                                  onFocus={(e) => e.target.select()}
                                  value={
                                    "bash ~/Downloads/install-sensor.sh " +
                                    window.location.hostname.replace(
                                      /[\[\]]/g,
                                      "",
                                    ) +
                                    " " +
                                    enrollment.token
                                  }
                                />
                              </label>
                              <button onClick={() => showEnrollment(undefined)}>
                                Hide token
                              </button>
                            </>
                          )}
                        </article>
                      )}
                  </>
                )}
              </section>
            ))}
          </>
        ) : (
          <section>
            <h2>Create reviewer account</h2>
            <p>
              Reviewers can read all cases and record decisions. Use 12–72 bytes
              for passwords.
            </p>
            <form onSubmit={submit("users", () => location.assign("/incidents"))}>
              {fields}
              <button>Create account</button>
            </form>
          </section>
        )}
      </main>
    </>
  );
}
createRoot(document.getElementById("root")!).render(<App />);
