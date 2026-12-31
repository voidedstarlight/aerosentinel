const { PGlite } = require("@electric-sql/pglite"),
  fs = require("fs"),
  assert = require("node:assert/strict");
const test = require("node:test");
const { execFileSync } = require("node:child_process");
const load = (name) => require("../../../dist/manager/" + name);

test("sample at 2/8/2 FPS around the recording trigger", () => {
  const { sampleFrames } = load("reports");
  const times = Array.from({ length: 35 * 8 }, (_, i) => i / 8);
  const { offsets } = sampleFrames(times, 5);
  assert.equal(offsets.length, 100);
  assert.deepEqual(offsets.slice(0, 10), times.filter(t => t < 5 && t % 0.5 === 0));
  assert.deepEqual(offsets.slice(10, 50), times.slice(40, 80));
  assert.deepEqual(offsets.slice(50), times.filter(t => t >= 10 && t % 0.5 === 0));
  // A partial clip begins four seconds after the trigger and has a gap.
  assert.deepEqual(
    sampleFrames([0, 0.05, 0.125, 0.875, 1, 1.125, 1.5], -4).indices,
    [0, 2, 3, 4, 6],
  );
});

test("a minute of drone loiter video uses 120 half-second samples", async () => {
  const clip = execFileSync("ffmpeg", [
    "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=64x48:rate=8",
    "-t", "60", "-movflags", "frag_keyframe+empty_moov",
    "-c:v", "libx264", "-bf", "0", "-f", "mp4", "pipe:1",
  ]);
  const { images, offsets } = await load("reports").frames(new Response(clip), 0, true);
  assert.equal(images.length, 120);
  assert.deepEqual(offsets, Array.from({length:120}, (_,i) => i / 2));
});

test("FFmpeg extracts all 101 samples when the final frame starts another interval", async () => {
  const clip = execFileSync("ffmpeg", [
    "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=64x48:rate=8",
    "-frames:v", "281", "-movflags", "frag_keyframe+empty_moov",
    "-c:v", "libx264", "-bf", "0", "-f", "mp4", "pipe:1",
  ]);
  const { images, offsets } = await load("reports").frames(new Response(clip), 4.999);
  assert.equal(images.length, 101);
  assert.deepEqual(offsets, [
    ...Array.from({ length: 10 }, (_, i) => i / 2),
    ...Array.from({ length: 40 }, (_, i) => 5 + i / 8),
    ...Array.from({ length: 51 }, (_, i) => 10 + i / 2),
  ]);
});

test("invalid references expose safe diagnostic codes", () => {
  const { validateReferences } = load("assessment");
  for (const [id, code] of [
    ["1", "unknown_evidence"],
    ["observation", "unexpected_record_offsets"],
    ["day", "clip_offset_out_of_range"],
  ]) {
    const report = {
      media_analysis: [{ asset_id: "day" }],
      timeline: [{ evidence: [
        { evidence_id: id, start_offset_seconds: 0, end_offset_seconds: 5 },
      ] }],
    };
    assert.throws(
      () => validateReferences(report, new Set(["observation"]), new Map([["day", 4]])),
      { code, message: "Invalid evidence reference" },
    );
  }
});

test("each citation is bounded by its own last frame", () => {
  const { reportSchema, validateReferences } = load("assessment");
  const clips = new Map([["basler", 34.75], ["purethermal", 34.875]]);
  const records = new Set(["observation"]);
  const schema = reportSchema(records, clips);
  const [, visible, thermal] = schema.$defs.evidence.anyOf;
  assert.deepEqual(visible.properties.evidence_id.enum, ["basler"]);
  assert.equal(visible.properties.end_offset_seconds.maximum, 34.75);
  assert.deepEqual(thermal.properties.evidence_id.enum, ["purethermal"]);
  assert.equal(thermal.properties.start_offset_seconds.maximum, 34.875);
  const check = (start, end) => validateReferences({
    media_analysis: [...clips.keys()].map(asset_id => ({ asset_id })),
    timeline: [{
      evidence_id: "basler",
      start_offset_seconds: start,
      end_offset_seconds: end,
    }],
  }, records, clips);
  check(34.75, 34.75);
  assert.throws(() => check(0, 35), { code: "clip_offset_out_of_range" });
  assert.throws(() => check(2, 1), { code: "reversed_clip_offsets" });
  assert.throws(() => check(null, 1), { code: "missing_clip_offsets" });
});

