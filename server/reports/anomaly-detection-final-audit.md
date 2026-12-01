# MarketKZ anomaly detection: final technical audit

**Assessment date:** 2026-11-14
**Scope:** repository code, tests, and checked-in research artifacts only. No database, Neon, Render, `.env`, or production credentials were accessed.

## Repository state

- Branch: `main`.
- `HEAD` and `origin/main`: `a6f3bc5141671605a9a913d9c7df4ef8f0b3ee68`; synchronized (0 ahead, 0 behind).
- Working tree: **not clean**. Existing modified tracked files include backend app/config/index/README/tests and frontend API/dashboard/tests. Existing untracked work includes Jeffreys modules, scripts, tests, UI components, and research reports. This audit preserved that work and created this separate report only.
- `server/src/anomalies.ts` and migrations 004/005 have no worktree diff; the three active rule definitions were not changed in the current local changes.

## Implemented subsystem

### Audit logging and event intake

`server/src/audit.ts` writes audit rows and publishes committed audit records. Audit actions used by the application include authentication events (`USER_REGISTERED`, `LOGIN_SUCCESS`, `LOGIN_FAILED`, `LOGOUT`), order events (`ORDER_CREATED`, `ORDER_CREATE_FAILED`, `ORDER_STATUS_CHANGED`), admin access denials, product administration, and `ANOMALY_STATUS_CHANGED`.

Migration 004 adds incident, incident-event link, and queue tables plus the `audit_logs` trigger that puts newly inserted audit rows into the transactional outbox. It deliberately does not replay old audit history. Migration 005 adds retry error and dead-letter timestamps. These migrations are additive in source; this audit did not verify that any remote database has them applied.

### Active rule-based detectors

The three existing rules in `server/src/anomalies.ts` remain the operational detectors:

| Rule | Default threshold and window | Evidence source/grouping |
|---|---|---|
| `REPEATED_FAILED_LOGINS` | 5 events / 120 seconds | `LOGIN_FAILED` with `FAILURE`, same known user |
| `REPEATED_ADMIN_ACCESS_DENIED` | 5 / 120 seconds | Relevant admin-denial or insufficient-role mutation failures, grouped by authenticated user |
| `UNUSUAL_ORDER_ACTIVITY` | 5 / 300 seconds | `ORDER_CREATED` with `SUCCESS`, same known user |

Thresholds and windows are configurable and validated. Unknown/unidentified users do not produce person-specific incidents. The current detection rules and default values are unchanged from `HEAD` in this worktree.

### Queue, worker, and incident lifecycle

- `server/src/index.ts` starts the worker alongside the HTTP and realtime servers and closes it during shutdown.
- `processPendingAnomalyEvents` claims eligible rows using `FOR UPDATE SKIP LOCKED`, evaluates and links evidence in a PostgreSQL transaction, marks the queue row processed in that same transaction, then publishes after commit.
- Failures roll back event/incident writes, preserve a sanitized error summary, schedule a retry with backoff, and dead-letter the record after five attempts. The queue dashboard returns aggregate counts and last successful processing time, not `last_error` contents.
- Per-rule/user advisory transaction locks and a partial unique index on active incident deduplication keys prevent concurrent duplicate active incidents. Repeated matching events update active incident evidence. A resolved/false-positive incident is terminal; later activity may create a new active incident.
- Risk scoring is deterministic and based on the rule base score plus 10 per event above its configured threshold, capped at 100. Severity uses fixed score bands. Recommendations are deterministic, evidence-based prompts; no automatic user or business action is taken.
- Admin status changes are transactional and write `ANOMALY_STATUS_CHANGED` audit history. Incident details include a chronological timeline projection with event time/action/status and safe entity identifiers; the projection omits IP and arbitrary `details`.

### Admin API and UI

The current app exposes admin-protected list, queue statistics, detail/timeline, status update, and statistical-status endpoints under `/api/v1/admin/anomalies`. The routes resolve the existing server session and check the database role; the UI does not serve as the authorization boundary. Unauthorized and non-admin attempts are audited.

`src/pages/AdminAnomalies.tsx` includes overview/severity, filters, pagination, incident details/evidence/recommendations, status controls, timeline, Queue Monitoring, loading/error/empty states, and the shared realtime connection indicator. The tests cover API-backed data, filters, evidence/recommendations, status UI, and insufficient statistical data.

The existing administrator WebSocket at `/api/v1/admin/logs/stream` authenticates the cookie session and admin role at connection and periodically revalidates it. It closes on session revocation/role loss, handles heartbeat/disconnect, rejects unknown paths, and publishes incident notifications over the existing connection. Realtime tests exercise these behaviors with a local HTTP/WebSocket test server and mocked database session queries; they are not a browser-to-PostgreSQL end-to-end test.

### Jeffreys experimental tooling

