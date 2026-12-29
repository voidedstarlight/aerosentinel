"""Read MAVLink radio telemetry from the local mavp2p endpoint."""
import asyncio
import logging
import os
import time
from uuid import UUID

from flight import CAPTURE

from battery import decode, decode_metrics, mav, pack_voltage, service_version

log = logging.getLogger(__name__)


class Companion(asyncio.DatagramProtocol):
    def __init__(self):
        self.system = int(os.getenv("MAV_SYSTEM", "1"))
        self.samples = {}
        self.changed = None
        self.pending_metrics = None

    def fresh(self, key, timeout=3):
        sample = self.samples.get(key)
        if sample and time.monotonic() - sample[0] < timeout:
            return sample[1]
        return None

    @property
    def latest(self):
        # Hold each field through five missed 1 Hz samples. GPS and presence
        # have independent expiry, and a valid zero is a real measurement.
        values = {}
        for field in ("percent", "currentMa", "voltageMv"):
            value = self.fresh(("companion", field), 6)
            values[field] = self.fresh(("battery", field), 6) if value is None else value
        if values["voltageMv"] is None:
            values["voltageMv"] = self.fresh(("system", "voltageMv"), 6)
        return values if any(v is not None for v in values.values()) else None

    @property
    def position(self):
        return self.fresh("position")

    @property
    def service(self):
        version = self.fresh("version", 6)
        return {"online": bool(version or self.fresh("companion", 6)), "version": version}

    def record(self, key, value):
        if isinstance(key, str) and key not in self.samples:
            log.info("Receiving %s telemetry", key)
        self.samples[key] = time.monotonic(), value

    def battery(self, source, values):
        self.record(source, True)
        for field, value in values.items():
            if value is not None:
                self.record((source, field), value)

    def connection_made(self, transport):
        self.transport = transport
        self.sender = mav.MAVLink(None, srcSystem=254, srcComponent=190)

    def send(self, message):
        self.transport.sendto(message.pack(self.sender), self.router)
        self.sender.seq = (self.sender.seq + 1) % 256

    def datagram_received(self, packet, addr):
        self.router = addr
        received = time.time_ns() // 1_000_000
        # mavp2p emits complete frames. Discard partial frames at datagram boundaries.
        parser = mav.MAVLink(None)
        parser.robust_parsing = True
        for msg in parser.parse_buffer(packet) or ():
            if msg.get_srcSystem() != self.system:
                continue
            if msg.get_srcComponent() != mav.MAV_COMP_ID_AUTOPILOT1:
                if msg.get_srcComponent() == mav.MAV_COMP_ID_ONBOARD_COMPUTER and msg.get_type() == "TUNNEL":
                    data = bytes(msg.payload[:msg.payload_length])
                    if data.startswith(b"ASR1") and len(data) == 20:
                        self.record("ready", data[4:])
                    elif data.startswith(b"ASC1") and len(data) == 20:
                        self.record("checked", data[4:])
                    elif data.startswith(b"ASL1") and len(data) == CAPTURE.size:
                        _, key, arrived, start, duration = CAPTURE.unpack(data)
                        if (duration in (0, 60) and 0 < arrived < 253402300740000
                                and (not start and not duration or arrived <= start < 253402300740000)):
                            self.record("capture", {
                                "mission_id": str(UUID(bytes=key)),
                                "arrived_ms": arrived,
                                "start_ms": start or None,
                                "duration": duration,
                            })
                sample = decode_metrics(msg, self.system)
                if sample is not None:
                    if sample["sent_at_ms"] != self.fresh("metrics_stamp", 30):
                        self.record("metrics_stamp", sample["sent_at_ms"])
                        self.pending_metrics = {**sample, "ground_at_ms": received}
                        if self.changed:
                            self.changed.set()
                    continue
                version = service_version(msg, self.system)
                if version:
                    self.record("version", version)
                    continue
                reading = decode(msg, self.system)
                if reading is not None:
                    self.battery("companion", reading)
                continue
            if msg.get_type() == "HEARTBEAT":
                self.record("hitl", bool(msg.base_mode & mav.MAV_MODE_FLAG_HIL_ENABLED))
            elif msg.get_type() == "BATTERY_STATUS" and msg.id == 0:
                self.battery("battery", {
                    "voltageMv": pack_voltage(msg),
                    "percent": msg.battery_remaining if 0 <= msg.battery_remaining <= 100 else None,
                    "currentMa": msg.current_battery * 10 if msg.current_battery >= 0 else None,
                })
            elif msg.get_type() == "SYS_STATUS":
                voltage = pack_voltage(msg)
                if voltage is not None:
                    self.record(("system", "voltageMv"), voltage)
            elif msg.get_type() == "GPS_RAW_INT":
                # A fresh estimate can outlive the GPS fix. Require satellite data.
                if (2 <= msg.fix_type <= 6 and abs(msg.lat) <= 900000000
                        and abs(msg.lon) <= 1800000000 and (msg.lat or msg.lon)):
                    self.record("position", {"latitude": msg.lat / 1e7, "longitude": msg.lon / 1e7})
                else:
                    self.samples.pop("position", None)

    def connection_lost(self, exc):
        self.samples.clear()
        self.pending_metrics = None
