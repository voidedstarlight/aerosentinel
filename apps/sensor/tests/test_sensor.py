import asyncio
import json
import sqlite3
import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

from jsonschema import validate
from fastapi.testclient import TestClient
from pydantic import ValidationError

from sensor import Node, Settings, app
from sources import Source, purethermal
import cv2
import httpx
import numpy as np
from sources.basler import Basler
from sources.person import PersonDetector, decode
from streaming import Lease, Publisher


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
            source_id="basler",
            source_type="visible",
            observation_type="visible.large_motion",
            data={"changed_area_ratio": 0.5, "threshold_ratio": 0.3, "duration_ms": 200},
            rule_revision="motion-v1",
            mock=True,
        )

    def test_basler_model_and_boxes(self):
        detector = PersonDetector()
        self.assertEqual(detector.net.opt.num_threads, 1)
        with patch("sources.person.decode", wraps=decode) as decoder:
            self.assertIsNone(detector.detect(np.zeros((1200, 1920, 3), np.uint8)))
        output, left, top, width, height = decoder.call_args.args
        self.assertEqual(output.shape, (84, 5460))
        self.assertEqual((left, top, width, height), (0, 8, 640, 400))
        # Two overlapping person proposals and a high-scoring non-person.
        output = np.array([[320, 208, 320, 200, .9, 0],
                           [321, 208, 320, 200, .8, 0],
                           [100, 100, 100, 100, .1, .95]]).T
        data = decode(output, 0, 8, 640, 400)
        self.assertEqual(data, dict(count=1, confidence=.9, bounding_boxes=[
            dict(x=.25, y=.25, width=.5, height=.5)]))

    async def test_basler_presence_episodes(self):
        source = Basler()
        source.status = "ready"
        person = dict(count=1, confidence=.9, bounding_boxes=[
            dict(x=.25, y=.25, width=.5, height=.5)])
        events = []

        def report(**kwargs):
            events.append(self.node.raise_incident(**kwargs))

        with patch("sources.basler.asyncio.sleep") as sleep, patch.object(
            PersonDetector, "detect"
        ) as detect:
            frames = iter([1, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
            def advance(delay):
                source.detection_image = next(frames, None)
                if source.detection_image is None:
                    raise asyncio.CancelledError

            sleep.side_effect = advance
            detect.side_effect = [person, None, person, person, person,
                                  None, None, None, person, person]
            with self.assertRaises(asyncio.CancelledError):
                await source.monitor(PersonDetector(), report)
        self.assertEqual(len(events), 2)
        schema = Path(__file__).resolve().parents[3] / "packages/contracts/mqtt/observation.v2.schema.json"
        validate(events[0], json.loads(schema.read_text()))
        self.assertEqual(events[0]["type"], "visible.person_detected")

    def test_mqtt_contracts(self):
        self.node.sources = [Basler(), purethermal.PureThermal()]
        self.assertEqual([s["aspect_ratio"] for s in self.node.metrics()["sources"]],
                         [16 / 10, 4 / 3])
        schemas = Path(__file__).resolve().parents[3] / "packages/contracts/mqtt"
        event = self.raise_incident()
        ack = dict(device_id=event["device_id"], event_id=event["event_id"], status="accepted")
        for name, payload in [("observation", event), ("health", self.node.health()),
                              ("info", self.node.info()),
                              ("metrics", json.loads(json.dumps(self.node.metrics()))),
                              ("acknowledgment", ack)]:
            with self.subTest(schema=name):
                validate(payload, json.loads((schemas / f"{name}.v{payload.get('schema_version', 1)}.schema.json").read_text()))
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
        command = dict(type="stream", source="basler", path="a" * 64, token="b" * 64)
        ack = dict(device_id="pi07", event_id=event["event_id"], status="accepted")
        self.node.command(json.dumps(ack))
        schema = Path(__file__).resolve().parents[3] / "packages/contracts/mqtt/command.v1.schema.json"
        validate(dict(command, expires=130), json.loads(schema.read_text()))
        with patch("streaming.time.time", return_value=100):
            self.node.acknowledge(json.dumps(dict(command, expires=130)))
            for expires in (99, 100, 161):
                self.node.command(json.dumps(dict(command, expires=expires)))
            self.assertIsNone(publisher.lease)
            self.node.command(json.dumps(dict(command, expires=130)))
            self.node.command(json.dumps(dict(command, expires=120)))
            self.assertEqual(publisher.lease.expires, 130)
            self.assertEqual(source.stream_fps, 0.2)
            for fps in (8, 2, 0.2):
                update = dict(command, expires=130, fps=fps)
                validate(update, json.loads(schema.read_text()))
                self.node.command(json.dumps(update))
                self.assertEqual(source.stream_fps, fps)
            self.node.command(json.dumps(dict(command, expires=131, fps=3)))
            self.assertEqual(source.stream_fps, 0.2)
        self.assertEqual(self.node.health()["pending"], 1)

    async def test_metrics_timestamp_at_publication(self):
        client = AsyncMock()
        client.publish.side_effect = asyncio.CancelledError()
        with (patch("sensor.asyncio.sleep", new=AsyncMock()),
              patch("sensor.time.time_ns", return_value=1700000000123456789),
              self.assertRaises(asyncio.CancelledError)):
            await self.node.publish_metrics(client)
        topic, payload = client.publish.await_args.args
        self.assertEqual(topic, self.node.topic + "/metrics")
        sample = json.loads(payload)
        self.assertEqual(sample["sent_at_ms"], 1700000000123)
        schema = Path(__file__).resolve().parents[3] / "packages/contracts/mqtt/metrics.v1.schema.json"
        validate(sample, json.loads(schema.read_text()))

    def test_discovery(self):
        root = self.config.database.parent
        for name in ("usb-Other-video-index0", "usb-GroupGets_PureThermal_x-video-index1"):
            (root / name).touch()
        self.assertIsNone(purethermal.discover(root))
        device = root / "usb-GroupGets_PureThermal__fw:v1.3.0__123-video-index0"
        video = root / "video0"
        device.symlink_to(video.name)
        self.assertIsNone(purethermal.discover(root))
        video.touch()
        self.assertEqual(purethermal.discover(root), device)

    def thermal_sequence(self, frames):
        detector = purethermal.Detector()
        base = np.full((120, 160), 20, np.float32)
        for second in range(30):
            self.assertIsNone(detector.update(base, second))
        self.assertEqual(detector.frame_number, 0)
        events = []
        for i, regions in enumerate(frames):
            frame = base.copy()
            for x, temperature in regions:
                frame[10:20, x:x + 5] = temperature
            data = detector.update(frame, 30 + i / 9)
            if data:
                events.append((i, data))
        return events

    def test_stationary_thermal_changes(self):
        for temperature in (12, 32):
            for positions in ([10] * 40, [10, 11, 9] * 8, [10] * 6 + [15] * 6):
                self.assertEqual(self.thermal_sequence(
                    [[(x, temperature)] for x in positions]), [])
        self.assertEqual(self.thermal_sequence([[(x, 22)] for x in range(20)]), [])
        self.assertEqual(self.thermal_sequence([[(x, 30)] for x in range(0, 100, 10)]), [])

    def test_thermal_growth_from_fixed_edge(self):
        detector = purethermal.Detector()
        base = np.full((120, 160), 20, np.float32)
        detector.update(base, 0)
        for i in range(12):
            frame = base.copy()
            frame[10:16+i, 10:14] = 32
            self.assertIsNone(detector.update(frame, 30 + i / 9))

    def test_thermal_motion_and_rearming(self):
        # A stronger stationary fixture must not affect the reading or boxes.
        frames = [[(80, 35), (x, 15)] for x in range(10, 20)]
        frames += [[(80, 35), (19, 15)]] * 12
        frames += [[(80, 35), (x, 15)] for x in range(20, 30)]
        frames += [[(80, 35)]] * 5
        frames += [[(80, 35), (x, 30)] for x in range(10, 15)]
        events = self.thermal_sequence(frames)
        self.assertEqual([i for i, _ in events], [4, 41])
        self.assertEqual(events[0][1]["temperature_c"], 15)
        self.assertLess(events[0][1]["delta_c"], -3)
        self.assertEqual(events[1][1]["temperature_c"], 30)
        for _, data in events:
            self.assertEqual(len(data["bounding_boxes"]), 1)
            self.assertEqual(data["bounding_boxes"][0]["x"], 14/160)

    def test_thermal_motion_requires_persistence(self):
        frames = [[(x, 30)] if x % 2 == 0 else [] for x in range(10, 19)]
        self.assertEqual([i for i, _ in self.thermal_sequence(frames)], [8])
        self.assertEqual(self.thermal_sequence(frames[:7] + [[]] * 6 + frames[:7]), [])

    async def test_shared_preview_limits_before_render(self):
        source = Basler()
        source.status = "ready"
        pixels = np.zeros((120, 192, 3), np.uint8)
        source.latest = (10**9, pixels)
        recording = source.track()
        live = source.track(live=True)
        with patch("cv2.resize", wraps=cv2.resize) as resize:
            first, shared = await asyncio.gather(recording.recv(), live.recv())
            self.assertIs(first, shared)
            self.assertEqual(resize.call_count, 1)
            source.latest = (1_060_000_000, pixels)
            next_recording = asyncio.create_task(recording.recv())
            next_live = asyncio.create_task(live.recv())
            await asyncio.sleep(.03)
            self.assertEqual(resize.call_count, 1)
            source.latest = (1_125_000_000, pixels)
            second = await asyncio.wait_for(next_recording, 1)
            self.assertFalse(next_live.done())
            source.stream_fps = 8
            self.assertIs(await asyncio.wait_for(next_live, 1), second)
            self.assertEqual(resize.call_count, 2)
            source.stream_fps = 2
            source.latest = (1_625_000_000, pixels)
            self.assertEqual((await asyncio.wait_for(live.recv(), 1)).stamp_ns, 1_625_000_000)
            source.stream_fps = 0.2
            source.latest = (6_625_000_000, pixels)
            self.assertEqual((await asyncio.wait_for(live.recv(), 1)).stamp_ns, 6_625_000_000)

    async def test_thermal_preview(self):
        source = purethermal.PureThermal()
        self.assertTrue(source.streamable)
        frame = np.full((120, 160), 20, np.float32)
        frame[:, 80:] = 32
        source.latest = (10**9, frame)
        source.status = "ready"
        track = source.track()
        live = source.track(live=True)
        with patch("cv2.imencode", wraps=cv2.imencode) as encode:
            preview, shared = await asyncio.gather(track.recv(), live.recv())
            self.assertIs(preview, shared)
            self.assertEqual(encode.call_count, 1)
        pixels = cv2.imdecode(np.frombuffer(preview.data, np.uint8), cv2.IMREAD_GRAYSCALE)
        self.assertEqual(pixels.shape, (120, 160))
        self.assertGreater(int(pixels[60, 120]), int(pixels[60, 40]))
        self.assertEqual((frame.min(), frame.max()), (20, 32))
        pending = asyncio.create_task(track.recv())
        await asyncio.sleep(0)
        self.assertFalse(pending.done())
        source.latest = (2 * 10**9, frame)
        self.assertEqual((await asyncio.wait_for(pending, 1)).stamp_ns, 2 * 10**9)
        source.status = "fault"
        with self.assertRaises(EOFError):
            await track.recv()

    async def test_thermal_jpeg_publisher(self):
        source = purethermal.PureThermal()
        source.status = "ready"
        raw = np.full((120, 160), 21, dtype=np.float32)
        source.latest = (10**9, raw)
        publisher = Publisher(source, self.config)
        lease = Lease(type="stream", source=source.name, path="a" * 64,
                      token="b" * 64, expires=130)
        sent = asyncio.Queue()

        def receive(request):
            self.assertEqual(request.headers["content-type"], "image/jpeg")
            self.assertEqual(request.headers["authorization"], "Bearer " + lease.token)
            self.assertEqual(request.url.path, "/preview/" + lease.path)
            sent.put_nowait(request.content)
            return httpx.Response(204)

        recording = source.track()
        with patch("streaming.time.time", return_value=100):
            publisher.renew(lease)
            async with httpx.AsyncClient(transport=httpx.MockTransport(receive)) as client:
                task = asyncio.create_task(publisher.publish(client, lease))
                try:
                    first = await recording.recv()
                    self.assertEqual(await asyncio.wait_for(sent.get(), 1), first.data)
                    source.latest = (2 * 10**9, raw)
                    second = await recording.recv()
                    await asyncio.sleep(.03)
                    self.assertTrue(sent.empty())
                    publisher.renew(lease.model_copy(update={"fps": 2}))
                    self.assertEqual(await asyncio.wait_for(sent.get(), 1), second.data)
                    publisher.renew(lease.model_copy(update={"fps": 8}))
                    source.latest = (2_125_000_000, raw)
                    third = await recording.recv()
                    self.assertEqual(await asyncio.wait_for(sent.get(), 1), third.data)
                finally:
                    task.cancel()
                    await asyncio.gather(task, return_exceptions=True)

    async def test_thermal_outbox(self):
        base = np.full((120, 160), 29315, np.uint16)
        warm = base.copy()
        warm[20:40, 60:70] = 30515
        with (patch.object(purethermal, "discover", return_value=Path("/dev/test")) as discover,
              patch.object(purethermal.cv2, "VideoCapture") as capture,
              patch.object(purethermal, "time") as clock):
            source = purethermal.PureThermal()
            clock.monotonic.side_effect = [0, 29] + [30] * 9
            camera = capture.return_value
            camera.read.side_effect = ([(True, base)] * 6 + [(True, np.roll(warm, x, axis=1))
                                          for x in range(-4, 1)]
                                       + [asyncio.CancelledError()])
            with self.assertRaises(asyncio.CancelledError):
                await source.monitor(self.node.raise_incident)
            camera.release.assert_called_once()
            discover.assert_called_once()
        mqtt = AsyncMock()
        self.assertTrue(await self.node.publish_next(mqtt))
        event = json.loads(mqtt.publish.await_args.args[1])
        schema = Path(__file__).resolve().parents[3] / "packages/contracts/mqtt/observation.v2.schema.json"
        validate(event, json.loads(schema.read_text()))
        self.assertEqual(event["source_id"], "purethermal")
        self.assertEqual(event["data"]["temperature_c"], 32)
        self.assertEqual(event["data"]["bounding_boxes"], [
            {"x": 60/160, "y": 20/120, "width": 10/160, "height": 20/120}
        ])
        self.assertFalse(event["mock"])
        self.assertEqual(event["rule_revision"], "thermal-human-v2")

    def test_http_offline(self):
        with (patch("sensor.installed_sources", return_value=[]),
              patch("sensor.Settings.load", return_value=self.config),
              patch("sensor.ssl.create_default_context"),
              patch.object(Node, "connect", new_callable=AsyncMock),
              TestClient(app) as client):
            health = client.get("/health").json()
            self.assertFalse(health["mqtt_connected"])
            self.assertNotIn("mock", health)
            self.assertNotIn("sources", health)
            self.assertEqual(health["pending"], 0)
            self.assertEqual(client.post("/events").status_code, 404)

    def test_spaces_in_sensor_and_zone(self):
        config = Settings(**(self.config.model_dump() | {"device": "East sensor", "zone": "East yard"}))
        self.assertEqual((config.device, config.zone), ("East sensor", "East yard"))

    def test_reject_topic_in_device_id(self):
        with self.assertRaises(ValidationError):
            Settings(**(self.config.model_dump() | {"device": "pi07/#"}))
