"""Fixed sensor node with a durable, application-acknowledged MQTT outbox."""

import asyncio
import json
import logging
import os
import sqlite3
import ssl
import time
from contextlib import asynccontextmanager, closing
from datetime import datetime, timezone
from functools import partial
from pathlib import Path
from uuid import uuid4

import aiomqtt
import psutil
from fastapi import FastAPI
from pydantic import BaseModel, Field

from host_metrics import cpu_temperature
from recording import Recordings
from sources import installed_sources
from streaming import Lease, Publisher


class Settings(BaseModel):
    device: str = Field(pattern=r"^[a-zA-Z0-9_-](?:[a-zA-Z0-9_ -]{0,62}[a-zA-Z0-9_-])?$")
    zone: str = Field(pattern=r"^[a-zA-Z0-9_-](?:[a-zA-Z0-9_ -]{0,62}[a-zA-Z0-9_-])?$")
    host: str = Field(min_length=1)
    port: int = Field(ge=1, le=65535)
    password: str = ""
    certs: Path
    database: Path

    @classmethod
    def load(cls):
        return cls(
            device=os.getenv("DEVICE_ID", "pi07"),
            zone=os.getenv("ZONE_ID", "east-yard"),
            host=os.getenv("MQTT_HOST", "broker"),
            port=os.getenv("MQTT_PORT", "8883"),
            password=os.environ["MQTT_PASSWORD"],
            certs=os.getenv("CERT_DIR", "certs"),
            database=os.getenv("DB_PATH", "events.sqlite3"),
        )


if Path("/host/proc").is_dir():
    psutil.PROCFS_PATH = "/host/proc"


def timestamp():
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


