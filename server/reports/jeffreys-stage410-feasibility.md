# Stage 4.10: 7-day Jeffreys baseline feasibility

## Scope and repository state

- Branch `main`; `HEAD` and `origin/main` are both `a6f3bc5141671605a9a913d9c7df4ef8f0b3ee68` (0 ahead / 0 behind).
- The worktree already contains Stage 4.7/4.8 local changes and untracked Jeffreys files. They were not altered or removed.
- No private export, `.env`, database, Neon, or production credentials were accessed. No replay was run in this task.
- The repository's prior calibration artifact uses a 6-day baseline. The reported latest attempt with the 30-day manifest is not present as an artifact here; its described zero-window behavior is explainable from the current replay and period-selection code.

## Why a 30-day manifest can produce zero windows

`replayJeffreysEvents` starts evaluation at each user's first event, advances by the configured step, and adds the user's final event time if it is not already on the step. For each evaluation time `t`, the 24-hour current window is `[t - 24h, t]` and the baseline is the 30 days immediately before that current window.

For the 30-day baseline to be complete relative to the export, its start must be at or after the earliest observed event. Therefore the earliest possible current window starts at `T0 + 30d`, and its evaluation time is at least `T0 + 31d`, where `T0` is the first exported event. The prior report ends about 16.78 days after `T0`. No complete 30-day baseline can exist in that historical range. Independently, `selectNonOverlappingReplayPoints` discards windows whose current start is before the manifest period or whose current end is on/after the exclusive period end. A manifest placed beyond the event timeline can therefore exclude all candidates as outside-period as well.

## 7-day feasibility using the report already in the repository

The saved historical report describes 173 events, 5 pseudonymous users, 18 calendar UTC dates, and only 7 active dates, from `2026-10-27T21:45:39.961Z` through `2026-11-13T16:26:38.034Z`. It reports 5 non-overlapping calibration windows and 7 holdout windows for its 6-day/24-hour replay. The exploratory results include a calibration point whose current window starts on `2026-11-02T21:54:33.936Z`, before the new 7-day warm-up boundary.

The separate manifest [jeffreys-7day-exploratory-manifest.json](./jeffreys-7day-exploratory-manifest.json) moves calibration start to `T0 + 7d`, while retaining the recorded calibration end and holdout boundaries. That known early calibration window is now outside the calibration period. The existing aggregate window counts therefore give these **pre-sufficiency upper bounds** for the same event sequence and split:

| Period | Candidate non-overlapping windows before sample minima | Basis |
|---|---:|---|
| Calibration | At most 4 | 5 previously selected, minus the known window starting before the adjusted calibration start |
| Holdout | At most 7 | Existing holdout start is more than 7 days after the first event, so moving the baseline from 6 to 7 days does not introduce an earlier-than-export baseline for those windows |

These are window-count bounds, not verified output from a new run. The exact user-level window rows and all their sample counts are not in the saved aggregate report. In particular, whether any of these windows individually meet the unchanged 50-event baseline and 20-event current minima cannot be confirmed without the local pseudonymized input. The existing report found zero sufficient windows even with 30/10 under a 6-day baseline; it does not establish that a 7-day baseline will meet 50/20.

Even if all 11 candidate windows were sufficient, this sample cannot satisfy the prior provisional engineering readiness gates of 100 sufficient calibration windows and 50 holdout windows across broad user coverage. There are only five pseudonymous users. A 95th/99th percentile from at most four calibration windows is not a reliable threshold estimate.

## Manifest and experimental command

The separate manifest is tied only to the prior 173-event export described in the repository report. It is not a template for a new export: if the input file has different timestamps or event count, create a new manifest from that export and verify the count. Its holdout period was already inspected in the prior calibration report, so it is **not an independent holdout**. This run can only check whether the existing data can form any 7-day windows.

If the existing local file `C:\PrivateData\jeffreys-events.json` is still the same 173-event export, run this from the repository root. The output path must be new and outside the repository; the runner refuses to overwrite it.

```powershell
npm --prefix server run build

node .\server\scripts\jeffreys-offline-replay.mjs `
  --input "C:\PrivateData\jeffreys-events.json" `
  --manifest ".\server\reports\jeffreys-7day-exploratory-manifest.json" `
  --output "C:\PrivateData\jeffreys-7day-exploratory-report.json" `
  --baseline-days 7 `
  --current-window-hours 24 `
  --evaluation-step-hours 24 `
  --alpha 0.5 `
  --minimum-baseline 50 `
  --minimum-current 20 `
  --quantiles 0.95,0.99
```

Do not lower the 50/20 sample minima to force scoring. Quantiles are experimental candidates derived from calibration only; they are not production thresholds.

## Conclusion

**Technically feasible for an exploratory replay, statistically inadequate for calibration.** The prior 18-day timeline can yield at most about 4 calibration and 7 holdout candidate windows after adjusting the calibration start for a 7-day baseline. Whether any pass 50/20 remains unverified without reading the private export; no such claim is made here. The known 5-user sample and tiny calibration-window count are insufficient for independent real-data validation or production calibration. The 30-day default and all production settings remain unchanged.
