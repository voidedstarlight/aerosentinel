import { lazy, Suspense, useState } from "react";
import {
  ArrowUp, ClipboardCheck, FileCheck, FileUpload, MapPin, Plus, ScrollText, Video, VideoOff,
} from "@coolicons/react";
import { LngLat } from "maplibre-gl";
import { api, type Account } from "./accounts";
import { CampusMap, DronePin, MissionRoute } from "./CampusMap";
import { GroundStations, type RegistrationState } from "./GroundStations";
import type { Service } from "./Connectivity";
import { FpvCamera, LoiterCamera } from "./SensorCameras";
import { IncidentLink } from "./IncidentLink";
import { Status } from "./panels";
import { uptime } from "./inventory";

const DroneCharts = lazy(async () => ({
  default: (await import("./SensorCharts")).DroneCharts,
}));
type Flight = {
  mission_id: string;
  preview?: {
    mode: "physical" | "hitl";
    state: "uploading" | "ready" | "failed" | "expired";
    origin?: Point;
  };
  incident_id: number;
  sensor_id: string;
  state: string;
  latitude: number;
  longitude: number;
  status: string;
  summary: string | null;
  verify_only: boolean;
  requested_at: string;
  requested_by: string | null;
  approved_by: string | null;
  approved_at: string | null;
  preparing_at: string | null;
  assignment_sent_at: string | null;
  px4_at: string | null;
  companion_at: string | null;
  airborne_at: string | null;
  arrived_at: string | null;
  recording_started_at: string | null;
  recording_ended_at: string | null;
  landed_at: string | null;
  readback: "both" | "px4" | null;
};
export type Telemetry = {
  mission: Flight | null;
  recent: Flight[];
  ground: Service;
  companion: Service & { wifi: boolean };
  position: { latitude: number; longitude: number } | null;
  battery: {
    percent: number | null;
    currentMa: number | null;
    voltageMv?: number | null;
  } | null;
};
type Go = (url: string) => void;
type Point = [number, number];
const date = (value: string) => new Date(value).toLocaleString();

function LinkStatus({ name, service }: { name: string; service?: Service }) {
  const up = service?.metrics?.host_uptime_seconds;
  return (
    <div className="drone-link">
      <span className={service?.online ? "dot online" : "dot"} />
      <strong>
        {name}{" "}
        {service ? (service.online ? "online" : "offline") : "unavailable"}
      </strong>
      {service?.online &&
        "wifi" in service &&
        (service.wifi ? " (WiFi)" : " (MAVLink)")}
      {up != null && <span className="muted">　up {uptime(up)}</span>}
    </div>
  );
}

function Battery({ reading }: { reading: Telemetry["battery"] }) {
  const percent = reading?.percent;
  return (
    <section>
      <h2>Battery</h2>
      <div className="battery">
        {percent != null && <div style={{ width: percent + "%" }} />}
        <strong>
          {reading?.voltageMv == null
            ? "Voltage unavailable"
            : (reading.voltageMv / 1000).toFixed(1) + " V"}
          {percent != null && " · " + percent + "%"}
        </strong>
        <small>
          {reading?.currentMa == null
            ? "Current unavailable"
            : "Drawing " + reading.currentMa + " mA"}
        </small>
      </div>
    </section>
  );
}

