import { useEffect, useState } from "react";
import { api } from "./accounts";
import type { SensorRecord } from "./inventory";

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
        <h2>{label}</h2>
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
  const [path, setPath] = useState<string | null>();
  useEffect(() => {
    let stopped = false;
    let timer: number;
    async function renew() {
      try {
        const lease = await api(
          `streams/${encodeURIComponent(device)}/${encodeURIComponent(source)}`,
          {},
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
  }, [device, source]);

  if (!path)
    return (
      <p role="status">
        {path === null ? "Stream unavailable. Retrying…" : "Connecting…"}
      </p>
    );
  return (
    <iframe
      className="sensor-stream"
      style={{ aspectRatio: aspectRatio ?? undefined }}
      title={label + " live stream"}
      src={`/media/view/${encodeURIComponent(path)}/?autoplay=true&muted=true`}
      allow="autoplay; fullscreen"
    />
  );
}
