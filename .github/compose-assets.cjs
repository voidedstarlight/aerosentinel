const { readFileSync, writeFileSync } = require("node:fs");
const plan = require("./release.cjs");

const { apps, version } = plan(process.env.RELEASE_TAG);
const owner = process.env.GITHUB_REPOSITORY_OWNER.toLowerCase();

for (const [app, directory] of Object.entries({ manager: "server", sensor: "sensor" })) {
  const source = readFileSync("deploy/" + directory + "/compose.yaml", "utf8");
  const image = "ghcr.io/" + owner + "/aerosentinel-" + app;
  const pattern = /^(\s*image: )ghcr\.io\/[^\s]+:(\$\{[A-Z_]+_VERSION:[^}]+\})$/m;
  if (!pattern.test(source)) throw new Error("Missing image template for " + app);
  const asset = source.replace(pattern, (_, prefix, configuredVersion) => {
    const tag = apps.includes(app) ? "v" + version : configuredVersion;
    return prefix + image + ":" + tag;
  });
  writeFileSync(app + "-compose.yml", asset);
}
