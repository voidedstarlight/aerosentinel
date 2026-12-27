"""Run inside an isolated ROS domain with Gazebo /clock bridged."""
import asyncio
import signal
import subprocess
import time

import rclpy
from rclpy.qos import qos_profile_sensor_data
from rosgraph_msgs.msg import Clock
from px4_msgs.msg import BatteryStatus, VehicleGlobalPosition, VehicleLandDetected, VehicleStatus

from companion import Companion


async def test():
    loop = asyncio.get_running_loop()
    transport, ground = await loop.create_datagram_endpoint(
        Companion, local_addr=("127.0.0.1", 0))
    port = transport.get_extra_info("sockname")[1]
    node = rclpy.create_node("simulated_fmu")
    samples = [
        ("battery_status", BatteryStatus(connected=True, remaining=0.63, current_a=1.25)),
        ("vehicle_status_v1", VehicleStatus(arming_state=2, nav_state=3)),
        ("vehicle_land_detected", VehicleLandDetected(landed=False)),
        ("vehicle_global_position", VehicleGlobalPosition(
            lat=47.0, lon=8.0, alt=500.0, eph=0.7, lat_lon_valid=True, alt_valid=True)),
    ]
    publishers = [(node.create_publisher(type(msg), "/fmu/out/" + name,
                                         qos_profile_sensor_data), msg)
                  for name, msg in samples]

    def tick(clock):
        for pub, msg in publishers:
            msg.timestamp = clock.clock.sec * 1000000 + clock.clock.nanosec // 1000
            pub.publish(msg)

    node.create_subscription(Clock, "/clock", tick, qos_profile_sensor_data)
    process = subprocess.Popen(["ros2", "run", "aerosentinel_node", "monitor",
                                "--ros-args", "-p", f"ground_port:={port}"],
                               start_new_session=True)
    try:
        deadline = time.monotonic() + 20
        while not (ground.latest and ground.latest["position"] and ground.latest["armed"] is not None
                   and ground.latest["landed"] is not None and ground.latest["battery"]):
            assert time.monotonic() < deadline and process.poll() is None, ground.latest
            rclpy.spin_once(node, timeout_sec=0.05)
            await asyncio.sleep(0.01)
        assert ground.latest["armed"] and ground.latest["landed"] is False
        assert ground.latest["nav"] == 3 and ground.latest["position"][:3] == [47, 8, 500]
        assert ground.latest["battery"] == {"percent": 63, "currentMa": 1250}
        battery = samples[0][1]
        for remaining, current, connected, expected in [
            (0.0, 0.0, True, {"percent": 0, "currentMa": 0}),
            (-1.0, float("nan"), True, {"percent": None, "currentMa": None}),
            (1.0, 1.0, False, None),
        ]:
            battery.remaining, battery.current_a, battery.connected = remaining, current, connected
            while ground.latest["battery"] != expected:
                assert time.monotonic() < deadline, ground.latest
                rclpy.spin_once(node, timeout_sec=0.05)
                await asyncio.sleep(0.01)
        await asyncio.sleep(3)
        assert ground.latest == dict(v=1, armed=None, landed=None, nav=None,
                                     failsafe=None, position=None, battery=None), ground.latest
    finally:
        if process.poll() is None:
            process.send_signal(signal.SIGINT)
            process.wait(timeout=5)
        node.destroy_node()
    await asyncio.sleep(3.5)
    assert ground.latest is None
    transport.close()
    print("Telemetry, PX4 expiry and link loss passed")


with rclpy.init():
    asyncio.run(test())
