// Pull forward mode — shared pure helpers used by both storage adapters and the server.
//
// The mode is workspace-scoped. When enabled it creates one locked mode goal and one locked
// nightly standing task. The nightly scan finds fully-unblocked work scheduled for later and
// (from M1) moves only next_check_at to now. It never changes needs_by, target_date, state,
// acceptance, or owner (idle pickup may claim an unowned task).

import {
  TERMINAL_STATES,
  parseJson,
} from './core.mjs';

export const PULL_FORWARD_ACTOR = 'system:pull-forward';
// Slava 2026-12-31: a task always needs an owner; the locked scan task is owned by the
// default agent (jess) so the board has no ownerless open task.
export const PULL_FORWARD_SCAN_OWNER_AGENT = (process.env.TENON_DEFAULT_AGENT || 'jess').trim() || 'jess';
export const PULL_FORWARD_MODE_GOAL_KIND = 'mode';
export const PULL_FORWARD_MODE_GOAL_SYSTEM_KEY = 'pull_forward';
export const PULL_FORWARD_SCAN_SYSTEM_KEY = 'pull_forward_scan';
export const PULL_FORWARD_GOAL_TITLE = 'Pull forward mode';
export const PULL_FORWARD_GOAL_OUTCOME =
  'Unblocked work starts as early as it can, not when it was first scheduled.';
export const PULL_FORWARD_SCAN_TITLE = 'Nightly pull-forward scan';
// The only fields an API/store caller may change on the active mode goal: its
// card (status note + next steps). Everything structural stays locked.
export const PULL_FORWARD_GOAL_CARD_FIELDS = Object.freeze(['status_note', 'next_steps']);
export function isModeGoalCardEditable(goal) {
  return Boolean(goal && isModeGoal(goal) && goal.state === 'active');
}
export const PULL_FORWARD_SCAN_ACCEPTANCE = 'Run record written for every scan.';

// 03:00 UTC (v1 fallback; Tenon has no per-workspace timezone yet).
export const PULL_FORWARD_SCAN_HOUR_UTC = 3;
export const PULL_FORWARD_MIN_LEAD_MS = 4 * 60 * 60 * 1000;
export const PULL_FORWARD_NIGHTLY_CAP = 15;
export const PULL_FORWARD_IDLE_CAP = 1;
export const PULL_FORWARD_DAILY_CAP = 30;
export const PULL_FORWARD_MAX_CANDIDATES_PER_CHECKIN = 3;
export const PULL_FORWARD_SCAN_MAX_ATTEMPTS = 3;
export const PULL_FORWARD_SCAN_RETRY_MS = 60 * 60 * 1000;

export const PULL_FORWARD_SKIP_REASONS = [
  'goal_paused',
  'goal_terminal',
  'blocked_on_slava',
  'waiting_on_condition',
  'open_item',
  'ancestor_blocked',
  'has_open_children',
  'due_or_soon',
  'system_task',
  'other_agent',
];

export function isModeGoal(goal) {
  return Boolean(goal && (
    goal.kind === PULL_FORWARD_MODE_GOAL_KIND
    || goal.system_key === PULL_FORWARD_MODE_GOAL_SYSTEM_KEY
  ));
}

export function isSystemTask(task) {
  return Boolean(task && (task.locked || task.recurring || task.system_key));
}

export function isCountableGoal(goal) {
  return Boolean(goal) && !isModeGoal(goal);
}

export function isCountableTask(task) {
  return Boolean(task) && !isSystemTask(task);
}

export function nextScanAt(now = new Date().toISOString()) {
  const d = new Date(now);
  if (!Number.isFinite(d.getTime())) throw new Error('invalid timestamp');
  const next = new Date(Date.UTC(
    d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(),
    PULL_FORWARD_SCAN_HOUR_UTC, 0, 0, 0,
  ));
  if (next.getTime() <= d.getTime()) next.setUTCDate(next.getUTCDate() + 1);
  return next.toISOString();
}

