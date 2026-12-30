import { startReports } from "./reports";
import { createHash, randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { createReadStream, readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { Readable } from "node:stream";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { db, deviceId, identifier } from "./store";
import { incidentId } from "./incidents";
import { broadcast } from "./notifications";

const hash = (value: string | Buffer) =>
  createHash("sha256").update(value).digest("hex");
const query = z.object({
  event: z.uuid(),
  device: deviceId,
  source: identifier,
  title: z.string().trim().min(1).max(100).optional(),
  kind: z.enum(["fixed_visible", "fixed_thermal"]),
  coverage: z.enum(["complete", "partial", "failed"]),
  start: z.iso.datetime({ offset: true }).optional(),
  end: z.iso.datetime({ offset: true }).optional(),
});

async function archive(path: string, init: RequestInit = {}) {
  const token =
    process.env.ARCHIVE_TOKEN ||
    readFileSync("/archive-secrets/token", "utf8").trim();
  const result = await fetch(
    (process.env.ARCHIVE_URL || "http://archive:1834") + "/archive/" + path,
    {
      signal: AbortSignal.timeout(60000),
      ...init,
      headers: { ...init.headers, Authorization: "Bearer " + token },
    },
  );
  if (!result.ok) throw Error("Archive returned " + result.status);
  return result;
}

// Recover the original tus resource after an interrupted request or a lost response.
async function upload(id: string, bytes: Buffer | string, checksum: string) {
  const length = typeof bytes === "string" ? (await stat(bytes)).size : bytes.length;
  const capture = await (await archive("captures/" + id)).json();
  const original = capture.files.find(
    (f: any) => f.role === "original" && f.state !== "mismatch",
  );
  const headers = { "Tus-Resumable": "1.0.0" };
  let resource: string;
  let offset = 0;
  if (original) {
    if (original.sha256 !== checksum) throw Error("Conflicting original");
    resource = "uploads/" + original.id;
    const head = await archive(resource, { method: "HEAD", headers });
    offset = Number(head.headers.get("upload-offset"));
  } else {
    const metadata = Object.entries({
      captureId: id,
      sha256: checksum,
      contentType: "video/mp4",
    })
      .map(([k, v]) => k + " " + Buffer.from(v).toString("base64"))
      .join(",");
    const created = await archive("uploads", {
      method: "POST",
      headers: {
        ...headers,
        "Upload-Length": String(length),
        "Upload-Metadata": metadata,
      },
    });
    resource =
      "uploads/" +
      z.uuid().parse(created.headers.get("location")?.split("/").pop());
  }
  if (offset >= length) return;
  const chunks = typeof bytes === "string"
    ? createReadStream(bytes, {start: offset, highWaterMark: 8 * 1024 ** 2})
    : [bytes.subarray(offset)];
  for await (const chunk of chunks) {
    await archive(resource, {
      method: "PATCH",
      headers: {
        ...headers,
        "Content-Type": "application/offset+octet-stream",
        "Upload-Offset": String(offset),
      },
      body: new Uint8Array(chunk),
    });
    offset += chunk.length;
  }
}

export async function transition(
  id: number,
  name: string,
  state: string,
  ref?: string,
  checksum?: string,
  coverage?: string,
  capture?: z.infer<typeof query>,
) {
  const result = await db.query(
    `WITH changed AS (
    UPDATE assets SET state=$3,storage_ref=coalesce($4,storage_ref),
      checksum=coalesce($5,checksum),coverage=coalesce($6,coverage),
      title=coalesce($7,title),started_at=coalesce($8,started_at),ended_at=coalesce($9,ended_at)
    WHERE incident_id=$1 AND asset_id=$2 AND state<>$3 AND state IN ('Pending','Processing')
    RETURNING incident_id,asset_id,version,fpv), queued AS (
    INSERT INTO incident_reports(incident_id,version) SELECT incident_id,version FROM changed WHERE NOT fpv AND $3='Ready'
    ON CONFLICT DO NOTHING)
    INSERT INTO incident_events(incident_id,type,occurred_at,source,deduplication_key,version)
    SELECT incident_id,'recording.'||lower($3),now(),asset_id,asset_id||':'||$3,version FROM changed
    ON CONFLICT DO NOTHING`,
    [
      id,
      name,
      state,
      ref,
      checksum,
      coverage,
      capture?.title,
      capture?.start,
      capture?.end,
    ],
  );
  if (result.rowCount)
    broadcast(
      "incidents",
      "Recording " + state.toLowerCase() + " for #" + id,
      id,
    );
}

export function recordingRoutes(app: FastifyInstance) {
  startReports(app, archive);
  app.addContentTypeParser(
    "application/octet-stream",
    { parseAs: "buffer", bodyLimit: 64 * 1024 ** 2 },
    (_req, data, done) => done(null, data),
  );
  app.post(
    "/api/recordings",
    {
      bodyLimit: 64 * 1024 ** 2,
      onRequest: async (req, res) => {
        const q = query.parse(req.query);
        const key = /^Bearer ([a-f0-9]{64})$/.exec(
          req.headers.authorization ?? "",
        )?.[1];
        if (
          !key ||
          !(
            await db.query(
              `SELECT 1 FROM observations i JOIN nodes n USING(device_id)
        JOIN assets a ON a.incident_id=i.incident_id AND a.version=i.version WHERE n.enabled AND i.device_id=$1 AND i.event_id=$2
        AND NOT a.fpv AND a.source_name=$3 AND i.observation->>'upload_hash'=$4`,
              [q.device, q.event, q.source, hash(key)],
            )
          ).rowCount
        )
          return res.code(403).send({ error: "Recording not authorized" });
      },
    },
    async (req, res) => {
      const q = query.parse(req.query);
      const {
        rows: [item],
      } = await db.query(
        `SELECT i.incident_id id,a.asset_id,i.observation->>'observed_at' triggered,state
      FROM observations i JOIN assets a ON a.incident_id=i.incident_id AND a.version=i.version
      WHERE i.device_id=$1 AND event_id=$2 AND NOT a.fpv AND source_name=$3`,
        [q.device, q.event, q.source],
      );
      if (!item) return res.code(404).send();
      if (item.state !== "Pending") return { state: item.state };
      if (q.coverage === "failed") {
        await transition(
          item.id,
          item.asset_id,
          "Failed",
          undefined,
          undefined,
          undefined,
          q,
        );
        return { state: "Failed" };
      }
      const bytes = req.body;
      // Empty requests check for a previous upload before resending a clip.
      if (Buffer.isBuffer(bytes) && !bytes.length) return { state: "Pending" };
      if (!Buffer.isBuffer(bytes) || !q.start || !q.end)
        return res.code(400).send();
      const checksum = hash(bytes);
      const { id } = await (
        await archive("captures", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            requestId: q.event,
            incidentId: item.id,
            triggeredAt: item.triggered,
            requestedMs: 35000,
            sourceId: hash(q.device + "/" + q.source),
            deviceId: hash(q.device),
            channel: q.source,
            type: q.kind,
            startedAt: q.start,
            endedAt: q.end,
            coverage: q.coverage,
            metadata: { device: q.device },
          }),
        })
      ).json();
      await upload(id, bytes, checksum);
      await transition(
        item.id,
        item.asset_id,
        "Processing",
        id,
        checksum,
        q.coverage,
        q,
      );
      return { state: "Processing" };
    },
  );

  app.post(
    "/api/loiter/:mission",
    {
      bodyLimit: 64 * 1024 ** 2,
      onRequest: async (req, res) => {
        const key = /^Bearer ([a-f0-9]{64})$/.exec(
          req.headers.authorization ?? "",
        )?.[1];
        const { mission } = z.object({ mission: z.uuid() }).parse(req.params);
        if (
          !key ||
          !(
            await db.query(
              `SELECT 1 FROM missions m JOIN companion_access c ON c.generation=m.recorder_generation
           WHERE m.mission_id=$1 AND m.upload_hash=$2`,
              [mission, hash(key)],
            )
          ).rowCount
        )
          return res.code(403).send();
      },
    },
    async (req, res) => {
      const { mission } = z.object({ mission: z.uuid() }).parse(req.params);
      const { start } = z
        .object({ start: z.iso.datetime({ offset: true }) })
        .parse(req.query);
      const end = new Date(Date.parse(start) + 60000).toISOString();
      const name = "loiter-" + mission;
      const {
        rows: [item],
      } = await db.query(
        `SELECT m.incident_id,a.state,a.checksum FROM missions m LEFT JOIN assets a
       ON a.incident_id=m.incident_id AND a.version=m.evidence_version AND NOT a.fpv
       WHERE m.mission_id=$1 AND m.state IN ('flying','landed','preparing','unconfirmed','requested')`,
        [mission],
      );
      if (!item) return res.code(409).send();
      const bytes = req.body;
      if (!Buffer.isBuffer(bytes)) return res.code(400).send();
      if (!bytes.length) return { state: item.state ?? "Pending" };
      const checksum = hash(bytes);
      if (item.checksum && item.checksum !== checksum)
        return res.code(409).send();
      if (item.state && item.state !== "Pending") return { state: item.state };
      const { id } = await (
        await archive("captures", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            requestId: mission,
            incidentId: item.incident_id,
            triggeredAt: start,
            requestedMs: 60000,
            sourceId: "drone_loiter",
            deviceId: "drone",
            channel: "loiter",
            type: "drone_loiter",
            startedAt: start,
            endedAt: end,
            coverage: "complete",
          }),
        })
      ).json();
      await upload(id, bytes, checksum);
      // Serialize against observation merges. A retry reuses the assigned revision.
      await db.query(
        `
      WITH locked AS (
        SELECT * FROM missions WHERE mission_id=$1 FOR UPDATE
      ), bumped AS (
        UPDATE incidents SET version=version+1 WHERE id IN
          (SELECT incident_id FROM locked WHERE evidence_version IS NULL) RETURNING id,version
      ), assigned AS (
        UPDATE missions m SET evidence_version=b.version,
          recording_started_at=$3,recording_ended_at=$4 FROM bumped b
        WHERE m.mission_id=$1 RETURNING m.incident_id,m.evidence_version
      ), queued AS (
        INSERT INTO incident_reports(incident_id,version)
        SELECT incident_id,evidence_version FROM assigned ON CONFLICT DO NOTHING
      )
      INSERT INTO assets(incident_id,version,asset_id,source_name,title,started_at,ended_at,state,storage_ref,checksum,coverage)
      SELECT incident_id,evidence_version,$2,'loiter','Drone loiter camera',$3,$4,'Processing',$5,$6,'complete'
      FROM assigned`,
        [mission, name, start, end, id, checksum],
      );
      if (item.state === "Pending")
        await transition(
          item.incident_id,
          name,
          "Processing",
          id,
          checksum,
          "complete",
        );
      return { state: "Processing" };
    },
  );

  let busy = false;
  const timer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      const { rows } = await db.query(
        `SELECT * FROM assets WHERE state='Processing'
         UNION ALL (SELECT * FROM assets WHERE state='Ready' AND started_at IS NULL
           AND storage_ref IS NOT NULL LIMIT 5)`,
      );
      for (const a of rows) {
        try {
          const capture = await (
            await archive("captures/" + a.storage_ref)
          ).json();
          // Older installations kept clip times only in the archive.
          if (a.state === "Ready") {
            await db.query(
              `UPDATE assets SET started_at=$3,ended_at=$4,title=coalesce(title,$5)
               WHERE incident_id=$1 AND asset_id=$2`,
              [
                a.incident_id,
                a.asset_id,
                capture.started_at,
                capture.ended_at,
                capture.type_code === "fixed_thermal"
                  ? "Thermal recording"
                  : capture.type_code === "fixed_visible"
                    ? "Visible-light recording"
                    : null,
              ],
            );
            continue;
          }
          const state = capture.files
            .reverse()
            .find(
              (f: any) => f.role === "original" && f.sha256 === a.checksum,
            )?.state;
          if (state === "mismatch" && a.fpv) {
            await transition(a.incident_id, a.asset_id, "Failed");
          } else if (state === "mismatch") {
            // The sensor keeps its copy until verification succeeds.
            await db.query(
              "UPDATE assets SET state='Pending' WHERE incident_id=$1 AND asset_id=$2 AND state='Processing'",
              [a.incident_id, a.asset_id],
            );
          } else if (["ready", "failed"].includes(state))
            await transition(
              a.incident_id,
              a.asset_id,
              state === "ready" ? "Ready" : "Failed",
            );
        } catch (error) {
          app.log.error(error);
        }
      }
    } catch (error) {
      app.log.error(error);
    } finally {
      busy = false;
    }
  }, 3000);
  app.addHook("onClose", async () => clearInterval(timer));
  app.get("/api/incidents/:id/media/:name", async (req, res) => {
    const { id, name } = z
      .object({
        id: incidentId,
        name: z.string().regex(/^(?:[0-9]+\.)?[a-zA-Z0-9_-]{1,64}$/),
      })
      .parse(req.params);
    const { rows } = await db.query(
      "SELECT storage_ref FROM assets WHERE incident_id=$1 AND asset_id=$2 AND state='Ready'",
      [id, name],
    );
    if (!rows.length) return res.code(404).send();
    const response = await archive(
      "captures/" + rows[0].storage_ref + "/playback",
      {
        headers: req.headers.range ? { Range: req.headers.range } : {},
      },
    );
    for (const key of [
      "content-range",
      "accept-ranges",
      "content-length",
      "content-type",
    ]) {
      const value = response.headers.get(key);
      if (value) res.header(key, value);
    }
    return res
      .code(response.status)
      .send(Readable.fromWeb(response.body! as any));
  });
}

