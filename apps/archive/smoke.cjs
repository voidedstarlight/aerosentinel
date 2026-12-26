const fs = require("fs"),
  crypto = require("crypto"),
  assert = require("assert/strict");
const auth = {
  authorization: "Bearer " + fs.readFileSync("/archive-secrets/token", "utf8"),
};
const base = process.env.ARCHIVE_URL || "http://localhost:1834";
async function send(path, method, code, headers = {}, body) {
  const r = await fetch(base + path, {
    method,
    headers: { ...auth, ...headers },
    body,
  });
  if (r.status !== code)
    throw Error(
      method +
        " " +
        path +
        " " +
        r.status +
        " " +
        (await r.text()).slice(0, 300),
    );
  return r;
}
async function test() {
  const unauth = await fetch(base + "/archive/capture-types");
  assert.equal(unauth.status, 401);
  const data = require("node:child_process").execFileSync(
    "ffmpeg",
    [
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=s=2304x1296:r=12",
      "-t",
      "2",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-movflags",
      "frag_keyframe+empty_moov",
      "-f",
      "mp4",
      "pipe:1",
    ],
    { maxBuffer: 8000000 },
  );
  const sha256 = crypto.createHash("sha256").update(data).digest("hex");
  const time = new Date().toISOString();
  const body = JSON.stringify({
    type: "fixed_visible",
    sourceId: "cam1",
    channel: "rgb",
    deviceId: "pi1",
    requestId: crypto.randomUUID(),
    incidentId: 1,
    startedAt: time,
    triggeredAt: time,
  });
  const cap = "/archive/captures";
  const { id } = await (
    await send(cap, "POST", 200, { "content-type": "application/json" }, body)
  ).json();
  const meta = Object.entries({
    captureId: id,
    sha256,
    contentType: "video/mp4",
  })
    .map(([k, v]) => k + " " + Buffer.from(v).toString("base64"))
    .join(",");
  const tus = { "Tus-Resumable": "1.0.0" };
  const r = await send("/archive/uploads", "POST", 201, {
    ...tus,
    "Upload-Metadata": meta,
    "Upload-Length": String(data.length),
  });
  const path = r.headers.get("location");
  console.log(path);
  for (const [start, end] of [
    [0, 1024],
    [1024, data.length],
  ]) {
    const head = await send(path, "HEAD", 200, tus);
    assert.equal(head.headers.get("upload-offset"), String(start));
    await send(
      path,
      "PATCH",
      204,
      {
        ...tus,
        "Upload-Offset": String(start),
        "Content-Type": "application/offset+octet-stream",
      },
      data.subarray(start, end),
    );
  }
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 500));
    const { files } = await (await send(cap + "/" + id, "GET", 200)).json();
    console.log(files.map((f) => f.state));
    if (files.length === 2) {
      const output = files.find((file) => file.role === "playback");
      assert.equal(output.state, "ready");
      assert.equal(output.streams[0].width, 1920);
      assert.equal(output.streams[0].height, 1080);
      assert.deepEqual(
        fs.readFileSync("/archive-data/originals/" + path.split("/").pop()),
        data,
      );
      const range = await send(cap + "/" + id + "/playback", "GET", 206, {
        Range: "bytes=12-29",
      });
      assert.equal((await range.arrayBuffer()).byteLength, 18);
      console.log(range.headers.get("content-range"));
      return;
    }
  }
  throw Error("timeout");
}
test();
