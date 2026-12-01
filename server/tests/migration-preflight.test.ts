import { describe, expect, it, vi } from 'vitest';
import { assertNeonMigrationSessionIdentity } from '../scripts/migrate-neon.js';
import {
  assertNoFutureMigrationObjects,
  createValidatedNeonMigrationPool,
  createValidatedNeonPreflightPool,
  validateNeonMigrationConfig,
  formatSafePreflightError,
  runNeonPreflight,
  validateNeonPreflightConfig,
  type VerifiedNeonMigrationPoolConfig,
} from '../scripts/preflight-neon.js';

const flag = '--confirm-production-neondb';
const url = 'postgresql://demo_user:demo_password@ep-example.us-east-2.aws.neon.tech:5432/neondb?sslmode=require';

describe('safe preflight error diagnostics', () => {
  it('reports the error type and SQLSTATE while masking connection credentials and tokens', () => {
    const error = Object.assign(new Error(
      'connect failed: postgresql://dbuser:dbpass@ep-example.neon.tech/neondb password=dbpass username=dbuser user "dbuser" token=abc123 Bearer bearer-secret eyJhbGci.eyJzdWI.signature',
    ), { code: '28P01' });
    error.stack = 'Error: postgresql://dbuser:dbpass@host/neondb';

    const diagnostic = formatSafePreflightError(error);
    const serialized = JSON.stringify(diagnostic);

    expect(diagnostic).toMatchObject({ type: 'Error', postgres_code: '28P01' });
    for (const secret of ['dbuser', 'dbpass', 'abc123', 'bearer-secret', 'eyJhbGci', 'postgresql://']) {
      expect(serialized).not.toContain(secret);
    }
    expect(serialized).not.toContain('stack');
    expect(diagnostic.message).toContain('[redacted connection string]');
  });

  it('omits non-PostgreSQL error codes instead of exposing arbitrary values', () => {
    const error = Object.assign(new Error('network unavailable'), { code: 'secret-code' });
    expect(formatSafePreflightError(error)).toEqual({ type: 'Error', message: 'network unavailable' });
  });
});

describe('Neon read-only migration preflight configuration', () => {
  it('requires the dedicated URL and explicit confirmation before constructing a pool', () => {
    const factory = vi.fn(() => ({}));
    expect(() => createValidatedNeonPreflightPool({ DATABASE_URL: url }, [flag], factory))
      .toThrow('NEON_PREFLIGHT_DATABASE_URL is required');
    expect(() => createValidatedNeonPreflightPool({ NEON_PREFLIGHT_DATABASE_URL: url }, [], factory))
      .toThrow('Explicit confirmation flag');
    expect(factory).not.toHaveBeenCalled();
  });

  it.each([
    ['local host', 'postgresql://u:p@localhost:5432/neondb?sslmode=require'],
    ['non-Neon remote host', 'postgresql://u:p@db.example.invalid:5432/neondb?sslmode=require'],
    ['wrong port', 'postgresql://u:p@ep-example.neon.tech:5433/neondb?sslmode=require'],
    ['wrong database', 'postgresql://u:p@ep-example.neon.tech:5432/other?sslmode=require'],
    ['missing TLS requirement', 'postgresql://u:p@ep-example.neon.tech:5432/neondb'],
    ['host override', 'postgresql://u:p@ep-example.neon.tech:5432/neondb?sslmode=require&host=localhost'],
    ['malformed URL', 'not-a-postgres-url'],
  ])('rejects %s without constructing a pool', (_label, value) => {
    const factory = vi.fn(() => ({}));
    expect(() => createValidatedNeonPreflightPool({ NEON_PREFLIGHT_DATABASE_URL: value }, [flag], factory)).toThrow();
    expect(factory).not.toHaveBeenCalled();
  });

  it('accepts only the explicit Neon URL and does not expose credentials in validation errors', () => {
    expect(validateNeonPreflightConfig({ NEON_PREFLIGHT_DATABASE_URL: url }, [flag]))
      .toMatchObject({ host: 'ep-example.us-east-2.aws.neon.tech', port: 5432, database: 'neondb' });
    let message = '';
    try { validateNeonPreflightConfig({ NEON_PREFLIGHT_DATABASE_URL: 'postgresql://secret' }, [flag]); }
    catch (error) { message = error instanceof Error ? error.message : String(error); }
    expect(message).not.toContain('secret');
  });

  it('accepts a Neon pooled URL without an explicit port and normalizes it to 5432', () => {
    const pooledUrl = 'postgresql://demo_user:demo_password@ep-example-pooler.us-east-2.aws.neon.tech/neondb?sslmode=require';
    const factory = vi.fn((connectionString: string) => ({ connectionString }));

    const config = validateNeonPreflightConfig({ NEON_PREFLIGHT_DATABASE_URL: pooledUrl }, [flag]);
    const pool = createValidatedNeonPreflightPool({ NEON_PREFLIGHT_DATABASE_URL: pooledUrl }, [flag], factory);

    expect(config).toMatchObject({ port: 5432, database: 'neondb' });
    expect(factory).toHaveBeenCalledWith('postgresql://demo_user:demo_password@ep-example-pooler.us-east-2.aws.neon.tech:5432/neondb?sslmode=require');
    expect(pool).toBeDefined();
  });
});

