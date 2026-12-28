import { Severity, levels } from "./Severity";
import { RecordingProgress } from "./RecordingProgress";
import { api } from "./accounts";
import { useRecords, incidentTitle } from "./inventory";
import { useRef, useState } from "react";
import { SensorLocation } from "./CampusMap";
import { ArrowLeft, Target } from "lucide-react";

export function Status({ open }: { open: boolean }) {
  return <b className={open ? "" : "closed"}>{open ? "OPEN" : "CLOSED"}</b>;
}
export function Token() {
  const [show, set] = useState(false);
  return (
    <div className="action">
      Registration token: {show && <mark>DEMO-8DF3</mark>}
      <button onClick={() => set(!show)}>{show ? "Hide" : "Show"} token</button>
    </div>
  );
}
export function Missions({ rows }: { rows: React.ReactNode[] }) {
  const [all, set] = useState(false);
  if (!rows.length) return <p>No recent missions.</p>;
  return (
    <>
      <div className={all ? "" : "fade"}>{all ? rows : rows.slice(0, 2)}</div>
      <button className="line" onClick={() => set(!all)}>
        {all ? "Show fewer missions" : "View all missions"}
      </button>
    </>
  );
}
export function Camera({ type }: { type: string }) {
  const [live, set] = useState(false);
  const preview = type === "Loiter";
  return (
    <>
      <h2>{type} Camera</h2>
      <div
        className="camera"
        style={
          live
            ? {
                backgroundImage:
                  "url(/assets/" +
                  (type === "Vision" ? "loiter" : type.toLowerCase()) +
                  ".png)",
              }
            : {}
        }
      >
        <button onClick={() => set(!live)}>
          {live
            ? "Close mock preview"
            : (preview ? "Preview " : "View ") +
              type.toLowerCase() +
              " camera stream"}
        </button>
      </div>
    </>
  );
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
    metadata: { note?: string; status?: string };
  }[];
  comments: {
    id: string;
    username: string;
    content: string;
    created_at: string;
  }[];
  media: {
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
const labels: Record<string, string> = {
  "observation.merged": "Observation merged",
  "mission.requested": "Drone mission requested",
  "incident.raised": "Incident triggered",
  "recording.processing": "Recording uploaded",
  "recording.ready": "Recording available",
  "recording.failed": "Recording failed",
};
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
  if (c.media.some((m) => m.state === "Pending" || m.state === "Processing"))
    return "Waiting for all recordings to be verified…";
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
}: {
  id: number;
  back: () => void;
  username: string;
  manage: boolean;
  go: (url: string) => void;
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
        <dialog ref={mission} aria-labelledby="mission-title">
          <h3 id="mission-title">Request drone mission for #{c.id}?</h3>
          <p>
            Authorize automatic takeoff, flight to the latest reporting sensor at 15 m above launch, a 65-second hover, return and landing. Confirm the route is clear and supervision is in place.
          </p>
          <form method="dialog" className="inline">
            <button className="light" autoFocus>
              Cancel
            </button>
            <button
              disabled={busy}
              onClick={() => void save({}, "/mission-request")}
            >
              Confirm request
            </button>
          </form>
        </dialog>
        <section>
          {(more || c.events.length <= 3
            ? c.events
            : [...c.events.slice(0, 2), c.events[c.events.length - 1]]
          ).map((a) => (
            <div className="event" key={a.id}>
              <Target />
              {[
                labels[a.type] ?? a.metadata.status ?? a.type,
                a.source,
                a.metadata.note,
              ]
                .filter(Boolean)
                .join(" · ")}
              <span>{new Date(a.occurred_at).toLocaleString()}</span>
            </div>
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
        <h2>
          {c.device_id ? (
            <button
              className="plain"
              onClick={() =>
                go("/sensors?id=" + encodeURIComponent(c.device_id!))
              }
            >
              {c.device_id}
            </button>
          ) : (
            "Deleted sensor"
          )}
        </h2>
        {c.longitude != null && c.latitude != null ? (
          <SensorLocation
            zone={observation.zone_id}
            point={[c.longitude, c.latitude]}
          />
        ) : (
          <p>{observation.zone_id}</p>
        )}
        {!c.media.length && <p>No recordings attached.</p>}
        {c.media.some((m) => m.state === "Pending") && (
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
