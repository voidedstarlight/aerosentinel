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

-- Preserve explicit staff choices, including Undetermined, and legacy assignments
-- that cannot be attributed to a saved report. Only classify existing rows once.
ALTER TABLE incidents ADD COLUMN IF NOT EXISTS priority_manual boolean;
UPDATE incidents i SET priority_manual =
  EXISTS (SELECT FROM revisions r WHERE r.incident_id=i.id
          AND r.note ~ '^(Severity|Priority) changed to ')
  OR (coalesce(i.priority,'') NOT IN ('','Unassigned','Undetermined')
      AND NOT EXISTS (SELECT FROM incident_reports r WHERE r.incident_id=i.id
                      AND r.assessment #>> '{assessment,severity}' = i.priority))
WHERE priority_manual IS NULL;
ALTER TABLE incidents ALTER COLUMN priority_manual SET DEFAULT false,
                      ALTER COLUMN priority_manual SET NOT NULL;

ALTER TABLE incidents ADD COLUMN IF NOT EXISTS version integer NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS latest_at timestamptz;
UPDATE incidents SET latest_at=coalesce((observation->>'observed_at')::timestamptz,received_at)
WHERE latest_at IS NULL;
CREATE INDEX IF NOT EXISTS incident_window ON incidents ((observation->>'zone_id'),latest_at)
WHERE status='Open';

CREATE TABLE IF NOT EXISTS observations (
  incident_id integer REFERENCES incidents ON DELETE CASCADE,
  version integer NOT NULL,
  device_id text REFERENCES nodes ON UPDATE CASCADE ON DELETE SET NULL,
  event_id text NOT NULL,
  observation jsonb NOT NULL,
  PRIMARY KEY (incident_id,version), UNIQUE(device_id,event_id)
);
INSERT INTO observations SELECT id,1,device_id,event_id,observation FROM incidents ON CONFLICT DO NOTHING;
ALTER TABLE assets ADD COLUMN IF NOT EXISTS version integer NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS source_name text,
  ADD COLUMN IF NOT EXISTS title text,
  ADD COLUMN IF NOT EXISTS started_at timestamptz,
  ADD COLUMN IF NOT EXISTS ended_at timestamptz;
UPDATE assets SET source_name=asset_id WHERE source_name IS NULL;
ALTER TABLE incident_events ADD COLUMN IF NOT EXISTS version integer NOT NULL DEFAULT 1;
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_attribute WHERE attrelid='incident_reports'::regclass AND attname='version') THEN
    ALTER TABLE incident_reports DROP CONSTRAINT incident_reports_pkey,
      ADD COLUMN version integer NOT NULL DEFAULT 1, ADD PRIMARY KEY(incident_id,version);
  END IF;
END $$;

-- Older managers queued every revision even without a key. Only untouched
-- queues are ambiguous. Preserve any incident with work already started.
DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_attribute WHERE attrelid='incidents'::regclass AND attname='manual_report') THEN
    ALTER TABLE incidents ADD COLUMN manual_report boolean NOT NULL DEFAULT false;
    UPDATE incidents i SET manual_report=true WHERE NOT EXISTS (
      SELECT FROM incident_reports r WHERE r.incident_id=i.id
        AND (r.attempts>0 OR r.pdf IS NOT NULL OR r.retry_at IS NULL)
    );
    DELETE FROM incident_reports r USING incidents i WHERE i.id=r.incident_id AND i.manual_report;
  END IF;
END $$;

DROP FUNCTION IF EXISTS accept_observation(jsonb);
CREATE OR REPLACE FUNCTION accept_observation(payload jsonb, reports_enabled boolean DEFAULT true)
RETURNS TABLE(id integer, created boolean, merged boolean) LANGUAGE plpgsql AS $$
DECLARE
  device text := payload->>'device_id';
  zone text := payload->>'zone_id';
  event_key text := payload->>'event_id';
  observed timestamptz := (payload->>'observed_at')::timestamptz;
  prior observations%ROWTYPE;
  target integer;
  revision integer;
