import { pathToFileURL } from 'node:url';
import { checkServerIdentity } from 'node:tls';
import { createPool } from '../src/db.js';
import type { Pool, PoolClient } from 'pg';
import {
  inspectLegacyMigration,
  type MigrationName,
} from '../src/migrations.js';

const confirmationFlag = '--confirm-production-neondb';

export interface VerifiedNeonPreflightConfig {
  /** Kept in memory only; never include this object in the report. */
  connectionString: string;
  host: string;
  port: 5432;
  database: 'neondb';
}

export interface VerifiedNeonMigrationPoolConfig {
  /** URL has TLS options removed so pg-connection-string cannot replace ssl below. */
  connectionString: string;
  ssl: { rejectUnauthorized: true; checkServerIdentity: typeof checkServerIdentity };
  enableChannelBinding: boolean;
}

export function validateNeonPreflightConfig(
  env: NodeJS.ProcessEnv,
  args: string[],
): VerifiedNeonPreflightConfig {
  return validateNeonConfig(env.NEON_PREFLIGHT_DATABASE_URL, 'NEON_PREFLIGHT_DATABASE_URL', args);
}

export function validateNeonMigrationConfig(
  env: NodeJS.ProcessEnv,
  args: string[],
): VerifiedNeonPreflightConfig {
  const verified = validateNeonConfig(env.NEON_MIGRATION_DATABASE_URL, 'NEON_MIGRATION_DATABASE_URL', args);
  const parsed = new URL(verified.connectionString);
  const entries = [...parsed.searchParams.entries()];
  const allowedParams = new Set(['sslmode', 'channel_binding']);
  const counts = new Map<string, number>();
  for (const [key] of entries) counts.set(key, (counts.get(key) ?? 0) + 1);
  if (entries.some(([key]) => !allowedParams.has(key)) || [...counts.values()].some((count) => count !== 1)) {
    throw new Error('NEON_MIGRATION_DATABASE_URL contains unsupported, duplicate, or conflicting parameters; refusing to connect.');
  }
  const sslMode = parsed.searchParams.get('sslmode');
  if (!sslMode || !['require', 'verify-ca', 'verify-full'].includes(sslMode)) {
    throw new Error('NEON_MIGRATION_DATABASE_URL must explicitly require TLS; refusing to connect.');
  }
  const channelBinding = parsed.searchParams.get('channel_binding');
  if (channelBinding && !['require', 'prefer', 'disable'].includes(channelBinding)) {
    throw new Error('NEON_MIGRATION_DATABASE_URL has an unsupported channel_binding value; refusing to connect.');
  }

  // pg-connection-string parses the URL after Pool options and can replace an
  // explicit ssl object when sslmode/sslcert/sslrootcert appear in the URL.
  // Validate sslmode above, then remove it and pass verified TLS options directly.
  parsed.searchParams.delete('sslmode');
  parsed.searchParams.delete('channel_binding');
  return { ...verified, connectionString: parsed.toString() };
}

export function createValidatedNeonMigrationPool<T>(
  env: NodeJS.ProcessEnv,
  args: string[],
  poolFactory: (config: VerifiedNeonMigrationPoolConfig) => T,
): T {
  const verified = validateNeonMigrationConfig(env, args);
  const sourceUrl = new URL(env.NEON_MIGRATION_DATABASE_URL!);
  return poolFactory({
    connectionString: verified.connectionString,
    ssl: { rejectUnauthorized: true, checkServerIdentity },
    enableChannelBinding: sourceUrl.searchParams.get('channel_binding') !== 'disable',
  });
}

