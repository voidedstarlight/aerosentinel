import { spawn, execFile } from "node:child_process";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import type { FastifyInstance } from "fastify";
import { db } from "./store";
import { groundPath, recorderKey } from "./media";
import { saveFpv } from "./recordings";

type Flight = { mission_id: string; incident_id: number; airborne_at: Date };

async function capture(flight: Flight, signal: AbortSignal) {
  const dir = await mkdtemp(join(tmpdir(), "fpv-"));
  try {
    const parts: string[] = [];
    let partial = Date.now() - flight.airborne_at.getTime() > 5000;
    let start = new Date();
    while (!signal.aborted) {
      const file = parts.length + ".mp4";
      if (!parts.length) start = new Date();
      const child = spawn("ffmpeg", [
        "-nostdin", "-loglevel", "error", "-rtsp_transport", "tcp", "-timeout", "5000000",
        "-i", `rtsp://recorder:${recorderKey}@mediamtx:8554/${groundPath}`,
        "-map", "0:v:0", "-c:v", "copy", "-y", file,
      ], {cwd: dir, stdio: "ignore"});
      const stop = () => { child.kill("SIGINT"); };
      signal.addEventListener("abort", stop, {once:true});
      await new Promise<void>((resolve, reject) => {
        child.once("error", reject);
        child.once("close", () => resolve());
      });
      signal.removeEventListener("abort", stop);
      if (((await stat(join(dir,file)).catch(() => null))?.size ?? 0) > 1024) parts.push(file);
      if (!signal.aborted) {
        partial = true;
        await delay(1000, undefined, {signal}).catch(() => {});
      }
    }
    if (!parts.length) throw Error("No FPV footage received");
    const end = new Date();
    if (parts.length > 1) {
      await writeFile(join(dir,"parts.txt"), parts.map(p => "file " + p).join("\n"));
      await promisify(execFile)("ffmpeg", ["-nostdin","-v","error","-f","concat","-i","parts.txt","-c","copy","flight.mp4"], {cwd:dir});
    }
    await saveFpv(flight.incident_id, flight.mission_id, join(dir, parts.length > 1 ? "flight.mp4" : parts[0]), start, end, partial);
  } finally {
    await rm(dir,{recursive:true,force:true});
  }
}

// Reconcile committed timeline changes, including an already airborne mission on startup.
export function fpvRecorder(app: FastifyInstance, requestStream: (active: boolean) => void) {
  let active: {id:string; controller: AbortController} | undefined;
  let closed = false;
  let pending = Promise.resolve();
  function reconcile() {
    pending = pending.then(async () => {
      const {rows:[flight]} = await db.query<Flight>(
        "SELECT mission_id,incident_id,airborne_at FROM missions WHERE state='flying' AND airborne_at IS NOT NULL AND NOT verify_only"
      );
      if (closed || active?.id === flight?.mission_id) return;
      active?.controller.abort();
      active = undefined;
      requestStream(Boolean(flight));
      if (!flight) return;
      const controller = new AbortController();
      active = {id:flight.mission_id, controller};
      capture(flight,controller.signal).catch(error => app.log.error(error));
    }).catch(error => app.log.error(error));
    return pending;
  }
  app.addHook("onReady", reconcile);
  app.addHook("onClose", async () => {
    closed = true;
    requestStream(false);
    active?.controller.abort();
  });
  return reconcile;
}
