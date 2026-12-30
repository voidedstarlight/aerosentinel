"""Supervised single-aircraft missions."""

import asyncio
import logging
import math
import os
import time
from datetime import datetime, timezone
from uuid import UUID

from mavsdk import System
from mavsdk.mission_raw import MissionItem
from mavsdk.telemetry import LandedState
from battery import mav
from flight import ASSIGN, distance_m, tunnel


def plan(origin, target):
    def item(seq, command, point, altitude=15, hold=0):
        return MissionItem(
            seq,
            mav.MAV_FRAME_GLOBAL_RELATIVE_ALT_INT,
            command,
            int(seq == 0),
            1,
            hold,
            2 if command == mav.MAV_CMD_NAV_WAYPOINT else 0,
            0,
            math.nan,
            *(round(v * 1e7) for v in point),
            altitude,
            0,
        )

    return [
        item(0, mav.MAV_CMD_NAV_TAKEOFF, origin),
        item(1, mav.MAV_CMD_NAV_WAYPOINT, target, hold=65),
        item(2, mav.MAV_CMD_NAV_WAYPOINT, origin),
        item(3, mav.MAV_CMD_NAV_LAND, origin, 0),
    ]


async def first(stream):
    try:
        return await anext(stream)
    finally:
        await stream.aclose()


