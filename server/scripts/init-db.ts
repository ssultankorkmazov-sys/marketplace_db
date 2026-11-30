import dotenv from 'dotenv';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { applyMigrations, assertMigrationMainTargetDatabase, assertMigrationTargetDatabase } from '../src/migrations.js';

dotenv.config({ path: resolve(process.cwd(), '../.env') });

const { Client, Pool } = pg;
const confirmation = 'marketkz-local-dev';
export const coreTables = ['users', 'categories', 'products', 'orders', 'order_items', 'payments', 'reviews'] as const;
const serialColumns = [
  ['users', 'user_id'], ['categories', 'category_id'], ['products', 'product_id'],
  ['orders', 'order_id'], ['order_items', 'order_item_id'], ['payments', 'payment_id'], ['reviews', 'review_id'],
] as const;
const migrationNames = [
  '001_auth.sql', '002_order_delivery.sql', '003_audit_logs.sql', '004_anomaly_incidents.sql',
  '005_anomaly_queue_dead_letter.sql', '006_jeffreys_shadow_mode.sql', '007_replenishment_history.sql',
  '008_procurement_forecast_views.sql', '009_reviews_user_product_unique.sql',
];

export interface InitializationTarget {
  connectionString: string;
  database: 'market_db' | 'market_db_test';
  host: 'localhost' | '127.0.0.1';
  port: 5432;
}

/** Validates explicit local-only initialization settings before opening any connection. */
export function validateInitializationTarget(env: NodeJS.ProcessEnv): InitializationTarget {
  if (env.ALLOW_DB_INIT !== confirmation) {
    throw new Error(`Set ALLOW_DB_INIT=${confirmation} to explicitly authorize local development database initialization.`);
  }
  const value = env.DATABASE_URL;
  if (!value || value !== value.trim()) throw new Error('DATABASE_URL is required and must not contain surrounding whitespace.');
  let url: URL;
  try { url = new URL(value); } catch { throw new Error('DATABASE_URL is malformed.'); }
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') throw new Error('DATABASE_URL must use PostgreSQL.');
  if (url.hostname !== 'localhost' && url.hostname !== '127.0.0.1') {
    throw new Error('Database initialization is restricted to localhost or 127.0.0.1.');
  }
  if (url.port !== '5432') throw new Error('Database initialization is restricted to local port 5432.');
  if (['host', 'hostaddr', 'port', 'service', 'servicefile', 'user', 'password'].some((key) => url.searchParams.has(key))) {
    throw new Error('DATABASE_URL contains unsupported connection overrides.');
  }
  let database: string;
  try { database = decodeURIComponent(url.pathname.slice(1)); } catch { throw new Error('DATABASE_URL database path is malformed.'); }
  if (database !== 'market_db' && database !== 'market_db_test') {
    throw new Error('Initialization is restricted to market_db or market_db_test.');
  }
  if (!url.username || !url.password) throw new Error('DATABASE_URL must include local database credentials.');
  return { connectionString: url.toString(), database, host: url.hostname, port: 5432 };
}

export function assertBaselineSqlIsSafe(sourceSql: string): string {
  const importSql = sourceSql.replace(/^\s*CREATE\s+DATABASE\s+marketplace_db\s*;\s*/i, '');
  if (importSql === sourceSql) throw new Error('Expected leading CREATE DATABASE marketplace_db statement was not found.');
  if (/\b(DROP|TRUNCATE|DELETE|ALTER)\b/i.test(importSql)) throw new Error('Refusing destructive or schema-changing SQL from the base seed file.');
  return importSql;
}

async function assertEmptyPublicSchema(client: pg.PoolClient): Promise<void> {
  const { rows } = await client.query<{ object_name: string }>(
    `SELECT n.nspname::text || '.'::text || c.relname::text AS object_name
     FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
     WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg_toast%'
       AND c.relkind IN ('r','p','v','m','S','f','I') LIMIT 1`,
  );
  if (rows[0]) throw new Error('Target database already contains schema objects; refusing to import seed data.');
}

async function verifyBaseSeed(client: pg.PoolClient): Promise<void> {
  const { rows: tableRows } = await client.query<{ table_name: string }>(
    `SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE' ORDER BY table_name`,
  );
  if (tableRows.length !== coreTables.length || coreTables.some((name) => !tableRows.some((row) => row.table_name === name))) {
    throw new Error('Base seed did not create exactly the seven core marketplace tables.');
  }
  let total = 0;
  for (const table of coreTables) {
    const { rows } = await client.query<{ count: number }>(`SELECT COUNT(*)::int AS count FROM public.${table}`);
    if (rows[0]?.count !== 50) throw new Error(`Expected 50 test rows in ${table}; got ${rows[0]?.count ?? 'unknown'}.`);
    total += rows[0].count;
  }
  if (total !== 350) throw new Error(`Expected 350 test rows total; got ${total}.`);
  const { rows: foreignKeys } = await client.query<{ count: number }>(
    `SELECT COUNT(*)::int AS count FROM pg_constraint WHERE contype='f' AND connamespace='public'::regnamespace`,
  );
  if (foreignKeys[0]?.count !== 7) throw new Error(`Expected 7 base foreign keys; got ${foreignKeys[0]?.count ?? 'unknown'}.`);

  for (const [table, column] of serialColumns) {
    const { rows } = await client.query<{ sequence_name: string | null }>(
      'SELECT pg_get_serial_sequence($1, $2) AS sequence_name', [`public.${table}`, column],
    );
    const sequence = rows[0]?.sequence_name;
    if (!sequence) throw new Error(`SERIAL sequence missing for ${table}.${column}.`);
    const { rows: maxRows } = await client.query<{ max_id: number }>(`SELECT MAX(${column})::int AS max_id FROM public.${table}`);
    if (maxRows[0]?.max_id !== 50) throw new Error(`Unexpected seed identity range for ${table}.${column}.`);
    await client.query(`ALTER SEQUENCE ${sequence} RESTART WITH 51`);
    const { rows: sequenceState } = await client.query<{ last_value: number; is_called: boolean }>(
      `SELECT last_value::int, is_called FROM ${sequence}`,
    );
    if (sequenceState[0]?.last_value !== 51 || sequenceState[0]?.is_called !== false) {
      throw new Error(`SERIAL sequence for ${table}.${column} is not ready for the next identity value.`);
    }
  }
}

