"""Sensor interfaces discovered when the edge node starts.

Each module implements is_installed() and async run(raise_incident).
The callback persists an observation in the node's MQTT outbox.
"""

from importlib import import_module
from pkgutil import iter_modules


def installed_sensors():
    for module in iter_modules(__path__, prefix=__name__ + "."):
        sensor = import_module(module.name)
        if sensor.is_installed():
            yield sensor
