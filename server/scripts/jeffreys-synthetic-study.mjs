import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const SEEDS = [117, 239, 587];
const USER_COUNT = 120;
const HISTORY_DAYS = 120;
const BASELINE_DAYS = [30, 60, 90];
const CURRENT_HOURS = [6, 12, 24];
const MINIMUMS = [
  { key: '30_10', baseline: 30, current: 10 },
  { key: '50_20', baseline: 50, current: 20 },
  { key: '100_40', baseline: 100, current: 40 },
];
const ALPHA = 0.5;
const SYNTHETIC_SCENARIOS = ['AUTH_TO_ORDER_SHIFT', 'LOGIN_FAILED_SPIKE', 'ADMIN_DENIED_SPIKE', 'UNUSUAL_ACTION_MIX', 'TRANSIENT_BURST_BENIGN'];
const REPORT_PATH = 'server/reports/jeffreys-synthetic-study-results.json';
const HISTORICAL_REPORT_PATH = 'server/reports/jeffreys-historical-calibration-results.json';
const HOUR_MS = 60 * 60 * 1_000;
const DAY_MS = 24 * HOUR_MS;

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function percentile(values, quantile) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(quantile * sorted.length) - 1)];
}

function confusionMetrics(matrix) {
  const precision = matrix.tp + matrix.fp ? matrix.tp / (matrix.tp + matrix.fp) : null;
  const recall = matrix.tp + matrix.fn ? matrix.tp / (matrix.tp + matrix.fn) : null;
  const f1 = precision === null || recall === null || precision + recall === 0
    ? null : 2 * precision * recall / (precision + recall);
  return {
    ...matrix,
    precision,
    recall,
    f1,
    falsePositiveRate: matrix.fp + matrix.tn ? matrix.fp / (matrix.fp + matrix.tn) : null,
  };
}

function emptyMatrix() { return { tp: 0, fp: 0, tn: 0, fn: 0 }; }

function addConfusion(matrix, truth, predicted) {
  if (truth) matrix[predicted ? 'tp' : 'fn'] += 1;
  else matrix[predicted ? 'fp' : 'tn'] += 1;
}

function loadHistoricalReference(report) {
  const exploratory = report.configurations.find((row) => row.configuration.label === 'exploratory_5_1');
  const standardRows = report.configurations.filter((row) => !row.configuration.exploratory);
  return {
    source: 'REAL_HISTORICAL_REPLAY',
    keptSeparateFromSyntheticMetrics: true,
    eventCount: report.quality.eventCount,
    eventsWithUserId: report.quality.eventsWithUserId,
    eventsWithoutUserId: report.quality.eventsWithoutUserId,
    pseudonymousUsers: report.quality.pseudonymousUserCount,
    activeUtcDays: report.quality.activeUtcDayCount,
    observedRangeUtc: { start: report.quality.firstEventUtc, end: report.quality.lastEventUtc },
    standardMinimumSufficientCalibrationWindows: standardRows.map((row) => ({
      minimums: row.configuration.label,
      count: row.calibration.sufficientWindows,
    })),
    exploratory: exploratory ? {
      baselineDays: exploratory.configuration.baselineDays,
      currentWindowHours: exploratory.configuration.currentWindowHours,
      minimums: `${exploratory.configuration.minimumBaselineObservations}/${exploratory.configuration.minimumCurrentObservations}`,
      sufficientCalibrationWindows: exploratory.calibration.sufficientWindows,
      sufficientHoldoutWindows: exploratory.holdout.sufficientWindows,
      calibrationP95Candidate: exploratory.calibrationThresholdCandidates.find((row) => row.quantile === 0.95)?.threshold ?? null,
      operationalThresholdSelected: false,
    } : null,
    limitations: [
      'The historical export contains five pseudonymous users over seven active UTC days.',
      'No standard minimum configuration produced a sufficient calibration window.',
      'The export did not include a query manifest, so source completeness was not independently verified.',
    ],
  };
}

