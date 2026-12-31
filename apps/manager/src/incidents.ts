import { requestFlight, previewStatus } from "./missions";
import { severities } from "./assessment";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { db } from "./store";
import { broadcast } from "./notifications";

export const incidentId = z.coerce.number().int().positive().max(2147483647);
const params = z.object({ id: incidentId });

export function incidentRoutes(
  app: FastifyInstance,
  station?: () =>
    { station: string; verifyMission?: boolean; previewMission?: "physical" | "hitl"; preview?: z.infer<typeof previewStatus>; socket: { send(data: string): void } } | undefined,
) {
  app.get("/api/incidents/:id", async (req, res) => {
    const { id } = params.parse(req.params);
    const { rows } = await db.query(
      `
      SELECT i.id,i.status,i.priority,i.device_id,i.observation-'upload_hash' observation,
        ARRAY(SELECT observation-'upload_hash' FROM observations WHERE incident_id=i.id ORDER BY version) observations,
        ARRAY(SELECT json_build_object('version',version,'summary',summary) FROM incident_reports
          WHERE incident_id=i.id AND pdf IS NOT NULL ORDER BY version DESC) reports,
        n.longitude,n.latitude,last_report.summary,last_report.assessment #>> '{assessment,assessment_statement}' AS assessment_statement,
        CASE WHEN r.pdf IS NOT NULL THEN 'ready'
             WHEN NOT $2::boolean THEN 'disabled'
             WHEN r.retry_at IS NULL AND r.incident_id IS NOT NULL THEN 'failed'
             WHEN r.incident_id IS NULL THEN 'unqueued'
             ELSE 'pending' END report,
        ARRAY(SELECT json_build_object('name',asset_id,'fpv',fpv,'state',state,'coverage',coverage,'title',title,'start',started_at,'end',ended_at)
              FROM assets WHERE incident_id=i.id ORDER BY version,started_at,asset_id) media,
        ARRAY(SELECT to_jsonb(e) FROM incident_events e WHERE incident_id=i.id
              ORDER BY occurred_at DESC,id DESC) events,
        ARRAY(SELECT to_jsonb(c) FROM incident_comments c WHERE incident_id=i.id
              ORDER BY created_at,id) comments
      FROM incidents i LEFT JOIN incident_reports r ON r.incident_id=i.id AND r.version=i.version
      LEFT JOIN LATERAL (SELECT summary,assessment FROM incident_reports WHERE incident_id=i.id AND pdf IS NOT NULL ORDER BY version DESC LIMIT 1) last_report ON true
      LEFT JOIN nodes n USING(device_id)
      WHERE i.id=$1 AND i.observation->>'mock' IS DISTINCT FROM 'true'`,
      [id, !!process.env.OPENAI_KEY],
    );
    return rows[0] ?? res.code(404).send({ error: "Incident not found" });
  });

  app.post("/api/incidents/:id/report", async (req, res) => {
    const { id } = params.parse(req.params);
    if (!process.env.OPENAI_KEY)
      return res.code(503).send({ error: "Report generation is not configured" });

    // Serialize with merges and queue only the cumulative current version.
    const result = await db.query(
      `WITH requested AS (
        UPDATE incidents i SET manual_report=false
        WHERE i.id=$1 AND i.observation->>'mock' IS DISTINCT FROM 'true'
          AND NOT EXISTS (SELECT FROM incident_reports r WHERE r.incident_id=i.id
            AND (r.pdf IS NOT NULL OR r.retry_at IS NOT NULL))
        RETURNING id,version
      )
      INSERT INTO incident_reports(incident_id,version)
      SELECT id,version FROM requested
      ON CONFLICT (incident_id,version) DO UPDATE SET attempts=0,retry_at=now()
        WHERE incident_reports.pdf IS NULL AND incident_reports.retry_at IS NULL
      RETURNING version`,
      [id],
    );
    if (!result.rows.length)
      return res.code(409).send({ error: "Incident unavailable or report already requested" });
    broadcast("incidents", "Report requested for #" + id, id);
    return res.code(202).send(result.rows[0]);
  });

  app.get("/api/incidents/:id/report.pdf", async (req, res) => {
    const { id } = params.parse(req.params);
    const { version } = z
      .object({ version: incidentId.optional() })
      .parse(req.query);
    const { rows } = await db.query(
      "SELECT pdf FROM incident_reports WHERE incident_id=$1 AND pdf IS NOT NULL AND ($2::int IS NULL OR version=$2) ORDER BY version DESC LIMIT 1",
      [id, version],
    );
    if (!rows.length)
      return res.code(404).send({ error: "Report unavailable" });
    return res
      .header("Cache-Control", "no-store")
      .type("application/pdf")
      .header(
        "Content-Disposition",
        `attachment; filename="incident-${id}${version ? "-v" + version : ""}.pdf"`,
      )
      .send(rows[0].pdf);
  });

  app.post("/api/drone/plans/:id/:decision", async (req, res) => {
    if (req.user.role === "reviewer")
      return res.code(403).send({ error: "Operator access required" });
    const { id, decision } = z.object({
      id: z.uuid(), decision: z.enum(["confirm","cancel"]),
    }).parse(req.params);
    const launch = decision === "confirm";
    const link = station?.();
    if (launch && !link)
      return res.code(503).send({ error: "Mission service unavailable" });

    const preview = link?.preview;
    const approval = z.object({mode: z.enum(["physical", "hitl"])}).safeParse(req.body);
    if (launch && (!preview || preview.mission_id !== id || preview.state !== "ready" ||
        !preview.origin || !preview.verified_at || preview.mode !== link?.previewMission ||
        !approval.success || approval.data.mode !== preview.mode))
      return res.code(409).send({ error: "PX4 has not verified this plan. Check the ground station." });

    // Only one decision can claim a pending plan. Never retarget a reviewed route.
    const { rows } = await db.query(
      `WITH decided AS (
         UPDATE missions m SET state=CASE WHEN $2 THEN 'requested' ELSE 'cancelled' END,
           readback=CASE WHEN $2 THEN 'px4' END,
           px4_at=CASE WHEN $2 THEN $5::timestamptz END,
           approved_at=CASE WHEN $2 THEN now() END, approved_by=CASE WHEN $2 THEN $3::text END
         WHERE mission_id=$1 AND state='preview' AND NOT verify_only
           AND (NOT $2 OR (station=$4 AND EXISTS (
             SELECT 1 FROM incidents i JOIN nodes n ON n.device_id=m.sensor_id
             WHERE i.id=m.incident_id AND i.status<>'Closed' AND n.enabled
               AND n.latitude=m.latitude AND n.longitude=m.longitude
               AND m.observation_version=(SELECT version FROM observations WHERE incident_id=i.id
                 ORDER BY (observation->>'observed_at')::timestamptz DESC NULLS LAST,version DESC LIMIT 1)
           )))
         RETURNING *
       ), logged AS (
         INSERT INTO incident_events(incident_id,type,occurred_at,source,deduplication_key,version)
         SELECT incident_id,CASE WHEN $2 THEN 'mission.approved' ELSE 'mission.cancelled' END,
           now(),$3,mission_id::text||'-decision',observation_version FROM decided
       )
       SELECT mission_id,incident_id,observation_version,sensor_id,approved_at AS requested_at,
         json_build_object('latitude',latitude,'longitude',longitude) target FROM decided`,
      [id, launch, req.user.username, link?.station ?? null, preview?.verified_at ?? null],
    );
    const mission = rows[0];
    if (!mission) return res.code(409).send({ error: "Plan changed or no longer available. Review the latest incident." });
    if (link) link.socket.send(JSON.stringify(launch ? { startMission: mission } : { cancelPreview: id }));
    broadcast("incidents", launch ? "Mission approved" : "Mission cancelled", mission.incident_id);
    return { ok: true };
  });

  for (const action of ["mission-request", "mission-check"]) {
    app.post("/api/incidents/:id/" + action, async (req, res) => {
      const verifyOnly = action === "mission-check";
      const { id } = params.parse(req.params);
      if (req.user.role === "reviewer")
        return res.code(403).send({ error: "Operator access required" });
      const incident = await db.query(
        "SELECT id FROM incidents WHERE id=$1 AND status<>'Closed' AND observation->>'mock' IS DISTINCT FROM 'true'",
        [id],
      );
      if (!incident.rowCount)
        return res.code(404).send({ error: "Open incident not found" });
      const link = station?.();
      if (!link || (verifyOnly ? !link.verifyMission : !link.previewMission))
        return res.code(503).send({ error: "Mission service unavailable" });
      const mission = await requestFlight(id, req.user.username, link.station, verifyOnly);
      if (!mission)
        return res
          .code(409)
          .send({
            error: "Mission already active or latest sensor location unavailable",
          });
      link.socket.send(JSON.stringify(verifyOnly ? { verifyMission: mission } : { previewMission: mission }));
      const label = verifyOnly ? "Mission check requested" : "Drone mission requested";
      broadcast("incidents", label + " for #" + id, id);
      return { ok: true };
    });
  }

  app.post("/api/incidents/:id/comments", async (req, res) => {
    const { id } = params.parse(req.params);
    const { content } = z
      .object({ content: z.string().trim().min(1).max(4000) })
      .parse(req.body);
    const result = await db.query(
      `INSERT INTO incident_comments(incident_id,username,content)
      SELECT id,$2,$3 FROM incidents WHERE id=$1`,
      [id, req.user.username, content],
    );
    if (!result.rowCount)
      return res.code(404).send({ error: "Incident not found" });
    broadcast("incidents", "Comment on incident #" + id, id);
    return { ok: true };
  });

  app.patch("/api/incidents/:id", async (req, res) => {
    if (req.user.role === "reviewer")
      return res.code(403).send({ error: "Maintenance access required" });
    const { id } = params.parse(req.params);
    const change = z
      .union([
        z.strictObject({
          priority: z.enum(severities),
        }),
        z
          .strictObject({
            status: z.enum(["Closed", "Open"]),
            note: z.string().max(2000),
            reason: z
              .enum(["incident resolved", "false alarm", "duplicate"])
              .optional(),
          })
          .refine((c) => c.status !== "Closed" || !!c.reason),
      ])
      .parse(req.body);
    const status = "status" in change ? change.status : null;
    const priority = "priority" in change ? change.priority : null;
    const note =
      "priority" in change
        ? "Severity changed to " + priority
        : [status === "Closed" ? change.reason : "Reopened", change.note.trim()]
            .filter(Boolean)
            .join(" · ");
    const result = await db.query(
      `WITH changed AS (
      UPDATE incidents SET priority=coalesce($2,priority),
        priority_manual=priority_manual OR $2::text IS NOT NULL,
        status=coalesce($3,status)
      WHERE id=$1 AND ($3::text IS NULL OR (status='Closed')=($3='Open'))
      RETURNING id,status)
      INSERT INTO revisions(incident_id,username,status,note) SELECT id,$4,status,$5 FROM changed`,
      [id, priority, status, req.user.username, note],
    );
    if (!result.rowCount)
      return res
        .code(409)
        .send({ error: "Incident unavailable or status changed" });
    broadcast("incidents", "Incident #" + id + " updated", id);
    return { ok: true };
  });
}
