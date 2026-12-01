import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const DAY_MS = 24 * 60 * 60 * 1_000;
const START_MS = Date.parse('2025-01-01T00:00:00.000Z');
const ACTION_BY_CATEGORY = { AUTH: 'LOGIN_SUCCESS', ORDER: 'ORDER_CREATED', ADMIN_DENIED: 'ADMIN_LOGS_ACCESS_DENIED' };
const BASELINE_DAYS = [30, 60, 90];
const CURRENT_HOURS = [6, 12, 24];
const MINIMUM_PAIRS = [
  { minimumBaselineObservations: 30, minimumCurrentObservations: 10 },
  { minimumBaselineObservations: 50, minimumCurrentObservations: 20 },
  { minimumBaselineObservations: 100, minimumCurrentObservations: 40 },
];
const EVALUATION_STEP_HOURS = 6;

function makeWindows() {
  return BASELINE_DAYS.flatMap((baselineDays) => CURRENT_HOURS.flatMap((currentWindowHours) =>
    MINIMUM_PAIRS.map((minimums) => ({ baselineDays, currentWindowHours, evaluationStepHours: EVALUATION_STEP_HOURS, alpha: 0.5, ...minimums }))));
}

function seededRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

function makeScenario({ name, seed, users = 1, days = 120, distributionForDay, burst = false }) {
  const random = seededRandom(seed);
  const events = [];
  let sequence = 0;
  for (let userIndex = 0; userIndex < users; userIndex += 1) {
    const userId = seed * 100 + userIndex + 1;
    for (let day = 0; day < days; day += 1) {
      const counts = distributionForDay(day, userIndex);
      const categories = [];
      for (const [category, count] of Object.entries(counts)) {
        for (let index = 0; index < count; index += 1) categories.push(category);
      }
      for (let index = categories.length - 1; index > 0; index -= 1) {
        const swapIndex = Math.floor(random() * (index + 1));
        [categories[index], categories[swapIndex]] = [categories[swapIndex], categories[index]];
      }
      for (const category of categories) {
        const dayStart = START_MS + day * DAY_MS;
        const minuteRangeStart = burst ? 18 * 60 : 0;
        const minuteRangeLength = burst ? 3 * 60 : 24 * 60;
        const minute = minuteRangeStart + random() * minuteRangeLength;
        events.push({
          log_id: `synthetic-${name}-${sequence++}`,
          user_id: userId,
          action: ACTION_BY_CATEGORY[category],
          status: category === 'ADMIN_DENIED' ? 'FAILURE' : 'SUCCESS',
          created_at: new Date(dayStart + minute * 60_000).toISOString(),
        });
      }
    }
  }
  events.sort((a, b) => a.created_at.localeCompare(b.created_at) || a.log_id.localeCompare(b.log_id));
  return { name, description: scenarioDescription(name), events };
}

function scenarioDescription(name) {
  return ({
    stable_calibration: 'Stationary 75/20/5 AUTH/ORDER/ADMIN_DENIED mix; calibration cohort only.',
    stable_holdout: 'Independent stationary 75/20/5 mix with another deterministic seed.',
    stable_activity: 'Stationary action mix for a single synthetic account.',
    auth_order_shift: 'Last day changes from 75/20/5 to 25/70/5 AUTH/ORDER/ADMIN_DENIED.',
    admin_denial_spike: 'Last day raises administrative denials from 5% to 40%.',
    sparse_history: 'Only eight days with five events per day; below initial sample requirements.',
    irregular_activity: 'Four-day gaps followed by clustered bursts; the categorical mix remains 75/20/5.',
    natural_behavior_change: 'Gradual 14-day shift from 75/20/5 to 45/45/10, representing a plausible behavior change.',
  })[name] ?? 'Prepared audit event sequence supplied by the caller.';
}

