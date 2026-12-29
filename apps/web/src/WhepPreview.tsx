import { useEffect, useRef, useState } from "react";

export function WhepPreview({ path, label }: { path: string; label: string }) {
  const video = useRef<HTMLVideoElement>(null);
  const [live, setLive] = useState(false);
  useEffect(() => {
    const element = video.current!;
    const endpoint = `/media/view/${encodeURIComponent(path)}/whep`;
    let stopped = false;
    let retry: number;
    let close: () => void;

    async function connect() {
      const peer = new RTCPeerConnection();
      const controller = new AbortController();
      let session: string | null = null;
      let watchdog: number;
      let frame: number | undefined;
      function disconnect() {
        if (controller.signal.aborted) return;
        controller.abort();
        clearTimeout(watchdog);
        if (frame !== undefined) element.cancelVideoFrameCallback(frame);
        element.onplaying = null;
        peer.close();
        element.srcObject = null;
        if (session) void fetch(session, { method: "DELETE" }).catch(() => {});
        if (!stopped) {
          setLive(false);
          retry = window.setTimeout(connect, 2000);
        }
      }
      close = disconnect;
      watchdog = window.setTimeout(disconnect, 20000);
      peer.onconnectionstatechange = () => {
        if (["failed", "disconnected", "closed"].includes(peer.connectionState)) disconnect();
      };
      peer.ontrack = ({ track }) => {
        track.onended = disconnect;
        element.srcObject = new MediaStream([track]);
        // The slowest preview delivers one frame every five seconds.
        function rendered() {
          if (controller.signal.aborted) return;
          clearTimeout(watchdog);
          setLive(true);
          watchdog = window.setTimeout(disconnect, 16000);
          frame = element.requestVideoFrameCallback(rendered);
        }
        if (typeof element.requestVideoFrameCallback === "function")
          frame = element.requestVideoFrameCallback(rendered);
        else element.onplaying = () => {
          clearTimeout(watchdog);
          setLive(true);
        };
      };
      try {
        peer.addTransceiver("video", { direction: "recvonly" });
        // Send a complete offer so the relay doesn't need trickle ICE PATCH requests.
        const gathered = new Promise<void>((resolve) => {
          peer.onicegatheringstatechange = () => {
            if (peer.iceGatheringState === "complete") resolve();
          };
          controller.signal.onabort = () => resolve();
        });
        await peer.setLocalDescription(await peer.createOffer());
        await gathered;
        if (controller.signal.aborted) return;
        const response = await fetch(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/sdp" },
          body: peer.localDescription!.sdp,
          signal: controller.signal,
        });
        if (response.status !== 201) return disconnect();
        const location = response.headers.get("Location");
        if (location) {
          const url = new URL(location, response.url);
          if (url.origin === window.location.origin && url.pathname.startsWith(endpoint + "/"))
            session = url.href;
        }
        await peer.setRemoteDescription({ type: "answer", sdp: await response.text() });
      } catch {
        disconnect();
      }
    }
    void connect();
    return () => {
      stopped = true;
      clearTimeout(retry);
      element.onplaying = null;
      close();
    };
  }, [path]);

  return (
    <div className="drone-video">
      {!live && <p role="status">Waiting for {label}…</p>}
      <video ref={video} className="sensor-stream" aria-label={"Live " + label} autoPlay muted playsInline />
    </div>
  );
}
