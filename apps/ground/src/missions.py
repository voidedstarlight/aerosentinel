"""Single aircraft, supervised, pre-approved straight routes only."""

import asyncio
import json
import logging
import math
import os
import time
from datetime import datetime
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
        self.routes = json.loads(os.getenv("APPROVED_ROUTES") or "{}")
        self.vehicle = System()
        self.task = self.status = None
        self.connected = False

    def request(self, job):
        if self.task and not self.task.done():
            return
        if self.status and self.status["mission_id"] == job["mission_id"]:
            return
        self.status = dict(mission_id=job["mission_id"], state="preparing")
        self.task = asyncio.create_task(self.run(job))

    async def prepare(self, job):
        target = (job["target"]["latitude"], job["target"]["longitude"])
        route = self.routes[job["sensor_id"]]
        if list(target) != route["target"]:
            raise ValueError("Destination outside approved route")
        drone = self.vehicle
        if not self.connected:
            await drone.connect(system_address="udpin://127.0.0.1:14553")
            self.connected = True
        telemetry = drone.telemetry
        async for health in telemetry.health():
            if (
                health.is_global_position_ok
                and health.is_home_position_ok
                and health.is_armable
            ):
                break
        if not (
            health.is_global_position_ok
            and health.is_home_position_ok
            and health.is_armable
            and not await first(telemetry.armed())
            and not await first(telemetry.in_air())
        ):
            raise RuntimeError("Aircraft not ready")
        position = await first(telemetry.position())
        origin = position.latitude_deg, position.longitude_deg
        if not distance_m(*origin, *route["origin"]) <= 2:
            raise ValueError("Unexpected launch site")
        items = plan(origin, target)
        await drone.mission_raw.upload_mission(items)
        actual = await drone.mission_raw.download_mission()
        for expected, installed in zip(items, actual, strict=True):
            if any(
                getattr(expected, field) != getattr(installed, field)
                for field in ("seq", "command", "x", "y", "z", "param1", "autocontinue")
            ):
                raise ValueError("Mission verification failed")
            if installed.frame not in (3, 6):
                raise ValueError("Unexpected altitude reference")
        key = UUID(job["mission_id"]).bytes
        request = tunnel(ASSIGN.pack(b"ASA1", key, items[1].x, items[1].y))
        while self.radio.fresh("ready", 2) != key:
            self.radio.send(request)
            await asyncio.sleep(0.4)
        if (
            not -5
            <= time.time() - datetime.fromisoformat(job["requested_at"]).timestamp()
            <= 60
        ):
            raise ValueError("Stale assignment")
        current = await first(telemetry.position())
        if not distance_m(*origin, current.latitude_deg, current.longitude_deg) <= 2:
            raise ValueError("Launch position changed")
        if self.radio.changed is None:
            raise RuntimeError("Manager disconnected")
        if await first(telemetry.armed()):
            raise RuntimeError("Aircraft already armed")

    async def run(self, job):
        try:
            await asyncio.wait_for(self.prepare(job), 50)
        except Exception:
            logging.exception("Flight preparation failed")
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
                airborne = True
                self.status["state"] = "flying"
            elif state == LandedState.ON_GROUND:
                if airborne:
                    self.status["state"] = "landed"
                    return
                if not await first(self.vehicle.telemetry.armed()):
                    self.status["state"] = "failed"
                    return
