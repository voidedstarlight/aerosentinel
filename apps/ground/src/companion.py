"""Optional single-aircraft telemetry listener for an isolated network."""
import asyncio
import json
import logging
import math

log = logging.getLogger(__name__)


def valid(data):
    if not isinstance(data, dict) or data.keys() - {"battery"} != {
        "v", "armed", "nav", "failsafe", "landed", "position"
    } or data["v"] != 1:
        return False
    for key in ("armed", "failsafe", "landed"):
        if data[key] is not None and type(data[key]) is not bool:
            return False
    battery = data.get("battery")
    if battery is not None:
        if not isinstance(battery, dict) or battery.keys() != {"percent", "currentMa"}:
            return False
        for key, maximum in (("percent", 100), ("currentMa", 2**53 - 1)):
            value = battery[key]
            if value is not None and (type(value) is not int or not 0 <= value <= maximum):
                return False
    nav = data["nav"]
    if nav is not None and (type(nav) is not int or not 0 <= nav <= 255):
        return False
    pos = data["position"]
    return pos is None or (
        isinstance(pos, list) and len(pos) == 4
        and all(type(x) in (int, float) and math.isfinite(x) for x in pos)
        and abs(pos[0]) <= 90 and abs(pos[1]) <= 180 and pos[3] >= 0
    )


class Companion(asyncio.DatagramProtocol):
    latest = None
    expiry = None

    def datagram_received(self, packet, addr):
        if len(packet) > 512:
            return
        try:
            data = json.loads(packet)
            if not valid(data):
                return
        except (ValueError, OverflowError, RecursionError):
            return
        state = {key: data[key] for key in ("armed", "landed", "nav", "failsafe")}
        state["position_available"] = data["position"] is not None
        if self.latest is None or self.state != state:
            log.info("Companion telemetry %s", state)
        self.latest = data
        self.state = state
        if self.expiry:
            self.expiry.cancel()
        self.expiry = asyncio.get_running_loop().call_later(3, self.expire)

    def expire(self):
        self.latest = None
        log.warning("Companion link lost")

    def connection_lost(self, exc):
        if self.expiry:
            self.expiry.cancel()
        self.latest = None
