import asyncio
import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import av
import numpy as np

from recording import FPS, POST, PRE, Recordings, iso
from sources.preview import jpeg
from sources import Source
from sources.basler import Basler
from sources.purethermal import PureThermal


class Microphone(Source):
    name = "mic"

    def is_installed(self):
        return True

    async def run(self, raise_incident):
        pass


class RecordingTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.config = SimpleNamespace(database=Path(temp.name) / "db", device="pi07")

    def test_no_video(self):
        event = {"asset_ids": []}
        Recordings(self.config, [Microphone()]).trigger(event)
        self.assertEqual(event, {"asset_ids": []})

    async def test_overlap(self):
        session = Recordings(self.config, [Basler(), Microphone(), PureThermal()])
        frame = jpeg(np.zeros((120, 160, 3), np.uint8))
        # Drive the clock without running the event loop until both deadlines pass.
        for tick in range(-7 * FPS, 32 * FPS):
            stamp = tick / FPS
            if stamp in (0, 2):
                event = dict(event_id=str(tick), observed_at=iso(100+stamp), asset_ids=[])
                with patch("recording.time.monotonic", return_value=stamp):
                    session.trigger(event)
                self.assertEqual(event["asset_ids"], ["basler", "purethermal"])
                self.assertEqual(len(event["upload_hash"]), 64)
            for camera in session.cameras:
                camera.push(stamp, frame)
                self.assertLessEqual(len(camera.buffer), PRE * FPS + 1)
        await asyncio.gather(*session.jobs)
        manifests = list(session.folder.glob("*.json"))
        self.assertEqual(len(manifests), 4)
        for manifest in manifests:
            info = json.loads(manifest.read_text())
            self.assertEqual(info["coverage"], "complete")
            self.assertEqual(info["title"], {"basler": "Visible-light recording", "purethermal": "Thermal recording"}[info["source"]])
            self.assertEqual(info["start"], iso(100 + int(info["event"]) / FPS - PRE))
            with av.open(str(manifest.with_suffix(".mp4"))) as video:
                self.assertEqual(video.duration, (PRE + POST) * 1_000_000)
                self.assertEqual(len(list(video.decode(video=0))), 35 * FPS)

    async def test_missing_and_partial(self):
        session = Recordings(self.config, [Basler(), PureThermal()])
        event = dict(event_id="test", observed_at=iso(100), asset_ids=[])
        with patch("recording.time.monotonic", return_value=0):
            session.trigger(event)
        session.cameras[0].push(1, jpeg(np.zeros((120, 160, 3), np.uint8)))
        with self.assertLogs(level="ERROR"):
            await asyncio.gather(*session.jobs)
        states = {json.loads(f.read_text())["coverage"] for f in session.folder.glob("*.json")}
        self.assertEqual(states, {"partial", "failed"})
