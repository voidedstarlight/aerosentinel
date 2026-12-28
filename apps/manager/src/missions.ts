import { db } from "./store";
import { z } from "zod";

export const flightStatus = z.object({
  mission_id: z.uuid(),
  readback: z.enum(["px4", "both"]).optional(),
  state: z.enum(["verified", "preparing", "unconfirmed", "flying", "failed", "landed"]),
});

export async function updateFlight(
  station: string,
  status: z.infer<typeof flightStatus>,
) {
  await db.query(
    `UPDATE missions SET state=$3, readback=COALESCE($4,readback)
     WHERE mission_id=$1 AND station=$2
     AND (CASE WHEN verify_only THEN $3 IN ('preparing','failed') OR ($3='verified' AND $4='both')
               ELSE $3<>'verified' END)
     AND (state IN ('requested','preparing') OR (state='unconfirmed' AND $3 IN ('flying','failed','landed')) OR (state='flying' AND $3='landed'))
     AND (state<>$3 OR ($4 IS NOT NULL AND readback IS NULL))
     AND (readback IS DISTINCT FROM 'both' OR $4 IS DISTINCT FROM 'px4')`,
    [status.mission_id, station, status.state, status.readback ?? null],
  );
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

export async function missionOverview() {
  await expireChecks();
  const { rows } = await db.query(
    `SELECT incident_id,sensor_id,state,requested_at,verify_only,readback,latitude,longitude FROM missions ORDER BY requested_at DESC LIMIT 25`,
  );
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
      INSERT INTO missions(incident_id,observation_version,sensor_id,latitude,longitude,station,verify_only)
      SELECT incident_id,version,device_id,latitude,longitude,$3,$4 FROM latest JOIN nodes USING(device_id)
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