export async function saveFpv(incident: number, mission: string, path: string, start: Date, end: Date, partial: boolean) {
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(path)) digest.update(chunk);
  const checksum = digest.digest("hex");
  const coverage = partial ? "partial" : "complete";
  // Reuse the request ID and tus offset if the archive briefly disconnects.
  const body = JSON.stringify({
    requestId: randomUUID(), incidentId: incident, triggeredAt: start,
    sourceId: "drone_fpv", deviceId: "drone", channel: "fpv", type: "drone_fpv",
    startedAt: start, endedAt: end, coverage,
  });
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await archive("captures", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      });
      const { id } = await response.json();
      await upload(id, path, checksum);
      await db.query(
        `INSERT INTO assets(incident_id,version,asset_id,source_name,title,started_at,ended_at,state,storage_ref,checksum,coverage,fpv)
         SELECT incident_id,observation_version,$2,'fpv','Drone FPV camera',$3,$4,'Processing',$5,$6,$7,true
         FROM missions WHERE mission_id=$1 ON CONFLICT DO NOTHING`,
        [mission, "fpv-" + mission, start, end, id, checksum, coverage],
      );
      return;
    } catch (error) {
      if (attempt >= 3) throw error;
      await delay(1000 * 2 ** attempt);
    }
  }
}
