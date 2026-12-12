# MarketKZ backend and local catalog database

The canonical fresh-install path combines the seven-table base schema and labelled TEST DATA in `../db/marketplace_db.sql` with chronological migrations `001_auth.sql` through `009_reviews_user_product_unique.sql`. The backend never imports data on startup.

## Local development database

1. Copy the root `.env.example` to `.env` and adjust the local PostgreSQL credentials if needed. The database role must be allowed to create a database.
2. Start a local PostgreSQL server. If Docker is installed, from the repository root run `docker compose up -d postgres`. Docker is optional; an installed local PostgreSQL server works too.
3. From the repository root, explicitly allow initialization and run the guarded importer:

   ```powershell
   $env:ALLOW_DB_INIT = 'marketkz-local-dev'
   npm --prefix server run db:init
   Remove-Item Env:ALLOW_DB_INIT
   ```

   The initializer accepts only explicit `DATABASE_URL` targets `market_db` or `market_db_test` on localhost/127.0.0.1 port 5432. It first checks the active PostgreSQL identity and refuses any target containing schema objects; it does not drop tables or delete data. It imports the seven-table base and verifies 50 TEST DATA rows per core table, 350 total, seven base foreign keys and each `SERIAL` sequence's next value. It then applies migrations 001–009 under the same advisory lock, still inside the seed transaction, and verifies the complete ledger and three views before committing. Any failure rolls back both seed and migrations.

4. Install backend dependencies once and run the API:

   ```powershell
   npm --prefix server install
   npm --prefix server run dev
   ```

   `GET http://localhost:3001/api/health` checks the live database connection. Catalog endpoints are under `/api/v1`.

`db:migrate` reads only `TEST_DATABASE_URL` and accepts exactly localhost/127.0.0.1:5432/`market_db_test`. It never loads `.env` or falls back to `DATABASE_URL`. `db:migrate:main` separately reads `MAIN_MIGRATION_DATABASE_URL` and validates the active database/address/port for `market_db`; `db:migrate:copy` reads only `MIGRATION_COPY_DATABASE_URL` for `market_db_migration_test`. Each local runner applies the same chronological 001–009 set. This guide covers local setup only; production migration procedures are maintained separately. Integration tests use only `TEST_DATABASE_URL`, never initialize or migrate automatically, and are not run unless that value passes the exact local `market_db_test:5432` guard.

The separate Neon workflow is not part of local initialization. `db:preflight:neon` performs a read-only readiness check, while `db:migrate:neon` requires `--confirm-production-neondb`, a dedicated `NEON_MIGRATION_DATABASE_URL`, verified TLS, and a matching `neondb.public` session. Preflight readiness does not replace an independent production migration review.

The restored-copy rehearsal applies migration files 001–009 in order through the shared transaction and advisory lock. Existing complete legacy schemas for 001 and 002 are recorded without rerunning their SQL; incomplete or incompatible definitions cause a rollback. Migration 008 intentionally replaces the three canonical analytical view definitions and records its migration only after successful DDL. The migration runners do not use generic database URL fallbacks.

## Catalog API

- `GET /api/v1/categories` (also accepts a trailing slash)
- `GET /api/v1/categories/:categoryId`
- `GET /api/v1/categories/:categoryId/products`
- `GET /api/v1/products/:productId`
- `GET /api/v1/products?q=phone&categoryId=1&sortBy=price&sortOrder=asc&page=1&pageSize=20`

Product list responses include `items`, `page`, `pageSize`, `total`, and `totalPages`. Maximum `pageSize` is 100. `sortBy` is restricted to `id`, `price`, or `name`; values are never interpolated from arbitrary client input into SQL.

## Authentication API

- `POST /api/v1/auth/register` creates an ordinary account and starts a session.
- `POST /api/v1/auth/login` verifies a scrypt password hash and starts a session.
- `GET /api/v1/auth/me` returns the current session's public user profile.
- `POST /api/v1/auth/logout` revokes the session.
- `PATCH /api/v1/profile` updates the authenticated account's name, phone, and address only.

Sessions use `HttpOnly; SameSite=None` cookies and hashed random tokens in PostgreSQL. In production the cookie is also `Secure`. The GitHub Pages frontend and Render API are cross-site, so browser third-party-cookie policies can still block this cookie even when CORS and `credentials: include` are correct. The production same-origin setup below removes that dependency without changing the existing cookie contract.

### Same-origin Render app

To build the same-origin app on the existing Render web service, set its **Root Directory** to the repository root, **Build Command** to `npm run build:render`, and **Start Command** to `npm --prefix server start`. The Render build mode forces Vite `base=/` and API `/api/v1`, regardless of a stale `VITE_BASE_PATH` or `VITE_API_URL` environment value. Keep the existing `DATABASE_URL` server secret unchanged and leave `VITE_CANONICAL_APP_URL` unset on Render. The build creates the root `dist/` frontend and the backend serves it in production. The GitHub Pages build explicitly uses `/marketplace_db/` and redirects visitors and deep links to `https://marketkz-api.onrender.com` so login requests and session cookies share one origin.

