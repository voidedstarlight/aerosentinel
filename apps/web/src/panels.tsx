import { useEffect, useState } from "react";
import { Mini } from "./CampusMap";
import { ArrowLeft, Download, Target, Pause } from "lucide-react";
import { report, type Incident } from "./mock";
export function Status({ open }: { open: boolean }) {
  return <b className={open ? "" : "closed"}>{open ? "OPEN" : "CLOSED"}</b>;
}
export function Dot() {
  return <img className="dot" alt="" src="/assets/online.svg" />;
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
  const preview = type === "FPV" || type === "Loiter";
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
              (type === "FPV" ? type : type.toLowerCase()) +
              " camera stream"}
        </button>
      </div>
    </>
  );
}
export function Chart({ title, asset }: { title: string; asset: string }) {
  const load = asset === "load";
  return (
    <section>
      <h3>{title}</h3>
      {load && <small>🟥 1 min  🟦 5 min  🟪 10 min</small>}
      <div className={"chart " + asset}>
        {(load ? ["minute", "five", "ten"] : [asset]).map((a) => (
          <img alt="" key={a} src={"/assets/" + a + ".svg"} />
        ))}
        {(load ? ["0.3", "0.2", "0.1", "0"] : ["12", "9", "6", "3", "0"]).map(
          (t) => (
            <div key={t}>{t}</div>
          ),
        )}
      </div>
      <div className="times">
        {Array.from({ length: 12 }, (_, i) => (
          <span key={i}>
            {12 + Math.floor(i / 6)}:{i % 6}0
          </span>
        ))}
      </div>
    </section>
  );
}
export function Recording({ title, asset }: { title: string; asset: string }) {
  const [playing, set] = useState(false),
    [time, seek] = useState(0);
  useEffect(() => {
    if (!playing) return;
    if (time >= 10) {
      set(false);
      return;
    }
    const t = setTimeout(() => seek(time + 1), 1000);
    return () => clearTimeout(t);
  }, [playing, time]);
  const file = "/assets/" + asset + ".png";
  return (
    <>
      <h2>
        {title} recording 
        <a href={file} download aria-label="Download still">
          <Download />
        </a>
      </h2>
      <div
        className={"record " + asset}
        style={{ backgroundImage: "url(" + file + ")" }}
      >
        <button
          aria-label={playing ? "Pause" : "Play mock recording"}
          className="plain"
          onClick={() => {
            if (time === 10) seek(0);
            set(!playing);
          }}
        >
          {playing ? <Pause /> : <img src="/assets/play.svg" alt="" />}
        </button>
        <input
          aria-label="Playback time"
          type="range"
          min={0}
          max={10}
          value={time}
          onChange={(e) => seek(+e.target.value)}
        />
        0:{String(10 - time).padStart(2, "0")}
      </div>
    </>
  );
}
export function Details({
  back,
  item: c,
  username,
  manage,
  update,
  location,
}: {
  back: () => void;
  item: Incident;
  username: string;
  manage: boolean;
  update: (patch: Partial<Incident>) => void;
  location: React.ReactNode;
}) {
  const [more, expand] = useState(false),
    [full, read] = useState(false),
    [text, write] = useState(""),
    [note, change] = useState(""),
    [reason, choose] = useState("incident resolved");
  const action = c.open ? "Close incident" : "Reopen incident";
  const body =
    report +
    "\n\nFusce eget metus aliquet, suscipit enim at, condimentum nulla. Nulla facilisi. Vivamus eu ex interdum, imperdiet quam tincidunt, iaculis ex.";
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
          {c.title}
        </h1>
        <p className="muted">
          <Status open={c.open} />  | {" "}
          <select
            aria-label="Priority"
            className="priority"
            value={c.priority}
            onChange={(e) => update({ priority: e.target.value })}
          >
            {["Critical", "High", "Medium", "Low"].map((p) => (
              <option key={p}>{p}</option>
            ))}
          </select>
            |  {c.source}
        </p>
        <section>
          {c.activity.map((a, i) => (
            <p key={i}>{a}</p>
          ))}
          <div className="event">
            <img className="icon" src="/assets/document.svg" alt="" />
            Report generated, waiting for staff review
            <span>2026/12/01 19:35</span>
          </div>
          {more && <p>Thermal evidence received · 2026/12/01 19:34</p>}
          <button className="line" onClick={() => expand(!more)}>
            Show {more ? "less" : "more"} activity
          </button>
          <div className="event">
            <Target />
            Incident triggered<span>{c.date}</span>
          </div>
        </section>
        <section>
          <a
            className="light"
            download={"incident-" + c.id + ".txt"}
            href={"data:text/plain;charset=utf-8," + encodeURIComponent(body)}
          >
            Download report
          </a>
          <p className={full ? "report" : "report fade"}>{body}</p>
          <button className="line" onClick={() => read(!full)}>
            {full ? "Collapse report" : "View entire report"}
          </button>
        </section>
        <h3>Discussion</h3>
        {c.comments.map((a, i) => (
          <section className="comment" key={i}>
            <i>
              {a.name
                .split(" ")
                .map((w) => w[0])
                .join("")
                .slice(0, 2)}
            </i>
            {a.name}
            <small>{a.date}</small>
            <p>{a.text}</p>
          </section>
        ))}
        <form
          className="inline"
          onSubmit={(e) => {
            e.preventDefault();
            if (text.trim()) {
              update({
                comments: [
                  ...c.comments,
                  { name: username, text, date: new Date().toLocaleString() },
                ],
              });
              write("");
            }
          }}
        >
          <input
            placeholder={"Write a comment as " + username + "…"}
            value={text}
            onChange={(e) => write(e.target.value)}
          />
          <button>Comment</button>
        </form>
        {manage && (
          <section>
            <h3>{action}</h3>
            <textarea
              placeholder="Comments (optional)"
              value={note}
              onChange={(e) => change(e.target.value)}
            />
            {c.open && (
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
              onClick={() => {
                update({
                  open: !c.open,
                  stage: !c.open
                    ? "Report pending review"
                    : reason === "incident resolved"
                      ? "Closed as resolved"
                      : reason === "false alarm"
                        ? "Closed as false positive"
                        : "Closed as duplicate",
                  activity: [
                    username +
                      (c.open
                        ? " closed this incident · " + reason
                        : " reopened this incident") +
                      " " +
                      note,
                    ...c.activity,
                  ],
                });
                change("");
              }}
            >
              {action}
            </button>
          </section>
        )}
      </div>
      <div>
        <h2>{location}</h2>
        <Mini kind={c.sensor} />
        <Recording title="Sensor" asset="thermal" />
        <Recording title="Drone loiter" asset="loiter" />
        <Recording title="Drone FPV" asset="fpv" />
      </div>
    </div>
  );
}
