import { basename } from "node:path";
import Fastify from "fastify";
import fastifyStatic from "@fastify/static";
import { FileStore } from "@tus/file-store";
import { Server, type Upload } from "@tus/server";
import { randomUUID } from "node:crypto";
import { readFileSync, mkdirSync } from "node:fs";
import { Pool } from "pg";
import { z } from "zod";
import { runWorker } from "./worker";

const root = process.env.MEDIA_ROOT || "/archive-data";
const token =
  process.env.ARCHIVE_TOKEN || readFileSync("/archive-secrets/token", "utf8");
if (!token.trim()) throw new Error("Missing archive token");
const db = new Pool({
  user: "archive",
  password:
    process.env.PGPASSWORD || readFileSync("/archive-secrets/password", "utf8"),
});
const app = Fastify({ logger: true });
const name = z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/);
const timestamp = z.iso.datetime({ offset: true });
const capture = z.object({
  requestId: z.uuid(),
  incidentId: z.int().positive(),
  triggeredAt: timestamp,
  requestedMs: z.int().positive().optional(),
  sourceId: name,
  deviceId: name,
  channel: name,
  type: name,
  startedAt: timestamp,
  endedAt: timestamp.optional(),
  uncertaintyMs: z.int().nonnegative().optional(),
  coverage: z.enum(["unknown", "complete", "partial"]).default("unknown"),
  metadata: z.record(z.string(), z.unknown()).default({}),
});
const uploadMetadata = z.object({
  captureId: z.uuid(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  role: z.enum(["original", "sidecar"]).default("original"),
  contentType: z.string().regex(/^[\w.+-]+\/[\w.+-]+$/),
});

app.addHook("onRequest", async (req, reply) => {
  if (req.headers.authorization !== "Bearer " + token)
    return reply.code(401).send();
});

app.get(
  "/archive/capture-types",
  async () =>
    (await db.query("SELECT code, profile FROM capture_types ORDER BY code"))
      .rows,
);

app.post("/archive/captures", async (req, reply) => {
  const parsed = capture.safeParse(req.body);
  if (!parsed.success) return reply.code(400).send(parsed.error.issues);
  const c = parsed.data;
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      "INSERT INTO sources VALUES ($1,$2,$3) ON CONFLICT DO NOTHING",
      [c.sourceId, c.deviceId, c.channel],
    );
    await client.query(
      "INSERT INTO capture_requests VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING",
      [c.requestId, c.incidentId, c.triggeredAt, c.requestedMs],
    );
    const result = await client.query(
      `
      INSERT INTO captures(request_id,source_id,type_code,started_at,ended_at,uncertainty_ms,coverage,metadata)
      SELECT r.id,s.id,$8,$9,$10,$11,$12,$13 FROM capture_requests r CROSS JOIN sources s
      WHERE r.id=$1 AND r.incident_id=$2 AND r.triggered_at=$3 AND r.requested_ms IS NOT DISTINCT FROM $4
        AND s.id=$5 AND s.device_id=$6 AND s.channel=$7
      ON CONFLICT(request_id,source_id,type_code) DO UPDATE SET source_id=excluded.source_id
        WHERE captures.started_at=excluded.started_at AND captures.ended_at IS NOT DISTINCT FROM excluded.ended_at
          AND captures.metadata=excluded.metadata AND captures.coverage=excluded.coverage
          AND captures.uncertainty_ms IS NOT DISTINCT FROM excluded.uncertainty_ms
      RETURNING id`,
      [
        c.requestId,
        c.incidentId,
        c.triggeredAt,
        c.requestedMs,
        c.sourceId,
        c.deviceId,
        c.channel,
        c.type,
        c.startedAt,
        c.endedAt,
        c.uncertaintyMs,
        c.coverage,
        c.metadata,
      ],
    );
    if (!result.rowCount) {
      await client.query("ROLLBACK");
      return reply
        .code(409)
        .send({ error: "Conflicting source, request or capture" });
    }
    await client.query("COMMIT");
    return result.rows[0];
  } catch (error: any) {
    await client.query("ROLLBACK");
    if (["23503", "23514", "22003", "22008"].includes(error.code))
      return reply
        .code(400)
        .send({ error: "Unknown type or invalid capture values" });
    throw error;
  } finally {
    client.release();
  }
});

