// Run via stdin in a disposable manager container with NODE_EXTRA_CA_CERTS=/certs/ca.crt.
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const WebSocket = require("ws");
const base = "https://manager:1831";
let cookie = "";

async function post(path, data, expected = 200) {
  const response = await fetch(base + "/api/" + path, {
    method: "POST",
    headers: {
      cookie,
      "Content-Type": "application/json",
      "X-Aerosentinel": "1",
    },
    body: JSON.stringify(data),
  });
  assert.equal(response.status, expected, path);
  if (response.headers.has("set-cookie"))
    cookie = response.headers.get("set-cookie").split(";")[0];
  return response.json();
}

async function enroll(station_id) {
  const issue = () => post("ground-stations", { station_id });
  const redeem = (bundle, status) =>
    post("ground-enroll", { token: bundle.split(".")[1] }, status);
  const first = await issue();
  const second = await issue();
  await redeem(first.bundle, 403);
  const credentials = await redeem(second.bundle, 200);
  await redeem(second.bundle, 403);
  assert.equal(credentials.username, "station-" + station_id);
  return credentials;
}

function connect({ username, password }) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket("wss://manager:1831/api/ground/socket", {
      auth: username + ":" + password,
      handshakeTimeout: 5000,
    });
    socket.on("error", reject);
    socket.once("open", () => resolve(socket));
    socket.once("unexpected-response", (_, response) => {
      response.resume();
      resolve(response.statusCode);
    });
  });
}

async function test() {
  await post("login", {
    username: process.env.ADMIN_USER || "Administrator",
    password: process.env.ADMIN_PASSWORD,
  });
  const ids = [randomUUID(), randomUUID()];
  try {
    const credentials = await Promise.all(ids.map(enroll));
    const connections = await Promise.all(credentials.map(connect));
    const winner = connections.findIndex(
      (result) => result instanceof WebSocket,
    );
    assert.notEqual(winner, -1);
    const other = 1 - winner;
    assert.equal(connections[other], 409);
    const active = connections[winner];
    assert.equal(await connect(credentials[winner]), 409);
    const viewer = randomUUID();
    await post("drone/stream", { viewer, fps: 30 }, 400);
    for (const fps of [0.2, 8, 2]) {
      const control = new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(Error("Missing FPV rate")), 3000);
        active.once("message", (data) => {
          clearTimeout(timeout);
          resolve(JSON.parse(data));
        });
      });
      const lease = await post("drone/stream", { viewer, fps });
      assert.equal(lease.fps, fps);
      assert.deepEqual(await control, { fps });
    }
    const slower = await post("drone/stream", { viewer: randomUUID(), fps: 0.2 });
    assert.equal(slower.fps, 2);
    const closed = new Promise((resolve) => active.once("close", resolve));
    active.close();
    await closed;
    const next = await connect(credentials[other]);
    assert.ok(next instanceof WebSocket);
    const revoked = new Promise((resolve) => next.once("close", resolve));
    await post("ground-stations/" + ids[other] + "/revoke", {});
    assert.equal(await revoked, 1008);
    assert.equal(await connect(credentials[other]), 401);
    console.log("Ground registration and exclusive connection passed");
  } finally {
    for (const id of ids) await post("ground-stations/" + id + "/revoke", {});
    await post("logout", {});
  }
}
test().catch((err) => {
  console.error(err);
  process.exit(1);
});
