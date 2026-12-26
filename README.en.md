# dsh-memory-keeper

[中文](README.md) · Version 1.1.0-daily.1 (daily-staging trial prototype)

## Features

Daily memory maintenance as a DSH plugin with scheduling, a handled-slot watermark, failure retries, and visible receipts. Deterministic work runs in the DSH host; the dedicated session "记忆整理" is woken only when new scanned material or closed daily staging notes are waiting.

- **Schedule and catch-up**: runs once per day at the local time configured in the profile (23:30 America/Toronto on the author's machine). If DSH was closed or the machine slept, only the most recent missed beat is caught up; an already handled beat is never repeated.
- **Four deterministic steps**: invokes the workspace's backup, index rebuild, daily self-check, and recent-24-hour scan scripts. A failure retries with a 15-minutes-times-attempts delay up to 3 attempts. Plugin unload/reload does not count as failure and does not advance the watermark. When there is neither new scanned text nor pending daily staging material, the run is recorded as `no-new-material` without waking the model.
- **Memory snapshots and layered audit (v1.0)**: read-only pass over `core.md` and `topics/*.md` recording bytes, lines, level-2 headings, and SHA-256 fingerprints. Warns when core exceeds 64 KB, a topic exceeds 32 KB, or core has duplicate level-2 headings. Warnings are advisory; memory is never auto-deleted or auto-edited.
- **Curation receipts (v1.0)**: saves a pre-curation snapshot at wake time, takes another once the dedicated session is idle, and writes the before/after diff (added/modified/removed files, total bytes, core line delta) plus audit results to `reports/` as JSON, Markdown, and `latest.*` (last 30 kept by default). The model still curates through `memory_rewrite` and other tools; the plugin neither writes memory content nor grades its quality.
- **Daily staging curation (v1.1.0-daily.1 prototype)**: works with the daily raw buffer prototype in `dsh-soul-md` (`memory_append` writes to `daily/YYYY-MM-DD.md` during the day and rolls over at 23:30). The nightly run lists closed staging days and tells the curation session to read a specific date with `memory_daily_read` before deciding what to merge into core, topics, or selected blocks. Since scan text overlaps the buffer, the buffer is used for exact detail without recording facts twice. Once the curation session is idle, the plugin moves the original staged files for that beat into `archive/` (appending instead of overwriting on a name collision, never deleting originals), then takes the after snapshot and writes the receipt. A failed archive keeps `pendingReceipt` and is retried on a later tick without a completed receipt. A pending staging day wakes curation even when the scan window found no new text.
- **`memory_keeper` tool**: `status` (next beat, watermark, latest run, current snapshot, pending staging days, receipts), `audit` (read-only audit), `receipt` (latest curation receipt), `test` (deterministic four steps with a test receipt; does not wake the model, move the watermark, or archive staging files), `test-delivery` (delivery channel check that touches no memory), `run` (manual real curation; wakes the model and may change memory).

> This is Xiaojing's personal trial-quality prototype branch, not an upstream stable release. Without a `dsh-soul-md` build that writes `daily/`, the plugin still curates scanned text as before.

## Install and uninstall

**Install**

1. Use DSH Desktop (`^0.3.0-rc.4` required) with Node.js 20.18+. The plugin has no third-party npm dependencies.
2. Clone locally:

   ```powershell
   git clone https://github.com/jia-silence/dsh-memory-keeper.git
   ```

3. In DSH plugin management, install this folder as a bundle and enable it. Manually, add `"dsh-memory-keeper": "file:D:/your/path/dsh-memory-keeper"` to `dependencies` in the profile's `package.json` and enable the bundle.
4. Configure `config` for `memory-keeper` in the profile's `cordis.patch.yml` as needed: `workspace`, `timezone`, `hour`, `minute`, `scanHours`, `maxAttempts`, `retryDelayMinutes`, `sessionTitle`, plus paths such as `corePath`, `topicsDir`, `dailyDir`, `dailyArchiveDir`, `reportsDir`, and `scripts.backup/index/dailyCheck/scan`. Defaults: `workspace` from `DSH_WORKSPACE` else `D:\DSH_DATA`; schedule 03:00 America/Toronto; core memory at `%USERPROFILE%\.dsh\soul-md\memory\global\core.md`; `dailyDir` / `dailyArchiveDir` are the `daily` / `archive` siblings of the core file's directory; state and receipts under `<workspace>\03-工具\记忆维护\`; the four scripts are the existing backup, index, self-check, and scan scripts in that workspace. First enablement only records the current watermark and does not replay an earlier beat.
5. Restart or reload the plugin and confirm `memory_keeper` is listed. Start with the read-only `status` / `audit`, then use `test` to verify the deterministic steps (it really refreshes backup, index, self-check log, and scan file, but does not wake the model or edit memory content).

**Uninstall**

1. Disable and remove `dsh-memory-keeper` in DSH plugin management (or remove it from the profile dependencies and bundle list), then restart DSH.
2. Delete the cloned plugin folder.
3. Optional: delete `state.json`, `runs.jsonl`, and `reports\` under `<workspace>\03-工具\记忆维护\` to clear plugin state, logs, and receipts. Uninstalling does not delete memory files (`core.md`, `topics/`), scan output, or backups; remove those yourself if desired.
