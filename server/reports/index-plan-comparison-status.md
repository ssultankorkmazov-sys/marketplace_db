# Index plan comparison status

Status: **RUN** (user-provided results; not independently re-executed in this review).

The comparison used the 50-order test dataset. Both the plan without the index and the plan with `idx_orders_status_date` used a sequential scan. Reported execution times were 0.102 ms without the index and 0.084 ms with it. These measurements are close and do not establish a causal performance improvement; no 17.6% improvement claim is warranted.

The repeatable comparison in `server/scripts/explain-index-comparison.sql` is scoped to the disposable local `market_db_test` database after migrations 001–008 and rolls back its temporary index change.