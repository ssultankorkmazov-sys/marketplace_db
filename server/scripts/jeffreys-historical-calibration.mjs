import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const DAY_MS = 24 * 60 * 60 * 1_000;
const PG_INT_MAX = 2_147_483_647;
const BASELINE_DAYS = 6;
const CURRENT_WINDOW_HOURS = 24;
const EVALUATION_STEP_HOURS = 24;
const ALPHA = 0.5;
const STANDARD_MINIMUMS = [
  { label: 'standard_30_10', minimumBaselineObservations: 30, minimumCurrentObservations: 10 },
  { label: 'standard_50_20', minimumBaselineObservations: 50, minimumCurrentObservations: 20 },
  { label: 'standard_100_40', minimumBaselineObservations: 100, minimumCurrentObservations: 40 },
];
const EXPLORATORY_MINIMUMS = {
  label: 'exploratory_5_1', minimumBaselineObservations: 5, minimumCurrentObservations: 1,
};
const ACTION_CATEGORY_MAP = {
  USER_REGISTERED: 'AUTH', LOGIN_SUCCESS: 'AUTH', LOGIN_FAILED: 'AUTH', LOGOUT: 'AUTH',
  ORDER_CREATED: 'ORDER', ORDER_CREATE_FAILED: 'ORDER', ORDER_STATUS_CHANGED: 'ORDER',
  ADMIN_LOGS_ACCESS_DENIED: 'ADMIN_DENIED', ADMIN_ORDERS_ACCESS_DENIED: 'ADMIN_DENIED',
  ADMIN_ANOMALIES_ACCESS_DENIED: 'ADMIN_DENIED', PRODUCTS_ACCESS_DENIED: 'ADMIN_DENIED',
  PRODUCT_CREATED: 'PRODUCT_ADMIN', PRODUCT_UPDATED: 'PRODUCT_ADMIN', PRODUCT_DELETED: 'PRODUCT_ADMIN',
};
const REPORT_PATH = 'server/reports/jeffreys-historical-calibration-results.json';

function parseTimestamp(value, rowIndex) {
  if (typeof value !== 'string' || !/(?:Z|\+00:00)$/i.test(value)) {
    throw new Error(`Event ${rowIndex} has an invalid UTC timestamp.`);
  }
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) throw new Error(`Event ${rowIndex} has an invalid UTC timestamp.`);
  return timestamp;
}

function validateEvents(events) {
  if (!Array.isArray(events) || events.length === 0) throw new Error('Input must be a non-empty JSON event array.');
  const allowed = ['action', 'created_at', 'status', 'user_id'];
  const seen = new Set();
  const data = [];
  const duplicateKeys = new Set();
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index];
    if (!event || typeof event !== 'object' || Array.isArray(event) ||
        Object.keys(event).sort().join(',') !== allowed.join(',')) {
      throw new Error(`Event ${index + 1} must contain only user_id, action, created_at, and status.`);
    }
    if (event.user_id !== null && (!Number.isSafeInteger(event.user_id) || event.user_id <= PG_INT_MAX)) {
      throw new Error(`Event ${index + 1} has a non-pseudonymized user identifier.`);
    }
    if (typeof event.action !== 'string' || !event.action.trim() || event.action.length > 64) {
      throw new Error(`Event ${index + 1} has an invalid action.`);
    }
    if (!['SUCCESS', 'FAILURE'].includes(event.status)) throw new Error(`Event ${index + 1} has an invalid status.`);
    const timestamp = parseTimestamp(event.created_at, index + 1);
    const duplicateKey = `${event.user_id ?? 'null'}\u0000${event.action}\u0000${event.created_at}\u0000${event.status}`;
    if (duplicateKeys.has(duplicateKey)) seen.add(duplicateKey);
    duplicateKeys.add(duplicateKey);
    data.push({ event, timestamp });
  }
  return { data, duplicateRows: seen.size };
}

function iso(timestamp) { return new Date(timestamp).toISOString(); }

