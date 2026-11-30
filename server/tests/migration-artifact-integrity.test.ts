import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { PoolClient } from 'pg';
import { applyMigrations, type MigrationFile } from '../src/migrations.js';
import { migrationArtifactsPresent, viewDefinitionMatches } from '../src/migrationArtifactIntegrity.js';

const viewDefinitions: Record<string, string> = {
  product_sales_stats: 'product_id product_name sold_30_days sold_90_days average_daily_sales products order_items orders sum(delivered_sales.quantity) lower(trim(o.status)) delivered 30 days 90 days current_date o.order_date < current_date + 1 day / 30.0',
  replenishment_forecast: 'product_sales_stats forecast_30_days safety_stock recommended_purchase stock_status sold_30_days > 0 sold_30_days::numeric / 30.0 sold_90_days::numeric / 90.0 ceil(daily_sales * 30) ceil(daily_sales * 7) daily_sales * 37 out of stock urgent low stock no sales',
  procurement_forecast: 'sales_180d processing_orders forecast_30d safety_stock recommended_purchase procurement_status sum(oi.quantity) lower(trim(o.status)) delivered shipped processing 180 days ceil(coalesce(s.sales_180d / 180.0 * 30 / 180.0 * 14',
};
const indexDefinitions = [
  ['idx_orders_order_date', 'CREATE INDEX idx_orders_order_date ON public.orders USING btree (order_date)'],
  ['idx_orders_status_date', 'CREATE INDEX idx_orders_status_date ON public.orders USING btree (status, order_date)'],
  ['idx_order_items_product', 'CREATE INDEX idx_order_items_product ON public.order_items USING btree (product_id)'],
  ['idx_order_items_order', 'CREATE INDEX idx_order_items_order ON public.order_items USING btree (order_id)'],
];

function fakeClient(options: {
  initialLedger?: string[];
  views?: Record<string, string>;
  indexesComplete?: boolean;
  reviewUniqueIndexComplete?: boolean;
  failOnSql?: string;
} = {}) {
  const ledger = new Set(options.initialLedger ?? []);
  const calls: string[] = [];
  const state = {
    views: { ...viewDefinitions, ...options.views },
    indexesComplete: options.indexesComplete ?? true,
    reviewUniqueIndexComplete: options.reviewUniqueIndexComplete ?? true,
  };
  let ledgerAtBegin = new Set(ledger);
  const client = {
    async query(sql: string, values?: unknown[]) {
      calls.push(sql);
      if (sql === 'BEGIN') ledgerAtBegin = new Set(ledger);
      if (sql === 'ROLLBACK') {
        ledger.clear();
        for (const name of ledgerAtBegin) ledger.add(name);
      }
      if (sql === options.failOnSql) throw new Error('simulated duplicate review pair rejection');
      if (sql === '-- migration 008') {
        state.views = { ...viewDefinitions };
        state.indexesComplete = true;
      }
      if (sql === '-- migration 009') state.reviewUniqueIndexComplete = true;
      if (sql === 'SELECT migration_name FROM public.schema_migrations') {
        return { rows: [...ledger].map((migration_name) => ({ migration_name })) };
      }
      if (sql.startsWith('INSERT INTO public.schema_migrations')) {
        ledger.add(String(values?.[0]));
        return { rows: [] };
      }
      if (sql.includes('pg_get_viewdef')) {
        return { rows: Object.entries(state.views).map(([view_name, view_definition]) => ({ view_name, view_definition })) };
      }
      if (sql.includes('AS index_definition') && sql.includes('pg_get_indexdef')) {
        return { rows: (state.indexesComplete ? indexDefinitions : indexDefinitions.slice(1))
          .map(([index_name, index_definition]) => ({ index_name, index_definition, is_usable: true })) };
      }
      if (sql.includes('AS unique_index_complete')) {
        return { rows: [{ unique_index_complete: state.reviewUniqueIndexComplete }] };
      }
      if (sql.includes('AS columns') && sql.includes('AS constraints') && sql.includes('AS indexes')) {
        return { rows: [{ relations: [], columns: [], constraints: [], indexes: [] }] };
      }
      return { rows: [] };
    },
  };
  return { client: client as unknown as PoolClient, calls, ledger };
}