const baseMix = () => ({ AUTH: 30, ORDER: 8, ADMIN_DENIED: 2 });
function builtInScenarios() {
  const exactStable = (name, seed, users = 1) => makeScenario({
    name, seed, users,
    distributionForDay: () => baseMix(),
  });

  const probabilisticStationary = (name, seed, users) => {
    const random = seededRandom(seed);
    const events = [];
    let sequence = 0;
    for (let userIndex = 0; userIndex < users; userIndex += 1) {
      const userId = seed * 100 + userIndex + 1;
      for (let day = 0; day < 120; day += 1) {
        for (let index = 0; index < 40; index += 1) {
          const sample = random();
          const category = sample < 0.75 ? 'AUTH' : sample < 0.95 ? 'ORDER' : 'ADMIN_DENIED';
          const minute = random() * 24 * 60;
          events.push({
            log_id: `synthetic-${name}-${sequence++}`, user_id: userId, action: ACTION_BY_CATEGORY[category],
            status: category === 'ADMIN_DENIED' ? 'FAILURE' : 'SUCCESS',
            created_at: new Date(START_MS + day * DAY_MS + minute * 60_000).toISOString(),
          });
        }
      }
    }
    events.sort((a, b) => a.created_at.localeCompare(b.created_at) || a.log_id.localeCompare(b.log_id));
    return { name, description: scenarioDescription(name), events };
  };

  const recentDistribution = (kind) => (day) => {
    if (day < 119) return baseMix();
    if (kind === 'auth_order_shift') return { AUTH: 10, ORDER: 28, ADMIN_DENIED: 2 };
    if (kind === 'admin_denial_spike') return { AUTH: 16, ORDER: 8, ADMIN_DENIED: 16 };
    return baseMix();
  };

  const sparse = makeScenario({
    name: 'sparse_history', seed: 503, days: 8, eventsPerDay: 5,
    distributionForDay: () => ({ AUTH: 4, ORDER: 1 }),
  });
  const irregular = makeScenario({
    name: 'irregular_activity', seed: 504,
    distributionForDay: (day) => day % 5 === 4 ? { AUTH: 120, ORDER: 32, ADMIN_DENIED: 8 } : {},
    burst: true,
  });
  const natural = makeScenario({
    name: 'natural_behavior_change', seed: 505,
    distributionForDay: (day) => {
      if (day < 106) return baseMix();
      const progress = (day - 106) / 13;
      const auth = Math.round(30 - 12 * progress);
      const order = Math.round(8 + 10 * progress);
      return { AUTH: auth, ORDER: order, ADMIN_DENIED: 40 - auth - order };
    },
  });

  return [
    probabilisticStationary('stable_calibration', 501, 8),
    probabilisticStationary('stable_holdout', 502, 8),
    exactStable('stable_activity', 506),
    makeScenario({ name: 'auth_order_shift', seed: 507, distributionForDay: recentDistribution('auth_order_shift') }),
    makeScenario({ name: 'admin_denial_spike', seed: 508, distributionForDay: recentDistribution('admin_denial_spike') }),
    sparse,
    irregular,
    natural,
  ];
}

function percentile(values, percentileValue) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(percentileValue * sorted.length) - 1)];
}

function configKey(config) {
  return `${config.baselineDays}d_${config.currentWindowHours}h_b${config.minimumBaselineObservations}_c${config.minimumCurrentObservations}`;
}

function summarizeScenario(scenario, windows, replayJeffreysEvents) {
  const grouped = new Map(windows.map((window) => [configKey(window), { config: window, totalEvaluations: 0, sufficientEvaluations: 0, insufficientEvaluations: 0, scores: [], peak: null }]));
  for (const point of replayJeffreysEvents(scenario.events, windows)) {
    const summary = grouped.get(configKey(windows.find((window) => window.baselineDays === point.baseline_days && window.currentWindowHours === point.current_window_hours && window.minimumBaselineObservations === point.minimumBaselineObservations && window.minimumCurrentObservations === point.minimumCurrentObservations) ?? windows[0]));
    if (!summary) continue;
    summary.totalEvaluations += 1;
    if (point.status === 'insufficient_data') summary.insufficientEvaluations += 1;
    else {
      summary.sufficientEvaluations += 1;
      summary.scores.push(point.divergence);
      if (!summary.peak || point.divergence > summary.peak.divergence) summary.peak = point;
    }
  }
  return [...grouped.values()].map(({ config, scores, ...summary }) => ({
    config,
    ...summary,
    scoreMean: scores.length ? scores.reduce((sum, score) => sum + score, 0) / scores.length : null,
    scoreP95: percentile(scores, 0.95),
    scoreP99: percentile(scores, 0.99),
    scores,
    peak: summary.peak ? {
      evaluated_at: summary.peak.evaluated_at,
      divergence: summary.peak.divergence,
      baselineObservations: summary.peak.baselineObservations,
      currentObservations: summary.peak.currentObservations,
      smoothedBaseline: summary.peak.smoothedBaseline,
      smoothedCurrent: summary.peak.smoothedCurrent,
    } : null,
  }));
}

