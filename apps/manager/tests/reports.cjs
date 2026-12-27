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
  const context =
    "West gate\n" + "Closed after 20:00. ".repeat(500) + "Use east gate.";
  await pg.query("UPDATE campus_settings SET context=$1", [context]);
  assert.equal((await app.inject(url)).json().priority, "Undetermined");
  const oldZone = process.env.CAMPUS_TIME_ZONE;
  process.env.CAMPUS_TIME_ZONE = "America/Los_Angeles";
  t.after(() => {
    if (oldZone) process.env.CAMPUS_TIME_ZONE = oldZone;
    else delete process.env.CAMPUS_TIME_ZONE;
  });
  const evidence = [
    { evidence_id: "day", start_offset_seconds: 0, end_offset_seconds: 4 },
  ];
  const finding = {
    statement: "No visible motion in the doorway.",
    basis: "observed",
    evidence,
  };
  const report = {
    classification: "Motion alert",
    assessment: {
      assessment_statement: "Motion alert without visual confirmation",
      severity: "Moderate",
      severity_reasoning: "Unresolved alert warrants review.",
      disposition: "inconclusive",
      confidence: {
        event_confidence: "high",
        interpretation_confidence: "low",
        reasoning: "The sensor fired but coverage was partial.",
      },
    },
    executive_summary:
      "No movement was confirmed. Review the full recordings before closing this incident.",
    key_findings: {
      supporting_evidence: [
        { ...finding, relevance: "The camera did not corroborate the sensor." },
      ],
      conflicting_evidence: [],
      missing_evidence: [
        {
          description: "Complete night footage",
          reason_required: "Resolve coverage gap.",
          priority: "high",
          availability: "incomplete",
          suggested_source: "Night camera",
        },
      ],
    },
    recommendations: [
      {
        priority: "verification",
        action: "Review recordings.",
        justification: "Coverage is incomplete.",
      },
    ],
    timeline: [{ ...finding, timestamp: "16:00:00" }],
    sensor_analysis: [],
    contextual_analysis: [],
    media_analysis: ["day", "night"].map((asset_id) => ({
      asset_id,
      overview: "No movement was visible in the samples. ".repeat(120),
      observations: [],
      limitations: [],
    })),
    potential_hazards: [],
    possible_explanations: [],
    evidence_limitations: ["Partial night coverage."],
    outstanding_questions: [],
  };
  const { assessmentSchema, validateReferences } = load("assessment");
  assert.throws(() =>
    assessmentSchema.parse({
      ...report,
      assessment: {
        ...report.assessment,
        assessment_statement:
          "one two three four five six seven eight nine ten eleven",
      },
    }),
  );
  assert.throws(
    () =>
      validateReferences(
        report,
        new Set(),
        new Map([
          ["day", 2],
          ["night", 30],
        ]),
      ),
    /Invalid evidence/,
  );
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
    assert.match(incident.observation.observed_at, /2025-12-31 16:00:00/);
    assert.match(body, /15:59:45/);
    assert.equal(JSON.parse(body).text.format.strict, true);
    if (calls === 3)
      await pg.exec("UPDATE incidents SET priority='Critical' WHERE id=1");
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
              text: JSON.stringify(report),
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
  await pg.exec(
    "UPDATE incident_reports SET retry_at=now() WHERE incident_id=1",
  );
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
    /Incident #1.*Executive summary.*Supporting evidence.*Conflicting information.*Missing evidence.*Chronology.*Evidence register.*day\.mp4.*night\.mp4/s,
  );
  const detail = (await app.inject(url)).json();
  assert.equal(detail.priority, "Moderate");
  assert.equal(
    detail.assessment_statement,
    report.assessment.assessment_statement,
  );
  for (const expected of ["Critical", "Moderate"]) {
    await pg.exec(
      "UPDATE incidents SET priority=NULL; UPDATE incident_reports SET retry_at=now(), attempts=0",
    );
    await run();
    assert.equal((await app.inject(url)).json().priority, expected);
  }
  await app.close();
  await pg.close();
});
