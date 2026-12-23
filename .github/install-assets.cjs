const { existsSync, readFileSync, writeFileSync } = require("node:fs");
const { createHash } = require("node:crypto");
const plan = require("./release.cjs");

const { apps, version } = plan(process.env.RELEASE_TAG);
const { GITHUB_REPOSITORY: repository, GITHUB_SHA: revision } = process.env;
if (!/^[\w.-]+\/[\w.-]+$/.test(repository) || !/^[a-f0-9]{40}$/.test(revision)) {
  throw new Error("Expected repository owner/name and release commit SHA");
}

function checksum(file) {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

const broker = "deploy/manager/broker.crt";
const ca = "deploy/manager/broker-ca.crt";
if (existsSync(broker) !== existsSync(ca)) {
  throw new Error("Include both broker.crt and broker-ca.crt for a site-issued certificate");
}

const template = readFileSync("deploy/install.sh.in", "utf8");
for (const app of apps) {

  const values = {
    app, repository, revision,
    helper: checksum("deploy/manager/mqtt-certs.sh"),
    proxy: checksum("deploy/manager/proxy.conf"),
    media: checksum("deploy/manager/mediamtx.yml"),
    brokerCert: existsSync(broker) ? checksum(broker) : "",
    brokerCa: existsSync(ca) ? checksum(ca) : "",
    version: "v" + version,
    checksum: checksum("deploy/" + app + "/compose.yaml"),
  };
  const script = template.replace(/@(\w+)@/g, (_, key) => values[key]);
  writeFileSync("install-" + app + ".sh", script, { mode: 0o755 });
}
