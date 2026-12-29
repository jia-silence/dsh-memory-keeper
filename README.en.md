# dsh-memory-keeper

[中文](README.md) · Version 2.2.2 · [Changelog](CHANGELOG.md)

## 1. Plugin features

`dsh-memory-keeper` is a **daytime memory staging store plus nightly curation coordinator** for DeepSeek Harness (DSH). It leaves the official `dsh-soul-md` plugin (currently `0.18.x`) and its memory directory untouched: keeper stores raw daytime notes itself, runs deterministic maintenance at night, then lets a dedicated curation session merge what is worth keeping into official long-term memory.

- **Daytime staging**: sessions call `memory_daily_append` to append preferences, decisions, progress, or trivia to keeper's own store (by default `<workspace>/03-工具/记忆维护/daily/YYYY-MM-DD.md`). Raw text is append-only; each entry has a stable id, and `daily-ledger/` tracks fingerprints and `pending → confirmed → archived`.
- **Reading staging**: `memory_daily_read` reads raw text by date, optionally filtered by entry id, count, or length. Staging is never treated as long-term memory directly.
- **Live context injection**: through DSH `systemPrompt`, keeper injects a summary of today's unfinished staging, capped by `dailyInjectMaxChars` (set `0` to disable). Closed uncurated days appear only in nightly tasks, not in every prompt.
- **Official integration preflight**: before a scheduled run, keeper checks read-only that official `dsh-soul-md` is present, enabled, version-compatible, and its memory path resolves. Any mismatch stops the run: no scripts, no model wake-up, and no watermark advance.
- **Deterministic nightly four steps**: at the local time configured in the profile, keeper runs the workspace's backup, index rebuild, daily self-check, and recent-24-hour scan scripts in order, with bounded retry/backoff. Reload or uninstall interruption never counts as failure and never advances the watermark.
- **Wake gating and confirmation gate**: the dedicated curation session is woken only when the scan finds new text or keeper's store has a closed day with `pending` entries; without material no model is called. The curation session must explicitly call `memory_keeper { action: "confirm-curation", batchId, slot, summary }`. Only the same session that started the batch may confirm. After confirmation, keeper waits until that session is idle, verifies raw-text fingerprints, moves raw files into `daily/archive/`, snapshots memory, and writes a completed receipt. Unconfirmed, modified, or mismatched files are never archived.
- **Manual update and manual update records**: the plugin detail page has a "Manual update" button that calls the same real curation entry as `memory_keeper run` (it wakes a model and may write long-term memory). Every confirmed and archived manual curation appends a manual update record: batch id, slot, completion time, summary, and the staging entries actually curated. When the scheduled run fires at 23:30 it reads these records first: **if records exist, it only processes the remaining unrecorded staging entries; if none exist, it processes all pending staging entries as usual**. Manual records never close today's draft early.
- **Receipts and audits**: `curation-receipt` records before/after differences (added/modified/removed, bytes, core headings), audit warnings, archive source/fingerprint, and the confirmation summary. JSON/Markdown/latest files live in `reports/` (latest 30 kept by default). Core > 64 KB, a single topic > 32 KB, or duplicate core H2 headings produce warnings only; memory is never edited automatically.
- **Plugin detail page**: shows live status, next beat, watermark, pending batch, latest receipt, memory snapshot, staging/injection switches, and manual update records. It also lists environment checks (official integration, workspace, four scripts, backup manifest, state file, core) and lets you edit five common settings: `timezone`, `hour`/`minute`, `scanHours`, `dailyInjectMaxChars`. Reading status or changing settings never wakes a model or touches memory.

## 2. How to install

### Prerequisites

1. DSH Desktop with `dsh` engine `^0.4.0-rc.1`; Node.js `>= 20.18`.
2. Official `dsh-soul-md` `0.18.x` installed and enabled. Do not modify its source or its official long-term memory directory (`core.md`, `topics/`).
3. **Four memory-maintenance scripts already exist in your workspace**: backup, index rebuild, daily self-check, and recent-24h scan. They are **not shipped with this repository**. Defaults are `迁移/sync-core.ps1`, `03-工具/工具输出/rebuild_index.js`, `03-工具/工具输出/daily-check.js`, and `03-工具/工具输出/scan24h.js`; override them with `scripts.backup`, `scripts.index`, `scripts.dailyCheck`, and `scripts.scan` (relative to `workspace` or absolute). Scripts must follow the output conventions in the source. A missing script or unexpected output fails the run and keeps the watermark; it never pretends to succeed.
4. The backup script must write a valid `manifestFile` (default `MANIFEST.json`): it exists, parses, has `files > 0`, has a `syncedAt` no earlier than this run's start (5-second tolerance), and has an empty `failedItems`. Otherwise even exit code 0 is a failed backup. If your backup script writes elsewhere, configure `manifestFile` and make the self-check script read the same backup directory.
5. The plugin has no third-party npm dependencies, but it is **not a turnkey memory module**: prepare or adapt the four workspace scripts before expecting scheduled runs to succeed.