describe('008/009 migration artifact integrity', () => {
  const migration008: MigrationFile = {
    name: '008_procurement_forecast_views.sql', sql: '-- migration 008',
  };
  const migration009: MigrationFile = {
    name: '009_reviews_user_product_unique.sql', sql: '-- migration 009',
  };

  it('recognizes canonical pg_get_viewdef signatures and rejects changed definitions', () => {
    expect(viewDefinitionMatches('procurement_forecast', viewDefinitions.procurement_forecast)).toBe(true);
    expect(viewDefinitionMatches('procurement_forecast', viewDefinitions.procurement_forecast.replace('/ 180.0 * 30', '/ 180.0 * 20'))).toBe(false);
    expect(viewDefinitionMatches('product_sales_stats', null)).toBe(false);
  });

  it('accepts the three real view definitions from migration 008 and rejects changed formulas', async () => {
    const sql = await readFile(resolve(process.cwd(), '../db/migrations/008_procurement_forecast_views.sql'), 'utf8');
    const definitions = [...sql.matchAll(/CREATE\s+OR\s+REPLACE\s+VIEW\s+public\.(\w+)\s+AS([\s\S]*?);/gi)];
    expect(definitions.map((match) => match[1])).toEqual([
      'product_sales_stats', 'replenishment_forecast', 'procurement_forecast',
    ]);
    for (const [, name, definition] of definitions) {
      expect(viewDefinitionMatches(name, definition)).toBe(true);
    }
    expect(viewDefinitionMatches('product_sales_stats', definitions[0][2].replaceAll('30 days', '20 days'))).toBe(false);
    expect(viewDefinitionMatches('replenishment_forecast', definitions[1][2].replace('daily_sales * 30', 'daily_sales * 20'))).toBe(false);
    expect(viewDefinitionMatches('procurement_forecast', definitions[2][2].replace('/ 180.0 * 30', '/ 180.0 * 20'))).toBe(false);
  });

  it('requires all four 008 indexes and the 009 unique index to be valid', async () => {
    const valid = fakeClient();
    expect(await migrationArtifactsPresent(valid.client, '008_procurement_forecast_views.sql')).toBe(true);
    expect(await migrationArtifactsPresent(valid.client, '009_reviews_user_product_unique.sql')).toBe(true);

    const missing008Index = fakeClient({ indexesComplete: false });
    const missing009Index = fakeClient({ reviewUniqueIndexComplete: false });
    expect(await migrationArtifactsPresent(missing008Index.client, '008_procurement_forecast_views.sql')).toBe(false);
    expect(await migrationArtifactsPresent(missing009Index.client, '009_reviews_user_product_unique.sql')).toBe(false);
  });

  it('applies both migrations when ledger entries and objects are absent', async () => {
    const { client, calls, ledger } = fakeClient({ indexesComplete: false, reviewUniqueIndexComplete: false });
    await expect(applyMigrations(client, [migration008, migration009])).resolves.toEqual([
      '008_procurement_forecast_views.sql', '009_reviews_user_product_unique.sql',
    ]);
    expect(calls).toContain('-- migration 008');
    expect(calls).toContain('-- migration 009');
    expect(ledger).toEqual(new Set([migration008.name, migration009.name]));
  });

  it('reruns 009 when its ledger entry exists but no qualifying unique index exists', async () => {
    const { client, calls, ledger } = fakeClient({
      initialLedger: [migration009.name], reviewUniqueIndexComplete: false,
    });
    await expect(applyMigrations(client, [migration009])).resolves.toEqual([
      '009_reviews_user_product_unique.sql (repaired missing objects)',
    ]);
    expect(calls).toContain('-- migration 009');
    expect(ledger).toEqual(new Set([migration009.name]));
    expect(calls.some((sql) => sql.startsWith('INSERT INTO public.schema_migrations'))).toBe(false);
  });

  it('does not rerun 008 or 009 when their complete artifacts exist', async () => {
    const { client, calls } = fakeClient({
      initialLedger: [migration008.name, migration009.name],
    });
    await expect(applyMigrations(client, [migration008, migration009])).resolves.toEqual([]);
    expect(calls).not.toContain('-- migration 008');
    expect(calls).not.toContain('-- migration 009');
  });

  it('reruns 008 when a recorded view definition no longer matches its expected signature', async () => {
    const { client, calls } = fakeClient({
      initialLedger: [migration008.name],
      views: { procurement_forecast: 'SELECT product_id FROM products' },
    });
    await expect(applyMigrations(client, [migration008])).resolves.toEqual([
      '008_procurement_forecast_views.sql (repaired missing objects)',
    ]);
    expect(calls).toContain('-- migration 008');
  });

  it('runs 009 duplicate detection and rolls back a repair when duplicate pairs exist', async () => {
    const migrationSql = await readFile(
      resolve(process.cwd(), '../db/migrations/009_reviews_user_product_unique.sql'), 'utf8',
    );
    expect(migrationSql).toContain('HAVING COUNT(*) > 1');
    expect(migrationSql).toContain('Cannot enforce one review per user/product');
    const { client, calls, ledger } = fakeClient({
      initialLedger: [migration009.name], reviewUniqueIndexComplete: false, failOnSql: migrationSql,
    });
    await expect(applyMigrations(client, [{ ...migration009, sql: migrationSql }]))
      .rejects.toThrow('simulated duplicate review pair rejection');
    expect(calls).toContain(migrationSql);
    expect(calls.at(-1)).toBe('ROLLBACK');
    expect(ledger).toEqual(new Set([migration009.name]));
  });
});
