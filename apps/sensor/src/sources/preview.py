import asyncio
from fractions import Fraction

from aiortc import VideoStreamTrack
from aiortc.mediastreams import MediaStreamError

FPS = 8


class PreviewFrames:
    """Keep one rendered camera sample for both the recorder and live sender."""

    def __init__(self, source, render):
        self.source = source
        self.render = render
        self.lock = asyncio.Lock()
        self.stamp = None
        self.frame = None

    async def sample(self):
        async with self.lock:
            stamp, raw = self.source.latest
            if self.stamp is None or stamp - self.stamp >= 10**9 // FPS:
                frame = await asyncio.to_thread(self.render, raw)
                frame.pts = stamp * 90000 // 10**9
                frame.time_base = Fraction(1, 90000)
                self.stamp, self.frame = stamp, frame
            return self.stamp, self.frame


class PreviewTrack(VideoStreamTrack):
    def __init__(self, frames, live):
        super().__init__()
        self.frames = frames
        self.live = live
        self.previous = None

    async def recv(self):
        source = self.frames.source
        while self.readyState == "live" and source.status == "ready":
            fps = source.stream_fps if self.live else FPS
            # Check the capture timestamp before resizing or colour conversion.
            due = 0 if self.previous is None else self.previous + round(10**9 / fps)
            if source.latest[0] >= due:
                stamp, frame = await self.frames.sample()
                if stamp >= due:
                    self.previous = stamp
                    return frame
            await asyncio.sleep(0.01)
        self.stop()
        raise MediaStreamError


def preview_track(source, render, live=False):
    if not hasattr(source, "_preview"):
        source._preview = PreviewFrames(source, render)
    return PreviewTrack(source._preview, live)
