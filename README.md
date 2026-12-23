# AeroSentinel

## Release images

| Image | Workspaces | TCP port |
| --- | --- | --- |
| `ghcr.io/voidedstarlight/aerosentinel-manager:dev` | Fastify manager and compiled React web app | 1833 |
| `ghcr.io/voidedstarlight/aerosentinel-sensor:dev` | FastAPI mock sensor | 1832 |

Both images support Linux AMD64 and ARM64. A local tag does not publish an
image. To build the current source from the repository root with Buildx
and a multi-platform image store, run

```sh
for app in manager sensor; do
  docker buildx build --platform linux/amd64,linux/arm64 --load \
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
| `v0.1.0` | manager and sensor |
| `manager-v0.1.1` | manager including web |
| `sensor-v0.1.1` | sensor |

Full releases attach `install-manager.sh` and `install-sensor.sh`. An app-specific
tag attaches the installer for the published app.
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

Download the installer to a directory outside the intended installation
directory. Run it with Bash on Linux with Docker Compose 2.23.1+, curl,
OpenSSL, and standard Linux utilities. Each installer requires an empty
directory, including hidden files. For private repositories authenticate
GitHub CLI and export `GH_TOKEN` with repository read access. For private
images use `docker login ghcr.io` with package read access.

Provision certificates once using the MQTT instructions below. The first
argument is the certificate root, either an absolute local path or an SSH
source with an absolute path. Verify the SSH host key in advance. The manager
pulls `broker-certs/{ca.crt,server.crt,server.key}` and
`certs/{ca.crt,client.crt,client.key}`. Each Pi pulls only the three client
files in `sensors/<DEVICE_ID>/`. Publish these files to private staging
storage with access restricted per device. Keep the CA signing key offline.

On the campus server:

```bash
mkdir manager && cd manager
bash ~/Downloads/install-manager.sh deploy@provision.example:/srv/mqtt
```

On the Pi, supply the broker LAN hostname matching the server certificate,
the device ID and the observation zone:

```bash
mkdir sensor && cd sensor
bash ~/Downloads/install-sensor.sh pi07@provision.example:/srv/mqtt mqtt.campus.example pi07 east-yard
```

The scripts fetch the Compose definition at the release commit, verify
its SHA-256 checksum, pin the app image in `docker-compose.yml`, write
a private `.env`, verify certificates, pull images and start services.
The manager generates independent random PostgreSQL and admin passwords.
Read `ADMIN_PASSWORD` in its `.env` to sign in as `admin` over HTTPS.
Register the device ID and zone in Edge nodes. Check the sensor's
`http://127.0.0.1:1832/health` for `mqtt_connected`. If startup fails after
installation, correct the configuration and run `docker compose up -d --wait`
in place. Use the manual deployment instructions for upgrades.

### Manual deployment

Copy `deploy/manager` to the campus server and `deploy/sensor` to each Pi.
Run the matching Bash snippet in the copied directory on first setup.
Each snippet creates a private `.env` and refuses to overwrite an existing one.
Keep the database password stable across upgrades.

**Campus server (`deploy/manager/compose.yaml`)**

Generate separate database and administrator passwords, then edit `.env`
to set `MANAGER_VERSION`. Docker Compose 2.23.1+ runs the manager, PostgreSQL
and Mosquitto together. The manager connects to `broker:8883` internally.
The server's `MQTT_PORT` sets the published TCP port for the Pis (default 8883).

```bash
(
  set -eC
  umask 077
  db=$(openssl rand -hex 32)
  admin=$(openssl rand -hex 32)
  sed -e "s/^POSTGRES_PASSWORD=.*/POSTGRES_PASSWORD=$db/" \
      -e "s/^ADMIN_PASSWORD=.*/ADMIN_PASSWORD=$admin/" .env.example > .env
)
```

**Sensor (`deploy/sensor/compose.yaml`)**

The sensor authenticates to MQTT with a client certificate and needs no
password. Create its environment file, then set `SENSOR_VERSION`, `MQTT_HOST`,
`DEVICE_ID` and `ZONE_ID` for this Pi. Set `MQTT_HOST` to the campus server's
LAN DNS name or IP address and `MQTT_PORT` to the published broker port.

```bash
(umask 077; set -C; cat .env.example > .env)
```

**MQTT certificates**

Use a dedicated MQTT certificate authority. Install the following files
relative to each Compose file. Keep private keys readable only by the service
account and keep the CA signing key off the hosts.

| Host | Directory | Files and identity |
| --- | --- | --- |
| Campus server | `broker-certs/` | `ca.crt`, `server.crt`, `server.key` readable by UID 1883. Include both `DNS:broker` and the LAN DNS name or IP used by sensors in the certificate SANs. |
| Campus server | `certs/` | `ca.crt`, `client.crt`, `client.key` readable by UID 1000. Use client certificate CN `manager`. |
| Each Pi | `certs/` | `ca.crt`, `client.crt`, `client.key` readable by UID 1000. Use a unique client certificate with CN equal to `DEVICE_ID`. |

Mosquitto uses the client certificate CN for topic permissions. Reserve
`manager` for the incident manager. Sensors publish events and health and
receive acknowledgments under their own device ID. Register each device
and zone in the manager. The broker stores persistent data in `mqtt-data`.

If both services report missing `ca.crt`, check the host paths beside the
Compose file. Docker can create empty directories for missing bind mounts.
For an existing deployment restore the files above from the original CA
and device backups. Replacing the CA requires reprovisioning every client.

For a fresh installation, run the repository helper on a trusted CA workstation
with Bash and OpenSSL. Replace the example with the exact DNS name used by
the Pis, or use `IP:192.0.2.10` for an IP address. From the repository root:

```bash
bash deploy/manager/mqtt-certs.sh "$HOME/aerosentinel-ca" init DNS:mqtt.campus.example
bash deploy/manager/mqtt-certs.sh "$HOME/aerosentinel-ca" sensor pi07
```

Repeat the second command for each unique device ID. The helper refuses
to overwrite existing directories. Protect the CA directory and back it up
securely. The CA key is unencrypted. Leaf certificates expire after 365 days.

Securely transfer only the generated `broker-certs/` and `certs/` directories
to a private staging directory on the server. From the directory containing
the manager Compose file, install the files for standard Linux Docker:

```bash
stage="$HOME/mqtt-staging"
sudo install -d -m 700 -o 1883 broker-certs
sudo install -m 600 -o 1883 "$stage"/broker-certs/{ca.crt,server.crt,server.key} broker-certs/
sudo install -d -m 700 -o 1000 certs
sudo install -m 600 -o 1000 "$stage"/certs/{ca.crt,client.crt,client.key} certs/
```

Transfer each Pi's `sensors/<DEVICE_ID>/` certificate files to that Pi's
`certs/` directory using the same UID 1000 permissions. Keep `ca.key` on the
CA workstation. Recreate the containers after restoring or replacing files
with `docker compose up -d --force-recreate broker manager` on the server.

**Start each deployment**

Sign in with
`docker login ghcr.io` using package read access for private images.

```sh
docker compose pull
docker compose up -d
```

For upgrades or rollback, update the version and repeat after checking
database compatibility. Back up PostgreSQL before upgrades. For locally
loaded images use `docker compose up --pull never -d` with PostgreSQL
already available. Deployment Compose files need no source checkout.
When migrating existing installations, move the old environment files and
certificates with each deployment and retain the Compose project names to
reuse named volumes.

### Port inventory

These ports apply to builds from the current source. The original `v0.1.0` images use the previous ports. Rebuild both images and update the Compose version settings together.

All ports use TCP. The standalone Pi and sensor demo publish HTTP on
`127.0.0.1:1832`. The server and integrated demo publish HTTP on
`127.0.0.1:1833` for both API and website. The integrated demo keeps the
sensor's port 1832 internal. There is no separate frontend listener.
PostgreSQL listens internally on 5432. The campus server publishes MQTT
over mutual TLS on 8883 by default. Allow this port from the sensor LAN.
The local demo keeps its broker internal.
Terminate HTTPS at a reverse proxy for LAN access and enable secure cookies.
For direct loopback HTTP testing set `SECURE_COOKIE=false`.

The current mock deployment uses a single database owner and a shared
reviewer queue. Set up restricted database permissions, case assignments
and retention policies before operational use. Asset IDs remain pending
until a media archive verifies receipt.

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

Visit [the manager](http://127.0.0.1:1833) and sign in as `admin` with the
generated `ADMIN_PASSWORD`. The demo includes PostgreSQL, Mosquitto with
temporary mutual TLS certificates, and the mock sensor. It uses separate
volumes from the deployment and standalone sensor demo.

1. In **Edge nodes**, add device `pi07`, zone `east-yard`, and a test IP such
   as `192.0.2.7`. Use **Edit** to update an IPv4 or IPv6 address or zone.
   The address is inventory data. The node publishes through the broker and
   the registry does not change Pi network settings.
2. Open **Incidents**. The mock sensor samples every 30 seconds. Unregistered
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
`PGHOST`, `PGUSER`, `PGPASSWORD`, `PGDATABASE`, `ADMIN_PASSWORD`, `MQTT_HOST`
and `CERT_DIR` in the shell. Use PostgreSQL with pgcrypto available.
Run `npm run setup` then `npm test` for manager type checking and sensor tests.

## Standalone sensor

The npm workspace in `apps/sensor` runs a FastAPI mock of a fixed campus sensor.
It publishes synthetic surface temperatures and health over MQTT 5 with mutual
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
curl -X POST http://127.0.0.1:1832/events
curl -H 'Content-Type: application/json' -d '{"value":68.2}' http://127.0.0.1:1832/events
```

The demo starts a private Mosquitto broker and generates 30-day certificates
for the broker and pi07. It publishes a 72.4 °C reading at startup and every
60 seconds. Set `MOCK_INTERVAL_SECONDS=0` before launching for manual triggers
only. Visit [FastAPI docs](http://127.0.0.1:1832/docs) locally on the Pi.
The API binds to host loopback and the broker has no published host port.

Watch the next MQTT messages from the same shell. Trigger another reading
from a second terminal or wait for the next automatic sample.

```sh
docker compose exec broker mosquitto_sub -h broker -p 8883 -V mqttv5 -q 1 \
  --cafile /server/ca.crt --cert /server/client.crt --key /server/client.key \
  -t 'aerosentinel/sensors/pi07/#' -v
```

The demo has no incident manager. To simulate acceptance, replace EVENT_ID
with the ID from a received event and run this command after stopping the
subscriber with Ctrl+C.

```sh
docker compose exec broker mosquitto_pub -h broker -p 8883 -V mqttv5 -q 1 \
  --cafile /server/ca.crt --cert /server/client.crt --key /server/client.key \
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

- `POST /events` accepts an optional JSON body with a Celsius value. HTTP 202
  means SQLite committed the event. It returns the queued payload, including
  a UUID, UTC measurement time and the version 1 fields from the design.
  The extra `mock: true` flag marks synthetic data. Clock and calibration
  quality are simulated. The asset list stays empty.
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
provide the same certificates, and run `npm run sensor`. Compose reads the
`.env` file automatically. The host process reads exported variables only.
