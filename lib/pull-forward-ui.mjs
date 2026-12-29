// Pure formatting and derivation helpers for the Pull forward mode UI.
// Server rendering and route tests share these so the copy stays exact.
// Mode-goal and system-task predicates come from the backend helper module so
// both sides use one definition.

import { isModeGoal, isSystemTask } from './pull-forward.mjs';

export { isModeGoal, isSystemTask };

export const PF_SWITCH_LABEL = 'Enable Pull forward mode (experimental)';
export const PF_BLAST_RADIUS = 'Creates a locked goal and a nightly scan. May start unblocked tasks earlier than scheduled, up to 5 a night, 1 per idle check-in. Never changes deadlines or blocked tasks.';
export const PF_DISABLE_CONFIRM = 'Stops the nightly scan and archives the locked goal. History stays.';
export const PF_GOAL_TITLE = 'Pull forward mode';
export const PF_GOAL_OUTCOME = 'Unblocked work starts as early as it can, not when it was first scheduled.';
export const PF_SCAN_TIME = '03:00';
export const PF_PINNED_PREFIX = `Pull forward · nightly at ${PF_SCAN_TIME}`;

const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function isLockedGoal(goal) {
  if (!goal) return false;
  return goal.locked === true || isModeGoal(goal);
}

function parseMaybeJson(value, fallback) {
  if (value === null || value === undefined) return fallback;
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return parsed === null || parsed === undefined ? fallback : parsed;
    } catch {
      return fallback;
    }
  }
  return value;
}

function moveList(value) {
  const parsed = parseMaybeJson(value, []);
  return Array.isArray(parsed) ? parsed.filter((item) => item && typeof item === 'object') : [];
}

export function movedList(run) {
  if (!run || typeof run !== 'object') return [];
  return moveList(run.moved);
}

export function startedEarlyCount(run) {
  return movedList(run).length;
}

export function lastScanText(run) {
  if (!run) return 'last scan: not yet';
  const n = startedEarlyCount(run);
  return `last scan: ${n} ${n === 1 ? 'task' : 'tasks'} started early`;
}

export function pinnedSummary(run) {
  return `${PF_PINNED_PREFIX} · ${lastScanText(run)}`;
}

export function runTriggerLabel(trigger) {
  return trigger === 'idle_checkin' ? 'idle check-in' : 'nightly';
}

export function formatDayShort(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return `${MONTHS_SHORT[d.getUTCMonth()]} ${d.getUTCDate()}`;
}

