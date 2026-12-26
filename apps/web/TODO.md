# Website integration checklist

Only sign-in, session checks, sign-out and Staff account data and edits use the
manager API. Operational changes live in React state and reset on reload.
All previews are simulations. No controls command hardware.

## Map and navigation
- [ ] Replace the exported campus image with a georeferenced map, configurable bounds, attribution, zoom and pan.
- [ ] Position registered sensors from surveyed coordinates. Subscribe marker colors, counts, hover cards and links to device and incident changes.
- [ ] Add reconnect, stale data, loading and failure states across operational pages. Recheck permissions on every future server action.

## Incidents
- [ ] Populate open and closed queues, empty states, filters, pagination, media totals, timestamps, IDs, titles, priorities and sensor links from persisted cases.
- [ ] Connect priority changes, close reasons, comments on closure and reopening to role-checked, audited revisions.
- [ ] Load the trigger source, location, full activity history, discussion, authors and timestamps. Persist posted comments.
- [ ] Replace placeholder report prose, expansion and text download with versioned reports and authorized downloads.
- [ ] Replace thermal, loiter and FPV stills, simulated playback clock, seek bar and PNG downloads with authorized recordings, duration and export. Show missing, stale and incomplete media.

## Sensors
- [ ] Load inventory, archived state, filters, pagination, memory and load warnings, device IDs, area names, coordinates, online status, camera versions, uptime, IP, software and related incidents.
- [ ] Connect sensor creation and registration tokens to enrollment, expiry, rotation and revocation. Replace the fixed demo token.
- [ ] Persist sensor and area renames, archival, restoration and deletion. Preserve linked case history.
- [ ] Replace static CPU, memory and 1/5/10-minute load charts with time series and explicit units.
- [ ] Replace vision and thermal preview stills with stream leases, error states and freshness checks.

## Drone and ground station
- [ ] Derive registration, standby and mission views from station and aircraft state. Remove the preview toggle.
- [ ] Connect station registration, token display and deletion to authorized provisioning and revocation.
- [ ] Load station and companion connectivity, network, versions and warnings, GPS, battery percentage and current draw.
- [ ] Load current mission takeoff and elapsed time, recent and full flight history, landing times, durations and linked incidents.
- [ ] Replace FPV and loiter stills with authorized live feeds. Detect feed loss and stale frames independently of the operator link.
- [ ] Replace the static override prompt and loiter recording notice with verified controller availability, operator authorization and recording state. The preview has no flight controls.

## Design follow-up
- [x] Compare both incident lists, sensor inventory and the active mission to the [design copy](https://www.figma.com/design/lSEE8ovcHNe1iO9W2nRiMR/Aerosentinel-Design-Copy). The demo derives counts and pagination from actual rows and uses AC4 for #85 across screens.
- [ ] Review sign-in and account forms when dedicated frames are available.
