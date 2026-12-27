import { useEffect, useState } from "react";

// Match POST in apps/sensor/src/recording.py. The pre-trigger buffer is separate.
const windowSeconds = 30;

export function RecordingProgress({ observedAt }: { observedAt: string }) {
  const start = Date.parse(observedAt);
  const [now, setNow] = useState(Date.now);
  const elapsed = Math.max(0, (now - start) / 1000);
  const active = Number.isFinite(elapsed) && elapsed < windowSeconds;

  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => setNow(Date.now()), 250);
    return () => window.clearInterval(timer);
  }, [active]);

  if (!Number.isFinite(elapsed)) return null;
  if (!active)
    return <p role="status">Recording window ended. Waiting for upload…</p>;

  return (
    <div className="recording-progress">
      <div>
        <strong>Recording</strong>
        <span>
          {Math.floor(elapsed)} / {windowSeconds} s
        </span>
      </div>
      <progress
        aria-label="Post-incident recording"
        value={elapsed}
        max={windowSeconds}
      />
    </div>
  );
}
