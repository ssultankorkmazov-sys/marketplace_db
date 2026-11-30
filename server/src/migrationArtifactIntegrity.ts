import type { PoolClient } from 'pg';
import type { MigrationFile } from './migrations.js';

export const REPAIRABLE_MIGRATIONS = [
  '008_procurement_forecast_views.sql',
  '009_reviews_user_product_unique.sql',
] as const;

const PROCUREMENT_INDEXES = [
  ['idx_orders_order_date', 'CREATE INDEX idx_orders_order_date ON public.orders USING btree (order_date)'],
  ['idx_orders_status_date', 'CREATE INDEX idx_orders_status_date ON public.orders USING btree (status, order_date)'],
  ['idx_order_items_product', 'CREATE INDEX idx_order_items_product ON public.order_items USING btree (product_id)'],
  ['idx_order_items_order', 'CREATE INDEX idx_order_items_order ON public.order_items USING btree (order_id)'],
] as const;

const VIEW_SIGNATURES: Record<string, RegExp[]> = {
  product_sales_stats: [
    /product_id/, /product_name/, /sold_30_days/, /sold_90_days/, /average_daily_sales/,
    /products/, /order_items/, /orders/, /sum\s*\(\s*delivered_sales\.quantity\s*\)/,
    /lower\s*\(\s*(?:trim|btrim)\s*\(/, /o\.status/, /delivered/,
    /30 days/, /90 days/, /current_date/, /o\.order_date\s*</, /1 day/,
    /average_daily_sales/, /\/\s*30\.0/,
  ],
 replenishment_forecast: [
  /product_sales_stats/, /forecast_30_days/, /safety_stock/, /recommended_purchase/, /stock_status/,
  /sold_30_days\s*>\s*0/, /sold_30_days::numeric\s*\/\s*30\.0/,
  /sold_90_days::numeric\s*\/\s*90\.0/,
  /ceil\s*\(\s*daily_sales\s*\*\s*30(?:\s*::\s*numeric)?\s*\)/,
  /ceil\s*\(\s*daily_sales\s*\*\s*7(?:\s*::\s*numeric)?\s*\)/,
  /daily_sales\s*\*\s*37/,
  /out of stock/, /urgent/, /low stock/, /no sales/,
],
  procurement_forecast: [
    /sales_180d/, /processing_orders/, /forecast_30d/, /safety_stock/, /recommended_purchase/,
    /procurement_status/, /sum\s*\(\s*oi\.quantity\s*\)/,
    /lower\s*\(\s*(?:trim|btrim)\s*\(/, /o\.status/,
    /delivered/, /shipped/, /processing/, /180 days/,
    /ceil\s*\(\s*coalesce\s*\(\s*s\.sales_180d/,
    /\/\s*180\.0\s*\*\s*30/, /\/\s*180\.0\s*\*\s*14/,
  ],
};

export function viewDefinitionMatches(name: string, definition: string | null): boolean {
  if (!definition) return false;
  const normalized = definition.toLowerCase().replaceAll('"', '').replace(/\s+/g, ' ');
  const required = VIEW_SIGNATURES[name];
  return Boolean(required?.every((fragment) => fragment.test(normalized)));
}

/** Checks the canonical view signatures and exact usable index definitions for migration 008. */
async function procurementArtifactsPresent(client: Pick<PoolClient, 'query'>): Promise<boolean> {
  const { rows: views } = await client.query<{ view_name: string; view_definition: string | null }>(
    `SELECT expected.name AS view_name, pg_get_viewdef(c.oid, true) AS view_definition
     FROM unnest(ARRAY['product_sales_stats','replenishment_forecast','procurement_forecast']::text[]) expected(name)
     LEFT JOIN pg_namespace n ON n.nspname='public'
     LEFT JOIN pg_class c ON c.relnamespace=n.oid AND c.relname=expected.name AND c.relkind='v'`,
  );
  const viewsComplete = views.length === Object.keys(VIEW_SIGNATURES).length &&
    views.every((view) => viewDefinitionMatches(view.view_name, view.view_definition));
  if (!viewsComplete) return false;

  const indexValues = PROCUREMENT_INDEXES.map(([name, definition]) => `('${name}', '${definition}')`).join(',');
  const { rows: indexes } = await client.query<{
    index_name: string;
    index_definition: string | null;
    is_usable: boolean | null;
  }>(
    `SELECT expected.name AS index_name,
            CASE WHEN c.relkind='i' THEN pg_get_indexdef(c.oid) END AS index_definition,
            CASE WHEN i.indexrelid IS NOT NULL THEN i.indisvalid AND i.indisready AND i.indislive END AS is_usable
     FROM (VALUES ${indexValues}) expected(name, definition)
     LEFT JOIN pg_namespace n ON n.nspname='public'
     LEFT JOIN pg_class c ON c.relnamespace=n.oid AND c.relname=expected.name
     LEFT JOIN pg_index i ON i.indexrelid=c.oid`,
  );
  if (indexes.length !== PROCUREMENT_INDEXES.length) return false;

  return indexes.every((index) => {
    const expected = PROCUREMENT_INDEXES.find(([name]) => name === index.index_name)?.[1];
    const normalize = (value: string) => value.toLowerCase().replace(/["\s]/g, '');
    return Boolean(expected && index.is_usable === true && index.index_definition &&
      normalize(index.index_definition) === normalize(expected));
  });
}

/** The same uniqueness semantics accepted by migration 009, including a valid equivalent index. */
async function reviewUniqueIndexPresent(client: Pick<PoolClient, 'query'>): Promise<boolean> {
  const { rows } = await client.query<{ unique_index_complete: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM pg_index i
       JOIN pg_class idx ON idx.oid=i.indexrelid
       JOIN pg_namespace idx_ns ON idx_ns.oid=idx.relnamespace
       JOIN pg_class tbl ON tbl.oid=i.indrelid
       JOIN pg_namespace tbl_ns ON tbl_ns.oid=tbl.relnamespace
       WHERE idx_ns.nspname='public' AND tbl_ns.nspname='public' AND tbl.relname='reviews'
         AND i.indisunique AND i.indisvalid AND i.indisready AND i.indislive
         AND i.indpred IS NULL AND i.indnkeyatts=2
         AND (SELECT array_agg(att.attname ORDER BY key_col.ordinality)
              FROM unnest(i.indkey) WITH ORDINALITY AS key_col(attnum, ordinality)
              JOIN pg_attribute att ON att.attrelid=tbl.oid AND att.attnum=key_col.attnum
              WHERE key_col.ordinality <= i.indnkeyatts) = ARRAY['user_id','product_id']::NAME[]
     ) AS unique_index_complete`,
  );
  return rows[0]?.unique_index_complete === true;
}

export function isRepairableMigration(name: string): boolean {
  return (REPAIRABLE_MIGRATIONS as readonly string[]).includes(name);
}

export async function migrationArtifactsPresent(client: Pick<PoolClient, 'query'>, name: string): Promise<boolean> {
  if (name === '008_procurement_forecast_views.sql') return procurementArtifactsPresent(client);
  if (name === '009_reviews_user_product_unique.sql') return reviewUniqueIndexPresent(client);
  return true;
}

export async function executeAndVerifyRepairableMigration(
  client: Pick<PoolClient, 'query'>,
  migration: MigrationFile,
): Promise<void> {
  await client.query(migration.sql);
  if (isRepairableMigration(migration.name) && !(await migrationArtifactsPresent(client, migration.name))) {
    throw new Error(`Migration ${migration.name} completed without creating all expected views/indexes.`);
  }
}