describe('Neon migration runner configuration', () => {
  it('accepts only NEON_MIGRATION_DATABASE_URL with explicit confirmation', () => {
    expect(() => validateNeonMigrationConfig({ DATABASE_URL: url, NEON_PREFLIGHT_DATABASE_URL: url }, [flag]))
      .toThrow('NEON_MIGRATION_DATABASE_URL is required');
    expect(() => validateNeonMigrationConfig({ NEON_MIGRATION_DATABASE_URL: url }, []))
      .toThrow('Explicit confirmation flag');
    expect(validateNeonMigrationConfig({ NEON_MIGRATION_DATABASE_URL: url }, [flag]))
      .toMatchObject({ database: 'neondb', port: 5432, host: 'ep-example.us-east-2.aws.neon.tech' });
  });

  it('accepts Neon URLs with an implicit PostgreSQL port and normalizes the pool URL', () => {
    const host = 'ep-example-pooler.us-east-2.aws.neon.tech';
    const pooledUrl = `postgresql://demo_user:demo_password@${host}/neondb?sslmode=require&channel_binding=require`;
    const factory = vi.fn((config: VerifiedNeonMigrationPoolConfig) => config);
    const pool = createValidatedNeonMigrationPool({ NEON_MIGRATION_DATABASE_URL: pooledUrl }, [flag], factory);

    expect(pool.connectionString).toBe(`postgresql://demo_user:demo_password@${host}:5432/neondb`);
    expect(pool.ssl.rejectUnauthorized).toBe(true);
    expect(pool.ssl.checkServerIdentity).toBeTypeOf('function');
    expect(pool.enableChannelBinding).toBe(true);
    expect(pool.ssl.checkServerIdentity(host, { subjectaltname: `DNS:${host}` } as never)).toBeUndefined();
    expect(pool.ssl.checkServerIdentity(host, { subjectaltname: 'DNS:wrong.example' } as never)).toBeInstanceOf(Error);
  });

  it('rejects invalid migration URLs before pool construction', () => {
    const factory = vi.fn(() => ({}));
    expect(() => createValidatedNeonMigrationPool({ DATABASE_URL: url }, [flag], factory))
      .toThrow('NEON_MIGRATION_DATABASE_URL is required');
    for (const value of [
      'postgresql://u:p@localhost:5432/neondb?sslmode=require',
      'postgresql://u:p@ep-example.neon.tech:5433/neondb?sslmode=require',
      'postgresql://u:p@ep-example.neon.tech:5432/market_db?sslmode=require',
      'postgresql://u:p@ep-example.neon.tech:5432/neondb',
      'postgresql://u:p@ep-example.neon.tech:5432/neondb?sslmode=require&ssl=false',
      'postgresql://u:p@ep-example.neon.tech:5432/neondb?sslmode=require&uselibpqcompat=true',
      'postgresql://u:p@ep-example.neon.tech:5432/neondb?sslmode=require&sslrootcert=/tmp/ca.crt',
      'postgresql://u:p@ep-example.neon.tech:5432/neondb?sslmode=require&options=endpoint%3Dev-other',
      'postgresql://u:p@ep-example.neon.tech:5432/neondb?sslmode=require&sslmode=disable',
      'postgresql://u:p@ep-example.neon.tech:5432/neondb?sslmode=require&unknown_setting=value',
    ]) {
      expect(() => createValidatedNeonMigrationPool({ NEON_MIGRATION_DATABASE_URL: value }, [flag], factory)).toThrow();
    }
    expect(factory).not.toHaveBeenCalled();
  });

  it('fails closed when a migration 006/007 object name is already present', async () => {
    const client = {
      query: vi.fn(async (_sql: string, values?: unknown[]) => {
        const names = values?.[1] as string[];
        const migrations = values?.[0] as string[];
        const kinds = values?.[2] as string[];
        return { rows: names.map((object_name, index) => ({
          migration_name: migrations[index], object_name, expected_kind: kinds[index],
          actual_objects: index === 0 ? [{ kind: 'view', schema: 'public' }] : [], present: index === 0,
        })) };
      }),
    };
    await expect(assertNoFutureMigrationObjects(client)).rejects.toThrow('jeffreys_shadow_checkpoint');
  });

  it('treats a server-side loopback address as diagnostic and retains database/schema/port checks', () => {
    const actual = {
      database_name: 'neondb', current_schema: 'public', server_address: '127.0.0.1/32', server_port: 5432,
    };
    expect(() => assertNeonMigrationSessionIdentity(actual)).not.toThrow();
    expect(() => assertNeonMigrationSessionIdentity({ ...actual, database_name: 'market_db' })).toThrow(
      'Active PostgreSQL session identity mismatch: current_database="market_db", current_schema="public", ' +
      'inet_server_addr="127.0.0.1/32", inet_server_port=5432.',
    );
    expect(() => assertNeonMigrationSessionIdentity({ ...actual, current_schema: 'private' })).toThrow();
    expect(() => assertNeonMigrationSessionIdentity({ ...actual, server_port: 5433 })).toThrow();
    expect(() => assertNeonMigrationSessionIdentity({ ...actual, server_address: null })).not.toThrow();
    expect(() => assertNeonMigrationSessionIdentity({ ...actual, server_port: 5433 })).toThrow(
      'Active PostgreSQL session identity mismatch: current_database="neondb", current_schema="public", ' +
      'inet_server_addr="127.0.0.1/32", inet_server_port=5433.',
    );
  });
});

