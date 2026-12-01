# Stage 4.9 readiness: fresh real historical replay

## Current repository state

- Branch: `main`.
- `HEAD` and `origin/main`: `a6f3bc5141671605a9a913d9c7df4ef8f0b3ee68`; synchronized, 0 ahead / 0 behind.
- The working tree is not clean: it contains existing Stage 4.7/4.8 local changes and untracked Jeffreys research modules/reports. They were preserved. This assessment adds separate files and does not overwrite earlier reports.
- No new export was supplied in this task. No private export, `.env`, database, Neon, or production credentials were accessed.

## Export and pseudonymization audit

`jeffreys-neon-export.sql` is a read-only `SELECT` limited to the preceding 180 days. The selected result columns are exactly `user_id`, `action`, UTC-formatted `created_at`, and `status`. No IP, `details`, identity/contact fields, credentials, tokens, or entity identifiers are selected.

`pseudonymize-jeffreys-export.mjs` requires exactly those four CSV headers in order. The stable mapping is held in an in-memory `Map`; output rows are constructed from the pseudonym, action, timestamp, and status only. Pseudonyms are random safe integers above PostgreSQL `INT`, so they cannot equal valid source user IDs. The map and source-ID sets are cleared and never serialized or logged. Unknown actions are replaced with `__UNKNOWN_ACTION__`. The output is created with exclusive-write semantics and the summary contains aggregates only.

The offline runner accepts only the current pseudonymized JSON array shape: exactly `user_id`, `action`, `created_at`, and `status` per record. It checks the pseudonym range, allowed action/sentinel set, status, UTC timestamp, manifest count, and period order. It rejects extra fields and source CSV. Input and report paths must be outside the repository. Insufficient windows receive sample counts but no divergence. Thresholds are computed only from calibration; holdout comparison does not affect those thresholds.

## Existing historical evidence

The existing report `jeffreys-historical-calibration-results.json` records an export period from **2026-10-27 21:45:39.961 UTC** through **2026-11-13 16:26:38.034 UTC**. It contains 173 events: 146 identified and 27 without user IDs; 5 pseudonymous users; 7 active dates out of 18 calendar dates. The largest user contributes 101 of 146 identified events. The report states that query completeness could not be independently verified because no export manifest was supplied.

That earlier analysis used a 6-day baseline. At 30/10, 50/20, and 100/40 minima it reported zero sufficient calibration and zero sufficient holdout windows. The exploratory 5/1 setting yielded only one calibration and three holdout windows; the report did not select an operational threshold. These findings are from the prior dataset only and do not establish what a fresh export will contain.

## Period calculation for the current runner defaults

The offline runner defaults to a 30-day baseline, a 24-hour current window, a 24-hour step, alpha 0.5, and sample minimums 50/20. A planning layout for up to 60 daily calibration opportunities plus 30 daily holdout opportunities needs:

| Segment | Planned duration | Purpose |
|---|---:|---|
| Baseline warm-up | 30 days | Supplies history before the first calibration current window |
| Calibration | 61 days | Allows up to 60 full, daily, half-open 24-hour current windows |
| Holdout | 31 days | Allows up to 30 full, daily, half-open 24-hour current windows |
| **Observed span target** | **about 122 days** | Warm-up + calibration + holdout, before any extra coverage buffer |

The extra day in each scoring period accounts for the 24-hour current-window duration and the runner’s exclusive period end. This is boundary arithmetic and a planning recommendation, not a statistical sample-size guarantee. Per-user windows are anchored to event times and sparse data may yield fewer or zero sufficient windows even when the calendar span is long.

The old export covers only about 17 elapsed days, shorter than the 30-day warm-up. It therefore does **not** support another meaningful replay with the current 30-day baseline. The SQL’s 180-day lookback is only a query limit; it does not prove that the audit table contains 180 days of history. A fresh export may provide older rows, but that has not been checked.

## Decision

**NO-GO for claiming a fresh real-data validation now.** No new pseudonymized export was provided, and the existing evidence is too short/sparse for the current baseline configuration. **GO to perform a fresh manual export and quality check** using the existing query, provided the available period is sufficient. If the fresh data does not meet the warm-up and period boundaries, stop and report the shortfall. If windows remain insufficient, do not lower defaults or present null thresholds as calibrated.

Even a successful offline run would be an exploratory validation, not production approval. The input contains no ground-truth labels, so it cannot establish false-positive or detection rates. The earlier readiness report’s provisional window/user-diversity gates should also be reviewed before drawing conclusions.

## New files for this stage

- `jeffreys-offline-manifest.template.json` — placeholders only; it is not ready to pass to the runner until actual UTC boundaries and event count are filled in.
- `jeffreys-stage49-real-export-guide.md` — manual export, pseudonymization, period setup, exact commands, and insufficient-data interpretation.

No validation was run on real or synthetic events in this stage.
