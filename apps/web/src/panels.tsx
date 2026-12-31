import { Severity, levels } from "./Severity";
import { RecordingProgress } from "./RecordingProgress";
import { api } from "./accounts";
import { useRecords, incidentTitle, type SensorRecord } from "./inventory";
import { useRef, useState } from "react";
import { SensorLocation } from "./CampusMap";
import { ArrowLeft } from "lucide-react";
import {
  CircleDashedPlay, Drone, FileText, ShieldCheck, ShieldInfo,
  ShieldMinus, ShieldPlus, ShieldWarning,
} from "@coolicons/react";

export function Status({ open }: { open: boolean }) {
  return <b className={open ? "" : "closed"}>{open ? "OPEN" : "CLOSED"}</b>;
}
type Detail = {
  report: "ready" | "failed" | "disabled" | "pending" | "unqueued";
  assessment_statement: string | null;
  summary: string | null;
  id: number;
  status: string;
  priority: string | null;
  device_id: string | null;
  longitude: number | null;
  latitude: number | null;
  reports: { version: number; summary: string }[];
  observations: Detail["observation"][];
  observation: {
    observed_at: string;
    source_id: string;
    zone_id: string;
    type: string;
    rule_revision: string;
    data: Record<string, unknown>;
  };
  events: {
    id: string;
    type: string;
    source: string;
    occurred_at: string;
    version: number;
    metadata: { note?: string; status?: string };
  }[];
  comments: {
    id: string;
    username: string;
    content: string;
    created_at: string;
  }[];
  media: {
    fpv: boolean;
    title: string | null;
    start: string | null;
    end: string | null;
    name: string;
    state: string;
    coverage: string | null;
  }[];
};
function measurement(key: string, value: unknown) {
  const label = key.replace(/_(c|dbfs|ms|db|ratio)$/, "").replaceAll("_", " ");
  if (key.endsWith("_ratio") || key === "confidence")
    return label + " " + (Number(value) * 100).toFixed(1) + "%";
  const units: Record<string, string> = {
    c: "°C",
    ms: "ms",
    dbfs: "dBFS",
    db: "dB",
  };
  return [label, String(value), units[key.split("_").pop()!]]
    .filter(Boolean)
    .join(" ");
}
type HistoryEvent = Detail["events"][number];
type Activity = { icon: typeof Drone; text: string; color?: string };
const green = "var(--green)";
const red = "var(--red)";

function activity({ type, source, metadata, version }: HistoryEvent): Activity {
  const by = source ? " by " + source : "";
  switch (type) {
    case "incident.raised":
      return { icon: ShieldWarning, text: "Incident triggered" + by };
    case "observation.merged":
      return { icon: ShieldInfo, text: "Observation merged from " + source };
    case "mission.check":
      return { icon: Drone, text: "Mission readback requested" + by };
    case "mission.requested":
      return { icon: Drone, text: "Drone mission requested" + by };
    case "mission.approved":
      return { icon: Drone, color: green, text: "Drone mission approved" + by };
    case "mission.cancelled":
      return { icon: Drone, color: red, text: "Drone mission cancelled" + by };
    case "recording.processing":
      return { icon: CircleDashedPlay, text: "Recording uploaded (" + source + ")" };
    case "recording.ready":
      return { icon: CircleDashedPlay, color: green, text: "Recording available (" + source + ")" };
    case "recording.failed":
      return { icon: CircleDashedPlay, color: red, text: "Recording failed (" + source + ")" };
    case "report.ready":
      return { icon: FileText, color: green, text: "Report available (version " + version + ")" };
    case "report.failed":
      return { icon: FileText, color: red, text: "Report failed (version " + version + ")" };
  }

  // Revisions store the action and optional operator comment together.
  const [action, ...comments] = (metadata.note ?? "").split(" · ");
  const comment = comments.length ? " — " + comments.join(" — ") : "";
  if (action.startsWith("Severity changed to "))
    return { icon: ShieldInfo, text: action + by + comment };
  if (metadata.status === "Open" && action === "Reopened")
    return { icon: ShieldPlus, color: red, text: "Reopened" + by + comment };
  if (metadata.status === "Closed") {
    const text = "Closed" + by + (action ? " as " + action : "") + comment;
    if (action === "false alarm") return { icon: ShieldMinus, color: green, text };
    if (action === "duplicate") return { icon: ShieldCheck, color: "#ebac19", text };
    if (action === "incident resolved") return { icon: ShieldCheck, color: green, text };
    return { icon: ShieldInfo, text };
  }
  return { icon: ShieldInfo, text: (metadata.status ?? type) + by + (action ? " — " + action : "") + comment };
}

