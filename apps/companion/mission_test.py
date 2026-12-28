"""Run with the companion and ground dependencies. No aircraft or serial device."""

import asyncio
import hashlib
import json
import recorder
import io
import os
import sys
import tempfile
import uuid
from pathlib import Path
from types import SimpleNamespace

root = Path(__file__).resolve().parents[2]
sys.path.extend([str(root / "packages/telemetry"), str(root / "apps/ground/src")])
from battery import mav, COMPONENT
from flight import ASSIGN, tunnel, distance_m
from monitor import Monitor
from missions import Flights, LandedState, plan
from unittest.mock import AsyncMock, patch


def test_flight(directory):
    os.environ["LOITER_DIR"] = str(directory)
    directory.joinpath("ready").touch()
    aircraft = mav.MAVLink(None, srcSystem=1, srcComponent=1)
    ground = mav.MAVLink(None, srcSystem=254, srcComponent=190)
    uart = io.BytesIO()
    monitor = Monitor(uart, 1)
    key = uuid.uuid4()
    origin = (51.001, -1.001)
    target = (51.0, -1.0)
    items = plan(origin, target)
    assert [i.command for i in items] == [22, 16, 16, 21]
    assert [i.z for i in items] == [15, 15, 15, 0]
    assert (
        distance_m(*target, 51.000025, -1.0) < 3 < distance_m(*target, 51.00003, -1.0)
    )
    packet = tunnel(ASSIGN.pack(b"ASA1", key.bytes, items[1].x, items[1].y)).pack(
        ground
    )
    monitor.receive(packet, 10)
    monitor.receive(aircraft.mission_count_encode(1, COMPONENT, 4).pack(aircraft), 10)
    for i in items:
        monitor.receive(
            aircraft.mission_item_int_encode(
                1,
                COMPONENT,
                i.seq,
                i.frame,
                i.command,
                i.current,
                i.autocontinue,
                i.param1,
                i.param2,
                i.param3,
                i.param4,
                i.x,
                i.y,
                i.z,
            ).pack(aircraft),
            10,
        )
    monitor.receive(packet, 10)
    assert b"ASR1" + key.bytes in uart.getvalue()
    trigger = directory / (str(key) + ".start")

    def tick(landed, lat):
        monitor.observer.tick(
            {
                k: (11, SimpleNamespace(**v))
                for k, v in {
                    "HEARTBEAT": dict(base_mode=128),
                    "MISSION_CURRENT": dict(seq=1),
                    "EXTENDED_SYS_STATE": dict(landed_state=landed),
                    "GLOBAL_POSITION_INT": dict(lat=lat, lon=-10000000),
                }.items()
            },
            11,
        )

    tick(1, 510000000)
    assert not trigger.with_suffix(".landed").exists()
    tick(2, 510000300)
    assert not trigger.exists()
    tick(2, 510000250)
    assert trigger.exists()
    trigger.unlink()
    monitor = Monitor(uart, 1)
    tick(2, 510000000)
    assert not trigger.exists()
    tick(1, 510000000)
    assert trigger.with_suffix(".landed").exists()


async def check_launch():
    async def states():
        assert flights.status["state"] == "unconfirmed"
        yield LandedState.IN_AIR
        assert flights.status["state"] == "flying"
        yield LandedState.ON_GROUND

    flights = Flights(None)
    flights.prepare = AsyncMock()
    flights.status = {"state": "preparing"}
    flights.vehicle = SimpleNamespace(
        telemetry=SimpleNamespace(landed_state=states),
        action=SimpleNamespace(arm=AsyncMock()),
        mission_raw=SimpleNamespace(start_mission=AsyncMock(side_effect=TimeoutError)),
    )

    with patch("missions.logging.exception") as warning:
        await flights.run({})
    warning.assert_called_once()
    flights.vehicle.action.arm.assert_awaited_once()
    flights.vehicle.mission_raw.start_mission.assert_awaited_once()
    assert flights.status["state"] == "landed"


def check_upload(directory):
    queue = directory / (str(uuid.uuid4()) + ".upload")
    queue.write_text("2026-01-01T00:00:00Z")
    clip = queue.with_suffix(".mp4")
    clip.write_bytes(b"clip")
    grants = []

    def manager(request, **kwargs):
        if request.full_url.endswith("/authorize"):
            assert request.get_header("Authorization") == "Bearer enrolled"
            grants.append(json.loads(request.data)["upload_hash"])
            return io.BytesIO(b"{}")
        key = request.get_header("Authorization").removeprefix("Bearer ")
        assert hashlib.sha256(key.encode()).hexdigest() == grants[-1]
        assert request.data == (b"clip" if len(grants) == 1 else b"")
        return io.BytesIO(
            b'{"state":"Processing"}' if len(grants) == 1 else b'{"state":"Ready"}'
        )

    with (
        patch.dict(
            os.environ,
            MANAGER_URL="https://manager:1833",
            COMPANION_PASSWORD="enrolled",
        ),
        patch("urllib.request.urlopen", manager),
    ):
        recorder.upload(queue, None)
        assert clip.exists()
        recorder.upload(queue, None)
        assert not clip.exists()
        assert len(set(grants)) == 2


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as tmp:
        test_flight(Path(tmp))
        check_upload(Path(tmp))
    asyncio.run(check_launch())