function validateNeonConfig(value: string | undefined, variableName: string, args: string[]): VerifiedNeonPreflightConfig {
  if (!args.includes(confirmationFlag)) {
    throw new Error(`Explicit confirmation flag ${confirmationFlag} is required; refusing to connect.`);
  }
  if (!value || !value.trim() || value !== value.trim()) {
    throw new Error(`${variableName} is required without surrounding whitespace; refusing to connect.`);
  }

  let parsed: URL;
  try { parsed = new URL(value); }
  catch { throw new Error(`${variableName} is malformed; refusing to connect.`); }

  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    throw new Error(`${variableName} must use the PostgreSQL protocol; refusing to connect.`);
  }
  const host = parsed.hostname.toLowerCase();
  if (!host.endsWith('.neon.tech') || host === 'neon.tech' || host === 'localhost' || host === '127.0.0.1') {
    throw new Error(`${variableName} must target a Neon endpoint; refusing to connect.`);
  }
  if (parsed.port !== '' && parsed.port !== '5432') {
    throw new Error(`${variableName} must use port 5432; refusing to connect.`);
  }
  if (!parsed.port) parsed.port = '5432';
  let database: string;
  try { database = decodeURIComponent(parsed.pathname.slice(1)); }
  catch { throw new Error(`${variableName} database path is malformed; refusing to connect.`); }
  if (database !== 'neondb') {
    throw new Error(`${variableName} must target database neondb; refusing to connect.`);
  }
  if (!parsed.username || !parsed.password) {
    throw new Error(`${variableName} must include credentials; refusing to connect.`);
  }
  try {
    if (!decodeURIComponent(parsed.username).trim() || !decodeURIComponent(parsed.password).trim()) {
      throw new Error('empty credentials');
    }
  } catch {
    throw new Error(`${variableName} credentials are malformed; refusing to connect.`);
  }
  if (parsed.hash || ['host', 'hostaddr', 'port', 'service', 'servicefile', 'user', 'username', 'password', 'dbname', 'database']
    .some((key) => parsed.searchParams.has(key))) {
    throw new Error(`${variableName} contains connection overrides; refusing to connect.`);
  }
  if (!['require', 'verify-ca', 'verify-full'].includes(parsed.searchParams.get('sslmode') ?? '')) {
    throw new Error(`${variableName} must explicitly require TLS; refusing to connect.`);
  }

  return { connectionString: parsed.toString(), host, port: 5432, database: 'neondb' };
}

export function createValidatedNeonPreflightPool<T>(
  env: NodeJS.ProcessEnv,
  args: string[],
  poolFactory: (connectionString: string) => T,
): T {
  const verified = validateNeonPreflightConfig(env, args);
  return poolFactory(verified.connectionString);
}

export interface SafePreflightError {
  type: string;
  postgres_code?: string;
  message: string;
}

