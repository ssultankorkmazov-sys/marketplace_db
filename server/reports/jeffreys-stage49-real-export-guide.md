# Stage 4.9: fresh historical export and offline validation

This process is manual and local. Do not send credentials, raw CSV, event JSON, or the pseudonym mapping to chat or Git. Do not run the export through this assistant. The offline runner has no database connection and does not read `.env`.

## 1. Export from Neon SQL Editor

1. Sign in to Neon yourself and verify the intended project, production branch, and database in the console.
2. Open SQL Editor and run the read-only query in `jeffreys-neon-export.sql`.
3. The query selects exactly `user_id`, `action`, UTC `created_at`, and `status`, from the preceding 180 days. It does not select IP, `details`, email, names, phone numbers, addresses, credentials, or entity data. Do not widen the range automatically if the result is sparse.
4. Save the result as CSV in a private folder outside the repository, for example `C:\PrivateData\audit-export-stage49.csv`. Do not open/resave it in a spreadsheet program.
5. Record the export row count and observed first/last timestamps from the query result. If available coverage is shorter than the period plan below, stop and record the shortfall; do not invent events or claim validation.

The CSV temporarily contains real `user_id` values. Keep it private and delete it after successful pseudonymization and checks.

## 2. Pseudonymize locally

From the repository root, choose new output filenames that do not already exist:

```powershell
node .\server\scripts\pseudonymize-jeffreys-export.mjs `
  --input-csv "C:\PrivateData\audit-export-stage49.csv" `
  --output-json "C:\PrivateData\jeffreys-events-stage49.json"
```

The script requires exactly the four CSV headers in this order: `user_id,action,created_at,status`. It maps each source ID to a stable random numeric pseudonym in memory only; the output contains only the pseudonym, action, timestamp, and status. The mapping is not written, printed, or retained after conversion. Unknown actions are replaced by `__UNKNOWN_ACTION__`. The script refuses to overwrite an existing JSON file and reports only aggregate counts and date bounds.

The raw CSV can then be deleted. Do not put the JSON or CSV in the repository; even pseudonymized action/timestamp data remains sensitive.

## 3. Check period coverage and complete the manifest

Use the observed timestamps from the new export, not the older report. Preserve the same pseudonym across the complete event file; do not separately pseudonymize calibration and holdout extracts.

The runner defaults are a 30-day baseline, 24-hour current window, 24-hour evaluation step, and minimums of 50 baseline / 20 current events. For a planning layout with up to 60 daily calibration windows and 30 daily holdout windows, allow for half-open period boundaries and the 24-hour current window:

- 30 days baseline warm-up;
- 61 days calibration period (up to 60 full daily current windows);
- 31 days holdout period (up to 30 full daily current windows);
- total observed date span: approximately 122 days from the warm-up start to the exclusive holdout end.

These are engineering period lengths, not a promise that activity will meet sample minima or produce that many scored windows. The runner’s per-user windows are anchored on that user’s event timeline, so sparse activity can reduce the number further. Prefer additional coverage beyond 122 days when available within the existing 180-day export. Do not assume the 180-day query actually contains 180 days of records.

Let `T0` be the first event timestamp in the fresh export. A contiguous template is:

- `calibrationStartInclusive = T0 + 30 days`;
- `calibrationEndExclusive = calibrationStartInclusive + 61 days`;
- `holdoutStartInclusive = calibrationEndExclusive`;
- `holdoutEndExclusive = holdoutStartInclusive + 31 days`.

Before running, replace all `REPLACE_WITH_UTC_TIMESTAMP` values and `exportedEventCount` in `jeffreys-offline-manifest.template.json`. Save the completed manifest outside the repository, e.g. `C:\PrivateData\jeffreys-manifest-stage49.json`. Keep UTC `Z` timestamps. Verify the event count exactly equals the JSON array length. Do not change boundaries after examining divergence results.

If the observed export does not cover the warm-up, calibration, and holdout intervals, the run may produce zero or insufficient windows. Do not shift periods based on scores, shorten the baseline, or lower minimum observations just to obtain a result.

## 4. Run offline replay

Build the existing backend research modules, then run the separate local runner:

```powershell
npm --prefix server run build

node .\server\scripts\jeffreys-offline-replay.mjs `
  --input "C:\PrivateData\jeffreys-events-stage49.json" `
  --manifest "C:\PrivateData\jeffreys-manifest-stage49.json" `
  --output "C:\PrivateData\jeffreys-report-stage49.json" `
  --baseline-days 30 `
  --current-window-hours 24 `
  --evaluation-step-hours 24 `
  --alpha 0.5 `
  --minimum-baseline 50 `
  --minimum-current 20 `
  --quantiles 0.95,0.99
```

The input and report paths must be outside the repository. The output must be a new filename; the runner refuses overwrite. The manifest may also be kept outside the repository. The runner rejects source CSV shape, extra/sensitive event fields, source-range user IDs, invalid actions/status/timestamps, count mismatches, and overlapping or unordered periods.

## 5. Interpret insufficient-data results

- `insufficient` windows are recorded with baseline/current counts and `divergence: null`; they were not scored.
- If calibration has no sufficient windows, threshold candidates are `null`. There is no calibrated threshold to apply to holdout.
- If holdout has no sufficient windows, independent comparison is unavailable; do not infer stability from an empty holdout.
- Holdout exceedances are descriptive only. The accepted format has no ground-truth incident labels, so false-positive rate, detection rate, precision, and recall are not calculated.
- A successful command means the file was validated and replayed; it does not establish detector quality or production readiness.

Keep the completed report private. Share only reviewed aggregate findings with no user references or narrow cells. Delete the raw CSV when checks finish and retain the event JSON/report only as long as needed.
