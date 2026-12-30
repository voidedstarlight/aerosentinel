import { db } from "./store";
import { z } from "zod";

const timestamp = z.int().positive().lt(253402300740000);
export const captureStatus = z.object({
  mission_id: z.uuid(),
  arrived_ms: timestamp,
  start_ms: timestamp.nullable(),
  duration: z.union([z.literal(0), z.literal(60)]),
}).refine(s => s.start_ms === null ? s.duration === 0 : s.start_ms >= s.arrived_ms);

export async function updateCapture(station: string, status: z.infer<typeof captureStatus>) {
  const start = status.start_ms;
  // Repeated or delayed reports may fill gaps, but never change flight state.
  await db.query(
    `UPDATE missions SET arrived_at=COALESCE(arrived_at,$3),
       recording_started_at=COALESCE(recording_started_at,$4),
       recording_ended_at=COALESCE(recording_ended_at,$5)
     WHERE mission_id=$1 AND station=$2 AND NOT verify_only
       AND state IN ('requested','preparing','unconfirmed','flying','landed')
       AND (arrived_at IS NULL
         OR (recording_started_at IS NULL AND $4::timestamptz IS NOT NULL)
         OR (recording_ended_at IS NULL AND $5::timestamptz IS NOT NULL))`,
    [status.mission_id, station, new Date(status.arrived_ms),
      start ? new Date(start) : null,
      start && status.duration ? new Date(start + status.duration * 1000) : null],
  );
}

export const previewStatus = z.object({
  mission_id: z.uuid(),
  mode: z.enum(["physical", "hitl"]),
  state: z.enum(["uploading", "ready", "failed", "expired"]),
  verified_at: z.iso.datetime({ offset: true }).optional(),
  origin: z.tuple([z.number(), z.number()]).optional(),
});

export const flightStatus = z.object({
  mission_id: z.uuid(),
  assignment_sent_at: z.iso.datetime({ offset: true }).optional(),
  airborne_at: z.iso.datetime({ offset: true }).optional(),
  landed_at: z.iso.datetime({ offset: true }).optional(),
  readback: z.enum(["px4", "both"]).optional(),
  state: z.enum(["verified", "preparing", "unconfirmed", "flying", "failed", "landed"]),
});

export async function updateFlight(
  station: string,
  status: z.infer<typeof flightStatus>,
) {
  const result = await db.query(
    `UPDATE missions SET state=$3, readback=COALESCE($4,readback),
       assignment_sent_at=COALESCE(assignment_sent_at,$7::timestamptz),
       preparing_at=COALESCE(preparing_at,CASE WHEN $3='preparing' THEN now() END),
       px4_at=COALESCE(px4_at,CASE WHEN $4 IN ('px4','both') THEN now() END),
       companion_at=COALESCE(companion_at,CASE WHEN $4='both' THEN now() END),
       airborne_at=COALESCE(airborne_at,CASE WHEN $3 IN ('flying','landed') THEN $5::timestamptz END),
       landed_at=CASE WHEN $3='landed' THEN $6::timestamptz END
     WHERE mission_id=$1 AND station=$2
     AND (CASE WHEN verify_only THEN $3 IN ('preparing','failed') OR ($3='verified' AND $4='both')
               ELSE $3<>'verified' END)
     AND (state IN ('requested','preparing') OR (state='unconfirmed' AND $3 IN ('flying','failed','landed'))
          OR (state='flying' AND $3 IN ('flying','landed')))
     AND (state<>$3 OR (airborne_at IS NULL AND $5::timestamptz IS NOT NULL AND $3='flying') OR (assignment_sent_at IS NULL AND $7::timestamptz IS NOT NULL) OR ($4 IS NOT NULL AND readback IS DISTINCT FROM $4))
     AND (readback IS DISTINCT FROM 'both' OR $4 IS DISTINCT FROM 'px4')`,
    [status.mission_id, station, status.state, status.readback ?? null,
      status.airborne_at ?? null, status.landed_at ?? null, status.assignment_sent_at ?? null],
  );
  return Boolean(result.rowCount);
}

// A lost verification response can never represent a launch. Release its
// reservation after the ground preparation timeout and delivery allowance.
async function expireChecks() {
  await db.query(
    `UPDATE missions SET state='failed'
     WHERE verify_only AND state IN ('requested','preparing')
       AND requested_at < now() - interval '75 seconds'`,
  );
}

async function missionRows(limit: number | null) {
  const { rows } = await db.query(
    `SELECT m.mission_id,m.incident_id,m.sensor_id,m.state,m.requested_at,m.verify_only,m.readback,
       m.latitude,m.longitude,m.approved_at,m.approved_by,m.preparing_at,m.assignment_sent_at,m.px4_at,m.companion_at,
       m.airborne_at,m.landed_at,m.arrived_at,m.recording_started_at,m.recording_ended_at,i.status,e.source AS requested_by,r.summary
     FROM missions m JOIN incidents i ON i.id=m.incident_id
     LEFT JOIN incident_events e ON e.incident_id=m.incident_id AND e.deduplication_key=m.mission_id::text
     LEFT JOIN incident_reports r ON r.incident_id=m.incident_id AND r.version=m.observation_version
     WHERE m.state<>'cancelled' ORDER BY m.requested_at DESC LIMIT $1`,
    [limit],
  );
  return rows;
}

export async function missionOverview(all = false) {
  await expireChecks();
  const rows = await missionRows(all ? null : 25);
  const finished = (row: { state: string }) =>
    ["failed", "landed", "verified"].includes(row.state);
  return {
    mission: rows.find((row) => !finished(row)) ?? null,
    recent: rows.filter(finished),
  };
}

export async function requestFlight(
  id: number,
  operator: string,
  station: string,
  verifyOnly = false,
) {
  await expireChecks();
  const { rows } = await db.query(
    `
    WITH latest AS (
      SELECT incident_id,version,device_id FROM observations WHERE incident_id=$1
      ORDER BY (observation->>'observed_at')::timestamptz DESC NULLS LAST,version DESC LIMIT 1
    ), created AS (
      INSERT INTO missions(incident_id,observation_version,sensor_id,latitude,longitude,station,verify_only,state)
      SELECT incident_id,version,device_id,latitude,longitude,$3,$4,CASE WHEN $4 THEN 'requested' ELSE 'preview' END FROM latest JOIN nodes USING(device_id)
      WHERE enabled AND latitude IS NOT NULL AND longitude IS NOT NULL
      ON CONFLICT DO NOTHING RETURNING *
    ), logged AS (
      INSERT INTO incident_events(incident_id,type,occurred_at,source,deduplication_key,version)
      SELECT incident_id,CASE WHEN verify_only THEN 'mission.check' ELSE 'mission.requested' END,requested_at,$2,mission_id::text,observation_version FROM created
    )
    SELECT mission_id,incident_id,observation_version,sensor_id,requested_at,
      json_build_object('latitude',latitude,'longitude',longitude) target FROM created`,
    [id, operator, station, verifyOnly],
  );
  return rows[0];
}
