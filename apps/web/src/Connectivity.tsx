export type Service = { online: boolean; version: string | null };

export function Connectivity({ online }: { online: boolean }) {
  return (
    <span className="connectivity">
      <span aria-hidden="true" className={online ? "dot online" : "dot"} />
      {online ? "Online" : "Offline"}
    </span>
  );
}

export function ServiceStatus({ name, service }: { name: string; service?: Service | null }) {
  return (
    <div className="service-status">
      <strong>{name}</strong>
      {service ? <Connectivity online={service.online} /> : <span>{service === null ? "Unavailable" : "Checking…"}</span>}
      <span className="muted">Version {service?.version ?? "—"}</span>
    </div>
  );
}
