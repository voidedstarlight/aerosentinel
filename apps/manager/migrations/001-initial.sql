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
