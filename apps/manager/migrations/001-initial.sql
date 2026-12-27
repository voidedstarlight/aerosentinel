-- Initialisation sequence
CREATE TABLE IF NOT EXISTS users (
      username text PRIMARY KEY, password_hash text NOT NULL, admin boolean NOT NULL);
CREATE TABLE IF NOT EXISTS sessions (
      digest text PRIMARY KEY, username text REFERENCES users ON DELETE CASCADE, expires timestamptz NOT NULL);
CREATE TABLE IF NOT EXISTS nodes (
      device_id text PRIMARY KEY, zone_id text NOT NULL, ip inet UNIQUE NOT NULL,
      last_seen timestamptz, pending int);
CREATE TABLE IF NOT EXISTS incidents (
      id serial PRIMARY KEY, device_id text REFERENCES nodes, event_id text NOT NULL,
      observation jsonb NOT NULL, received_at timestamptz DEFAULT now(),
      status text DEFAULT 'Open', UNIQUE(device_id,event_id));
CREATE TABLE IF NOT EXISTS assets (
      incident_id int REFERENCES incidents, asset_id text, state text DEFAULT 'Pending',
      checksum text, storage_ref text, PRIMARY KEY(incident_id,asset_id));
CREATE TABLE IF NOT EXISTS revisions (
      id serial PRIMARY KEY, incident_id int REFERENCES incidents, username text REFERENCES users,
      status text, note text, updated_at timestamptz DEFAULT now());
ALTER TABLE nodes
  ADD COLUMN IF NOT EXISTS enabled boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS enrolled_at timestamptz,
  ADD COLUMN IF NOT EXISTS token_hash text UNIQUE,
  ADD COLUMN IF NOT EXISTS token_expires timestamptz;
CREATE TABLE IF NOT EXISTS ground_stations (
      station_id text PRIMARY KEY,
      enrollment_hash text UNIQUE,
      enrollment_expires timestamptz,
      password_hash text);
ALTER TABLE nodes ADD COLUMN IF NOT EXISTS sources jsonb NOT NULL DEFAULT '[]';

-- Add migrations below
-- Preserve existing administrators and give legacy staff least privilege.
ALTER TABLE users ADD COLUMN IF NOT EXISTS role text;
UPDATE users SET role = CASE WHEN admin THEN 'administrator' ELSE 'reviewer' END WHERE role IS NULL;
ALTER TABLE users ALTER COLUMN role SET NOT NULL;
ALTER TABLE users ADD COLUMN IF NOT EXISTS last_login timestamptz;
DO $$ BEGIN
  ALTER TABLE users ADD CONSTRAINT account_role CHECK (
    role IN ('administrator','maintenance','reviewer') AND admin = (role='administrator'));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

ALTER TABLE nodes ADD COLUMN IF NOT EXISTS system_info jsonb;

-- Preserve incident history when a sensor is renamed or removed.
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_constraint WHERE conrelid='incidents'::regclass
             AND conname='incidents_device_id_fkey' AND confdeltype <> 'n') THEN
    ALTER TABLE incidents DROP CONSTRAINT incidents_device_id_fkey,
      ADD CONSTRAINT incidents_device_id_fkey FOREIGN KEY (device_id)
      REFERENCES nodes(device_id) ON UPDATE CASCADE ON DELETE SET NULL;
  END IF;
END $$;

ALTER TABLE nodes
  ADD COLUMN IF NOT EXISTS longitude double precision CHECK (longitude BETWEEN -180 AND 180),
  ADD COLUMN IF NOT EXISTS latitude double precision CHECK (latitude BETWEEN -90 AND 90);

ALTER TABLE incidents ADD COLUMN IF NOT EXISTS priority text;
ALTER TABLE assets ADD COLUMN IF NOT EXISTS coverage text;
CREATE TABLE IF NOT EXISTS incident_events (
  id bigserial PRIMARY KEY,
  incident_id integer NOT NULL REFERENCES incidents,
  type text NOT NULL,
  occurred_at timestamptz NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  source text NOT NULL,
  metadata jsonb NOT NULL DEFAULT '{}',
  deduplication_key text NOT NULL,
  UNIQUE (incident_id,deduplication_key)
);
CREATE INDEX IF NOT EXISTS incident_timeline ON incident_events(incident_id,occurred_at,id);
CREATE TABLE IF NOT EXISTS incident_comments (
  id bigserial PRIMARY KEY,
  incident_id integer NOT NULL REFERENCES incidents,
  username text NOT NULL REFERENCES users,
  content text NOT NULL CHECK (length(trim(content)) BETWEEN 1 AND 4000),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS incident_discussion ON incident_comments(incident_id,created_at,id);

INSERT INTO incident_events(incident_id,type,occurred_at,source,deduplication_key)
SELECT id,'incident.raised',coalesce((observation->>'observed_at')::timestamptz,received_at),coalesce(device_id,'Deleted sensor'),'raised'
FROM incidents ON CONFLICT DO NOTHING;
INSERT INTO incident_events(incident_id,type,occurred_at,source,metadata,deduplication_key)
SELECT incident_id,'incident.updated',updated_at,username,jsonb_build_object('status',status,'note',note),'revision-'||id
FROM revisions ON CONFLICT DO NOTHING;

CREATE OR REPLACE FUNCTION record_revision() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO incident_events(incident_id,type,occurred_at,source,metadata,deduplication_key)
  VALUES(NEW.incident_id,'incident.updated',NEW.updated_at,NEW.username,
         jsonb_build_object('status',NEW.status,'note',NEW.note),'revision-'||NEW.id);
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER revision_event AFTER INSERT ON revisions
FOR EACH ROW EXECUTE FUNCTION record_revision();

CREATE TABLE IF NOT EXISTS incident_reports (
  incident_id integer PRIMARY KEY REFERENCES incidents ON DELETE CASCADE,
  attempts integer NOT NULL DEFAULT 0,
  retry_at timestamptz DEFAULT now(),
  summary text,
  pdf bytea
);

CREATE TABLE IF NOT EXISTS campus_settings (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    context text NOT NULL DEFAULT ''
);
INSERT INTO campus_settings DEFAULT VALUES ON CONFLICT DO NOTHING;

ALTER TABLE incident_reports ADD COLUMN IF NOT EXISTS assessment jsonb;
ALTER TABLE incidents ALTER COLUMN priority SET DEFAULT 'Undetermined';
UPDATE incidents SET priority='Moderate' WHERE priority='Medium';
