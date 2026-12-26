// Run through stdin in the manager container against the isolated demo stack.
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { db, ingest } = require("./dist/manager/store");
const topic = "aerosentinel/sensors/pi07/events";
async function test() {
  const event = {
    schema_version: 2,
    device_id: "pi07",
    zone_id: "east-yard",
    event_id: randomUUID(),
    observed_at: new Date().toISOString(),
    source_id: "purethermal",
    source_type: "thermal",
    type: "thermal.temperature_anomaly",
    data: {
      temperature_c: 72.4, background_c: 20, delta_c: 52.4, threshold_c: 3,
      bounding_boxes: [{ x: 0, y: 0, width: 0.25, height: 0.5 }],
    },
    rule_revision: "thermal-3",
    mock: true,
    asset_ids: ["A01", "A02"],
  };
  const receive = (changes = {}) =>
    ingest(topic, Buffer.from(JSON.stringify({ ...event, ...changes })));
  await assert.rejects(receive({ device_id: "pi08" }));
  await assert.rejects(receive({ zone_id: "wrong" }));
  await assert.rejects(receive({ data: { ...event.data, temperature_c: -300 } }));
  const ack = await receive();
  assert.equal(ack.status, "accepted");
  assert.deepEqual(await receive(), ack);
  await assert.rejects(receive({ rule_revision: "different" }));
  const { rows } = await db.query(
    "SELECT i.id,a.asset_id,a.state FROM incidents i JOIN assets a ON a.incident_id=i.id WHERE i.event_id=$1 ORDER BY a.asset_id",
    [event.event_id],
  );
  assert.equal(rows.length, 2);
  assert.equal(rows[0].id, rows[1].id);
  assert.deepEqual(
    rows.map((r) => r.asset_id),
    event.asset_ids,
  );
  assert.ok(rows.every((r) => r.state === "Pending"));
  const timeline = await db.query("SELECT type FROM incident_events WHERE incident_id=$1", [rows[0].id]);
  assert.deepEqual(timeline.rows, [{type:"incident.raised"}]);
  console.log("Passed validation, replay, conflicting event and asset checks");
}
test().finally(() => db.end());
