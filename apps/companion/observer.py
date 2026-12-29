"""PX4 mission download and durable one-shot recording triggers."""

from datetime import datetime
import json
import time
from uuid import UUID

from battery import mav, COMPONENT
from flight import ASSIGN, READY, CAPTURE, distance_m, tunnel


class Observer:
    def __init__(self, directory, link, system):
        self.root = directory
        self.link = link
        self.system = system
        self.path = directory / "active.json"
        self.job = json.loads(self.path.read_text()) if self.path.exists() else None
        self.items = None
        self.last = 0
        self.assigned = 0
        self.last_capture_report = -1

    def save(self):
        tmp = self.root / "active.tmp"
        tmp.write_text(json.dumps(self.job))
        tmp.replace(self.path)

    def receive(self, msg, now):
        kind = msg.get_type()
        if (
            kind == "TUNNEL"
            and msg.get_srcSystem() == 254
            and msg.get_srcComponent() == 190
            and msg.payload_length == ASSIGN.size
        ):
            tag, key, x, y = ASSIGN.unpack(bytes(msg.payload[: ASSIGN.size]))
            if tag not in (b"ASA1", b"AST1"):
                return
            name = str(UUID(bytes=key))
            if self.job and self.job["airborne"]:
                return
            if (self.root / (name + ".landed")).exists():
                return
            if not self.job or self.job["id"] != name:
                self.job = dict(id=name, expected=[x, y], airborne=False, verify_only=tag == b"AST1")
                self.items = []
                self.last = -10
                if self.job["verify_only"]:
                    # A check replaces the installed plan but never schedules capture.
                    self.path.unlink(missing_ok=True)
                else:
                    self.save()
            elif self.job.get("verify_only", False) != (tag == b"AST1") or self.job["expected"] != [x, y]:
                return
            self.assigned = now
            if self.job.get("target"):
                if self.job.get("verify_only"):
                    self.link.send(tunnel(READY.pack(b"ASC1", key)))
                    return
                ready = self.root / "ready"
                if ready.exists() and time.time() - ready.stat().st_mtime < 3:
                    self.link.send(tunnel(READY.pack(b"ASR1", key)))
            elif self.items is None:
                self.items = []
            return
        if (
            self.items is None
            or msg.get_srcSystem() != self.system
            or msg.get_srcComponent() != 1
            or kind not in ("MISSION_COUNT", "MISSION_ITEM_INT")
            or msg.target_component != COMPONENT
            or msg.target_system != self.system
            or msg.mission_type != 0
        ):
            return
        if kind == "MISSION_COUNT":
            if msg.count != 4:
                self.items = None
                return
            self.items = [None]
        elif not self.items or msg.seq != len(self.items) - 1:
            return
        else:
            self.items.append(msg)
        self.last = -10
        if len(self.items) == 5:
            _, start, hold, home, land = self.items
            self.items = None
            self.link.mission_ack_send(self.system, 1, mav.MAV_MISSION_ACCEPTED)
            if (
                [i.command for i in (start, hold, home, land)] == [22, 16, 16, 21]
                and hold.param1 == 65
                and all(i.frame in (3, 6) and i.autocontinue for i in (start, hold, home, land))
                and [i.z for i in (start, hold, home, land)] == [15, 15, 15, 0]
                and (start.x, start.y) == (home.x, home.y) == (land.x, land.y)
                and hold.param2 == home.param2 == 2
                and [hold.x, hold.y] == self.job["expected"]
            ):
                self.job["target"] = [hold.x / 1e7, hold.y / 1e7]
                if not self.job.get("verify_only"):
                    self.save()

    def report_capture(self, name, arrived, now):
        # Repeat the latest milestones so a dropped report is recoverable.
        if now - self.last_capture_report < 1:
            return
        self.last_capture_report = now
        stamp = duration = 0
        try:
            complete = name.with_suffix(".upload").exists()
            # A trigger or claim alone does not mean the camera produced video.
            if complete or self.has_frames(name):
                start = datetime.fromisoformat(name.with_suffix(".claimed").read_text())
                stamp = int(start.timestamp() * 1000)
                duration = 60 if complete else 0
        except (OSError, ValueError, OverflowError):
            pass
        self.link.send(tunnel(CAPTURE.pack(
            b"ASL1", UUID(name.name).bytes, arrived, stamp, duration
        )))

    @staticmethod
    def has_frames(name):
        with name.with_suffix(".progress").open() as progress:
            return any(line.startswith("frame=") and int(line[6:]) > 0 for line in progress)

    def tick(self, samples, now):
        if self.items is not None and now - self.assigned < 3 and now - self.last > 0.7:
            self.last = now
            if self.items:
                self.link.mission_request_int_send(self.system, 1, len(self.items) - 1)
            else:
                self.link.mission_request_list_send(self.system, 1)
        job = self.job
        if not job or job.get("verify_only") or "target" not in job:
            return

        def fresh(kind, age=2):
            at, msg = samples.get(kind, (-10, None))
            return msg if now - at < age else None

        name = self.root / job["id"]
        if job.get("arrived_ms"):
            self.report_capture(name, job["arrived_ms"], now)
        state = fresh("EXTENDED_SYS_STATE")
        hb = fresh("HEARTBEAT")
        if not state or not hb:
            return
        if job["airborne"] and state.landed_state == mav.MAV_LANDED_STATE_ON_GROUND:
            name.with_suffix(".landed").touch()
            self.path.unlink(missing_ok=True)
            self.job = None
            return
        if (
            state.landed_state != mav.MAV_LANDED_STATE_IN_AIR
            or not hb.base_mode & mav.MAV_MODE_FLAG_SAFETY_ARMED
        ):
            return
        if not job["airborne"]:
            if now - self.assigned > 120 or not self.assigned:
                return
            job["airborne"] = True
            self.save()
        current = fresh("MISSION_CURRENT", 3)
        pos = fresh("GLOBAL_POSITION_INT", 1)
        if current and current.seq == 1 and pos and not job.get("triggered"):
            if distance_m(pos.lat / 1e7, pos.lon / 1e7, *job["target"]) <= 3:
                job["arrived_ms"] = time.time_ns() // 1_000_000
                name.with_suffix(".start").touch()
                job["triggered"] = True
                self.save()
                self.report_capture(name, job["arrived_ms"], now)
