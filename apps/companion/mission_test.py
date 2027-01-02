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
from companion import Companion
from datetime import datetime, timezone
from missions import Flights, LandedState, plan
from unittest.mock import AsyncMock, patch


def test_flight(directory, verify_only=False):
    os.environ["LOITER_DIR"] = str(directory)
    directory.joinpath("ready").touch()
    aircraft = mav.MAVLink(None, srcSystem=1, srcComponent=1)
    ground = mav.MAVLink(None, srcSystem=254, srcComponent=190)
    uart = io.BytesIO()
    monitor = Monitor(uart, 1)
    # MAVLink 2 trims trailing zero bytes on the wire.
    key = uuid.UUID(int=0x100 if verify_only else 0x200)

    def tunnel_payloads():
        messages = mav.MAVLink(None).parse_buffer(uart.getvalue()) or []
        return [
            bytes(msg.payload[:msg.payload_length])
            for msg in messages
            if msg.get_type() == "TUNNEL"
        ]

    origin = (51.001, -1.001)
    target = (51.0, -1.0)
    items = plan(origin, target)
    assert [i.command for i in items] == [22, 16, 16, 21]
    assert [i.z for i in items] == [15, 15, 15, 0]
    assert (
        distance_m(*target, 51.000025, -1.0) < 3 < distance_m(*target, 51.00003, -1.0)
    )
    packet = tunnel(ASSIGN.pack(b"AST1" if verify_only else b"ASA1", key.bytes, items[1].x, items[1].y)).pack(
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
    if verify_only:
        assert b"ASC1" + key.bytes in tunnel_payloads()
        assert not any(data.startswith(b"ASR1") for data in tunnel_payloads())
        assert not (directory / "active.json").exists()
    else:
        assert b"ASR1" + key.bytes in tunnel_payloads()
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
    assert not any(data.startswith(b"ASL1") for data in tunnel_payloads())
    tick(2, 510000250)
    if verify_only:
        assert not trigger.exists()
        return
    assert trigger.exists()
    radio = Companion()
    start = datetime.now(timezone.utc)
    trigger.with_suffix(".claimed").write_text(start.isoformat())
    progress = trigger.with_suffix(".progress")
    progress.write_text("frame=0\n")
    def report(now):
        uart.seek(0)
        uart.truncate()
        monitor.observer.tick({}, now)
        radio.datagram_received(uart.getvalue(), ("127.0.0.1", 14551))
        return radio.fresh("capture")

    arrived = report(12)
    assert arrived["start_ms"] is None
    assert arrived["arrived_ms"] <= int(start.timestamp()*1000)
    progress.write_text("frame=1\n")
    assert report(13) == dict(mission_id=str(key), arrived_ms=arrived["arrived_ms"], start_ms=int(start.timestamp()*1000), duration=0)
    trigger.with_suffix(".upload").write_text(start.isoformat())
    assert report(14)["duration"] == 60
    trigger.unlink()
    monitor = Monitor(uart, 1)
    tick(2, 510000000)
    assert not trigger.exists()
    tick(1, 510000000)
    assert trigger.with_suffix(".landed").exists()


def heartbeat(radio, enabled):
    sender = mav.MAVLink(None, srcSystem=radio.system, srcComponent=1)
    mode = mav.MAV_MODE_FLAG_HIL_ENABLED if enabled else 0
    packet = sender.heartbeat_encode(2, 12, mode, 0, 3).pack(sender)
    radio.datagram_received(packet, ("127.0.0.1", 14551))


async def check_dynamic_plan():
    radio = Companion()
    radio.changed = asyncio.Event()
    flights = Flights(radio)
    flights.connected = True
    mission = SimpleNamespace(upload_mission=AsyncMock(), download_mission=AsyncMock())

    async def sample(value):
        yield value

    telemetry = SimpleNamespace(
        health=lambda: sample(SimpleNamespace(
            is_global_position_ok=True, is_home_position_ok=True, is_armable=True)),
        armed=lambda: sample(False),
        in_air=lambda: sample(False),
        position=lambda: sample(position),
    )
    flights.vehicle = SimpleNamespace(telemetry=telemetry, mission_raw=mission)
    for n in (1, 2):
        origin = (47 + n / 100, 8.0)
        position = SimpleNamespace(latitude_deg=origin[0], longitude_deg=origin[1])
        target = (origin[0], 8 + n / 1000)
        key = uuid.uuid4()
        job = dict(mission_id=str(key), sensor_id="new-sensor",
                   requested_at=datetime.now(timezone.utc).isoformat(),
                   target=dict(latitude=target[0], longitude=target[1]))
        radio.record("ready", key.bytes)
        heartbeat(radio, True)
        mission.download_mission.return_value = plan(origin, target)
        flights.request(job, action="previewMission")
        await flights.task
        assert flights.preview["state"] == "ready"
        assert flights.status is None
        items = mission.upload_mission.await_args.args[0]
        assert [(i.x, i.y) for i in items] == [
            (round(lat * 1e7), round(lon * 1e7))
            for lat, lon in (origin, target, origin, origin)
        ]
    heartbeat(radio, False)
    async def request(action):
        flights.request(job, action=action)
        await flights.task

    with patch("missions.logging.exception"):
        await request("previewMission")
    assert flights.preview["state"] == "failed"
    assert mission.upload_mission.await_count == 2

    heartbeat(radio, True)
    flights.vehicle.action = SimpleNamespace(arm=AsyncMock())
    mission.start_mission = AsyncMock()
    mission.download_mission.return_value[1].x += 1
    with patch("missions.logging.exception"):
        await request("verifyMission")
    assert flights.status["state"] == "failed"
    mission.download_mission.return_value = plan(origin, target)

    # A normal ready response cannot satisfy a readback-only request.
    def no_response(packet):
        assert bytes(packet.payload[:4]) == b"AST1"
        raise TimeoutError

    radio.send = no_response
    with patch("missions.logging.exception"):
        flights.status = None
        await request("verifyMission")
    assert flights.status["state"] == "failed" and flights.status["readback"] == "px4"

    pi = mav.MAVLink(None, srcSystem=radio.system, srcComponent=COMPONENT)
    def respond(packet):
        reply = tunnel(b"ASC1" + bytes(packet.payload[4:20]))
        radio.datagram_received(reply.pack(pi), ("127.0.0.1", 14551))

    radio.send = respond
    flights.status = None
    flights.request(job, action="verifyMission")
    await flights.task
    assert flights.status["state"] == "verified"
    assert flights.status["readback"] == "both"
    flights.vehicle.action.arm.assert_not_awaited()
    mission.start_mission.assert_not_awaited()


    # Physical mode requires a fresh, explicitly non-HIL heartbeat.
    with patch.dict(os.environ, FLIGHT_MODE="physical"):
        flights = Flights(radio)
    flights.connected = True
    flights.vehicle = SimpleNamespace(telemetry=telemetry, mission_raw=mission,
                                      action=SimpleNamespace(arm=AsyncMock()))
    radio.samples.pop("hitl")
    with patch("missions.logging.exception"):
        await request("previewMission")
    assert flights.preview["state"] == "failed"
    heartbeat(radio, False)
    await request("previewMission")
    assert flights.preview["state"] == "ready"
    await flights.cancel(job["mission_id"])
    flights.request(job, action="startMission")
    assert flights.status["state"] == "failed"
    flights.vehicle.action.arm.assert_not_awaited()

    def acknowledge(packet):
        assert bytes(packet.payload[:4]) == b"ASA1"
        radio.record("ready", bytes(packet.payload[4:20]))
    radio.send = acknowledge
    for change in ("route", "heartbeat", "position", "expired"):
        job["mission_id"] = str(uuid.uuid4())
        heartbeat(radio, False)
        await request("previewMission")
        assert flights.preview["state"] == "ready"
        if change == "route":
            mission.download_mission.return_value[1].x += 1
        elif change == "heartbeat":
            heartbeat(radio, True)
        elif change == "position":
            position.latitude_deg += 0.001
        else:
            flights.pending = (*flights.pending[:3], 0)
        with patch("missions.logging.exception"):
            await request("startMission")
        assert flights.status["state"] == "failed"
        flights.vehicle.action.arm.assert_not_awaited()
        mission.download_mission.return_value = plan(origin, target)
        position.latitude_deg = origin[0]

    async def states():
        assert flights.status["state"] == "unconfirmed"
        yield LandedState.IN_AIR
        assert flights.status["state"] == "flying"
        yield LandedState.ON_GROUND

    telemetry.landed_state = states
    mission.start_mission.side_effect = TimeoutError
    job["mission_id"] = str(uuid.uuid4())
    mission.upload_mission.reset_mock()
    await request("previewMission")
    flights.vehicle.action.arm.assert_not_awaited()
    mission.start_mission.assert_not_awaited()
    with patch("missions.logging.exception") as warning:
        await request("startMission")
    mission.upload_mission.assert_awaited_once()
    warning.assert_called_once()
    flights.vehicle.action.arm.assert_awaited_once()
    flights.vehicle.mission_raw.start_mission.assert_awaited_once()
    assert flights.status["state"] == "landed"
    assert datetime.fromisoformat(flights.status["airborne_at"]) <= datetime.fromisoformat(
        flights.status["landed_at"]
    )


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
        test_flight(Path(tmp), verify_only=True)
        test_flight(Path(tmp))
        check_upload(Path(tmp))
    asyncio.run(check_dynamic_plan())
