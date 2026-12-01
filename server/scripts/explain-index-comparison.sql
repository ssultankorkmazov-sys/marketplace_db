
-- Run only against the disposable local market_db_test database after migrations 001–008.
-- Execute with psql -X -v ON_ERROR_STOP=1. The transaction is rolled back at the end,
-- so the original index definition is restored. Never run against market_db or remote DBs.

DO $guard$
BEGIN
  IF current_database() <> 'market_db_test'
     OR inet_server_addr() IS DISTINCT FROM '127.0.0.1'::inet
     OR inet_server_port() <> 5432 THEN
    RAISE EXCEPTION 'Refusing index-plan comparison outside local market_db_test on 127.0.0.1:5432';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_indexes
    WHERE schemaname = 'public'
      AND indexname = 'idx_orders_status_date'
  ) THEN
    RAISE EXCEPTION 'Expected migration-defined index idx_orders_status_date was not found';
  END IF;
END
$guard$;

BEGIN;

-- Baseline plan: same representative order-history query without its supporting index.
DROP INDEX public.idx_orders_status_date;

EXPLAIN (ANALYZE, BUFFERS, VERBOSE, COSTS, FORMAT TEXT)
SELECT o.order_id, o.status, item.product_id, item.quantity
FROM public.orders AS o
JOIN public.order_items AS item ON item.order_id = o.order_id
WHERE o.status = 'Delivered'
  AND o.order_date >= CURRENT_DATE - INTERVAL '90 days'
ORDER BY o.order_date DESC, o.order_id DESC;

-- Indexed plan: restore the exact migration-defined index and capture the same query.
CREATE INDEX idx_orders_status_date ON public.orders USING btree (status, order_date);

EXPLAIN (ANALYZE, BUFFERS, VERBOSE, COSTS, FORMAT TEXT)
SELECT o.order_id, o.status, item.product_id, item.quantity
FROM public.orders AS o
JOIN public.order_items AS item ON item.order_id = o.order_id
WHERE o.status = 'Delivered'
  AND o.order_date >= CURRENT_DATE - INTERVAL '90 days'
ORDER BY o.order_date DESC, o.order_id DESC;

ROLLBACK;