- `server/src/jeffreys.ts` is a separate pure module using the fixed five categories, additive smoothing, and the documented symmetric KL formula. Replay, calibration, grouping studies, and offline validation are separate research modules/scripts.
- `server/src/jeffreysContract.ts` returns only a status contract. The admin API labels it experimental and `operational: false`; enabling the config flag changes the status to `NOT_INTEGRATED`, not to an active detector.
- No Jeffreys call is present in the production anomaly worker, incident creation path, scoring, severity, or realtime event processing. The Dashboard explicitly says it is not used to detect incidents or affect risk/severity.
- Offline replay accepts a pseudonymized event format and manifest, orders events chronologically, requires complete baseline/current windows, uses calibration-only threshold candidates, reports insufficient windows, and does not access a database or persist incidents.
- Existing real-data research artifacts describe only a sparse export (173 events, 5 pseudonymous users, 27 events without a user ID, 18 calendar days). Prior reports found no sufficient standard-minimum windows and conclude NO-GO for a meaningful threshold. The separate 7-day experiment has at most a few candidate windows and its holdout was already examined; it is exploratory, not independent validation. Synthetic reports are explicitly marked synthetic and do not establish production performance.

## Verification and test coverage

The repository has unit/route tests in `server/tests/anomalies.test.ts`, `server/tests/realtime.test.ts`, `server/tests/audit.test.ts`, `server/tests/health.test.ts`, plus the Admin Dashboard tests. The PostgreSQL integration suite is guarded by `TEST_DATABASE_URL`; tests verify local host and a database name ending in `_test` (the anomaly suite specifically requires `market_db_test`). The anomaly integration test exercises the three rules, trigger-to-queue insertion, worker processing, event links, evidence, scores/severity, admin API access, and status transition.

**Commands actually executed in this audit:**

- `npm --prefix server test` — **passed: 164 tests; 7 skipped** across 18 passed files and 2 skipped files. The 7 skipped tests are the PostgreSQL integration tests because no `TEST_DATABASE_URL` was supplied to this run. An initial sandbox-restricted run could not open loopback sockets; rerunning with local loopback permission completed successfully.
- `npm test` — **passed: 51 tests** across 8 files. React Router emitted only future-version advisory warnings.
- `npm --prefix server run build` — **passed** (TypeScript build).
- `npm run build` — **passed** (TypeScript check and Vite production build).
- `git diff --check` — **passed**; Git printed line-ending normalization notices for preexisting modified files.

No PostgreSQL statements or migrations were executed. No production HTTP or WebSocket checks were performed.

## Findings

### Critical

**No critical code defect was confirmed by repository review and the executed unit/route tests.** This is not proof of production database readiness or a full end-to-end deployment check.

### Important

1. **Real PostgreSQL integration remains unverified in this audit.** Trigger execution, outbox persistence, transaction rollback, row locking/deduplication, retries, and dead-letter behavior have focused code and mock tests, but this run skipped all seven PostgreSQL integration cases. Before a database-backed demonstration, run the guarded integration suite only with an explicitly local `TEST_DATABASE_URL` targeting a database ending `_test`, after confirming migrations 004 and 005 are present there.
2. **Worker retry/dead-letter edge cases are unit-tested, not comprehensively exercised against PostgreSQL.** The current integration test concentrates on the three detection rules and linked incidents; it does not force PostgreSQL transaction failures or exercise the retry counter/dead-letter transition end-to-end.
3. **Realtime is tested at the WebSocket server layer, not end-to-end from a signed-in browser through the worker and database.** A short manual admin demonstration should verify a new incident updates the open dashboard and that a normal account is denied.
4. **The trigger only queues audit rows inserted after migration 004.** Existing audit history is intentionally not backfilled, so historical events will not generate incidents automatically.
5. **Production schema and deployed code were not inspected.** The local source and builds cannot confirm Render’s deployed commit, Neon’s migration state, or production worker logs. Use `/api/health/ready` and the deployment panel/logs for that separate check; do not run production migrations as part of this audit.

### Optional

1. Add a real PostgreSQL test that injects a transactional processing failure and verifies rollback, persisted retry metadata, and dead-letter at attempt five. This is the most valuable follow-up test but is not required to show the main rules in a classroom demo if the existing local integration scenario passes.
2. Add a small browser-level demonstration check for dashboard refresh/reconnect. Existing WebSocket tests already cover authorization, revocation, publish, and disconnect behavior at the server level.
3. Keep the experimental Jeffreys panel clearly labeled. Do not present synthetic scores, exploratory seven-day output, or the sparse prior export as a calibrated production detector.

## Smallest recommendation for final demonstration

No code change is required based on the tests executed here. For the strongest minimum demonstration:

1. Confirm the intended local demo database is a separate `_test` database and that its readiness check reports the anomaly schema complete (including 004/005 objects).
2. Run the PostgreSQL integration suite against that local test database; keep production `DATABASE_URL` out of the test process.
3. Demonstrate the three existing scenarios, the generated incident evidence and recommendations, a status change, the linked event timeline, and realtime update while signed in as an admin; show that the same admin endpoints reject an ordinary user.
4. Describe Jeffreys only as an experimental offline research path, not an active detector. Explain that the historical sample is too sparse for a defensible threshold.

The system is **ready for a code-level classroom demonstration**, subject to the local PostgreSQL integration check above. It is **not verified here as production-ready** and Jeffreys is **not ready for operational integration**.
