# AeroSentinel

## First installation

Download the installer for each host from the [latest GitHub release](https://github.com/voidedstarlight/aerosentinel/releases/latest). Use a separate empty directory for each application. Keep that directory for updates. These instructions assume fresh installations and new volumes.

| Host | Installer | Image architecture |
| --- | --- | --- |
| Campus server including the React website | [install-manager.sh](https://github.com/voidedstarlight/aerosentinel/releases/latest/download/install-manager.sh) | Linux amd64 |
| Sensor node | [install-sensor.sh](https://github.com/voidedstarlight/aerosentinel/releases/latest/download/install-sensor.sh) | Linux arm64 |
| Ground station | [install-ground.sh](https://github.com/voidedstarlight/aerosentinel/releases/latest/download/install-ground.sh) | Linux amd64 |
| MAVLink companion | [install-companion.sh](https://github.com/voidedstarlight/aerosentinel/releases/latest/download/install-companion.sh) | Linux arm64 |

Use Linux with Docker Engine, a recent Docker Compose plugin, Bash, curl, OpenSSL, flock, tar and GNU coreutils. Sensor and ground hosts also need Python 3. For private releases, export a read-only `GH_TOKEN` and use `gh release download -R voidedstarlight/aerosentinel -p install-manager.sh` with the appropriate filename in place of curl. For private images, authenticate with `docker login ghcr.io`.

### 1. Manager

Use the stable LAN IP or DNS name that staff and devices will use. Replace the example address throughout.

```bash
mkdir -m 700 manager && cd manager
curl -fsSLO https://github.com/voidedstarlight/aerosentinel/releases/latest/download/install-manager.sh
bash install-manager.sh 192.168.1.100
```

The installer checks the bundle against the pinned SHA-256 digest, generates passwords and TLS certificates, and starts the stack. Securely transfer only the public `certs/ca.crt` to workstations and trust it before opening `https://192.168.1.100:1833`. Sign in as `Administrator` with `ADMIN_PASSWORD` from the manager's private `.env`. Use **Settings** to manage staff accounts and campus context. Administrators and maintenance staff can edit the context. Reviewers can view and copy it. Each new incident report sends the full saved context to OpenAI. The incidents list, sensor inventory and sensor registration use PostgreSQL. Opening a sensor starts a JPEG preview for each online, ready camera advertised as streamable. Each camera starts at 0.2 FPS (one frame every five seconds). Its buttons request 0.2, 2 or 8 FPS through the existing stream lease. The manager sends the highest active request to the sensor over MQTT because viewers share one JPEG publisher per camera. The sensor posts JPEGs over HTTPS using the lease token. The manager forwards binary frames to signed-in viewers over WebSockets at their selected rates. The ground station uses WebRTC through MediaMTX. Leaving the page stops lease renewals. The manager drops expired requests on the next renewal. Incident detail pages show recorded media, activity and discussion. **Confirming a mission can automatically arm and launch the aircraft.** See [mission setup](apps/companion/README.md#mission-setup). Drone camera previews still use [mock data](apps/web/TODO.md).

Set `OPENAI_KEY` in the manager’s private `.env` (repository root for local development) and recreate the manager to enable PDF reports. Incidents raised without a key stay unqueued when reports are enabled. Select **Generate report** on an incident to request one PDF covering all merged observations and available recordings except FPV footage. After all expected recordings for a new incident reach Ready, the manager sends sensor metadata, timeline details, discussion text and individual timestamped playback frames to the OpenAI Responses API using GPT-5.4 with `store: false`. The manager samples at 8 FPS for the first five seconds from each trigger and 2 FPS before and after that window. API usage incurs charges. The manager retries failures twice and stores the structured assessment, summary and PDF in PostgreSQL. Signed-in users can download the report from the incident page. Reports weigh applicable schedules and closures when recommending response urgency. Revised reports can raise an automated priority. Any staff severity selection, including Undetermined, prevents further automatic changes. Check the analysis against the original recordings before acting.

Incident reports use the manager's local time zone unless `CAMPUS_TIME_ZONE` is set.
Manager Compose defaults to `America/Los_Angeles`. Set this to the campus IANA
time zone before generating reports. Stored event timestamps remain unchanged.

### 2. Issue device enrollment credentials

For sensors, open **Sensors → Connect sensor**, enter the sensor ID, zone ID and IP address, then select **Generate token**. Copy the complete token from **Device Actions** on the new sensor page. If you reload the page or the token expires, generate a replacement there.

Sensor and zone IDs may contain internal spaces. Editing either ID under **Device Actions** invalidates the token and disconnects an enrolled sensor. Let the sensor finish sending pending incidents before editing. Generate a new token and re-enroll using `./install.sh` in the existing installation directory. Administrators can delete a sensor while keeping its incident history under **Deleted sensor**.

For a ground station, sign in as an administrator or maintenance user and open **Drone → Register a ground station**. Enter a station ID and select **Generate token**. Copy the complete single-use token into the [ground installer](#4-ground-station) within 15 minutes. Closing the dialog hides the token. Generating another token for the same ID invalidates the unused one.

Only one ground station can connect at a time. Stop the current station with `./stop.sh` before starting another. A second connection is refused while the first is active, including connections with the same credentials. Administrators can revoke a station from the Drone page.

For scripted registration, use the manager API from a trusted administrator workstation with the public CA, Bash, curl and jq. This example prompts for the administrator password and keeps the session cookie in a private temporary file.

```bash
base=https://192.168.1.100:1833
cookie=$(mktemp)
api() {
  curl -fsS --cacert ca.crt -b "$cookie" -c "$cookie" \
    -H 'Content-Type: application/json' -H 'X-AeroSentinel: 1' "$@"
}
read -rs -p 'Administrator password: ' password
printf '%s' "$password" | jq -Rs '{username:"Administrator",password:.}' |
  api --data-binary @- "$base/api/login"
unset password

# Register a sensor and obtain its one-time token.
api -X PUT -d '{"device_id":"pi07","zone_id":"east-yard","ip":"192.168.1.107"}' "$base/api/nodes"
api -d '{}' "$base/api/nodes/pi07/token" | jq -r .token

# Obtain a ground station bundle.
api -d '{"station_id":"ground01"}' "$base/api/ground-stations" | jq -r .bundle
api -d '{}' "$base/api/logout"
rm -f "$cookie"
```

Issue only the credentials you need. Pass each one-time value privately to its host within 15 minutes. Enter the entire value, including the public-key pin, at the installer prompt.

### 3. Sensor

Enter the manager address and registration token when prompted. For unattended setup, pass exactly two arguments in that order. Any other argument count prompts for both. The manager and ground station installers prompt for missing values. Prefer prompts for secrets because command arguments can appear in process listings and shell history.

```bash
mkdir -m 700 sensor && cd sensor
curl -fsSLO https://github.com/voidedstarlight/aerosentinel/releases/latest/download/install-sensor.sh
bash install-sensor.sh
curl -fsS http://127.0.0.1:1832/health
```

The Basler source enables continuous automatic exposure in timed mode when supported. It requests a midrange brightness target and a 50 ms exposure ceiling where available. If the image stays dark, check the lens aperture and lighting.

The Basler source samples the newest frame at up to 3 FPS for YOLO11n
person detection. It pads each resized frame to 640×416 and runs NCNN with
one CPU thread. Two consecutive samples with person confidence above 0.5
trigger one `visible.person_detected` observation. Three consecutive samples
without a person rearm the detector. The event reports the highest confidence
and normalized boxes from the confirming frame.

The sensor bundles the [Ultralytics YOLO11n weights](https://github.com/ultralytics/assets/releases/download/v8.3.0/yolo11n.pt)
([AGPL-3.0](https://github.com/ultralytics/ultralytics/blob/main/LICENSE)) in
`apps/sensor/src/sources/yolo11n`. The export used Ultralytics 8.4.260 and
PNNX 20260526 with `yolo export model=yolo11n.pt format=ncnn imgsz=416,640`.

You can connect the PureThermal after installing the sensor service. Restart the
sensor container after connecting it so the service scans the host's
`/dev/v4l/by-id` directory at startup. The installer records the PureThermal device's numeric group in
`VIDEO_GID`. Without a camera it uses the host's `video` group, falling back
to 44. If a camera added later uses a different group, update `VIDEO_GID`
in `.env` and recreate the container. Without a matching camera,
the thermal source is absent from health reports.

Keep the scene clear during the first 30 seconds while `purethermal` reports
`starting`. The detector expects 160×120 Y16 frames with TLinear at 0.01 K.
It checks for upright regions at least 3 °C warmer or cooler than the adaptive
background in at least five of the last nine frames. It matches warm and cool
regions separately, linking centers up to six pixels apart. A track must move
at least four pixels with an intermediate position along its path. At least
two pixels of movement must remain after discounting changes in region size.
Stationary temperature changes alone do not trigger an incident.

Each track can trigger once, even if it stops and starts moving again.
Five missed frames or a capture gap over one second end the track.
The `thermal-human-v2` observation includes only newly confirmed moving
regions and the temperature at their strongest absolute departure from background.
This is a possible activity alert. Test detection distances and false alarms
at each mounting location.

Once the detector is ready, the 160×120 live preview maps each frame’s coolest
pixels to dark purple and warmest pixels to pale yellow. Colors show relative
temperature within that frame. Detection uses the original Celsius readings.

#### Incident recordings

Update the manager and archive before updating sensors. The manager accepts an optional upload key hash in MQTT observations and reads only the archive API token from the shared secrets volume. Sensor traffic uses the existing trusted HTTPS endpoint on port 1833.

Each camera shares the same encoded JPEG between the recorder and the live publisher. The sensor checks the frame rate limits before resizing or colourizing a frame. Basler uses the 960 × 600 preview and PureThermal uses the colourized image. The sensor samples up to eight frames per second independently of live viewers. The five seconds before the trigger and thirty seconds after it share compressed frames in RAM across overlapping events. Restarting the sensor interrupts unfinished windows. The recorder marks gaps over half a second as partial coverage.

Finalized H.264 clips and private retry manifests live under `/data/recordings/<device>`. The sensor retries uploads after disconnects and restarts. The manager forwards clips through the archive's tus API and checks verification and playback status. The sensor removes clips after confirmation and retains failed transcodes for investigation. Monitor free disk space during outages. The manager accepts up to 64 MiB per clip.

New sources inherit `recording_type = None`. To opt in, provide a `preview_track` with monotonic nanosecond timestamps and a function that renders BGR pixels and set the appropriate fixed camera capture type. Any source can trigger the node's cameras.

#### Sensor connectivity

Each sensor page shows one-way MQTT latency in milliseconds and two hours
of history. Every five seconds the sensor timestamps its metrics packet just
before publishing. The incident manager subtracts that Unix timestamp from
its MQTT receive time. This measures the transport path, including the broker.
It excludes detection, incident queuing and manager processing.

Synchronize both hosts to a common clock source such as NTP. Clock differences
directly bias this measurement. Negative delays trigger a clock-sync warning
and leave a chart gap. Positive clock offsets can go undetected. Update both
services to enable the metric.

Sensor containers report health every five seconds. On a normal stop they publish
an offline report. For an abrupt disconnect, the broker publishes the MQTT last
will. If neither message arrives, the manager expires the sensor 15 seconds
after its last heartbeat. Older sensors keep the 90-second timeout until updated.

### 4. Ground station

For radio setup and testing, see the [MAVLink companion](apps/companion/README.md).

```bash
mkdir -m 700 ground && cd ground
curl -fsSLO https://github.com/voidedstarlight/aerosentinel/releases/latest/download/install-ground.sh
bash install-ground.sh 192.168.1.100
```

Connect one FTDI FT231X radio and one MACROSILICON capture adapter before installation. The installer saves their persistent by-id paths and device group IDs in `.env` and starts the station. To select between multiple adapters, export `RADIO_DEVICE` and `VIDEO_DEVICE` with the desired absolute paths before installation. Re-enrollment preserves existing device paths and GIDs.

Enter the ground radio's local serial speed at the `RADIO_BAUD` prompt. Enter accepts the saved value or 57600 on first install. To check, close any other program using the radio, select its COM port in Mission Planner, try 57600 with the vehicle disconnected, then choose **Initial Setup → Optional Hardware → SiK Radio → Load Settings**. Read **Local → Baud**. A value of 57 means 57600. The air speed is a separate setting. See the [SiK configuration guide](https://ardupilot.org/copter/docs/common-configuring-a-telemetry-radio-using-mission-planner.html).

#### QGroundControl and SiK telemetry

On the ground station, leave the SiK serial port to mavp2p. In QGroundControl disable automatic connection to telemetry radios, disconnect any existing serial link, then add a **UDP** link in **Application Settings → Comm Links**. Choose a free local listening port (for example 14553) and add **`127.0.0.1:14552`** as the target host and port. Save and connect. Port 14552 is the host port Docker forwards to mavp2p. Port 14551 is internal to the ground publisher.

The Drone page shows separate companion and ground station status lines with their service versions. It also shows total pack voltage, current and live GPS coordinates. Its map follows the aircraft. The main map includes the drone alongside registered sensors. Both maps hide the drone when the GPS fix is lost or telemetry expires. Telemetry works independently of video and QGroundControl. Pack voltage and current each retain their last valid reading for six seconds, allowing five missed one-second reports.

The companion and ground station sample host metrics every 10 seconds. Each status line includes host uptime, logical CPU count, total memory and service version. Host details expire after 30 seconds without samples. The manager keeps up to two hours of drone graph history in memory.

The first graph shows one-way latency. The drone graph compares companion to ground, ground to manager and companion to manager using timestamps taken at each host. Synchronize all hosts with NTP before testing. Clock offsets bias these measurements and negative intervals appear as gaps.

Sensors sample CPU temperature every five seconds. Both sensor and companion use Linux thermal readings exposed through sysfs. Standard Docker containers already expose /sys read-only. Missing CPU sensors leave gaps in the temperature graph.

Opening the Drone page requests 1920×1080 H.264 over MediaMTX using WHIP and WHEP. Allow UDP 8189 to the manager. The shared stream uses the highest active request (0.2, 2 or 8 fps) and stops when the last 30-second viewer lease expires. Set `FPV_PUBLISH_ENABLED=false` in `.env` and run `./start.sh` to disable capture while keeping telemetry.

### 5. MAVLink companion

On a 64-bit Raspberry Pi, [configure PX4 and free the UART](apps/companion/README.md) first.
Run only one copy of the monitor. Stop any native installation before starting Docker.

```bash
mkdir -m 700 companion && cd companion
curl -fsSLO https://github.com/voidedstarlight/aerosentinel/releases/latest/download/install-companion.sh
bash install-companion.sh
```

On the **Drone** page choose **Register companion** and generate a one-time token.
Enter the manager hostname or IP and paste the token when prompted. The installer
verifies and downloads the manager CA, registers the recorder and starts both
containers. It defaults to /dev/ttyAMA0 at 921600 baud and saves the Canon Digital Camera
index 0 path from `/dev/v4l/by-id` in `.env`. Connect one matching camera before installation.
For an existing installation, update the manager and companion first, then run
`./install.sh` in the companion directory with a fresh token. See
[mission setup](apps/companion/README.md#mission-setup) for camera settings and re-registration.
For an older DDS installation, stop it and install the companion in a new directory.

## Updates

Run one of these commands in the application's installation directory during a maintenance window.

```bash
./update.sh           # Latest stable full release
./update.sh v1.2.3    # Specific release
```

The updater downloads the archive and its SHA-256 file, validates Compose, pulls images, saves previous release files in a private `.previous.*` directory and runs Compose with health checks. It preserves local credentials, certificates and named volumes. Updates can restart services, including the ground publisher. Keep backups of persistent data and protect previous configuration directories. A failed health check requires inspection.

To **re-enroll** a sensor or ground station, obtain a fresh one-time value and run `./install.sh` in its existing installation directory. Enter the manager host and token again. The installer skips image pulls and refreshes enrollment credentials and trust material. A manager rerun leaves its credentials alone. If initial enrollment was interrupted after extraction, retry with `./install.sh`.

### Configuration layers

| File | Contents | Managed by |
| --- | --- | --- |
| `defaults.env` | Shared defaults such as ports, capture settings and stream ID | Release |
| `.env` | Site address, passwords, device identity and local overrides | Host |
| `release.env` | Published application image and version | Release |
| `compose.yaml` and support files | Services, networking, proxy and media configuration | Release |

Edit only `.env` on the host. Keep it private. Avoid exporting conflicting shell variables. New defaults arrive with updates. If a new required site value is missing, add it to `.env` and retry. Changing bootstrap password variables does not rotate existing database or account credentials.

```bash
dc() { docker compose --env-file defaults.env --env-file .env --env-file release.env -f compose.yaml "$@"; }
dc config -q
dc up -d --wait
dc ps
dc logs -f
```

## Local development

Use Node.js 22, npm, Docker Engine with Compose Watch and support for `!override` and volume subpaths. Run from the repository root.

```bash
npm ci
npm run dev
```

Open **http://127.0.0.1:8080**. Rspack serves React with Fast Refresh and proxies API requests to the local HTTPS proxy.

Compose loads each app’s `defaults.env`, then the shared development settings in `deploy/local/dev.env`, then the private `.env` in the repository root. The first run creates this last file with random PostgreSQL and administrator passwords if absent. If it already exists, supply `POSTGRES_PASSWORD` and `ADMIN_PASSWORD`. Sign in as `Administrator` with the initial password shown by `grep '^ADMIN_PASSWORD=' .env`. Changing the file won’t reset an existing account in PostgreSQL. Keep deployment secrets separate.

`npm run dev` uses concurrently to colour-code output from web, manager, sensor, ground and Compose Watch. Each backend stream starts with its last 20 lines. Use `npm run dev:logs` for infrastructure logs as well.

| Command | Behavior |
| --- | --- |
| `npm run dev` | Start the full local stack, watch backend sources and run Rspack |
| `npm run dev:web` | Start supporting services and Rspack without sensor or ground containers |
| `npm run dev:manager` | Start the API stack and watch manager TypeScript and migrations |
| `npm run dev:sensor` | Start local MQTT infrastructure and watch the sensor |
| `npm run dev:ground` | Start the ground publisher and dependencies with capture disabled |
| `npm run dev:logs` | Follow service logs |
| `npm run dev:down` | Remove development containers and retain data |
| `npm run dev:reset` | After confirmation, remove development containers and volumes |

Ctrl+C ends foreground development processes. Use `npm run dev:down` to stop the background containers. Re-run the relevant command after changing Compose or environment files. Watch synchronizes backend source edits and restarts the affected service. Dependency changes trigger image rebuilds.

The `aerosentinel-dev` project merges each application's deployment Compose file with its development override. Paths resolve from `deploy/manager`. The local overlay supplies generated certificates, isolated broker credentials and named volumes. It removes physical USB and video mappings. The local publisher runs idle without a real station registration. The local broker has fixture credentials for `pi07`. To ingest its events, register the matching node and zone through the API without rotating those credentials. The local sensor needs camera hardware or test inputs to produce recordings.

### Build and verify

```bash
npm run setup        # Python virtual environment and sensor test dependencies
npm run build        # TypeScript manager and production Rspack website
npm test
node --test .github/release.test.cjs
bash deploy/local/dev.sh config -q
```

Run `npm run contracts` after changing MQTT validators. Commit regenerated schemas under `packages/contracts/mqtt`. Python tests check sensor payloads against those schemas.

## Releases

Push a version tag such as `v1.2.3` to release all applications. Use `companion-v1.2.3` for a companion-only release and `./update.sh companion-v1.2.3` to install that version on an existing companion. Pull requests and main branch pushes run verification only. The tag workflow compares each application's build inputs to an earlier reachable release. If unchanged and available in GHCR, the existing image manifest is copied to the new tags. Otherwise the workflow builds the image. Deployment bundles are regenerated even for configuration-only changes.

Each release includes standalone installers, `aerosentinel-APP.tar.gz` bundles containing `install.sh` and `update.sh`, and matching `.sha256` files. CI checks bundle generation and Compose configurations. To exercise packaging locally without publishing:

```bash
GITHUB_REPOSITORY=voidedstarlight/aerosentinel RELEASE_TAG=v0.0.0-ci node .github/install-assets.cjs
(cd dist/releases && sha256sum -c *.sha256)
bash .github/test-bundles.sh
```

## Ports

| Service | Port | Exposure |
| --- | --- | --- |
| Nginx reverse proxy | 1833/TCP | HTTPS on LAN, loopback in development |
| Fastify API | 1831/TCP | Internal HTTPS |
| MediaMTX signaling | 8889/TCP | Internal, proxied under `/live/` |
| MediaMTX WebRTC | 8189/UDP | LAN, loopback in development |
| Mosquitto | 8883/TCP | TLS on LAN, internal in development |
| PostgreSQL | 5432/TCP | Internal |
| Sensor health | 1832/TCP | Loopback |
| Rspack | 8080/TCP | Development loopback only |
