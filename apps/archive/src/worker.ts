import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { open, rename, rm, stat } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import type { Pool, PoolClient } from "pg";
import type { FastifyBaseLogger } from "fastify";

const execute = promisify(execFile);
const inputOptions = [
  "-protocol_whitelist",
  "file",
  "-format_whitelist",
  "mov,matroska,webm,avi,mpegts,h264,hevc",
];
async function digest(path: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}
async function probe(path: string) {
  const { stdout } = await execute(
    "ffprobe",
    [
      "-v",
      "error",
      ...inputOptions,
      "-show_entries",
      "format=duration:stream=index,codec_type,codec_name,width,height,pix_fmt,avg_frame_rate,time_base,sample_rate,channels",
      "-of",
      "json",
      path,
    ],
    { timeout: 30000 },
  );
  return JSON.parse(stdout);
}
async function saveStreams(
  client: PoolClient,
  id: string,
  info: Awaited<ReturnType<typeof probe>>,
) {
  for (const stream of info.streams) {
    await client.query("INSERT INTO media_streams VALUES ($1,$2,$3,$4,$5)", [
      id,
      stream.index,
      stream.codec_name,
      stream.codec_type,
      stream,
    ]);
  }
  const seconds = Number(info.format.duration);
  if (Number.isFinite(seconds))
    await client.query("UPDATE media_files SET duration_ms=$2 WHERE id=$1", [
      id,
      Math.round(seconds * 1000),
    ]);
}

async function transcode(db: Pool, root: string, id: string, path: string) {
  const original = await probe(path);
  const outputId = randomUUID();
  const key = "playback/" + id + ".mp4";
  const temp = root + "/playback/" + id + ".tmp.mp4";
  try {
    await execute(
      "ffmpeg",
      [
        "-nostdin",
        "-y",
        "-v",
        "error",
        "-xerror",
        ...inputOptions,
        "-i",
        path,
        "-map",
        "0:V:0",
        "-an",
        "-map_metadata",
        "-1",
        "-map_chapters",
        "-1",
        "-vf",
        "scale=w='min(1920,iw)':h='min(1080,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2",
        "-c:v",
        "libx264",
        "-threads",
        "2",
        "-preset",
        "veryfast",
        "-pix_fmt",
        "yuv420p",
        "-crf",
        "23",
        "-maxrate",
        "4M",
        "-bufsize",
        "8M",
        "-movflags",
        "+faststart",
        temp,
      ],
      { timeout: 1800000 },
    );
    const playback = await probe(temp);
    if (!playback.streams.length) throw new Error("Empty playback");
    const hash = await digest(temp);
    const size = (await stat(temp)).size;
    const client = await db.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `
        INSERT INTO media_files(id,capture_id,role,derived_from_file_id,storage_key,content_type,bytes,sha256,state,verified_at,profile)
        SELECT $2,capture_id,'playback',id,$3,'video/mp4',$4,$5,'ready',now(),'h264-1080p-v1'
        FROM media_files WHERE id=$1`,
        [id, outputId, key, size, hash],
      );
      await saveStreams(client, id, original);
      await saveStreams(client, outputId, playback);
      await client.query("UPDATE media_files SET state='ready' WHERE id=$1", [
        id,
      ]);
      await rename(temp, root + "/" + key);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  } finally {
    await rm(temp, { force: true });
  }
}

// One worker per pilot archive. Recheck length on disk so a restart between
// the last PATCH and processing cannot strand a completed upload.
export async function runWorker(
  db: Pool,
  root: string,
  log: FastifyBaseLogger,
) {
  for (;;) {
    try {
      const pending = await db.query(
        "SELECT * FROM media_files WHERE state IN ('uploading','processing') ORDER BY created_at",
      );
      for (const file of pending.rows) {
        try {
          const path = root + "/" + file.storage_key;
          if ((await stat(path)).size !== Number(file.bytes)) continue;
          const handle = await open(path, "r");
          try {
            await handle.sync();
          } finally {
            await handle.close();
          }
          if ((await digest(path)) !== file.sha256) {
            await db.query(
              "UPDATE media_files SET state='mismatch',error='Checksum mismatch' WHERE id=$1",
              [file.id],
            );
            continue;
          }
          const video = file.profile === "video";
          await db.query(
            "UPDATE media_files SET verified_at=now(),state=$2 WHERE id=$1",
            [file.id, video ? "processing" : "ready"],
          );
          if (video) {
            try {
              await transcode(db, root, file.id, path);
            } catch (error) {
              log.error({ error, file: file.id }, "Playback processing failed");
              await db.query(
                "UPDATE media_files SET state='failed',error='Playback processing failed' WHERE id=$1",
                [file.id],
              );
            }
          }
        } catch (err) {
          log.error(
            { err, file: file.id },
            "Could not verify original, will retry",
          );
        }
      }
    } catch (error) {
      log.error(error);
    }
    await delay(1500);
  }
}
