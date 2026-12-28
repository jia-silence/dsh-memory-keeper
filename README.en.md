# dsh-memory-keeper

[中文](README.md) · Version 2.0.5

## Features

An append-only daytime memory staging store and nightly curation coordinator for DSH. It works alongside the unmodified official `dsh-soul-md` plugin (currently `0.18.x`), never edits that plugin's source or memory directories, and relies on the official `memory_*` tools for curated long-term memory.

- **Append-only daytime store (`memory_daily_append`)**: appends raw notes to keeper's own `daily/YYYY-MM-DD.md` under `<workspace>\03-工具\记忆维护\`. Each entry gets a stable `kd-…` id and marker. A sidecar `daily-ledger\YYYY-MM-DD.json` tracks fingerprints and states `pending → confirmed → archived`. The configured timezone and schedule define the daily rollover.
- **Read (`memory_daily_read`)**: reads raw staging text by date, optionally by entry id, with length/count caps. Bad dates are rejected without path traversal.
- **Live context injection**: dynamically injects the current day's unfinished staging into the DSH `systemPrompt` (capped by `dailyInjectMaxChars`, default 3200; 0 disables). Only today's hot draft is injected; closed uncurated days appear only in the nightly task. If the official plugin is missing/disabled/incompatible, injection is empty and does not throw.
- **Official integration preflight**: checks via DSH `configEditor` that `dsh-soul-md` is present, enabled, version `0.18.x`, and its memory path resolves. Any mismatch stops the run before any script or model call, leaves the watermark untouched, and records the reason.
- **Deterministic four steps**: backup, index rebuild, daily self-check, and recent-24-hour scan at the local time configured in the profile (for example 23:30 America/Toronto), with bounded retry/backoff. Reload interruption neither counts as failure nor advances the watermark.
- **Wake gating and curation prompt**: wakes the dedicated curation session only when the scan finds new text, or when keeper's own store has a closed day with `pending` entries. Otherwise records `no-new-material` without calling a model. The prompt carries scan results, a memory snapshot, pending staging dates/entry ids/batch id, and instructs merging into official long-term memory via `memory_*` without duplicating scanned facts or editing staging files.
- **Explicit confirmation gate**: delivering records `pendingReceipt` (batch id, originating session, file fingerprints). After finishing, the same session must call `memory_keeper { action: "confirm-curation", batchId, slot, summary }`. Only the originating session can confirm; another session is refused even with the right batch id. Confirmation seals the ledger entries and pending receipt, but **archival waits until that session is idle**. Then keeper verifies original bytes, moves each raw file byte-for-byte into keeper's own `daily\archive\`, snapshots memory, writes a completed receipt and clears pending. If the model stops without confirming, the raw file changed, or fingerprints mismatch, nothing is archived and no completed receipt is written; pending work retries on a later tick. Archiving is moving, not deleting; unconfirmed entries never move.
- **Receipts and audit**: `curation-receipt` reports before/after diff, audit warnings, per-file archive source/destination/sha256, and the confirmation summary. JSON/Markdown/latest live in `reports/`, last 30 kept by default. core > 64 KB, a topic > 32 KB, or duplicate core H2 headings are warnings only. Old v1 receipts remain readable.

## Tools