async function verifyFinalSchema(client: pg.PoolClient): Promise<void> {
  const { rows } = await client.query<{ migration_name: string }>(
    'SELECT migration_name FROM public.schema_migrations ORDER BY migration_name',
  );
  if (rows.length !== migrationNames.length || migrationNames.some((name) => !rows.some((row) => row.migration_name === name))) {
    throw new Error('The final schema migration ledger does not contain the complete ordered migration set 001–009.');
  }
  const views = await client.query<{ name: string; kind: string | null }>(
    `SELECT expected.name,
            (SELECT c.relkind::text FROM pg_class c WHERE c.oid=to_regclass('public.'::text || expected.name)) AS kind
     FROM unnest(ARRAY['product_sales_stats','replenishment_forecast','procurement_forecast']::text[]) AS expected(name)`,
  );
  if (views.rows.some((row) => row.kind !== 'v')) throw new Error('One or more canonical analytical views were not created.');
}

export async function main(): Promise<void> {
  const target = validateInitializationTarget(process.env);
  const targetUrl = new URL(target.connectionString);
  const adminUrl = new URL(target.connectionString);
  adminUrl.pathname = '/postgres';

  const admin = new Client({ connectionString: adminUrl.toString() });
  await admin.connect();
  try {
    const identity = await admin.query<{ database_name: string; server_address: string | null; server_port: number }>(
      'SELECT current_database() AS database_name, inet_server_addr()::text AS server_address, inet_server_port() AS server_port',
    );
    const adminIdentity = identity.rows[0];
    if (adminIdentity?.database_name !== 'postgres' ||
        !['127.0.0.1', '127.0.0.1/32'].includes(adminIdentity.server_address ?? '') || adminIdentity.server_port !== 5432) {
      throw new Error('Refusing database creation: active admin connection is not local PostgreSQL on 127.0.0.1:5432.');
    }
    const exists = await admin.query('SELECT 1 FROM pg_database WHERE datname=$1', [target.database]);
    if (exists.rowCount === 0) {
      await admin.query(`CREATE DATABASE "${target.database}"`);
      console.info(`Created empty local database ${target.database}.`);
    }
  } finally { await admin.end(); }

  const sourceSql = await readFile(resolve(process.cwd(), '../db/marketplace_db.sql'), 'utf8');
  const importSql = assertBaselineSqlIsSafe(sourceSql);
  const pool = new Pool({ connectionString: targetUrl.toString() });
  const client = await pool.connect();
  try {
    if (target.database === 'market_db') await assertMigrationMainTargetDatabase(client);
    else {
      await assertMigrationTargetDatabase(client);
      const { rows } = await client.query<{ database_name: string; server_address: string | null; server_port: number }>(
        'SELECT current_database() AS database_name, inet_server_addr()::text AS server_address, inet_server_port() AS server_port',
      );
      const active = rows[0];
      if (active?.database_name !== 'market_db_test' ||
          !['127.0.0.1', '127.0.0.1/32'].includes(active.server_address ?? '') || active.server_port !== 5432) {
        throw new Error('Refusing initialization: active connection is not local market_db_test on 127.0.0.1:5432.');
      }
    }
    await assertEmptyPublicSchema(client);
    await client.query('BEGIN');
    await client.query('SET LOCAL search_path TO public');
    await client.query('SELECT pg_advisory_xact_lock(741923641)');
    // Recheck after acquiring the same lock used by the migration runner.
    await assertEmptyPublicSchema(client);
    await client.query(importSql);
    await verifyBaseSeed(client);

    const migrations = await Promise.all(migrationNames.map(async (name) => ({
      name,
      sql: await readFile(resolve(process.cwd(), `../db/migrations/${name}`), 'utf8'),
    })));
    await applyMigrations(client, migrations, { transactionAlreadyOpen: true });
    await verifyFinalSchema(client);
    await client.query('COMMIT');
    console.info('Initialization verified: 7 core tables, 350 TEST DATA rows, migrations 001–009 and 3 canonical views.');
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch { throw new AggregateError([error], 'Initialization failed and rollback could not be confirmed.'); }
    throw error;
  } finally {
    client.release();
    await pool.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main().catch((error) => {
    console.error('Database initialization failed:', error instanceof Error ? error.message : 'Unknown error.');
    process.exitCode = 1;
  });
}
