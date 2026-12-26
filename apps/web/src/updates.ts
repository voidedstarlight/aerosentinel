type Resource = "incidents" | "sensors";
const listeners = new Map<() => void, Resource>();
let socket: WebSocket | undefined;
let ready = false;
let retry = 1000;
let reconnect: number;
let watchdog: number;
let fallback: number | undefined;

function refresh(resource?: Resource) {
  for (const [load, kind] of listeners)
    if (!resource || kind === resource) load();
}

function poll() {
  if (fallback !== undefined) return;
  refresh();
  fallback = window.setInterval(refresh, 5000);
}

function connect() {
  const protocol = location.protocol === "https:" ? "wss:" : "ws:";
  const current = new WebSocket(protocol + "//" + location.host + "/api/updates/socket");
  socket = current;
  function disconnected() {
    if (socket !== current) return;
    socket = undefined;
    ready = false;
    clearTimeout(watchdog);
    current.close();
    poll();
    reconnect = window.setTimeout(connect, retry);
    retry = Math.min(retry * 2, 30000);
  }
  watchdog = window.setTimeout(disconnected, 5000);
  current.onclose = disconnected;
  current.onmessage = ({ data }) => {
    if (socket !== current) return;
    const { type, message, incidentId } = JSON.parse(data);
    if (message) notice?.(message, type === "incidents" ? incidentId : undefined);
    if (type === "ready") {
      ready = true;
      retry = 1000;
      clearInterval(fallback);
      fallback = undefined;
      refresh();
    } else if (type === "incidents" || type === "inventory") {
      // Sensor records also include their open incident IDs.
      refresh();
    } else if (type === "sensors") refresh("sensors");
    clearTimeout(watchdog);
    watchdog = window.setTimeout(disconnected, 45000);
  };
}

export function subscribe(resource: Resource, load: () => void) {
  listeners.set(load, resource);
  if (ready || fallback !== undefined) load();
  return () => {
    listeners.delete(load);
  };
}

// The signed-in shell owns one connection across route changes.
let notice: ((message: string, incidentId?: number) => void) | undefined;
export function onNotice(show: NonNullable<typeof notice>) {
  notice = show;
  connect();
  return () => {
    notice = undefined;
    clearTimeout(watchdog);
    clearTimeout(reconnect);
    clearInterval(fallback);
    fallback = undefined;
    ready = false;
    retry = 1000;
    const old = socket;
    socket = undefined;
    old?.close();
  };
}
