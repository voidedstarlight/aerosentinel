"""Synthetic PX4 -> Pi -> ground. No hardware or network required."""
import asyncio
import io
from pathlib import Path
import sys

root = Path(__file__).resolve().parents[2]
sys.path.extend([str(root / "packages/telemetry"), str(root / "apps/ground/src")])

from battery import mav
from companion import Companion
from monitor import Monitor


def sample(percent, current, system=1, component=1, battery_id=0):
    link = mav.MAVLink(None, srcSystem=system, srcComponent=component)
    msg = link.battery_status_encode(battery_id, 0, 0, 32767, [65535] * 10,
                                     current, -1, -1, percent)
    return msg.pack(link)


async def main():
    uart = io.BytesIO()
    pi = Monitor(uart, 1)
    ground = Companion()
    for ignored in (sample(80, 1, system=2), sample(80, 1, component=191),
                    sample(80, 1, battery_id=1)):
        pi.receive(ignored, 0)
    assert not uart.getvalue()
    for t, (percent, current) in enumerate(((73, 164), (0, 0), (-1, -1))):
        packet = sample(percent, current)
        pi.receive(packet[:5], t)
        pi.receive(packet[5:], t)
        pi.receive(packet, t)
        frame = uart.getvalue()
        assert len(frame) == 12 + frame[1]
        uart.seek(0)
        uart.truncate()
        ground.datagram_received(frame, None)
        assert ground.latest == {
            "percent": None if percent < 0 else percent,
            "currentMa": None if current < 0 else current * 10,
        }
    pi.receive(b"", 6)
    assert not pi.samples and not uart.getvalue()
    await asyncio.sleep(3.1)
    for bad in (packet, frame[:-1], frame[:-1] + bytes([frame[-1] ^ 1])):
        ground.datagram_received(bad, None)
    assert ground.latest is None
    print("Battery relay, filtering, zero, unknown and expiry passed")


if __name__ == "__main__":
    asyncio.run(main())
