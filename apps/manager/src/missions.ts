import { db } from "./store";
import { z } from "zod";

export const flightStatus = z.object({
  mission_id: z.uuid(),
  state: z.enum(["preparing", "unconfirmed", "flying", "failed", "landed"]),
});

export async function updateFlight(
  station: string,
  status: z.infer<typeof flightStatus>,
) {
  await db.query(
    `UPDATE missions SET state=$3 WHERE mission_id=$1 AND station=$2
     AND (state IN ('requested','preparing') OR (state='unconfirmed' AND $3 IN ('flying','failed','landed')) OR (state='flying' AND $3='landed'))
     AND state<>$3`,
    [status.mission_id, station, status.state],
  );
}

export async function missionOverview() {
  const { rows } = await db.query(
    `SELECT incident_id,sensor_id,state,requested_at FROM missions ORDER BY requested_at DESC LIMIT 25`,
  );
  const finished = (row: { state: string }) =>
    ["failed", "landed"].includes(row.state);
  return {
    mission: rows.find((row) => !finished(row)) ?? null,
    recent: rows.filter(finished),
  };
}

export async function requestFlight(
  id: number,
  operator: string,
  station: string,
) {
  const { rows } = await db.query(
    `
    WITH latest AS (
      SELECT incident_id,version,device_id FROM observations WHERE incident_id=$1
      ORDER BY (observation->>'observed_at')::timestamptz DESC NULLS LAST,version DESC LIMIT 1
    ), created AS (
      INSERT INTO missions(incident_id,observation_version,sensor_id,latitude,longitude,station)
      SELECT incident_id,version,device_id,latitude,longitude,$3 FROM latest JOIN nodes USING(device_id)
      WHERE enabled AND latitude IS NOT NULL AND longitude IS NOT NULL
      ON CONFLICT DO NOTHING RETURNING *
    ), logged AS (
      INSERT INTO incident_events(incident_id,type,occurred_at,source,deduplication_key,version)
      SELECT incident_id,'mission.requested',requested_at,$2,mission_id::text,observation_version FROM created
    )
    SELECT mission_id,incident_id,observation_version,sensor_id,requested_at,
      json_build_object('latitude',latitude,'longitude',longitude) target FROM created`,
    [id, operator, station],
  );
  return rows[0];
}
