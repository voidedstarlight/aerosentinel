const { PGlite } = require("@electric-sql/pglite"),
  fs = require("fs"),
  assert = require("node:assert/strict");
const test = require("node:test");
const { execFileSync } = require("node:child_process");
const load = (name) => require("../../../dist/manager/" + name);
test("confirmed mission persists and all verified clips produce one incident PDF", async (t) => {
  const dir = fs.mkdtempSync(require("node:os").tmpdir() + "/aero-test-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const clip = dir + "/clip.mp4";
  execFileSync("ffmpeg", [
    "-loglevel",
    "error",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=size=480x320:rate=5",
    "-t",
    "30",
    clip,
  ]);
  const pg = new PGlite();
  await pg.exec(fs.readFileSync("migrations/001-initial.sql", "utf8"));
  t.mock.method(load("store").db, "query", async (...args) => {
    const result = await pg.query(...args);
    return { ...result, rowCount: result.affectedRows || result.rows.length };
  });
  await pg.exec(`insert into incidents(event_id,observation) values('test','{"mock":false,"source_id":"cam","zone_id":"west","type":"motion","observed_at":"2026-01-01T00:00:00Z","rule_revision":"r1","data":{"confidence":0.97},"upload_hash":"private"}');
insert into assets(incident_id,asset_id,state,coverage,storage_ref) values(1,'day','Processing','complete','a'),(1,'night','Processing','partial','b');`);
  const app = require("fastify")();
  app.addHook("onRequest", async (req) => {
    req.user = { username: "Tester" };
  });
  load("incidents").incidentRoutes(app);
  const url = "/api/incidents/1";
  assert.equal(
    (await app.inject({ method: "POST", url: url + "/mission-request" }))
      .statusCode,
    200,
  );
  assert.equal(
    (await app.inject(url)).json().events[0].type,
    "mission.requested",
  );
  assert.equal((await app.inject(url + "/report.pdf")).statusCode, 404);
  assert.equal(
    (
      await app.inject({
        method: "POST",
        url: "/api/incidents/404/mission-request",
      })
    ).statusCode,
    404,
  );
  const ready = (name) => load("recordings").transition(1, name, "Ready");
  await ready("day");
  const context = "West gate\n" + "Closed after 20:00. ".repeat(500) + "Use east gate.";
  await pg.query("UPDATE campus_settings SET context=$1", [context]);
  let calls = 0;
  const archive = async (path) =>
    path.endsWith("playback")
      ? new Response(fs.readFileSync(clip))
      : Response.json({
          started_at: "2025-12-31T23:59:45Z",
          ended_at: "2026-01-01T00:00:15Z",
          type_code: "fixed_visible",
        });
  t.mock.method(global, "fetch", async (url, { body }) => {
    calls++;
    const incident = JSON.parse(JSON.parse(body).input[0].content[0].text);
    assert.equal(incident.campus_context, context);
    assert(!body.includes("private"));
    assert.equal(
      JSON.parse(body).input[0].content.filter((c) => c.type === "input_image")
        .length,
      34,
    );
    if (calls === 1)
      return Response.json(
        { error: { code: "credit_balance_exhausted", message: "private" } },
        { status: 429 },
      );
    return Response.json({
      status: "completed",
      output: [
        {
          type: "message",
          content: [
            {
              type: "output_text",
              text: JSON.stringify({
                summary:
                  "No movement was confirmed.\nReview the full recordings before closing this incident.",
                analysis: "No movement was visible in the samples. ".repeat(
                  120,
                ),
              }),
            },
          ],
        },
      ],
    });
  });
  const run = () => load("reports").processReport(archive, "test");
  await run();
  assert.equal(calls, 0);
  await ready("night");
  await assert.rejects(run, (error) => {
    assert.equal(error.stage, "openai");
    assert.equal(error.cause.code, "credit_balance_exhausted");
    assert.equal(error.cause.message, "OpenAI HTTP 429");
    return true;
  });
  await pg.exec("UPDATE incident_reports SET retry_at=now() WHERE incident_id=1");
  await run();
  await run();
  assert.equal(calls, 2);
  assert.equal((await app.inject(url)).json().report, "ready");
  const res = await app.inject(url + "/report.pdf");
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers["content-type"], "application/pdf");
  assert.equal(res.rawPayload.subarray(0, 5).toString(), "%PDF-");
  const text = execFileSync("pdftotext", ["-", "-"], {
    input: res.rawPayload,
    encoding: "utf8",
  });
  assert.match(
    text,
    /Incident #1.*Metadata.*Timestamp.*Summary.*Evidence media used.*day\.mp4.*night\.mp4.*Full media analysis/s,
  );
  await app.close();
  await pg.close();
});
