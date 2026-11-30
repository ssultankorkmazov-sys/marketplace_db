import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  Client: vi.fn(),
  Pool: vi.fn(),
  applyMigrations: vi.fn(),
  assertMigrationMainTargetDatabase: vi.fn(),
  assertMigrationTargetDatabase: vi.fn(),
}));

vi.mock('pg', () => ({ default: { Client: mocks.Client, Pool: mocks.Pool } }));
vi.mock('../src/migrations.js', () => ({
  applyMigrations: mocks.applyMigrations,
  assertMigrationMainTargetDatabase: mocks.assertMigrationMainTargetDatabase,
  assertMigrationTargetDatabase: mocks.assertMigrationTargetDatabase,
}));

import { main } from '../scripts/init-db.js';
import { coreTables } from '../scripts/init-db.js';

const migrationNames = [
  '001_auth.sql', '002_order_delivery.sql', '003_audit_logs.sql', '004_anomaly_incidents.sql',
  '005_anomaly_queue_dead_letter.sql', '006_jeffreys_shadow_mode.sql', '007_replenishment_history.sql',
  '008_procurement_forecast_views.sql', '009_reviews_user_product_unique.sql',
];

function result(rows: unknown[], rowCount = rows.length) {
  return { rows, rowCount };
}

describe('init-db workflow with mocked PostgreSQL clients', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('ALLOW_DB_INIT', 'marketkz-local-dev');
    vi.stubEnv('DATABASE_URL', 'postgresql://local_user:local_test_password@127.0.0.1:5432/market_db');

    const adminQuery = vi.fn(async (sql: string) => {
      if (sql.includes('current_database()')) {
        return result([{ database_name: 'postgres', server_address: '127.0.0.1', server_port: 5432 }]);
      }
      if (sql.includes('FROM pg_database')) return result([{ '?column?': 1 }], 1);
      return result([]);
    });
    mocks.Client.mockImplementation(() => ({ connect: vi.fn(), query: adminQuery, end: vi.fn() }));

    const clientQuery = vi.fn(async (sql: string) => {
      if (sql.includes('FROM pg_class c JOIN pg_namespace')) return result([]);
      if (sql.includes('information_schema.tables')) return result(coreTables.map((table_name) => ({ table_name })));
      if (sql.includes('COUNT(*)::int AS count FROM public.')) return result([{ count: 50 }]);
      if (sql.includes('FROM pg_constraint')) return result([{ count: 7 }]);
      if (sql.includes('pg_get_serial_sequence')) return result([{ sequence_name: 'public.test_id_seq' }]);
      if (sql.includes('SELECT MAX(')) return result([{ max_id: 50 }]);
      if (sql.includes('SELECT last_value::int')) return result([{ last_value: 51, is_called: false }]);
      if (sql.includes('SELECT migration_name FROM public.schema_migrations')) {
        return result(migrationNames.map((migration_name) => ({ migration_name })));
      }
      if (sql.includes('AS kind')) {
        return result(['product_sales_stats', 'replenishment_forecast', 'procurement_forecast'].map((name) => ({ name, kind: 'v' })));
      }
      return result([]);
    });
    mocks.Pool.mockImplementation(() => ({ connect: vi.fn(async () => ({ query: clientQuery, release: vi.fn() })), end: vi.fn() }));
  });

  it('validates the target before creating any database connection', async () => {
    vi.stubEnv('DATABASE_URL', 'postgresql://local_user:password@remote.example:5432/market_db');

    await expect(main()).rejects.toThrow(/restricted to localhost or 127\.0\.0\.1/);
    expect(mocks.Client).not.toHaveBeenCalled();
    expect(mocks.Pool).not.toHaveBeenCalled();
  });

  it('runs the initialization sequence on mocked clients and commits only after verification', async () => {
    await main();

    expect(mocks.Client).toHaveBeenCalledOnce();
    expect(mocks.Pool).toHaveBeenCalledOnce();
    expect(mocks.assertMigrationMainTargetDatabase).toHaveBeenCalledOnce();
    expect(mocks.applyMigrations).toHaveBeenCalledOnce();
    const [, migrations, options] = mocks.applyMigrations.mock.calls[0];
    expect(migrations.map(({ name }: { name: string }) => name)).toEqual(migrationNames);
    expect(options).toEqual({ transactionAlreadyOpen: true });
  });
});