BEGIN
  -- Serialize decisions even when the zone has no existing incident to lock.
  PERFORM pg_advisory_xact_lock(hashtext(zone));
  SELECT * INTO prior FROM observations o WHERE o.device_id=device AND o.event_id=event_key;
  IF FOUND THEN
    IF prior.observation=payload THEN RETURN QUERY SELECT prior.incident_id,false,false; END IF;
    RETURN;
  END IF;
  PERFORM 1 FROM nodes n WHERE n.device_id=device AND n.zone_id=zone AND enabled FOR SHARE;
  IF NOT FOUND THEN RETURN; END IF;
  SELECT i.id INTO target FROM incidents i
    WHERE i.status='Open' AND i.observation->>'zone_id'=zone
      AND i.observation->>'mock'='false' AND payload->>'mock'='false'
      AND i.latest_at BETWEEN observed-interval '2 minutes' AND observed+interval '2 minutes'
    ORDER BY abs(extract(epoch FROM i.latest_at-observed)),i.id DESC LIMIT 1 FOR UPDATE;
  IF FOUND THEN
    UPDATE incidents i SET latest_at=greatest(latest_at,observed),version=version+1
      WHERE i.id=target RETURNING version INTO revision;
  ELSE
    INSERT INTO incidents(device_id,event_id,observation,latest_at,manual_report)
      VALUES(device,event_key,payload,observed,NOT reports_enabled) RETURNING incidents.id,version INTO target,revision;
  END IF;
  INSERT INTO observations VALUES(target,revision,device,event_key,payload);
  INSERT INTO incident_events(incident_id,type,occurred_at,source,deduplication_key,version)
    VALUES(target,CASE WHEN revision=1 THEN 'incident.raised' ELSE 'observation.merged' END,
      observed,device,CASE WHEN revision=1 THEN 'raised' ELSE 'merged-'||revision END,revision);
  INSERT INTO assets(incident_id,asset_id,source_name,version,title)
    SELECT target,CASE WHEN revision=1 THEN name ELSE revision||'.'||name END,name,revision,
      (SELECT src->>'recording_title' FROM nodes n, jsonb_array_elements(n.system_info->'sources') src
       WHERE n.device_id=device AND src->>'name'=name LIMIT 1)
    FROM jsonb_array_elements_text(payload->'asset_ids') name ON CONFLICT DO NOTHING;
  IF payload->>'mock'='false' AND reports_enabled AND EXISTS (SELECT FROM incidents i WHERE i.id=target AND NOT i.manual_report) THEN
    INSERT INTO incident_reports(incident_id,version) VALUES(target,revision);
  END IF;
  RETURN QUERY SELECT target,true,revision>1;
END $$;

ALTER TABLE nodes ADD COLUMN IF NOT EXISTS health_until timestamptz;

CREATE TABLE IF NOT EXISTS missions (
  mission_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  incident_id integer NOT NULL REFERENCES incidents,
  observation_version integer NOT NULL,
  sensor_id text NOT NULL, latitude double precision NOT NULL, longitude double precision NOT NULL,
  station text NOT NULL, requested_at timestamptz NOT NULL DEFAULT now(),
  state text NOT NULL DEFAULT 'requested',
  evidence_version integer,
  FOREIGN KEY (incident_id, observation_version) REFERENCES observations
);
CREATE UNIQUE INDEX IF NOT EXISTS one_active_mission ON missions ((true))
  WHERE state IN ('requested','preparing','unconfirmed','flying');

-- One onboard recorder for the single-aircraft mission service.
CREATE TABLE IF NOT EXISTS companion_access (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  enrollment_hash text, enrollment_expires timestamptz,
  password_hash text, generation uuid
);
ALTER TABLE missions ADD COLUMN IF NOT EXISTS upload_hash text,
  ADD COLUMN IF NOT EXISTS recorder_generation uuid,
  ADD COLUMN IF NOT EXISTS verify_only boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS readback text;

CREATE UNIQUE INDEX IF NOT EXISTS one_reserved_mission ON missions ((true))
  WHERE state IN ('preview','requested','preparing','unconfirmed','flying');
ALTER TABLE missions ADD COLUMN IF NOT EXISTS approved_at timestamptz,
  ADD COLUMN IF NOT EXISTS approved_by text,
  ADD COLUMN IF NOT EXISTS preparing_at timestamptz,
  ADD COLUMN IF NOT EXISTS px4_at timestamptz,
  ADD COLUMN IF NOT EXISTS companion_at timestamptz,
  ADD COLUMN IF NOT EXISTS airborne_at timestamptz,
  ADD COLUMN IF NOT EXISTS landed_at timestamptz;

ALTER TABLE missions ADD COLUMN IF NOT EXISTS assignment_sent_at timestamptz,
  ADD COLUMN IF NOT EXISTS arrived_at timestamptz,
  ADD COLUMN IF NOT EXISTS recording_started_at timestamptz,
  ADD COLUMN IF NOT EXISTS recording_ended_at timestamptz;
ALTER TABLE assets ADD COLUMN IF NOT EXISTS fpv boolean NOT NULL DEFAULT false;
