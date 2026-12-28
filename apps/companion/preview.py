"""Viewer-driven loiter preview, independent of recording and uploads."""

import asyncio
import json
import logging
import os
import socket
import subprocess
import threading
from pathlib import Path

import httpx
import psutil
from whip import CameraTrack, send_video

camera_lock = threading.Lock()


def wifi_connected():
    for name, addresses in psutil.net_if_addrs().items():
        device = Path("/sys/class/net") / name
        try:
            if ((device / "wireless").is_dir()
                    and (device / "operstate").read_text().strip() == "up"
                    and any(a.family in (socket.AF_INET, socket.AF_INET6)
                            and not a.address.startswith("fe80:") for a in addresses)):
                return True
        except OSError:
            continue
    return False


def airborne(active):
    # A preflight failure can leave an unarmed assignment on disk.
    # The manager gates dispatch and preparation, even before local assignment.
    try:
        return json.loads(active.read_text())["airborne"]
    except FileNotFoundError:
        return False
    except (OSError, ValueError, KeyError):
        return True


async def guard(stop, active):
    # Enforce local state even while an HTTPS poll is pending.
    while not stop.is_set():
        if airborne(active) or not wifi_connected():
            stop.set()
            return
        await asyncio.sleep(0.2)


async def publish(base, tls, lease, camera_input, stop, rate):
    endpoint = httpx.URL(base + "/live/" + lease["path"] + "/whip")
    command = camera_input + [
        "-vf", "fps=8,scale=1280:720", "-pix_fmt", "yuv420p", "-f", "rawvideo", "pipe:1",
    ]
    if not camera_lock.acquire(blocking=False):
        return
    try:
        with subprocess.Popen(command, stdout=subprocess.PIPE) as camera:
            track = CameraTrack(camera.stdout, rate, 1280, 720)
            try:
                await send_video(track, endpoint, tls, ("companion", lease["token"]),
                                 stop, lambda state: logging.info("Loiter %s", state), camera.kill)
            finally:
                camera.kill()
                track.stop()
    finally:
        camera_lock.release()


async def run(tls, root, camera_input):
    base = os.environ["MANAGER_URL"].rstrip("/")
    headers = {"Authorization": "Bearer " + os.environ["COMPANION_PASSWORD"], "X-Aerosentinel": "1"}
    publisher = None
    active = root / "active.json"
    async with httpx.AsyncClient(verify=tls, headers=headers, timeout=2, trust_env=False) as client:
        while True:
            lease = {}
            try:
                if not airborne(active) and wifi_connected() and os.access("/dev/video0", os.R_OK | os.W_OK):
                    response = await asyncio.wait_for(client.post(base + "/api/companion/preview"), 2)
                    lease = response.raise_for_status().json()
            except Exception:
                logging.warning("Loiter preview control unavailable", exc_info=True)
            fps = lease.get("fps", 0)
            if airborne(active) or not wifi_connected():
                fps = 0
            if publisher and (not fps or stop.is_set() or publisher.done() or token != lease.get("token")):
                stop.set()
                await watcher
                try:
                    await publisher
                except Exception:
                    logging.exception("Loiter preview ended")
                publisher = None
            if fps in (0.2, 2, 8) and not publisher:
                token = lease["token"]
                stop = asyncio.Event()
                watcher = asyncio.create_task(guard(stop, active))
                publisher = asyncio.create_task(publish(base, tls, lease, camera_input, stop, lambda: fps))
            await asyncio.sleep(1)
