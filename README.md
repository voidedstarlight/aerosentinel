# AeroSentinel

## Release images

| Image | Workspaces | TCP port |
| --- | --- | --- |
| `ghcr.io/voidedstarlight/aerosentinel-manager:dev` | Fastify manager and compiled React web app | 1831 |
| `ghcr.io/voidedstarlight/aerosentinel-sensor:dev` | FastAPI sensor node | 1832 |
| `ghcr.io/voidedstarlight/aerosentinel-ground:dev` | Ground-station FPV publisher | Outbound only |

Manager and ground releases publish Linux AMD64 images. Sensor releases
publish Linux AMD64 and ARM64 images. To build and load the same targets
locally, run the following from the repository root with Buildx and a
multi-platform image store.

```sh
for app in manager sensor ground; do
  platforms=linux/amd64
  if [ "$app" = sensor ]; then
    platforms=linux/amd64,linux/arm64
  fi
  docker buildx build --platform "$platforms" --load \
    -f "apps/$app/Dockerfile" -t "ghcr.io/voidedstarlight/aerosentinel-$app:dev" .
done
```

### GitHub Actions

Pull requests and pushes to main run CI. Pushing a new version tag runs CI,
publishes the selected images to GHCR, then creates a GitHub release with
the corresponding Bash installers. The workflow uses the
repository token with Packages write access for image publication and
Contents write access for release creation.
For existing packages grant this repository Actions write access to them.

| Pushed Git tag | Images |
| --- | --- |
| `v0.1.0` | manager, sensor, and ground |
| `manager-v0.1.1` | manager including web |
| `sensor-v0.1.1` | sensor |
| `ground-v0.1.1` | ground |

Full releases attach `install-manager.sh`, `install-sensor.sh`, and
`install-ground.sh`. An app-specific tag attaches the installer for the published app.
A suffix such as `-rc.1` creates a GitHub prerelease.

Stable releases publish the full version with and without the leading v,
a short commit tag (`sha-<12 hex digits>`), the minor line and `latest`.
Prereleases skip the minor and latest tags. Use explicit versions on devices.
To add a deployable service, add its app Dockerfile and workspace, include
its build inputs in the Docker context, register its name in
`.github/release.cjs`, update release tests and add a deployment directory.
The manager build uses platform-independent JS runtime dependencies. If a
native module is added, install runtime dependencies for each target platform.

Shared TypeScript definitions and compiler options live in `packages/types`
and `packages/tsconfig`. Run `npm run contracts` after changing the manager's
MQTT validators. Commit the generated schemas under `packages/contracts/mqtt`.
Sensor tests check the Python payloads against them.

### Install from a release

Use the Bash installers on Linux with Docker Compose 2.23.1+, OpenSSL,
curl, flock and standard Linux tools. The Pi also needs Python 3. For
private repositories install GitHub CLI and export `GH_TOKEN` with
repository read access. For private packages use `docker login ghcr.io`.

Run each script from its installation directory. If the script is the only
file, installation starts immediately. If anything else is present, including
hidden files, confirm with `y` or `yes`. Enter or EOF cancels. The installer
backs up configuration it replaces in a private `.previous.*` directory.
Keep that backup private because it can contain passwords and keys.

**Manager**

Download `install-manager.sh` from the release. Pass the LAN IP address or
DNS name used by the sensors and staff. Use a stable address.

```bash
bash install-manager.sh 192.168.1.100
```

The installer fetches the Compose file and the certificate generator from
the release commit and verifies their checksums. It issues different TLS
server certificates for Mosquitto and Fastify locally. Broker SANs include
`broker` and the supplied LAN address. The temporary CA signing key is
discarded. The server certificates last 825 days. The manager keeps
`certs/ca.crt` as the public trust anchor. Securely transfer this file from
the manager host to administrator workstations and trust it in the browser
before signing in at `https://192.168.1.100:1833` with the admin password
from `.env`. The installer preserves existing manager passwords and certificates
on upgrades. Changing the LAN name or renewing these certificates requires
reissuing them and redistributing the new public CA.

For a site-issued broker certificate, include the public PEM files
`deploy/manager/broker.crt` and `deploy/manager/broker-ca.crt` in the release
commit. Use a leaf signed directly by that CA with SANs for both `broker` and
the LAN address. On first install the script automatically downloads and
checks both files. Supply the matching private key on the manager host via
`BROKER_KEY=/secure/path/server.key` or `broker-certs/server.key`. Keep this
key outside Git. Releases without the public pair use local issuance.

**Sensor**

In **Edge nodes**, add the device ID, IP address and zone. Reserve `manager`
and `incident-manager` for the server. Choose **Generate enrollment token**
and run the displayed command on that Pi with its downloaded installer.

```bash
bash install-sensor.sh 192.168.1.100 'TOKEN_FROM_MANAGER'
```