To enable the local admin demonstration, register an ordinary account through the app. Then connect to the local database as its trusted owner, run the `SELECT` and targeted `UPDATE users SET role = 'admin' ... AND password_hash IS NOT NULL` examples in the root README, and verify exactly one row was updated. Never add role selection to registration or profile forms, and never commit database credentials.

## Orders API

- `POST /api/v1/orders` accepts product ids, quantities, delivery details, and a demo payment method. The server ignores client prices and totals, reads and locks current product rows, checks stock, decrements inventory, and writes the order, items, and Pending payment in one transaction. It never collects card credentials.
- `GET /api/v1/orders` returns order summaries, items, and payment status for the session user only.
- `GET /api/v1/orders/:orderId` returns an order only if it belongs to the session user; otherwise it returns 404.

## Admin MVP API

All routes below require a valid server session whose current database role is `admin`.

- `GET /api/v1/admin/orders` lists orders, buyers, items, and payment status (demonstration only).
- `GET /api/v1/admin/products` lists products.
- `POST /api/v1/admin/products` creates a validated product.
- `PATCH /api/v1/admin/products/:productId` updates a validated product.
- `DELETE /api/v1/admin/products/:productId` deletes an unreferenced product. PostgreSQL foreign keys protect products referenced by an order or review; those attempts return 409 without deleting related history.

## Rule-based anomaly detection

Apply additive migrations `004_anomaly_incidents.sql` and `005_anomaly_queue_dead_letter.sql` through an explicitly reviewed migration process before deploying this backend phase. The repository migration runner is deliberately restricted to the local `market_db_test` database; it must not be used for production. Migration 004 does not rewrite existing data or replay historical `audit_logs`; migration 005 adds only nullable error/dead-letter metadata. A trigger places future audit inserts in `anomaly_event_queue` in the same transaction. The worker processes each queued event transactionally, links evidence to audit log IDs, retries failures with exponential backoff up to five attempts, then records a redacted error summary and dead-letter timestamp. It uses a per-subject advisory lock plus a partial unique index to avoid duplicate active incidents. `/api/health/ready` reports HTTP 503 until catalog and all required anomaly schema objects, including the enabled trigger and exact function body, are available. PostgreSQL integration tests run with `npm --prefix server run test:integration` only when a local `TEST_DATABASE_URL` points to a database ending in `_test`; the anomaly integration test additionally requires migrations 004 and 005 to be applied there. Tests never apply migrations automatically.

The initial thresholds default to five events: failed logins per known account in 120 seconds, authenticated administrative access denials per account in 120 seconds, and created orders per account in 300 seconds. Configure them with `ANOMALY_FAILED_LOGIN_THRESHOLD`, `ANOMALY_FAILED_LOGIN_WINDOW_SECONDS`, `ANOMALY_ADMIN_DENIED_THRESHOLD`, `ANOMALY_ADMIN_DENIED_WINDOW_SECONDS`, `ANOMALY_ORDER_THRESHOLD`, and `ANOMALY_ORDER_WINDOW_SECONDS`. `ANOMALY_POLL_INTERVAL_MS` defaults to 5000. Values are validated on startup. Risk scores are deterministic: base scores are 55, 65, and 50 for the three respective rules, plus 10 per event above threshold, capped at 100. Severity is MEDIUM 40–69, HIGH 70–89, CRITICAL 90–100 (LOW is reserved for future lower-scored detections). Recommendations are rule-based and require administrator judgment; no account or business action is taken automatically.

The experimental Jeffreys Divergence dashboard/API contract is not connected to the anomaly worker and cannot create incidents. `JEFFREYS_DETECTOR_ENABLED` defaults to `false`; the current endpoint remains non-operational even when set to `true` and reports `NOT_INTEGRATED`. Do not enable it as a production detector: the flag is reserved for a future implementation after real-data calibration and review. The contract endpoint is `GET /api/v1/admin/anomalies/statistical-status` and requires an administrator session.

### Jeffreys Shadow Mode (observational, local evaluation only)

Migration `006_jeffreys_shadow_mode.sql` adds a singleton checkpoint and `jeffreys_shadow_evaluations`. The shadow processor is a separate lifecycle from the rule worker, reads only bounded `SELECT` windows from `audit_logs`, and writes only those two tables. It does not use or update `anomaly_event_queue`, create incidents, or change any rule output. `JEFFREYS_SHADOW_MODE_ENABLED` defaults to `false`; when false, the processor does no database work. The existing `JEFFREYS_DETECTOR_ENABLED` flag and statistical-status endpoint contract are separate and unchanged.

