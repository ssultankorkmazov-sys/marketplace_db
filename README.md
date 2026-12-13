# MarketKZ

Marketplace application: React, TypeScript, Vite, Tailwind CSS, React Router; Node.js, TypeScript, Express; PostgreSQL.

## Run locally

1. For a fresh local install, copy `.env.example` to `.env`, point `DATABASE_URL` only at local PostgreSQL (`market_db` or `market_db_test`), and start the server.
2. Initialize only a new or empty local database with the explicit guard shown in [server/README.md](server/README.md). The initializer imports the seven-table TEST DATA baseline and applies migrations 001–009 in a single transaction. It refuses databases that already contain schema objects.
3. Start the API: `npm --prefix server run dev` (port 3001), then the UI in another terminal with `npm run dev`.

The backend does not import or reset the database on startup. `db/marketplace_db.sql` is the base schema plus explicitly labelled test data; additive application schema is defined only in chronological migration files.

## Production hosting

The supported login deployment serves the frontend and API together at `https://marketkz-api.onrender.com`. The GitHub Pages build redirects visitors and deep links to that same-origin app. This avoids relying on browser third-party-cookie allowances. On the Render service, use the repository root as Root Directory, `npm run build:render` as Build Command, and `npm --prefix server start` as Start Command. The Render build mode forces Vite `base=/` and API `/api/v1`; no `VITE_BASE_PATH` or `VITE_API_URL` dashboard variable is required. Retain the existing production `DATABASE_URL` and `NODE_ENV=production`. GitHub Pages remains a redirect entry point; its cross-site API build is not the supported login origin.

## Audit log and live activity

Use target-specific local runners. `db:init` is only for a new/empty local `market_db` or `market_db_test`, requires `ALLOW_DB_INIT=marketkz-local-dev`, and applies the baseline plus migrations 001–009 atomically. It never imports into a database containing schema objects. `db:migrate` reads only `TEST_DATABASE_URL` and accepts exactly localhost/127.0.0.1:5432/`market_db_test`; it does not load `.env` or fall back to `DATABASE_URL`. `db:migrate:main` separately reads `MAIN_MIGRATION_DATABASE_URL` and permits only active localhost IPv4 `127.0.0.1:5432/market_db`. `db:migrate:copy` is limited to the restored `market_db_migration_test` copy. These runners share the same migration order, transaction/advisory lock and ledger; incompatible partial legacy schemas roll back for manual review. This section documents local migration runners only; production migration procedures require separate review.

Migrations 001–007 define auth, delivery, audit/outbox, anomalies, Jeffreys Shadow storage and replenishment history. Migration 008 defines `product_sales_stats`, `replenishment_forecast`, the real-order `procurement_forecast` view, and the indexes used by its order queries. Its view DDL uses `CREATE OR REPLACE VIEW` so an existing view with compatible output columns can be brought to the canonical query definition; it does not alter base rows. Same-named indexes are checked before reuse and incompatible definitions abort the migration. Migration 009 enforces one review per user/product and stops with a clear error if duplicate pairs need manual resolution. Cart and favorites remain browser-local; replenishment demo recommendations remain synthetic snapshots; the procurement forecast reads real order/product tables and is not the offline XGBoost model.

Rule-based anomaly detection is an additive backend extension. Migration `004_anomaly_incidents.sql` adds incident, audit-event link and transactional outbox tables, plus a trigger that queues newly inserted audit events. Migration `005_anomaly_queue_dead_letter.sql` adds nullable retry diagnostics and dead-letter timestamp columns; the worker preserves a redacted error summary and stops retrying after five attempts. Neither migration backfills or replays older audit rows. The local `db:migrate` command remains restricted to `market_db_test`; a separate, explicitly confirmed Neon-only runner is not part of local initialization and must not be used without an independently reviewed production migration plan. The worker processes queued events asynchronously and retries failed work with backoff. Initial rules are configurable with `ANOMALY_FAILED_LOGIN_THRESHOLD` / `ANOMALY_FAILED_LOGIN_WINDOW_SECONDS`, `ANOMALY_ADMIN_DENIED_THRESHOLD` / `ANOMALY_ADMIN_DENIED_WINDOW_SECONDS`, `ANOMALY_ORDER_THRESHOLD` / `ANOMALY_ORDER_WINDOW_SECONDS`, and `ANOMALY_POLL_INTERVAL_MS`; defaults are 5 events in 120 seconds, 5 in 120 seconds, and 5 in 300 seconds respectively. Thresholds and windows are starting values, not universal security limits. Scores use a deterministic rule-specific base risk plus 10 points per event above threshold, capped at 100; severity bands are 0–39 LOW, 40–69 MEDIUM, 70–89 HIGH, 90–100 CRITICAL. Recommendations are deterministic review/verification steps; the system never automatically blocks accounts or alters orders. `/api/health/ready` returns HTTP 503 until products and every required anomaly table, constraint, index, enabled trigger and exact trigger-function body are present.

