import asyncio
import logging
import ssl
import time

import httpx
from pydantic import BaseModel, Field


class Lease(BaseModel):
    source: str
    path: str = Field(pattern=r"^[a-f0-9]{64}$")
    token: str = Field(pattern=r"^[a-f0-9]{64}$")
    expires: int


class Publisher:
    def __init__(self, source, config):
        self.source = source
        self.config = config
        self.lease = None
        self.changed = asyncio.Event()

    def renew(self, lease):
        now = time.time()
        if now < lease.expires <= now + 60 and (
                not self.lease or lease.expires > self.lease.expires):
            self.lease = lease
            self.changed.set()

    async def run(self):
        from whip import send_video
        while True:
            self.changed.clear()
            lease = self.lease
            if not lease or lease.expires <= time.time():
                self.source.stream = "idle"
                await self.changed.wait()
                continue
            if self.source.status != "ready":
                await asyncio.sleep(1)
                continue
            self.source.stream = "starting"
            stop = asyncio.Event()
            try:
                endpoint = httpx.URL(scheme="https", host=self.config.host, port=1833,
                                     path=f"/live/{lease.path}/whip")
                tls = ssl.create_default_context(cafile=str(self.config.certs / "ca.crt"))
                task = asyncio.create_task(send_video(
                    self.source.track(), endpoint, tls, ("source", lease.token), stop,
                    lambda state: setattr(self.source, "stream", state)))
                try:
                    while (self.lease.token == lease.token and time.time() < self.lease.expires
                           and self.source.status == "ready" and not task.done()):
                        await asyncio.wait([task], timeout=0.5)
                finally:
                    stop.set()
                    await task
            except Exception:
                logging.exception("Source publishing failed")
                self.source.stream = "failed"
                await asyncio.sleep(3)
