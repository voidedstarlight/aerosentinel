const test = require("node:test");
const assert = require("node:assert/strict");
const { DroneMetrics, latency } = require("../../../dist/manager/droneMetrics.js");

test("one-way delays use all three clocks and omit negative intervals", () => {
  const sample = { sent_at_ms: 100, ground_at_ms: 223 };
  assert.deepEqual(latency(sample, 224), { radio_ms: 123, uplink_ms: 1, total_ms: 124 });
  assert.deepEqual(latency(sample, 220), { radio_ms: 123, uplink_ms: null, total_ms: 120 });
  assert.deepEqual(latency(sample, 99), { radio_ms: 123, uplink_ms: null, total_ms: null });
});

test("repeated companion samples retain their first arrival and expire independently", () => {
  const metrics = new DroneMetrics();
  metrics.connect("A");
  const now = Date.now();
  const air = { sent_at_ms: now - 31000, ground_at_ms: now - 30010 };
  metrics.record(undefined, air, now - 30000);
  metrics.record({ cpu_count: 4 }, air, now);
  assert.equal(metrics.current("companion"), null);
  assert.equal(metrics.current("ground").cpu_count, 4);
  assert.deepEqual(metrics.history("companion").samples.map(s => s.total_ms), [1000]);
  assert.deepEqual(metrics.history("ground", now).samples, []);
  metrics.connect("B");
  assert.equal(metrics.history("ground", now).reset, true);
  assert.deepEqual(metrics.history("companion").samples, []);
});

test("history is bounded even when reports arrive faster than expected", () => {
  const metrics = new DroneMetrics();
  const now = Date.now();
  for (let i = 730; i > 0; i--) metrics.record({}, undefined, now - i);
  assert.equal(metrics.history("ground").samples.length, 720);
  assert.equal(metrics.history("ground", now - 3).samples.length, 2);
});

test("ground-only metrics retain temperature and report clock skew as missing latency", () => {
  const metrics = new DroneMetrics();
  const now = Date.now();
  metrics.record({ sampled_ms: now - 25, temperature_c: 46 }, undefined, now - 5);
  metrics.record({ sampled_ms: now + 25, temperature_c: null }, undefined, now);
  assert.deepEqual(metrics.history("ground").samples.map(s => [s.temperature_c, s.uplink_ms]),
    [[46, 20], [null, null]]);
});
