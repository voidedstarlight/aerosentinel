"""Synthetic PX4 -> Pi -> ground. No hardware or network required."""
import io
from unittest.mock import patch
from pathlib import Path
import sys

root = Path(__file__).resolve().parents[2]
sys.path.extend([str(root / "packages/telemetry"), str(root / "apps/ground/src")])

from battery import mav, metrics_report, decode_metrics
from companion import Companion
from monitor import Monitor


def sample(percent, current, system=1, component=1, battery_id=0):
    link = mav.MAVLink(None, srcSystem=system, srcComponent=component)
    msg = link.battery_status_encode(battery_id, 0, 0, 32767, [65535] * 10,
                                     current, -1, -1, percent)
    return msg.pack(link)


@patch("time.monotonic")
def main(clock):
    clock.return_value = 0
    uart = io.BytesIO()
    pi = Monitor(uart, 1)
    ground = Companion()
    for ignored in (sample(80, 1, system=2), sample(80, 1, component=191),
                    sample(80, 1, battery_id=1)):
        pi.receive(ignored, 0)
    assert not uart.getvalue()
    for t, (percent, current) in enumerate(((73, 164), (0, 0), (-1, -1))):
        clock.return_value = t
        packet = sample(percent, current)
        pi.receive(packet[:5], t)
        pi.receive(packet[5:], t)
        pi.receive(packet, t)
        frame = uart.getvalue()
        assert len(frame) == 12 + frame[1]
        uart.seek(0)
        uart.truncate()
        ground.datagram_received(frame, None)
        assert ground.latest == {"voltageMv": None, "percent": max(0, percent), "currentMa": max(0, current * 10)}
    pi.receive(b"", 6)
    assert not pi.samples and not uart.getvalue()
    for missed in range(1, 6):
        clock.return_value = 1 + missed
        ground.datagram_received(frame, None)
        assert ground.latest == {"voltageMv": None, "percent": 0, "currentMa": 0}
    clock.return_value = 7
    for bad in (sample(80, 1, system=2), frame[:-1], frame[:-1] + bytes([frame[-1] ^ 1])):
        ground.datagram_received(bad, None)
    assert ground.latest is None
    assert ground.service == {"online": True, "version": None}
    link = mav.MAVLink(None, srcSystem=1, srcComponent=1)
    status = link.sys_status_encode(0, 0, 0, 130, 15480, 1000, 70, 0, 0, 0, 0, 0, 0).pack(link)
    direct = Companion()
    direct.datagram_received(status, None)
    assert direct.latest["voltageMv"] == 15480
    cells = link.battery_status_encode(0, 0, 0, 32767, [3900] * 4 + [65535] * 6,
                                       30, -1, -1, 70)
    direct.datagram_received(cells.pack(link), None)
    assert direct.latest["voltageMv"] == 15600
    pi.receive(status, 7)
    assert pi.state()["battery_received"]
    ground.datagram_received(uart.getvalue(), None)
    assert ground.latest == {"voltageMv": 15480, "percent": 70, "currentMa": 10000}
    uart.seek(0)
    uart.truncate()
    pi.receive(sample(42, 30) + status, 8)
    ground.datagram_received(uart.getvalue(), None)
    assert ground.latest == {"voltageMv": 15480, "percent": 42, "currentMa": 300}

    def gps(fix, lat=465123456, system=1):
        link = mav.MAVLink(None, srcSystem=system, srcComponent=1)
        return link.gps_raw_int_encode(100, fix, lat, -1201234567, 0, 0, 0, 0, 0, 10).pack(link)

    ground.datagram_received(sample(42, 30) + gps(3), None)
    assert ground.latest == {"voltageMv": 15480, "percent": 42, "currentMa": 300}
    assert ground.position == {"latitude": 46.5123456, "longitude": -120.1234567}
    ground.datagram_received(gps(1), None)
    assert ground.position is None and ground.latest
    ground.datagram_received(gps(3, system=2) + gps(3, 910000000), None)
    assert ground.position is None
    ground.datagram_received(gps(3), None)
    clock.return_value = 13
    ground.datagram_received(sample(0, 0), None)
    assert ground.position is None and ground.latest["percent"] == 0
    assert ground.latest["voltageMv"] is None
    assert not ground.service["online"]  # Direct PX4 data does not prove Pi presence.
    pi.version = "v1.2.3"
    source = mav.MAVLink(None, srcSystem=1, srcComponent=1)
    heartbeat = source.heartbeat_encode(2, 12, 0, 0, 3).pack(source)
    pi.receive(heartbeat, 10)
    ground.datagram_received(uart.getvalue(), None)
    assert ground.service == {"online": True, "version": "v1.2.3"}
    assert ground.pending_metrics is not None
    assert ground.pending_metrics["cpu_count"] > 0
    assert ground.pending_metrics["host_uptime_seconds"] >= 0
    ground.pending_metrics = None
    clock.return_value = 50
    uart.seek(0)
    uart.truncate()
    pi.receive(heartbeat, 19.9)
    ground.datagram_received(uart.getvalue(), None)
    assert ground.pending_metrics is None
    uart.seek(0)
    uart.truncate()
    pi.receive(heartbeat, 20)
    ground.datagram_received(uart.getvalue(), None)
    assert ground.pending_metrics is not None
    data = ground.pending_metrics | {"temperature_c": None, "storage_free_bytes": None}
    wire = metrics_report(data, 123456).pack(pi.link)
    msg = mav.MAVLink(None).parse_char(wire)
    result = decode_metrics(msg, 1)
    assert result["sent_at_ms"] == 123456 and result["temperature_c"] is None
    assert result["storage_free_bytes"] is None and decode_metrics(msg, 2) is None
    ground.connection_lost(None)
    assert not ground.service["online"]
    print("Battery relay, direct SiK, GPS, companion version and expiry passed")


if __name__ == "__main__":
    main()