Use the same LAN address that you used to install the manager. Tokens expire
after 15 minutes and can be redeemed once. A new token cancels the previous
one. Handle the entire command as a secret. Its public key pin authenticates
the initial CA download. The installer then verifies the HTTPS server and
exchanges the token for the device ID, zone, MQTT port and a random password.
The Pi stores the public CA in `certs/ca.crt` and credentials in `.env`.
Inspect `http://127.0.0.1:1832/health` locally for `mqtt_connected`.

Mosquitto Dynamic Security binds each MQTT username to its device ID and
client ID. Each sensor can publish its own events and heartbeat and subscribe
to its own acknowledgments. The manager provisions the broker account when
the token is redeemed. **Rotate credentials** disconnects the device now and
issues a replacement enrollment token. **Disable node** disconnects it and
cancels pending enrollment. Redeeming a fresh admin-issued token restores
access. After changing a zone, re-enroll the sensor to apply it. The dashboard
marks a heartbeat older than 90 seconds offline.

**Existing installations**

Run the manager installer in the existing deployment directory and confirm
the prompt. Preserve the database volume, broker volume and manager `.env`.
Back up these files and volumes before migration. The first server-only TLS
installation replaces the old client-certificate configuration. Enroll each
Pi using its existing device ID. Keep the original Compose project names so
the database and pending observations stay attached. If deployment fails
after writing the configuration, fix the reported issue and run
`docker compose -f docker-compose.yml up -d --wait`. If a token was consumed
during an interrupted installation, generate another one.

For manual builds, run `bash deploy/manager/mqtt-certs.sh deploy/manager HOST`
once with your LAN address. Grant UID 1883 read and directory access to
`broker-certs/` and UID 1000 access to `certs/`. Copy the manager environment
example to `.env` beside its Compose file. Set the image version and use
`openssl rand -hex 32` separately for each password. The broker initializes
its persistent security database from `MQTT_PASSWORD` on first startup.
Start with `docker compose up -d` from that directory.

### PostgreSQL recovery

The manager project reuses the `aerosentinel-manager_postgres` volume across
installation directories. PostgreSQL sets the role password during initial
database creation. If authentication fails after reinstalling, restore the
original `POSTGRES_PASSWORD` in `.env` from a trusted backup or `.previous.*`
and run `unset POSTGRES_PASSWORD` followed by `docker compose -f docker-compose.yml up -d`.

If the old password is unavailable, use the following from the installation
directory with the standard bundled PostgreSQL service. This sets the existing
role password to the current `.env` value using local socket access. Update
any additional clients using that role. Preserve the database volume.

```bash
unset POSTGRES_PASSWORD
docker compose -f docker-compose.yml stop manager
docker compose -f docker-compose.yml up -d postgres
docker compose -f docker-compose.yml exec -T postgres sh -ec '
  printf "%s\n%s\n" "$POSTGRES_PASSWORD" "$POSTGRES_PASSWORD" |
    psql -X -U aerosentinel -d aerosentinel -v ON_ERROR_STOP=1 -c "\password aerosentinel"
'
docker compose -f docker-compose.yml up -d --force-recreate --no-deps manager
docker compose -f docker-compose.yml logs --tail 20 manager
```

### Port inventory

| Service | Port | Exposure |
| --- | --- | --- |
| Nginx reverse proxy | 1833/TCP | HTTPS on LAN, loopback in local demo |
| Fastify website, API and enrollment | 1831/TCP | Internal HTTPS |
| MediaMTX signaling | 8889/TCP | Internal, proxied under `/live/` |
| MediaMTX WebRTC media | 8189/UDP | Staff and ground-station LAN, loopback in local demo |
| Mosquitto | 8883 | Server-side TLS on LAN, internal in local demo |
| PostgreSQL | 5432 | Internal |
| Sensor FastAPI | 1832 | Loopback on the Pi, internal in integrated demo |

The current mock deployment uses a single database owner and a shared
reviewer queue. Set up restricted database permissions, case assignments
and retention policies before operational use. Asset IDs remain pending
until a media archive verifies receipt.

### Live media

The Drone tab shows the ground feed and a View live button for each available
video source. Edge nodes shows individual source health. The Basler source
opens the first Basler USB device at startup using pypylon and captures at
15 fps. It sends a 960 × 600 H.264 preview while requested. The sensor container
needs read/write permission on the camera USB device for UID 1000. Restart
the sensor service after connecting a camera that was absent at startup.

Each viewer renews demand every 10 seconds. The manager sends a non-retained
QoS 1 message with type `stream` on the node's existing private `/acks` topic.
The node stops publishing within about 30 seconds of the last renewal.
Keep node and manager clocks synchronized. The sensor uses the MQTT hostname
for HTTPS on port 1833. Publishers and viewers also need UDP 8189 to the relay.