function History({ rows, go }: { rows: Flight[]; go: Go }) {
  const [all, setAll] = useState<Flight[]>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  async function toggle() {
    if (all) return setAll(undefined);
    setBusy(true);
    setFailed(false);
    try {
      setAll(rows.length < 25 ? rows : await api("drone/history"));
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }
  return (
    <section>
      <h2>Recent missions</h2>
      {!rows.length && <p>No recent missions.</p>}
      <div className={!all && rows.length > 1 ? "fade" : ""}>
        {(all ?? rows.slice(0, 2)).map((f) => {
          const duration =
            f.airborne_at &&
            f.landed_at &&
            Math.round(
              (Date.parse(f.landed_at) - Date.parse(f.airborne_at)) / 1000,
            );
          return (
            <IncidentLink
              key={f.mission_id}
              id={f.incident_id}
              go={go}
              className="case"
            >
              #{f.incident_id}　{f.sensor_id}{" "}
              {f.summary && "(" + f.summary + ")"}
              <span>
                <Status open={f.status !== "Closed"} />　
                {f.verify_only ? "Assignment check · " : ""}
                {f.state}　{f.landed_at ? "Landed " : "Requested "}
                {date(f.landed_at ?? f.requested_at)}
                {typeof duration === "number" &&
                  duration >= 0 &&
                  "　Flight time " +
                    Math.floor(duration / 60) +
                    ":" +
                    String(duration % 60).padStart(2, "0")}
                {f.verify_only &&
                  f.readback === "px4" &&
                  " · Companion unconfirmed"}
              </span>
            </IncidentLink>
          );
        })}
      </div>
      {rows.length > 1 && (
        <button className="line" disabled={busy} onClick={toggle}>
          {all ? "Show fewer missions" : "View all missions"}
        </button>
      )}
      {failed && <p role="alert">Mission history unavailable. Try again.</p>}
    </section>
  );
}

function Timeline({ flight: f, go }: { flight: Flight; go: Go }) {
  const [all, setAll] = useState(false);
  const events: [string | null, typeof Plus, string][] = [
    [f.recording_ended_at, VideoOff, "Companion recording ended"],
    [f.recording_started_at, Video, "Companion recording started"],
    [f.arrived_at, MapPin, "Arrived above triggering sensor"],
    [f.airborne_at, ArrowUp, "Take-off successful"],
    [f.companion_at, FileCheck, "Companion readback verified"],
    [f.assignment_sent_at, FileUpload, "Plan sent to companion for readback"],
    [f.px4_at, FileCheck, "PX4 readback verified"],
    [f.preparing_at, ScrollText, "Ground station preparing assignment"],
    [f.approved_at, ClipboardCheck, "Plan approved by " + f.approved_by],
    [
      f.requested_at,
      Plus,
      (f.verify_only ? "Assignment check" : "Mission") +
        " requested" +
        (f.requested_by ? " by " + f.requested_by : ""),
    ],
  ];
  const rows = events.filter(([at]) => at);
  return (
    <section>
      <h2>
        <IncidentLink id={f.incident_id} go={go}>
          Mission for incident #{f.incident_id} ({f.sensor_id})
        </IncidentLink>
      </h2>
      {f.state === "unconfirmed" && (
        <p role="alert">
          Launch unconfirmed. Check aircraft and arming state in QGroundControl.
        </p>
      )}
      {f.state === "flying" && (
        <small>Monitor PX4 in QGroundControl for manual override.</small>
      )}
      {f.verify_only && <p>Keep PX4 disarmed until both readbacks finish.</p>}
      <ul className="mission-timeline">
        {rows.slice(0, all ? undefined : 4).map(([at, Icon, label]) => (
          <li key={label}>
            <Icon aria-hidden="true" />
            <span>{label}</span>
            <small>{date(at!)}</small>
          </li>
        ))}
      </ul>
      {rows.length > 4 && (
        <button className="line" onClick={() => setAll(!all)}>
          {all ? "Show fewer" : "View full timeline"}
        </button>
      )}
    </section>
  );
}

function Plan({
  flight,
  origin,
  canAct,
  online,
}: {
  flight: Flight;
  origin: Point | null;
  canAct: boolean;
  online: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const preview = flight.preview;
  const ready = preview?.state === "ready" && !!preview.origin;
  const mode = preview?.mode === "physical" ? "Physical flight" : "HITL";
  const distance = origin
    ? Math.round(
        LngLat.convert(origin).distanceTo(
          new LngLat(flight.longitude, flight.latitude),
        ),
      ) + " m "
    : "";
  async function decide(decision: "confirm" | "cancel") {
    setBusy(true);
    try {
      await api("drone/plans/" + flight.mission_id + "/" + decision, { mode: preview?.mode });
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  }
  return (
    <div className="plan">
      <Gps origin={origin} flight={flight} />
      <ol>
        {[
          "Take off to 15 m",
          "Travel " + distance + "to " + flight.sensor_id,
          "Hover for 65 s with recording",
          "Travel " + distance + "back to home",
          "Land",
        ].map((step, i) => (
          <li key={step}>
            {i + 1}. {step}
          </li>
        ))}
      </ol>
      <p role="status">
        {preview && <strong>{mode} · </strong>}
        {!preview ? "Waiting for ground station…"
          : preview.state === "failed" ? "PX4 verification failed. Cancel and check the aircraft."
          : preview.state === "expired" ? "Plan expired. Cancel and request a new plan."
          : ready ? "PX4 route verified. Confirm to arm and take off automatically after final checks. Cancel leaves the uploaded route on PX4."
          : "Uploading route and checking PX4 readback…"}
      </p>
      {canAct && (
        <div className="decisions">
          <button disabled={busy} onClick={() => decide("cancel")}>
            Cancel mission
          </button>
          <button
            disabled={busy || !online || !origin || !ready}
            onClick={() => decide("confirm")}
          >
            {preview?.mode === "physical" ? "Confirm physical takeoff" : "Confirm mission"}
          </button>
        </div>
      )}
      {error && <p role="alert">{error}</p>}
    </div>
  );
}
function Gps({
  origin,
  flight,
}: {
  origin: Point | null;
  flight?: Flight | null;
}) {
  return (
    <>
      <CampusMap mini>
        {origin && <DronePin point={origin} follow={!flight} />}
        {flight && (
          <MissionRoute
            origin={origin}
            target={[flight.longitude, flight.latitude]}
          />
        )}
      </CampusMap>
      {!origin && <small>GPS unavailable</small>}
    </>
  );
}

export function DronePage({
  user,
  telemetry: t,
  go,
}: {
  user: Account;
  telemetry?: Telemetry | null;
  go: Go;
}) {
  const [registration, setRegistration] = useState<RegistrationState>();
  const [registerSlot, setRegisterSlot] = useState<HTMLDivElement | null>(null);
  const flight = t?.mission;
  const preview = flight?.state === "preview";
  const active = flight && !preview;
  const ground = registration?.ground || !!t?.ground.online || !!flight;
  const air = registration?.companion || !!flight;
  const origin: Point | null = t?.position
    ? [t.position.longitude, t.position.latitude]
    : null;
  const heading = preview
    ? "Preview mission plan"
    : flight
      ? flight.state === "flying"
        ? "Drone in mission"
        : flight.state === "unconfirmed"
          ? "Launch unconfirmed"
          : "Verifying mission plan"
      : !registration
        ? "Checking registration…"
        : !ground
          ? "Ground station not registered"
          : !air
            ? "Companion not registered"
            : !t?.ground.online
              ? "Drone status unavailable"
              : "Drone on standby";
  return (
    <div
      className={
        "drone-page " +
        (preview
          ? "preview"
          : active
            ? "airborne"
            : !ground
              ? "unregistered"
              : !air
                ? "ground-only"
                : "standby")
      }
    >
      <div className="drone-left">
        <div className="overview">
          <h1>{heading}</h1>
          {ground && <LinkStatus name="Ground station" service={t?.ground} />}
          {ground && !air && (
            <div className="companion-slot" ref={setRegisterSlot} />
          )}
          {ground && air && (
            <LinkStatus name="Companion computer" service={t?.companion} />
          )}
          {preview && (
            <IncidentLink id={flight.incident_id} go={go}>
              Incident #{flight.incident_id} · {flight.sensor_id}
            </IncidentLink>
          )}
          {flight && !preview && (
            <Timeline key={flight.mission_id} flight={flight} go={go} />
          )}
          {ground && air && !flight && t && <History rows={t.recent} go={go} />}
          {t === null && <p role="alert">Telemetry unavailable. Retrying…</p>}
        </div>
        {ground && (
          <Suspense fallback={<p>Loading metrics…</p>}>
            <DroneCharts companion={!!air} />
          </Suspense>
        )}
      </div>
      {preview && (
        <Plan
          key={flight.mission_id}
          flight={flight}
          origin={flight.preview?.origin ?? origin}
          canAct={user.role !== "reviewer"}
          online={!!t?.ground.online && !!origin}
        />
      )}
      <div className="drone-right">
        {ground && air && (
          <div className="instruments">
            {!preview && (
              <section>
                <h2>GPS</h2>
                <Gps origin={origin} flight={flight} />
              </section>
            )}
            <Battery reading={t?.battery ?? null} />
          </div>
        )}
        {ground && (
          <div className="feeds">
            <FpvCamera />
            {air && !active && <LoiterCamera />}
          </div>
        )}
        <div className="hardware">
          {active && (
            <h2>Loiter camera preview is not available during a mission</h2>
          )}
          <GroundStations
            user={user}
            locked={!!flight || !t}
            ground={t?.ground}
            air={t?.companion}
            registerSlot={registerSlot}
            onRegistration={setRegistration}
          />
        </div>
      </div>
    </div>
  );
}
