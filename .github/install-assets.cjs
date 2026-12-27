const fs = require("node:fs");
const { execFileSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const plan = require("./release.cjs");
const { RELEASE_TAG: tag, GITHUB_REPOSITORY: repository } = process.env;
if (!/^[\w.-]+\/[\w.-]+$/.test(repository))
  throw Error("Expected repository owner/name");
const release = plan(tag);
const version = "v" + release.version;
const owner = repository.split("/")[0].toLowerCase();
const output = "dist/releases";
fs.mkdirSync(output, { recursive: true });

for (const app of release.apps) {
  const dir = fs.mkdtempSync(output + "/bundle-");
  const key = app.toUpperCase();
  const name = "aerosentinel-" + app + ".tar.gz";
  const values = {
    repository,
    version,
    app,
    tag,
    mode: "update",
    checksum: "",
  };
  function render(template, dest, fields = values) {
    const source = fs.readFileSync("deploy/" + template + ".sh.in", "utf8");
    fs.writeFileSync(
      dest,
      source.replace(/@(\w+)@/g, (_, key) => {
        if (!(key in fields)) throw Error("Unknown field " + key);
        return fields[key];
      }),
      { mode: 0o755 },
    );
    execFileSync("bash", ["-n", dest]);
  }
  const files = ["compose.yaml", "defaults.env"];
  if (app === "ground") files.push("compose.companion.yaml");
  if (app === "manager") {
    files.push("mqtt-certs.sh", "proxy.conf", "mediamtx.yml");
    const certs = ["broker.crt", "broker-ca.crt"];
    if (certs.some((f) => fs.existsSync("deploy/manager/" + f)))
      files.push(...certs);
  }
  for (const file of files)
    fs.copyFileSync("deploy/" + app + "/" + file, dir + "/" + file);
  fs.writeFileSync(
    dir + "/release.env",
    key +
      "_VERSION=" +
      version +
      "\n" +
      key +
      "_IMAGE=ghcr.io/" +
      owner +
      "/aerosentinel-" +
      app +
      ":" +
      version +
      "\n",
  );
  render("install", dir + "/install.sh");
  render("release", dir + "/update.sh");
  render("compose", dir + "/start.sh", { app, command: "up -d" });
  render("compose", dir + "/stop.sh", { app, command: "down" });
  execFileSync("tar", ["-czf", output + "/" + name, "-C", dir, "."]);
  fs.rmSync(dir, { recursive: true });
  values.checksum = createHash("sha256")
    .update(fs.readFileSync(output + "/" + name))
    .digest("hex");
  fs.writeFileSync(
    output + "/" + name + ".sha256",
    values.checksum + "  " + name + "\n",
  );
  values.mode = "install";
  render("release", output + "/install-" + app + ".sh");
}