function calibrationComparison(calibration, holdout, configs) {
  return configs.map((config) => {
    const key = configKey(config);
    const thresholdSource = calibration.find((row) => configKey(row.config) === key);
    const holdoutScores = holdout.find((row) => configKey(row.config) === key)?.scores ?? [];
    const p95 = thresholdSource?.scoreP95 ?? null;
    const p99 = thresholdSource?.scoreP99 ?? null;
    return {
      config,
      calibrationScores: thresholdSource?.sufficientEvaluations ?? 0,
      syntheticCalibrationP95: p95,
      syntheticCalibrationP99: p99,
      holdoutScoredSnapshots: holdoutScores.length,
      holdoutExceedP95: p95 === null ? null : holdoutScores.filter((score) => score > p95).length,
      holdoutExceedP95Rate: p95 === null || !holdoutScores.length ? null : holdoutScores.filter((score) => score > p95).length / holdoutScores.length,
      holdoutExceedP99: p99 === null ? null : holdoutScores.filter((score) => score > p99).length,
      holdoutExceedP99Rate: p99 === null || !holdoutScores.length ? null : holdoutScores.filter((score) => score > p99).length / holdoutScores.length,
    };
  });
}

async function readPreparedScenarios(inputPath) {
  const parsed = JSON.parse(await readFile(resolve(inputPath), 'utf8'));
  const rawScenarios = Array.isArray(parsed) ? [{ name: 'prepared_input', events: parsed }] : parsed.scenarios;
  if (!Array.isArray(rawScenarios)) throw new Error('Input JSON must be an event array or an object with a scenarios array.');
  return rawScenarios.map((scenario, index) => {
    if (!Array.isArray(scenario.events)) throw new Error(`Scenario ${index} must contain an events array.`);
    return { name: scenario.name ?? `scenario_${index + 1}`, description: scenario.description ?? 'Prepared input.', events: scenario.events };
  });
}

async function main() {
  const { replayJeffreysEvents } = await import('../dist/jeffreysReplay.js');
  const args = process.argv.slice(2);
  const inputIndex = args.indexOf('--input');
  const outputIndex = args.indexOf('--output');
  const inputPath = inputIndex >= 0 ? args[inputIndex + 1] : null;
  const outputPath = outputIndex >= 0 ? args[outputIndex + 1] : 'server/reports/jeffreys-replay-results.json';
  if ((inputIndex >= 0 && !inputPath) || (outputIndex >= 0 && !outputPath)) {
    throw new Error('Usage: node server/scripts/jeffreys-replay-study.mjs [--input events.json] [--output report.json]');
  }

  const configs = makeWindows();
  const scenarios = inputPath ? await readPreparedScenarios(inputPath) : builtInScenarios();
  const summaries = scenarios.map((scenario) => ({
    name: scenario.name,
    description: scenario.description,
    eventCount: scenario.events.length,
    configurations: summarizeScenario(scenario, configs, replayJeffreysEvents),
  }));

  const calibrationSummary = summaries.find((scenario) => scenario.name === 'stable_calibration')?.configurations ?? [];
  const holdoutSummary = summaries.find((scenario) => scenario.name === 'stable_holdout')?.configurations ?? [];
  const calibrationResults = calibrationSummary.length && holdoutSummary.length
    ? calibrationComparison(calibrationSummary, holdoutSummary, configs)
    : [];

  const report = {
    dataSource: inputPath ? 'prepared_input' : 'synthetic_only',
    generatedAt: new Date().toISOString(),
    method: 'Jeffreys divergence over smoothed action-category distributions; alpha=0.5; ln in nats.',
    evaluationStepHours: EVALUATION_STEP_HOURS,
    baselineDays: BASELINE_DAYS,
    currentWindowHours: CURRENT_HOURS,
    minimumPairs: MINIMUM_PAIRS,
    configurationCount: configs.length,
    thresholdConclusion: 'No operational threshold selected. Synthetic calibration quantiles are experimental references only.',
    normalCalibration: calibrationResults,
    scenarios: summaries.map((scenario) => ({
      ...scenario,
      configurations: scenario.configurations.map(({ scores: _scores, ...summary }) => summary),
    })),
  };
  const resolvedOutput = resolve(outputPath);
  await mkdir(dirname(resolvedOutput), { recursive: true });
  await writeFile(resolvedOutput, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  console.log(`Offline replay report written: ${resolvedOutput}`);
  console.log(`Source: ${report.dataSource}; scenarios: ${scenarios.length}; configurations: ${configs.length}; no database access.`);
}

const scriptUrl = pathToFileURL(resolve(process.argv[1])).href;
if (import.meta.url === scriptUrl) main().catch((error) => {
  console.error(error instanceof Error ? error.message : 'Replay failed.');
  process.exitCode = 1;
});