test("reports without clips allow only record citations and no media", () => {
  const schema = load("assessment").reportSchema(
    new Set(["observation", "event-1"]),
    new Map(),
  );
  assert.equal(schema.properties.media_analysis.maxItems, 0);
  const alternatives = schema.$defs.evidence.anyOf;
  assert.equal(alternatives.length, 1);
  assert.deepEqual(alternatives[0].properties.evidence_id.enum, [
    "observation",
    "event-1",
  ]);
  assert.equal(alternatives[0].properties.start_offset_seconds.type, "null");
  assert.equal(alternatives[0].properties.end_offset_seconds.type, "null");
});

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
  t.after(() => pg.close());
  await pg.exec(fs.readFileSync("migrations/001-initial.sql", "utf8"));
  t.mock.method(load("store").db, "query", async (...args) => {
    const result = await pg.query(...args);
    return { ...result, rowCount: result.affectedRows || result.rows.length };
  });
  await pg.exec(`insert into incidents(event_id,observation) values('test','{"mock":false,"source_id":"cam","zone_id":"west","type":"motion","observed_at":"2026-01-01T00:00:00Z","rule_revision":"r1","data":{"confidence":0.97},"upload_hash":"private"}');
insert into incident_reports(incident_id) values(1);
insert into assets(incident_id,asset_id,state,coverage,storage_ref) values(1,'day','Processing','complete','a'),(1,'night','Processing','partial','b');`);
  const app = require("fastify")();
  app.addHook("onRequest", async (req) => {
    req.user = { username: "Tester", role: req.headers.role };
  });
  await pg.exec(`INSERT INTO nodes(device_id,zone_id,ip,latitude,longitude) VALUES('cam','west','127.0.0.2',51,-1);
    INSERT INTO observations SELECT id,version,'cam',event_id,observation FROM incidents;`);
  let assignment, check, preview;
  const station = {
    station: "test",
    verifyMission: false,
    previewMission: "physical",
    socket: { send(data) {
      const command = JSON.parse(data);
      assignment = command.startMission;
      preview = command.previewMission;
      check = command.verifyMission;
    } },
  };
  load("incidents").incidentRoutes(app, () => station);
  const url = "/api/incidents/1";
  const verify = () => app.inject({ method: "POST", url: url + "/mission-check" });
  assert.equal((await verify()).statusCode, 503);
  station.verifyMission = true;
  assert.equal((await verify()).statusCode, 200);
  assert.equal(assignment, undefined);
  assert.deepEqual(check.target, { latitude: 51, longitude: -1 });
  assert.equal((await verify()).statusCode, 409);
  const { updateFlight, missionOverview } = load("missions");
  const progress = { mission_id: check.mission_id, state: "preparing" };
  await updateFlight("test", progress);
  await updateFlight("test", { ...progress, readback: "px4" });
  assert.equal((await missionOverview()).mission.readback, "px4");
  await updateFlight("test", { ...progress, state: "verified", readback: "both" });
  const overview = await missionOverview();
  assert.equal(overview.mission, null);
  assert.equal(overview.recent[0].state, "verified");
  assert.equal(overview.recent[0].verify_only, true);
  assert.equal(overview.recent[0].readback, "both");
  assert.equal((await verify()).statusCode, 200);
  await pg.query("UPDATE missions SET requested_at=now()-interval '2 minutes' WHERE mission_id=$1", [check.mission_id]);
  assert.equal((await missionOverview()).mission, null);
  assert.equal(
    (await app.inject({ method: "POST", url: url + "/mission-request" }))
      .statusCode,
    200,
  );
  assert.equal(assignment, undefined);
  const decide = (id, decision, role = "operator") => app.inject({
    method: "POST", url: "/api/drone/plans/" + id + "/" + decision, headers: { role }, payload: {mode: "physical"},
  });
  const firstPlan = (await missionOverview()).mission;
  assert.equal(firstPlan.state, "preview");
  assert.equal((await decide(firstPlan.mission_id, "confirm", "reviewer")).statusCode, 403);
  assert.equal(preview.mission_id, firstPlan.mission_id);
  assert.equal((await decide(firstPlan.mission_id, "confirm")).statusCode, 409);
  station.preview = {mission_id: preview.mission_id, mode: "physical", state: "ready", verified_at: new Date().toISOString(), origin: [-1,51]};
  await pg.exec("UPDATE nodes SET latitude=52 WHERE device_id='cam'");
  assert.equal((await decide(firstPlan.mission_id, "confirm")).statusCode, 409);
  await pg.exec("UPDATE nodes SET latitude=51 WHERE device_id='cam'");
  assert.equal((await decide(firstPlan.mission_id, "cancel")).statusCode, 200);
  assert.equal((await decide(firstPlan.mission_id, "confirm")).statusCode, 409);
  assert.equal(assignment, undefined);
  await app.inject({ method: "POST", url: url + "/mission-request" });
  const plan = (await missionOverview()).mission;
  assert.equal((await decide(plan.mission_id, "confirm")).statusCode, 409);
  station.preview.mission_id = preview.mission_id;
  assert.equal((await decide(plan.mission_id, "confirm")).statusCode, 200);
  assert.equal((await decide(plan.mission_id, "confirm")).statusCode, 409);
  assert.deepEqual(assignment.target,{latitude:51,longitude:-1});
  assert.equal(
    (await app.inject(url)).json().events[0].type,
    "mission.approved",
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
  await pg.exec(`INSERT INTO assets(incident_id,asset_id,state,storage_ref,fpv)
    VALUES(1,'fpv-test','Processing','private',true)`);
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
  let revisedSeverity = "High";
  let calls = 0;
  const archive = async (path) =>
    path.endsWith("playback")
      ? new Response(fs.readFileSync(clip))
      : Response.json({
          triggered_at: "2026-01-01T00:00:00Z",
          started_at: "2025-12-31T23:59:45Z",
          ended_at: "2026-01-01T00:00:15Z",
          type_code: "fixed_visible",
        });
  t.mock.method(global, "fetch", async (url, { body }) => {
    assert.doesNotMatch(body, /fpv-test/);
    calls++;
    assert.equal(JSON.parse(body).model, "gpt-5.4");
    const incident = JSON.parse(JSON.parse(body).input[0].content[0].text);
    assert.equal(incident.campus_context, context);
    assert.match(incident.observation.observed_at, /2025-12-31 16:00:00/);
    assert.match(body, /15:59:45/);
    assert.equal(JSON.parse(body).text.format.strict, true);
    const schema = JSON.parse(body).text.format.schema;
    const [record, clip] = schema.$defs.evidence.anyOf;
    assert.deepEqual(
      schema.properties.timeline.items.properties.evidence.items,
      { $ref: "#/$defs/evidence" },
    );
    assert(record.properties.evidence_id.enum.includes("observation"));
    assert(!record.properties.evidence_id.enum.includes("1"));
    const assets = incident.merged.length ? ["day", "night", "2.day"] : ["day", "night"];
    assert.deepEqual(clip.properties.evidence_id.enum, assets);
    assert.deepEqual(schema.properties.media_analysis.items.properties.asset_id.enum, assets);
    assert.equal(clip.properties.start_offset_seconds.minimum, 0);
    assert.equal(clip.properties.end_offset_seconds.minimum, 0);
    assert.equal(clip.properties.start_offset_seconds.maximum, 29.6);
    assert.equal(clip.properties.end_offset_seconds.maximum, 29.6);
    if (calls === 3)
      await pg.exec("UPDATE incidents SET priority='Critical' WHERE id=1");
    assert(!body.includes("private"));
    assert.equal(
      JSON.parse(body).input[0].content.filter((c) => c.type === "input_image")
        .length,
      assets.length * 75,
    );
    if (incident.merged.length) {
      assert.deepEqual(
        incident.previous_report,
        load("assessment").assessmentSchema.parse(report),
      );
      assert.match(JSON.parse(body).instructions, /Correct any past claims/);
      assert.deepEqual(incident.merged[0].asset_ids, ["2.day"]);
    }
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
              text: JSON.stringify(
                incident.merged.length
                  ? {
                      ...report,
                      assessment: { ...report.assessment, severity: revisedSeverity },
                      media_analysis: [
                        ...report.media_analysis,
                        { ...report.media_analysis[0], asset_id: "2.day" },
                      ],
                    }
                  : report,
              ),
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
  await ready("fpv-test");
  await run();
  await run();
  assert.equal(calls, 2);
  const reportEvents = async () => (await app.inject(url)).json().events
    .filter(e => e.type.startsWith("report.")).map(e => e.type);
  assert.deepEqual(await reportEvents(), ["report.ready"]);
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
  assert.deepEqual(await reportEvents(), ["report.ready"]);
  await pg.exec(`UPDATE incidents SET latest_at='2026-01-01T00:00:00Z';
    INSERT INTO nodes(device_id,zone_id,ip) VALUES ('cam2','west','127.0.0.1')`);
  const merge = async (event_id, time) =>
    (
      await pg.query("SELECT * FROM accept_observation($1)", [
        {
          device_id: "cam2",
          zone_id: "west",
          event_id,
          observed_at: "2026-01-01T00:" + time + "Z",
          type: "visible.person_detected",
          source_id: "day",
          asset_ids: ["day"],
          mock: false,
          upload_hash: "private",
          data: { count: 1 },
        },
      ])
    ).rows[0];
  assert.deepEqual(await merge("second", "02:00"), {
    id: 1,
    created: true,
    merged: true,
  });
  assert.equal((await merge("second", "02:00")).created, false);
  await run();
  assert.equal(calls, 4);
  await ready("2.day");
  await run();
  const updated = (await app.inject(url)).json();
  assert.deepEqual(
    updated.reports.map((r) => r.version),
    [2, 1],
  );
  assert.equal(updated.priority, "High");
  assert.equal(updated.media.length, 4);
  assert.equal(updated.media.find(m => m.fpv).state, "Ready");
  assert(!JSON.stringify(updated).includes("private"));
  const pages = async (version) =>
    execFileSync("pdftotext", ["-", "-"], {
      input: (await app.inject(url + "/report.pdf?version=" + version))
        .rawPayload,
      encoding: "utf8",
    })
      .split("\f")
      .filter((p) => p.trim());
  const old = await pages(1);
  assert(old.length > 1);
  for (const page of old)
    assert(
      page.includes(
        "An updated report with new evidence for this incident is available.",
      ),
    );
  assert(!(await pages(2)).join("").includes("An updated report"));
  const reassess = async (severity, expected) => {
    revisedSeverity = severity;
    await pg.exec("UPDATE incident_reports SET retry_at=now(),attempts=0 WHERE version=2");
    await run();
    assert.equal((await app.inject(url)).json().priority, expected);
  };
  await reassess("Moderate", "High");
  await reassess("Undetermined", "High");
  await reassess("Critical", "Critical");
  await pg.exec("INSERT INTO users(username,password_hash,admin,role) VALUES ('Tester','unused',true,'administrator')");
  for (const priority of ["Low", "Undetermined"]) {
    const response = await app.inject({ method: "PATCH", url, payload: { priority } });
    assert.equal(response.statusCode, 200, response.body);
    await reassess("Critical", priority);
  }
  assert.equal((await merge("third", "04:00")).id, 1);
  assert.equal((await merge("late", "03:00")).id, 1);
  assert.equal((await merge("fourth", "06:00")).id, 1);
  assert.equal((await merge("fifth", "08:01")).id, 2);
  await pg.exec("UPDATE incident_reports SET attempts=2,retry_at=now(),pdf=NULL WHERE incident_id=1 AND version=1");
  await assert.rejects(load("reports").processReport(async () => {
    throw new Error("Archive unavailable");
  }, "test"));
  assert.equal((await reportEvents())[0], "report.failed");
  await app.close();
});

test("merged recordings retain per-event authorization, identity and source titles", async (t) => {
  const { randomUUID, createHash } = require("node:crypto");
  const pg = new PGlite();
  const app = require("fastify")();
  t.after(async () => {
    await app.close();
    await pg.close();
  });
  const migration = fs.readFileSync("migrations/001-initial.sql", "utf8");
  await pg.exec(migration);
  t.mock.method(load("store").db, "query", async (...args) => {
    const result = await pg.query(...args);
    return { ...result, rowCount: result.affectedRows || result.rows.length };
  });
  await pg.exec(`INSERT INTO nodes(device_id,zone_id,ip,system_info) VALUES
    ('a','gate','127.0.0.1','{"sources":[{"name":"basler","recording_title":"Visible-light recording"}]}'),
    ('b','yard','127.0.0.2',null)`);
  const first = randomUUID(),
    second = randomUUID();
  const add = async (event_id, key, device_id = "a") =>
    (
      await pg.query("SELECT * FROM accept_observation($1)", [
        {
          device_id,
          zone_id: device_id === "a" ? "gate" : "yard",
          event_id,
          observed_at: "2026-02-01T12:00:00Z",
          mock: false,
          asset_ids: ["basler"],
          upload_hash: createHash("sha256").update(key).digest("hex"),
        },
      ])
    ).rows[0].id;
  const one = "1".repeat(64),
    two = "2".repeat(64);
  assert.equal(await add(first, one), 1);
  assert.equal(await add(second, two), 1);
  assert.equal(await add(randomUUID(), one, "b"), 2);
  await pg.exec(migration);
  app.addHook("onRequest", async (req) => {
    req.user = {username:"staff",admin:true,role:"administrator"};
  });
  load("ground").groundAccess(app,"pin","fpv");
  load("media").mediaAccess(app, {}, () => false);
  load("recordings").recordingRoutes(app);
  load("incidents").incidentRoutes(app);
  const probe = (event, key, coverage = "complete") =>
    app.inject({
      method: "POST",
      url: "/api/recordings",
      query: {
        event,
        device: "a",
        source: "basler",
        kind: "fixed_visible",
        coverage,
      },
      headers: {
        authorization: "Bearer " + key,
        "content-type": "application/octet-stream",
      },
      payload: Buffer.alloc(0),
    });
  assert.equal((await probe(second, one)).statusCode, 403);
  assert.equal((await probe(second, two, "failed")).json().state, "Failed");
  assert.equal((await probe(first, one)).json().state, "Pending");
  const detail = (await app.inject("/api/incidents/1")).json();
  assert.deepEqual(
    detail.media.map((m) => [m.name, m.title, m.state]),
    [
      ["basler", "Visible-light recording", "Pending"],
      ["2.basler", "Visible-light recording", "Failed"],
    ],
  );
  assert.equal(detail.observations.length, 2);
  await pg.exec(`UPDATE nodes SET latitude=51,longitude=-1 WHERE device_id='a';
    UPDATE observations SET observation=jsonb_set(observation,'{observed_at}','"2026-02-01T11:59:00Z"')
    WHERE incident_id=1 AND version=2`);
  const flight = await load("missions").requestFlight(1,"tester","station");
  assert.equal(flight.observation_version,1);
  await pg.query("UPDATE missions SET state='requested' WHERE mission_id=$1",[flight.mission_id]);
  await load("missions").updateFlight("station",{mission_id:flight.mission_id,state:"flying",airborne_at:"2026-02-01T12:00:00Z"});
  const { updateCapture, missionOverview } = load("missions");
  const recording = { mission_id:flight.mission_id, arrived_ms:Date.parse("2026-02-01T12:00:19Z"), start_ms:Date.parse("2026-02-01T12:00:20Z"), duration:0 };
  await updateCapture("other", recording);
  assert.equal((await missionOverview()).mission.recording_started_at, null);
  await updateCapture("station", {...recording, start_ms:null});
  const arrived = (await missionOverview()).mission;
  assert.equal(arrived.arrived_at.getTime(), recording.arrived_ms);
  assert.equal(arrived.recording_started_at, null);
  await updateCapture("station", recording);
  const active = (await missionOverview()).mission;
  assert.equal(active.recording_started_at.getTime(), recording.start_ms);
  assert.equal(active.recording_ended_at, null);
  await updateCapture("station", {...recording, duration:60});
  await updateCapture("station", recording);
  assert.equal((await missionOverview()).mission.recording_ended_at.getTime(), recording.start_ms+60000);
  const capture = randomUUID();
  let captureType = "drone_loiter";
  t.mock.method(global,"fetch",async (path,init)=>{
    if (path.endsWith("/captures")) {
      assert.equal(JSON.parse(init.body).type,captureType);
      return Response.json({id:capture});
    }
    if (path.endsWith("/"+capture)) return Response.json({files:[]});
    return new Response(null,{status:204,headers:{location:"uploads/"+randomUUID()}});
  });
  const before = {...process.env};
  process.env.ARCHIVE_TOKEN = "archive";
  const register = () => app.inject({method:"POST",url:"/api/companion/register"});
  const enrollment = (await register()).json();
  assert.ok(enrollment.bundle.startsWith("pin."));
  const enroll = () => app.inject({method:"POST",url:"/api/companion-enroll",
    payload:{token:enrollment.bundle.split(".")[1]}});
  const {password} = (await enroll()).json();
  assert.match(password,/^[a-f0-9]{64}$/);
  assert.equal((await enroll()).statusCode,403);
  const poll = (key) => app.inject({method:"POST",url:"/api/companion/preview",
    headers:{authorization:"Bearer "+key}});
  const preview = (fps,viewer="tab") => app.inject({method:"POST",url:"/api/drone/loiter",
    payload:{viewer,fps}});
  assert.equal((await poll(one)).statusCode,403);
  assert.deepEqual((await poll(password)).json(),{fps:0});
  assert.equal((await preview(2)).statusCode,503);
  const uploadKey = "3".repeat(64);
  const authorize = (secret) => app.inject({method:"POST",
    url:"/api/loiter/"+flight.mission_id+"/authorize",
    headers:{authorization:"Bearer "+secret},
    payload:{upload_hash:createHash("sha256").update(uploadKey).digest("hex")}});
  assert.equal((await authorize(one)).statusCode,403);
  assert.equal((await authorize(password)).statusCode,200);
  t.after(()=>{process.env=before;});
  const post = (key=uploadKey,id=flight.mission_id) => app.inject({method:"POST",url:"/api/loiter/"+id,
    query:{start:"2026-02-01T12:05:00Z"},headers:{authorization:"Bearer "+key,
    "content-type":"application/octet-stream"},payload:Buffer.from("clip")});
  assert.equal((await post(password)).statusCode,403);
  assert.equal((await post(uploadKey,randomUUID())).statusCode,403);
  const result = await post();
  assert.equal(result.statusCode,200,result.body);
  assert.equal((await post()).json().state,"Processing");
  assert.equal((await pg.query("SELECT * FROM incident_reports WHERE incident_id=1 AND version=3")).rows.length, 1);
  await load("recordings").transition(1,"loiter-"+flight.mission_id,"Ready");
  assert.equal((await post()).json().state,"Ready");
  assert.equal((await load("missions").missionOverview()).mission.state, "flying");
  await load("missions").updateFlight("station",{mission_id:flight.mission_id,state:"landed",landed_at:"2026-02-01T12:02:00Z"});
  const completed = (await load("missions").missionOverview()).recent[0];
  assert.equal(completed.landed_at - completed.airborne_at, 120000);
  const idle = (await poll(password)).json();
  assert.equal(idle.fps,0);
  assert.equal((await preview(8)).json().fps,8);
  assert.equal((await preview(0.2,"other")).json().fps,8);
  assert.equal((await preview(2)).json().fps,2);
  assert.equal((await poll(password)).json().fps,2);
  const publish = () => app.inject({method:"POST",url:"/internal/media-auth",
    payload:{user:"companion",password:idle.token,path:idle.path,action:"publish",protocol:"webrtc"}});
  assert.equal((await publish()).statusCode,204);
  await pg.query("UPDATE missions SET state='flying' WHERE mission_id=$1",[flight.mission_id]);
  assert.equal((await publish()).statusCode,401);
  assert.equal((await preview(8)).statusCode,503);
  assert.deepEqual((await poll(password)).json(),{fps:0});
  await app.inject({method:"POST",url:"/api/companion/revoke"});
  assert.equal((await post()).statusCode,403);
  assert.equal((await authorize(password)).statusCode,403);
  assert.deepEqual((await pg.query("SELECT version FROM incident_reports WHERE incident_id=1 AND version>=3")).rows,[{version:3}]);
  assert.equal((await app.inject("/api/incidents/1")).json().media[2].state,"Ready");

  captureType = "drone_fpv";
  const recordings = load("recordings");
  await recordings.saveFpv(1, flight.mission_id, __filename, completed.airborne_at, completed.landed_at, false);
  await recordings.transition(1, "fpv-"+flight.mission_id, "Ready");
  const fpv = (await app.inject("/api/incidents/1")).json().media.find(m => m.fpv);
  assert.equal(fpv.title, "Drone FPV camera");
  assert.equal(fpv.state, "Ready");
  assert.equal(fpv.name, "fpv-"+flight.mission_id);
  await pg.exec("UPDATE incidents SET status='Closed' WHERE id=1");
  assert.equal(await add(randomUUID(), one), 3);
});

test("legacy priority migration preserves staff choices and unknown assignments", async (t) => {
  const pg = new PGlite();
  t.after(() => pg.close());
  const migration = fs.readFileSync("migrations/001-initial.sql", "utf8");
  await pg.exec(migration);
  await pg.exec(`
    ALTER TABLE incidents DROP COLUMN priority_manual;
    INSERT INTO incidents(event_id,observation,priority) VALUES
      ('auto','{}','Moderate'), ('manual','{}','Moderate'),
      ('unknown','{}','High'), ('unset','{}','Undetermined');
    INSERT INTO incident_reports(incident_id,assessment)
      SELECT id,'{"assessment":{"severity":"Moderate"}}'::jsonb FROM incidents WHERE id<=2;
    INSERT INTO users(username,password_hash,admin,role) VALUES ('Tester','unused',true,'administrator');
    INSERT INTO revisions(incident_id,username,status,note) VALUES (2,'Tester','Open','Severity changed to Moderate');
  `);
  await pg.exec(migration);
  await pg.exec(migration);
  const result = await pg.query("SELECT priority_manual FROM incidents ORDER BY id");
  assert.deepEqual(result.rows.map(row => row.priority_manual), [false, true, true, false]);
});

test("FPV recording requests the feed once on takeoff and saves on landing", {timeout:10000}, async t => {
  const app = require("fastify")();
  const flight = {incident_id: 7, mission_id: crypto.randomUUID(), airborne_at:new Date()};
  let airborne = false;
  t.mock.method(load("store").db, "query", async () => ({rows: airborne ? [flight] : []}));
  const started = Promise.withResolvers();
  const saved = Promise.withResolvers();
  const rates = [];
  const processMock = t.mock.method(require("node:child_process"), "spawn", (command, args, options) => {
    assert.equal(command, "ffmpeg");
    assert.ok(args.some(a => a.endsWith("@mediamtx:8554/fpv")));
    const child = new (require("node:events").EventEmitter)();
    child.kill = signal => {
      assert.equal(signal, "SIGINT");
      fs.writeFileSync(options.cwd + "/" + args.at(-1), Buffer.alloc(2048));
      child.emit("close");
    };
    started.resolve();
    return child;
  });
  t.mock.method(load("recordings"), "saveFpv", async (...args) => saved.resolve(args));
  const reconcile = load("fpv").fpvRecorder(app, active => rates.push(active));
  await app.ready();
  assert.deepEqual(rates, []);
  airborne = true;
  await reconcile();
  await started.promise;
  await reconcile();
  assert.equal(processMock.mock.callCount(), 1);
  assert.deepEqual(rates, [true]);
  airborne = false;
  await reconcile();
  const [incident, mission] = await saved.promise;
  assert.equal(incident, 7);
  assert.equal(mission, flight.mission_id);
  assert.deepEqual(rates, [true,false]);
  await app.close();
});

test("enabling reports leaves merged incidents idle until one cumulative request", async (t) => {
  const pg = new PGlite();
  const app = require("fastify")();
  const before = process.env;
  process.env = { ...before };
  delete process.env.OPENAI_KEY;
  t.after(async () => {
    process.env = before;
    await app.close();
    await pg.close();
  });
  const migration = fs.readFileSync("migrations/001-initial.sql", "utf8");
  await pg.exec(migration);
  t.mock.method(load("store").db, "query", (...args) => pg.query(...args));
  load("incidents").incidentRoutes(app);
  await pg.exec("INSERT INTO nodes(device_id,zone_id,ip) VALUES('cam','gate','127.0.0.1')");
  const add = (enabled) => pg.query("SELECT * FROM accept_observation($1,$2)", [{
    device_id: "cam", zone_id: "gate", event_id: crypto.randomUUID(),
    observed_at: "2026-02-01T12:00:00Z", mock: false, asset_ids: ["day"],
  }, enabled]);
  await add(false);
  await add(false);
  const url = "/api/incidents/1";
  const generate = () => app.inject({ method: "POST", url: url + "/report" });
  assert.equal((await generate()).statusCode, 503);
  process.env.OPENAI_KEY = "test";
  await pg.exec(migration);
  await add(true);
  await load("recordings").transition(1, "day", "Ready");
  assert.equal((await app.inject(url)).json().report, "unqueued");
  assert.equal((await pg.query("SELECT * FROM incident_reports")).rows.length, 0);
  assert.equal((await generate()).statusCode, 202);
  assert.equal((await generate()).statusCode, 409);
  await load("recordings").transition(1, "2.day", "Ready");
  await pg.exec(migration);
  assert.deepEqual((await pg.query("SELECT version FROM incident_reports")).rows, [{ version: 3 }]);
  assert.equal((await app.inject(url)).json().report, "pending");
});

test("upgrade defers untouched legacy queues and preserves started work", async (t) => {
  const pg = new PGlite();
  t.after(() => pg.close());
  const migration = fs.readFileSync("migrations/001-initial.sql", "utf8");
  await pg.exec(migration);
  await pg.exec(`
    ALTER TABLE incidents DROP COLUMN manual_report;
    INSERT INTO incidents(event_id,observation,version) VALUES ('old','{}',2),('active','{}',2);
    INSERT INTO incident_reports(incident_id,version,attempts)
      VALUES (1,1,0),(1,2,0),(2,1,1),(2,2,0);
  `);
  await pg.exec(migration);
  assert.deepEqual((await pg.query("SELECT manual_report FROM incidents ORDER BY id")).rows,
    [{ manual_report: true }, { manual_report: false }]);
  assert.deepEqual((await pg.query("SELECT incident_id FROM incident_reports")).rows,
    [{ incident_id: 2 }, { incident_id: 2 }]);
});