| Operation | Path | Access |
| --- | --- | --- |
| WHIP publish | `/live/<id>/whip` | Enrolled station, pilot publisher or source lease |
| Browser player | `/media/view/<id>/` | Staff session |
| WHEP playback | `/media/view/<id>/whep` | Staff session |

Source IDs on the relay are SHA-256 hex digests of `device_id/source_name`.
The manager returns the configured ground stream ID during enrollment.
The default `fpv` keeps existing station URLs working. If changing
`GROUND_STREAM_ID`, update existing stations' WHIP URLs too.
For manual deployments set `MEDIA_HOST` and `MEDIA_PUBLISH_PASSWORD`.

### Ground-station publisher

Deploy a manager release that includes ground enrollment. Sign in as an
administrator and open **Ground stations**. Enter a station ID and generate
an enrollment bundle. The bundle expires in 15 minutes and can be redeemed
once. Download `install-ground.sh` from a matching full or ground release and
run it in the ground station's deployment directory.

```sh
bash install-ground.sh 192.168.1.100
```

Paste the bundle at the prompt. The installer uses its server public-key
fingerprint to authenticate the CA download, then redeems the code over
verified HTTPS and stores the station's publishing credential in `.env`.
Use **Issue new bundle** to replace a credential on redemption and **Revoke access**
to block new publishing connections for that station. Stop any active stream
at the station when revoking it. Stations share the pilot `fpv` path, which
accepts one publisher at a time.

On a fresh install the
publisher stays stopped until launched. `VIDEO_DEVICE` defaults to `/dev/video6` and maps to
`/dev/video0` inside the container. If the device group differs from the
default GID of 44, set `VIDEO_GID` to the number reported by
`stat -c '%g' /dev/video6`. The adapter must support **1920×1080 at 30 fps**.
If that mode requires a specific input format, such as MJPEG, set
`VIDEO_INPUT_FORMAT=mjpeg` after checking `v4l2-ctl --list-formats-ext`.

Run `docker compose up -d ground` to keep the ground station online in idle mode.
Automatic flight gating is pending. For a supervised bench test, set
`FPV_PUBLISH_ENABLED=true` in `.env` and recreate the service with
`docker compose up -d ground`. Set it back to `false` and recreate to resume idle mode.
Signed-in staff can watch the feed in the **Drone** tab. FFmpeg captures and encodes H.264,
and Python publishes the encoded video to MediaMTX over WHIP. On shutdown the
publisher stops capture and closes the WHIP session.

For automatic streaming, have a ground-station supervisor start the publisher
on fresh airborne confirmation and stop it immediately on confirmed landing. Expire permission to publish when flight
state becomes stale. Keep flight state separate from feed state. Report the
mission ID, stream generation, sequence, timestamp, and reason with each status
update. Use relay readiness and capture health to distinguish **Starting**,
**Live**, **Interrupted**, and **Off**. Show a stale feed when receiver status
indicates radio loss even if the capture device continues sending frames.
The ground station connects to `/api/ground/socket` over WSS with its enrolled
publishing credentials. It sends its current state on reconnect, whenever it
changes, and as a heartbeat. The manager drops reports from connections that
stop reporting. Signed-in browsers receive dashboard snapshots over
`/api/dashboard/socket` when incidents, device data, or feed state changes.
**Publishing** reports that the ground station established its WebRTC
connection. The embedded viewer shows whether it can play the stream.

## Incident manager and web app

**Local stack (`deploy/local/compose.yaml`)**

Run this Bash snippet from the repository root on first launch. If `.env`
already exists, add only missing passwords. PostgreSQL initializes its
password once and the manager creates the first administrator only once.

```bash
(
  set -eC
  umask 077
  db=$(openssl rand -hex 32)
  admin=$(openssl rand -hex 32)
  printf 'POSTGRES_PASSWORD=%s\nADMIN_PASSWORD=%s\n' "$db" "$admin" > .env
)
```

Start the stack with Docker Compose v2.

```sh
docker compose --env-file .env -f deploy/local/compose.yaml up --build -d
```

