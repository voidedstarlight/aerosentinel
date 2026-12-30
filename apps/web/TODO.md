# Website implementation plan

## P0 — Keep operational information accurate

- [ ] **Mission plan.** Replace the fixed 15 m takeoff and 65 s hover text in
  `DronePage.tsx` with values from the assigned plan or shared mission settings.
  Verify that the displayed steps match the assignment when settings change.
- [ ] **Data freshness.** Track the last successful refresh in `useRecords`.
  Show loading, failure and stale data on the campus map, sensor inventory and
  sensor details. Distinguish an empty map or missing sensor from a failed
  refresh. Test initial failure, loss of connectivity and recovery without reload.
- [ ] **Aircraft status.** Surface station and companion warnings alongside
  connectivity. Keep QGroundControl guidance separate from any indication that
  manual override is available. Require verified controller state and operator
  permission before showing availability.
- [ ] **Recording failures.** In `panels.tsx`, handle a recording marked ready
  that fails to load or download. Distinguish expired access, missing media and
  stalled processing from partial coverage. Test session expiry during playback.

## P1 — Complete operational workflows

- [ ] **Sensor credentials.** Add maintenance controls in `inventory.tsx` for
  the manager's existing `POST /api/nodes/:device/disable` and `/rotate` actions.
  Confirm revocation, retain the sensor and its history, and show a replacement
  token only when rotating. Verify old credentials fail, re-enrollment succeeds
  and reviewers cannot perform either action.
- [ ] **Sensor lifecycle.** Persist archive and restore separately from credential
  revocation and deletion. Show archive status in inventory and details. Verify
  that history survives restoration and changes appear in a second session.
- [ ] **Incident lists.** Link the sensor ID in All incidents to the matching
  sensor detail page. Leave deleted sensors as plain text. Add the existing
  severity indicator to the incident list on each sensor page.
- [ ] **Active mission.** Show elapsed flight time from `airborne_at`, including
  after reload. Stop at `landed_at` and omit the timer for readback-only checks.

## P2 — Configuration, testing and design

- [ ] Configure campus bounds and the fallback viewport in `CampusMap.tsx`.
  Preserve automatic fitting when sensor or aircraft coordinates are available.
- [ ] Test the JPEG and WebRTC preview watchdogs with a valid lease and a
  stalled feed. Verify the last frame clears and playback resumes after recovery.
- [ ] Review sign-in and account forms when dedicated design frames are available.
