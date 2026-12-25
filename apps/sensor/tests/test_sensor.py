import asyncio
import json
import sqlite3
import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, Mock, call, patch

from jsonschema import validate
from fastapi.testclient import TestClient
from pydantic import ValidationError

from sensor import Node, Settings, app
from sources import Source, mock_thermal
from sources.basler import Basler
from streaming import Publisher


class SensorTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.config = Settings(device="pi07", zone="east-yard", host="broker", port=8883,
                               certs=tmp.name, database=Path(tmp.name) / "db")
        self.node = self.open_node()

    def open_node(self):
        db = sqlite3.connect(self.config.database)
        self.addCleanup(db.close)
        return Node(self.config, db)

    def raise_incident(self):
        return self.node.raise_incident(
            observation_type="surface_temperature",
            value=76.0,
            unit="degC",
            quality={"clock_synced": True, "calibration": "current"},
            rule_revision="thermal-3",
            mock=True,
        )

    def test_mqtt_contracts(self):
        schemas = Path(__file__).resolve().parents[3] / "packages/contracts/mqtt"
        event = self.raise_incident()
        ack = dict(device_id=event["device_id"], event_id=event["event_id"], status="accepted")
        for name, payload in [("observation", event), ("health", self.node.health()),
                              ("acknowledgment", ack)]:
            with self.subTest(schema=name):
                validate(payload, json.loads((schemas / f"{name}.v1.schema.json").read_text()))
        self.node.acknowledge(json.dumps(ack))
        self.assertEqual(self.node.health()["pending"], 0)

    async def test_restart_replay_and_application_ack(self):
        event = self.raise_incident()
        mqtt = AsyncMock()
        mqtt.publish.side_effect = TimeoutError
        with self.assertRaises(TimeoutError):
            await self.node.publish_next(mqtt)
        self.node.db.close()
        node = self.open_node()
        mqtt.publish.side_effect = None
        self.assertTrue(await node.publish_next(mqtt))
        mqtt.publish.assert_awaited_with("aerosentinel/sensors/pi07/events",
                                         json.dumps(event), qos=1)
        self.assertFalse(await node.publish_next(mqtt))
        with patch("sensor.time.time", return_value=10**10):
            self.assertTrue(await node.publish_next(mqtt))
        self.assertEqual(mqtt.publish.await_args_list[0], mqtt.publish.await_args_list[-1])
        ack = dict(device_id="pi07", event_id=event["event_id"], status="accepted")
        node.acknowledge(b"bad json")
        for bad in ({"device_id": "pi08"}, {"event_id": "other"}, {"status": "rejected"}):
            node.acknowledge(json.dumps(ack | bad))
        self.assertEqual(node.health()["pending"], 1)
        node.acknowledge(json.dumps(ack))
        node.acknowledge(json.dumps(ack))
        self.assertEqual(node.health()["pending"], 0)

    def test_stream_lease_is_scoped_and_never_acknowledges_an_incident(self):
        with self.assertRaises(TypeError):
            Source()
        source = Basler()
        publisher = Publisher(source, self.config)
        self.node.publishers[source.name] = publisher
        event = self.raise_incident()
        command = dict(type="stream", source="basler", path="a" * 64, token="b" * 64,
                       device_id="pi07", event_id=event["event_id"], status="accepted")
        with patch("streaming.time.time", return_value=100):
            for expires in (99, 100, 161):
                self.node.acknowledge(json.dumps(dict(command, expires=expires)))
            self.assertIsNone(publisher.lease)
            self.node.acknowledge(json.dumps(dict(command, expires=130)))
            self.node.acknowledge(json.dumps(dict(command, expires=120)))
            self.assertEqual(publisher.lease.expires, 130)
        self.assertEqual(self.node.health()["pending"], 1)

    async def test_mock_thermal_polling(self):
        report = Mock()
        with patch.object(mock_thermal.asyncio, "sleep",
                          side_effect=[None, asyncio.CancelledError]) as sleep:
            with self.assertRaises(asyncio.CancelledError):
                await mock_thermal.MockThermal().run(report)
        self.assertEqual(sleep.await_args_list, [call(30), call(30)])
        self.assertEqual([reading.kwargs["value"] for reading in report.call_args_list],
                         [76.0, 76.0])

    def test_http_offline(self):
        with (patch("sensor.Settings.load", return_value=self.config),
              patch("sensor.ssl.create_default_context"),
              patch.object(Node, "connect", new_callable=AsyncMock),
              TestClient(app) as client):
            health = client.get("/health").json()
            self.assertFalse(health["mqtt_connected"])
            self.assertTrue(health["mock"])
            self.assertEqual(health["pending"], 1)
            self.assertEqual(client.post("/events").status_code, 404)
            with sqlite3.connect(self.config.database) as db:
                event = json.loads(db.execute("SELECT payload FROM pending").fetchone()[0])
            self.assertEqual(event["value"], 76.0)
            self.assertEqual(event["unit"], "degC")
            self.assertEqual(event["asset_ids"], [])
            self.assertTrue(event["mock"])

    def test_reject_topic_in_device_id(self):
        with self.assertRaises(ValidationError):
            Settings(**(self.config.model_dump() | {"device": "pi07/#"}))
