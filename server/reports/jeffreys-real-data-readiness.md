# Jeffreys Divergence: real-data readiness assessment

**Decision: NO-GO for starting another real-data offline validation with the historical dataset currently documented in this repository.** The recorded replay did not produce enough sufficient windows to calibrate a threshold at any of the standard minimums, and the exploratory result is far too small to support a useful threshold. A new, longer and more representative export is needed first.

This is a data-readiness assessment, not evidence that Jeffreys Divergence is or is not an effective production detector. The numerical readiness criteria below are provisional engineering gates, not statistically proven sample-size guarantees.

## Repository state and scope

- Branch: `main`.
- `HEAD` and `origin/main`: `a6f3bc5141671605a9a913d9c7df4ef8f0b3ee68`; branch is synchronized (`0` ahead / `0` behind).
- The working tree already contains untracked Jeffreys research files and reports. They predate this assessment and were left untouched.
- No database, `.env`, private export file, production credentials, Neon, or Render was accessed. No synthetic data was generated.

## Existing implementation and data handling

### Divergence and replay

`server/src/jeffreys.ts` compares fixed five-category action-count distributions using

`J(P,Q) = Σ (pᵢ − qᵢ) ln(pᵢ/qᵢ)`

with additive smoothing `alpha = 0.5`. Its default data sufficiency minima are 50 baseline events and 20 current-window events. Unknown actions map to `OTHER`. These are engineering defaults, not calibrated production thresholds.

`server/src/jeffreysReplay.ts` groups events per non-null pseudonymous user, sorts chronologically, and constructs each baseline only from events preceding its current window. Events without a user ID are excluded from this personal analysis. `server/src/jeffreysCalibration.ts` selects full non-overlapping current windows, derives candidate quantiles from calibration scores, and compares the fixed candidates to holdout scores. The calibration helper does not make overlapping windows independent; the replay study selects non-overlapping windows before comparing them.

The existing historical calibration script uses a 6-day baseline, a 24-hour current window and a 24-hour evaluation step. It reports candidate minimums `30/10`, `50/20`, `100/40`, plus an explicitly exploratory `5/1` configuration. It splits chronologically after baseline warm-up and derives thresholds from calibration only. Its default output path is the existing historical report; this assessment did not run that script or overwrite the report.

### Export fields and exclusions

`server/reports/jeffreys-neon-export.sql` is a read-only query over `public.audit_logs`, limited to the preceding 180 days. It selects only:

- `user_id` (needed as a stable grouping key before local pseudonymization);
- `action`;
- `created_at`, formatted in UTC;
- `status` (quality review only; the current divergence calculation does not use it).

It does not select IP address, email, names, phone numbers, addresses, passwords, tokens, `details`, entity identifiers, or other audit columns. The SQL itself returns source `user_id`, so its CSV output is sensitive and must remain local until the pseudonymizer processes it.

`server/reports/jeffreys-historical-import-format.md` specifies the replay JSON shape and chronological manifest. `server/reports/jeffreys-neon-export-guide.md` instructs the operator to save CSV outside the repository and not to widen the 180-day query automatically. `server/scripts/pseudonymize-jeffreys-export.mjs` validates the exact four CSV columns, creates stable-per-export random numeric pseudonyms using an in-memory map, clears that map after conversion, excludes rewriting an existing output, and emits only `user_id` pseudonym, action, UTC timestamp and status. It maps unknown action names to `__UNKNOWN_ACTION__` rather than discarding the event. The final JSON still contains behavioral timestamps/actions and should remain private and short-lived.

### Audit schema and actions in repository code

`db/migrations/003_audit_logs.sql` defines `audit_logs` with `log_id`, nullable `user_id` referencing `users(user_id)` with `ON DELETE SET NULL`, required `action VARCHAR(64)`, nullable `entity_type VARCHAR(32)` and `entity_id INT`, required `status VARCHAR(16)` constrained to `SUCCESS`/`FAILURE`, required `details JSONB` defaulting to `{}`, nullable `ip_address INET`, and required `created_at TIMESTAMPTZ` defaulting to `NOW()`. The migration adds indexes for creation time, user plus creation time, action plus creation time, and status plus creation time.

Actions emitted in `server/src/app.ts` and accepted by the export pseudonymizer include:

