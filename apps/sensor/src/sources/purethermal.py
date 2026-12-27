"""Radiometric Lepton 3.5, TLinear output in hundredths of a kelvin."""

import array
import asyncio
import fcntl
import logging
import os
import re
import struct
import time
from collections import deque
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import cv2
import numpy as np

from . import Source
from .preview import preview_track


LEPTON_MODELS = {
    "500-0763-01": "FLIR Lepton 2.5",
    "500-0771-01": "FLIR Lepton 3.5",
    "500-0758-03": "FLIR Lepton 3.1R",
    "500-1387-00": "FLIR Lepton UW"
}


def flir_part_number(device):
    # PureThermal OEM extension unit 4, selector 8, UVC_GET_CUR.
    data = array.array("B", bytes(32))
    query = struct.pack("@BBBHP", 4, 8, 0x81, len(data), data.buffer_info()[0])
    # Linux UVCIOC_CTRL_QUERY = _IOWR('u', 0x21, struct uvc_xu_control_query).
    request = 0xC0007521 | (len(query) << 16)
    with device.open("rb", buffering=0) as camera:
        fcntl.ioctl(camera, request, query)
    return data.tobytes().split(b"\0", 1)[0].decode("ascii").strip()


def discover(directory):
    return next((path for path in sorted(directory.glob("*"))
                 if re.fullmatch(r"usb-GroupGets_PureThermal_.*-video-index0", path.name)
                 and path.exists()), None)


class Detector:
    def __init__(self):
        self.background = None
        self.history = deque(maxlen=9)
        self.active = False

    def update(self, frame, now):
        if self.background is None:
            self.start = now
            self.background = frame.copy()
            self.count = 1
            return None

        if now - self.start < 30:
            self.count += 1
            cv2.accumulateWeighted(frame, self.background, 1 / self.count)
            return None

        threshold = 3.0
        delta = frame - self.background
        mask = (np.abs(delta) >= threshold).astype(np.uint8)
        # Slowly absorb persistent foreground while following ambient drift.
        cv2.accumulateWeighted(frame, self.background, 0.0005)
        cv2.accumulateWeighted(frame, self.background, 0.0045, mask=1 - mask)

        closed = cv2.morphologyEx(mask, cv2.MORPH_CLOSE, np.ones((3, 3), np.uint8))
        _, labels, stats, _ = cv2.connectedComponentsWithStats(closed)
        candidates = np.zeros_like(mask)
        for index, (x, y, width, height, area) in enumerate(stats[1:], 1):
            if area >= 12 and height >= 6 and 1.2 <= height / width <= 5:
                region = np.s_[y:y + height, x:x + width]
                candidates[region] |= (labels[region] == index) & mask[region]

        # Allow small movements without counting unrelated blobs across the scene.
        self.history.append(cv2.dilate(candidates, np.ones((9, 9), np.uint8)))
        if len(self.history) < 9:
            return None
        confirmed = np.sum(self.history, axis=0) >= 5
        if not confirmed.any():
            self.active = False
            return None
        matched = confirmed & (candidates != 0)
        if self.active or not matched.any():
            return None

        self.active = True
        # Use the strongest signed departure and its pre-update background.
        y, x = np.unravel_index(np.argmax(np.abs(delta) * matched), frame.shape)
        height, width = frame.shape
        regions = np.unique(labels[matched])
        boxes = []
        for region in regions:
            left, top, w, h, _ = map(int, stats[region])
            boxes.append({"x": left / width, "y": top / height,
                          "width": w / width, "height": h / height})
        return {
            "temperature_c": round(float(frame[y, x]), 2),
            "background_c": round(float(frame[y, x] - delta[y, x]), 2),
            "delta_c": round(float(delta[y, x]), 2),
            "threshold_c": threshold,
            "bounding_boxes": boxes,
        }


class PureThermal(Source):
    description = "PureThermal camera"
    name = "purethermal"
    streamable = True
    recording_type = "fixed_thermal"
    aspect_ratio = 160 / 120
    status = "starting"

    def __init__(self):
        directory = Path(os.getenv("V4L_BY_ID_DIR", "/dev/v4l/by-id"))
        self.device = discover(directory)

    def is_installed(self):
        if self.device is None:
            return False
        try:
            part = flir_part_number(self.device)
            if part:
                self.description = LEPTON_MODELS.get(part, f"FLIR {part}")
        except (OSError, UnicodeDecodeError) as error:
            logging.warning("Cannot read FLIR part number: %s", error)
        return True

    def read(self):
        ok, frame = self.camera.read()
        if not ok or frame.dtype != np.uint16 or frame.shape != (120, 160):
            raise OSError("Expected a 160x120 Y16 frame")
        return frame.astype(np.float32) * 0.01 - 273.15

    async def monitor(self, raise_incident):
        device = self.device
        if device is None:
            raise OSError("No PureThermal found at startup")
        self.status = "starting"
        detector = Detector()
        # Serialize release with any outstanding blocking read during cancellation.
        loop = asyncio.get_running_loop()
        with ThreadPoolExecutor(max_workers=1) as worker:
            self.camera = cv2.VideoCapture(str(device), cv2.CAP_V4L2)
            try:
                for prop, value in (
                    (cv2.CAP_PROP_FOURCC, cv2.VideoWriter_fourcc(*"Y16 ")),
                    (cv2.CAP_PROP_FRAME_WIDTH, 160),
                    (cv2.CAP_PROP_FRAME_HEIGHT, 120),
                    (cv2.CAP_PROP_CONVERT_RGB, 0),
                ):
                    if not self.camera.set(prop, value):
                        raise OSError(f"Cannot configure {device} property {prop}")
                while True:
                    frame = await loop.run_in_executor(worker, self.read)
                    data = detector.update(frame, time.monotonic())
                    self.latest = (time.monotonic_ns(), frame)
                    if detector.history:
                        self.status = "ready"
                    if data is not None:
                        raise_incident(
                            source_id=self.name,
                            source_type="thermal",
                            observation_type="thermal.temperature_anomaly",
                            data=data,
                            rule_revision="thermal-human-v1",
                        )
            finally:
                await loop.run_in_executor(worker, self.camera.release)

    async def run(self, raise_incident):
        while True:
            try:
                await self.monitor(raise_incident)
            except (OSError, cv2.error):
                self.status = "fault"
                logging.exception("Thermal capture failed, retrying in 5 seconds")
                await asyncio.sleep(5)

    def track(self, *, live=False):
        from av import VideoFrame

        def render(frame):
            levels = cv2.normalize(frame, None, 0, 255, cv2.NORM_MINMAX, cv2.CV_8U)
            colors = cv2.applyColorMap(levels, cv2.COLORMAP_INFERNO)
            return VideoFrame.from_ndarray(colors, format="bgr24").reformat(format="yuv420p")

        return preview_track(self, render, live)
