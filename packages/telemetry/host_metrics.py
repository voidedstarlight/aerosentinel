"""Host measurements shared by the sensor, companion and ground publisher."""
import os
import time

import psutil


def cpu_temperature():
    try:
        readings = psutil.sensors_temperatures()
        for name in ("cpu_thermal", "cpu-thermal", "coretemp", "k10temp", "x86_pkg_temp"):
            values = [entry.current for entry in readings.get(name, ())
                      if entry.current is not None and -50 <= entry.current <= 150]
            if values:
                return round(max(values), 1)
    except (AttributeError, OSError, ValueError):
        pass
    return None


def sample():
    memory = psutil.virtual_memory()
    return {
        "cpu_count": psutil.cpu_count(logical=True) or 1,
        "cpu_percent": psutil.cpu_percent(),
        "memory_total_bytes": memory.total,
        "memory_used_bytes": memory.total - memory.available,
        "load_average": psutil.getloadavg(),
        "host_uptime_seconds": max(0, int(time.time() - psutil.boot_time())),
    }


def companion_sample():
    data = sample()
    data["temperature_c"] = cpu_temperature()
    try:
        data["storage_free_bytes"] = psutil.disk_usage(os.getenv("STORAGE_PATH", "/")).free
    except OSError:
        data["storage_free_bytes"] = None
    return data
