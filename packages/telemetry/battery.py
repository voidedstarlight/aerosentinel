"""AeroSentinel battery relay over MAVLink 2. No commands or sensor injection."""
import struct

from pymavlink.dialects.v20 import common as mav

COMPONENT = mav.MAV_COMP_ID_ONBOARD_COMPUTER
# Private TUNNEL payload, versioned magic, percent and centiamps (-1 unknown).
LEGACY = struct.Struct("<4sbh")
WIRE = struct.Struct("<4sbhI")  # ASB2 adds total pack millivolts, zero if unknown.


def pack_voltage(sample):
    if sample.get_type() == "SYS_STATUS":
        return sample.voltage_battery if 0 < sample.voltage_battery < 65535 else None
    # MAVLink packs either a total or individual cells into the same array.
    cells = [v for v in sample.voltages if 0 < v < 65535]
    cells.extend(v for v in sample.voltages_ext if 0 < v < 65535)
    return sum(cells) or None


def encode(sample):
    percent = sample.battery_remaining
    current = sample.current_battery
    payload = WIRE.pack(b"ASB2", percent if 0 <= percent <= 100 else -1,
                        current if current >= 0 else -1, pack_voltage(sample) or 0)
    return mav.MAVLink_tunnel_message(0, 0, 0, len(payload), payload.ljust(128, b"\0"))


def decode(msg, system):
    if (msg.get_type() != "TUNNEL" or msg.get_srcSystem() != system
            or msg.get_srcComponent() != COMPONENT or msg.payload_type != 0
            or msg.target_system or msg.target_component):
        return None
    data = bytes(msg.payload[:msg.payload_length])
    if len(data) == WIRE.size and data.startswith(b"ASB2"):
        _, percent, current, voltage = WIRE.unpack(data)
    elif len(data) == LEGACY.size and data.startswith(b"ASB1"):
        _, percent, current = LEGACY.unpack(data)
        voltage = 0
    else:
        return None
    if not -1 <= percent <= 100 or current < -1:
        return None
    return {"voltageMv": voltage or None,
            "percent": None if percent == -1 else percent,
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


# ASM1: Unix ms, CPU tenths, logical cores, used/total KiB, load hundredths,
# temperature tenths (32767 unknown), free MiB (UINT32_MAX unknown), uptime s.
METRICS = struct.Struct("<4sQHHII3HhII")


def metrics_report(data, sent_ms):
    temp = data["temperature_c"]
    free = data["storage_free_bytes"]
    payload = METRICS.pack(
        b"ASM1", sent_ms, round(data["cpu_percent"] * 10), data["cpu_count"],
        data["memory_used_bytes"] // 1024, data["memory_total_bytes"] // 1024,
        *(min(65535, round(v * 100)) for v in data["load_average"]),
        32767 if temp is None else round(temp * 10),
        0xffffffff if free is None else free // 2**20, data["host_uptime_seconds"],
    )
    return mav.MAVLink_tunnel_message(0, 0, 0, len(payload), payload.ljust(128, b"\0"))


def decode_metrics(msg, system):
    if (msg.get_type() != "TUNNEL" or msg.get_srcSystem() != system
            or msg.get_srcComponent() != COMPONENT or msg.payload_type != 0
            or msg.target_system or msg.target_component or msg.payload_length != METRICS.size):
        return None
    magic, sent, cpu, cores, used, total, a, b, c, temp, free, uptime = METRICS.unpack(
        bytes(msg.payload[:METRICS.size]))
    if (magic != b"ASM1" or not 0 < sent < 2**53 or cpu > 1000 or not cores
            or not total or used > total or (temp != 32767 and not -500 <= temp <= 1500)):
        return None
    return {
        "sent_at_ms": sent, "cpu_percent": cpu / 10, "cpu_count": cores,
        "memory_used_bytes": used * 1024, "memory_total_bytes": total * 1024,
        "load_average": [v / 100 for v in (a, b, c)],
        "temperature_c": None if temp == 32767 else temp / 10,
        "storage_free_bytes": None if free == 0xffffffff else free * 2**20,
        "host_uptime_seconds": uptime,
    }
