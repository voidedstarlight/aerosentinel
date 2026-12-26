import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocketServer } from "ws";
import { broadcast, watch, revoke } from "../../manager/src/notifications.ts";
import { onNotice, subscribe } from "../src/updates.ts";

test("live lists share one socket and resync after connection loss", async (t) => {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0, path: "/api/updates/socket" });
  await once(server, "listening");
  globalThis.window = globalThis;
  globalThis.location = new URL("http://127.0.0.1:" + server.address().port);
  let connections = 0;
  server.on("connection", socket => {
    connections++;
    watch(socket, { session: "test", username: "reviewer" }, new Date(Date.now() + 60000));
  });
  const messages = [];
  let incidents = 0, sensors = 0;
  const stop = onNotice((message, incidentId) => messages.push([message, incidentId]));
  const unsubscribe = subscribe("incidents", () => incidents++);
  const remove = subscribe("sensors", () => sensors++);
  t.after(() => {
    stop();
    unsubscribe();
    remove();
    for (const client of server.clients) client.terminate();
    server.close();
    delete globalThis.window;
    delete globalThis.location;
  });
  async function until(predicate) {
    for (let i = 0; i < 300 && !predicate(); i++) await delay(10);
    assert.ok(predicate());
  }
  await until(() => sensors === 1 && incidents === 1);
  broadcast("heartbeat");
  broadcast("sensors");
  broadcast("incidents", "New incident #87", 87);
  await until(() => messages.length === 1);
  assert.deepEqual([connections, incidents, sensors], [1, 2, 3]);
  assert.deepEqual(messages, [["New incident #87", 87]]);
  for (const client of server.clients) client.terminate();
  await until(() => incidents === 3); // Offline REST fallback
  await until(() => connections === 2 && incidents === 4);
  remove();
  broadcast("inventory", "Sensor removed");
  await until(() => incidents === 5);
  assert.equal(sensors, 5);
  broadcast("incidents", "Incident #87 updated", 87);
  await until(() => incidents === 6);
  assert.deepEqual(messages.slice(1), [
    ["Sensor removed", undefined],
    ["Incident #87 updated", 87],
  ]);
  const closed = once([...server.clients][0], "close");
  revoke("session", "test");
  assert.equal((await closed)[0], 1008);
});