// Most recent 03:00 UTC that is <= now (today's if now is past 03:00, otherwise yesterday's).
export function scheduledScanAt(now = new Date().toISOString()) {
  const d = new Date(now);
  if (!Number.isFinite(d.getTime())) throw new Error('invalid timestamp');
  const scheduled = new Date(Date.UTC(
    d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(),
    PULL_FORWARD_SCAN_HOUR_UTC, 0, 0, 0,
  ));
  if (scheduled.getTime() > d.getTime()) scheduled.setUTCDate(scheduled.getUTCDate() - 1);
  return scheduled.toISOString();
}

// Compute the next failed-scan attempt from run history (newest first or unsorted).
// A successful run or a run that already escalated ends the current failure streak.
export function nextScanFailureState(runs = [], { now = new Date().toISOString() } = {}) {
  const sorted = [...(runs || [])].filter(Boolean).sort((a, b) => {
    const as = String(a.started_at || a.created_at || '');
    const bs = String(b.started_at || b.created_at || '');
    if (as !== bs) return bs.localeCompare(as);
    const ac = String(a.created_at || '');
    const bc = String(b.created_at || '');
    if (ac !== bc) return bc.localeCompare(ac);
    return String(b.id || '').localeCompare(String(a.id || ''));
  });
  let priorFailures = 0;
  let streakStart = now;
  for (const run of sorted) {
    const errors = Array.isArray(run.errors) ? run.errors : (parseJson(run.errors, []) || []);
    if (!Array.isArray(errors) || errors.length === 0) break;
    if (errors.some((entry) => entry && entry.escalated)) break;
    priorFailures += 1;
    streakStart = run.started_at || run.created_at || streakStart;
  }
  const attempt = priorFailures + 1;
  const escalated = attempt >= PULL_FORWARD_SCAN_MAX_ATTEMPTS;
  const nowMs = Date.parse(now);
  const retryAt = escalated
    ? nextScanAt(now)
    : new Date((Number.isFinite(nowMs) ? nowMs : Date.now()) + PULL_FORWARD_SCAN_RETRY_MS).toISOString();
  return { attempt, escalated, retry_at: retryAt, streak_start: streakStart };
}

export function scanFailureDedupeKey(modeGoalId, streakStart) {
  const scanDate = String(scheduledScanAt(streakStart)).slice(0, 10);
  // Include the streak start so a new failure streak on the same scan date can
  // escalate even after the previous escalation item was answered or dropped.
  return `pull_forward_scan_failed:${modeGoalId}:${scanDate}:${streakStart}`;
}

