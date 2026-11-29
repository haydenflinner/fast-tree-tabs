# Fast Tree Tabs — agent notes

## Release process

1. Bump `version` in `manifest.json`.
2. Write release notes into `amo-metadata.json` under `version.release_notes["en-US"]`. Style: dash bullets, explain the trigger scenario for bugfixes. This file is the source of truth for the AMO listing; `web-ext` does not read it.
3. Commit everything (manifest, metadata, code) in one release commit.
4. Build: `web-ext build --overwrite-dest` → `web-ext-artifacts/fast_tree_tabs-<ver>.zip`.
5. Sign + submit to AMO listed channel:
   ```
   set -a && source ~/.config/fast-tree-tabs/amo.env && set +a
   web-ext sign --channel listed
   ```
   Waits for AMO validation + approval (a few minutes), then downloads
   `web-ext-artifacts/fast_tree_tabs-<ver>.xpi` and updates `.amo-upload-uuid`.

### Credentials

`~/.config/fast-tree-tabs/amo.env` exports `WEB_EXT_API_KEY` /
`WEB_EXT_API_SECRET` (AMO JWT issuer + secret). Same creds also live in
`~/.config/fast-tree-tabs/.firefox-jwt-{issuer,secret}`. Never commit them —
`.gitignore` already excludes `.firefox-jwt-*` and `.amo-upload-uuid`.

### Setting release notes on the AMO version

`web-ext sign` uploads and signs only — it does **not** apply
`amo-metadata.json`. After signing, PATCH the version's `release_notes` via
the AMO API:

- List versions to find the new version's numeric id:
  `GET /api/v5/addons/addon/fast-tree-tabs@haydenflinner/versions/`
- Then `PATCH /api/v5/addons/addon/fast-tree-tabs@haydenflinner/versions/<id>/`
  with `{ "release_notes": { "en-US": "..." } }`.
- Auth: hand-rolled JWT — `{iss: $WEB_EXT_API_KEY, jti, iat, exp}` signed
  HMAC-SHA256 with `$WEB_EXT_API_SECRET`, sent as `Authorization: JWT <tok>`.
- **Do not send raw HTML** — the API escapes it. Send plain text with `- `
  bullets and AMO auto-converts them to the `<ul><li>` markup the older
  versions carry. Prefix with `New in <ver>:` to match history.

## Architecture pointers

- `background/model.js` — canonical state per window (`order` + `tabs` map,
  `parentId` is the whole tree) and `flatten()` → row snapshots. `flatten`
  also runs `reconcileTree`, which repairs `parentId` links that disagree
  with `order` (native-strip drags, restores) — position wins. `untrackTab`
  re-parents orphans per `promoteFirstChildOnClose` (set via
  `setChildPromotion` from config.js — model can't import config).
- `background/intents.js` — all mutations; `browser.tabs.move` calls are
  bracketed with `holdMove`/`releaseMove` so reconcile ignores half-moved
  order states.
- `background/persistence.js` — uid-based session/undo-close restore;
  registers `saveWindowTree` as the repaired-tree hook. Restore lifecycle:
  `win.restored` stays false until the window's stored `ftt-tree` is read
  (debounced settle + retries) — `saveWindowTree` is gated on it so a
  mid-restore save can't overwrite the snapshot late tabs still need. The
  first read is cached on `win.restoreEntries` and reapplied as stragglers
  arrive; if no uid matches but counts align it pairs entries by position
  (uids can get re-minted when session values aren't readable yet).
- `sidebar/sidebar.js` — pure projection, sends intents only.
- `model.js` has no `browser.*` deps — it can be exercised directly in Node
  for testing flatten/reconcile logic.
