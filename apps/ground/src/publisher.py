"""Publish the ground station's V4L2 capture device to MediaMTX over WHIP."""

import asyncio
import base64
import json
import logging
import os
import signal
import ssl
import subprocess

import httpx
import psutil
from host_metrics import sample
from companion import Companion
from whip import send_video
from aiortc import VideoStreamTrack
from aiortc.mediastreams import MediaStreamError, VIDEO_TIME_BASE
from av import VideoFrame

from websockets.asyncio.client import connect
from websockets.exceptions import WebSocketException

log = logging.getLogger(__name__)


class FpvTrack(VideoStreamTrack):
    """Drain capture continuously, sending only requested frames to the H.264 encoder."""

    def __init__(self, pipe, rate):
        super().__init__()
        self.pipe = pipe
        self.rate = rate
        self.index = -1
        self.last = None

    async def recv(self):
        while True:
            data = await asyncio.to_thread(self.pipe.read, 1920 * 1080 * 3 // 2)
            if len(data) != 1920 * 1080 * 3 // 2:
                self.stop()
                raise MediaStreamError
            self.index += 1
            if self.last is None or (self.index - self.last) * self.rate() >= 8:
                break
        self.last = self.index
        frame = VideoFrame(1920, 1080, "yuv420p")
        offset = 0
        for plane in frame.planes:
            plane.update(memoryview(data)[offset:offset + plane.buffer_size])
            offset += plane.buffer_size
        frame.pts = self.index * 90000 // 8
        frame.time_base = VIDEO_TIME_BASE
        return frame


async def session(socket, companion):
    changed = asyncio.Event()
    state = "off"

    def report(status):
        nonlocal state
        state = status
        changed.set()

    async def capture(rate):
        while True:
            try:
                await publish(report, rate)
            except Exception:
                log.exception("FPV publishing interrupted")
            report("interrupted")
            await asyncio.sleep(3)

    async def control():
        active = None
        rate = 0
        enabled = os.getenv("FPV_PUBLISH_ENABLED", "false").lower() == "true"
        try:
            async for message in socket:
                command = json.loads(message)
                if "mission" in command:
                    if companion and getattr(companion, "flights", None):
                        companion.flights.request(command["mission"])
                    continue
                fps = command["fps"]
                if not enabled or fps == rate or fps not in (0, 0.2, 2, 8):
                    continue
                rate = fps
                if active and rate:
                    continue
                if active:
                    active.cancel()
                    await asyncio.gather(active, return_exceptions=True)
                active = asyncio.create_task(capture(lambda: rate)) if rate else None
                if not active:
                    report("off")
        finally:
            if active:
                active.cancel()
                await asyncio.gather(active, return_exceptions=True)

    async def send_reports():
        psutil.cpu_percent()
        next_sample = asyncio.get_running_loop().time() + 10
        if companion:
            companion.changed = changed
        while True:
            changed.clear()
            payload = {"status": state, "groundVersion": os.getenv("GROUND_VERSION") or "local"}
            if companion:
                if flights := getattr(companion, "flights", None):
                    payload["missions"] = True
                    if flights.status:
                        payload["flight"] = flights.status
                payload["battery"] = companion.latest
                payload["position"] = companion.position
                payload["companion"] = companion.service
                if companion.pending_metrics:
                    payload["companionMetrics"] = companion.pending_metrics
                    companion.pending_metrics = None
            now = asyncio.get_running_loop().time()
            if now >= next_sample:
                next_sample = now + 10
                try:
                    payload["groundMetrics"] = sample()
                except OSError as error:
                    log.warning("Host metrics unavailable: %s", error)
            await socket.send(json.dumps(payload))
            try:
                await asyncio.wait_for(changed.wait(), timeout=1)
            except TimeoutError:
                pass

    # Only the station holding the manager connection can publish FPV.
    tasks = [asyncio.create_task(send_reports()), asyncio.create_task(control())]
    try:
        done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        for task in done:
            task.result()
    finally:
        if companion:
            companion.changed = None
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)


async def report_status(endpoint, tls, auth, companion):
    url = endpoint.copy_with(scheme="wss", path="/api/ground/socket", query=None, fragment=None)
    basic = base64.b64encode(":".join(auth).encode()).decode()
    while True:
        try:
            async with connect(str(url), ssl=tls, proxy=None, open_timeout=5,
                               additional_headers={"Authorization": "Basic " + basic}) as socket:
                await session(socket, companion)
        except (OSError, TimeoutError, WebSocketException) as error:
            log.warning("Ground status connection unavailable: %s", error)
        await asyncio.sleep(3)


async def publish(report, rate):
    endpoint = httpx.URL(os.environ["WHIP_URL"])
    if endpoint.scheme != "https" or not endpoint.host or endpoint.userinfo:
        raise ValueError("WHIP_URL must be an HTTPS endpoint without credentials")

    tls = ssl.create_default_context(cafile=os.environ["CAMPUS_CA"])
    auth = (
        os.getenv("MEDIA_PUBLISH_USERNAME", "ground-station"),
        os.environ["MEDIA_PUBLISH_PASSWORD"],
    )
    device = os.environ.get("CAPTURE_DEVICE", "/dev/video0")
    input_format = os.getenv("VIDEO_INPUT_FORMAT")
    capture = [
        "ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "warning",
        "-f", "v4l2", "-video_size", "1920x1080", "-framerate", "30",
    ]
    if input_format:
        capture.extend(["-input_format", input_format])
    capture.extend([
        "-i", device, "-an", "-vf", "fps=8,scale=1920:1080",
        "-pix_fmt", "yuv420p", "-f", "rawvideo", "pipe:1",
    ])

    stop = asyncio.Event()
    report("starting")
    log.info("Opening %s at 1920x1080", device)
    with subprocess.Popen(capture, stdout=subprocess.PIPE) as camera:
        track = FpvTrack(camera.stdout, rate)
        try:
            await send_video(track, endpoint, tls, auth, stop, report, camera.kill)
        finally:
            camera.kill()
            track.stop()


async def run():
    endpoint = httpx.URL(os.environ["WHIP_URL"])
    if endpoint.scheme != "https" or not endpoint.host or endpoint.userinfo:
        raise ValueError("WHIP_URL must be an HTTPS endpoint without credentials")
    tls = ssl.create_default_context(cafile=os.environ["CAMPUS_CA"])
    auth = (os.getenv("MEDIA_PUBLISH_USERNAME", "ground-station"),
            os.environ["MEDIA_PUBLISH_PASSWORD"])
    stop = asyncio.Event()
    for sig in (signal.SIGINT, signal.SIGTERM):
        asyncio.get_running_loop().add_signal_handler(sig, stop.set)
    listener = companion = None
    if host := os.getenv("COMPANION_BIND"):
        listener, companion = await asyncio.get_running_loop().create_datagram_endpoint(
            Companion, local_addr=(host, int(os.getenv("COMPANION_PORT", "14551")))
        )
    if companion and os.getenv("APPROVED_ROUTES") not in (None, "", "{}"):
        from missions import Flights
        companion.flights = Flights(companion)
    reporter = asyncio.create_task(report_status(endpoint, tls, auth, companion))
    try:
        await stop.wait()
    finally:
        if listener:
            listener.close()
        reporter.cancel()
        await asyncio.gather(reporter, return_exceptions=True)


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s")
    logging.getLogger("httpx").setLevel(logging.WARNING)
    asyncio.run(run())