// The tus resource ID is also the original file ID. Keep its bytes and
// offset metadata in place so HEAD still works after processing.
class ArchiveStore extends FileStore {
  override async create(file: Upload) {
    const parsed = uploadMetadata.safeParse(file.metadata);
    if (!parsed.success || !file.size)
      throw { status_code: 400, body: "Invalid upload metadata or length" };
    const m = parsed.data;
    const created = await super.create(file);
    try {
      const result = await db.query(
        `
        INSERT INTO media_files(id,capture_id,role,storage_key,content_type,bytes,sha256,state,profile)
        SELECT $1,c.id,$3,$4,$5,$6,$7,'uploading',CASE WHEN $3='sidecar' THEN 'original' ELSE t.profile END
        FROM captures c JOIN capture_types t ON t.code=c.type_code WHERE c.id=$2
        ON CONFLICT DO NOTHING`,
        [
          file.id,
          m.captureId,
          m.role,
          "originals/" + file.id,
          m.contentType,
          file.size,
          m.sha256,
        ],
      );
      if (!result.rowCount)
        throw {
          status_code: 409,
          body: "Unknown capture or duplicate original",
        };
      return created;
    } catch (error) {
      await super.remove(file.id);
      throw error;
    }
  }
}

async function start() {
  await db.query(readFileSync(__dirname + "/schema.sql", "utf8"));
  mkdirSync(root + "/playback", { recursive: true });
  const store = new ArchiveStore({ directory: root + "/originals" });
  const path = "/archive/uploads";
  const tus = new Server({
    path,
    datastore: store,
    relativeLocation: true,
    namingFunction: () => randomUUID(),
    maxSize: 8 * 1024 ** 3,
  });
  app.addContentTypeParser(
    "application/offset+octet-stream",
    (_req, _stream, done) => done(null),
  );
  for (const url of [path, path + "/:id"]) {
    app.route({
      method: url === path ? ["POST", "OPTIONS"] : ["HEAD", "PATCH", "OPTIONS"],
      url,
      async handler(req, reply) {
        if (
          url !== path &&
          !z.uuid().safeParse((req.params as { id: string }).id).success
        )
          return reply.code(404).send();
        reply.hijack();
        await tus.handle(req.raw, reply.raw);
      },
    });
  }

  await app.register(fastifyStatic, { root: root + "/playback", serve: false });
  app.get<{ Params: { id: string } }>(
    "/archive/captures/:id",
    async (req, reply) => {
      if (!z.uuid().safeParse(req.params.id).success)
        return reply.code(404).send();
      const result = await db.query(
        `
      SELECT c.*,r.incident_id,r.triggered_at,r.requested_ms,
        ARRAY(SELECT (to_jsonb(f)-'storage_key') || jsonb_build_object('streams',
          ARRAY(SELECT properties FROM media_streams WHERE file_id=f.id ORDER BY stream_index))
          FROM media_files f WHERE f.capture_id=c.id ORDER BY f.created_at) files
      FROM captures c JOIN capture_requests r ON r.id=c.request_id WHERE c.id=$1`,
        [req.params.id],
      );
      return result.rows[0] ?? reply.code(404).send();
    },
  );
  app.get<{ Params: { id: string } }>(
    "/archive/captures/:id/playback",
    async (req, reply) => {
      if (!z.uuid().safeParse(req.params.id).success)
        return reply.code(404).send();
      const result = await db.query(
        "SELECT storage_key FROM media_files WHERE capture_id=$1 AND role='playback' AND state='ready'",
        [req.params.id],
      );
      if (!result.rowCount) return reply.code(404).send();
      return reply
        .header("Cache-Control", "private, no-store")
        .sendFile(basename(result.rows[0].storage_key));
    },
  );
  await app.listen({ host: "0.0.0.0", port: 1834 });
  await runWorker(db, root, app.log);
}
void start();
