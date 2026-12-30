import { createPortal } from "react-dom";
import { Connectivity, type Service } from "./Connectivity";
import { useEffect, useRef, useState } from "react";
import { api, type Account } from "./accounts";

type Station = {
  station_id: string;
  enrolled: boolean;
  online: boolean;
  enrollment_expires: string | null;
};
type Registration = {
  companion: boolean;
  bundle: string;
  expires: string;
  id: string;
};

export type RegistrationState = { ground: boolean; companion: boolean };

function Hardware({ service }: { service?: Service }) {
  const host = service?.metrics;
  return (
    <div className="service-details">
      {service?.ip && <span title="Address seen by manager">{service.ip}</span>}
      {host && (
        <>
          <span>{(host.memory_total_bytes / 2 ** 30).toFixed(2)} GiB RAM</span>
          <span>{host.cpu_count} cores</span>
        </>
      )}
      <span>Version {service?.version ?? "unavailable"}</span>
    </div>
  );
}

export function GroundStations({
  user,
  locked,
  ground,
  air,
  registerSlot,
  onRegistration,
}: {
  user: Account;
  locked: boolean;
  ground?: Service;
  air?: Service;
  registerSlot: HTMLDivElement | null;
  onRegistration: (value: RegistrationState) => void;
}) {
  const [status, setStatus] = useState<{
    connected: boolean;
    registration: RegistrationState;
    stations: Station[];
    recorder: Pick<Station, "enrolled" | "enrollment_expires"> | null;
  }>();
  const [revision, refresh] = useState(0);
  const [loadFailed, setLoadFailed] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [companion, setCompanion] = useState(false);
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
        onRegistration(result.registration);
        setLoadFailed(false);
        // Consumption, revocation and replacement invalidate the displayed secret.
        setToken((current) =>
          current &&
          (current.companion
            ? result.recorder?.enrollment_expires === current.expires
            : result.stations.some(
                (s: Station) =>
                  s.station_id === current.id &&
                  s.enrollment_expires === current.expires,
              ))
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
  }, [revision, onRegistration]);

  useEffect(() => {
    if (!token) return;
    const timer = setTimeout(
      () => setToken(undefined),
      Date.parse(token.expires) - Date.now(),
    );
    return () => clearTimeout(timer);
  }, [token]);

  async function generate(station: string, recorder: boolean) {
    setBusy(true);
    setError("");
    try {
      const result = recorder
        ? await api("companion/register", {})
        : await api("ground-stations", { station_id: station });
      setFinished(true);
      setToken({ ...result, id: station, companion: recorder });
      refresh((n) => n + 1);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  function open(target?: Station | "companion") {
    const recorder = target === "companion";
    // The manager requires an internal ID even for a nameless station.
    const station = recorder ? "" : target?.station_id ?? "ground";
    setCompanion(recorder);
    setFinished(false);
    setId(station);
    setCopied(false);
    setError("");
    dialog.current?.showModal();
    if (!target) void generate(station, false);
  }

  const installer = companion ? "install-companion.sh" : "install-ground.sh";
  const existing = companion
    ? status?.recorder
    : status?.stations.find((s) => s.station_id === id);
  const pending = (s: Pick<Station, "enrollment_expires">) =>
    !!s.enrollment_expires && Date.parse(s.enrollment_expires) > Date.now();

  return (
    <section className="station-actions">
      {(status?.registration.ground || status?.connected) && (
        <>
          <h2>Ground station</h2>
          <Hardware service={ground} />
        </>
      )}
      {loadFailed && <p className="muted">Ground station list unavailable</p>}
      {user.role !== "reviewer" && (
        <>
          <fieldset disabled={locked || busy || loadFailed}>
            {status?.stations.map((s) => (
              <div className="action" key={s.station_id}>
                {s.enrolled ? (
                  <Connectivity online={s.online} />
                ) : pending(s) ? (
                  "Awaiting registration"
                ) : (
                  "Not registered"
                )}
                <button disabled={busy} onClick={() => open(s)}>
                  {pending(s) ? "Replace token" : "Regenerate token"}
                </button>
                {user.role === "administrator" &&
                  (s.enrolled || pending(s)) && (
                    <button
                      className="danger"
                      disabled={busy}
                      onClick={async () => {
                        if (
                          !confirm(
                            "Revoke ground station access and any unused token?",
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
            {status && !status.registration.ground && !status.connected &&
              status.stations.length === 0 && (
                <button onClick={() => open()}>
                  Register ground station
                </button>
              )}
          </fieldset>
        </>
      )}
      {status?.registration.companion && (
        <>
          <h2>Companion actions</h2>
          <Hardware service={air} />
        </>
      )}
      {user.role !== "reviewer" && (
        <>
          {(status?.registration.ground || status?.connected) && (
            <fieldset
              disabled={locked || busy || loadFailed}
              className="action companion-actions"
            >
              {registerSlot && !status.recorder?.enrolled ? (
                createPortal(
                  <button
                    disabled={busy || locked || loadFailed}
                    onClick={() => open("companion")}
                  >
                    Register companion
                  </button>,
                  registerSlot,
                )
              ) : (
                <button disabled={busy} onClick={() => open("companion")}>
                  {status?.recorder?.enrolled
                    ? "Regenerate token"
                    : "Register companion"}
                </button>
              )}
              {user.role === "administrator" && status?.recorder && (status.recorder.enrolled || pending(status.recorder)) && (
                <button
                  className="danger"
                  disabled={busy}
                  onClick={async () => {
                    if (
                      !confirm(
                        "Revoke companion uploads and any unused registration token?",
                      )
                    )
                      return;
                    setBusy(true);
                    setError("");
                    try {
                      await api("companion/revoke", {});
                      refresh((n) => n + 1);
                    } catch (e) {
                      setError((e as Error).message);
                    } finally {
                      setBusy(false);
                    }
                  }}
                >
                  Revoke companion
                </button>
              )}
            </fieldset>
          )}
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
            <h2 id="station-title">
              {companion ? "Register companion" : "Register a ground station"}
            </h2>
            {finished && !token ? (
              <p role="status">
                {existing?.enrolled && !existing.enrollment_expires
                  ? companion
                    ? "Companion registered."
                    : "Station registered. Start the ground service to connect."
                  : "This token is no longer available. Close this window to generate another."}
              </p>
            ) : token ? (
              <>
                <p>
                  Download{" "}
                  <a
                    href={
                      "https://github.com/voidedstarlight/aerosentinel/releases/latest/download/" +
                      installer
                    }
                  >
                    {installer}
                  </a>{" "}
                  and run <code>bash {installer}</code> on{" "}
                  <strong>{companion ? "the Raspberry Pi" : "the ground station"}</strong>.
                  For an existing installation, run <code>./install.sh</code>{" "}
                  instead. Enter <code>{location.hostname}</code> as the manager
                  address, then paste the entire token.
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
                onSubmit={(e) => {
                  e.preventDefault();
                  void generate(id, companion);
                }}
              >
                {companion ? (
                  <p>
                    Use the one-time token within 15 minutes. Enrolling a new
                    recorder replaces the previous companion’s upload
                    credentials.
                  </p>
                ) : existing && pending(existing) ? (
                  <p>This replaces the unused ground station token.</p>
                ) : existing?.enrolled ? (
                  <p>
                    Using this token will replace the station’s current
                    credentials.
                  </p>
                ) : null}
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
                <button disabled={busy || locked} form="ground-registration">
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