class Node:
    def __init__(self, config, db):
        self.config = config
        self.db = db
        self.run_id = str(uuid4())
        self.started_at = timestamp()
        self.sources = []
        self.recordings = None
        self.publishers = {}
        self.connected = False
        self.topic = f"aerosentinel/sensors/{config.device}"
        db.execute("""CREATE TABLE IF NOT EXISTS pending (
            device TEXT, id TEXT, payload TEXT, retry_at REAL DEFAULT 0,
            PRIMARY KEY (device, id))""")
        db.execute("CREATE INDEX IF NOT EXISTS due ON pending(device, retry_at)")

    def raise_incident(self, *, source_id, source_type, observation_type, data, rule_revision,
                       asset_ids=(), mock=False):
        event = {
            "schema_version": 2,
            "event_id": str(uuid4()),
            "device_id": self.config.device,
            "zone_id": self.config.zone,
            "observed_at": timestamp(),
            "type": observation_type,
            "source_id": source_id,
            "source_type": source_type,
            "data": data,
            "rule_revision": rule_revision,
            "asset_ids": list(asset_ids),
            "mock": mock,
        }
        if self.recordings:
            self.recordings.trigger(event)
        with self.db:
            self.db.execute("INSERT INTO pending(device,id,payload) VALUES(?,?,?)",
                            (self.config.device, event["event_id"], json.dumps(event)))
        return event

    def health(self):
        count = self.db.execute("SELECT COUNT(*) FROM pending WHERE device=?",
                                (self.config.device,)).fetchone()[0]
        return {"device_id": self.config.device, "run_id": self.run_id, "observed_at": timestamp(),
                "mqtt_connected": self.connected, "pending": count}

    def info(self):
        package = Path(__file__).with_name("package.json")
        if not package.exists():
            package = package.parent.parent / "package.json"
        return {
            "device_id": self.config.device, "run_id": self.run_id,
            "started_at": self.started_at,
            "version": os.getenv("SENSOR_VERSION") or json.loads(package.read_text())["version"],
            "cpu_count": psutil.cpu_count(logical=True),
            "memory_total_bytes": psutil.virtual_memory().total,
            "sources": [{"name": s.name, "description": s.description,
                         "recording_title": s.recording_title} for s in self.sources],
        }

    def metrics(self):
        memory = psutil.virtual_memory()
        return {
            "device_id": self.config.device, "run_id": self.run_id,
            "temperature_c": cpu_temperature(),
            "observed_at": timestamp(), "cpu_percent": psutil.cpu_percent(),
            "memory_used_bytes": memory.total - memory.available,
            "memory_available_bytes": memory.available,
            "load_average": psutil.getloadavg(),
            "host_uptime_seconds": max(0, int(time.time() - psutil.boot_time())),
            "sources": [{"name": s.name, "status": s.status, "stream": s.stream,
                         "streamable": s.streamable, "aspect_ratio": s.aspect_ratio} for s in self.sources],
        }

    async def publish_metrics(self, client):
        psutil.cpu_percent()  # Prime the interval counter.
        while True:
            await asyncio.sleep(5)
            sample = self.metrics()
            sample["sent_at_ms"] = time.time_ns() // 1_000_000
            await client.publish(self.topic + "/metrics", json.dumps(sample), qos=0)

    def acknowledge(self, payload):
        try:
            ack = json.loads(payload)
        except (ValueError, UnicodeError):
            return
        if (isinstance(ack, dict) and "type" not in ack and ack.get("device_id") == self.config.device
                and ack.get("status") == "accepted" and isinstance(ack.get("event_id"), str)):
            with self.db:
                self.db.execute("DELETE FROM pending WHERE device=? AND id=?",
                                (self.config.device, ack["event_id"]))

    async def publish_next(self, client):
        row = self.db.execute(
            "SELECT id,payload FROM pending WHERE device=? AND retry_at<=? "
            "ORDER BY retry_at,rowid LIMIT 1", (self.config.device, time.time())
        ).fetchone()
        if not row:
            return False
        event_id, payload = row
        await client.publish(self.topic + "/events", payload, qos=1)
        # PUBACK confirms transport only. Keep the original payload for replay.
        with self.db:
            self.db.execute("UPDATE pending SET retry_at=? WHERE device=? AND id=?",
                            (time.time() + 300, self.config.device, event_id))
        return True

    async def send(self, client):
        await client.publish(self.topic + "/info", json.dumps(self.snapshot), qos=1, retain=True)
        heartbeat = 0
        while True:
            if time.monotonic() >= heartbeat:
                await client.publish(self.topic + "/health", json.dumps(self.health()), qos=1)
                heartbeat = time.monotonic() + 5
            if not await self.publish_next(client):
                await asyncio.sleep(0.5)

    def command(self, payload):
        try:
            lease = Lease.model_validate_json(payload)
            self.publishers[lease.source].renew(lease)
        except (ValueError, KeyError):
            logging.warning("Invalid source lease")

    async def receive(self, client):
        async for message in client.messages:
            if message.retain:
                continue
            if str(message.topic) == self.topic + "/commands":
                self.command(message.payload)
            elif str(message.topic) == self.topic + "/acks":
                self.acknowledge(message.payload)

    async def connect(self, tls):
        while True:
            try:
                async with aiomqtt.Client(
                    self.config.host, self.config.port, identifier=self.config.device,
                    username=self.config.device, password=self.config.password,
                    protocol=aiomqtt.ProtocolVersion.V5, tls_context=tls, keepalive=8,
                    will=aiomqtt.Will(self.topic + "/health", json.dumps(self.health()), qos=1),
                ) as client:
                    await client.subscribe(self.topic + "/acks", qos=1)
                    reasons = await client.subscribe(self.topic + "/commands", qos=1)
                    if any(reason.is_failure for reason in reasons):
                        raise aiomqtt.MqttError("Command subscription refused")
                    self.connected = True
                    try:
                        async with asyncio.TaskGroup() as tasks:
                            tasks.create_task(self.receive(client))
                            tasks.create_task(self.send(client))
                            tasks.create_task(self.publish_metrics(client))
                    finally:
                        self.connected = False
                        # Clean disconnects suppress the broker's last will.
                        try:
                            async with asyncio.timeout(1):
                                await client.publish(self.topic + "/health", json.dumps(self.health()), qos=1)
                        except (TimeoutError, aiomqtt.MqttError, OSError):
                            pass
            except* (aiomqtt.MqttError, OSError) as errors:
                logging.warning("MQTT unavailable, retrying in 5s: %r", errors)
            await asyncio.sleep(5)


@asynccontextmanager
async def lifespan(app):
    config = Settings.load()
    tls = ssl.create_default_context(cafile=str(config.certs / "ca.crt"))
    with closing(sqlite3.connect(config.database)) as db:
        sources = list(installed_sources())
        node = app.state.node = Node(config, db)
        node.sources = sources
        node.recordings = Recordings(config, sources)
        node.snapshot = node.info()
        async with asyncio.TaskGroup() as tasks:
            workers = [tasks.create_task(node.connect(tls))]
            workers.append(tasks.create_task(node.recordings.upload(tls)))
            workers.extend(tasks.create_task(c.run()) for c in node.recordings.cameras)
            for source in sources:
                report = partial(node.raise_incident, mock=source.mock)
                workers.append(tasks.create_task(source.run(report), name=source.name))
                if source.streamable:
                    publisher = Publisher(source, config)
                    node.publishers[source.name] = publisher
                    workers.append(tasks.create_task(publisher.run()))
            try:
                yield
            finally:
                for job in node.recordings.jobs:
                    job.cancel()
                for worker in workers:
                    worker.cancel()


app = FastAPI(title="AeroSentinel sensor node", lifespan=lifespan)


@app.get("/health")
async def health():
    return app.state.node.health()
