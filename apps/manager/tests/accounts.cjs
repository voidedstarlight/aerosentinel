// Run via stdin inside a disposable local manager container with its demo database.
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { db } = require("./dist/manager/store");
const base = "https://localhost:1831/api/";
function client() {
  let cookie = "";
  return async (path, method = "GET", data, status = 200) => {
    const response = await fetch(base + path, {
      method,
      headers: {
        cookie,
        "X-Aerosentinel": "1",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(data),
    });
    assert.equal(response.status, status, path);
    if (response.headers.has("set-cookie"))
      cookie = response.headers.get("set-cookie").split(";")[0];
    return response.json();
  };
}
async function test() {
  const root = client();
  await root("login", "POST", {
    username: process.env.ADMIN_USER || "Administrator",
    password: process.env.ADMIN_PASSWORD,
  });
  for (const role of ["maintenance", "reviewer"]) {
    const request = client();
    const account = { username: randomUUID(), role, password: randomUUID() };
    await root("users", "POST", account);
    try {
      await request("login", "POST", account);
      const original = await request("campus-context");
      const update = { context: account.username + "\nWest gate" };
      try {
        await request("campus-context", "PUT", update, role === "reviewer" ? 403 : 200);
        assert.deepEqual(await root("campus-context"), role === "reviewer" ? original : update);
      } finally {
        await root("campus-context", "PUT", original);
      }
      const rows = await request("users");
      assert.ok(rows.length);
      for (const row of rows) {
        assert.equal("last_login" in row, role === "maintenance");
        assert.ok(!("password_hash" in row));
      }
      await request("users", "POST", account, 403);
      await request(
        "users/" + account.username,
        "PATCH",
        { role: "administrator" },
        403,
      );
      await request("ground-stations/test/revoke", "POST", {}, 403);
      await request("nodes", "PUT", {}, role === "reviewer" ? 403 : 400);
      await request(
        "incidents/2147483647",
        "POST",
        { status: "Closed", note: "test" },
        role === "reviewer" ? 403 : 409,
      );
      await root("users/" + account.username, "PATCH", { role: "reviewer" });
      await request("session", "GET", undefined, 401);
    } finally {
      await db.query("DELETE FROM users WHERE username=$1", [account.username]);
    }
  }
  await root("logout", "POST", {});
  console.log("Account permissions passed");
}
test().finally(() => db.end());
