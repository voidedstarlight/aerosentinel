# MAVLink companion

The Pi observes PX4 on a dedicated UART. It sends battery readings, host metrics and service
version reports. It also downloads the mission on assignment. Only the ground station issues flight commands.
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
after changing settings. Only the recorder needs network access.

## Ground station

Use the [ground installer](../../README.md#4-ground-station). The installer
detects the radio and capture adapter, prompts for the local serial speed
(default 57600), and starts the services. Set MAV_SYSTEM in .env if the
aircraft ID differs from 1, then run ./start.sh. Only mavp2p should open the serial device. For QGroundControl
add a UDP link with a free local port and a target of 127.0.0.1:14552.
The ground publisher receives on port 14551 inside the router's network namespace.

The router heartbeat makes the ground link visible to PX4 for forwarding.
Keep both SiK radios configured for MAVLink 2 transport. The Pi reads
BATTERY_STATUS from autopilot component 1, battery ID 0. If no such sample arrived in the last
three seconds, the Pi uses SYS_STATUS from the same autopilot. At most once per
second it sends a broadcast TUNNEL from component 191 containing ASB2,
signed percent, signed centiamps and unsigned 32-bit pack millivolts in little-endian order.
Zero voltage means unknown. Ground also accepts ASB1 without voltage. Negative readings mean
unknown. The wrapper avoids injecting external battery measurements into PX4.
IDs and CRCs filter traffic but do not authenticate the radio sender.

While receiving Pixhawk heartbeats, the companion reports its release version
every two seconds using an ASV1 TUNNEL frame. Ground considers the companion
online for six seconds after a service or companion battery report. Direct
Pixhawk messages alone cannot establish companion presence. Both versions
come from release.env. A source checkout defaults to local.

Ground prefers the Pi's battery report and falls back to PX4 BATTERY_STATUS
for battery 0, then SYS_STATUS for pack voltage. GPS_RAW_INT comes directly from the Pixhawk over the same SiK
link. A valid 2D or better GPS fix is required. Ground expires position after three seconds and each battery field after
six seconds, allowing five missed one-second updates. Stopping the Pi alone can leave both
readings available through PX4.

With FPV on or off, check ground logs for incoming telemetry. The authenticated
status WebSocket reports pack millivolts, charge, milliamps and position to the manager.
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

## Mission setup

**Confirming a request authorizes automatic arming and takeoff.** Only administrators
and maintenance users can dispatch. Keep a trained supervisor with independent
PX4 override and failsafes available. Use one Pixhawk on the router. Do not
edit the plan in QGroundControl during dispatch or execution.

1. On the manager's **Drone** page, an administrator or maintenance user
   selects **Register companion** and generates a single-use token valid for
   15 minutes. Configure OPENAI_KEY on the manager to run the existing report
   worker. Review campus approval for processing sampled video frames.
2. On the Pi, run the [release installer](../../README.md#5-mavlink-companion).
   Supply the manager hostname or IP and paste the entire token at the hidden
   prompt. The installer pins the HTTPS public key for the CA download, verifies
   enrollment over HTTPS and writes ground-ca.crt and a private .env file.
   It enables the loiter profile and sets MANAGER_URL and COMPANION_PASSWORD.
   Only the recorder receives these credentials. Export LOITER_DEVICE before
   installation to override Canon Digital Camera discovery in /dev/v4l/by-id. Verify 1280x720 at
   25 fps with FFmpeg. Only the monitor owns the UART.
3. Use this build for supervised PX4 HITL only. Set the simulator home
   near the test sensor. Each dispatch uses the current PX4 position for
   takeoff, return and landing, and the manager's sensor coordinates for
   observation. Ground performs no route validation. A fresh autopilot
   heartbeat with the HIL flag is required before upload and arming.
4. Verify the MissionRaw plan, 65 s hold, return waypoint and landing. Check both
   forwarded TUNNEL messages (ASA1 assignment and ASR1 readiness) and
   mission readback. Ensure TELEM2 streams GLOBAL_POSITION_INT more than
   once per second, MISSION_CURRENT at least once per second, HEARTBEAT
   and EXTENDED_SYS_STATE. Verify that PX4 accepts the requested waypoint
   radius and that the aircraft reliably enters the 3 m trigger radius.

### Verify assignment in HITL

With PX4 disarmed and the simulated home and GPS ready, open an active
sensor incident and select **Request drone mission → Verify assignment**.
This replaces the PX4 mission. The ground station downloads all four items,
then sends an AST1 check with the assignment ID and observation coordinates.
The Pi requests the mission over TELEM2 and replies with ASC1 for the same
ID after validating it. A check never arms PX4 or enables recording.

On **Drone**, look for **PX4 and companion verified** in Recent missions.
If only PX4 verified, inspect the Pi monitor and both directions of TUNNEL
forwarding. If PX4 is unconfirmed, check the HITL heartbeat, health and
MissionRaw upload/download. Allow 50 seconds for preparation. After the
check finishes, download the plan in QGroundControl and compare the target
against the displayed coordinates. Repeat after changing the test sensor
location to confirm a fresh assignment.

**Confirm and launch** creates a new assignment and repeats both readbacks.
It also requires recorder readiness and authorizes automatic takeoff.

The manager sends the assignment over its existing authenticated ground
WebSocket. The ground station uses the router's additional local UDP port
14553. The Pi stores trigger, capture and landing markers on the loiter
volume. The first qualifying sample during waypoint 1 starts one capture.
While airborne, the observer repeats an ASL1 TUNNEL report once per second
after entering the 3 m trigger radius. It carries the mission UUID, arrival
and capture start in Unix milliseconds, and the verified duration in seconds.
The capture start stays zero until FFmpeg reports frames. Duration stays
zero until FFprobe confirms a 60-second clip. The ground station forwards
these milestones to the manager independently of the PX4 flight state.

After airborne then landed, the recorder retries HTTPS every ten seconds.
The local MP4 is removed only after archive verification. Failed captures
remain on the Pi for inspection. Check the recorder logs and disk space.
The incident page receives a recording-ready event and a new report version
is queued when the archive marks the clip ready.

Run apps/companion/mission_test.py with the companion dependencies and
the pinned ground MAVSDK package for the synthetic MAVLink test.

## Upload access and rotation

After landing the recorder creates a fresh random upload key and registers
its SHA-256 hash for that mission over authenticated HTTPS. It uses the key
to upload the clip or poll archive verification. A retry negotiates a fresh
key. The manager stores only credential hashes. No shared LOITER_TOKEN or
manual certificate transfer is needed.

For a previous release run ./update.sh followed by ./install.sh with a new
token. Re-enrollment preserves device overrides and queued clips. This
deployment supports one recorder. Successful re-enrollment invalidates the
old recorder password and previously authorized upload keys. Administrators
can use **Revoke companion** to disable uploads and cancel unused tokens.

## Loiter preview

The recorder uses host networking to check for a connected wireless interface
with an IP address. Ethernet alone does not enable preview. While connected,
it polls the manager once per second with its enrollment credential. The drone
page requests 0.2, 2 or 8 fps. The highest active request wins and expires
after 30 seconds without renewal. Preview uses the same MediaMTX WHIP/WHEP
relay as FPV and a separate publishing token.

The manager stops preview on dispatch and blocks it through preparation,
unconfirmed launch and flight. Landing or failure permits new requests.
The Pi also checks local airborne state. The Canon camera supplies 1080p
MJPEG at 30 fps. The recorder scales to 720p and keeps the 25 fps mission clip.
