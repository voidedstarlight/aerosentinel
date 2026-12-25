export type NodeInfo = {
  sources: { name: string; status: string; stream: string; streamable: boolean }[];
  device_id: string;
  zone_id: string;
  ip: string;
  enabled: boolean;
  enrolled_at: string | null;
  token_expires: string | null;
  last_seen: string | null;
  pending: number | null;
};
export type Incident = {
  id: number;
  status: string;
  device_id: string;
  received_at: string;
  observation: {
    zone_id: string;
    value: number;
    observed_at: string;
    mock?: boolean;
    quality: { calibration: string; clock_synced: boolean };
    rule_revision: string;
    event_id: string;
  };
  assets: { asset_id: string; state: string }[] | null;
  history:
    | { username: string; note: string; status: string; updated_at: string }[]
    | null;
};
export type GroundStation = {
  station_id: string;
  enrolled: boolean;
  enrollment_expires: string | null;
};

export type Dashboard = {
  groundPath: string;
  feeds?: {
    station: string;
    status: "off" | "starting" | "live" | "interrupted";
    updatedAt: string;
  }[];
  groundStations?: GroundStation[];
  user: { username: string; admin: boolean };
  connected: boolean;
  nodes: NodeInfo[];
  cases: Incident[];
};
