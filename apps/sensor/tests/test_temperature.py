import unittest
from types import SimpleNamespace
from unittest.mock import patch

from host_metrics import cpu_temperature


class TemperatureTests(unittest.TestCase):
    @patch("host_metrics.psutil.sensors_temperatures", create=True)
    def test_cpu_only(self, readings):
        readings.return_value = {"nvme": [SimpleNamespace(current=72)]}
        self.assertIsNone(cpu_temperature())
        readings.return_value["cpu_thermal"] = [SimpleNamespace(current=48.25)]
        self.assertEqual(cpu_temperature(), 48.2)

    @patch("host_metrics.psutil.sensors_temperatures", side_effect=OSError, create=True)
    def test_unavailable(self, readings):
        self.assertIsNone(cpu_temperature())
