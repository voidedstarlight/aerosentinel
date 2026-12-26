export type NodeInfo = {
  sources: { name: string; status: string; stream: string; streamable: boolean; aspect_ratio?: number | null }[];
  device_id: string;
  zone_id: string;
  ip: string;
  enabled: boolean;
  enrolled_at: string | null;
  token_expires: string | null;
  last_seen: string | null;
  pending: number | null;
};
export type BoundingBox = { x: number; y: number; width: number; height: number };
export type Observation = {
  schema_version: 2;
  device_id: string;
  zone_id: string;
  source_id: string;
  observed_at: string;
  mock: boolean;
  rule_revision: string;
  event_id: string;
  upload_hash?: string;
  asset_ids: string[];
} & (
  | {
      source_type: "thermal";
      type: "thermal.temperature_anomaly";
      data: {
        temperature_c: number;
        background_c: number;
        delta_c: number;
        threshold_c: number;
        bounding_boxes: BoundingBox[];
      };
    }
  | {
      source_type: "visible";
      type: "visible.person_detected";
      data: { count: number; confidence: number; bounding_boxes: BoundingBox[] };
    }
  | {
      source_type: "visible";
      type: "visible.large_motion";
      data: { changed_area_ratio: number; threshold_ratio: number; duration_ms: number };
    }
  | {
      source_type: "audio";
      type: "audio.level_anomaly";
      data: { peak_dbfs: number; background_dbfs: number; delta_db: number; duration_ms: number };
    }
);
export type Incident = {
  id: number;
  status: string;
  device_id: string;
  received_at: string;
  observation: Observation;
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
