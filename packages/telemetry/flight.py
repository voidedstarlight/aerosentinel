"""Shared assignment format. Only the installed PX4 mission supplies the camera target."""

import math
import struct

from battery import mav

ASSIGN = struct.Struct("<4s16sii")
READY = struct.Struct("<4s16s")
# ASL1, mission UUID, arrival and capture start (Unix ms, zero until started), verified seconds.
CAPTURE = struct.Struct("<4s16sQQB")


def tunnel(data):
    return mav.MAVLink_tunnel_message(0, 0, 0, len(data), data.ljust(128, b"\0"))


def distance_m(lat1, lon1, lat2, lon2):
    phi1, phi2 = map(math.radians, (lat1, lat2))
    dphi = math.radians(lat2 - lat1)
    dlambda = math.radians(lon2 - lon1)
    a = (
        math.sin(dphi / 2) ** 2
        + math.cos(phi1) * math.cos(phi2) * math.sin(dlambda / 2) ** 2
    )
    return 12742000 * math.asin(math.sqrt(min(1.0, a)))
