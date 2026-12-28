"""Receive only the onboard computer's MAVLink battery reports from mavp2p."""
import asyncio
import logging
import os

from battery import decode, mav

log = logging.getLogger(__name__)


class Companion(asyncio.DatagramProtocol):
    def __init__(self):
        self.system = int(os.getenv("MAV_SYSTEM", "1"))
        self.latest = None
        self.expiry = None

    def datagram_received(self, packet, addr):
        # mavp2p emits complete frames. Discard partial frames at datagram boundaries.
        parser = mav.MAVLink(None)
        parser.robust_parsing = True
        for msg in parser.parse_buffer(packet) or ():
            reading = decode(msg, self.system)
            if reading is None:
                continue
            if self.latest is None:
                log.info("Companion battery reports received")
            self.latest = reading
            if self.expiry:
                self.expiry.cancel()
            self.expiry = asyncio.get_running_loop().call_later(3, self.expire)

    def expire(self):
        self.latest = self.expiry = None
        log.warning("Companion battery reports expired")

    def connection_lost(self, exc):
        if self.expiry:
            self.expiry.cancel()
        self.latest = None