export function formatSafePreflightError(error: unknown): SafePreflightError {
  const errorObject = error && typeof error === 'object' ? error as { name?: unknown; code?: unknown } : undefined;
  const rawType = errorObject?.name;
  const type = (typeof rawType === 'string' && /^[A-Za-z][A-Za-z0-9]*$/.test(rawType) ? rawType : 'Error').slice(0, 64);
  const rawCode = errorObject?.code;
  const postgresCode = typeof rawCode === 'string' && /^[0-9A-Z]{5}$/.test(rawCode) ? rawCode : undefined;
  const rawMessage = error instanceof Error ? error.message : 'Unknown error';
  const message = rawMessage
    .replace(/postgres(?:ql)?:\/\/[^\s"'<>]+/gi, '[redacted connection string]')
    .replace(/\bBearer\s+[^\s,;]+/gi, 'Bearer [redacted]')
    .replace(/\beyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, '[redacted token]')
    .replace(/\b(password|passwd|pwd|username|user|token|secret|api[_-]?key|access[_-]?key|client[_-]?secret|authorization|cookie|credential)s?\s*([=:])\s*("[^"]*"|'[^']*'|[^\s,;]+)/gi, '$1$2[redacted]')
    .replace(/\b(for\s+)?user\s+["'][^"']+["']/gi, '$1user [redacted]')
    .slice(0, 1000);
  return { type, ...(postgresCode ? { postgres_code: postgresCode } : {}), message };
}

const futureObjects = [
  { migration: '006_jeffreys_shadow_mode.sql', name: 'jeffreys_shadow_checkpoint', expectedKind: 'table and row type' },
  { migration: '006_jeffreys_shadow_mode.sql', name: 'jeffreys_shadow_evaluations', expectedKind: 'table and row type' },
  { migration: '006_jeffreys_shadow_mode.sql', name: 'jeffreys_shadow_evaluations_evaluation_id_seq', expectedKind: 'sequence' },
  ...[
    'jeffreys_shadow_checkpoint_pkey', 'jeffreys_shadow_checkpoint_singleton_id_check',
    'jeffreys_shadow_evaluations_pkey', 'jeffreys_shadow_eval_window_uq',
    'jeffreys_shadow_eval_baseline_count_check', 'jeffreys_shadow_eval_current_count_check',
    'jeffreys_shadow_evaluations_evaluation_status_check', 'jeffreys_shadow_eval_user_time_idx',
    'jeffreys_shadow_eval_profile_time_idx',
  ].map((name) => ({ migration: '006_jeffreys_shadow_mode.sql', name, expectedKind: 'constraint/index' })),
  { migration: '007_replenishment_history.sql', name: 'replenishment_runs', expectedKind: 'table and row type' },
  { migration: '007_replenishment_history.sql', name: 'replenishment_recommendations', expectedKind: 'table and row type' },
  { migration: '007_replenishment_history.sql', name: 'replenishment_decisions', expectedKind: 'table and row type' },
  ...[
    'replenishment_runs_run_id_seq', 'replenishment_recommendations_recommendation_id_seq',
    'replenishment_decisions_decision_id_seq',
  ].map((name) => ({ migration: '007_replenishment_history.sql', name, expectedKind: 'sequence' })),
  ...[
    'replenishment_runs_pkey', 'replenishment_runs_source_check', 'replenishment_runs_review_period_days_check',
    'replenishment_runs_created_by_user_id_fkey', 'replenishment_runs_forecast_period_check',
    'replenishment_runs_created_idx', 'replenishment_recommendations_pkey',
    'replenishment_recommendations_run_id_fkey', 'replenishment_recommendations_recommendation_index_check',
    'replenishment_recommendations_run_index_uq', 'replenishment_recommendations_product_idx',
    'replenishment_decisions_pkey', 'replenishment_decisions_recommendation_id_fkey',
    'replenishment_decisions_decision_check', 'replenishment_decisions_decided_by_user_id_fkey',
    'replenishment_decisions_recommendation_uq',
  ].map((name) => ({ migration: '007_replenishment_history.sql', name, expectedKind: 'constraint/index' })),
];

function redactSensitiveMetadata(value: unknown, key = ''): unknown {
  if (/password|token|secret|connection|string|email|phone|ip_address|default_value/i.test(key)) return '[redacted]';
  if (Array.isArray(value)) return value.map((item) => redactSensitiveMetadata(item));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([childKey, child]) =>
      [childKey, redactSensitiveMetadata(child, childKey)]));
  }
  return value;
}

