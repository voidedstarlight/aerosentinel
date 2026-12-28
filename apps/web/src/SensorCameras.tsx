import { WhepPreview } from "./WhepPreview";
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
            endpoint={`streams/${encodeURIComponent(sensor.device_id)}/${encodeURIComponent(source.name)}`}
            label={label}
            aspectRatio={source.aspect_ratio}
          />
        )}
      </section>
    );
  });
}

export function FpvCamera() {
  return <CameraStream endpoint="drone/stream" label="FPV Camera" webrtc />;
}

export function LoiterCamera() {
  return <CameraStream endpoint="drone/loiter" label="Loiter Camera" webrtc />;
}

function CameraStream({
  endpoint, webrtc, label, aspectRatio,
}: {
  endpoint: string;
  webrtc?: boolean;
  label: string;
  aspectRatio?: number | null;
}) {
  const unavailable = endpoint === "drone/loiter"
    ? "Waiting for companion WiFi and camera…"
    : "Stream unavailable. Retrying…";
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
        const lease = await api(endpoint, { viewer, fps });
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
  }, [endpoint, fps]);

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
      {!path ? (
        <p role="status">
          {path === null ? unavailable : "Connecting…"}
        </p>
      ) : webrtc ? (
        <WhepPreview label={label} key={path} path={path} />
      ) : (
        <JpegPreview key={path} path={path} label={label} aspectRatio={aspectRatio} />
      )}
    </>
  );
}

function JpegPreview({ path, label, aspectRatio }: {
  path: string;
  label: string;
  aspectRatio?: number | null;
}) {
  const [image, setImage] = useState<string>();
  useEffect(() => {
    let stopped = false;
    let retry: number;
    let watchdog: number;
    let socket: WebSocket;
    function connect() {
      const protocol = location.protocol === "https:" ? "wss:" : "ws:";
      socket = new WebSocket(`${protocol}//${location.host}/api/streams/${path}/${viewer}/socket`);
      function resetTimeout() {
        clearTimeout(watchdog);
        watchdog = window.setTimeout(() => socket.close(), 12000);
      }
      resetTimeout();
      socket.onmessage = ({ data }) => {
        if (stopped) return;
        resetTimeout();
        setImage(URL.createObjectURL(new Blob([data], { type: "image/jpeg" })));
      };
      socket.onclose = () => {
        clearTimeout(watchdog);
        if (!stopped) {
          setImage(undefined);
          retry = window.setTimeout(connect, 2000);
        }
      };
    }
    connect();
    return () => {
      stopped = true;
      clearTimeout(retry);
      clearTimeout(watchdog);
      socket.close();
    };
  }, [path]);
  useEffect(() => () => {
    if (image) URL.revokeObjectURL(image);
  }, [image]);

  return image ? (
    <img className="sensor-stream" src={image} alt={label + " live preview"}
      style={{ aspectRatio: aspectRatio ?? undefined }} />
  ) : <p role="status">Waiting for camera…</p>;
}
