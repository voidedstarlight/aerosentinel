"""Bundled thermal source that reports a constant synthetic reading."""

import asyncio

from . import Source

POLL_INTERVAL_SECONDS = 30


class MockThermal(Source):
    mock = True
    name = "mock_thermal"

    def is_installed(self):
        return True

    async def run(self, raise_incident):
        while True:
            raise_incident(
                observation_type="surface_temperature",
                value=76.0,
                unit="degC",
                quality={"clock_synced": True, "calibration": "current"},
                rule_revision="thermal-3",
            )
            await asyncio.sleep(POLL_INTERVAL_SECONDS)
