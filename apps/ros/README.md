# ROS 2 companion monitor

One companion monitors one PX4 vehicle. It publishes no commands or setpoints.
Mission dispatch, pilot handover, recording and uploads remain separate work.
Ground logs state changes without coordinates. The manager's FPV status and
simulated mission workflow stay unchanged.

## Release installation

Follow the [arm64 installer instructions](../../README.md#5-ros-2-companion).
The container includes ROS 2 Lyrical and the four PX4 1.16 message types.
Run the Micro XRCE-DDS Agent separately on the companion with the flight
controller's configured transport. The monitor uses host networking. Set
`ROS_DOMAIN_ID` (default 0) to match the agent. The installer saves
`GROUND_HOST` in `.env`. To change the address, domain or `GROUND_PORT`
(default 14660), edit `.env` and run `./start.sh`. Use `./stop.sh` to stop
and `./update.sh` for the latest full release. Updates preserve `.env`.

On a ground station installed from the same release, set `COMPANION_INTERFACE`
in its `.env` to the ground host's tunnel IPv4 address. Restrict UDP 14660 to
the companion. Run this from the ground installation directory after setup
and after ground updates, since the standard ground scripts use only the base
Compose file.

```bash
docker compose --env-file defaults.env --env-file .env --env-file release.env \
  -f compose.yaml -f compose.companion.yaml up -d ground
```

## Build

Source ROS 2 in Bash first. Install colcon, ament_cmake and rclpy.
From the monorepo root, use a separate ROS workspace.

```bash
repo=$PWD
mkdir -p ~/aero_ws/src
ln -s "$repo/apps/ros" ~/aero_ws/src/aerosentinel_node
cd ~/aero_ws
git clone --depth 1 -b release/1.16 https://github.com/PX4/px4_msgs src/px4_msgs
colcon build --packages-up-to aerosentinel_node
source install/setup.bash
```

Target PX4 1.16 with matching message definitions. Check with
`ros2 topic list -t` for /fmu/out/vehicle_status_v1, vehicle_land_detected
and vehicle_global_position under the same prefix. Use ROS remapping for
namespaced vehicles. The subscriptions are best effort with depth one.

## Local smoke test

Use an isolated ROS domain with no aircraft attached. Install Gazebo and
ros_gz_bridge for your ROS distribution. Tested with Lyrical and Jetty.
Run in the same shell as the build.

```bash
(
  export ROS_DOMAIN_ID=71 GZ_PARTITION=aerosentinel_test
  gz sim -s -r empty.sdf &
  sim=$!
  ros2 run ros_gz_bridge parameter_bridge '/clock@rosgraph_msgs/msg/Clock[gz.msgs.Clock' &
  bridge=$!
  trap 'kill "$bridge" "$sim" 2>/dev/null || true' EXIT
  PYTHONPATH="$repo/apps/ground/src:$PYTHONPATH" python3 "$repo/apps/ros/smoke.py"
)
```

Gazebo drives the clock for synthetic PX4 messages. The test starts the
installed node and the ground UDP receiver on an ephemeral loopback port.
It checks airborne telemetry, stops samples to check expiry, then stops the
node to check link loss. The link loss warning is expected.

## Connect ground

Rebuild the ground image from the monorepo root. With the usual ground
environment and capture device configured, add the optional Compose override.

```bash
docker build -f apps/ground/Dockerfile -t aerosentinel-ground:monitor .
cd deploy/ground
GROUND_IMAGE=aerosentinel-ground:monitor docker compose --env-file defaults.env --env-file .env \
  -f compose.yaml -f compose.companion.yaml up -d ground
docker logs -f aerosentinel-ground-ground-1
```

On the companion run `ros2 run aerosentinel_node monitor`. The default
destination is 127.0.0.1:14660. For separate hosts use an isolated lab
network or authenticated tunnel. Set COMPANION_INTERFACE to the ground
tunnel IPv4 address before starting Compose and append
`--ros-args -p ground_host:=GROUND_IP` to the monitor command.
UDP is unauthenticated and unencrypted. Restrict access to one sender.
This requires IP connectivity and does not travel over the SiK MAVLink link.

Each half second the node sends one JSON datagram with version v=1,
armed, landed, failsafe, numeric PX4 nav state and position
[latitude degrees, longitude degrees, AMSL metres, horizontal error metres].
Unknown or expired values are null. Samples expire after two seconds
without a newer timestamp, measured by local receipt time. Ground clears
the snapshot after three seconds of silence. Delayed packets can look fresh.
Use only for observation.

## Flight simulation

For a full [PX4 Gazebo SITL](https://docs.px4.io/v1.16/en/sim_gazebo_gz/index)
test use a supported PX4 1.16 development environment. Run
`make px4_sitl gz_x500` in PX4-Autopilot and
`MicroXRCEAgent udp4 -p 8888` in a second terminal on the same host.
Follow the [PX4 ROS 2 guide](https://docs.px4.io/v1.16/en/ros2/user_guide)
for compatible agent versions. Start ground and the monitor without the
synthetic publisher. Verify disarmed and landed, fly a simulated takeoff
and landing through QGroundControl, then stop the agent and verify unknown
state in ground logs.

[Simulation in hardware](https://docs.px4.io/v1.16/en/sim_sih/index)
runs the simulator on a supported flight controller. Check SIH support
in the exact board firmware first. Use a dedicated bench setup with
propellers removed and actuators disconnected. Connect the companion
through the configured PX4 DDS serial link and matching agent instead
of the SITL UDP endpoint. Verify the same ROS topics before repeating
the checks. Neither procedure has been verified on the target Pixhawk.

## Drone battery indicator

The monitor also subscribes to `/fmu/out/battery_status` (PX4 BatteryStatus).
It converts remaining charge to whole percent and nonnegative current to
milliamps. Unknown readings are null. Disconnected or stale batteries clear
both values. The ground listener forwards only the battery object alongside
FPV status over the existing authenticated WebSocket once a second, even
with FPV disabled.

Run the updated manager and web app with the ground override above. Open
`/drone` while signed in. Both preview modes poll `/api/drone/battery`.
The manager withholds readings if multiple ground stations are connected
or if reports stop for 3.5 seconds. The smoke test checks the ROS-to-ground
path, including zero, unknown and disconnected readings.
