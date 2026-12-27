import asyncio
from dataclasses import dataclass

import cv2

FPS = 8
PERIOD_NS = 10**9 // FPS


def jpeg(pixels):
    ok, data = cv2.imencode(".jpg", pixels, [cv2.IMWRITE_JPEG_QUALITY, 85])
    if not ok:
        raise ValueError("Cannot compress frame")
    return data.tobytes()


@dataclass(frozen=True)
class Preview:
    stamp_ns: int
    data: bytes


class PreviewFrames:
    """Render and compress one sample per recording slot for both consumers."""

    def __init__(self, source, render):
        self.source = source
        self.render = render
        self.lock = asyncio.Lock()
        self.frame = None

    def encode(self, raw):
        return jpeg(self.render(raw))

    async def sample(self):
        async with self.lock:
            stamp, raw = self.source.latest
            if self.frame is None or stamp // PERIOD_NS > self.frame.stamp_ns // PERIOD_NS:
                data = await asyncio.to_thread(self.encode, raw)
                self.frame = Preview(stamp, data)
            return self.frame


class PreviewTrack:
    def __init__(self, frames, live):
        self.frames = frames
        self.live = live
        self.previous = None

    async def recv(self):
        source = self.frames.source
        while source.status == "ready":
            fps = source.stream_fps if self.live else FPS
            period = round(10**9 / fps)
            # Fixed slots avoid skipping every other frame on a ~9 Hz Lepton.
            if self.previous is None or source.latest[0] // period > self.previous // period:
                frame = await self.frames.sample()
                if self.previous is None or frame.stamp_ns // period > self.previous // period:
                    self.previous = frame.stamp_ns
                    return frame
            await asyncio.sleep(0.01)
        raise EOFError("Camera unavailable")


def preview_track(source, render, live=False):
    if not hasattr(source, "_preview"):
        source._preview = PreviewFrames(source, render)
    return PreviewTrack(source._preview, live)