function labelPoint(point, episodes, profiles) {
  const start = Date.parse(point.current_start);
  const end = Date.parse(point.current_end);
  const attack = episodes.find((episode) => episode.label === 'ANOMALOUS' && episode.user_id === point.user_id);
  if (attack) {
    const attackStart = Date.parse(attack.start);
    const attackEnd = Date.parse(attack.end);
    if (start >= attackStart && end <= attackEnd) return { label: 'positive', scenario: attack.scenario };
    if (start < attackEnd && end > attackStart) return { label: 'transition', scenario: attack.scenario };
  }
  const benign = episodes.find((episode) => episode.label === 'BENIGN_TRANSIENT' && episode.user_id === point.user_id && start < Date.parse(episode.end) && end > Date.parse(episode.start));
  return { label: 'negative', scenario: benign?.scenario ?? null, profile: profiles.get(point.user_id) };
}

function perProfileRates(holdoutRows, threshold) {
  const profiles = new Map();
  const transient = { windows: 0, falseSignals: 0 };
  for (const row of holdoutRows) {
    const predicted = row.divergence > threshold;
    const profile = profiles.get(row.profile) ?? { windows: 0, falseSignals: 0 };
    profile.windows += 1;
    if (predicted) profile.falseSignals += 1;
    profiles.set(row.profile, profile);
    if (row.scenario === 'TRANSIENT_BURST_BENIGN') {
      transient.windows += 1;
      if (predicted) transient.falseSignals += 1;
    }
  }
  return {
    byProfile: Object.fromEntries([...profiles.entries()].map(([name, value]) => [name, {
      ...value,
      falseSignalRate: value.windows ? value.falseSignals / value.windows : null,
    }])),
    transientBurst: {
      ...transient,
      falseSignalRate: transient.windows ? transient.falseSignals / transient.windows : null,
    },
  };
}

