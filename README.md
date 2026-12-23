# AeroSentinel

The npm workspace in `apps/sensor` runs a FastAPI mock of a fixed campus sensor.
It publishes synthetic surface temperatures and health over MQTT 5 with mutual
TLS. It has no camera access, media uploads or flight controls. Keep these
events on a test broker or in a test environment.

## Run a demo on the Pi

Use a 64-bit Raspberry Pi OS or Ubuntu installation with Docker Engine and
the Compose plugin. Run from the repository root with npm using `npm run demo`,
or use Docker alone from `apps/sensor` as shown below.

```sh
cd apps/sensor
export COMPOSE_FILE=compose.yaml:compose.demo.yaml
docker compose up --build -d
docker compose ps
curl http://127.0.0.1:8000/health
curl -X POST http://127.0.0.1:8000/events
curl -H 'Content-Type: application/json' -d '{"value":68.2}' http://127.0.0.1:8000/events
```

The demo starts a private Mosquitto broker and generates 30-day certificates
for the broker and pi07. It publishes a 72.4 °C reading at startup and every
60 seconds. Set `MOCK_INTERVAL_SECONDS=0` before launching for manual triggers
only. Visit [FastAPI docs](http://127.0.0.1:8000/docs) locally on the Pi.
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
curl http://127.0.0.1:8000/health
docker compose down
unset COMPOSE_FILE
```

Alternatively stop with `npm run demo:down` from the root. Volumes persist.
Run down and up again to regenerate expiring demo certificates within a day
of expiry. Monitor disk usage during long runs. Unacknowledged events accumulate
and retry indefinitely, including when the demo is running unattended.

## Connect the Pi to an existing test broker

Use only `compose.yaml` from `apps/sensor`. Supply the trusted CA as
`certs/ca.crt`, the device certificate chain as `certs/client.crt` and its
private key as `certs/client.key`. Allow container UID 1000 to read them.
Keep the key private. Configure the broker to authenticate the certificate
as the device ID and restrict access as in the pi07 section of `demo/acl`.
Use the broker DNS name covered by its certificate.

Create `apps/sensor/.env` with site-specific values such as these.

```dotenv
MQTT_HOST=mqtt.test.example
MQTT_PORT=8883
DEVICE_ID=pi07
ZONE_ID=east-yard
MOCK_INTERVAL_SECONDS=60
```

Run `docker compose -f compose.yaml up --build -d`. This uses a separate
data volume from the demo. Run one worker per device and keep its ID stable.
The zone identifies the observed area. The service restarts unless stopped.

## Delivery contract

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

## Development

From the repository root on Linux with npm and Python 3.11+ with venv, run
`npm ci`, `npm run setup`, then `npm test`. Tests use temporary databases and
need no broker. For a host process, export the broker settings in your shell,
provide the same certificates, and run `npm run sensor`. Compose reads the
`.env` file automatically. The host process reads exported variables only.
