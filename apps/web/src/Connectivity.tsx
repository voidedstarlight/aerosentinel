export type Service = {
  online: boolean;
  ip?: string | null;
  version: string | null;
  metrics?: {
    cpu_count: number;
    memory_total_bytes: number;
    host_uptime_seconds: number;
    storage_free_bytes?: number | null;
  } | null;
};

export function Connectivity({ online }: { online: boolean }) {
  return (
    <span className="connectivity">
      <span aria-hidden="true" className={online ? "dot online" : "dot"} />
      {online ? "Online" : "Offline"}
    </span>
  );
}

export function ServiceStatus({ name, service }: { name: string; service?: Service | null }) {
  const host = service?.metrics;
  const seconds = host?.host_uptime_seconds ?? 0;
  const up = seconds < 60 ? seconds + "s" : Math.floor(seconds / 3600) + "h " + Math.floor(seconds / 60) % 60 + "m";
  return (
    <div className="service-status">
      <strong>{name}</strong>
      {service ? <Connectivity online={service.online} /> : <span>{service === null ? "Unavailable" : "Checking…"}</span>}
      <span className="muted">Up {host ? up : "—"}</span>
      <span className="service-details">
        <span>{host ? (host.memory_total_bytes / 2 ** 30).toFixed(2) : "—"} GiB RAM</span>
        <span>{host?.cpu_count ?? "—"} CPU cores</span>
        <span>Version {service?.version ?? "—"}</span>
        {host?.storage_free_bytes != null &&
          <span>{(host.storage_free_bytes / 2 ** 30).toFixed(1)} GiB free</span>}
      </span>
    </div>
  );
}
