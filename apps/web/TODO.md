# Website implementation plan

Work in order within each priority. Start by removing fabricated operational data.
When a data source is missing, show an explicit unavailable state and disable
actions that cannot persist. Enforce permissions in the manager on every new
action and download. Test denied requests as well as successful ones.

## P0 — Make real records safe to open

- [ ] **Incident lists.** Show persisted priorities and link existing sensors.
  Keep deleted sensors as plain text.
- [ ] **Sensor details.** Remove the sample sensor fallback and its local
  controls and incident rows. Use the manager inventory exclusively.
  Distinguish a missing device from a failed inventory refresh.
- [ ] **Remaining previews.** Remove fabricated
  station tokens, flight data, drone pins and override prompts from operational
  views until each replacement below is available.

Verify with a real ID that overlaps a fixture, an older incident, an unknown ID
and a deleted sensor. Reload after edits and confirm a second session sees them.

## P1 — Replace the remaining simulations

- [ ] **Ground station.** Use authorized station state and the manager's
  provisioning and revocation routes. Show the issued token once. Distinguish
  revoked access from deletion and verify state after reload.
- [ ] **Aircraft and missions.** Expose station and companion connectivity,
  network, versions, warnings, GPS, battery percentage and current draw.
  Derive registration, standby and active mission views from server state.
  Replace the preview toggle and fixed incident #85 with the actual mission,
  linked incident, takeoff time and elapsed time. Use fresh GPS for map pins.
- [ ] **Flight history.** Persist takeoff, landing and incident references.
  Derive durations and serve recent and full history from the same records.
- [ ] **Live video.** Add frame freshness detection to `SensorCameras.tsx`
  and reuse it for authorized FPV and loiter feeds. Test frozen frames with
  a valid lease and a healthy operator link. Show override availability only
  with verified controller state and operator permission. Show recording
  notices from actual recorder state.
- [ ] **Incident recordings.** Add drone loiter and FPV playback and
  authorized recording exports. Use media duration and seeking.
  Distinguish missing, stale and incomplete recordings. Test expired access.
- [ ] **Reports.** Store versioned reports linked to incidents. Expand and
  download the same authorized revision. Show when no report exists.
- [ ] Remove unused fixtures and preview assets after migrating consumers.
  Verify production routes no longer import `src/mock.ts`.

## P2 — Finish sensor management and operational feedback

- [ ] Persist archive and restore actions. Show archived state in inventory
  and details and verify that it survives reload.
- [ ] Add explicit credential revocation for enrolled sensors without deleting
  their records. Verify the old credential stops working and re-enrollment works.
- [ ] Configure campus bounds and default viewport in `CampusMap.tsx` for
  deployments with no mapped sensors. Preserve automatic fitting for real pins.
- [ ] Extend existing socket reconnect, polling and list feedback to uncovered
  views, especially the map and sensor details. Show loading, last successful
  refresh, stale data and failures. Test disconnect and recovery without reload.

## Design follow-up

- [ ] Review sign-in and account forms when dedicated design frames are available.
