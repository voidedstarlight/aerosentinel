"""AeroSentinel battery relay over MAVLink 2. No commands or sensor injection."""
import struct

from pymavlink.dialects.v20 import common as mav

COMPONENT = mav.MAV_COMP_ID_ONBOARD_COMPUTER
# Private TUNNEL payload, versioned magic, percent and centiamps (-1 unknown).
WIRE = struct.Struct("<4sbh")
MAGIC = b"ASB1"


def encode(sample):
    percent = sample.battery_remaining
    current = sample.current_battery
    payload = WIRE.pack(MAGIC, percent if 0 <= percent <= 100 else -1,
                        current if current >= 0 else -1)
    return mav.MAVLink_tunnel_message(0, 0, 0, len(payload), payload.ljust(128, b"\0"))


def decode(msg, system):
    if (msg.get_type() != "TUNNEL" or msg.get_srcSystem() != system
            or msg.get_srcComponent() != COMPONENT or msg.payload_type != 0
            or msg.target_system or msg.target_component or msg.payload_length != WIRE.size):
        return None
    magic, percent, current = WIRE.unpack(bytes(msg.payload[:WIRE.size]))
    if magic != MAGIC or not -1 <= percent <= 100 or current < -1:
        return None
    return {"percent": None if percent == -1 else percent,
            "currentMa": None if current == -1 else current * 10}


def service_report(version):
    """A separate presence frame keeps service status independent of the battery."""
    payload = b"ASV1" + version.encode("ascii")[:124]
    return mav.MAVLink_tunnel_message(0, 0, 0, len(payload), payload.ljust(128, b"\0"))


def service_version(msg, system):
    if (msg.get_type() != "TUNNEL" or msg.get_srcSystem() != system
            or msg.get_srcComponent() != COMPONENT or msg.payload_type != 0
            or msg.target_system or msg.target_component or not 4 < msg.payload_length <= 128):
        return None
    data = bytes(msg.payload[:msg.payload_length])
    if data.startswith(b"ASV1") and all(33 <= c <= 126 for c in data[4:]):
        return data[4:].decode("ascii")
    return None
