import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { assertBaselineSqlIsSafe, coreTables, validateInitializationTarget } from '../scripts/init-db.js';

const url = (database: string, host = '127.0.0.1', port = 5432) =>
  `postgresql://local_user:local_test_password@${host}:${port}/${database}`;

describe('safe local database initialization', () => {
  it.each(['market_db', 'market_db_test'] as const)('allows the explicitly authorized local target %s', (database) => {
    expect(validateInitializationTarget({ ALLOW_DB_INIT: 'marketkz-local-dev', DATABASE_URL: url(database) }))
      .toMatchObject({ database, host: '127.0.0.1', port: 5432 });
  });

  it.each([
    [{ DATABASE_URL: url('market_db') }, /ALLOW_DB_INIT/],
    [{ ALLOW_DB_INIT: 'marketkz-local-dev', DATABASE_URL: url('market_db', 'db.example.net') }, /localhost or 127\.0\.0\.1/],
    [{ ALLOW_DB_INIT: 'marketkz-local-dev', DATABASE_URL: url('market_db', '127.0.0.1', 5433) }, /port 5432/],
    [{ ALLOW_DB_INIT: 'marketkz-local-dev', DATABASE_URL: url('market_db_test2') }, /restricted to market_db or market_db_test/],
    [{ ALLOW_DB_INIT: 'marketkz-local-dev', DATABASE_URL: 'not-a-url' }, /malformed/],
  ])('refuses unsafe initialization settings before connection creation', (env, message) => {
    expect(() => validateInitializationTarget(env)).toThrow(message);
  });

  it('accepts only the base seed SQL and rejects destructive statements', async () => {
    const source = await readFile(resolve(process.cwd(), '../db/marketplace_db.sql'), 'utf8');
    const baseline = assertBaselineSqlIsSafe(source);
    expect(baseline).not.toMatch(/\b(DROP|TRUNCATE|DELETE|ALTER)\b/i);
    expect([...baseline.matchAll(/CREATE\s+TABLE\s+(?:public\.)?(\w+)/gi)].map((match) => match[1]).sort())
      .toEqual([...coreTables].sort());
    expect(() => assertBaselineSqlIsSafe('CREATE DATABASE marketplace_db; DELETE FROM users;')).toThrow(/destructive/);
  });

  it('keeps exactly 50 labelled test rows for each core table and applies views only through migration 008', async () => {
    const baseline = await readFile(resolve(process.cwd(), '../db/marketplace_db.sql'), 'utf8');
    const lower = baseline.toLowerCase();
    expect(lower).toContain('test data for marketplace database');
    for (const table of coreTables) {
      const block = baseline.match(new RegExp(`INSERT\\s+INTO\\s+${table}\\b[\\s\\S]*?;`, 'i'))?.[0];
      expect(block, `${table} insert`).toBeTruthy();
      const values = block!.slice(block!.indexOf('VALUES') + 'VALUES'.length);
      expect(values.match(/^\s*\(/gm), `${table} values`).toHaveLength(50);
    }
    expect(baseline).not.toMatch(/\bCREATE\s+(?:OR\s+REPLACE\s+)?VIEW\b/i);
    expect(baseline).not.toMatch(/\bCREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:public\.)?(?:cart_items|favorites|product_views|replenishment_runs|replenishment_recommendations|replenishment_decisions)\b/i);

    const views = await readFile(resolve(process.cwd(), '../db/migrations/008_procurement_forecast_views.sql'), 'utf8');
    const reviews = await readFile(resolve(process.cwd(), '../db/migrations/009_reviews_user_product_unique.sql'), 'utf8');
    expect(reviews).toContain('idx_reviews_user_product');
    expect(reviews).toContain('duplicate_pair_count');
    expect(reviews).toContain('RAISE EXCEPTION');
    expect(views.match(/CREATE\s+OR\s+REPLACE\s+VIEW\s+public\./gi)).toHaveLength(3);
    expect(views).not.toMatch(/\bDROP\s+VIEW\b/i);
    expect(views).toContain('pg_get_indexdef');
    expect(views).toContain('Conflicting index public.%');
    expect(views).toContain('idx_orders_status_date ON public.orders USING btree (status, order_date)');
    for (const runner of ['init-db.ts', 'migrate.ts', 'migrate-main.ts', 'migrate-copy.ts']) {
      const source = await readFile(resolve(process.cwd(), `scripts/${runner}`), 'utf8');
      expect(source).toContain('008_procurement_forecast_views.sql');
      expect(source).toContain('009_reviews_user_product_unique.sql');
    }

    const comparison = await readFile(resolve(process.cwd(), 'scripts/explain-index-comparison.sql'), 'utf8');
    expect(comparison).toContain("current_database() <> 'market_db_test'");
    expect(comparison).toContain('DROP INDEX public.idx_orders_status_date');
    expect(comparison).toContain('CREATE INDEX idx_orders_status_date ON public.orders USING btree (status, order_date)');
    expect(comparison.trimEnd()).toMatch(/ROLLBACK;$/);
  });
});