describe('read-only preflight report', () => {
  it('uses a read-only transaction, reports incompatibilities, and performs no writes', async () => {
    const sqlCalls: string[] = [];
    const client = {
      query: vi.fn(async (sql: string, values?: unknown[]) => {
        sqlCalls.push(sql);
        if (sql.startsWith('SELECT current_database()')) {
          return { rows: [{ database_name: 'neondb', current_schema: 'public', server_address: '192.0.2.1', server_port: 5432 }] };
        }
        if (sql.includes("to_regclass('public.schema_migrations')")) return { rows: [{ present: false }] };
        if (sql.includes('WITH expected(migration_name, object_name, expected_kind)')) {
          const migrations = values?.[0] as string[];
          const names = values?.[1] as string[];
          const kinds = values?.[2] as string[];
          return { rows: names.map((object_name, i) => ({
            migration_name: migrations[i], object_name, expected_kind: kinds[i], actual_objects: [], present: false,
          })) };
        }
        return { rows: [{ relations: [], columns: [], constraints: [], indexes: [], triggers: [], functions: [], trigger_definitions: [], function_definitions: [], anomaly_trigger_compatible: false }] };
      }),
      release: vi.fn(),
    };
    const pool = { connect: vi.fn(async () => client), end: vi.fn(async () => undefined) };

    const result = await runNeonPreflight(pool);

    expect(result.ready).toBe(false);
    expect(result.report.legacyMigrations).toHaveLength(5);
    expect(result.report.legacyMigrations.every((item) => !item.pass)).toBe(true);
    expect(sqlCalls[0]).toBe('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    expect(sqlCalls.at(-1)).toBe('ROLLBACK');
    expect(sqlCalls.every((sql) => ['BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY', 'ROLLBACK'].includes(sql) || /^\s*(SELECT|WITH)\b/i.test(sql)))
      .toBe(true);
    expect(client.release).toHaveBeenCalledOnce();
    expect(pool.end).toHaveBeenCalledOnce();
  });

  it('fails closed if the active database identity is unexpected', async () => {
    const client = {
      query: vi.fn(async (sql: string) => sql.startsWith('SELECT current_database()')
        ? { rows: [{ database_name: 'market_db', current_schema: 'public', server_address: '127.0.0.1', server_port: 5432 }] }
        : { rows: [] }),
      release: vi.fn(),
    };
    const pool = { connect: vi.fn(async () => client), end: vi.fn(async () => undefined) };
    await expect(runNeonPreflight(pool)).rejects.toThrow('identity did not match');
    expect(client.query).toHaveBeenCalledWith('ROLLBACK');
    expect(client.release).toHaveBeenCalledOnce();
  });

  it('reports real definitions for same-name views, types, functions, triggers, and other catalog objects', async () => {
    let objectQuery = '';
    const client = {
      query: vi.fn(async (sql: string, values?: unknown[]) => {
        if (sql.startsWith('SELECT current_database()')) {
          return { rows: [{ database_name: 'neondb', current_schema: 'public', server_address: '192.0.2.1', server_port: 5432 }] };
        }
        if (sql.includes("to_regclass('public.schema_migrations')")) return { rows: [{ present: false }] };
        if (sql.includes('WITH expected(migration_name, object_name, expected_kind)')) {
          objectQuery = sql;
          const migrations = values?.[0] as string[];
          const names = values?.[1] as string[];
          const kinds = values?.[2] as string[];
          return { rows: names.map((object_name, i) => ({
            migration_name: migrations[i], object_name, expected_kind: kinds[i],
            actual_objects: i === 0 ? [
              { kind: 'view', schema: 'public', definition: 'SELECT 1', properties: {} },
              { kind: 'type', schema: 'public', definition: 'composite type', properties: {} },
              { kind: 'trigger', schema: 'public', definition: 'CREATE TRIGGER ...', properties: {} },
              { kind: 'function', schema: 'public', definition: 'CREATE FUNCTION ...', properties: {} },
            ] : [],
            present: i === 0,
          })) };
        }
        return { rows: [{ relations: [], columns: [], constraints: [], indexes: [], triggers: [], functions: [], anomaly_trigger_compatible: false }] };
      }),
      release: vi.fn(),
    };
    const pool = { connect: vi.fn(async () => client), end: vi.fn(async () => undefined) };
    const result = await runNeonPreflight(pool);

    expect(result.ready).toBe(false);
    expect(objectQuery).toContain('pg_class');
    expect(objectQuery).toContain('pg_type');
    expect(objectQuery).toContain('pg_constraint');
    expect(objectQuery).toContain('pg_trigger');
    expect(objectQuery).toContain('pg_proc');
    expect(objectQuery).toContain('pg_get_indexdef');
    expect(objectQuery).toContain('pg_get_constraintdef');
    expect(objectQuery).toContain('pg_get_triggerdef');
    expect(objectQuery).toContain('pg_get_functiondef');
    expect(objectQuery).toContain('pg_event_trigger');
    expect(objectQuery).toContain('pg_ts_config');
    expect(objectQuery).toContain("'relation kind ' || c.relkind::text");
    expect(result.report.futureMigrationObjects).toMatchObject({ pass: false });
    const objectReport = result.report.futureMigrationObjects as { actual: Array<{ actual_objects: unknown[] }> };
    expect(objectReport.actual[0].actual_objects).toHaveLength(4);
  });

  it('does not hide rollback failures and still releases the connection and pool', async () => {
    const rollbackFailure = new Error('rollback failed');
    const client = {
      query: vi.fn(async (sql: string) => {
        if (sql === 'ROLLBACK') throw rollbackFailure;
        if (sql.startsWith('SELECT current_database()')) {
          return { rows: [{ database_name: 'neondb', current_schema: 'public', server_address: '192.0.2.1', server_port: 5432 }] };
        }
        if (sql.includes("to_regclass('public.schema_migrations')")) return { rows: [{ present: false }] };
        if (sql.includes('WITH expected(migration_name, object_name, expected_kind)')) {
          return { rows: [] };
        }
        return { rows: [{ relations: [], columns: [], constraints: [], indexes: [], triggers: [], functions: [], anomaly_trigger_compatible: false }] };
      }),
      release: vi.fn(),
    };
    const pool = { connect: vi.fn(async () => client), end: vi.fn(async () => undefined) };

    await expect(runNeonPreflight(pool)).rejects.toThrow('Preflight cleanup failed');
    expect(client.release).toHaveBeenCalledWith(rollbackFailure);
    expect(pool.end).toHaveBeenCalledOnce();
  });
});