- `memory_keeper`: `status` (official link state, version, next beat, watermark, latest run, snapshot, own store summary, injection state, recent errors), `audit` (read-only), `receipt` (latest completed receipt), `test` (deterministic four steps + test receipt; no wake, no watermark move, no archive), `test-delivery` (channel check only), `run` (manual real curation; wakes model and may edit long-term memory; optional `slot: "YYYY-MM-DD HH:mm"` also includes today's not-yet-archived draft), `confirm-curation` (for the curation session only).
- `memory_daily_append`: `content` plus optional `section`, `topic`, `sessionId`. Rejects empty content, forged markers, or exceeding `dailyMaxBytes` (default 1 MiB).
- `memory_daily_read`: `date` (YYYY-MM-DD, default active draft day), optional `entryId`, `maxChars`, `maxEntries`.

## Configuration

Set under the `memory-keeper` entry in the profile's `cordis.patch.yml`. Configure `workspace`, `timezone`, `hour`, `minute`, `sessionTitle`, and related keys as needed; unset keys use their defaults.

- General: `workspace` (configured value, then `DSH_WORKSPACE`; the author's fallback `D:\DSH_DATA` is used only if neither is set, so configure your own directory), `timezone` (`America/Toronto`), `hour`/`minute` (code defaults 03:00; set 23:30 or whatever you need), `scanHours` (24), `maxAttempts` (3), `retryDelayMinutes` (15), `sessionTitle` (`记忆整理`), `maxReports` (30), `coreWarnBytes`, `topicWarnBytes`, `nodePath`, `powershellPath`.
- Path defaults: `stateDir=<workspace>\03-工具\记忆维护`; `dailyDir=<stateDir>\daily`; `dailyArchiveDir=<dailyDir>\archive`; `dailyLedgerDir=<stateDir>\daily-ledger`; `reportsDir=<stateDir>\reports`; `corePath=%USERPROFILE%\.dsh\soul-md\memory\global\core.md`; `topicsDir` is `topics` beside core. Overridable with `dailyDir`, `dailyArchiveDir`, `dailyLedgerDir`, `dailyMaxBytes` (1048576), `dailyInjectMaxChars` (3200; 0 off), `dailyInjectOrder` (0.51), `corePath`, `topicsDir`, `reportsDir`, `scripts.backup/index/dailyCheck/scan`, `scanOut`, `indexOut`, `selectedPath`, `backupDir`, `manifestFile`.
- **Official requirement**: enabled `dsh-soul-md` `0.18.x` visible through `configEditor`, with `memory.dir` resolvable (or derivable from `DSH_HOME`). Otherwise `memory_keeper status` reports the reason under the official link state.
- **Workspace scripts requirement (important)**: the deterministic four steps run scripts already present in the user's workspace; they are **not shipped in this repository**. Defaults are `迁移\sync-core.ps1`, `03-工具\工具输出\rebuild_index.js`, `03-工具\工具输出\daily-check.js`, and `03-工具\工具输出\scan24h.js`. Override them with `scripts.backup`, `scripts.index`, `scripts.dailyCheck`, `scripts.scan` (relative to `workspace` or absolute). The scripts must follow the output conventions described here and in the source; a missing file or unexpected format fails the run without advancing the watermark. The backup step also validates `manifestFile`: `MANIFEST.json` must exist, parse, report `files > 0`, have a `syncedAt` no earlier than this run's start (5 s clock tolerance), and contain no `failedItems`; otherwise even exit code 0 is a failed backup. This plugin targets users who already have the memory-maintenance scripts in their DSH workspace; it is not a turnkey generic memory store.
- **Relocation and Windows notes**: after moving or archiving workspace scripts, update `scripts.*` and `manifestFile` together, and make sure the self-check `daily-check.js` reads the same backup directory. For Chinese-containing `.ps1` scripts run by Windows PowerShell 5.1, save as **UTF-8 with BOM**. Cast strings written to JSON explicitly to `[string]` (for example `dshAppVersion`), otherwise PowerShell's extended properties are serialized too and the manifest balloons.

## Install and uninstall

1. Requires DSH Desktop (`dsh` engine `^0.4.0-rc.1`), Node.js 20.18+, and official `dsh-soul-md@0.18.x`; no third-party npm dependencies. Prepare the four workspace scripts described above as well.
2. Clone `https://github.com/jia-silence/dsh-memory-keeper.git` or link the local folder in the profile `package.json` as `"dsh-memory-keeper": "link:D:/your/path/dsh-memory-keeper"`, add `dsh-memory-keeper` to `dsh.profile.bundles`, and enable the `memory-keeper` entry in `cordis.patch.yml`.
3. Reload/restart DSH; confirm `memory_keeper`, `memory_daily_append`, `memory_daily_read` are registered. Start read-only with `memory_keeper status` / `audit`; `test` really refreshes backup/index/self-check/scan but does not edit memory.
4. On first enable with no `lastHandledSlot`, keeper records the current watermark and does not replay an already-passed beat. Upgrading from v1 keeps the existing `state.json` (`lastHandledSlot`, `sessionId`, historical `lastReceipt`); old v1 staging files are not auto-archived.
5. Uninstall: disable/remove `dsh-memory-keeper` from the profile and restart. Official `core.md` / `topics/` are untouched. Keeper's own `daily/`, `daily-ledger/`, `state.json`, `runs.jsonl`, and `reports/` under `<workspace>\03-工具\记忆维护\` are not auto-deleted; remove them yourself only after confirming they are no longer needed. `archive/` is retained raw source, not garbage.

## Tests

```powershell
npm test   # node --test test/core.test.mjs test/daily.test.mjs test/official.test.mjs test/daily-runreal.test.mjs
```

`core.test.mjs` covers scheduling, fallback, parsing, snapshots/audit, prompts and receipts. `daily.test.mjs` covers append-only storage, ids/fingerprints/ledger, legacy import, injection truncation, confirmation gate, archive verification and boundaries. `official.test.mjs` covers discovery/version/path validation. `daily-runreal.test.mjs` is an isolated end-to-end harness using a fake official package and fake session controller through real `runReal`/`confirmCuration`/`finalizePendingReceipt`/`apply`: prompt carries batch id, no confirmation means no archive, cross-session confirmation refused, original bytes preserved, archive + receipt, idempotency, dynamic injection, no-material silence, and zero side effects when integration preflight fails.

## Version notes

- **2.0.5**: validates after backup that `MANIFEST.json` exists, is non-empty, parses, and was refreshed by this run, catching swallowed script errors and stale manifests; README adds workspace relocation and Windows PowerShell 5.1 encoding/JSON notes.
- **2.0.4**: manual `run` accepts an optional `slot` and includes today's unarchived draft; an automatic retry after a failed manual run keeps the same scope. Busy detection now trusts the actual running state instead of a queued policy-change notice. Retry records include `trigger`. README, compatibility declaration, workspace-script requirements, and npm metadata updated.
- **2.0.0**: merges `dsh-soul-md-staging`'s daytime staging into keeper's own store; official `dsh-soul-md` stays unmodified; adds injection, explicit confirmation gate, own archive/ledger; removes obsolete `daily-staging.js`. The previous 1.1.0-daily.1 prototype depended on a modified `dsh-soul-md` branch and is retired.

MIT License.