Administrators can open **Журнал активности** in the admin navigation. The REST endpoints are `GET /api/v1/admin/logs` and `GET /api/v1/admin/logs/:logId`; both require a valid administrator session. Filters include `page`, `pageSize`, `action`, `status`, `userId`, `from`, `to`, and `q`. There are no log mutation endpoints. The live feed is `wss://marketkz-api.onrender.com/api/v1/admin/logs/stream` in production and authenticates from the existing HttpOnly session cookie. While connected, the server revalidates the session and admin role every 15 seconds and closes the socket when either is no longer valid. If the socket disconnects, the UI reconnects with backoff and reloads the current page over REST.

The anomaly management REST API is `GET /api/v1/admin/anomalies`, `GET /api/v1/admin/anomalies/:incidentId`, and `PATCH /api/v1/admin/anomalies/:incidentId/status`. Every endpoint checks the existing server session and current database admin role. Status changes accept `INVESTIGATING`, `RESOLVED`, or `FALSE_POSITIVE`; terminal incidents cannot be changed through this API. New and updated incidents are broadcast on the existing administrator WebSocket as `anomaly_incident` events. Evidence includes internal user ID, counts, timestamps and audit log IDs; it omits IP addresses, credentials, names, emails, order contents and other free text. Only identified accounts are grouped: unauthenticated attempts with no reliable user ID are not correlated by proxy IP.

Render Web Services support WebSockets. Live broadcasts are held in the current backend process; if the Render service is scaled to multiple instances, clients and writes may land on different instances, so cross-instance events require a shared PostgreSQL notification or pub/sub layer. REST logs remain authoritative either way.

## Authentication

Registration, login, logout and profile updates use the backend. Passwords are hashed with Node's scrypt. Sessions use random tokens in HttpOnly cookies; PostgreSQL stores token hashes and expirations. Production cookies are Secure and SameSite=None for compatibility during the GitHub Pages redirect transition. The API never returns password hashes.

Checkout creates the order and its items in one PostgreSQL transaction, recalculates prices from the database, and decrements stock under row locks. The basket remains in browser storage for this educational MVP. Order history is scoped to the signed-in user by the API. Payment records are Pending for demonstration only; no payment is collected.

The authentication migration preserves all existing records. Existing seeded accounts have no password hash and cannot sign in until a password reset/claim process is implemented. There are no demo credentials. Registration and profile endpoints do not accept a role. For a local demonstration, first register a new account in the app, then connect to the local database as its trusted owner and inspect the exact account:

```sql
SELECT user_id, email, role
FROM users
WHERE lower(email) = lower('admin@example.kz')
  AND password_hash IS NOT NULL;
```

After confirming the intended account, promote only that account:

```sql
UPDATE users
SET role = 'admin'
WHERE lower(email) = lower('admin@example.kz')
  AND password_hash IS NOT NULL;
```

Replace the example email with the address used at registration and confirm PostgreSQL reports exactly one updated row. Run these statements only against the local demonstration database using a trusted database-owner connection; never put database credentials in frontend code. Sign out and back in (or reload) to refresh the admin UI.

## Short Project Demonstration

1. Start the local PostgreSQL instance and apply migrations if necessary: `npm --prefix server run db:migrate`.
2. In separate terminals, start the API (`npm --prefix server run dev`) and the frontend (`npm run dev`). Then open the Vite address, usually `http://localhost:5173`.
3. Demonstrate the product catalog and a product details page. Register a customer using the application form. The server automatically assigns the regular user role.
4. Add a product to the cart, change its quantity, and place an order using the demo payment method. No real payments are processed. The order receives the `Processing` status, while the payment receives the `Pending` status.
5. Open **My Orders** and the order details page. Order history is loaded from the backend and is restricted to the currently authenticated account.
6. For the admin section, register a separate account and assign it the admin role using the local SQL instructions provided above. Log out and log in again, then open the admin panel. Demonstrate the order list and create or edit a product. When demonstrating product deletion, select a product that is not associated with any order or review. PostgreSQL correctly prevents the deletion of products that are referenced by related records.

Do not use fabricated universal credentials: catalog seed accounts do not have passwords. In this educational version, the cart and favorites are stored in the browser, while orders, order items, demo payment statuses, products, and sessions are handled by the backend and PostgreSQL.
## Project status

Catalog reads, checkout, order history, admin product/category management, user listing, order management, audit logs, anomaly management, replenishment history, and procurement forecasting use PostgreSQL APIs. Basket and favorites remain in browser storage. Storefront review creation and user-facing review history remain local/demo workflows; the admin review list and deletion endpoint use PostgreSQL. Some dashboard aggregates and unfinished storefront workflows still use demo/local data as documented in [docs/migration-audit.md](docs/migration-audit.md). Do not treat browser storage as persistent server data. `src/data/mock.ts` is a fixture for unconverted workflows and test/dev use; production catalog reads have no mock fallback.

## Checks

- Frontend tests: `npm test`
- Frontend production build: `npm run build`
- Backend tests: `npm --prefix server test`
- Backend type build: `npm --prefix server run build`
- Optional real PostgreSQL integration tests require a separately provisioned local database named with `_test` and `TEST_DATABASE_URL`.