Defaults are a 30-day baseline, 24-hour current window, daily evaluation cadence, one-hour allowed-lateness grace, alpha 0.5, minimums 50/20, at most 25 users per tick and 2,000 read events per window. A window exceeding the read cap is stored as `WORK_LIMIT_EXCEEDED` without a divergence. Event-time windows are half-open and ordered by `created_at`; a second account sweep catches rows committed during the first sweep. Rows that arrive after that verification pass and have timestamps in a finalized window are not retroactively replayed. Changing statistical profile parameters requires incrementing `JEFFREYS_SHADOW_PROFILE_VERSION`; the stored signature prevents silently reusing a checkpoint with different settings.

To evaluate locally, first set `TEST_DATABASE_URL` to the local database `market_db_test`, then apply pending migrations with the guarded command `npm --prefix server run db:migrate`. This runner refuses any other database and must not be used for production. In the backend PowerShell terminal, explicitly enable the separate processor:

```powershell
$env:JEFFREYS_SHADOW_MODE_ENABLED = 'true'
$env:JEFFREYS_SHADOW_PROFILE_VERSION = 'shadow-v1'
npm --prefix server run dev
```

Optional settings are `JEFFREYS_SHADOW_BASELINE_WINDOW_SECONDS`, `JEFFREYS_SHADOW_CURRENT_WINDOW_SECONDS`, `JEFFREYS_SHADOW_EVALUATION_CADENCE_SECONDS`, `JEFFREYS_SHADOW_ALLOWED_LATENESS_SECONDS`, `JEFFREYS_SHADOW_ALPHA`, `JEFFREYS_SHADOW_MIN_BASELINE_OBSERVATIONS`, `JEFFREYS_SHADOW_MIN_CURRENT_OBSERVATIONS`, `JEFFREYS_SHADOW_MAX_SUBJECTS_PER_TICK`, `JEFFREYS_SHADOW_MAX_EVENTS_PER_WINDOW`, and `JEFFREYS_SHADOW_POLL_INTERVAL_MS`. These produce measurements only; they do not define an anomaly threshold. Keep the mode off in production until the historical sample and calibration limitations are resolved.

### Jeffreys research materials

The standalone implementation in `src/jeffreys.ts` uses additive smoothing (`alpha = 0.5`) and the symmetric Jeffreys divergence formula. The research modules compare the existing five-category grouping with detailed-auth and calibration-frequency-based groupings, and provide chronological synthetic replay and independent validation. See [the synthetic grouping study](reports/jeffreys-grouping-comparison-results-v3.json), [independent synthetic validation](reports/jeffreys-independent-validation-results.json), and [the replay report](reports/jeffreys-replay-results.json). Every result in those three reports is synthetic and does not establish production detection quality.

The grouping comparison reports preserve the evolution of the synthetic study:

- `jeffreys-grouping-comparison-results.json`: original grouping comparison report.
- `jeffreys-grouping-comparison-results-v2.json`: extended report with per-profile false-signal diagnostics.
- `jeffreys-grouping-comparison-results-v3.json`: updated grouping comparison that includes `ANOMALY_STATUS_CHANGED` as a separately eligible action category.

These are historical research artifacts, not production calibration results. Version 3 reflects the current grouping implementation; differences between versions should be interpreted in the context of their grouping definitions and report contents.

The previously supplied anonymized historical sample is too sparse for standard calibration: 173 events across five pseudonymous users and 7 active UTC days produced zero sufficient windows at the tested standard minimums (30/10, 50/20, 100/40). The 5/1 exploratory setting yielded only one calibration and three holdout windows; no operational threshold was selected. These aggregate findings and their limitations are summarized in [the publication-safe real-data note](reports/jeffreys-publication-summary.md). Detailed historical replay output and source exports are intentionally not part of the repository because event sequences and timestamps remain sensitive even after pseudonymization.

For a future local-only analysis, follow the [export and pseudonymization guide](reports/jeffreys-neon-export-guide.md) and [offline replay guide](reports/jeffreys-offline-analysis-guide.md). Keep source CSV, pseudonymized event JSON, and per-window reports outside the repository. The offline runner refuses input and output paths inside the repository and never connects to a database.

Anomaly endpoints, all restricted to the existing administrator session and role:

- `GET /api/v1/admin/anomalies` with optional `page`, `pageSize`, `severity`, `type`, `status`, `from`, and `to` filters, plus severity counts.
- `GET /api/v1/admin/anomalies/:incidentId` for incident evidence and linked audit event IDs.
- `PATCH /api/v1/admin/anomalies/:incidentId/status` accepts `INVESTIGATING`, `RESOLVED`, or `FALSE_POSITIVE`; terminal statuses cannot be reopened through the API.

The existing authenticated admin WebSocket publishes `anomaly_incident` events. Events without a reliable account identifier are excluded from account-grouped rules; the implementation does not infer identity from forwarding headers or proxy IP addresses.
