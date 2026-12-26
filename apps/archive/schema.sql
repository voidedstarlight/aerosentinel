BEGIN;
CREATE TABLE IF NOT EXISTS capture_types (
  code text PRIMARY KEY,
  profile text NOT NULL CHECK (profile IN ('video', 'original'))
);
INSERT INTO capture_types VALUES
  ('fixed_visible','video'), ('fixed_thermal','video'),
  ('drone_loiter','video'), ('drone_fpv','video')
ON CONFLICT DO NOTHING;

CREATE TABLE IF NOT EXISTS sources (
  id text PRIMARY KEY,
  device_id text NOT NULL,
  channel text NOT NULL,
  UNIQUE(device_id,channel)
);
CREATE TABLE IF NOT EXISTS capture_requests (
  id uuid PRIMARY KEY,
  incident_id integer NOT NULL,
  triggered_at timestamptz NOT NULL,
  requested_ms integer CHECK (requested_ms > 0)
);
CREATE INDEX IF NOT EXISTS requests_by_incident ON capture_requests(incident_id);
CREATE TABLE IF NOT EXISTS captures (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id uuid NOT NULL REFERENCES capture_requests,
  source_id text NOT NULL REFERENCES sources,
  type_code text NOT NULL REFERENCES capture_types,
  started_at timestamptz NOT NULL,
  ended_at timestamptz CHECK (ended_at >= started_at),
  uncertainty_ms integer CHECK (uncertainty_ms >= 0),
  coverage text NOT NULL CHECK (coverage IN ('complete','partial','unknown')),
  metadata jsonb NOT NULL,
  UNIQUE(request_id,source_id,type_code)
);
CREATE TABLE IF NOT EXISTS media_files (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  capture_id uuid NOT NULL REFERENCES captures,
  role text NOT NULL CHECK (role IN ('original','playback','sidecar')),
  derived_from_file_id uuid REFERENCES media_files,
  storage_key text NOT NULL UNIQUE,
  content_type text NOT NULL,
  bytes bigint NOT NULL CHECK (bytes > 0),
  sha256 text NOT NULL,
  state text NOT NULL CHECK (state IN ('uploading','processing','ready','failed','mismatch')),
  verified_at timestamptz,
  created_at timestamptz DEFAULT now(),
  duration_ms bigint,
  profile text NOT NULL,
  error text
);
CREATE UNIQUE INDEX IF NOT EXISTS one_video_per_capture ON media_files(capture_id,role)
  WHERE role IN ('original','playback') AND state <> 'mismatch';
CREATE TABLE IF NOT EXISTS media_streams (
  file_id uuid REFERENCES media_files,
  stream_index integer,
  codec text,
  kind text NOT NULL,
  properties jsonb NOT NULL,
  PRIMARY KEY(file_id,stream_index)
);
COMMIT;
