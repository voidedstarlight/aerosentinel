import { PDFDocument, rgb } from "pdf-lib";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { createWriteStream } from "node:fs";
import { promisify } from "node:util";
import {
  assessmentSchema,
  reportSchema,
  severities,
  instructions,
  model,
  Report,
  validateReferences,
} from "./assessment";
import { renderReport } from "./reportPdf";
import { z } from "zod";
import type { FastifyInstance } from "fastify";
import { db } from "./store";
import { broadcast } from "./notifications";

type Archive = (path: string) => Promise<Response>;
type Content =
  | { type: "input_text"; text: string }
  | { type: "input_image"; image_url: string; detail: "high" };
export type Incident = {
  events: [string, string, string, unknown][];
  comments: [string, string, string][];
  campus_context: string;
  id: number;
  device_id: string | null;
  status: string;
  priority: string | null;
  observation: {
    observed_at: string;
    type: string;
    source_id: string;
    zone_id: string;
    rule_revision: string;
    data: Record<string, unknown>;
  };
  merged: (Incident["observation"] & { evidence_id: string })[];
  latitude: number | null;
  longitude: number | null;
};
function campusClock() {
  const timeZone =
    process.env.CAMPUS_TIME_ZONE ||
    Intl.DateTimeFormat().resolvedOptions().timeZone;
  const format = new Intl.DateTimeFormat("sv-SE", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    fractionalSecondDigits: 3,
    timeZoneName: "longOffset",
  });
  function local(value: string) {
    const parts = Object.fromEntries(
      format.formatToParts(new Date(value)).map((p) => [p.type, p.value]),
    );
    return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second}.${parts.fractionalSecond} ${parts.timeZoneName.replace("−", "-")}`;
  }
  return { timeZone, local };
}

// Keep the first available frame per trigger-aligned interval. Never fill gaps.
export function sampleFrames(timestamps: number[], triggerSeconds: number, loiter = false) {
  if (!Number.isFinite(triggerSeconds)) throw Error("Invalid recording trigger");
  const indices: number[] = [];
  const offsets: number[] = [];
  let previous: number | undefined;
  for (const [index, seconds] of timestamps.entries()) {
    if (!Number.isFinite(seconds)) throw Error("Invalid frame timestamp");
    const relative = Math.round((seconds - triggerSeconds) * 1_000_000);
    const interval = !loiter && relative >= 0 && relative < 5_000_000 ? 125_000 : 500_000;
    const start = Math.floor(relative / interval) * interval;
    if (start === previous) continue;
    previous = start;
    indices.push(index);
    offsets.push(seconds);
  }
  return { indices, offsets };
}

// FFmpeg can reject a flat sum after 100 terms. Balance the expression
// so parser depth grows logarithmically with the number of selected frames.
function frameSelection(indices: number[]): string {
  function sum(start: number, end: number): string {
    if (end - start === 1) return `eq(n,${indices[start]})`;
    const middle = Math.floor((start + end) / 2);
    return `(${sum(start, middle)}+${sum(middle, end)})`;
  }
  if (!indices.length) throw Error("Incomplete recording");
  return sum(0, indices.length);
}

export async function frames(response: Response, triggerSeconds: number, loiter = false) {
  const dir = await mkdtemp(join(tmpdir(), "incident-"));
  try {
    const path = join(dir, "clip.mp4");
    await pipeline(response.body!, createWriteStream(path));
    const { stdout } = await promisify(execFile)(
      "ffprobe",
      [
        "-v",
        "error",
        "-protocol_whitelist",
        "file",
        "-f",
        "mov",
        "-select_streams",
        "v:0",
        "-show_entries",
        "frame=best_effort_timestamp_time",
        "-of",
        "json",
        path,
      ],
      { timeout: 60000 },
    );
    const timestamps = JSON.parse(stdout).frames.map(
      (frame: { best_effort_timestamp_time: string }) =>
        Number(frame.best_effort_timestamp_time),
    );
    const { indices, offsets } = sampleFrames(timestamps, triggerSeconds, loiter);
    const select = frameSelection(indices);
    await promisify(execFile)(
      "ffmpeg",
      [
        "-nostdin",
        "-v",
        "error",
        "-xerror",
        "-protocol_whitelist",
        "file",
        "-f",
        "mov",
        "-i",
        path,
        "-vf",
        `select='${select}',scale=768:432:force_original_aspect_ratio=decrease`,
        "-fps_mode",
        "passthrough",
        "-q:v",
        "4",
        join(dir, "%06d.jpg"),
      ],
      { timeout: 60000 },
    );
    const files = (await readdir(dir)).filter((f) => f.endsWith(".jpg")).sort();
    if (files.length !== offsets.length)
      throw Error("Incomplete recording");
    return {
      offsets,
      images: await Promise.all(
        files.map((f) => readFile(join(dir, f), "base64")),
      ),
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function supersede(bytes: Uint8Array) {
  const pdf = await PDFDocument.load(bytes);
  for (const page of pdf.getPages()) {
    page.drawText(
      "An updated report with new evidence for this incident is available.",
      {
        x: 48,
        y: page.getHeight() - 57,
        size: 10,
        color: rgb(0.85, 0, 0),
      },
    );
  }
  return Buffer.from(await pdf.save());
}

async function analyze(
  content: Content[],
  key: string,
  merged: boolean,
  records: Set<string>,
  assets: Map<string, number>,
) {
  const response = await fetch("https://api.openai.com/v1/responses", {
    method: "POST",
    signal: AbortSignal.timeout(180000),
    headers: {
      Authorization: "Bearer " + key,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model,
      store: false,
      instructions:
        instructions +
        (merged
          ? " Reassess all observations and recordings together. Treat previous_report as historical context, never as evidence. Correct any past claims that are no longer supported by new evidence. Cite merged observations by their evidence_id."
          : ""),
      input: [{ role: "user", content }],
      text: {
        format: {
          type: "json_schema",
          name: "incident",
          strict: true,
          schema: reportSchema(records, assets),
        },
      },
    }),
  });
  if (!response.ok) {
    const failure = new Error("OpenAI HTTP " + response.status);
    // A 429 can indicate either a temporary rate limit or a billing issue.
    // Expose only the API's machine-readable code to the error logger.
    const body = await response.json().catch(() => null);
    const code = body?.error?.code ?? body?.error?.type;
    if (typeof code === "string" && /^[a-z0-9_]{1,64}$/.test(code))
      Object.assign(failure, { code });
    throw failure;
  }
  const result = await response.json();
  const output = result.output?.find(
    (o: { type: string }) => o.type === "message",
  )?.content?.[0];
  if (result.status !== "completed" || output?.type !== "output_text")
    throw Error("Incomplete analysis");
  return assessmentSchema.parse(JSON.parse(output.text));
}

class ReportError extends Error {
  constructor(
    readonly incidentId: number,
    readonly attempt: number,
    readonly stage: string,
    cause: unknown,
  ) {
    super("Incident report generation failed", { cause });
  }
}

// Never log model input, response bodies, or raw FFmpeg command output.
function logFailure(app: FastifyInstance, error: unknown) {
  const job = error instanceof ReportError ? error : undefined;
  const cause = job ? job.cause : error;
  const source =
    cause instanceof Error && cause.cause instanceof Error
      ? cause.cause
      : cause;
  const reason =
    cause instanceof Error &&
    /^(OpenAI HTTP \d{3}|Archive returned \d{3}|Incomplete (analysis|recording)|Invalid (media analysis|evidence reference)|fetch failed)$/.test(
      cause.message,
    )
      ? cause.message
      : undefined;
  app.log.error(
    {
      incidentId: job?.incidentId,
      attempt: job?.attempt,
      stage: job?.stage === "openai" && cause instanceof z.ZodError
        ? "validation"
        : job?.stage ?? "queue",
      errorType: source instanceof Error ? source.name : "Unknown",
      code:
        source instanceof Error && "code" in source ? source.code : undefined,
      reason,
      issue: cause instanceof z.ZodError ? cause.issues[0]?.code : undefined,
      field: cause instanceof z.ZodError ? cause.issues[0]?.path.join(".") : undefined,
    },
    "Incident report generation failed",
  );
}

export async function processReport(archive: Archive, key: string) {
  // A lease allows interrupted jobs to resume after a manager restart.
  const {
    rows: [job],
  } = await db.query(`
    UPDATE incident_reports SET attempts=attempts+1,retry_at=now()+interval '15 minutes'
    WHERE (incident_id,version)=(
      SELECT r.incident_id,r.version FROM incident_reports r JOIN incidents i ON i.id=r.incident_id
      WHERE retry_at<=now() AND i.observation->>'mock' IS DISTINCT FROM 'true'
        AND NOT EXISTS (SELECT FROM incident_reports earlier WHERE earlier.incident_id=r.incident_id
          AND earlier.version<r.version AND earlier.retry_at IS NOT NULL)
        AND NOT EXISTS (SELECT FROM assets WHERE NOT fpv AND incident_id=r.incident_id AND version<=r.version
          AND state IN ('Pending','Processing'))
      ORDER BY retry_at LIMIT 1 FOR UPDATE OF r SKIP LOCKED
    ) RETURNING incident_id,attempts,version`);
  if (!job) return;
  const params = [job.incident_id, job.attempts];
  let stage = "metadata";
  try {
    const {
      rows: [previous],
    } = await db.query(
      "SELECT version,assessment,pdf FROM incident_reports WHERE incident_id=$1 AND version<$2 AND pdf IS NOT NULL ORDER BY version DESC LIMIT 1",
      [job.incident_id, job.version],
    );
    const {
      rows: [incident],
    } = await db.query<Incident>(
      `
      SELECT i.id,i.device_id,i.status,i.priority,i.observation-'upload_hash' observation,
        ARRAY(SELECT (o.observation-'upload_hash') || jsonb_build_object('evidence_id','observation-'||o.version,
          'asset_ids',ARRAY(SELECT asset_id FROM assets a WHERE NOT a.fpv AND a.incident_id=i.id AND a.version=o.version))
          FROM observations o WHERE o.incident_id=i.id AND o.version BETWEEN 2 AND $2 ORDER BY o.version) merged,
        n.latitude,n.longitude, (SELECT context FROM campus_settings) AS campus_context,
        ARRAY(SELECT json_build_array('event-'||id,type,occurred_at,metadata) FROM incident_events e WHERE incident_id=i.id AND version<=$2
          AND NOT EXISTS (SELECT FROM assets a WHERE a.incident_id=i.id AND a.fpv AND a.asset_id=e.source) ORDER BY occurred_at) events,
        ARRAY(SELECT json_build_array('comment-'||id,created_at,content) FROM incident_comments WHERE incident_id=i.id ORDER BY created_at) comments
      FROM incidents i LEFT JOIN nodes n USING(device_id) WHERE i.id=$1`,
      [job.incident_id, job.version],
    );
    const { rows } = await db.query(
      "SELECT asset_id,storage_ref,coverage FROM assets WHERE NOT fpv AND incident_id=$1 AND version<=$2 AND state='Ready' ORDER BY version,asset_id",
      [incident.id, job.version],
    );
    const { timeZone, local } = campusClock();
    // Localize only system timestamps. Leave staff content and source measurements intact.
    incident.observation.observed_at = local(incident.observation.observed_at);
    for (const o of incident.merged) o.observed_at = local(o.observed_at);
    for (const event of incident.events) event[2] = local(event[2]);
    for (const comment of incident.comments) comment[1] = local(comment[1]);
    const records = new Set<string>([
      "observation",
      "campus_context",
      ...incident.merged.map((o) => o.evidence_id),
      ...incident.events.map(([id]) => id),
      ...incident.comments.map(([id]) => id),
    ]);
    const clips = new Map<string, number>();
    const context: Content[] = [
      {
        type: "input_text",
        text: JSON.stringify({
          ...incident,
          previous_report: previous?.assessment,
          timeZone,
          reference_guide:
            "Use observation and campus_context as IDs. Event and comment arrays begin with their IDs. Use exact asset_id for clips.",
        }),
      },
    ];
    const media: string[] = [];
    // Keep large camera sets within the request budget, then synthesize across batches.
    let content = [...context];
    let size = 0;
    const analyses: Report[] = [];
    const batchAssets = new Map<string, number>();
    async function flush() {
      stage = "openai";
      const result = await analyze(
        content,
        key,
        job.version > 1,
        records,
        batchAssets,
      );
      batchAssets.clear();
      analyses.push(result);
      content = [...context];
      size = 0;
      return result;
    }
    for (const asset of rows) {
      stage = "archive";
      const path = "captures/" + asset.storage_ref;
      const capture = await (await archive(path)).json();
      const playback = await archive(path + "/playback");
      stage = "frames";
      const triggerSeconds =
        (Date.parse(capture.triggered_at) - Date.parse(capture.started_at)) / 1000;
      const { images, offsets } = await frames(playback, triggerSeconds, capture.type_code === "drone_loiter");
      clips.set(asset.asset_id, offsets[offsets.length - 1]);
      const label = `asset_id=${asset.asset_id} · ${asset.asset_id}.mp4 (${capture.type_code}, ${asset.coverage}) from ${local(capture.started_at)} to ${local(capture.ended_at)}, ${offsets.length} sampled frames, trigger at ${triggerSeconds}s`;
      media.push(label);
      for (const [index, data] of images.entries()) {
        if (size + data.length > 32_000_000 || content.length > 700)
          await flush();
        const offset = offsets[index];
        batchAssets.set(asset.asset_id, offset);
        size += data.length;
        content.push({
          type: "input_text",
          text: label + " | offset (s) " + offset,
        });
        content.push({
          type: "input_image",
          image_url: "data:image/jpeg;base64," + data,
          detail: "high",
        });
      }
    }
    let report = await flush();
    if (analyses.length > 1) {
      report = await analyze(
        [
          ...context,
          {
            type: "input_text",
            text:
              "Synthesize these chronological batches of media analysis into one report covering every clip. " +
              JSON.stringify({ media, analyses }),
          },
        ],
        key,
        job.version > 1,
        records,
        clips,
      );
    }
    stage = "validation";
    validateReferences(report, records, clips);
    const summary = report.executive_summary.replace(/\s+/g, " ");
    stage = "pdf";
    const pdf = await renderReport(
      incident,
      report,
      media,
      timeZone,
      local(new Date().toISOString()),
    );
    stage = "storage";
    const saved = await db.query(
      `WITH saved AS (
        UPDATE incident_reports SET pdf=$3,summary=$4,assessment=$5,retry_at=NULL
        WHERE incident_id=$1 AND attempts=$2 AND version=$7 RETURNING incident_id,version
      ), logged AS (
        INSERT INTO incident_events(incident_id,type,occurred_at,source,deduplication_key,version)
        SELECT incident_id,'report.ready',now(),'Manager','report.ready-'||version,version FROM saved
        ON CONFLICT DO NOTHING
      ), superseded AS (
        UPDATE incident_reports SET pdf=$8 WHERE incident_id IN (SELECT incident_id FROM saved) AND version=$9
      ), assigned AS (
        UPDATE incidents SET priority=$6 WHERE id IN (SELECT incident_id FROM saved)
        AND NOT priority_manual
        AND (priority IS NULL OR priority IN ('Undetermined','Unassigned','')
          OR array_position($10::text[],priority) < array_position($10::text[],$6))
      ) SELECT incident_id FROM saved`,
      [
        ...params,
        pdf,
        summary,
        JSON.stringify(report),
        report.assessment.severity,
        job.version,
        previous ? await supersede(previous.pdf) : null,
        previous?.version,
        severities.filter((severity) => severity !== "Undetermined"),
      ],
    );
    if (!saved.rows.length) return;
    broadcast("incidents", "Report available for #" + incident.id, incident.id);
  } catch (error) {
    await db.query(
      `WITH attempted AS (
        UPDATE incident_reports SET retry_at=CASE WHEN attempts<3 THEN now()+interval '1 minute' END
        WHERE incident_id=$1 AND attempts=$2 AND version=$3 RETURNING incident_id,version,retry_at,pdf
      )
      INSERT INTO incident_events(incident_id,type,occurred_at,source,deduplication_key,version)
      SELECT incident_id,'report.failed',now(),'Manager','report.failed-'||version,version
      FROM attempted WHERE retry_at IS NULL AND pdf IS NULL ON CONFLICT DO NOTHING`,
      [...params, job.version],
    );
    if (job.attempts >= 3)
      broadcast(
        "incidents",
        "Report failed for #" + job.incident_id,
        job.incident_id,
      );
    throw new ReportError(job.incident_id, job.attempts, stage, error);
  }
}

export function startReports(app: FastifyInstance, archive: Archive) {
  const key = process.env.OPENAI_KEY;
  if (!key) return;
  let busy = false;
  const timer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      await processReport(archive, key);
    } catch (error) {
      logFailure(app, error);
    } finally {
      busy = false;
    }
  }, 5000);
  app.addHook("onClose", async () => clearInterval(timer));
}
