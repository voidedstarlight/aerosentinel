import { useEffect, useRef, useState } from "react";
import { api } from "./accounts";
import type { SensorRecord } from "./inventory";

// Reuse this tab's lease on reload, but reset its requested rate.
const viewer = sessionStorage.getItem("camera-viewer") ??
  crypto.getRandomValues(new Uint32Array(4)).join("-");
sessionStorage.setItem("camera-viewer", viewer);

export function SensorCameras({ sensor }: { sensor: SensorRecord }) {
  return sensor.sources.filter((source) => source.streamable).map((source) => {
    const description = sensor.system_info?.sources.find(
      (info) => info.name === source.name,
    )?.description;
    const label = description && description !== source.name
      ? `${description} (${source.name})`
      : source.name;
    return (
      <section key={sensor.device_id + "/" + source.name}>
        {(!sensor.online || source.status !== "ready") && <h2>{label}</h2>}
        {!sensor.online ? (
          <p>Sensor offline</p>
        ) : source.status !== "ready" ? (
          <p>{source.status === "fault" ? "Camera unavailable" : "Camera starting…"}</p>
        ) : (
          <CameraStream
            device={sensor.device_id}
            source={source.name}
            label={label}
            aspectRatio={source.aspect_ratio}
          />
        )}
      </section>
    );
  });
}

function CameraStream({
  device, source, label, aspectRatio,
}: {
  device: string;
  source: string;
  label: string;
  aspectRatio?: number | null;
}) {
  const [fps, setFps] = useState(0.2);
  const request = useRef(Promise.resolve());
  const [path, setPath] = useState<string | null>();
  useEffect(() => {
    let stopped = false;
    let timer: number;
    function renew() {
      // Serialize changes so an older request cannot overwrite a newer rate.
      request.current = request.current.then(send);
    }
    async function send() {
      if (stopped) return;
      try {
        const lease = await api(
          `streams/${encodeURIComponent(device)}/${encodeURIComponent(source)}`,
          { viewer, fps },
        );
        if (stopped) return;
        setPath(lease.path);
        // Renew halfway through the manager's 30-second lease.
        timer = window.setTimeout(renew, 15000);
      } catch {
        if (stopped) return;
        setPath(null);
        timer = window.setTimeout(renew, 3000);
      }
    }
    renew();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [device, source, fps]);

  return (
    <>
      <div className="camera-heading">
        <h2>{label}</h2>
        <div className="camera-rates" role="group" aria-label={label + " frame rate"}>
          {[0.2, 2, 8].map((rate) => (
            <button
              key={rate}
              type="button"
              aria-pressed={fps === rate}
              onClick={() => setFps(rate)}
            >
              {rate} fps
            </button>
          ))}
        </div>
      </div>
      {path ? (
        <iframe
          className="sensor-stream"
          style={{ aspectRatio: aspectRatio ?? undefined }}
          title={label + " live stream"}
          src={`/media/view/${encodeURIComponent(path)}/?autoplay=true&muted=true`}
          allow="autoplay; fullscreen"
        />
      ) : (
        <p role="status">
          {path === null ? "Stream unavailable. Retrying…" : "Connecting…"}
        </p>
      )}
    </>
  );
}
