"""Synthetic camera tests without a radio or relay."""

import asyncio
import io
import socket
import sys
import tempfile
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.append(str(Path(__file__).resolve().parents[2] / "packages/media"))
import preview


async def test_rates():
    track = preview.CameraTrack(io.BytesIO(bytes(46 * 64 * 48 * 3 // 2)), lambda: rate, 64, 48)
    for rate, index in [(8, 0), (0.2, 40), (2, 44), (8, 45)]:
        assert (await track.recv()).pts == index * 90000 // 8


with tempfile.TemporaryDirectory() as folder:
    device = Path(folder)
    active = device / "active.json"
    assert not preview.airborne(active)
    active.write_text('{"airborne":true}')
    assert preview.airborne(active)
    stop = asyncio.Event()
    asyncio.run(preview.guard(stop, active))
    assert stop.is_set()
    active.write_text('{"airborne":false}')
    assert not preview.airborne(active)
    state = device / "operstate"
    state.write_text("up\n")
    addresses = [SimpleNamespace(family=socket.AF_INET, address="192.0.2.1")]
    with patch.object(preview.psutil, "net_if_addrs", return_value={folder: addresses}):
        assert not preview.wifi_connected()
        (device / "wireless").mkdir()
        assert preview.wifi_connected()
        state.write_text("down\n")
        stop = asyncio.Event()
        asyncio.run(preview.guard(stop, active))
        assert stop.is_set()
        assert not preview.wifi_connected()

asyncio.run(test_rates())
