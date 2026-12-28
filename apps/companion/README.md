# MAVLink companion

The Pi observes PX4 on a dedicated UART. It sends battery readings, host metrics and service
version reports. It never requests streams, changes parameters, arms, or controls flight.
Mode and system status are raw MAVLink values. The local journal logs state
changes without coordinates.

## Pixhawk 6C and Pi

On a disarmed bench, save the original settings. With TELEM1 already running
the SiK radio and TELEM2 wired to the Pi, use the following PX4 parameters.
Check the instance assignments before changing them.

| Setting | Value |
| --- | --- |
| UXRCE_DDS_CFG | Disabled (0) |
| MAV_0_CONFIG / MAV_0_FORWARD | TELEM1 (101) / enabled |
| MAV_1_CONFIG / MAV_1_FORWARD | TELEM2 (102) / enabled |
| MAV_1_MODE | Onboard (2) |
| SER_TEL2_BAUD | 921600 |
| MAV_PROTO_VER | 2 |

Reboot PX4. Stop any DDS agent or serial console on the Pi UART.
Follow the [release installation](../../README.md#5-mavlink-companion).
Override SERIAL_DEVICE, SERIAL_GID, SERIAL_BAUD and MAV_SYSTEM in .env if needed.
Use the device group number from `stat -Lc %g /dev/ttyAMA0`. Run ./start.sh
after changing settings. The container needs no network.

## Ground station

Use the [ground installer](../../README.md#4-ground-station). The installer
detects the radio and capture adapter, prompts for the local serial speed
(default 57600), and starts the services. Set MAV_SYSTEM in .env if the
aircraft ID differs from 1, then run ./start.sh. Only mavp2p should open the serial device. For QGroundControl
add a UDP link with a free local port and a target of 127.0.0.1:14552.
The ground publisher receives on port 14551 inside the router's network namespace.

The router heartbeat makes the ground link visible to PX4 for forwarding.
Keep both SiK radios configured for MAVLink 2 transport. The Pi reads
BATTERY_STATUS from autopilot component 1, battery ID 0. At most once per
second it sends a broadcast TUNNEL from component 191 containing ASB1,
signed percent and little-endian signed centiamps. Negative readings mean
unknown. The wrapper avoids injecting external battery measurements into PX4.
IDs and CRCs filter traffic but do not authenticate the radio sender.

While receiving Pixhawk heartbeats, the companion reports its release version
every two seconds using an ASV1 TUNNEL frame. Ground considers the companion
online for six seconds after a service or companion battery report. Direct
Pixhawk messages alone cannot establish companion presence. Both versions
come from release.env. A source checkout defaults to local.

Ground prefers the Pi's battery report and falls back to PX4 BATTERY_STATUS
for battery 0. GPS_RAW_INT comes directly from the Pixhawk over the same SiK
link. A valid 2D or better GPS fix is required. Ground expires position after three seconds and each battery field after
six seconds, allowing five missed one-second updates. Stopping the Pi alone can leave both
readings available through PX4.

With FPV on or off, check ground logs for incoming telemetry. The authenticated
status WebSocket reports charge, milliamps and position to the manager.
Check /drone and the main map while signed in. Zero charge and current are valid.
USB-only power can give unknown readings. For a silent station, the manager expires position after 3.5 seconds
and battery data after six seconds. See [QGroundControl setup](../../README.md#qgroundcontrol-and-sik-telemetry).

## Host metrics

While receiving Pixhawk heartbeats, the Pi sends an ASM1 TUNNEL every
10 seconds. The payload includes Unix time in milliseconds, CPU usage and
temperature, memory, logical CPU count, load averages, host uptime and free
space on STORAGE_PATH (default /). To monitor an external disk in Docker,
mount it and set STORAGE_PATH to the path inside the container.

Ground timestamps receipt and forwards the sample to the manager. Keep all
three clocks synchronized with NTP before flight. On the Pi, run
`sudo timedatectl set-ntp true` and check `timedatectl status` for synchronization.
Clock drift during disconnected flights affects one-way latency estimates.

## Local smoke test

From the repo root, install apps/companion/requirements.txt into a virtual
environment and run `python apps/companion/smoke.py`. This exercises the
frame conversion and ground parser without a radio. To run the monitor from
source, set PYTHONPATH=packages/telemetry before launching monitor.py.