- Authentication: `USER_REGISTERED`, `LOGIN_SUCCESS`, `LOGIN_FAILED`, `LOGOUT`.
- Orders: `ORDER_CREATED`, `ORDER_CREATE_FAILED`, `ORDER_STATUS_CHANGED`.
- Denied access: `ADMIN_LOGS_ACCESS_DENIED`, `ADMIN_ORDERS_ACCESS_DENIED`, `ADMIN_ANOMALIES_ACCESS_DENIED`, `PRODUCTS_ACCESS_DENIED`.
- Product administration: `PRODUCT_CREATED`, `PRODUCT_UPDATED`, `PRODUCT_DELETED`.
- Incident management: `ANOMALY_STATUS_CHANGED`.

The export contains every action in each selected row; it does not filter actions. The current fixed Jeffreys grouping maps recognized actions into broad categories and maps unrecognized/future actions to `OTHER`. The historical report has no query manifest, so repository evidence does not establish whether it contains every row that the SQL would return for its time range.

## Evidence from the existing real-data report

The report `server/reports/jeffreys-historical-calibration-results.json` records analysis of a user-provided anonymized JSON export. This assessment reads only the aggregate/report content already committed to the working tree; it does not open the original private JSON.

| Measure in existing report | Recorded result |
|---|---:|
| Events | 173 |
| Events with a pseudonymous user ID | 146 |
| Events without a user ID | 27 |
| Pseudonymous users | 5 |
| Calendar span | 18 UTC dates, roughly 17 elapsed days |
| Active UTC dates | 7 |
| Dates without events within the span | 11 |
| Largest user's identified events | 101 of 146 (about 69%) |
| Exact duplicate rows detected | 0 |
| Standard configurations with sufficient calibration windows | 0 for 30/10, 50/20 and 100/40 |
| Standard configurations with sufficient holdout windows | 0 for 30/10, 50/20 and 100/40 |
| Exploratory 5/1 configuration | 1 calibration window and 3 holdout windows |

For the exploratory configuration, the report records a single calibration score (`J ≈ 0.22225`) and three holdout scores. Its 95th and 99th percentile candidates are therefore the same single calibration value; one of three exploratory holdout scores exceeded it. That is not a reliable threshold estimate, not a measured false-positive rate, and not evidence of malicious activity. The report correctly selects no operational threshold.

The action counts are concentrated in authentication activity (138 of 173 overall; 122 of 146 identified events). There are only 14 order events overall and 16 denied-access events overall, with still fewer of those tied to known users. This further limits assessment of category behavior. The report also notes no benign/attack ground-truth labels and that source-query completeness was not independently verified.

## Why the present sample is not ready

1. **Insufficient observations per window.** Even the lowest standard minimum, 30 baseline and 10 current events, yielded zero sufficient calibration or holdout windows. The default 50/20 requirement is also unmet.
2. **Very few subjects.** Five pseudonymous users cannot show whether a candidate score threshold generalizes across different user behavior. One subject contributes about 69% of all identified events.
3. **Sparse calendar coverage.** Only 7 of 18 dates have activity. Empty and low-volume windows reduce the effective number of scorable windows; they must remain `insufficient_data`, not be filled with fabricated events or treated as normal scores.
4. **Selection bias from active users.** Per-user replay excludes null-user events and requires enough observations per window. Results therefore describe only users/windows with enough activity and may not represent occasional users.
5. **No labels or verified export completeness.** Holdout exceedance can describe score behavior, but cannot estimate false-positive rate without a trusted normal/incident label set. Without an export manifest, missing time ranges or omitted rows cannot be ruled out.
6. **Dependence within users and over time.** Non-overlapping current windows avoid direct window overlap, but windows from the same person remain behaviorally clustered. They are not equivalent to independent users or independent experiments.

## Recommended collection period and split

The current export query has a fixed maximum lookback of 180 days. Use that existing bound for a future manual export rather than widening it without review. First check the actual first/last event times and daily coverage; an SQL lookback of 180 days does not mean 180 days of observed activity.

For an initial study using the current 30-day baseline candidate, aim for at least **120 calendar days of observed history**. This is a provisional planning target: approximately 30 days to warm the baseline, 60 days of calibration opportunities, and 30 days of chronologically later holdout opportunities, with some buffer for sparse days and window boundaries. For a 60-day baseline candidate, plan for at least 150 days; for a 90-day baseline candidate, plan for at least 180 days. These are timeline arithmetic and engineering targets, not statistical guarantees. If the 180-day export does not contain the needed observed span and event volume, report the shortfall; do not silently extend the query.

Before examining score results, record fixed UTC boundaries in a manifest:

