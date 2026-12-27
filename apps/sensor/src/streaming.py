import asyncio
import logging
import ssl
import time
from typing import Literal

import httpx
from pydantic import BaseModel, Field


class Lease(BaseModel, extra="forbid", strict=True):
    type: Literal["stream"]
    source: str = Field(pattern=r"^[a-zA-Z0-9_-]{1,64}$")
    path: str = Field(pattern=r"^[a-f0-9]{64}$")
    token: str = Field(pattern=r"^[a-f0-9]{64}$")
    fps: Literal[0.2, 2, 8] = 0.2
    expires: int = Field(gt=0)


class Publisher:
    def __init__(self, source, config):
        self.source = source
        self.config = config
        self.lease = None
        self.changed = asyncio.Event()

    def renew(self, lease):
        now = time.time()
        if now < lease.expires <= now + 60 and (
                not self.lease or lease.expires > self.lease.expires or
                (lease.expires == self.lease.expires and lease.token == self.lease.token)):
            self.source.stream_fps = lease.fps
            self.lease = lease
            self.changed.set()

    async def publish(self, client, lease):
        endpoint = httpx.URL(scheme="https", host=self.config.host, port=1833,
                             path=f"/preview/{lease.path}")
        headers = {"Authorization": "Bearer " + lease.token, "Content-Type": "image/jpeg"}
        track = self.source.track(live=True)
        while self.lease.token == lease.token and self.lease.expires > time.time():
            try:
                async with asyncio.timeout(self.lease.expires - time.time()):
                    frame = await track.recv()
            except TimeoutError:
                continue
            if self.lease.token != lease.token or self.lease.expires <= time.time():
                break
            response = await client.post(endpoint, headers=headers, content=frame.data)
            response.raise_for_status()
            self.source.stream = "live"

    async def run(self):
        tls = ssl.create_default_context(cafile=str(self.config.certs / "ca.crt"))
        limits = httpx.Limits(keepalive_expiry=10)
        async with httpx.AsyncClient(verify=tls, timeout=5, limits=limits) as client:
            while True:
                self.changed.clear()
                lease = self.lease
                if not lease or lease.expires <= time.time():
                    self.source.stream = "idle"
                    await self.changed.wait()
                    continue
                self.source.stream = "starting"
                if self.source.status != "ready":
                    await asyncio.sleep(1)
                    continue
                try:
                    await self.publish(client, lease)
                except EOFError:
                    continue
                except Exception:
                    logging.exception("Source publishing failed")
                    self.source.stream = "failed"
                    await asyncio.sleep(3)