function buildQualitySummary(data, duplicateRows) {
  const byUser = new Map();
  const actionCounts = {};
  const identifiedActionCounts = {};
  const statusCounts = { SUCCESS: 0, FAILURE: 0 };
  const identifiedStatusCounts = { SUCCESS: 0, FAILURE: 0 };
  const nullUserActionCounts = {};
  const dailyCounts = {};
  const categoryCounts = { AUTH: 0, ORDER: 0, ADMIN_DENIED: 0, PRODUCT_ADMIN: 0, OTHER: 0 };
  const identifiedCategoryCounts = { AUTH: 0, ORDER: 0, ADMIN_DENIED: 0, PRODUCT_ADMIN: 0, OTHER: 0 };
  for (const { event, timestamp } of data) {
    actionCounts[event.action] = (actionCounts[event.action] ?? 0) + 1;
    statusCounts[event.status] += 1;
    const category = ACTION_CATEGORY_MAP[event.action] ?? 'OTHER';
    categoryCounts[category] += 1;
    const day = iso(timestamp).slice(0, 10);
    dailyCounts[day] = (dailyCounts[day] ?? 0) + 1;
    if (event.user_id === null) {
      nullUserActionCounts[event.action] = (nullUserActionCounts[event.action] ?? 0) + 1;
      continue;
    }
    identifiedActionCounts[event.action] = (identifiedActionCounts[event.action] ?? 0) + 1;
    identifiedStatusCounts[event.status] += 1;
    identifiedCategoryCounts[category] += 1;
    const current = byUser.get(event.user_id) ?? { count: 0, activeDays: new Set(), first: timestamp, last: timestamp };
    current.count += 1;
    current.activeDays.add(day);
    current.first = Math.min(current.first, timestamp);
    current.last = Math.max(current.last, timestamp);
    byUser.set(event.user_id, current);
  }

  const rankedUsers = [...byUser.entries()].sort((a, b) => b[1].count - a[1].count);
  const subjectLabel = new Map(rankedUsers.map(([userId], index) => [userId, `U${index + 1}`]));
  const firstCalendarDay = Date.parse(`${iso(data[0].timestamp).slice(0, 10)}T00:00:00.000Z`);
  const lastCalendarDay = Date.parse(`${iso(data.at(-1).timestamp).slice(0, 10)}T00:00:00.000Z`);
  return {
    eventCount: data.length,
    eventsWithUserId: data.length - data.filter(({ event }) => event.user_id === null).length,
    eventsWithoutUserId: data.filter(({ event }) => event.user_id === null).length,
    pseudonymousUserCount: byUser.size,
    userDistribution: rankedUsers.map(([userId, summary], index) => ({
      subject: `U${index + 1}`,
      eventCount: summary.count,
      activeUtcDays: summary.activeDays.size,
      firstSeenUtc: iso(summary.first),
      lastSeenUtc: iso(summary.last),
    })),
    pseudonymLabels: subjectLabel,
    actionCounts,
    identifiedActionCounts,
    statusCounts,
    identifiedStatusCounts,
    categoryCounts,
    identifiedCategoryCounts,
    nullUserActionCounts,
    dailyCounts,
    activeUtcDayCount: Object.keys(dailyCounts).length,
    calendarUtcDayCount: Math.floor((lastCalendarDay - firstCalendarDay) / DAY_MS) + 1,
    utcDaysWithoutEvents: Math.floor((lastCalendarDay - firstCalendarDay) / DAY_MS) + 1 - Object.keys(dailyCounts).length,
    exactDuplicateRows: duplicateRows,
    firstEventUtc: iso(data[0].timestamp),
    lastEventUtc: iso(data.at(-1).timestamp),
  };
}

function summarizePoints(points, labels) {
  return points.map((point) => ({
    subject: labels.get(point.user_id) ?? 'unmapped',
    evaluatedAtUtc: point.evaluated_at,
    baselineStartUtc: point.baseline_start,
    baselineEndUtc: point.baseline_end,
    currentStartUtc: point.current_start,
    currentEndUtc: point.current_end,
    baselineObservations: point.baselineObservations,
    currentObservations: point.currentObservations,
    status: point.status,
    divergence: point.divergence,
    baselineDistribution: point.smoothedBaseline,
    currentDistribution: point.smoothedCurrent,
  }));
}

function summarizeConfig(events, window, minimums, periods, earliestObservedAt, labels, replayJeffreysEvents, selectPoints, compare) {
  const replayPoints = [...replayJeffreysEvents(events, [window])];
  const eventTimesByUser = new Map();
  for (const event of events) {
    if (event.user_id === null) continue;
    const times = eventTimesByUser.get(event.user_id) ?? new Set();
    times.add(Date.parse(event.created_at));
    eventTimesByUser.set(event.user_id, times);
  }
  const calibration = selectPoints(replayPoints, periods.calibration, earliestObservedAt, eventTimesByUser);
  const holdout = selectPoints(replayPoints, periods.holdout, earliestObservedAt, eventTimesByUser);
  const thresholds = compare(calibration.points, holdout.points, [0.95, 0.99]);
  const counts = (selection) => ({
    nonOverlappingFullWindows: selection.points.length,
    sufficientWindows: selection.points.filter((point) => point.status === 'sufficient_data').length,
    insufficientWindows: selection.points.filter((point) => point.status === 'insufficient_data').length,
    excludedOutsidePeriod: selection.excludedOutsidePeriod,
    excludedIncompleteBaseline: selection.excludedIncompleteBaseline,
    excludedOverlappingWindow: selection.excludedOverlappingWindow,
    excludedSharedBoundaryEvent: selection.excludedSharedBoundaryEvent,
  });
  return {
    configuration: { ...window, label: minimums.label, exploratory: minimums.exploratory },
    calibration: {
      ...counts(calibration),
      scoredWindows: summarizePoints(calibration.points.filter((point) => point.status === 'sufficient_data'), labels),
    },
    holdout: {
      ...counts(holdout),
      scoredWindows: summarizePoints(holdout.points.filter((point) => point.status === 'sufficient_data'), labels),
    },
    calibrationThresholdCandidates: thresholds,
  };
}

