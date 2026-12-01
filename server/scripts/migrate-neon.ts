import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Pool } from 'pg';
import { applyMigrations, inspectLegacyMigration, type MigrationFile, type MigrationName } from '../src/migrations.js';
import {
  assertNoFutureMigrationObjects,
  createValidatedNeonMigrationPool,
  formatSafePreflightError,
  type VerifiedNeonMigrationPoolConfig,
} from './preflight-neon.js';

const legacyNames: MigrationName[] = [
  '001_auth.sql', '002_order_delivery.sql', '003_audit_logs.sql',
  '004_anomaly_incidents.sql', '005_anomaly_queue_dead_letter.sql',
];
const migrationNames: string[] = [
  ...legacyNames, '006_jeffreys_shadow_mode.sql', '007_replenishment_history.sql',
  '008_procurement_forecast_views.sql', '009_reviews_user_product_unique.sql',
];

export interface NeonSessionIdentity {
  database_name: string | null;
  current_schema: string | null;
  server_address: string | null;
  server_port: number | null;
}

export function assertNeonMigrationSessionIdentity(identity: NeonSessionIdentity | undefined): void {
  if (!identity || identity.database_name !== 'neondb' || identity.current_schema !== 'public' ||
      identity.server_port !== 5432) {
    throw new Error(
      `Active PostgreSQL session identity mismatch: current_database=${JSON.stringify(identity?.database_name ?? null)}, ` +
      `current_schema=${JSON.stringify(identity?.current_schema ?? null)}, ` +
      `inet_server_addr=${JSON.stringify(identity?.server_address ?? null)}, ` +
      `inet_server_port=${JSON.stringify(identity?.server_port ?? null)}. ` +
      'Expected database="neondb", schema="public", port=5432; server address is diagnostic only.',
    );
  }
}

export async function runNeonMigrations(
  env: NodeJS.ProcessEnv,
  args: string[],
  poolFactory: (config: VerifiedNeonMigrationPoolConfig) => Pool = (config) => new Pool(config),
): Promise<string[]> {
  // Configuration is rejected before pool construction or any network activity.
  const pool = createValidatedNeonMigrationPool(env, args, poolFactory);
  try {
    const migrations: MigrationFile[] = await Promise.all(migrationNames.map(async (name) => ({
      name,
      sql: await readFile(resolve(process.cwd(), `../db/migrations/${name}`), 'utf8'),
      ...(name === '008_procurement_forecast_views.sql' ? { alwaysApply: true } : {}),
    })));
    const client = await pool.connect();
    let releaseError: Error | undefined;
    try {
      return await applyMigrations(client, migrations, {
        isolationLevel: 'REPEATABLE READ',
        strictLedgerCreation: true,
        requireRollbackConfirmation: true,
        beforeLedgerCreate: async (tx) => {
          const { rows } = await tx.query<{
            database_name: string;
            current_schema: string | null;
            server_address: string | null;
            server_port: number | null;
          }>(`SELECT current_database() AS database_name, current_schema() AS current_schema,
                     inet_server_addr()::text AS server_address, inet_server_port() AS server_port`);
          const identity = rows[0];
          assertNeonMigrationSessionIdentity(identity ?? undefined);

          const ledger = await tx.query<{ present: boolean }>(
            `SELECT to_regclass('public.schema_migrations') IS NOT NULL AS present`,
          );
          if (ledger.rows[0]?.present !== false) {
            throw new Error('public.schema_migrations must be absent before Neon migration recovery.');
          }
          await assertNoFutureMigrationObjects(tx);

          for (const name of legacyNames) {
            const inspection = await inspectLegacyMigration(tx, name);
            if (!inspection.state.complete || !inspection.state.started || inspection.mismatches.length !== 0) {
              const objects = inspection.mismatches.map(({ table, object }) => `${table}.${object}`).join(', ');
              throw new Error(`Legacy migration ${name} is not an exact compatible schema${objects ? ` (${objects})` : ''}.`);
            }
          }
        },
      });
    } catch (error) {
      releaseError = error instanceof Error ? error : new Error('Migration runner failed.');
      throw error;
    } finally {
      client.release(releaseError);
    }
  } finally {
    await pool.end();
  }
}

async function main(): Promise<void> {
  try {
    const applied = await runNeonMigrations(process.env, process.argv.slice(2));
    console.log(applied.length ? `Applied/recognized migrations: ${applied.join(', ')}` : 'No pending migrations.');
  } catch (error) {
    const safe = formatSafePreflightError(error);
    console.error(`Neon migration runner refused or failed (${safe.type}${safe.postgres_code ? ` ${safe.postgres_code}` : ''}): ${safe.message}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