1. Sort and validate the full export chronologically.
2. Reserve the earliest baseline warm-up period.
3. Use the next contiguous period for calibration and threshold selection.
4. Freeze the threshold/configuration and use only the later holdout period once.
5. Ensure every scored current window lies wholly within its assigned period. A holdout baseline may use only prior events. Do not move the split after looking at holdout divergence.

The existing format already calls for a manifest. Add actual UTC boundaries, event counts, export time range, and a non-sensitive source description; never put source user IDs or credentials in the manifest.

## Provisional engineering readiness criteria

The following gates are recommended to decide whether an offline replay is worth running. They are deliberately labeled **provisional engineering criteria**; they do not establish a universal minimum sample size or statistical power.

| Gate | Provisional pass criterion | Reason |
|---|---|---|
| Time coverage | At least 120 observed calendar days for a 30-day baseline study; all calibration and holdout windows are wholly within fixed, ordered UTC periods | Leaves warm-up, calibration and a separate holdout segment |
| Event validity | 100% of rows pass schema, UTC timestamp, status and pseudonym-format validation; duplicate rows are reported; source query and export counts/time bounds are recorded | Makes omissions and malformed data visible before scoring |
| Subject diversity | At least 30 distinct pseudonymous users with enough events to produce at least one sufficient calibration window and one sufficient holdout window at the selected minimums | Avoids basing the assessment on only a handful of highly active users; this remains a planning target |
| Calibration coverage | At least 100 sufficient, non-overlapping calibration windows spanning at least 20 eligible users | Allows a quantile to reflect more than a few observed scores; still does not guarantee a precise tail estimate |
| Holdout coverage | At least 50 sufficient, non-overlapping holdout windows spanning at least 20 eligible users | Provides a separate check on score/threshold stability |
| Concentration | No single user contributes more than 20% of sufficient windows in either period; additionally report each user's share and per-user score summaries | Prevents a pooled threshold from being effectively a one-user result. The 20% cap is a provisional review trigger, not a theorem |
| Sparse data | Report insufficient calibration and holdout windows separately; do not score empty windows or lower configured minimums after seeing results | Prevents low-volume behavior from being misrepresented as evidence |
| Labels and interpretation | Clearly state that labels are absent or describe how trusted labels were obtained; do not call unlabeled holdout exceedances false positives or attacks | Keeps conclusions within what the data can support |

For thresholds such as P95/P99, even these counts are only screening gates. Tail quantiles can remain unstable, particularly with clustered user observations. If the criteria pass, report per-user and period-stratified distributions alongside pooled summaries, and treat threshold selection as exploratory unless repeated, independently collected holdout periods support stability.

## Safe next export procedure

1. In the provider console, the project owner manually selects the intended database and runs only the existing read-only 180-day export SQL. This assessment does not perform that connection or query.
2. Save the result as CSV in a private folder outside the repository. The raw CSV includes real `user_id`; do not upload it, paste it into chat, or commit it.
3. Run the existing local pseudonymizer with input and output paths outside the repository. It creates a random stable mapping only in process memory and writes only pseudonymous IDs to the JSON. Keep the four expected fields; do not add details or entity data.
4. Confirm the converter's summary contains only counts and date bounds. Check that the output fields are exactly `user_id`, `action`, `created_at`, `status`, all non-null IDs are in the pseudonym range above PostgreSQL `INT`, timestamps parse as UTC, and no source identifiers or extra fields are present. The pseudonymizer intentionally does not persist the mapping.
5. Delete the raw CSV after confirming the JSON is usable. Keep the JSON private and outside Git. Do not send the JSON unless separately reviewed and approved; pseudonymous behavior data can still be sensitive.
6. Record the query time range, row count, UTC boundaries, missing-user count, action counts, duplicate count, daily coverage, and split manifest as safe aggregates. Be cautious with small-cell action counts that could reveal an individual's behavior.
7. Run the offline replay only after the data gates above are checked. Freeze configuration and chronological split before calculating thresholds; use no production database and create no incidents.

## Final decision

**NO-GO** for meaningful real-data calibration/holdout validation using the currently documented export. Its five users, seven active dates, 69% concentration in one user, and zero sufficient windows under all standard minimums make a threshold unsupported. The one exploratory calibration window is not enough to select a threshold.

**Next step:** collect a new, manually exported and locally pseudonymized dataset using the existing 180-day read-only query, then verify it against the provisional gates before running replay. If the new export still misses event-volume or user-diversity gates, report that validation remains inconclusive rather than weakening the minima. Passing the gates would justify offline validation only; it would not by itself justify production integration.
