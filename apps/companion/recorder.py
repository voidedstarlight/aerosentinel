"""Durable capture and post-landing upload queues on the Pi."""

import asyncio
import hashlib
import json
import logging
import os
import secrets
import ssl
import subprocess
import threading
import time
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(os.getenv("LOITER_DIR", "/loiter"))


CAMERA = [
    "ffmpeg", "-nostdin", "-loglevel", "error", "-f", "v4l2",
    "-input_format", "mjpeg", "-framerate", "30", "-video_size", "1920x1080",
    "-i", "/dev/video0", "-an",
]


def capture(trigger):
    # Exclusive creation is the durable claim, including after a process restart.
    claim = trigger.with_suffix(".claimed")
    try:
        claim.touch(exist_ok=False)
    except FileExistsError:
        return
    if (
        trigger.with_suffix(".landed").exists()
        or time.time() - trigger.stat().st_mtime > 5
    ):
        raise ValueError("Expired capture trigger")
    start = datetime.now(timezone.utc).isoformat()
    claim.write_text(start)
    path = trigger.with_suffix(".mp4")
    subprocess.run(
        CAMERA + [
            "-progress", str(trigger.with_suffix(".progress")),
            "-vf", "scale=1280:720",
            "-t",
            "60",
            "-r",
            "25",
            "-fps_mode",
            "cfr",
            "-c:v",
            "libx264",
            "-preset",
            "ultrafast",
            "-pix_fmt",
            "yuv420p",
            "-b:v",
            "4M",
            "-maxrate",
            "5M",
            "-bufsize",
            "5M",
            "-movflags",
            "+faststart",
            str(path),
        ],
        check=True,
        timeout=80,
    )
    duration = subprocess.check_output(
        [
            "ffprobe",
            "-v",
            "error",
            "-select_streams",
            "v:0",
            "-show_entries",
            "stream=duration",
            "-of",
            "csv=p=0",
            str(path),
        ],
        timeout=10,
    )
    if float(duration) != 60:
        raise ValueError("Incomplete clip")
    tmp = trigger.with_suffix(".tmp")
    tmp.write_text(start)
    tmp.replace(trigger.with_suffix(".upload"))


def upload(queue, context):
    url = os.environ["MANAGER_URL"].rstrip("/") + "/api/loiter/" + queue.stem
    if not url.startswith("https://"):
        raise ValueError("HTTPS required")
    # A short request authenticates the recorder before sending any video.
    # Re-negotiate on retry so restarts need no persisted upload secrets.
    key = secrets.token_hex(32)
    grant = urllib.request.Request(
        url + "/authorize",
        data=json.dumps(
            {"upload_hash": hashlib.sha256(key.encode()).hexdigest()}
        ).encode(),
        headers={
            "Content-Type": "application/json",
            "X-Aerosentinel": "1",
        },
    )
    grant.add_unredirected_header(
        "Authorization", "Bearer " + os.environ["COMPANION_PASSWORD"]
    )
    with urllib.request.urlopen(grant, context=context, timeout=10):
        pass
    video = queue.with_suffix(".mp4")
    request = urllib.request.Request(
        url + "?" + urllib.parse.urlencode({"start": queue.read_text()}),
        data=b"" if queue.with_suffix(".sent").exists() else video.read_bytes(),
        headers={
            "Content-Type": "application/octet-stream",
            "X-Aerosentinel": "1",
        },
    )
    request.add_unredirected_header("Authorization", "Bearer " + key)
    with urllib.request.urlopen(request, context=context, timeout=100) as response:
        state = json.load(response)["state"]
    if state == "Processing":
        queue.with_suffix(".sent").touch()
    elif state == "Pending":
        queue.with_suffix(".sent").unlink(missing_ok=True)
    elif state == "Ready":
        queue.rename(queue.with_suffix(".done"))
        video.unlink()
    elif state == "Failed":
        queue.rename(queue.with_suffix(".failed"))
        logging.error("Archive verification failed for %s", queue.stem)


def uploads(context):
    while True:
        for queue in ROOT.glob("*.upload"):
            if queue.with_suffix(".landed").exists():
                try:
                    upload(queue, context)
                except Exception:
                    logging.exception("Upload deferred")
        time.sleep(10)


if __name__ == "__main__":
    if not os.getenv("COMPANION_PASSWORD") or not os.getenv(
        "MANAGER_URL", ""
    ).startswith("https://"):
        raise ValueError("Configure manager and upload token")
    tls = ssl.create_default_context(cafile="/certs/ca.crt")
    threading.Thread(target=uploads, args=(tls,), daemon=True).start()
    import preview

    threading.Thread(target=lambda: asyncio.run(preview.run(tls, ROOT, CAMERA)), daemon=True).start()
    while True:
        if os.access("/dev/video0", os.R_OK | os.W_OK):
            (ROOT / "ready").touch()
        for trigger in ROOT.glob("*.start"):
            if not trigger.with_suffix(".claimed").exists():
                try:
                    with preview.camera_lock:
                        capture(trigger)
                except Exception:
                    logging.exception("Capture failed")
        time.sleep(0.05)