class Flights:
    def __init__(self, radio):
        self.radio = radio
        self.vehicle = System()
        self.task = self.status = None
        self.connected = False

        self.mode = os.getenv("FLIGHT_MODE", "hitl")
        if self.mode not in ("physical", "hitl"):
            raise ValueError("Invalid FLIGHT_MODE")
        self.pending = self.preview = None

    def require_mode(self):
        if self.radio.fresh("hitl") is not (self.mode == "hitl"):
            raise RuntimeError("Missing or mismatched PX4 heartbeat")

    def preview_report(self):
        if self.pending:
            if time.monotonic() >= self.pending[3]:
                self.preview["state"] = "expired"
                self.pending = None
            elif self.radio.fresh("hitl") is not (self.mode == "hitl"):
                self.preview["state"] = "failed"
                self.pending = None
        return self.preview

    def request(self, job, *, action):
        mid = job["mission_id"]
        if self.task and not self.task.done():
            return
        if self.status and self.status["mission_id"] == mid:
            return
        if action == "startMission":
            if not self.pending or self.pending[0] != mid:
                self.status = dict(mission_id=mid, state="failed")
                return
            _, origin, items, expires = self.pending
            self.preview = self.pending = None
            self.status = dict(mission_id=mid, state="preparing", readback="px4")
            self.task = asyncio.create_task(self.launch(job, origin, items, expires))
        elif action in ("previewMission", "verifyMission"):
            self.pending = self.preview = self.status = None
            if action == "previewMission":
                self.preview = dict(mission_id=mid, mode=self.mode, state="uploading")
            else:
                self.status = dict(mission_id=mid, state="preparing")
            self.task = asyncio.create_task(self.prepare(job))

    async def cancel(self, mid):
        if self.preview and self.preview["mission_id"] == mid:
            self.task.cancel()
            await asyncio.gather(self.task, return_exceptions=True)
            self.pending = self.preview = None

    @staticmethod
    def check_age(job):
        requested = datetime.fromisoformat(job["requested_at"]).timestamp()
        if not -5 <= time.time() - requested <= 60:
            raise ValueError("Stale assignment")

    async def upload(self, job):
        self.check_age(job)
        target = (job["target"]["latitude"], job["target"]["longitude"])
        if not (-90 <= target[0] <= 90 and -180 <= target[1] <= 180):
            raise ValueError("Invalid target coordinates")
        drone = self.vehicle
        if not self.connected:
            await drone.connect(system_address="udpin://127.0.0.1:14553")
            self.connected = True
        telemetry = drone.telemetry
        async for health in telemetry.health():
            if health.is_global_position_ok and health.is_home_position_ok:
                break
        else:
            raise RuntimeError("No navigation health")
        if await first(telemetry.armed()) or await first(telemetry.in_air()):
            raise RuntimeError("Aircraft not ready")
        position = await first(telemetry.position())
        origin = position.latitude_deg, position.longitude_deg
        self.require_mode()
        self.check_age(job)
        items = plan(origin, target)
        await drone.mission_raw.upload_mission(items)
        await self.validate(items)
        self.require_mode()
        return origin, items

    async def validate(self, items):
        actual = await self.vehicle.mission_raw.download_mission()
        for expected, installed in zip(items, actual, strict=True):
            if any(
                getattr(expected, field) != getattr(installed, field)
                for field in ("seq", "command", "x", "y", "z", "param1", "autocontinue")
            ):
                raise ValueError("Mission verification failed")
            if installed.frame not in (3, 6):
                raise ValueError("Unexpected altitude reference")
            if expected.command == mav.MAV_CMD_NAV_WAYPOINT and installed.param2 != expected.param2:
                raise ValueError("Unexpected waypoint acceptance radius")

    async def prepare(self, job):
        try:
            async with asyncio.timeout(50):
                origin, items = await self.upload(job)
                if self.preview:
                    self.pending = (job["mission_id"], origin, items, time.monotonic() + 120)
                    self.preview.update(
                        state="ready",
                        verified_at=datetime.now(timezone.utc).isoformat(),
                        origin=[items[0].y / 1e7, items[0].x / 1e7],
                    )
                else:
                    self.status["readback"] = "px4"
                    await self.assign(job, items, verify_only=True)
                    await self.check_position(job, origin)
                    self.status["state"] = "verified"
        except Exception:
            logging.exception("Mission preparation failed")
            (self.preview or self.status)["state"] = "failed"

    async def assign(self, job, items, *, verify_only):
        key = UUID(job["mission_id"]).bytes
        tag = b"AST1" if verify_only else b"ASA1"
        request = tunnel(ASSIGN.pack(tag, key, items[1].x, items[1].y))
        while self.radio.fresh("checked" if verify_only else "ready", 2) != key:
            self.radio.send(request)
            if "assignment_sent_at" not in self.status:
                self.status["assignment_sent_at"] = datetime.now(timezone.utc).isoformat()
            await asyncio.sleep(0.4)
        self.status["readback"] = "both"

    async def check_position(self, job, origin):
        telemetry = self.vehicle.telemetry
        self.require_mode()
        self.check_age(job)
        current = await first(telemetry.position())
        if not distance_m(*origin, current.latitude_deg, current.longitude_deg) <= 2:
            raise ValueError("Launch position changed")
        if self.radio.changed is None:
            raise RuntimeError("Manager disconnected")
        if await first(telemetry.armed()) or await first(telemetry.in_air()):
            raise RuntimeError("Aircraft already armed")

    async def launch(self, job, origin, items, expires):
        try:
            async with asyncio.timeout(50):
                target = job["target"]
                if (round(target["latitude"] * 1e7), round(target["longitude"] * 1e7)) != (
                    items[1].x,
                    items[1].y,
                ):
                    raise ValueError("Target changed")
                if time.monotonic() >= expires:
                    raise ValueError("Preview expired")
                await self.check_position(job, origin)
                await self.assign(job, items, verify_only=False)
                await self.validate(items)
                health = await first(self.vehicle.telemetry.health())
                if not (
                    health.is_global_position_ok and health.is_home_position_ok and health.is_armable
                ):
                    raise RuntimeError("Aircraft not ready")
                await self.check_position(job, origin)
                self.require_mode()
                self.check_age(job)
                if time.monotonic() >= expires or self.radio.changed is None:
                    raise RuntimeError("Approval expired or disconnected")
        except Exception:
            logging.exception("Launch checks failed")
            self.status["state"] = "failed"
            return

        # A command timeout can mean a lost ACK. Never retry launch or report
        # standby until PX4 confirms the aircraft is back on the ground.
        try:
            await self.vehicle.action.arm()
            await self.vehicle.mission_raw.start_mission()
        except Exception:
            logging.exception("Launch unconfirmed, check PX4 in QGroundControl")
            self.status["state"] = "unconfirmed"

        airborne = False
        async for state in self.vehicle.telemetry.landed_state():
            if state == LandedState.IN_AIR:
                if not airborne:
                    self.status["airborne_at"] = datetime.now(timezone.utc).isoformat()
                airborne = True
                self.status["state"] = "flying"
            elif state == LandedState.ON_GROUND:
                if airborne:
                    self.status["landed_at"] = datetime.now(timezone.utc).isoformat()
                    self.status["state"] = "landed"
                    return
                if not await first(self.vehicle.telemetry.armed()):
                    self.status["state"] = "failed"
                    return