const futureObjectSql = `
  WITH expected(migration_name, object_name, expected_kind) AS (
    SELECT * FROM unnest($1::text[], $2::text[], $3::text[])
  ), catalog_objects(object_name, object_kind, schema_name, definition, properties) AS (
    SELECT c.relname,
      CASE c.relkind WHEN 'r' THEN 'table' WHEN 'p' THEN 'partitioned table'
        WHEN 'v' THEN 'view' WHEN 'm' THEN 'materialized view' WHEN 'f' THEN 'foreign table'
        WHEN 'S' THEN 'sequence' WHEN 'i' THEN 'index' WHEN 'I' THEN 'partitioned index'
        WHEN 'c' THEN 'composite relation' ELSE 'relation kind ' || c.relkind::text END,
      n.nspname,
      CASE WHEN c.relkind IN ('v','m') THEN pg_get_viewdef(c.oid, true)
           WHEN c.relkind IN ('i','I') THEN pg_get_indexdef(c.oid)
           WHEN c.relkind = 'S' THEN format('sequence %s', c.relname)
           ELSE 'relation catalog definition; see properties' END,
      jsonb_build_object(
        'persistence', c.relpersistence,
        'columns', COALESCE((SELECT jsonb_agg(jsonb_build_object(
          'name', a.attname, 'type', format_type(a.atttypid, a.atttypmod), 'not_null', a.attnotnull,
          'default', pg_get_expr(d.adbin, d.adrelid)
        ) ORDER BY a.attnum) FROM pg_attribute a LEFT JOIN pg_attrdef d
          ON d.adrelid=a.attrelid AND d.adnum=a.attnum
          WHERE a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped), '[]'::jsonb),
        'constraints', COALESCE((SELECT jsonb_agg(jsonb_build_object(
          'name', con.conname, 'type', con.contype, 'definition', pg_get_constraintdef(con.oid),
          'validated', con.convalidated, 'deferrable', con.condeferrable, 'deferred', con.condeferred
        ) ORDER BY con.conname) FROM pg_constraint con WHERE con.conrelid=c.oid), '[]'::jsonb),
        'indexes', COALESCE((SELECT jsonb_agg(pg_get_indexdef(ix.indexrelid) ORDER BY ic.relname)
          FROM pg_index ix JOIN pg_class ic ON ic.oid=ix.indexrelid WHERE ix.indrelid=c.oid), '[]'::jsonb),
        'triggers', COALESCE((SELECT jsonb_agg(jsonb_build_object(
          'name', tg.tgname, 'definition', pg_get_triggerdef(tg.oid), 'enabled', tg.tgenabled,
          'function', CASE WHEN p.prokind IN ('f','p','w') THEN pg_get_functiondef(p.oid)
            ELSE format('%s(%s)', p.proname, pg_get_function_identity_arguments(p.oid)) END
        ) ORDER BY tg.tgname) FROM pg_trigger tg JOIN pg_proc p ON p.oid=tg.tgfoid
          WHERE tg.tgrelid=c.oid AND NOT tg.tgisinternal), '[]'::jsonb),
        'foreign_table', (SELECT jsonb_build_object('server', srv.srvname, 'options', ft.ftoptions)
          FROM pg_foreign_table ft JOIN pg_foreign_server srv ON srv.oid=ft.ftserver
          WHERE ft.ftrelid=c.oid),
        'sequence', (SELECT jsonb_build_object('start', seq.seqstart, 'increment', seq.seqincrement,
          'minimum', seq.seqmin, 'maximum', seq.seqmax, 'cache', seq.seqcache, 'cycle', seq.seqcycle)
          FROM pg_sequence seq WHERE seq.seqrelid=c.oid)
      )
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='public'
    UNION ALL
    SELECT t.typname, 'type', n.nspname,
      format_type(t.oid, NULL),
      jsonb_build_object('type_kind', t.typtype, 'category', t.typcategory, 'not_null', t.typnotnull,
        'base_type', CASE WHEN t.typbasetype=0 THEN NULL ELSE format_type(t.typbasetype, t.typtypmod) END,
        'relation', CASE WHEN t.typrelid=0 THEN NULL ELSE t.typrelid::regclass::text END,
        'enum_values', COALESCE((SELECT jsonb_agg(e.enumlabel ORDER BY e.enumsortorder)
          FROM pg_enum e WHERE e.enumtypid=t.oid), '[]'::jsonb))
    FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace
    WHERE n.nspname='public'
    UNION ALL
    SELECT con.conname, 'constraint', n.nspname, pg_get_constraintdef(con.oid),
      jsonb_build_object('table', rel.relname, 'type', con.contype, 'validated', con.convalidated,
        'deferrable', con.condeferrable, 'deferred', con.condeferred)
    FROM pg_constraint con JOIN pg_class rel ON rel.oid=con.conrelid
      JOIN pg_namespace n ON n.oid=rel.relnamespace
    WHERE n.nspname='public'
    UNION ALL
    SELECT tg.tgname, 'trigger', n.nspname, pg_get_triggerdef(tg.oid),
      jsonb_build_object('table', rel.relname, 'enabled', tg.tgenabled,
        'function', CASE WHEN p.prokind IN ('f','p','w') THEN pg_get_functiondef(p.oid)
          ELSE format('%s(%s)', p.proname, pg_get_function_identity_arguments(p.oid)) END)
    FROM pg_trigger tg JOIN pg_class rel ON rel.oid=tg.tgrelid
      JOIN pg_namespace n ON n.oid=rel.relnamespace JOIN pg_proc p ON p.oid=tg.tgfoid
    WHERE n.nspname='public' AND NOT tg.tgisinternal
    UNION ALL
    SELECT p.proname, CASE p.prokind WHEN 'a' THEN 'aggregate' WHEN 'p' THEN 'procedure' ELSE 'function' END,
      n.nspname,
      CASE WHEN p.prokind IN ('f','p','w') THEN pg_get_functiondef(p.oid)
        ELSE format('%s(%s)', p.proname, pg_get_function_identity_arguments(p.oid)) END,
      jsonb_build_object('identity_arguments', pg_get_function_identity_arguments(p.oid),
        'language', l.lanname, 'return_type', format_type(p.prorettype, NULL))
    FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace JOIN pg_language l ON l.oid=p.prolang
    WHERE n.nspname='public'
    UNION ALL
    SELECT o.oprname, 'operator', n.nspname,
      format('left=%s right=%s procedure=%s', NULLIF(o.oprleft, '0'::oid)::regtype,
        NULLIF(o.oprright, '0'::oid)::regtype, o.oprcode::regprocedure),
      jsonb_build_object('kind', o.oprkind)
    FROM pg_operator o JOIN pg_namespace n ON n.oid=o.oprnamespace WHERE n.nspname='public'
    UNION ALL
    SELECT co.collname, 'collation', n.nspname,
      format('provider=%s encoding=%s locale=%s', co.collprovider, co.collencoding, co.collcollate),
      jsonb_build_object('ctype', co.collctype)
    FROM pg_collation co JOIN pg_namespace n ON n.oid=co.collnamespace WHERE n.nspname='public'
    UNION ALL
    SELECT cv.conname, 'conversion', n.nspname,
      format('source_encoding=%s destination_encoding=%s procedure=%s', cv.conforencoding,
        cv.contoencoding, cv.conproc::regprocedure), '{}'::jsonb
    FROM pg_conversion cv JOIN pg_namespace n ON n.oid=cv.connamespace WHERE n.nspname='public'
    UNION ALL
    SELECT oc.opcname, 'operator class', n.nspname,
      format('method=%s family=%s type=%s default=%s', am.amname, oc.opcfamily::regclass,
        oc.opcintype::regtype, oc.opcdefault), '{}'::jsonb
    FROM pg_opclass oc JOIN pg_namespace n ON n.oid=oc.opcnamespace
      JOIN pg_am am ON am.oid=oc.opcmethod WHERE n.nspname='public'
    UNION ALL
    SELECT ofa.opfname, 'operator family', n.nspname, am.amname, '{}'::jsonb
    FROM pg_opfamily ofa JOIN pg_namespace n ON n.oid=ofa.opfnamespace
      JOIN pg_am am ON am.oid=ofa.opfmethod WHERE n.nspname='public'
    UNION ALL
    SELECT pol.polname, 'row security policy', n.nspname, pg_get_expr(pol.polqual, pol.polrelid),
      jsonb_build_object('table', rel.relname, 'command', pol.polcmd, 'using', pg_get_expr(pol.polqual, pol.polrelid),
        'check', pg_get_expr(pol.polwithcheck, pol.polrelid))
    FROM pg_policy pol JOIN pg_class rel ON rel.oid=pol.polrelid
      JOIN pg_namespace n ON n.oid=rel.relnamespace WHERE n.nspname='public'
    UNION ALL
    SELECT rw.rulename, 'rewrite rule', n.nspname, pg_get_ruledef(rw.oid, true),
      jsonb_build_object('table', rel.relname)
    FROM pg_rewrite rw JOIN pg_class rel ON rel.oid=rw.ev_class
      JOIN pg_namespace n ON n.oid=rel.relnamespace WHERE n.nspname='public'
    UNION ALL
    SELECT e.evtname, 'event trigger', NULL::text, pg_get_functiondef(e.evtfoid),
      jsonb_build_object('enabled', e.evtenabled, 'tags', e.evttags)
    FROM pg_event_trigger e
    UNION ALL
    SELECT c.cfgname, 'text search configuration', n.nspname, to_jsonb(c)::text, to_jsonb(c)
    FROM pg_ts_config c JOIN pg_namespace n ON n.oid=c.cfgnamespace
    UNION ALL
    SELECT d.dictname, 'text search dictionary', n.nspname, to_jsonb(d)::text, to_jsonb(d)
    FROM pg_ts_dict d JOIN pg_namespace n ON n.oid=d.dictnamespace
    UNION ALL
    SELECT p.prsname, 'text search parser', n.nspname, to_jsonb(p)::text, to_jsonb(p)
    FROM pg_ts_parser p JOIN pg_namespace n ON n.oid=p.prsnamespace
    UNION ALL
    SELECT t.tmplname, 'text search template', n.nspname, to_jsonb(t)::text, to_jsonb(t)
    FROM pg_ts_template t JOIN pg_namespace n ON n.oid=t.tmplnamespace
  ), matches AS (
    SELECT e.migration_name, e.object_name, e.expected_kind,
      COALESCE(jsonb_agg(jsonb_build_object(
        'kind', c.object_kind, 'schema', c.schema_name, 'definition', c.definition,
        'properties', c.properties
      ) ORDER BY c.object_kind, c.schema_name) FILTER (WHERE c.object_name IS NOT NULL), '[]'::jsonb) AS actual_objects
    FROM expected e LEFT JOIN catalog_objects c ON c.object_name=e.object_name
    GROUP BY e.migration_name, e.object_name, e.expected_kind
  )
  SELECT migration_name, object_name, expected_kind, actual_objects,
    jsonb_array_length(actual_objects)>0 AS present
  FROM matches ORDER BY migration_name, object_name`;

