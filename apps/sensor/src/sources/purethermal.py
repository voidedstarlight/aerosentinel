"""Radiometric Lepton 3.5, TLinear output in hundredths of a kelvin."""

import array
import asyncio
import fcntl
import logging
import math
import os
import re
import struct
import time
from collections import deque
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import NamedTuple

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


class Region(NamedTuple):
    x: float
    y: float
    width: int
    height: int
    warm: bool


class ThermalTrack:
    """One warm or cool region in the last nine detector frames."""

    def __init__(self, warm):
        self.warm = warm
        self.points = deque()
        self.reported = False

    def moving(self):
        if len(self.points) < 5:
            return False
        _, first = self.points[0]
        _, last = self.points[-1]
        dx, dy = last.x - first.x, last.y - first.y
        distance = math.hypot(dx, dy)
        if distance < 4:
            return False
        # Discount center shifts explained by growth from a fixed edge.
        shift_x = max(0, abs(dx) - abs(last.width - first.width) / 2)
        shift_y = max(0, abs(dy) - abs(last.height - first.height) / 2)
        if math.hypot(shift_x, shift_y) < 2:
            return False
        # Require an intermediate position along the path. A light switching
        # off as another switches on must not count as a single moving blob.
        for _, point in self.points:
            progress = ((point.x - first.x) * dx + (point.y - first.y) * dy) / distance
            if 1.5 <= progress <= distance - 1.5:
                return True
        return False


class Detector:
    def __init__(self):
        self.background = None
        self.frame_number = 0
        self.tracks = []
        self.last_update = None

    def track(self, candidates, now):
        if self.last_update is not None and now - self.last_update > 1:
            self.tracks.clear()
        self.last_update = now
        self.frame_number += 1
        n = self.frame_number
        # Retire tracks after five missed frames, including reported tracks.
        self.tracks = [t for t in self.tracks if n - t.points[-1][0] <= 5]
        pairs = []
        for track in self.tracks:
            while track.points[0][0] <= n - 9:
                track.points.popleft()
            _, last = track.points[-1]
            for index, current in candidates.items():
                distance = math.hypot(current.x - last.x, current.y - last.y)
                if current.warm == track.warm and distance <= 6:
                    pairs.append((distance, index, track))

        # Associate nearest regions one-to-one before starting new tracks.
        matches = {}
        used = set()
        for _, index, track in sorted(pairs, key=lambda pair: pair[0]):
            if index not in matches and track not in used:
                matches[index] = track
                used.add(track)

        moving = []
        for index, current in candidates.items():
            track = matches.get(index)
            if track is None:
                track = ThermalTrack(current.warm)
                self.tracks.append(track)
            track.points.append((n, current))
            if not track.reported and track.moving():
                track.reported = True
                moving.append(index)
        return moving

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
        candidates = {}
        for index, (x, y, width, height, area) in enumerate(stats[1:], 1):
            if area >= 12 and height >= 6 and 1.2 <= height / width <= 5:
                region = np.s_[y:y + height, x:x + width]
                pixels = (labels[region] == index) & (mask[region] != 0)
                if not pixels.any():
                    continue
                warm = delta[region][pixels].mean() > 0
                candidates[index] = Region(x + width / 2, y + height / 2, width, height, warm)

        regions = self.track(candidates, now)
        if not regions:
            return None
        matched = np.isin(labels, regions) & (mask != 0)
        # Use the strongest signed departure and its pre-update background.
        y, x = np.unravel_index(np.argmax(np.abs(delta) * matched), frame.shape)
        height, width = frame.shape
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
    recording_title = "Thermal recording"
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
                    if detector.frame_number:
                        self.status = "ready"
                    if data is not None:
                        raise_incident(
                            source_id=self.name,
                            source_type="thermal",
                            observation_type="thermal.temperature_anomaly",
                            data=data,
                            rule_revision="thermal-human-v2",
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
        def render(frame):
            levels = cv2.normalize(frame, None, 0, 255, cv2.NORM_MINMAX, cv2.CV_8U)
            return cv2.applyColorMap(levels, cv2.COLORMAP_INFERNO)

        return preview_track(self, render, live)
