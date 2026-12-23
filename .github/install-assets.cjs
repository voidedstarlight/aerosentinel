const { readFileSync, writeFileSync } = require("node:fs");
const { createHash } = require("node:crypto");
const plan = require("./release.cjs");

const { apps, version } = plan(process.env.RELEASE_TAG);
const { GITHUB_REPOSITORY: repository, GITHUB_SHA: revision } = process.env;
if (!/^[\w.-]+\/[\w.-]+$/.test(repository) || !/^[a-f0-9]{40}$/.test(revision)) {
  throw new Error("Expected repository owner/name and release commit SHA");
}

const template = readFileSync("deploy/install.sh.in", "utf8");
for (const app of apps) {
  const source = readFileSync("deploy/" + app + "/compose.yaml");
  const values = {
    app, repository, revision,
    version: "v" + version,
    checksum: createHash("sha256").update(source).digest("hex"),
  };
  const script = template.replace(/@(\w+)@/g, (_, key) => values[key]);
  writeFileSync("install-" + app + ".sh", script, { mode: 0o755 });
}
