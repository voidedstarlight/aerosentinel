const test = require("node:test");
const assert = require("node:assert/strict");
const plan = require("./release.cjs");
test("full release includes all images", () => {
  assert.deepEqual(plan("v0.1.0", false), {
    apps: ["manager", "sensor", "ground", "companion"],
    version: "0.1.0",
    minor: "0.1",
    stable: true,
  });
});
test("scoped releases and prereleases", () => {
  assert.deepEqual(plan("sensor-v1.0.2").apps, ["sensor"]);
  assert.deepEqual(plan("manager-v2.3.4").apps, ["manager"]);
  assert.deepEqual(plan("ground-v2.3.4").apps, ["ground"]);
  assert.deepEqual(plan("companion-v2.3.4").apps, ["companion"]);
  assert.equal(plan("v1.2.3-rc.1").stable, false);
  assert.equal(plan("v1.2.3", true).stable, false);
  assert.throws(() => plan("other-v1.2.3"));
  assert.throws(() => plan("v1.0"));
});
test("image inputs include shared code and exclude deployment templates", () => {
  const paths = require("./previous-image.cjs");
  assert.ok(paths("companion").includes("apps/companion"));
  for (const app of ["companion", "ground", "sensor"]) assert.ok(paths(app).includes("packages/telemetry"));
  assert.ok(!paths("companion").includes("packages/media"));
  for (const app of ["sensor", "ground", "manager"]) {
    assert.ok(paths(app).includes("apps/" + app));
    assert.ok(!paths(app).some((path) => path.startsWith("deploy")));
    assert.ok(
      paths(app).includes(app === "manager" ? "apps/web" : "packages/media"),
    );
  }
});

test("deployment-only revisions reuse images and frontend changes invalidate only manager", (t) => {
  const fs = require("node:fs");
  const { execFileSync } = require("node:child_process");
  const cwd = fs.mkdtempSync(
    require("node:os").tmpdir() + "/aerosentinel-test-",
  );
  t.after(() => fs.rmSync(cwd, { recursive: true }));
  const git = (...args) => execFileSync("git", args, { cwd });
  const previous = (app) =>
    execFileSync(process.execPath, [require.resolve("./previous-image.cjs")], {
      cwd,
      encoding: "utf8",
      env: { ...process.env, APP: app, VERSION: "1.1.0" },
    }).trim();
  function commit(path) {
    fs.mkdirSync(require("node:path").dirname(cwd + "/" + path), {
      recursive: true,
    });
    fs.writeFileSync(cwd + "/" + path, "test");
    git("add", ".");
    git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "-m",
      path,
    );
  }
  git("init", "-q");
  git("config", "core.hooksPath", "/dev/null");
  git("config", "commit.gpgsign", "false");
  git("config", "tag.gpgsign", "false");
  commit("README.md");
  git("tag", "v1.0.0");
  commit("deploy/manager/compose.yaml");
  assert.equal(previous("manager"), "v1.0.0");
  commit("apps/web/src/main.tsx");
  assert.equal(previous("manager"), "");
  assert.equal(previous("sensor"), "v1.0.0");
  commit("packages/media/whip.py");
  assert.equal(previous("sensor"), "");
  assert.equal(previous("ground"), "");
});
