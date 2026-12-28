import { useEffect, useRef, useState } from "react";
import { api, type Account } from "./accounts";

type Station = {
  station_id: string;
  enrolled: boolean;
  online: boolean;
  enrollment_expires: string | null;
};
type Registration = { bundle: string; expires: string; id: string };

export function GroundStations({ user }: { user: Account }) {
  const [status, setStatus] = useState<{
    connected: boolean;
    stations: Station[];
  }>();
  const [revision, refresh] = useState(0);
  const [loadFailed, setLoadFailed] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [id, setId] = useState("");
  const [token, setToken] = useState<Registration>();
  const [finished, setFinished] = useState(false);
  const [copied, setCopied] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const controller = new AbortController();
    const signal = controller.signal;
    let timer: number;
    async function update() {
      try {
        const result = await api(
          "ground-stations",
          undefined,
          "GET",
          AbortSignal.any([signal, AbortSignal.timeout(5000)]),
        );
        if (signal.aborted) return;
        setStatus(result);
        setLoadFailed(false);
        // Consumption, revocation and replacement invalidate the displayed secret.
        setToken((current) =>
          current &&
          result.stations.some(
            (s: Station) =>
              s.station_id === current.id &&
              s.enrollment_expires === current.expires,
          )
            ? current
            : undefined,
        );
      } catch {
        if (!signal.aborted) setLoadFailed(true);
      }
      if (!signal.aborted) timer = window.setTimeout(update, 5000);
    }
    update();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [revision]);

  useEffect(() => {
    if (!token) return;
    const timer = setTimeout(
      () => setToken(undefined),
      Date.parse(token.expires) - Date.now(),
    );
    return () => clearTimeout(timer);
  }, [token]);

  function open(station = "") {
    setFinished(false);
    setId(station);
    setCopied(false);
    setError("");
    dialog.current?.showModal();
  }

  const existing = status?.stations.find((s) => s.station_id === id);
  const pending = (s: Station) =>
    !!s.enrollment_expires && Date.parse(s.enrollment_expires) > Date.now();

  return (
    <section>
      <p className="muted">
        {loadFailed
          ? "Ground station status unavailable"
          : !status
            ? "Checking ground stations…"
            : status.connected
              ? "Ground station online"
              : "No ground station connected"}
      </p>
      {user.role !== "reviewer" && (
        <>
          {status?.stations.map((s) => (
            <div className="action" key={s.station_id}>
              <strong>{s.station_id}</strong>
              {s.enrolled
                ? s.online
                  ? "Online"
                  : "Registered · Offline"
                : pending(s)
                  ? "Awaiting registration"
                  : "Not registered"}
              <button disabled={busy} onClick={() => open(s.station_id)}>
                {pending(s) ? "Replace token" : "Generate token"}
              </button>
              {user.role === "administrator" && (s.enrolled || pending(s)) && (
                <button
                  className="danger"
                  disabled={busy}
                  onClick={async () => {
                    if (
                      !confirm(
                        "Revoke access and any unused token for " +
                          s.station_id +
                          "?",
                      )
                    )
                      return;
                    setBusy(true);
                    setError("");
                    try {
                      await api(
                        "ground-stations/" + s.station_id + "/revoke",
                        {},
                      );
                      refresh((n) => n + 1);
                    } catch (e) {
                      setError((e as Error).message);
                    } finally {
                      setBusy(false);
                    }
                  }}
                >
                  Revoke access
                </button>
              )}
            </div>
          ))}
          <button disabled={busy} onClick={() => open()}>
            Register a ground station
          </button>
          {error && !dialog.current?.open && <p role="alert">{error}</p>}
          <dialog
            ref={dialog}
            className="connect-sensor"
            aria-labelledby="station-title"
            onCancel={(e) => {
              if (busy) e.preventDefault();
            }}
            onClose={() => {
              setToken(undefined);
              setError("");
            }}
          >
            <h2 id="station-title">Register a ground station</h2>
            {finished && !token ? (
              <p role="status">
                {existing?.enrolled && !existing.enrollment_expires
                  ? "Station registered. Start the ground service to connect."
                  : "This token is no longer available. Close this window to generate another."}
              </p>
            ) : token ? (
              <>
                <p>
                  Download{" "}
                  <a href="https://github.com/voidedstarlight/aerosentinel/releases/latest/download/install-ground.sh">
                    install-ground.sh
                  </a>{" "}
                  and run <code>bash install-ground.sh</code> on{" "}
                  <strong>{token.id}</strong>. For an existing installation, run{" "}
                  <code>./install.sh</code> instead. Enter{" "}
                  <code>{location.hostname}</code> as the manager address, then
                  paste the entire token.
                </p>
                <label htmlFor="ground-token">Registration token</label>
                <div className="token-row">
                  <input
                    id="ground-token"
                    readOnly
                    value={token.bundle}
                    onFocus={(e) => e.target.select()}
                  />
                  <button
                    onClick={async () => {
                      try {
                        await navigator.clipboard.writeText(token.bundle);
                        setCopied(true);
                        setError("");
                      } catch {
                        setError("Select the token and copy it manually.");
                      }
                    }}
                  >
                    {copied ? "Copied" : "Copy"}
                  </button>
                </div>
                <p>
                  Use once by {new Date(token.expires).toLocaleTimeString()}.
                  Closing this window hides the token permanently.
                </p>
              </>
            ) : (
              <form
                id="ground-registration"
                onSubmit={async (e) => {
                  e.preventDefault();
                  setBusy(true);
                  setError("");
                  try {
                    const result = await api("ground-stations", {
                      station_id: id,
                    });
                    setCopied(false);
                    setFinished(true);
                    setToken({ ...result, id });
                    refresh((n) => n + 1);
                  } catch (e) {
                    setError((e as Error).message);
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                <label>
                  Station ID
                  <input
                    required
                    maxLength={64}
                    pattern="[A-Za-z0-9_\-]{1,64}"
                    value={id}
                    disabled={busy}
                    onChange={(e) => setId(e.target.value)}
                  />
                </label>
                <p>
                  Use letters, numbers, underscores or hyphens. Tokens work once
                  and expire after 15 minutes.
                </p>
                <p>
                  Only one ground station can connect at a time. Disconnect the
                  current station before starting another.
                </p>
                {existing && pending(existing) && (
                  <p>This replaces the unused token for {id}.</p>
                )}
                {existing?.enrolled && (
                  <p>
                    Using this token will replace the station’s current
                    credentials.
                  </p>
                )}
              </form>
            )}
            {error && <p role="alert">{error}</p>}
            <div className="action">
              <button
                disabled={busy}
                className="light"
                onClick={() => dialog.current?.close()}
              >
                Close
              </button>
              {!finished && (
                <button disabled={busy} form="ground-registration">
                  {busy
                    ? "Generating…"
                    : existing && pending(existing)
                      ? "Replace token"
                      : "Generate token"}
                </button>
              )}
            </div>
          </dialog>
        </>
      )}
    </section>
  );
}
