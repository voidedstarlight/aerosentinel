import type { WebSocket } from "ws";

type Viewer = { session: string; username: string };
const viewers = new Map<WebSocket, Viewer>();
let pending: NodeJS.Timeout | undefined;

function send(socket: WebSocket, type: string, message?: string, incidentId?: number) {
  if (socket.readyState !== socket.OPEN) return;
  if (socket.bufferedAmount > 65536) return socket.terminate();
  socket.send(JSON.stringify({ type, message, incidentId }));
}

export function watch(socket: WebSocket, viewer: Viewer, expires: Date) {
  viewers.set(socket, viewer);
  const timer = setTimeout(() => socket.close(1008), expires.getTime() - Date.now());
  socket.on("error", () => socket.terminate());
  socket.once("close", () => {
    clearTimeout(timer);
    viewers.delete(socket);
  });
  send(socket, "ready");
}

export function revoke(field: keyof Viewer, value: string) {
  for (const [socket, viewer] of viewers)
    if (viewer[field] === value) socket.close(1008);
}

export function broadcast(type: "heartbeat" | "incidents" | "inventory" | "sensors", message?: string, incidentId?: number) {
  for (const socket of viewers.keys()) send(socket, type, message, incidentId);
}

// A fleet of sensors can report metrics simultaneously.
export function sensorsChanged() {
  pending ??= setTimeout(() => {
    pending = undefined;
    broadcast("sensors");
  }, 1000);
}
