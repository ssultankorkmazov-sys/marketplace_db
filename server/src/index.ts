import dotenv from 'dotenv';
import { createServer } from 'node:http';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { checkDatabase, createPool } from './db.js';
import { createAuditRealtime } from './realtime.js';
import type { AuditLog } from './audit.js';
import { loadAnomalyRuleConfig, startAnomalyWorker } from './anomalies.js';
import { loadJeffreysShadowConfig, startJeffreysShadowProcessor } from './jeffreysShadow.js';

dotenv.config({ path: resolve(process.cwd(), '../.env') });

async function main() {
  const config = loadConfig();
  const pool = createPool(config);
  try {
    await checkDatabase(pool);
    let realtime: ReturnType<typeof createAuditRealtime> | null = null;
    const auditPublisher = { publish(log: AuditLog) { realtime?.publish(log); } };
    const allowLocalOrigins = config.nodeEnv === 'development';
    const server = createServer(createApp(pool, {
      secureCookies: config.nodeEnv === 'production', allowLocalOrigins, auditPublisher,
      jeffreysDetectorEnabled: config.jeffreysDetectorEnabled,
      jeffreysShadowModeEnabled: config.jeffreysShadowModeEnabled,
      frontendDistPath: config.nodeEnv === 'production' ? resolve(dirname(fileURLToPath(import.meta.url)), '../../dist') : undefined,
    }));
    realtime = createAuditRealtime(server, pool, { allowLocalOrigins });
    const anomalyConfig = loadAnomalyRuleConfig();
    console.info('Admin-denied anomaly detector configured', {
      threshold: anomalyConfig.adminDeniedThreshold,
      window_seconds: anomalyConfig.adminDeniedWindowSeconds,
    });
    const anomalyWorker = startAnomalyWorker(pool, anomalyConfig, realtime);
    const jeffreysShadowProcessor = config.jeffreysShadowModeEnabled
      ? startJeffreysShadowProcessor(pool, true, loadJeffreysShadowConfig())
      : null;
    server.listen(config.port, () => {
      console.log(`MarketKZ backend listening on port ${config.port}`);
    });

    const shutdown = () => {
      void Promise.all([anomalyWorker.close(), jeffreysShadowProcessor?.close() ?? Promise.resolve()])
        .finally(() => realtime?.close().finally(() => server.close(() => void pool.end())));
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  } catch (error) {
    console.error('Unable to connect to PostgreSQL:', error instanceof Error ? error.message : error);
    await pool.end();
    process.exitCode = 1;
  }
}

void main();