async function main() {
  const args = process.argv.slice(2);
  const inputIndex = args.indexOf('--input');
  const outputIndex = args.indexOf('--output');
  const inputPath = inputIndex >= 0 ? args[inputIndex + 1] : null;
  const outputPath = outputIndex >= 0 ? args[outputIndex + 1] : REPORT_PATH;
  if (!inputPath || (outputIndex >= 0 && !outputPath)) {
    throw new Error('Usage: node server/scripts/jeffreys-historical-calibration.mjs --input <anonymized-events.json> [--output <report.json>]');
  }
  const [{ replayJeffreysEvents }, { selectNonOverlappingReplayPoints, compareCalibrationWithHoldout }] = await Promise.all([
    import('../dist/jeffreysReplay.js'), import('../dist/jeffreysCalibration.js'),
  ]);
  const parsed = JSON.parse(await readFile(resolve(inputPath), 'utf8'));
  const { data, duplicateRows } = validateEvents(parsed);
  data.sort((a, b) => a.timestamp - b.timestamp);
  const events = data.map(({ event }) => event);
  const quality = buildQualitySummary(data, duplicateRows);
  const labels = quality.pseudonymLabels;
  const observedStart = Date.parse(quality.firstEventUtc);
  const observedEnd = Date.parse(quality.lastEventUtc);
  const calibrationStart = observedStart + BASELINE_DAYS * DAY_MS;
  const calibrationEnd = calibrationStart + Math.floor((observedEnd - calibrationStart) / 2);
  const holdoutEnd = observedEnd + DAY_MS;
  const periods = {
    calibration: { startInclusive: iso(calibrationStart), endExclusive: iso(calibrationEnd) },
    holdout: { startInclusive: iso(calibrationEnd), endExclusive: iso(holdoutEnd) },
  };
  const configurations = [
    ...STANDARD_MINIMUMS.map((minimums) => ({ ...minimums, exploratory: false })),
    { ...EXPLORATORY_MINIMUMS, exploratory: true },
  ].map((minimums) => summarizeConfig(events, {
      baselineDays: BASELINE_DAYS,
      currentWindowHours: CURRENT_WINDOW_HOURS,
      evaluationStepHours: EVALUATION_STEP_HOURS,
      alpha: ALPHA,
      minimumBaselineObservations: minimums.minimumBaselineObservations,
      minimumCurrentObservations: minimums.minimumCurrentObservations,
    }, minimums, periods, quality.firstEventUtc, labels, replayJeffreysEvents, selectNonOverlappingReplayPoints, compareCalibrationWithHoldout));

  const report = {
    generatedAt: new Date().toISOString(),
    dataSource: 'provided_anonymized_json_only',
    sourceFile: 'jeffreys-events.json',
    databaseAccessed: false,
    productionDataRequested: false,
    quality: {
      ...quality,
      pseudonymLabels: undefined,
      sourceQueryCompleteness: 'not independently verified from this JSON; the export query manifest was not supplied',
      userIdNullEventsExcludedFromPersonalScoring: true,
      unknownActionsRemainInOtherCategory: true,
    },
    methodology: {
      formula: 'J(P,Q) = sum_i (p_i-q_i) * ln(p_i/q_i)',
      alpha: ALPHA,
      baselineDays: BASELINE_DAYS,
      currentWindowHours: CURRENT_WINDOW_HOURS,
      evaluationStepHours: EVALUATION_STEP_HOURS,
      currentWindowsNonOverlappingByDuration: true,
      split: periods,
      calibrationThresholdsDerivedOnlyFromCalibration: true,
      holdoutUsedOnlyForIndependentComparison: true,
      candidateQuantiles: [0.95, 0.99],
      exploratoryMinimumsAreNotOperational: true,
      thresholdDecision: 'No operational threshold selected: the calibration sample is too small and events are not labelled as known-normal.',
    },
    configurations,
    limitations: [
      'The observed file spans fewer than seven active UTC dates and contains only five pseudonymous users.',
      'A single user contributes most identified events; score windows from that user are clustered, not independent observations.',
      'No benign/attack ground-truth labels are available, so holdout exceedance is not a false-positive rate or proof of attack.',
      'The file does not include an export manifest; completeness against the source query cannot be independently established.',
      'No events without user_id are included in per-user replay.',
    ],
  };
  const output = resolve(outputPath);
  await writeFile(output, `${JSON.stringify(report, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
  console.log(JSON.stringify({
    reportWritten: true,
    eventCount: quality.eventCount,
    pseudonymousUsers: quality.pseudonymousUserCount,
    eventsWithoutUserId: quality.eventsWithoutUserId,
    calibrationStartUtc: periods.calibration.startInclusive,
    holdoutStartUtc: periods.holdout.startInclusive,
    reportPath: output,
    noDatabaseAccess: true,
  }));
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : 'Historical calibration replay failed.');
  process.exitCode = 1;
});