export function formatClock(iso) {
  if (!iso) return PF_SCAN_TIME;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return PF_SCAN_TIME;
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

export function formatRunWhen(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `${MONTHS_SHORT[d.getUTCMonth()]} ${d.getUTCDate()}, ${hh}:${mm}`;
}

export function runSummaryLabel(run) {
  if (!run) return 'No runs yet';
  const n = startedEarlyCount(run);
  const when = formatRunWhen(run.started_at || run.created_at);
  return `${when} · ${runTriggerLabel(run.trigger)} · ${n} ${n === 1 ? 'task' : 'tasks'} started early`;
}

// Task history label from the spec: "Pulled forward by Pull forward mode at 03:00,
// was Mar 4, now Mar 2". Accepts a pulled_forward event or a moved entry.
export function pulledForwardEventLabel(move) {
  if (!move) return '';
  const data = move.data && typeof move.data === 'object' ? move.data : move;
  const at = formatClock(data.at || move.at || move.created_at || move.to || move.to_next_check_at);
  const from = formatDayShort(data.from || data.from_next_check_at);
  const to = formatDayShort(data.to || data.to_next_check_at);
  return `Pulled forward by Pull forward mode at ${at}, was ${from}, now ${to}`;
}

export function leadTimeSeconds(moves = []) {
  let total = 0;
  for (const move of moves || []) {
    const from = Date.parse(move.from || move.from_next_check_at || '');
    const to = Date.parse(move.to || move.to_next_check_at || '');
    if (!Number.isNaN(from) && !Number.isNaN(to)) total += Math.max(0, Math.floor((from - to) / 1000));
  }
  return total;
}

export function formatDurationCompact(seconds) {
  const s = Math.max(0, Math.floor(Number(seconds) || 0));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 ? `${h}h ${m % 60}m` : `${h}h`;
  const d = Math.floor(h / 24);
  return h % 24 ? `${d}d ${h % 24}h` : `${d}d`;
}

export function formatPercent(rate) {
  const n = Number(rate);
  if (!Number.isFinite(n)) return '—';
  const pct = n <= 1 ? n * 100 : n;
  return `${Math.round(pct)}%`;
}

function normalizeMetrics(metrics) {
  const tasksMoved = Number(metrics.tasks_moved ?? metrics.tasksMoved ?? metrics.moved_total ?? 0) || 0;
  const lead = Number(metrics.lead_time_seconds ?? metrics.leadTimeSeconds ?? metrics.lead_time_recovered_seconds ?? 0) || 0;
  const bounceRaw = Number(metrics.bounce_rate ?? metrics.bounceRate ?? 0);
  const bounceRate = Number.isFinite(bounceRaw) ? (bounceRaw > 1 ? bounceRaw / 100 : bounceRaw) : 0;
  const goalsWithSlack = Number(metrics.goals_with_slack ?? metrics.goalsWithSlack ?? 0) || 0;
  return {
    tasks_moved: tasksMoved,
    lead_time_seconds: lead,
    bounce_rate: bounceRate,
    goals_with_slack: goalsWithSlack,
  };
}

// M2 metrics. Prefer a metrics object supplied by the service; otherwise derive
// what the run records already carry (moved list, slack reports).
export function computeMetrics(runs = [], metrics = null, { now = Date.now(), days = 7 } = {}) {
  if (metrics && typeof metrics === 'object') return normalizeMetrics(metrics);
  const since = now - days * 24 * 60 * 60 * 1000;
  let tasksMoved = 0;
  let lead = 0;
  let bounced = 0;
  const goalsWithSlack = new Set();
  for (const run of runs || []) {
    const at = Date.parse(run.started_at || run.created_at || '');
    if (!Number.isNaN(at) && at < since) continue;
    const moves = movedList(run);
    tasksMoved += moves.length;
    lead += leadTimeSeconds(moves);
    for (const move of moves) {
      if (move.bounced === true || move.bounce === true || move.outcome === 'bounced') bounced += 1;
    }
    const reports = run.goal_reports || run.slack_reports || run.goals_with_slack;
    if (Array.isArray(reports)) {
      for (const report of reports) {
        const gid = report && (report.goal_id || report.id || report.goal);
        if (gid) goalsWithSlack.add(String(gid));
      }
    }
  }
  return {
    tasks_moved: tasksMoved,
    lead_time_seconds: lead,
    bounce_rate: tasksMoved ? bounced / tasksMoved : 0,
    goals_with_slack: goalsWithSlack.size,
  };
}

// Latest goal-level report per goal across runs (newest run first). Report-only:
// the UI never edits a target date from these.
export function goalReportsForRuns(runs = []) {
  const byGoal = new Map();
  for (const run of runs || []) {
    if (!run || typeof run !== 'object') continue;
    const reports = parseMaybeJson(run.goal_reports ?? run.slack_reports, []);
    if (!Array.isArray(reports)) continue;
    for (const report of reports) {
      if (!report || typeof report !== 'object') continue;
      const goalId = report.goal_id || report.id || report.goal;
      if (!goalId || byGoal.has(String(goalId))) continue;
      let message = typeof report.message === 'string' ? report.message : '';
      if (!message && report.report === 'ready_to_close') message = 'ready to close';
      if (!message && report.slack_days !== undefined && report.slack_days !== null) {
        message = `target can move earlier by ${report.slack_days} days`;
      }
      byGoal.set(String(goalId), {
        ...report,
        goal_id: goalId,
        message: message || String(report.report || ''),
        run_id: run.run_id || run.id || null,
        at: run.started_at || run.created_at || null,
      });
    }
  }
  return [...byGoal.values()];
}