// The workspace owner an error action item is addressed to. Workspaces in v1 have no
// dedicated assignee column, so prefer an explicit owner_agent/owner and fall back to
// the creator when it is a real actor, then the generic "owner" role.
export function workspaceOwnerOf(row) {
  for (const key of ['owner_agent', 'owner']) {
    const value = row && row[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  const createdBy = row && row.created_by;
  if (typeof createdBy === 'string' && createdBy.trim()) {
    const value = createdBy.trim();
    if (!['system', 'cli', 'migration', 'api', 'service'].includes(value.toLowerCase())) return value;
  }
  return 'owner';
}

// Lateness relative to today's 03:00 UTC scan. A run before 03:00 is early, not late.
export function lateByMinutes(now = new Date().toISOString()) {
  const d = new Date(now);
  if (!Number.isFinite(d.getTime())) return 0;
  const today = new Date(Date.UTC(
    d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(),
    PULL_FORWARD_SCAN_HOUR_UTC, 0, 0, 0,
  ));
  if (d.getTime() <= today.getTime()) return 0;
  return Math.floor((d.getTime() - today.getTime()) / 60000);
}

// Active agents = distinct non-empty owner_agent on non-terminal tasks plus distinct
// non-empty heartbeat source. System/service actors are not agents.
export function activeAgentsFrom({ tasks = [], heartbeats = [] } = {}) {
  const set = new Set();
  const nonAgents = new Set(['api', 'service', 'system', 'cli', 'owner']);
  const add = (raw) => {
    if (typeof raw !== 'string') return;
    const value = raw.trim();
    if (!value) return;
    if (value.startsWith('system:')) return;
    if (nonAgents.has(value.toLowerCase())) return;
    set.add(value);
  };
  for (const task of tasks || []) {
    if (!task || TERMINAL_STATES.has(task.state)) continue;
    add(task.owner_agent);
  }
  for (const hb of heartbeats || []) {
    if (!hb) continue;
    add(hb.source);
  }
  return [...set].sort();
}

// Returns null when eligible, otherwise the exact skip reason code.
export function evaluateTaskEligibility(task, ctx) {
  const {
    nowMs,
    goalsById,
    tasksById,
    openItemTaskIds,
    trigger = 'nightly',
    agent = null,
  } = ctx;
  const goalId = task.goal_id ?? null;
  let goal = null;
  if (goalId) {
    goal = goalsById.get(goalId) || null;
    if (!goal) return 'goal_terminal';
    if (goal.state === 'paused') return 'goal_paused';
    if (goal.state === 'done' || goal.state === 'dropped') return 'goal_terminal';
  }
  if (task.state === 'blocked_on_owner') return 'blocked_on_slava';
  if (task.state === 'waiting_on_condition') return 'waiting_on_condition';
  if (task.state !== 'scheduled') return 'terminal';
  if (openItemTaskIds && openItemTaskIds.has(task.id)) return 'open_item';

  let parent = task.parent_id ? tasksById.get(task.parent_id) : null;
  while (parent) {
    if (parent.state === 'blocked_on_owner' || parent.state === 'waiting_on_condition') {
      return 'ancestor_blocked';
    }
    parent = parent.parent_id ? tasksById.get(parent.parent_id) : null;
  }

  for (const other of tasksById.values()) {
    if (other && other.parent_id === task.id && !TERMINAL_STATES.has(other.state)) {
      return 'has_open_children';
    }
  }

  if (!task.next_check_at) return 'due_or_soon';
  const nextMs = Date.parse(task.next_check_at);
  if (!Number.isFinite(nextMs) || nextMs - nowMs < PULL_FORWARD_MIN_LEAD_MS) {
    return 'due_or_soon';
  }

  if (isSystemTask(task) || (goal && isModeGoal(goal))) return 'system_task';

  if (trigger === 'idle_checkin') {
    const owner = task.owner_agent || null;
    if (owner && owner !== agent) return 'other_agent';
  }
  return null;
}

export function comparePullForwardCandidates(a, b) {
  const an = a.next_check_at || '9999-12-31T23:59:59.999Z';
  const bn = b.next_check_at || '9999-12-31T23:59:59.999Z';
  if (an !== bn) return an < bn ? -1 : 1;
  const aHas = a.needs_by ? 0 : 1;
  const bHas = b.needs_by ? 0 : 1;
  if (aHas !== bHas) return aHas - bHas;
  if (a.needs_by && b.needs_by && a.needs_by !== b.needs_by) {
    return a.needs_by < b.needs_by ? -1 : 1;
  }
  const ac = a.created_at || '';
  const bc = b.created_at || '';
  if (ac !== bc) return ac < bc ? -1 : 1;
  return (a.id || '') < (b.id || '') ? -1 : (a.id || '') > (b.id || '') ? 1 : 0;
}

// Build the eligibility plan. Mode goal and its standing task are excluded from their own scan.
export function buildScanPlan({
  tasks = [],
  goals = [],
  openItemTaskIds = new Set(),
  nowMs,
  trigger = 'nightly',
  agent = null,
  modeGoalId = null,
}) {
  const goalsById = new Map((goals || []).map((g) => [g.id, g]));
  const tasksById = new Map((tasks || []).map((t) => [t.id, t]));
  const candidates = [];
  const skippedTasks = [];
  const skippedCounts = {};
  let tasksScanned = 0;

  for (const task of tasks || []) {
    if (!task) continue;
    if (task.id === modeGoalId) continue;
    if (task.system_key === PULL_FORWARD_SCAN_SYSTEM_KEY) continue;
    if (task.goal_id && task.goal_id === modeGoalId) continue;
    if (TERMINAL_STATES.has(task.state)) continue;
    tasksScanned += 1;
    const reason = evaluateTaskEligibility(task, {
      nowMs,
      goalsById,
      tasksById,
      openItemTaskIds,
      trigger,
      agent,
    });
    if (reason) {
      skippedTasks.push({ task_id: task.id, reason });
      skippedCounts[reason] = (skippedCounts[reason] || 0) + 1;
      continue;
    }
    const from = task.next_check_at;
    const nextMs = Date.parse(from);
    candidates.push({
      task_id: task.id,
      title: task.title,
      from,
      to: null,
      next_check_at: from,
      needs_by: task.needs_by ?? null,
      created_at: task.created_at ?? null,
      owner_agent: task.owner_agent ?? null,
      priority: task.priority ?? null,
      overdue: Boolean(task.needs_by && Date.parse(task.needs_by) < nowMs),
      lead_seconds: Math.max(0, Math.floor((nextMs - nowMs) / 1000)),
    });
  }
  candidates.sort(comparePullForwardCandidates);
  return {
    tasks_scanned: tasksScanned,
    candidates,
    skipped: skippedCounts,
    skipped_tasks: skippedTasks,
  };
}

// Goal-level slack report (report-only in v1; never moves target dates).
export function buildGoalReports({ goals = [], tasks = [], nowMs = Date.now() } = {}) {
  const reports = [];
  for (const goal of goals || []) {
    if (!goal || isModeGoal(goal)) continue;
    if (goal.state !== 'active') continue;
    if (!goal.target_date) continue;
    const openTasks = (tasks || []).filter((t) => (
      t && t.goal_id === goal.id && !TERMINAL_STATES.has(t.state) && !isSystemTask(t)
    ));
    if (openTasks.length === 0) {
      reports.push({
        goal_id: goal.id,
        title: goal.title,
        target_date: goal.target_date,
        report: 'ready_to_close',
        message: 'ready to close',
      });
      continue;
    }
    if (openTasks.every((t) => t.needs_by)) {
      const latestMs = openTasks.reduce((max, t) => Math.max(max, Date.parse(t.needs_by)), -Infinity);
      const targetMs = Date.parse(`${goal.target_date}T00:00:00.000Z`);
      if (Number.isFinite(latestMs) && Number.isFinite(targetMs)) {
        const slackDays = Math.floor((targetMs - latestMs) / 86400000);
        if (slackDays >= 7) {
          reports.push({
            goal_id: goal.id,
            title: goal.title,
            target_date: goal.target_date,
            latest_needs_by: new Date(latestMs).toISOString(),
            slack_days: slackDays,
            report: 'target_can_move_earlier',
            message: `target can move earlier by ${slackDays} days`,
          });
        }
      }
    }
  }
  return reports;
}

export function applyMoveCaps(candidates, { cap, dailyRemaining, highPriorityBypass = false }) {
  const list = Array.isArray(candidates) ? candidates : [];
  const allowed = Math.max(0, Math.min(Number(cap) || 0, Number(dailyRemaining) || 0));
  if (!highPriorityBypass) {
    return {
      toMove: list.slice(0, allowed),
      deferred: list.slice(allowed),
    };
  }
  // High-priority candidates pass through regardless of the remaining nightly/daily
  // cap and do not consume normal slots. Normal candidates still stop at the cap.
  const toMove = [];
  const deferred = [];
  let normalMoved = 0;
  for (const candidate of list) {
    if (candidate && candidate.priority === 'high') {
      toMove.push(candidate);
    } else if (normalMoved < allowed) {
      toMove.push(candidate);
      normalMoved += 1;
    } else {
      deferred.push(candidate);
    }
  }
  return { toMove, deferred };
}

function entryUtcDay(entry, fallback) {
  const at = entry && entry.at ? entry.at : fallback;
  return String(at || '').slice(0, 10);
}

export function dailyMovesUsed(runs = [], now = new Date().toISOString()) {
  const day = String(now).slice(0, 10);
  let total = 0;
  for (const run of runs || []) {
    if (!run) continue;
    const started = run.started_at || run.created_at || '';
    const moved = Array.isArray(run.moved) ? run.moved : parseJson(run.moved, []);
    if (!Array.isArray(moved)) continue;
    // Attribute each entry to its own UTC day (fallback to the run start) so entries
    // appended to a run that started on another day still count against today's cap.
    for (const entry of moved) {
      if (entryUtcDay(entry, started) === day) total += 1;
    }
  }
  return total;
}

// Idle check-in candidate budget (moved + vetoed) for one agent in one UTC day.
// Counted across all idle_checkin runs so omitting or rotating run_id cannot reset it.
export function idleCheckinCandidatesUsed(runs = [], agent = null, now = new Date().toISOString()) {
  const day = String(now).slice(0, 10);
  const agentName = String(agent || '');
  const seenTasks = new Set();
  for (const run of runs || []) {
    if (!run) continue;
    if (run.trigger !== 'idle_checkin') continue;
    if (String(run.agent || '') !== agentName) continue;
    const started = run.started_at || run.created_at || '';
    const moved = Array.isArray(run.moved) ? run.moved : parseJson(run.moved, []);
    const vetoes = Array.isArray(run.vetoes) ? run.vetoes : parseJson(run.vetoes, []);
    // A candidate is moved and then possibly vetoed in the same run; count each task once.
    for (const entry of [...(Array.isArray(moved) ? moved : []), ...(Array.isArray(vetoes) ? vetoes : [])]) {
      if (!entry || !entry.task_id) continue;
      if (entryUtcDay(entry, started) !== day) continue;
      seenTasks.add(String(entry.task_id));
    }
  }
  return seenTasks.size;
}

export const PULL_FORWARD_BRIEF_MAX = 160;

function truncateBriefPart(text, max) {
  const s = String(text ?? '');
  if (max <= 0) return '';
  if (s.length <= max) return s;
  if (max === 1) return '…';
  // Cut on a code-point boundary: never leave half of a surrogate pair behind.
  let cut = max - 1;
  const prev = s.charCodeAt(cut - 1);
  const next = s.charCodeAt(cut);
  if (prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) cut -= 1;
  return `${s.slice(0, cut).trimEnd()}…`;
}

export function briefLineForRun(run) {
  if (!run) return null;
  const moved = Array.isArray(run.moved) ? run.moved : parseJson(run.moved, []);
  if (!Array.isArray(moved) || moved.length === 0) return null;
  // Rows with neither title nor task_id are not real moves: they must not be
  // counted, otherwise the line claims tasks and a "+N more" tail that do not exist.
  const entries = moved.filter((m) => m && (m.title || m.task_id));
  if (entries.length === 0) return null;
  const titles = entries.map((m) => String(m.title || m.task_id));
  const n = entries.length;
  const count = `${n} task${n === 1 ? '' : 's'}`;
  if (n <= 2) {
    const prefix = `Pull forward: started ${count} early (`;
    const suffix = ').';
    const full = `${prefix}${titles.join(', ')}${suffix}`;
    if (full.length <= PULL_FORWARD_BRIEF_MAX) return full;
    const budget = PULL_FORWARD_BRIEF_MAX - prefix.length - suffix.length;
    return `${prefix}${truncateBriefPart(titles.join(', '), budget)}${suffix}`;
  }
  const prefix = `Pull forward: started ${count} early — `;
  const suffix = `, +${n - 2} more.`;
  const budget = PULL_FORWARD_BRIEF_MAX - prefix.length - suffix.length;
  let examples = '';
  if (budget > 0 && titles.length) {
    const sep = ', ';
    const picked = titles.slice(0, 2);
    const joined = picked.join(sep);
    if (joined.length <= budget) {
      examples = joined;
    } else if (picked.length === 2 && budget >= sep.length + 2) {
      const avail = budget - sep.length;
      const firstBudget = Math.max(1, Math.floor(avail / 2));
      const secondBudget = Math.max(1, avail - firstBudget);
      examples = `${truncateBriefPart(picked[0], firstBudget)}${sep}${truncateBriefPart(picked[1], secondBudget)}`;
    } else {
      examples = truncateBriefPart(joined, budget);
    }
  }
  return `${prefix}${examples}${suffix}`;
}

export function pullForwardRunOut(row) {
  if (!row) return null;
  return {
    id: row.id,
    workspace_id: row.workspace_id,
    run_id: row.run_id,
    mode_goal_id: row.mode_goal_id ?? null,
    trigger: row.trigger,
    agent: row.agent ?? null,
    mode: row.mode ?? 'auto',
    started_at: row.started_at,
    ended_at: row.ended_at ?? null,
    tasks_scanned: Number(row.tasks_scanned || 0),
    eligible_count: Number(row.eligible_count || 0),
    moved: parseJson(row.moved, []) || [],
    skipped: parseJson(row.skipped, {}) || {},
    deferred_cap: parseJson(row.deferred_cap, []) || [],
    errors: parseJson(row.errors, []) || [],
    late_by_minutes: Number(row.late_by_minutes || 0),
    created_at: row.created_at,
    eligible: parseJson(row.eligible, []) || [],
    skipped_tasks: parseJson(row.skipped_tasks, []) || [],
    goal_reports: parseJson(row.goal_reports, []) || [],
    vetoes: parseJson(row.vetoes, []) || [],
  };
}

// Metrics are computed from run history and task transition events.
export function computePullForwardMetrics({ runs = [], taskEvents = [], tasks = [], nowMs = Date.now() } = {}) {
  const parsedRuns = (runs || []).map((r) => ({
    ...r,
    moved: Array.isArray(r.moved) ? r.moved : (parseJson(r.moved, []) || []),
    vetoes: Array.isArray(r.vetoes) ? r.vetoes : (parseJson(r.vetoes, []) || []),
    goal_reports: Array.isArray(r.goal_reports) ? r.goal_reports : (parseJson(r.goal_reports, []) || []),
  }));
  let movedTotal = 0;
  let leadSeconds = 0;
  const movesByTask = new Map();
  const moves = [];
  for (const run of parsedRuns) {
    for (const m of run.moved || []) {
      movedTotal += 1;
      const lead = Number(m.lead_seconds);
      if (Number.isFinite(lead)) leadSeconds += lead;
      const at = m.at || run.started_at || run.created_at;
      const entry = { ...m, at, run_id: run.run_id };
      moves.push(entry);
      if (!movesByTask.has(m.task_id)) movesByTask.set(m.task_id, []);
      movesByTask.get(m.task_id).push(entry);
    }
  }

  const transitions = (taskEvents || []).filter((e) => e && e.type === 'task_transitioned');
  const blockedTimesByTask = new Map();
  for (const ev of transitions) {
    const data = parseJson(ev.data, null) || {};
    if (data.to !== 'blocked_on_owner' && data.to !== 'blocked_on_slava') continue;
    const at = Date.parse(ev.created_at);
    if (!Number.isFinite(at)) continue;
    if (!blockedTimesByTask.has(ev.task_id)) blockedTimesByTask.set(ev.task_id, []);
    blockedTimesByTask.get(ev.task_id).push(at);
  }
  let bounced = 0;
  for (const m of moves) {
    const movedAt = Date.parse(m.at);
    const times = blockedTimesByTask.get(m.task_id) || [];
    if (Number.isFinite(movedAt) && times.some((t) => t >= movedAt && t <= movedAt + 24 * 3600 * 1000)) {
      bounced += 1;
    }
  }

  let repeatedTasks = 0;
  for (const list of movesByTask.values()) {
    const times = list.map((m) => Date.parse(m.at)).filter(Number.isFinite).sort((a, b) => a - b);
    let repeated = false;
    for (let i = 1; i < times.length; i += 1) {
      if (times[i] - times[i - 1] < 7 * 24 * 3600 * 1000) { repeated = true; break; }
    }
    if (repeated) repeatedTasks += 1;
  }

  const openTasks = (tasks || []).filter((t) => t && !TERMINAL_STATES.has(t.state) && !isSystemTask(t));
  const lastRun = [...parsedRuns].sort((a, b) => String(b.started_at || '').localeCompare(String(a.started_at || '')))[0] || null;
  const idleCheckins = parsedRuns.filter((r) => r.trigger === 'idle_checkin').length;
  const uniqueMoved = movesByTask.size;
  return {
    moved_total: movedTotal,
    lead_time_recovered_seconds: leadSeconds,
    bounce_rate: movedTotal > 0 ? Number((bounced / movedTotal).toFixed(4)) : 0,
    bounced_count: bounced,
    repeat_pull_rate: uniqueMoved > 0 ? Number((repeatedTasks / uniqueMoved).toFixed(4)) : 0,
    repeated_task_count: repeatedTasks,
    queue_size: openTasks.length,
    idle_checkins: idleCheckins,
    goals_with_slack: lastRun ? (lastRun.goal_reports || []).length : 0,
    runs: parsedRuns.length,
    computed_at: new Date(nowMs).toISOString(),
  };
}