### Download and install

1. Get the code in either way:
   - Download the source archive (zip / tar.gz) for the current release from [GitHub Releases](https://github.com/jia-silence/dsh-memory-keeper/releases) and extract it locally, for example to `D:/（xxxx）/dsh-memory-keeper` (replace `（xxxx）` with your own path);
   - or run `git clone https://github.com/jia-silence/dsh-memory-keeper.git` (Git required).
2. In DSH plugin management, install and enable this local folder as a bundle (recommended).
3. Manual installation (if plugin management is unavailable). In your profile directory (on Windows usually `%USERPROFILE%\.dsh\profiles\desktop`, i.e. your own `（xxxx）` location):
   - add `"dsh-memory-keeper": "file:D:/（xxxx）/dsh-memory-keeper"` to `dependencies` in `package.json`;
   - add `dsh-memory-keeper` to `dsh.profile.bundles`;
   - under the `memory-keeper` entry of `cordis.patch.yml`, configure `workspace`, `scripts.*`, `manifestFile`, etc., keeping existing entries;
   - reinstall/resolve dependencies in the profile directory (for example `pnpm install` or `npm install`, whichever your profile normally uses).
4. Fully quit and reopen DSH. Confirm the tools `memory_keeper`, `memory_daily_append`, and `memory_daily_read` appear.
5. Start read-only: `memory_keeper status` shows version, official integration, workspace, and scripts; `memory_keeper audit` is a read-only audit. `memory_keeper test` really refreshes the backup/index/self-check/scan files and writes a test receipt, but does not wake a model or advance the watermark; check config before running it.
6. On first enable with no `lastHandledSlot`, keeper records the current watermark and does not replay beats that passed before installation. Upgrading from v1 keeps the existing `state.json` (`lastHandledSlot`, `sessionId`, historical receipts); old v1 staging files are not archived automatically.

### Configuration and operation after installation

Configure under the `memory-keeper` entry in the profile's `cordis.patch.yml`. In this README, `（xxxx）` is a placeholder for **your** path, timezone, or account-specific value. The five common settings can also be edited on the plugin detail page (saved through DSH `configEditor`; the plugin restarts and the page refreshes).

```yaml
memory-keeper:
  workspace: D:/（xxxx）            # required: your DSH workspace
  timezone: （xxxx）                # your IANA timezone; omitted uses the built-in default
  hour: 23
  minute: 30
  scanHours: 24
  scripts:
    backup: 迁移/sync-core.ps1       # override with your own script path (relative to workspace or absolute)
    index: 03-工具/工具输出/rebuild_index.js
    dailyCheck: 03-工具/工具输出/daily-check.js
    scan: 03-工具/工具输出/scan24h.js
  manifestFile: 05-归档/迁移/备份/.dsh/MANIFEST.json
```

Common keys: `workspace` (configured value, then `DSH_WORKSPACE`, then a built-in fallback — always set your own), `timezone`, `hour`/`minute` (built-in default 03:00), `scanHours` (24), `dailyInjectMaxChars` (3200; `0` disables), `dailyInjectOrder` (0.51), `maxAttempts` (3), `retryDelayMinutes` (15), `sessionTitle` (`记忆整理`), `maxReports` (30), `coreWarnBytes`, `topicWarnBytes`, `nodePath`, `powershellPath`. Path defaults: `stateDir=<workspace>/03-工具/记忆维护`, containing `daily/`, `daily/archive/`, `daily-ledger/`, and `reports/`; `corePath` defaults to `.dsh/soul-md/memory/global/core.md` under your user directory, with `topicsDir` as the sibling `topics`. All of these can be overridden, including `dailyDir`, `dailyArchiveDir`, `dailyLedgerDir`, `dailyMaxBytes` (1048576), `scripts.*`, `scanOut`, `indexOut`, `selectedPath`, `backupDir`, and `manifestFile`.

Tool quick reference:

- `memory_keeper`: `status` (read-only status), `audit` (read-only audit), `receipt` (latest completed receipt), `test` (four deterministic steps only), `test-delivery` (session channel check), `run` (manual real curation, optional `slot: "YYYY-MM-DD HH:mm"`; wakes a model, may edit long-term memory, and skips entries already covered by manual update records), `confirm-curation` (for the curation session only).
- `memory_daily_append`: append a daytime note with `content` and optional `section`, `topic`, `sessionId`; rejects empty text, forged markers, or content over `dailyMaxBytes`.
- `memory_daily_read`: read by `date`, optionally `entryId`, `maxChars`, `maxEntries`.

### Let another AI install and uninstall it for you

Send this prompt to an AI assistant that can read/write local files and run terminal commands (it should be able to read this README and the Releases page):

```text
Please install dsh-memory-keeper (https://github.com/jia-silence/dsh-memory-keeper) into my DeepSeek Harness. Start read-only: check prerequisites and show me anything missing before changing files; ask me about paths you cannot determine instead of guessing; never touch the contents of my long-term memory.

My environment (confirm with me or replace with actual values):
- DSH profile directory: %USERPROFILE%\.dsh\profiles\desktop (or （xxxx）)
- My workspace: D:/（xxxx）
- My four memory-maintenance script paths: backup (xxxx), index rebuild (xxxx), daily self-check (xxxx), scan (xxxx)
- My timezone: （xxxx）

Prerequisites:
1. DSH Desktop with dsh engine ^0.4.0-rc.1; Node.js >= 20.18.
2. Official dsh-soul-md 0.18.x installed and enabled (do not modify its source or memory directory).
3. The four memory-maintenance scripts already exist in my workspace. If I do not have them, tell me what is missing; do not fake scripts or pretend a run can succeed.
4. The MANIFEST.json written by the backup script must satisfy the validation rules in the README.

Install steps:
- Prefer downloading the current source archive from GitHub Releases, or git clone the repository to a local folder; do not overwrite my existing memory data.
- Prefer installing the local folder as a bundle in DSH plugin management. For manual setup, add its file: path to the profile package.json dependencies, add dsh-memory-keeper to dsh.profile.bundles, configure workspace, timezone, scripts.*, and manifestFile under the memory-keeper entry of cordis.patch.yml, preserve existing settings, then reinstall dependencies.
- Fully quit and reopen DSH (do not just refresh the page).

Verify after installing:
- Confirm memory_keeper, memory_daily_append, and memory_daily_read appear.
- Run only read-only memory_keeper status / audit and report the result to me. Do not run `run` or click the Manual update button unless I explicitly ask.
- Open the Memory Keeper ("记忆整理") detail page in DSH plugin management and confirm status, environment checks, common settings, and the Manual update button render correctly.

When uninstalling:
- Disable and remove dsh-memory-keeper in DSH plugin management (or remove its profile dependency, bundle entry, and cordis.patch.yml entry), fully restart, and confirm the three tools are gone.
- Never delete official long-term memory (core.md, topics/). Let me decide what to do with keeper's daily/, daily/archive/, daily-ledger/, state.json, runs.jsonl, and reports/; first tell me where they are.
- Ask me before deleting the cloned folder or any backup.
```

### Complete uninstall

1. In DSH plugin management, disable and remove `dsh-memory-keeper`. For a manual install, remove it from the profile `package.json` `dependencies`, `dsh.profile.bundles`, and the `memory-keeper` entry in `cordis.patch.yml`, then reinstall dependencies.
2. Fully quit and reopen DSH; confirm `memory_keeper`, `memory_daily_append`, and `memory_daily_read` no longer appear.
3. Delete the local cloned or extracted plugin folder (and any old version folder you kept).
4. Optionally remove this plugin's data files (never deleted automatically): `daily/`, `daily/archive/`, `daily-ledger/`, `reports/`, `state.json`, and `runs.jsonl` under `<workspace>/03-工具/记忆维护/`, or your configured custom paths. `daily/archive/` is retained source material, not trash; delete it only when you are sure.
5. **Do not delete official long-term memory** (`core.md`, `topics/`). Those belong to official `dsh-soul-md`, not to keeper.
6. Optionally remove workspace scripts used only by this plugin; first check that nothing else depends on them.

### Local tests (optional)

```powershell
npm test   # node --test test/core.test.mjs test/daily.test.mjs test/official.test.mjs test/daily-runreal.test.mjs test/settings.test.mjs test/manual.test.mjs
```

Tests cover scheduling, backup validation, prompts, receipts, the append-only staging store and confirmation gate, official preflight, isolated end-to-end curation, the settings API, and manual update records.

## 3. Troubleshooting guide

### 1. After install/update, tools are still old or plugin management says a restart is required (package-moved)

- **Symptoms**: status is `restart-required` with reason `package-moved`, or the version/tool behavior is stale; disable/re-enable alone does not change it.
- **Cause**: DSH plugin management does not hot-load a package that was moved or replaced; the whole app must restart. The desktop page injection is also captured only once at app startup.
- **Fix/verify**: confirm the plugin is enabled; **fully quit DSH Desktop (including tray/background processes) and reopen it**. Do not only refresh the page or toggle the plugin. On Windows, inspect `%APPDATA%\@deepseek-ai\dsh-desktop\plugin-operations\operations.jsonl` (your config directory may differ); if the latest records say `application` is `restart-required`, a full restart is required.

### 2. Detail page says "no plugin settings API" or "the settings session has expired"

- **Symptoms**: the settings area reports that it could not obtain the plugin settings entry, or that the settings session expired.
- **Cause**: the page loaded without the plugin's injected settings token, or with a token from a previous app session. DSH Desktop captures page injections only at app start.
- **Fix/verify**: refresh the page (for example `Ctrl+R`) or leave and reopen the detail page. If still failing, confirm the plugin is enabled and on `2.2.1+` (its token is reused across plugin reloads in the same process), then **fully quit and reopen DSH**. Version `2.2.2+` also fixes unreadable button text in dark themes.

### 3. Detail page shows `Failed to fetch`

- **Cause**: older versions requested `127.0.0.1` cross-origin from `dsh-app://app`, which CORS blocked.
- **Fix/verify**: upgrade to `2.2.0+`, where the settings API uses a page-same-origin relative path forwarded by the desktop shell. Fully restart DSH after upgrading. If it still fails, check that the DSH host process and the plugin are running.

### 4. `status` reports an official integration preflight failure

- **Symptoms**: the official integration check says missing, disabled, wrong version, or memory path unresolved; nightly work stops.
- **Fix/verify**: enable official `dsh-soul-md` `0.18.x` in the profile and make its `memory.dir` readable (or resolvable from `DSH_HOME`). Do not patch the official plugin's source to bypass this. Re-run `memory_keeper status`/`audit`; do not expect scheduled curation to work before the check passes.

### 5. Missing scripts, wrong output format, or backup validation failure

- **Symptoms**: run fails with missing script or non-zero exit, or `backup 产物校验失败`; the watermark does not advance.
- **Cause**: the four scripts are not shipped here; or `MANIFEST.json` is missing, stale (`syncedAt` more than 5 seconds before this run's start), has `files = 0`, or has non-empty `failedItems`.
- **Fix/verify**: point `scripts.backup/index/dailyCheck/scan` and `manifestFile` at your real scripts and manifest. The backup script must refresh that manifest and the self-check must read the same backup directory. Then run `memory_keeper test` (refreshes files but curates nothing) and inspect the step results in `status`.

### 6. Windows PowerShell encoding or JSON anomalies

- **Symptoms**: Chinese text in a `.ps1` becomes garbled under PowerShell 5.1, or `MANIFEST.json` balloons to hundreds of KB.
- **Fix**: save Chinese-containing `.ps1` files as **UTF-8 with BOM**. Cast strings written to JSON explicitly to `[string]` (for example `dshAppVersion`) so PowerShell extended properties are not serialized. After moving a workspace, update `scripts.*` and `manifestFile` together, and make `daily-check.js` read the new backup directory.

### 7. Curation ran but nothing was archived / no receipt appeared

- **Cause**: the curation session did not call `confirm-curation`, or confirmation came from a different session; the raw text changed after delivery so fingerprints mismatch; or the session was not idle yet after confirmation.
- **Fix/verify**: verify in the log that the curation session called `confirm-curation` with the right `batchId`. Use `memory_keeper status` to check `pendingReceipt` / latest receipt. Unconfirmed or modified batches stay pending for retry and never archive early or write a completed receipt. Do not hand-edit ledger state.

### 8. After a manual update, the 23:30 run did not process the same staging entry again

- **This is expected**: confirmed and archived manual curation writes a manual update record. At 23:30 keeper reads records first and only processes remaining unrecorded staging entries when records exist; with no records it processes all pending staging entries as usual. Today's draft is not closed early by manual records. Check the manual record summary in `memory_keeper status` / the detail page, and `memory_keeper receipt` for the trigger and record details.

## License

MIT License.
