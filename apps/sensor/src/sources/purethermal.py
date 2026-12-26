"""Radiometric Lepton 3.5, TLinear output in hundredths of a kelvin."""

import asyncio
import logging
import os
import re
import time
from collections import deque
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import cv2
import numpy as np

from . import Source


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

        mask = (np.abs(frame - self.background) >= 3).astype(np.uint8)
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
        pixels = frame[confirmed & (candidates != 0)]
        if not self.active and pixels.size:
            self.active = True
            return round(float(pixels.max()), 2)
        return None


class PureThermal(Source):
    description = "PureThermal camera"
    name = "purethermal"
    status = "starting"

    def __init__(self):
        directory = Path(os.getenv("V4L_BY_ID_DIR", "/dev/v4l/by-id"))
        self.device = discover(directory)

    def is_installed(self):
        return self.device is not None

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
                    peak = detector.update(frame, time.monotonic())
                    if detector.history:
                        self.status = "ready"
                    if peak is not None:
                        raise_incident(
                            observation_type="surface_temperature",
                            value=peak,
                            unit="degC",
                            quality={"clock_synced": False, "calibration": "unknown"},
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
