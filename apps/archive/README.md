# Archive

The manager Compose project runs a single archive process and a one-shot
database bootstrap job. The runtime logs in as PostgreSQL role `archive`
with search path `archive`. Back up PostgreSQL, `archive-data` and
`archive-secrets` together. The archive uses the manager release image.
For local development, `npm run dev:manager` builds and starts it.

Send `Authorization: Bearer <token>` on every request through
`https://HOST:1833/archive/`. The bootstrap job generates the token in
`/archive-secrets/token` inside the archive container. Treat it as a
service credential with access to all captures. Keep it out of browsers.
Incident IDs are external references. The archive does not query manager tables.

1. List types with `GET /archive/capture-types`. To register a new type,
   insert a unique code and a profile in `archive.capture_types`. The
   `original` profile verifies and preserves bytes. The `video` profile
   additionally generates a silent H.264 MP4. Use `original` for proprietary
   thermal formats that need a vendor decoder.
2. POST JSON to `/archive/captures`. Reuse the request UUID across the
   fixed camera pair. Each source ID identifies one device and channel.
   Repeating identical registration returns the same capture ID.

   ```json
   {
     "requestId": "8ffcd783-3d22-4403-a24c-e77d10283e3f",
     "incidentId": 42,
     "triggeredAt": "2026-12-25T18:44:10Z",
     "requestedMs": 30000,
     "sourceId": "station7-visible",
     "deviceId": "station7",
     "channel": "visible",
     "type": "fixed_visible",
     "startedAt": "2026-12-25T18:44:10.200Z"
   }
   ```

3. Create a tus upload at `/archive/uploads` with a known length (up to
   8 GiB). Use tus metadata keys `captureId` (the returned `id`),
   `sha256` (lowercase hex), `contentType`, and optionally `role`
   (`original` or `sidecar`). The tus client base64-encodes each value.
   Persist the returned Location for HEAD and PATCH. If the creation
   response is lost, recover the upload path as `/archive/uploads/<file-id>`.
4. Poll `GET /archive/captures/<id>` for file IDs, states and stream details.
   A checksum mismatch permits a replacement upload. A processing failure
   retains the verified original. Once a playback file is ready,
   `GET /archive/captures/<id>/playback` accepts HTTP byte ranges.

Run the integration check in a disposable Compose project with
`docker compose exec -T archive node < apps/archive/smoke.cjs` using
the project's Compose flags. It creates persistent test media and verifies
authorization, resumable transfer, original bytes, scaling and byte ranges.
