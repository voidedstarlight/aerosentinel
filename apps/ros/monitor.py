#!/usr/bin/env python3
"""Read-only PX4 companion. All expiry decisions use local monotonic time."""
import json
import math
import socket
import time

import rclpy
from px4_msgs.msg import BatteryStatus, VehicleGlobalPosition, VehicleLandDetected, VehicleStatus
from rclpy.node import Node
from rclpy.qos import QoSProfile, ReliabilityPolicy


TOPICS = {
    "battery_status": BatteryStatus,
    "vehicle_status": VehicleStatus,
    "vehicle_land_detected": VehicleLandDetected,
    "vehicle_global_position": VehicleGlobalPosition,
}


def topic(name, msg_type):
    version = msg_type.MESSAGE_VERSION
    return "/fmu/out/" + name + (f"_v{version}" if version else "")


class Monitor(Node):
    def __init__(self, link):
        super().__init__("aerosentinel_monitor")
        host = self.declare_parameter("ground_host", "127.0.0.1").value
        port = self.declare_parameter("ground_port", 14660).value
        self.target = (socket.gethostbyname(host), port)
        self.link = link
        self.samples = {}
        qos = QoSProfile(depth=1, reliability=ReliabilityPolicy.BEST_EFFORT)
        for name, msg_type in TOPICS.items():
            self.create_subscription(msg_type, topic(name, msg_type), self.receive, qos)
        self.create_timer(0.5, self.send)

    def receive(self, msg):
        now = time.monotonic()
        previous = self.samples.get(type(msg))
        if not msg.timestamp:
            return
        if previous and msg.timestamp == previous[1].timestamp:
            return
        if previous and msg.timestamp < previous[1].timestamp and now - previous[0] < 2:
            return
        self.samples[type(msg)] = (now, msg)

    def snapshot(self):
        now = time.monotonic()

        def fresh(kind):
            sample = self.samples.get(kind)
            if sample and now - sample[0] < 2:
                return sample[1]

        status = fresh(VehicleStatus)
        land = fresh(VehicleLandDetected)
        pos = fresh(VehicleGlobalPosition)
        position = None
        if (pos and pos.lat_lon_valid and pos.alt_valid and not pos.dead_reckoning
                and abs(pos.lat) <= 90 and abs(pos.lon) <= 180
                and math.isfinite(pos.alt) and 0 <= pos.eph < math.inf):
            position = [pos.lat, pos.lon, pos.alt, pos.eph]
        battery = fresh(BatteryStatus)
        reading = None
        if battery and battery.connected:
            current = battery.current_a
            reading = {
                "percent": round(battery.remaining * 100) if 0 <= battery.remaining <= 1 else None,
                "currentMa": round(current * 1000) if math.isfinite(current) and current >= 0 else None,
            }
        armed = None
        if status and status.arming_state in (status.ARMING_STATE_ARMED, status.ARMING_STATE_DISARMED):
            armed = status.arming_state == status.ARMING_STATE_ARMED
        return {
            "v": 1,
            "battery": reading,
            "armed": armed,
            "nav": status.nav_state if status else None,
            "failsafe": status.failsafe if status else None,
            "landed": land.landed if land else None,
            "position": position,
        }

    def send(self):
        try:
            self.link.sendto(json.dumps(self.snapshot(), allow_nan=False).encode(), self.target)
        except OSError as error:
            self.get_logger().warning(str(error), throttle_duration_sec=5)


def main():
    with rclpy.init(), socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as link:
        link.setblocking(False)
        node = Monitor(link)
        try:
            rclpy.spin(node)
        except (KeyboardInterrupt, rclpy.executors.ExternalShutdownException):
            pass
        finally:
            node.destroy_node()


if __name__ == "__main__":
    main()
