"""Mock fixed sensor with a durable, application-acknowledged MQTT outbox."""

import asyncio
import json
import logging
import os
import sqlite3
import ssl
import time
from contextlib import asynccontextmanager, closing
from datetime import datetime, timezone
from pathlib import Path
from uuid import uuid4

import aiomqtt
from fastapi import FastAPI, HTTPException
from pydantic import BaseModel, Field


class Settings(BaseModel):
    device: str = Field(pattern=r"^[a-zA-Z0-9_-]{1,64}$")
    zone: str = Field(pattern=r"^[a-zA-Z0-9_-]{1,64}$")
    host: str = Field(min_length=1)
    port: int = Field(ge=1, le=65535)
    interval: int = Field(ge=0)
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
            interval=os.getenv("MOCK_INTERVAL_SECONDS", "60"),
            password=os.environ["MQTT_PASSWORD"],
            certs=os.getenv("CERT_DIR", "certs"),
            database=os.getenv("DB_PATH", "events.sqlite3"),
        )


def timestamp():
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


class Node:
    def __init__(self, config, db):
        self.config = config
        self.db = db
        self.connected = False
        self.topic = f"aerosentinel/sensors/{config.device}"
        db.execute("""CREATE TABLE IF NOT EXISTS pending (
            device TEXT, id TEXT, payload TEXT, retry_at REAL DEFAULT 0,
            PRIMARY KEY (device, id))""")
        db.execute("CREATE INDEX IF NOT EXISTS due ON pending(device, retry_at)")

    def enqueue(self, value=72.4):
        event = {
            "schema_version": 1,
            "event_id": str(uuid4()),
            "device_id": self.config.device,
            "zone_id": self.config.zone,
            "observed_at": timestamp(),
            "type": "surface_temperature",
            "value": value,
            "unit": "degC",
            "quality": {"clock_synced": True, "calibration": "current"},
            "rule_revision": "thermal-3",
            "asset_ids": [],
            "mock": True,
        }
        with self.db:
            self.db.execute("INSERT INTO pending(device,id,payload) VALUES(?,?,?)",
                            (self.config.device, event["event_id"], json.dumps(event)))
        return event

    def health(self):
        count = self.db.execute("SELECT COUNT(*) FROM pending WHERE device=?",
                                (self.config.device,)).fetchone()[0]
        return {"device_id": self.config.device, "observed_at": timestamp(),
                "mock": True, "mqtt_connected": self.connected, "pending": count}

    def acknowledge(self, payload):
        try:
            ack = json.loads(payload)
        except (ValueError, UnicodeError):
            return
        if (isinstance(ack, dict) and ack.get("device_id") == self.config.device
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
        heartbeat = 0
        while True:
            if time.monotonic() >= heartbeat:
                await client.publish(self.topic + "/health", json.dumps(self.health()), qos=1)
                heartbeat = time.monotonic() + 30
            if not await self.publish_next(client):
                await asyncio.sleep(0.5)

    async def receive(self, client):
        async for message in client.messages:
            if str(message.topic) == self.topic + "/acks" and not message.retain:
                self.acknowledge(message.payload)

    async def connect(self, tls):
        while True:
            try:
                async with aiomqtt.Client(
                    self.config.host, self.config.port, identifier=self.config.device,
                    username=self.config.device, password=self.config.password,
                    protocol=aiomqtt.ProtocolVersion.V5, tls_context=tls,
                ) as client:
                    await client.subscribe(self.topic + "/acks", qos=1)
                    self.connected = True
                    try:
                        async with asyncio.TaskGroup() as tasks:
                            tasks.create_task(self.receive(client))
                            tasks.create_task(self.send(client))
                    finally:
                        self.connected = False
            except* (aiomqtt.MqttError, OSError) as errors:
                logging.warning("MQTT unavailable, retrying in 5s: %r", errors)
            await asyncio.sleep(5)

    async def simulate(self):
        while True:
            self.enqueue()
            await asyncio.sleep(self.config.interval)


@asynccontextmanager
async def lifespan(app):
    config = Settings.load()
    tls = ssl.create_default_context(cafile=str(config.certs / "ca.crt"))
    with closing(sqlite3.connect(config.database)) as db:
        node = app.state.node = Node(config, db)
        async with asyncio.TaskGroup() as tasks:
            workers = [tasks.create_task(node.connect(tls))]
            if config.interval:
                workers.append(tasks.create_task(node.simulate()))
            try:
                yield
            finally:
                for worker in workers:
                    worker.cancel()


app = FastAPI(title="AeroSentinel mock sensor", lifespan=lifespan)


@app.get("/health")
async def health():
    return app.state.node.health()


class Reading(BaseModel):
    value: float = Field(default=72.4, ge=-273.15, allow_inf_nan=False)


@app.post("/events", status_code=202)
async def trigger(reading: Reading | None = None):
    try:
        return app.state.node.enqueue(reading.value if reading else 72.4)
    except sqlite3.Error as error:
        raise HTTPException(503, "Could not persist observation") from error
