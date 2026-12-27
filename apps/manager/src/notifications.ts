import type { WebSocket } from "ws";
import type { FastifyReply, FastifyRequest } from "fastify";
import { createHash } from "node:crypto";

type Viewer = { session: string; username: string };
const viewers = new Map<WebSocket, Viewer>();
const updates = new Set<WebSocket>();
let pending: NodeJS.Timeout | undefined;

function send(socket: WebSocket, type: string, message?: string, incidentId?: number) {
  if (socket.readyState !== socket.OPEN) return;
  if (socket.bufferedAmount > 65536) return socket.terminate();
  socket.send(JSON.stringify({ type, message, incidentId }));
}

export async function checkOrigin(req: FastifyRequest, res: FastifyReply) {
  const { origin, host } = req.headers;
  const local = host === "127.0.0.1:8080" && origin === "http://" + host;
  if (!local && origin !== "https://" + host) return res.code(403).send();
}

export function sessionViewer(req: FastifyRequest): Viewer {
  const session = createHash("sha256").update(req.cookies.session!).digest("hex");
  return { session, username: req.user.username };
}

export function registerSocket(socket: WebSocket, viewer: Viewer, expires: Date) {
  viewers.set(socket, viewer);
  const timer = setTimeout(() => socket.close(1008), expires.getTime() - Date.now());
  socket.on("error", () => socket.terminate());
  socket.once("close", () => {
    clearTimeout(timer);
    viewers.delete(socket);
    updates.delete(socket);
  });
}

export function watch(socket: WebSocket, viewer: Viewer, expires: Date) {
  registerSocket(socket, viewer, expires);
  updates.add(socket);
  send(socket, "ready");
}

export function revoke(field: keyof Viewer, value: string) {
  for (const [socket, viewer] of viewers)
    if (viewer[field] === value) socket.close(1008);
}

export function broadcast(type: "heartbeat" | "incidents" | "inventory" | "sensors", message?: string, incidentId?: number) {
  for (const socket of updates) send(socket, type, message, incidentId);
}

// A fleet of sensors can report metrics simultaneously.
export function sensorsChanged() {
  pending ??= setTimeout(() => {
    pending = undefined;
    broadcast("sensors");
  }, 1000);
}
