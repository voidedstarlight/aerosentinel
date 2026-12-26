"""Share compressed preview frames between independent incident windows."""
import asyncio
import hashlib
import json
import logging
import secrets
import time
from collections import deque
from datetime import datetime, timezone

import av
import cv2
import httpx

PRE, POST, FPS = 5, 30, 8


def iso(seconds):
    return datetime.fromtimestamp(seconds, timezone.utc).isoformat()


def jpeg(frame):
    ok, data = cv2.imencode(".jpg", frame.to_ndarray(format="bgr24"),
                            [cv2.IMWRITE_JPEG_QUALITY, 85])
    if not ok:
        raise ValueError("Cannot compress frame")
    return data


def encode(path, frames):
    with av.open(str(path), "w", format="mp4") as output:
        stream = output.add_stream("libx264", rate=FPS)
        stream.codec_context.options = {"preset": "ultrafast", "crf": "24",
                          "x264-params": "vbv-maxrate=8000:vbv-bufsize=8000"}
        for stamp, data in frames:
            frame = av.VideoFrame.from_ndarray(cv2.imdecode(data, 1), format="bgr24")
            if stamp == frames[0][0]:
                stream.codec_context.width, stream.codec_context.height = frame.width, frame.height
            frame.pts = round((stamp - frames[0][0]) * FPS)
            for packet in stream.encode(frame):
                output.mux(packet)
        for packet in stream.encode():
            output.mux(packet)


class Recorder:
    def __init__(self, source):
        self.source = source
        self.buffer = deque()
        self.windows = {}

    def push(self, stamp, data):
        self.buffer.append((stamp, data))
        while self.buffer[0][0] < stamp - PRE:
            self.buffer.popleft()
        for end, frames in self.windows.values():
            if end - POST - PRE <= stamp < end:
                frames.append((stamp, data))

    async def run(self):
        while True:
            if self.source.status == "ready":
                track = None
                try:
                    track = self.source.track()
                    while True:
                        frame = await track.recv()
                        stamp = frame.pts / 90000
                        if not self.buffer or stamp - self.buffer[-1][0] >= 1 / FPS:
                            self.push(stamp, await asyncio.to_thread(jpeg, frame))
                except Exception:
                    logging.exception("Recording interrupted for %s", self.source.name)
                finally:
                    if track:
                        track.stop()
            await asyncio.sleep(.1)


class Recordings:
    def __init__(self, config, sources):
        self.config = config
        self.folder = config.database.parent / "recordings" / config.device
        self.folder.mkdir(parents=True, exist_ok=True, mode=0o700)
        self.cameras = [Recorder(s) for s in sources if s.recording_type]
        self.jobs = set()
        self.encoder = asyncio.Semaphore(1)

    def trigger(self, event):
        if not self.cameras:
            return
        key = secrets.token_hex(32)
        event["upload_hash"] = hashlib.sha256(key.encode()).hexdigest()
        now = time.monotonic()
        for camera in self.cameras:
            name = camera.source.name
            if name not in event["asset_ids"]:
                event["asset_ids"].append(name)
            frames = [(t, f) for t, f in camera.buffer if t >= now - PRE]
            camera.windows[event["event_id"]] = (now + POST, frames)
            task = asyncio.create_task(self.finish(camera, event, now, key))
            self.jobs.add(task)
            task.add_done_callback(self.jobs.discard)

    async def finish(self, camera, event, now, key):
        uid = event["event_id"]
        name = camera.source.name
        path = self.folder / f"{uid}-{name}.mp4"
        meta = dict(event=uid, source=name, kind=camera.source.recording_type, key=key)
        try:
            await asyncio.sleep(max(0, now + POST - time.monotonic()))
            _, frames = camera.windows.pop(uid)
            if not frames:
                raise ValueError("No frames")
            offset = datetime.fromisoformat(event["observed_at"]).timestamp() - now
            partial = (frames[0][0] > now - PRE + .5 or frames[-1][0] < now + POST - .5
                       or any(b[0] - a[0] > .5 for a, b in zip(frames, frames[1:])))
            async with self.encoder:
                await asyncio.to_thread(encode, path, frames)
            meta.update(start=iso(offset + frames[0][0]), end=iso(offset + frames[-1][0]),
                        coverage="partial" if partial else "complete")
        except Exception:
            logging.exception("Could not record %s", name)
            meta.update(coverage="failed")
        finally:
            camera.windows.pop(uid, None)
        temp = path.with_suffix(".tmp")
        temp.write_text(json.dumps(meta))
        temp.replace(path.with_suffix(".json"))

    async def upload(self, tls):
        url = httpx.URL(scheme="https", host=self.config.host, port=1833,
                        path="/api/recordings")
        async with httpx.AsyncClient(verify=tls, timeout=90) as client:
            while True:
                for manifest in sorted(self.folder.glob("*.json")):
                    try:
                        meta = json.loads(manifest.read_text())
                        path = manifest.with_suffix(".mp4")
                        key = meta.pop("key")
                        params = {**meta, "device": self.config.device}
                        headers = {"X-Aerosentinel": "1", "Authorization": "Bearer " + key,
                                   "Content-Type": "application/octet-stream"}
                        response = await client.post(url, params=params, headers=headers, content=b"")
                        response.raise_for_status()
                        state = response.json()["state"]
                        if state == "Pending":
                            data = await asyncio.to_thread(path.read_bytes)
                            response = await client.post(url, params=params, headers=headers, content=data)
                            response.raise_for_status()
                            continue
                        if state == "Processing":
                            continue
                        if state == "Failed" and meta["coverage"] != "failed":
                            logging.error("Playback failed, retaining local video %s", path)
                            manifest.rename(manifest.with_suffix(".failed"))
                            continue
                        if state not in ("Ready", "Failed"):
                            raise ValueError("Unexpected recording state")
                        manifest.unlink()
                        path.unlink(missing_ok=True)
                    except Exception:
                        logging.exception("Recording upload pending: %s", manifest.name)
                await asyncio.sleep(5)
