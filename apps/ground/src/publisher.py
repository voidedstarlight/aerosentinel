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
from companion import Companion
from whip import send_video
from aiortc.contrib.media import MediaPlayer

from websockets.asyncio.client import connect
from websockets.exceptions import WebSocketException

log = logging.getLogger(__name__)


async def report_status(endpoint, tls, auth, current_status, changed, companion):
    url = endpoint.copy_with(scheme="wss", path="/api/ground/socket", query=None, fragment=None)
    basic = base64.b64encode(":".join(auth).encode()).decode()
    while True:
        try:
            async with connect(str(url), ssl=tls, proxy=None, open_timeout=5,
                               additional_headers={"Authorization": "Basic " + basic}) as socket:
                while True:
                    changed.clear()
                    report = {"status": current_status()}
                    if companion and companion.latest:
                        report["battery"] = companion.latest.get("battery")
                    await socket.send(json.dumps(report))
                    try:
                        await asyncio.wait_for(changed.wait(), timeout=1 if companion else 15)
                    except TimeoutError:
                        pass
        except (OSError, TimeoutError, WebSocketException) as error:
            log.warning("Ground status connection unavailable: %s", error)
            await asyncio.sleep(3)



async def publish(report):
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
        "-i", device, "-an", "-c:v", "libx264", "-preset", "ultrafast",
        "-tune", "zerolatency", "-profile:v", "baseline", "-pix_fmt", "yuv420p",
        "-g", "30", "-bf", "0", "-f", "mpegts", "-muxdelay", "0",
        "-flush_packets", "1", "pipe:1",
    ])

    stop = asyncio.Event()
    loop = asyncio.get_running_loop()
    report("starting")
    log.info("Opening %s at 1920x1080, 30 fps", device)
    with subprocess.Popen(capture, stdout=subprocess.PIPE) as encoder:
        def stop_capture():
            stop.set()
            encoder.kill()

        for sig in (signal.SIGTERM, signal.SIGINT):
            loop.add_signal_handler(sig, stop_capture)
        try:
            try:
                source = await asyncio.to_thread(
                    MediaPlayer, encoder.stdout, format="mpegts", decode=False,
                    options={"probesize": "32768", "analyzeduration": "500000"},
                )
            except Exception:
                if stop.is_set():
                    return
                raise
            if source.video is None:
                raise RuntimeError("Capture encoder has no H.264 video track")
            try:
                await send_video(source.video, endpoint, tls, auth, stop, report, encoder.kill)
            finally:
                source.video.stop()
        finally:
            stop_capture()
            for sig in (signal.SIGTERM, signal.SIGINT):
                loop.remove_signal_handler(sig)


async def run():
    endpoint = httpx.URL(os.environ["WHIP_URL"])
    if endpoint.scheme != "https" or not endpoint.host or endpoint.userinfo:
        raise ValueError("WHIP_URL must be an HTTPS endpoint without credentials")
    tls = ssl.create_default_context(cafile=os.environ["CAMPUS_CA"])
    auth = (os.getenv("MEDIA_PUBLISH_USERNAME", "ground-station"),
            os.environ["MEDIA_PUBLISH_PASSWORD"])
    changed = asyncio.Event()
    state = "off"

    def report(status):
        nonlocal state
        state = status
        changed.set()

    stop = asyncio.Event()
    for sig in (signal.SIGINT, signal.SIGTERM):
        asyncio.get_running_loop().add_signal_handler(sig, stop.set)
    listener = companion = None
    if host := os.getenv("COMPANION_BIND"):
        listener, companion = await asyncio.get_running_loop().create_datagram_endpoint(
            Companion, local_addr=(host, int(os.getenv("COMPANION_PORT", "14660")))
        )
    reporter = asyncio.create_task(report_status(endpoint, tls, auth, lambda: state, changed, companion))
    try:
        if os.getenv("FPV_PUBLISH_ENABLED", "false").lower() == "true":
            try:
                await publish(report)
            except Exception:
                log.exception("FPV publishing interrupted")
                report("interrupted")
                for sig in (signal.SIGINT, signal.SIGTERM):
                    asyncio.get_running_loop().add_signal_handler(sig, stop.set)
                await stop.wait()
        else:
            log.info("Ground station ready. FPV publishing is disabled.")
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
