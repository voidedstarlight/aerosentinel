"""Observe one PX4 vehicle. Only battery, host metrics and service reports leave this process."""
from pathlib import Path
from observer import Observer
import logging
import os
import time

import psutil
import serial
from host_metrics import companion_sample
from battery import COMPONENT, encode, mav, metrics_report, service_report


class Monitor:
    def __init__(self, uart, system):
        self.system = system
        self.link = mav.MAVLink(uart, srcSystem=system, srcComponent=COMPONENT)
        self.link.robust_parsing = True
        self.samples = {}
        root = os.getenv("LOITER_DIR")
        self.observer = Observer(Path(root),self.link,system) if root else None
        self.last_sent = self.last_status = -float("inf")
        psutil.cpu_percent()
        self.last_metrics = time.monotonic()
        self.version = os.getenv("COMPANION_VERSION") or "local"

    def receive(self, data, now):
        for msg in self.link.parse_buffer(data) or ():
            if self.observer:
                self.observer.receive(msg, now)
            if (msg.get_srcSystem() != self.system
                    or msg.get_srcComponent() != mav.MAV_COMP_ID_AUTOPILOT1):
                continue
            kind = msg.get_type()
            if kind == "BATTERY_STATUS":
                if msg.id != 0:
                    continue
            elif kind not in ("SYS_STATUS", "HEARTBEAT", "EXTENDED_SYS_STATE", "GLOBAL_POSITION_INT", "MISSION_CURRENT"):
                continue
            self.samples[kind] = now, msg

        if self.observer:
            self.observer.tick(self.samples, now)

        for kind, (at, _) in list(self.samples.items()):
            if now - at >= 3:
                del self.samples[kind]

        if "HEARTBEAT" in self.samples and now - self.last_status >= 2:
            self.link.send(service_report(self.version))
            self.last_status = now

        if "HEARTBEAT" in self.samples and now - self.last_metrics >= 10:
            self.last_metrics = now
            try:
                data = companion_sample()
                self.link.send(metrics_report(data, time.time_ns() // 1_000_000))
            except OSError as error:
                logging.warning("Host metrics unavailable: %s", error)

        # Coalesce bursts. Never retransmit an old sample or echo flight commands.
        # Some PX4 streams only publish battery fields in SYS_STATUS.
        reading = self.samples.get("BATTERY_STATUS") or self.samples.get("SYS_STATUS")
        if reading and now - self.last_sent >= 1:
            at, sample = reading
            if at > self.last_sent:
                self.link.send(encode(sample))
                self.last_sent = now

    def state(self):
        def latest(kind):
            return self.samples.get(kind, (None, None))[1]

        hb = latest("HEARTBEAT")
        land = latest("EXTENDED_SYS_STATE")
        landed = {mav.MAV_LANDED_STATE_ON_GROUND: True,
                  mav.MAV_LANDED_STATE_IN_AIR: False}
        return {
            "armed": bool(hb.base_mode & mav.MAV_MODE_FLAG_SAFETY_ARMED) if hb else None,
            "custom_mode": hb.custom_mode if hb else None,
            "system_status": hb.system_status if hb else None,
            "landed": landed.get(land.landed_state) if land else None,
            "position_received": "GLOBAL_POSITION_INT" in self.samples,
            "battery_received": "BATTERY_STATUS" in self.samples or "SYS_STATUS" in self.samples,
        }


def main():
    logging.basicConfig(level=logging.INFO, format="%(message)s")
    with serial.Serial(os.getenv("SERIAL_DEVICE", "/dev/ttyAMA0"),
                       int(os.getenv("SERIAL_BAUD", "921600")),
                       timeout=0.2, write_timeout=1, exclusive=True) as uart:
        monitor = Monitor(uart, int(os.getenv("MAV_SYSTEM", "1")))
        previous = None
        while True:
            data = uart.read(4096)
            monitor.receive(data, time.monotonic())
            state = monitor.state()
            if state != previous:
                logging.info("PX4 %s", state)
                previous = state


if __name__ == "__main__":
    main()
