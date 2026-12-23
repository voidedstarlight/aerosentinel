"""Bundled thermal sensor that reports a constant synthetic reading."""

import asyncio

MOCK = True
POLL_INTERVAL_SECONDS = 30


def is_installed():
    # The mock is available whenever this module is bundled with the node.
    return True


async def run(raise_incident):
    while True:
        raise_incident(
            observation_type="surface_temperature",
            value=76.0,
            unit="degC",
            quality={"clock_synced": True, "calibration": "current"},
            rule_revision="thermal-3",
        )
        await asyncio.sleep(POLL_INTERVAL_SECONDS)
