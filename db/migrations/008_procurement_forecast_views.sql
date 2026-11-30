-- Canonical analytical views shared by fresh installs and chronological migrations.
-- Preserve the useful indexes from the former supplemental seed SQL. Existing
-- same-named indexes are accepted only when their definitions are identical.
DO $migration$
DECLARE
  spec RECORD;
  actual_definition TEXT;
  expected_definition TEXT;
  existing_kind TEXT;
  existing_index_usable BOOLEAN;
BEGIN
  FOR spec IN
    SELECT * FROM (VALUES
      ('idx_orders_order_date', 'CREATE INDEX idx_orders_order_date ON public.orders USING btree (order_date)'),
      ('idx_orders_status_date', 'CREATE INDEX idx_orders_status_date ON public.orders USING btree (status, order_date)'),
      ('idx_order_items_product', 'CREATE INDEX idx_order_items_product ON public.order_items USING btree (product_id)'),
      ('idx_order_items_order', 'CREATE INDEX idx_order_items_order ON public.order_items USING btree (order_id)')
    ) AS indexes(index_name, definition)
  LOOP
    SELECT c.relkind::text,
           CASE WHEN c.relkind = 'i' THEN pg_get_indexdef(c.oid) END,
           CASE WHEN i.indexrelid IS NOT NULL THEN i.indisvalid AND i.indisready AND i.indislive END
      INTO existing_kind, actual_definition, existing_index_usable
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      LEFT JOIN pg_index i ON i.indexrelid=c.oid
     WHERE n.nspname='public' AND c.relname=spec.index_name;
    expected_definition := spec.definition;
    IF existing_kind IS NULL THEN
      EXECUTE expected_definition;
    ELSIF existing_kind <> 'i' THEN
      RAISE EXCEPTION 'Conflicting non-index object public.% blocks expected index', spec.index_name;
    ELSIF existing_index_usable IS DISTINCT FROM TRUE THEN
      RAISE EXCEPTION 'Existing index public.% is not valid, ready, and live', spec.index_name;
    ELSIF regexp_replace(lower(actual_definition), '["[:space:]]', '', 'g')
       <> regexp_replace(lower(expected_definition), '["[:space:]]', '', 'g') THEN
      RAISE EXCEPTION 'Conflicting index public.%: expected %, found %',
        spec.index_name, expected_definition, actual_definition;
    END IF;
  END LOOP;
END
$migration$;

CREATE OR REPLACE VIEW public.product_sales_stats AS
SELECT
    p.product_id,
    p.name AS product_name,
    p.category_id,
    p.price,
    p.stock_quantity,

    COALESCE(
        SUM(delivered_sales.quantity) FILTER (
            WHERE delivered_sales.order_date >= CURRENT_DATE - INTERVAL '30 days'
        ), 0
    ) AS sold_30_days,

    COALESCE(
        SUM(delivered_sales.quantity) FILTER (
            WHERE delivered_sales.order_date >= CURRENT_DATE - INTERVAL '90 days'
        ), 0
    ) AS sold_90_days,

    COALESCE(
        SUM(delivered_sales.quantity) FILTER (
            WHERE delivered_sales.order_date >= CURRENT_DATE - INTERVAL '30 days'
        ), 0
    ) / 30.0 AS average_daily_sales

FROM public.products p
LEFT JOIN (
    SELECT oi.product_id, oi.quantity, o.order_date
    FROM public.order_items oi
    JOIN public.orders o ON o.order_id = oi.order_id
    WHERE LOWER(TRIM(o.status)) = 'delivered'
      AND o.order_date >= CURRENT_DATE - INTERVAL '90 days'
      AND o.order_date < CURRENT_DATE + INTERVAL '1 day'
) AS delivered_sales
    ON p.product_id = delivered_sales.product_id

GROUP BY
    p.product_id,
    p.name,
    p.category_id,
    p.price,
    p.stock_quantity;


-- 9. REPLENISHMENT FORECAST WITH STOCK STATUS

CREATE OR REPLACE VIEW public.replenishment_forecast AS
SELECT
    product_id,
    product_name,
    category_id,
    price,
    stock_quantity,
    sold_30_days,
    sold_90_days,
    ROUND(daily_sales, 2) AS daily_sales,
    CEIL(daily_sales * 30) AS forecast_30_days,
    CEIL(daily_sales * 7) AS safety_stock,

    GREATEST(
        0,
        CEIL(daily_sales * 37) - stock_quantity
    ) AS recommended_purchase,

    CASE
        WHEN daily_sales = 0 THEN NULL
        ELSE ROUND(stock_quantity / daily_sales, 1)
    END AS stock_days,

    CASE
        WHEN stock_quantity = 0 AND daily_sales > 0
            THEN 'OUT OF STOCK'
        WHEN daily_sales > 0
             AND stock_quantity / daily_sales <= 7
            THEN 'URGENT'
        WHEN daily_sales > 0
             AND stock_quantity / daily_sales <= 14
            THEN 'LOW STOCK'
        WHEN daily_sales = 0
            THEN 'NO SALES'
        ELSE 'STOCK OK'
    END AS stock_status

FROM (
    SELECT
        product_sales_stats.*,
        CASE
            WHEN sold_30_days > 0
                THEN sold_30_days::numeric / 30.0
            ELSE sold_90_days::numeric / 90.0
        END AS daily_sales
    FROM public.product_sales_stats
) sales;

-- 10. FINAL PROCUREMENT FORECAST
CREATE OR REPLACE VIEW public.procurement_forecast AS

WITH sales AS (
    SELECT
        oi.product_id,
        SUM(oi.quantity) AS sales_180d
    FROM public.order_items oi
    JOIN public.orders o
        ON o.order_id = oi.order_id
    WHERE LOWER(TRIM(o.status)) IN ('delivered', 'shipped')
      AND o.order_date >= CURRENT_DATE - INTERVAL '180 days'
    GROUP BY oi.product_id
),

processing AS (
    SELECT
        oi.product_id,
        SUM(oi.quantity) AS processing_quantity
    FROM public.order_items oi
    JOIN public.orders o
        ON o.order_id = oi.order_id
    WHERE LOWER(TRIM(o.status)) = 'processing'
    GROUP BY oi.product_id
),

calculation AS (
    SELECT
        p.product_id,
        p.name,
        p.stock_quantity,
        COALESCE(s.sales_180d, 0) AS sales_180d,
        COALESCE(pr.processing_quantity, 0) AS processing_orders,

        CEIL(COALESCE(s.sales_180d, 0) / 180.0 * 30)
            AS forecast_30d,

        CEIL(COALESCE(s.sales_180d, 0) / 180.0 * 14)
            AS safety_stock

    FROM public.products p
    LEFT JOIN sales s
        ON s.product_id = p.product_id
    LEFT JOIN processing pr
        ON pr.product_id = p.product_id
)

SELECT
    product_id,
    name,
    stock_quantity,
    sales_180d,
    processing_orders,
    forecast_30d,
    safety_stock,

    GREATEST(
        forecast_30d + safety_stock - stock_quantity,
        0
    )::integer AS recommended_purchase,

    CASE
        WHEN stock_quantity <= safety_stock
            THEN 'LOW STOCK'
        WHEN forecast_30d + safety_stock > stock_quantity
            THEN 'REORDER'
        ELSE 'STOCK SUFFICIENT'
    END AS procurement_status

FROM calculation;
