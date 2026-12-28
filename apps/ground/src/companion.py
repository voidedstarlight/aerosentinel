"""Read MAVLink radio telemetry from the local mavp2p endpoint."""
import asyncio
import logging
import os
import time

from battery import decode, mav, service_version

log = logging.getLogger(__name__)


class Companion(asyncio.DatagramProtocol):
    def __init__(self):
        self.system = int(os.getenv("MAV_SYSTEM", "1"))
        self.samples = {}

    def fresh(self, key, timeout=3):
        sample = self.samples.get(key)
        if sample and time.monotonic() - sample[0] < timeout:
            return sample[1]
        return None

    @property
    def latest(self):
        return self.fresh("companion") or self.fresh("battery")

    @property
    def position(self):
        return self.fresh("position")

    @property
    def service(self):
        version = self.fresh("version", 6)
        return {"online": bool(version or self.fresh("companion", 6)), "version": version}

    def record(self, key, value):
        if key not in self.samples:
            log.info("Receiving %s telemetry", key)
        self.samples[key] = time.monotonic(), value

    def datagram_received(self, packet, addr):
        # mavp2p emits complete frames. Discard partial frames at datagram boundaries.
        parser = mav.MAVLink(None)
        parser.robust_parsing = True
        for msg in parser.parse_buffer(packet) or ():
            if msg.get_srcSystem() != self.system:
                continue
            if msg.get_srcComponent() != mav.MAV_COMP_ID_AUTOPILOT1:
                version = service_version(msg, self.system)
                if version:
                    self.record("version", version)
                    continue
                reading = decode(msg, self.system)
                if reading is not None:
                    self.record("companion", reading)
                continue
            if msg.get_type() == "BATTERY_STATUS" and msg.id == 0:
                self.record("battery", {
                    "percent": msg.battery_remaining if 0 <= msg.battery_remaining <= 100 else None,
                    "currentMa": msg.current_battery * 10 if msg.current_battery >= 0 else None,
                })
            elif msg.get_type() == "GPS_RAW_INT":
                # A fresh estimate can outlive the GPS fix. Require satellite data.
                if (2 <= msg.fix_type <= 6 and abs(msg.lat) <= 900000000
                        and abs(msg.lon) <= 1800000000 and (msg.lat or msg.lon)):
                    self.record("position", {"latitude": msg.lat / 1e7, "longitude": msg.lon / 1e7})
                else:
                    self.samples.pop("position", None)

    def connection_lost(self, exc):
        self.samples.clear()