async function main() {
  const [{ generateJeffreysSyntheticStudy }, { replayJeffreysEvents }, { selectNonOverlappingReplayPoints, compareCalibrationWithHoldout }] = await Promise.all([
    import('../dist/jeffreysSynthetic.js'),
    import('../dist/jeffreysReplay.js'),
    import('../dist/jeffreysCalibration.js'),
  ]);
  const historical = JSON.parse(await readFile(resolve(HISTORICAL_REPORT_PATH), 'utf8'));
  const datasets = SEEDS.map((seed) => generateJeffreysSyntheticStudy({ seed, userCount: USER_COUNT, historyDays: HISTORY_DAYS }));
  const configs = [];

  for (const baselineDays of BASELINE_DAYS) {
    for (const currentWindowHours of CURRENT_HOURS) {
      const evaluationStepHours = currentWindowHours;
      for (const minimum of MINIMUMS) {
        const calibrationRecords = [];
        const holdoutRecords = [];
        const splitResults = [];
        let insufficientCalibrationWindows = 0;
        let insufficientHoldoutWindows = 0;
        let transitionWindows = 0;
        let overlappingCalibrationWindowsExcluded = 0;
        let overlappingHoldoutWindowsExcluded = 0;

        for (const dataset of datasets) {
          const lowThresholdWindow = {
            baselineDays,
            currentWindowHours,
            evaluationStepHours,
            alpha: ALPHA,
            minimumBaselineObservations: 1,
            minimumCurrentObservations: 1,
          };
          const points = [...replayJeffreysEvents(dataset.events, [lowThresholdWindow])];
          const eventTimesByUser = new Map();
          for (const event of dataset.events) {
            const times = eventTimesByUser.get(event.user_id) ?? new Set();
            times.add(Date.parse(event.created_at));
            eventTimesByUser.set(event.user_id, times);
          }
          const calibrationStart = new Date(Date.parse(dataset.startAt) + baselineDays * DAY_MS).toISOString();
          const calibrationEnd = dataset.splitAt;
          const calibrationSelection = Date.parse(calibrationStart) < Date.parse(calibrationEnd)
            ? selectNonOverlappingReplayPoints(points, { startInclusive: calibrationStart, endExclusive: calibrationEnd }, dataset.startAt, eventTimesByUser)
            : { points: [], excludedOutsidePeriod: 0, excludedIncompleteBaseline: points.length, excludedOverlappingWindow: 0, excludedSharedBoundaryEvent: 0 };
          const holdoutSelection = selectNonOverlappingReplayPoints(points, {
            startInclusive: dataset.splitAt,
            endExclusive: dataset.endAt,
          }, dataset.startAt, eventTimesByUser);

          const sufficient = (point) => point.baselineObservations >= minimum.baseline && point.currentObservations >= minimum.current;
          const calibrationSufficient = calibrationSelection.points.filter(sufficient);
          const holdoutSufficient = holdoutSelection.points.filter(sufficient);
          insufficientCalibrationWindows += calibrationSelection.points.length - calibrationSufficient.length;
          insufficientHoldoutWindows += holdoutSelection.points.length - holdoutSufficient.length;
          overlappingCalibrationWindowsExcluded += calibrationSelection.excludedOverlappingWindow + calibrationSelection.excludedSharedBoundaryEvent;
          overlappingHoldoutWindowsExcluded += holdoutSelection.excludedOverlappingWindow + holdoutSelection.excludedSharedBoundaryEvent;

          for (const point of calibrationSufficient) calibrationRecords.push({ seed: dataset.seed, score: point.divergence });
          for (const point of holdoutSufficient) {
            const truth = labelPoint(point, dataset.episodes, new Map(dataset.profiles.map((item) => [item.user_id, item.profile])));
            if (truth.label === 'transition') {
              transitionWindows += 1;
              continue;
            }
            holdoutRecords.push({
              seed: dataset.seed,
              score: point.divergence,
              baselineObservations: point.baselineObservations,
              currentObservations: point.currentObservations,
              baselineDistribution: point.smoothedBaseline,
              currentDistribution: point.smoothedCurrent,
              ...truth,
            });
          }
          splitResults.push({
            seed: dataset.seed,
            calibrationFullWindows: calibrationSelection.points.length,
            calibrationSufficientWindows: calibrationSufficient.length,
            holdoutFullWindows: holdoutSelection.points.length,
            holdoutSufficientWindows: holdoutSufficient.length,
            holdoutTransitionWindowsExcluded: holdoutSelection.points.filter((point) => labelPoint(point, dataset.episodes, new Map(dataset.profiles.map((item) => [item.user_id, item.profile]))).label === 'transition').length,
          });
        }

        const candidates = compareCalibrationWithHoldout(
          calibrationRecords.map((row) => ({ status: 'sufficient_data', divergence: row.score })),
          holdoutRecords.map((row) => ({ status: 'sufficient_data', divergence: row.score })),
          [0.95, 0.99],
        );
        const seedP95 = SEEDS.map((seed) => ({
          seed,
          count: calibrationRecords.filter((row) => row.seed === seed).length,
          p95: percentile(calibrationRecords.filter((row) => row.seed === seed).map((row) => row.score), 0.95),
        }));

        const thresholdResults = candidates.map((candidate) => {
          // A threshold that cannot be estimated from calibration is not an
          // all-negative classifier. Keep the holdout unscored in that case.
          if (candidate.threshold === null) {
            const positiveWindowsByScenario = new Map();
            for (const row of holdoutRecords) {
              if (row.label !== 'positive' || !row.scenario) continue;
              positiveWindowsByScenario.set(row.scenario, (positiveWindowsByScenario.get(row.scenario) ?? 0) + 1);
            }
            return {
              quantile: candidate.quantile,
              calibrationThreshold: null,
              calibrationScoredWindows: candidate.calibrationWindowCount,
              calibrationThresholdBySeed: seedP95,
              holdoutScoredWindows: candidate.holdoutWindowCount,
              holdoutExceedances: null,
              holdoutExceedanceRate: null,
              evaluationStatus: 'NOT_EVALUABLE_NO_CALIBRATION_THRESHOLD',
              confusionMatrix: null,
              byInjectedScenario: Object.fromEntries([...positiveWindowsByScenario.entries()].map(([name, positiveWindows]) => [name, {
                positiveWindows,
                detected: null,
                missed: null,
                recall: null,
              }])),
              normalUserFalseSignals: null,
              perSeedMetrics: null,
            };
          }
          const matrix = emptyMatrix();
          const byScenario = new Map();
          for (const row of holdoutRecords) {
            const predicted = candidate.threshold !== null && row.score > candidate.threshold;
            addConfusion(matrix, row.label === 'positive', predicted);
            if (row.label === 'positive' && row.scenario) {
              const scenario = byScenario.get(row.scenario) ?? { positiveWindows: 0, detected: 0, missed: 0 };
              scenario.positiveWindows += 1;
              if (predicted) scenario.detected += 1;
              else scenario.missed += 1;
              byScenario.set(row.scenario, scenario);
            }
          }
          const perSeed = SEEDS.map((seed) => {
            const seedMatrix = emptyMatrix();
            for (const row of holdoutRecords.filter((item) => item.seed === seed)) {
              const predicted = candidate.threshold !== null && row.score > candidate.threshold;
              addConfusion(seedMatrix, row.label === 'positive', predicted);
            }
            return { seed, ...confusionMetrics(seedMatrix) };
          });
          return {
            quantile: candidate.quantile,
            calibrationThreshold: candidate.threshold,
            evaluationStatus: 'EVALUATED_WITH_CALIBRATION_THRESHOLD',
            calibrationScoredWindows: candidate.calibrationWindowCount,
            calibrationThresholdBySeed: seedP95,
            holdoutScoredWindows: candidate.holdoutWindowCount,
            holdoutExceedances: candidate.holdoutExceedances,
            holdoutExceedanceRate: candidate.holdoutExceedanceRate,
            confusionMatrix: confusionMetrics(matrix),
            byInjectedScenario: Object.fromEntries([...byScenario.entries()].map(([name, value]) => [name, {
              ...value,
              recall: value.positiveWindows ? value.detected / value.positiveWindows : null,
            }])),
            normalUserFalseSignals: perProfileRates(holdoutRecords.filter((row) => row.label === 'negative'), candidate.threshold ?? Number.POSITIVE_INFINITY),
            perSeedMetrics: perSeed,
          };
        });

        configs.push({
          baselineDays,
          currentWindowHours,
          evaluationStepHours,
          minimumBaselineObservations: minimum.baseline,
          minimumCurrentObservations: minimum.current,
          selectedExperimentalThreshold: thresholdResults.find((row) => row.quantile === 0.95)?.calibrationThreshold ?? null,
          thresholdSelection: 'Empirical P95 of sufficient normal-labeled calibration windows pooled across listed SYNTHETIC seeds only.',
          totalCalibrationScoredWindows: calibrationRecords.length,
          insufficientCalibrationWindows,
          insufficientHoldoutWindows,
          transitionWindowsExcludedFromMetrics: transitionWindows,
          overlappingWindowsExcluded: { calibration: overlappingCalibrationWindowsExcluded, holdout: overlappingHoldoutWindowsExcluded },
          exampleDistributions: [
            ...SYNTHETIC_SCENARIOS.map((scenario) => {
              const example = holdoutRecords.find((row) => row.scenario === scenario);
              return example ? {
                scenario,
                label: example.label,
                seed: example.seed,
                baselineObservations: example.baselineObservations,
                currentObservations: example.currentObservations,
                divergence: example.score,
                P: example.baselineDistribution,
                Q: example.currentDistribution,
              } : null;
            }),
            ...(() => {
              const example = holdoutRecords.find((row) => row.profile === 'gradual_change' && row.label === 'negative');
              return example ? [{
                scenario: 'NATURAL_GRADUAL_CHANGE',
                label: 'negative',
                seed: example.seed,
                baselineObservations: example.baselineObservations,
                currentObservations: example.currentObservations,
                divergence: example.score,
                P: example.baselineDistribution,
                Q: example.currentDistribution,
              }] : [];
            })(),
          ].filter(Boolean),
          runs: splitResults,
          thresholds: thresholdResults,
        });
      }
    }
  }

  const profileCounts = Object.fromEntries(datasets[0].profiles.reduce((map, item) => map.set(item.profile, (map.get(item.profile) ?? 0) + 1), new Map()));
  const actionCounts = {};
  const categoryCounts = { AUTH: 0, ORDER: 0, ADMIN_DENIED: 0, PRODUCT_ADMIN: 0, OTHER: 0 };
  let totalEvents = 0;
  const eventsBySeed = [];
  const { ACTION_CATEGORY_MAP } = await import('../dist/jeffreys.js');
  for (const dataset of datasets) {
    const perSeedActions = {};
    for (const event of dataset.events) {
      totalEvents += 1;
      actionCounts[event.action] = (actionCounts[event.action] ?? 0) + 1;
      perSeedActions[event.action] = (perSeedActions[event.action] ?? 0) + 1;
      categoryCounts[ACTION_CATEGORY_MAP[event.action] ?? 'OTHER'] += 1;
    }
    eventsBySeed.push({ seed: dataset.seed, userCount: dataset.userCount, eventCount: dataset.events.length, profileCounts });
  }

  const output = {
    source: 'SYNTHETIC',
    generatedAt: new Date().toISOString(),
    noDatabaseAccess: true,
    noIncidentCreation: true,
    generation: {
      seeds: SEEDS,
      userCountPerSeed: USER_COUNT,
      historyDaysPerSeed: HISTORY_DAYS,
      calibrationShare: 0.7,
      holdoutShare: 0.3,
      profileCounts,
      eventsBySeed,
      totalEventsAcrossSeeds: totalEvents,
      actionCounts,
      categoryCounts,
      unknownActionExample: 'SYNTHETIC_UNKNOWN_ACTION (maps to OTHER)',
      scenarioLabels: 'Every generated event and report is SYNTHETIC; anomaly episodes are held out from calibration.',
    },
    methodology: {
      formula: 'J(P,Q) = sum_i (p_i-q_i) * ln(p_i/q_i)',
      alpha: ALPHA,
      calibrationOnlyThresholdSelection: true,
      selectedThresholdQuantile: 0.95,
      comparisonQuantile: 0.99,
      currentWindowsNonOverlappingByUser: true,
      positiveLabel: 'A fully-contained current window within a known injected anomaly episode.',
      benignLabel: 'All other holdout windows, including gradual behavior changes and transient bursts.',
      insufficiency: 'Windows below configured sample minimums are excluded from confusion metrics and counted separately.',
      correlationWarning: 'Non-overlapping windows can still be correlated within the same synthetic user; metrics are descriptive, not independent-trial confidence estimates.',
    },
    syntheticCalibrationResults: configs.map((row) => ({
      baselineDays: row.baselineDays,
      currentWindowHours: row.currentWindowHours,
      minimums: `${row.minimumBaselineObservations}/${row.minimumCurrentObservations}`,
      scoredWindows: row.totalCalibrationScoredWindows,
      insufficientWindows: row.insufficientCalibrationWindows,
      p95Threshold: row.thresholds.find((item) => item.quantile === 0.95)?.calibrationThreshold ?? null,
      p99Threshold: row.thresholds.find((item) => item.quantile === 0.99)?.calibrationThreshold ?? null,
      p95BySeed: row.thresholds.find((item) => item.quantile === 0.95)?.calibrationThresholdBySeed ?? [],
    })),
    syntheticHoldoutResults: configs,
    realHistoricalReplayResults: loadHistoricalReference(historical),
    limits: [
      'These are controlled synthetic scenarios and are not representative proof of production behavior.',
      'LOGIN_FAILED is grouped into AUTH by the current category map; a subtype-only spike is expected to be invisible to this distribution metric.',
      'The 90-day baseline cannot produce calibration windows when calibration contains only 70% of a 90-120 day history.',
      'A synthetic threshold must not be copied into production without separate real historical calibration and operational validation.',
    ],
  };

  // This path is exclusively the generated synthetic report; the real
  // historical replay artifacts above use separate filenames and are read-only.
  await writeFile(resolve(REPORT_PATH), `${JSON.stringify(output, null, 2)}\n`, { encoding: 'utf8' });
  console.log(JSON.stringify({
    reportWritten: true,
    source: output.source,
    seeds: SEEDS.length,
    usersPerSeed: USER_COUNT,
    totalSyntheticEvents: totalEvents,
    configurationCount: configs.length,
    reportPath: resolve(REPORT_PATH),
    realHistoricalReportKeptSeparate: true,
  }));
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : 'Synthetic Jeffreys study failed.');
  process.exitCode = 1;
});