function HistoryItem({ event }: { event: HistoryEvent }) {
  const { icon: Icon, color, text } = activity(event);
  return (
    <div className="event">
      <Icon aria-hidden="true" color={color} />
      {text}
      <span>{new Date(event.occurred_at).toLocaleString()}</span>
    </div>
  );
}

const clipTime = (value: string) =>
  new Date(value).toLocaleTimeString("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });

function reportStatus(c: Detail) {
  if (c.report === "disabled") return "Report generation is not configured.";
  if (c.report === "failed") return "Report generation failed.";
  if (c.media.some((m) => !m.fpv && (m.state === "Pending" || m.state === "Processing")))
    return "Waiting for report recordings to be verified…";
  return c.report === "unqueued"
    ? "No report available."
    : "Generating incident report…";
}
export function Details({
  id,
  back,
  username,
  manage,
  go,
  sensors,
}: {
  id: number;
  back: () => void;
  username: string;
  manage: boolean;
  go: (url: string) => void;
  sensors?: SensorRecord[];
}) {
  const path = "incidents/" + id;
  const [revision, refresh] = useState(0);
  const { records: c, failed } = useRecords<Detail>(
    "incidents",
    path,
    revision,
  );
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const mission = useRef<HTMLDialogElement>(null);
  async function save(body: object, endpoint = "") {
    setBusy(true);
    setError("");
    try {
      await api(path + endpoint, body, endpoint ? "POST" : "PATCH");
      refresh((n) => n + 1);
      if (endpoint === "/mission-request") go("/drone");
      else if (endpoint === "/comments") write("");
      else if ("status" in body) change("");
    } catch (e) {
      refresh((n) => n + 1);
      setError(e instanceof Error ? e.message : "Update failed");
    } finally {
      setBusy(false);
    }
  }
  const [more, expand] = useState(false),
    [text, write] = useState(""),
    [note, change] = useState(""),
    [reason, choose] = useState("incident resolved");
  if (!c)
    return (
      <p role="status">
        {failed ? "Incident unavailable. Retrying…" : "Loading incident…"}
      </p>
    );
  const open = c.status !== "Closed";
  const observation = c.observation;
  const action = open ? "Close incident" : "Reopen incident";
  const sensor = sensors?.find((sensor) => sensor.device_id === c.device_id);
  const sensorHeading = (
    <>
      {c.device_id ? (
        <button
          className="plain"
          onClick={() => go("/sensors?id=" + encodeURIComponent(c.device_id!))}
        >
          {c.device_id}
        </button>
      ) : (
        "Deleted sensor"
      )}{" "}
      ({observation.zone_id})
    </>
  );
  return (
    <div className="columns">
      <div>
        <h1 className="title">
          <button
            className="plain"
            aria-label="Back to incidents"
            onClick={back}
          >
            <ArrowLeft />
          </button>
          <span>#{c.id}</span>
          {c.assessment_statement || incidentTitle(observation.type)}
        </h1>
        <p className="muted">
          <b className={open ? "" : "closed"}>{c.status.toUpperCase()}</b>  | {" "}
          <Severity value={c.priority} iconOnly />
          <select
            aria-label="Severity"
            className="priority"
            disabled={!manage || busy}
            value={c.priority ?? "Undetermined"}
            onChange={(e) => save({ priority: e.target.value })}
          >
            {levels.map((p) => (
              <option key={p}>{p}</option>
            ))}
          </select>
            |  {observation.source_id} · {observation.rule_revision}
        </p>
        {failed && <p role="alert">Refresh failed. Showing last known data.</p>}
        {error && <p role="alert">{error}</p>}
        <p>
          {(c.observations.length ? c.observations : [observation]).map(
            (observation, index) => (
              <span key={index}>
                {index > 0 && " · "}
                {incidentTitle(observation.type)}
                {Object.values(observation.data).some(
                  (v) => typeof v === "number",
                ) && ": "}
                {Object.entries(observation.data)
                  .filter(([, v]) => typeof v === "number")
                  .sort(([a], [b]) => {
                    const order = (key: string) =>
                      key === "delta_c" ? 0 : key === "threshold_c" ? 1 : 2;
                    return order(a) - order(b);
                  })
                  .map(([k, v]) => measurement(k, v))
                  .join(" · ")}
              </span>
            ),
          )}
        </p>
        <button disabled={busy || !manage} onClick={() => mission.current?.showModal()}>
          Request drone mission
        </button>
        <dialog className="mission-request" ref={mission} aria-labelledby="mission-title">
          <h3 id="mission-title">Request drone mission for #{c.id}?</h3>
          <p>
            The route sends the drone to the latest reporting sensor at 15 m above the launch position, hovers for 65 seconds while recording video, then returns for landing.
          </p>
          <p>
            Review plan replaces the mission on PX4 and checks it before takeoff. The aircraft stays disarmed until you confirm.
          </p>
          <form method="dialog" className="inline">
            <button className="mission-cancel" autoFocus>
              Cancel
            </button>
            <button
              disabled={busy}
              onClick={() => void save({}, "/mission-request")}
            >
              Review plan
            </button>
          </form>
        </dialog>
        <section>
          {(more || c.events.length <= 3
            ? c.events
            : [...c.events.slice(0, 2), c.events[c.events.length - 1]]
          ).map((a) => (
            <HistoryItem key={a.id} event={a} />
          ))}
          {c.events.length > 3 && (
            <button className="line" onClick={() => expand(!more)}>
              Show {more ? "less" : "more"} activity
            </button>
          )}
        </section>
        <section>
          <h3>Incident report</h3>
          {c.report !== "ready" && <p role="status">{reportStatus(c)}</p>}
          {!c.reports.length && (c.report === "unqueued" || c.report === "failed") && (
            <button disabled={busy} onClick={() => save({}, "/report")}>
              Generate report
            </button>
          )}
          {c.reports.map((report, index) => (
            <details key={report.version} open={index === 0}>
              <summary>
                Report version {report.version}
                {index === 0 && " · Latest"}
              </summary>
              <p>{report.summary}</p>
              <a
                className="light"
                download
                href={`/api/${path}/report.pdf?version=${report.version}`}
              >
                Download report (PDF)
              </a>
            </details>
          ))}
        </section>
        <h3>Discussion</h3>
        {c.comments.map((a) => (
          <section className="comment" key={a.id}>
            <i>
              {a.username
                .split(" ")
                .map((w) => w[0])
                .join("")
                .slice(0, 2)}
            </i>
            {a.username}
            <small>{new Date(a.created_at).toLocaleString()}</small>
            <p>{a.content}</p>
          </section>
        ))}
        <form
          className="inline"
          onSubmit={(e) => {
            e.preventDefault();
            if (text.trim() && !busy) void save({ content: text }, "/comments");
          }}
        >
          <input
            placeholder={"Write a comment as " + username + "…"}
            disabled={busy}
            maxLength={4000}
            value={text}
            onChange={(e) => write(e.target.value)}
          />
          <button disabled={busy}>Comment</button>
        </form>
        {manage && (
          <section>
            <h3>{action}</h3>
            <textarea
              placeholder="Comments (optional)"
              maxLength={2000}
              value={note}
              onChange={(e) => change(e.target.value)}
            />
            {open && (
              <p>
                Closing reason 
                <select value={reason} onChange={(e) => choose(e.target.value)}>
                  <option>incident resolved</option>
                  <option>false alarm</option>
                  <option>duplicate</option>
                </select>
              </p>
            )}
            <button
              disabled={busy}
              onClick={() =>
                save({
                  status: open ? "Closed" : "Open",
                  reason: open ? reason : undefined,
                  note,
                })
              }
            >
              {action}
            </button>
          </section>
        )}
      </div>
      <div>
        {c.longitude != null && c.latitude != null ? (
          <SensorLocation
            heading={sensorHeading}
            status={{
              online: sensor?.online ?? false,
              hasOpenIncidents: sensor ? sensor.incidents.length > 0 : open,
            }}
            point={[c.longitude, c.latitude]}
          />
        ) : (
          <h2>{sensorHeading}</h2>
        )}
        {!c.media.length && <p>No recordings attached.</p>}
        {c.media.some((m) => !m.fpv && m.state === "Pending") && (
          <RecordingProgress
            observedAt={
              c.observations.at(-1)?.observed_at ?? observation.observed_at
            }
          />
        )}
        {c.media.map((m, index) => {
          const url = "/api/" + path + "/media/" + encodeURIComponent(m.name);
          return (
            <details key={m.name} open={index === 0}>
              <summary>
                {m.title || m.name}
                {m.start &&
                  m.end &&
                  ` · ${clipTime(m.start)}–${clipTime(m.end)}`}
              </summary>
              {m.fpv && <p>Excluded from AI reports</p>}
              {m.coverage === "partial" && <p>Partial recording</p>}
              {m.state === "Ready" ? (
                <>
                  <video
                    controls
                    preload={index === 0 ? "metadata" : "none"}
                    className="record"
                    src={url}
                  />
                  <a
                    className="light"
                    href={url}
                    download={`incident-${id}-${m.name}.mp4`}
                  >
                    Download recording (MP4)
                  </a>
                </>
              ) : (
                <p role="status">{m.state}</p>
              )}
            </details>
          );
        })}
      </div>
    </div>
  );
}
