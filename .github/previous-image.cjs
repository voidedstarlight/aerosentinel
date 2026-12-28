// Only reuse an ancestor's published tag with identical image inputs.
const { execFileSync } = require("node:child_process");
const plan = require("./release.cjs");
function paths(app) {
  const shared = [
    ".github/workflows/build-image.yml",
    ".github/previous-image.cjs",
    ".dockerignore",
  ];
  return [
    ...shared,
    "apps/" + app,
    ...(app === "manager"
      ? [
          "apps/web",
          "apps/archive",
          "packages",
          "package.json",
          "package-lock.json",
          "apps/sensor/package.json",
        ]
      : app === "companion" ? ["packages/telemetry"]
      : app === "ground" ? ["packages/media", "packages/telemetry"] : ["packages/media"]),
  ];
}
module.exports = paths;
if (require.main === module) {
  const app = process.env.APP;
  const git = (...args) =>
    execFileSync("git", args, { encoding: "utf8" }).trim();
  const tags = git("tag", "--merged", "HEAD^", "--sort=-creatordate").split(
    "\n",
  );
  for (const tag of tags) {
    let previous;
    try {
      previous = plan(tag);
    } catch {
      continue;
    }
    if (
      !previous.apps.includes(app) ||
      previous.version === process.env.VERSION
    )
      continue;
    if (!git("diff", "--name-only", tag, "HEAD", "--", ...paths(app)))
      console.log("v" + previous.version);
    break;
  }
}