Visit [the manager](https://127.0.0.1:1833) and sign in as `admin` with the
generated `ADMIN_PASSWORD`. The demo includes PostgreSQL, Mosquitto with
local demo credentials and server certificates, and the mock sensor. It uses separate
volumes from the deployment and standalone sensor demo.

1. In **Edge nodes**, add device `pi07`, zone `east-yard`, and a test IP such
   as `192.0.2.7`. Use **Edit** to update an IPv4 or IPv6 address or zone.
   The address is inventory data. The node publishes through the broker and
   the registry does not change Pi network settings.
2. Open **Incidents**. The mock source samples every 30 seconds. Unregistered
   observations stay on the sensor until retried. The latest 100 cases refresh
   every five seconds. Each distinct event creates a case. Reviews record the
   user, time, status and note. Closing a case prevents further edits.
3. Use **Staff** to create individual reviewer accounts. All reviewers share
   the case queue and can see the node list. Only admins can register nodes
   and create accounts. Passwords require at least 12 characters and at most
   72 bytes. PostgreSQL pgcrypto handles password verification. Session tokens
   expire after eight hours and only their digests are stored.
4. To test replay and asset references after registering pi07, run the following
   command. It adds a synthetic case to the demo. Stop the stack with the second
   command. Named volumes persist.

```sh
docker compose --env-file .env -f deploy/local/compose.yaml exec -T manager node < apps/manager/tests/integration.cjs
docker compose --env-file .env -f deploy/local/compose.yaml down
```

### Local build

Use Node 22.12+ and npm from the repository root.

```sh
npm ci
npm run build
```

TypeScript compiles `apps/manager` into `dist/manager`. Rspack builds `apps/web`
into `dist/manager/public`, served by `@fastify/static`. For `npm start`, export
`PGHOST`, `PGUSER`, `PGPASSWORD`, `PGDATABASE`, `ADMIN_PASSWORD`, `MQTT_HOST`, `MQTT_PASSWORD`
and `CERT_DIR` in the shell. Use PostgreSQL with pgcrypto available.
Run `npm run setup` then `npm test` for manager type checking and sensor tests.

## Standalone sensor

The npm workspace in `apps/sensor` runs the fixed campus sensor node.
It publishes synthetic surface temperatures and health over MQTT 5 with server-side
TLS. It has no camera access, media uploads or flight controls. Keep these
events on a test broker or in a test environment.

### Run a demo on the Pi

Use a 64-bit Raspberry Pi OS or Ubuntu installation with Docker Engine and
the Compose plugin. Run from the repository root with npm using `npm run demo`,
or use Docker alone from the repository root as shown below.

```sh
export COMPOSE_FILE=deploy/local/sensor.yaml
docker compose up --build -d
docker compose ps
curl http://127.0.0.1:1832/health
```

The demo starts a private Mosquitto broker and generates a server certificate.
The bundled mock thermal source raises an over-temperature alert at startup
and every 30 seconds with a reading of 76 °C.
The API binds to host loopback and the broker has no published host port.

Watch for the next automatic sample with the command below.

```sh
docker compose exec broker mosquitto_sub -h broker -p 8883 -V mqttv5 -q 1 \
  --cafile /server/ca.crt -u manager -P demo-manager \
  -t 'aerosentinel/sensors/pi07/#' -v
```

The demo has no incident manager. To simulate acceptance, replace EVENT_ID
with the ID from a received event and run this command after stopping the
subscriber with Ctrl+C.

```sh
docker compose exec broker mosquitto_pub -h broker -p 8883 -V mqttv5 -q 1 \
  --cafile /server/ca.crt -u manager -P demo-manager \
  -t aerosentinel/sensors/pi07/acks \
  -m '{"device_id":"pi07","event_id":"EVENT_ID","status":"accepted"}'
curl http://127.0.0.1:1832/health
docker compose down
unset COMPOSE_FILE
```

Alternatively stop with `npm run demo:down` from the root. Volumes persist.
Run down and up again to regenerate expiring demo certificates within a day
of expiry. Monitor disk usage during long runs. Unacknowledged events accumulate
and retry indefinitely, including when the demo is running unattended.

### Delivery contract

- At startup the node discovers modules in `apps/sensor/src/sources` and
  starts each concrete Source subclass whose `is_installed()` check succeeds. Each source receives
  a `raise_incident` callback in its async `run` function. The callback
  assigns an event ID and UTC timestamp and commits the observation to SQLite.
  The bundled thermal source marks its observations with `mock: true`.
- `aerosentinel/sensors/<device_id>/events` carries non-retained QoS 1 JSON.
  The receiver should record receipt time, validate the device and zone,
  and deduplicate on device ID and event ID. After a broker PUBACK the
  sensor waits five minutes before retrying the same event.
- The proposed application acknowledgment uses the sibling `/acks` topic
  and JSON shown above. Only the incident manager should publish non-retained
  acceptance messages after durable ingestion, including for known duplicates.
  A matching acceptance deletes the local row.
- The sibling `/health` topic gets a heartbeat every 30 seconds while connected.
  Track its age on the server. Local `GET /health` reports connectivity and
  pending count even during an outage. Docker checks local API availability.

### Development

From the repository root on Linux with npm and Python 3.11+ with venv, run
`npm ci`, `npm run setup`, then `npm test`. Tests use temporary databases and
need no broker. For a host process, export the broker settings in your shell,
provide the public CA and MQTT_PASSWORD, and run `npm run sensor`. Compose reads the
`.env` file automatically. The host process reads exported variables only.