/** Reuses the exact broad catalog inventory used by the read-only preflight. */
export async function inspectFutureMigrationObjects(client: {
  query<T = Record<string, unknown>>(sql: string, values?: unknown[]): Promise<{ rows: T[] }>;
}): Promise<Array<{ migration_name: string; object_name: string; expected_kind: string; actual_objects: unknown; present: boolean }>> {
  const { rows } = await client.query<{
    migration_name: string; object_name: string; expected_kind: string; actual_objects: unknown; present: boolean;
  }>(futureObjectSql, [
    futureObjects.map((object) => object.migration),
    futureObjects.map((object) => object.name),
    futureObjects.map((object) => object.expectedKind),
  ]);
  if (rows.length !== futureObjects.length) {
    throw new Error('Future-object catalog check returned an incomplete result.');
  }
  return rows;
}

export async function assertNoFutureMigrationObjects(client: Parameters<typeof inspectFutureMigrationObjects>[0]): Promise<void> {
  const rows = await inspectFutureMigrationObjects(client);
  const conflicts = rows.filter((object) => object.present);
  if (conflicts.length) {
    throw new Error(`Migration 006/007 object conflicts detected: ${conflicts.map(({ object_name }) => object_name).join(', ')}.`);
  }
}

export async function runNeonPreflight(pool: Pick<Pool, 'connect' | 'end'>) {
  let client: PoolClient | undefined;
  let result: { ready: boolean; report: Record<string, unknown> } | undefined;
  let operationError: unknown;
  let rollbackError: unknown;
  let releaseError: unknown;
  let poolEndError: unknown;
  try {
    client = await pool.connect();
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const { rows: identityRows } = await client.query<{
      database_name: string;
      current_schema: string | null;
      server_address: string | null;
      server_port: number | null;
    }>(`SELECT current_database() AS database_name, current_schema() AS current_schema,
               inet_server_addr()::text AS server_address, inet_server_port() AS server_port`);
    const identity = identityRows[0];
    if (!identity || identity.database_name !== 'neondb' || identity.current_schema !== 'public' ||
        !identity.server_address || identity.server_address === '127.0.0.1' || identity.server_address === '::1' ||
        identity.server_port !== 5432) {
      throw new Error('Connected database/schema identity did not match the explicitly confirmed neondb.public target.');
    }

    const { rows: ledgerRows } = await client.query<{ present: boolean }>(
      `SELECT to_regclass('public.schema_migrations') IS NOT NULL AS present`,
    );
    const ledgerPresent = ledgerRows[0]?.present ?? true;
    const objectRows = await inspectFutureMigrationObjects(client);
    const conflicts = objectRows.filter((object) => object.present);

    const migrationNames: MigrationName[] = [
      '001_auth.sql', '002_order_delivery.sql', '003_audit_logs.sql',
      '004_anomaly_incidents.sql', '005_anomaly_queue_dead_letter.sql',
    ];
    const legacy = [];
    for (const name of migrationNames) {
      const inspection = await inspectLegacyMigration(client, name);
      legacy.push({ migration: name, ...inspection });
    }

    const report = {
      database: {
        database_name: identity.database_name,
        current_schema: identity.current_schema,
        server_port: identity.server_port,
      },
      ledger: { expected: 'absent', actual: ledgerPresent ? 'present' : 'absent', pass: !ledgerPresent },
      futureMigrationObjects: {
        expected: 'all absent',
        actual: objectRows,
        pass: conflicts.length === 0,
        triggersAndFunctions: 'Migrations 006 and 007 define no triggers or functions.',
      },
      legacyMigrations: legacy.map(({ migration, state, mismatches }) => ({
        migration,
        expected: 'complete and structurally compatible',
        actual: state,
        mismatches: redactSensitiveMetadata(mismatches),
        pass: state.complete && state.started && mismatches.length === 0,
      })),
    };
    const ready = !ledgerPresent && conflicts.length === 0 &&
      report.legacyMigrations.every((item) => item.pass);
    result = { ready, report };
  } catch (error) {
    operationError = error;
  } finally {
    if (client) {
      try { await client.query('ROLLBACK'); }
      catch (error) { rollbackError = error; }
      try { client.release(rollbackError instanceof Error ? rollbackError : undefined); }
      catch (error) { releaseError = error; }
    }
    try { await pool.end(); }
    catch (error) { poolEndError = error; }
  }

  if (rollbackError || releaseError || poolEndError) {
    throw new Error('Preflight cleanup failed; rollback or connection cleanup was not confirmed.', {
      cause: rollbackError ?? releaseError ?? poolEndError,
    });
  }
  if (operationError) throw operationError;
  if (!result) throw new Error('Preflight produced no result.');
  return result;
}

async function main(): Promise<void> {
  let config: VerifiedNeonPreflightConfig;
  try {
    config = validateNeonPreflightConfig(process.env, process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Invalid preflight configuration; refusing to connect.');
    process.exitCode = 1;
    return;
  }

  const pool = createPool({ databaseUrl: config.connectionString });
  try {
    const result = await runNeonPreflight(pool);
    console.log(JSON.stringify(result, null, 2));
    if (!result.ready) process.exitCode = 2;
  } catch (error) {
    console.error(JSON.stringify({
      event: 'Read-only preflight failed',
      error: formatSafePreflightError(error),
    }));
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
