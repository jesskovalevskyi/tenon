// Firestore storage adapter for Tenon (spec v2 §5).
//
// Data model: every tenant document lives under workspaces/{workspaceId}/...; lock documents
// enforce uniqueness (slugs, user_emails, invite_locks, action_item_locks, task_open_locks);
// workspaces/{wid}/state/summary is the denormalized read model and is updated in the same
// transaction as each mutation. Document IDs preserve existing task/goal/action-item ids.
//
// The client is injectable: production lazily loads @google-cloud/firestore (Admin SDK, ADC),
// tests pass an in-memory fake implementing the same surface.

import {
  HttpError,
  STATES,
  GOAL_STATES,
  DEFAULT_PRIORITY,
  PRIORITY_RANK,
  priorityOf,
  MISC_GOAL_TITLE,
  MISC_GOAL_OUTCOME,
  miscGoalId,
  TERMINAL_STATES,
  IN_PROGRESS_STATE_SET,
  TRANSITIONS,
  DEFAULT_WORKSPACE_ID,
  DEFAULT_WORKSPACE_SLUG,
  SUMMARY_QUEUE_CAP,
  SUMMARY_GOALS_CAP,
  MAX_SUBTASKS,
  nowIso,
  newId,
  inviteExpiresAt,
  inviteIsExpired,
  auditRetentionCutoff,
  auditRetentionExpiresAt,
  sha256Hex,
  parseJson,
  hasEvidence,
  derivedNextStepsText,
  deriveCandidateTasks,
  sortDerivedCandidateRows,
  actionItemOut,
  goalOut,
  taskOut,
  heartbeatStatusFromRow,
  emptyGoalCounts,
  emptySummaryCounts,
  adjustGoalCountsForTask,
  adjustGoalCountsForItem,
  adjustSummaryCountsForTask,
  adjustSummaryCountsForGoal,
  adjustSummaryCountsForItem,
  findMigrationConflicts,
  normalizeWorkspaceRename,
  selectDueTasks,
  selectDueStandingGoals,
  appendUniqueStrings,
  standingBrokenDedupeKey,
  standingCheckErrorsDedupeKey,
  standingBrokenTaskTitle,
  standingBrokenActionHeadline,
  standingBrokenActionQuestion,
  standingCheckErrorTaskTitle,
  standingCheckErrorActionHeadline,
  standingCheckErrorActionQuestion,
  STANDING_SYSTEM_ACTOR,
  STANDING_CHECK_ERROR_ESCALATE_AFTER,
} from './core.mjs';
import { MAX_ATTACHMENT_TOTAL_BYTES } from './attachments.mjs';
import {
  PULL_FORWARD_ACTOR,
  PULL_FORWARD_GOAL_TITLE,
  PULL_FORWARD_GOAL_OUTCOME,
  PULL_FORWARD_SCAN_TITLE,
  PULL_FORWARD_SCAN_ACCEPTANCE,
  PULL_FORWARD_MODE_GOAL_KIND,
  PULL_FORWARD_MODE_GOAL_SYSTEM_KEY,
  PULL_FORWARD_SCAN_SYSTEM_KEY,
  PULL_FORWARD_SCAN_OWNER_AGENT,
  PULL_FORWARD_NIGHTLY_CAP,
  PULL_FORWARD_DAILY_CAP,
  PULL_FORWARD_MAX_CANDIDATES_PER_CHECKIN,
  isModeGoal,
  isSystemTask,
  isCountableGoal,
  isCountableTask,
  activeAgentsFrom,
  buildScanPlan,
  buildGoalReports,
  applyMoveCaps,
  dailyMovesUsed,
  idleCheckinCandidatesUsed,
  nextScanAt,
  nextScanFailureState,
  scanFailureDedupeKey,
  workspaceOwnerOf,
  lateByMinutes,
  briefLineForRun,
  computePullForwardMetrics,
  PULL_FORWARD_GOAL_CARD_FIELDS,
  isModeGoalCardEditable,
} from './pull-forward.mjs';
import {
  computeExternalWorkspacesMetric,
  metricFields,
  metricIsStale,
  parseOwnerArrays,
  workspaceIsLive,
  EXTERNAL_WORKSPACES_METRIC_KEY,
  EXTERNAL_WORKSPACES_STALE_MS,
} from './external-workspaces.mjs';
import {
  computeActiveUsersMetric,
  activityWindow,
  validateActivityEvent,
  validateActivityBatch,
} from './activity-events.mjs';
import {
  MAX_FLOW_OUTPUT,
  executionFollowsCursor,
  parseDefinition,
  parseDesiredScheduleValue,
  parseLayoutValue,
  parseMetadataValue,
  sortExecutionsNewestFirst,
} from './flows-core.mjs';
import {
  normalizeScheduleRow,
  normalizeKpiRow,
  normalizeKpiSnapshotRow,
  normalizeReportRunRow,
} from './work-log.mjs';

const TS_FIELDS = new Set([
  'created_at', 'updated_at', 'next_check_at', 'timeout_at', 'needs_by', 'last_checked_at',
  'answered_at', 'deferred_until', 'ran_at', 'accepted_at', 'revoked_at', 'last_login_at',
  'last_seen_at', 'expires_at', 'used_at', 'applied_at', 'last_used_at', 'completed_at',
  'started_at', 'ended_at', 'delivered_mail_at', 'delivered_chat_at', 'failed_mail_at', 'failed_chat_at', 'enabled_at',
]);
const JSON_FIELDS = new Set([
  'condition', 'links', 'options', 'attachments', 'detail', 'data', 'goal_scope', 'channels',
  'narrative_json', 'pack_json', 'delivered_chat_ids',
  'moved', 'skipped', 'deferred_cap', 'errors', 'eligible', 'skipped_tasks', 'goal_reports', 'vetoes',
]);

const TASK_COLUMNS = [
  'id', 'title', 'outcome', 'acceptance', 'state', 'project', 'goal_id', 'owner_agent',
  'owner_user_id',
  'priority', 'next_check_at', 'condition', 'timeout_at', 'needs_by', 'last_checked_at', 'links',
  'parent_id', 'action_item_id', 'completed_at', 'recurring', 'system_key', 'locked',
  'created_by', 'created_at', 'updated_at', 'workspace_id',
];
const GOAL_COLUMNS = [
  'id', 'title', 'outcome', 'status_note', 'next_steps', 'context_ref', 'is_misc',
  'kind', 'system_key', 'locked', 'created_by', 'condition', 'cadence_days',
  'last_checked_at', 'last_result', 'last_check_note',
  'last_check_error', 'last_check_error_at', 'consecutive_check_errors',
  'broken_task_id', 'broken_action_item_id',
  'state', 'owner_agent', 'target_date', 'priority',
  'metric_key', 'metric_label', 'metric_target', 'metric_reached_at',
  'counts', 'created_at', 'updated_at', 'workspace_id',
];
const ITEM_COLUMNS = [
  'id', 'task_id', 'goal_id', 'headline', 'question', 'context', 'options', 'kind', 'recommendation',
  'needs_by', 'if_missed', 'amount', 'links', 'attachments', 'dedupe_key', 'status', 'answer', 'answer_option',
  'answer_note', 'answered_at', 'answered_by', 'assignee_user_id', 'deferred_until', 'drop_reason', 'queue_task_id',
  'source', 'created_by', 'created_at', 'updated_at', 'workspace_id',
];
const EVENT_COLUMNS = ['id', 'task_id', 'action_item_id', 'goal_id', 'type', 'actor', 'data', 'created_at', 'workspace_id', 'legacy_id'];
const HEARTBEAT_COLUMNS = ['id', 'ran_at', 'tasks_checked', 'transitions', 'items_created', 'pulled_forward', 'errors', 'detail', 'note', 'source', 'workspace_id'];
const RUN_COLUMNS = [
  'id', 'workspace_id', 'run_id', 'mode_goal_id', 'trigger', 'agent', 'mode', 'started_at', 'ended_at',
  'tasks_scanned', 'eligible_count', 'moved', 'skipped', 'deferred_cap', 'errors',
  'late_by_minutes', 'created_at', 'eligible', 'skipped_tasks', 'goal_reports', 'vetoes',
];
const REPORT_SCHEDULE_COLUMNS = [
  'id', 'workspace_id', 'enabled', 'cadence', 'send_time', 'timezone', 'goal_scope', 'channels',
  'enabled_at', 'created_at', 'updated_at',
];
const GOAL_KPI_COLUMNS = [
  'id', 'workspace_id', 'goal_id', 'name', 'unit', 'direction', 'baseline', 'target', 'current',
  'current_as_of', 'source', 'source_url', 'updated_by', 'created_at', 'updated_at',
];
const GOAL_KPI_SNAPSHOT_COLUMNS = [
  'id', 'workspace_id', 'goal_id', 'kpi_id', 'value', 'as_of', 'source', 'recorded_by', 'recorded_at',
];
const REPORT_RUN_COLUMNS = [
  'id', 'workspace_id', 'schedule_id', 'period_start', 'period_end', 'cadence', 'timezone',
  'goal_scope', 'channels', 'status', 'force', 'first_report', 'quiet', 'fallback',
  'narrative_json', 'pack_json', 'data_pack_hash', 'body_md', 'body_html',
  'delivered_mail_at', 'delivered_mail_id', 'delivered_chat_at', 'delivered_chat_id',
  'delivered_chat_ids', 'failed_mail_at', 'failed_chat_at', 'failed_channel',
  'delivery_attempts', 'error', 'fallback_reason', 'created_at', 'updated_at',
];

// Every collection under workspaces/{wid} that holds tenant data. state/summary is
// handled separately because it is a document, not a collection. Keep this list in
// sync with the paths/col helpers and docs/workspace-delete-runbook.md.
const WORKSPACE_DELETE_SUBCOLLECTIONS = [
  'goals', 'tasks', 'action_items', 'task_events', 'goal_events', 'heartbeats', 'pull_forward_runs',
  'flows', 'flow_versions', 'flow_schedules', 'flow_executions', 'flow_execution_steps',
  'flow_execution_locks', 'flow_schedule_locks',
  'report_schedules', 'goal_kpis', 'goal_kpi_snapshots', 'report_runs',
  'members', 'invites', 'invite_locks', 'action_item_locks', 'task_open_locks',
  'members', 'invites', 'invite_locks', 'action_item_locks', 'task_open_locks', 'metrics',
];

const COLUMNS = {
  task: TASK_COLUMNS,
  goal: GOAL_COLUMNS,
  item: ITEM_COLUMNS,
  event: EVENT_COLUMNS,
  heartbeat: HEARTBEAT_COLUMNS,
  run: RUN_COLUMNS,
  reportSchedule: REPORT_SCHEDULE_COLUMNS,
  goalKpi: GOAL_KPI_COLUMNS,
  goalKpiSnapshot: GOAL_KPI_SNAPSHOT_COLUMNS,
  reportRun: REPORT_RUN_COLUMNS,
};

let clientFactoryOverride = null;

// Test hook: register an in-memory client factory before importing server.mjs with
// TENON_STORE=firestore.
export function setFirestoreClientFactory(fn) {
  clientFactoryOverride = fn;
}

export const DEFAULT_FIRESTORE_DATABASE = '(default)';

// Named Firestore databases let staging and prod share a project without sharing data.
// TENON_FIRESTORE_DATABASE is optional; unset/blank means the default database.
export function resolveFirestoreDatabaseId(env = process.env) {
  const value = typeof env?.TENON_FIRESTORE_DATABASE === 'string'
    ? env.TENON_FIRESTORE_DATABASE.trim()
    : '';
  return value || DEFAULT_FIRESTORE_DATABASE;
}

export function buildFirestoreClientOptions({ projectId, databaseId = resolveFirestoreDatabaseId() } = {}) {
  return { projectId, databaseId };
}

function fromFsTimestamp(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'string') return v;
  if (typeof v === 'number') return new Date(v).toISOString();
  if (typeof v.toDate === 'function') return v.toDate().toISOString();
  if (v instanceof Date) return v.toISOString();
  return String(v);
}

function toFsDeep(client, value) {
  if (value === null || value === undefined) return value ?? null;
  if (Array.isArray(value)) return value.map((v) => toFsDeep(client, v));
  if (typeof value === 'object') {
    if (typeof value.toDate === 'function') return value;
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = toFsDeep(client, v);
    }
    return out;
  }
  return value;
}

function fromFsDeep(value) {
  if (value === null || value === undefined) return value ?? null;
  if (Array.isArray(value)) return value.map(fromFsDeep);
  if (typeof value === 'object') {
    if (typeof value.toDate === 'function') return value.toDate().toISOString();
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = fromFsDeep(v);
    return out;
  }
  return value;
}

// Real Firestore rejects `undefined` anywhere in document data. Adapter methods may be called
// directly (tests, CLI, scripts) with optional fields omitted, so coerce undefined to null.
function normalizeUndefined(value) {
  if (value === undefined) return null;
  if (Array.isArray(value)) return value.map(normalizeUndefined);
  if (value && typeof value === 'object') {
    if (typeof value.toDate === 'function' || value instanceof Date) return value;
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = normalizeUndefined(v);
    return out;
  }
  return value;
}

function rowToDoc(client, kind, row) {
  const out = {};
  for (const key of COLUMNS[kind]) {
    if (key === 'id') continue;
    if (!Object.prototype.hasOwnProperty.call(row, key)) continue;
    const v = row[key];
    // Goal `condition` is a plain sentence; task `condition` is JSON-encoded.
    if (JSON_FIELDS.has(key) && !(kind === 'goal' && key === 'condition')) {
      if (v === null || v === undefined) {
        out[key] = (key === 'links' || key === 'options') ? [] : null;
      } else if (typeof v === 'string') {
        // Rows normally hold JSON text, but migration exports and direct adapter calls
        // may pass an already-decoded string (notably a string task condition). Keep the
        // string rather than letting JSON.parse drop it to null.
        const fallback = (key === 'links' || key === 'options') ? [] : undefined;
        const parsed = parseJson(v, fallback);
        out[key] = normalizeUndefined(parsed === undefined ? v : parsed);
      } else {
        out[key] = normalizeUndefined(v);
      }
    } else if (TS_FIELDS.has(key)) {
      // Timestamps stay ISO-8601 UTC strings (spec §1.1), never Firestore Timestamp.
      out[key] = v === undefined ? null : v;
    } else {
      out[key] = normalizeUndefined(v);
    }
  }
  return out;
}

function docToRow(kind, id, data) {
  const row = {};
  for (const key of COLUMNS[kind]) row[key] = null;
  row.id = id;
  if (kind === 'task' || kind === 'item') {
    if (row.links === null) row.links = '[]';
  }
  if (kind === 'item') row.options = '[]';
  if (kind === 'item' && (row.attachments === null || row.attachments === undefined)) row.attachments = '[]';
  for (const [key, value] of Object.entries(data || {})) {
    if (key === 'id') continue;
    if (JSON_FIELDS.has(key) && !(kind === 'goal' && key === 'condition')) {
      // Firestore stores the decoded value; rows always hold JSON text (including a
      // JSON-encoded string task condition, so parseJson on read returns the string).
      row[key] = value === null || value === undefined ? null : JSON.stringify(value);
    } else if (TS_FIELDS.has(key)) {
      row[key] = fromFsTimestamp(value);
    } else {
      row[key] = value;
    }
  }
  if (kind === 'goal' && (row.counts === null || row.counts === undefined)) row.counts = emptyGoalCounts();
  if (kind === 'goal' && (row.consecutive_check_errors === null || row.consecutive_check_errors === undefined)) {
    row.consecutive_check_errors = 0;
  }
  if (kind === 'goal' || kind === 'task') row.priority = priorityOf(row.priority);
  if (kind === 'heartbeat' && (row.pulled_forward === null || row.pulled_forward === undefined)) row.pulled_forward = 0;
  return row;
}

function docToSummary(data) {
  const out = fromFsDeep(data);
  out.counts = { ...emptySummaryCounts(), ...(out.counts || {}) };
  // Accept summaries written before the spec field rename.
  if (out.counts.tasks === undefined && out.counts.tasks_total !== undefined) {
    out.counts.tasks = out.counts.tasks_total;
  }
  if (out.counts.goals === undefined && out.counts.goals_total !== undefined) {
    out.counts.goals = out.counts.goals_total;
  }
  delete out.counts.tasks_total;
  delete out.counts.goals_total;
  out.queue = Array.isArray(out.queue) ? out.queue : [];
  out.goals = Array.isArray(out.goals) ? out.goals : [];
  out.queue_overflow = Boolean(out.queue_overflow);
  out.goals_overflow = Boolean(out.goals_overflow);
  return out;
}

function summaryToDoc(client, summary) {
  const out = toFsDeep(client, summary);
  return out;
}

function summaryQueueEntry(itemRow, taskRow) {
  const entry = {
    ...itemRow,
    options: parseJson(itemRow.options, []),
    links: parseJson(itemRow.links, []),
    task_title: taskRow.title,
    project: taskRow.project,
    parent_id: taskRow.parent_id ?? null,
    owner_agent: taskRow.owner_agent,
    task_state: taskRow.state,
  };
  delete entry.workspace_id;
  return entry;
}

function sortQueueEntries(entries, nowMs = Date.now()) {
  return [...entries].sort((a, b) => {
    const aOver = a.needs_by && Date.parse(a.needs_by) < nowMs ? 0 : 1;
    const bOver = b.needs_by && Date.parse(b.needs_by) < nowMs ? 0 : 1;
    if (aOver !== bOver) return aOver - bOver;
    const aHas = a.needs_by ? 0 : 1;
    const bHas = b.needs_by ? 0 : 1;
    if (aHas !== bHas) return aHas - bHas;
    if (a.needs_by && b.needs_by && a.needs_by !== b.needs_by) return a.needs_by < b.needs_by ? -1 : 1;
    return a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0;
  });
}

function stateRank(state) {
  return { blocked_on_owner: 0, scheduled: 1, waiting_on_condition: 2 }[state] ?? 3;
}

function goalEntryFromRow(goalRow, derived, source) {
  const counts = goalRow.counts || emptyGoalCounts();
  return {
    id: goalRow.id,
    title: goalRow.title,
    outcome: goalRow.outcome,
    status_note: goalRow.status_note,
    next_steps: goalRow.next_steps ?? null,
    context_ref: goalRow.context_ref ?? null,
    is_misc: Boolean(goalRow.is_misc),
    kind: goalRow.kind ?? null,
    system_key: goalRow.system_key ?? null,
    locked: Boolean(goalRow.locked),
    created_by: goalRow.created_by ?? null,
    next_steps_effective: source === 'explicit' ? goalRow.next_steps : (source === 'derived' ? derived : null),
    next_steps_source: source,
    state: goalRow.state,
    owner_agent: goalRow.owner_agent,
    target_date: goalRow.target_date,
    kind: goalRow.kind || 'dated',
    condition: goalRow.condition ?? null,
    cadence_days: goalRow.cadence_days ?? null,
    last_checked_at: goalRow.last_checked_at ?? null,
    last_result: goalRow.last_result ?? null,
    last_check_note: goalRow.last_check_note ?? null,
    last_check_error: goalRow.last_check_error ?? null,
    last_check_error_at: goalRow.last_check_error_at ?? null,
    consecutive_check_errors: Number(goalRow.consecutive_check_errors || 0),
    broken_task_id: goalRow.broken_task_id ?? null,
    broken_action_item_id: goalRow.broken_action_item_id ?? null,
    metric_key: goalRow.metric_key ?? null,
    metric_label: goalRow.metric_label ?? null,
    metric_target: goalRow.metric_target === null || goalRow.metric_target === undefined
      ? null
      : Number(goalRow.metric_target),
    metric_reached_at: goalRow.metric_reached_at ?? null,
    priority: priorityOf(goalRow.priority),
    created_at: goalRow.created_at ?? null,
    counts,
    blocked_count: counts.items_open || 0,
    updated_at: goalRow.updated_at,
  };
}

function goalListSort(a, b) {
  const rank = (g) => (g.kind === 'mode' ? 0 : (g.is_misc ? 2 : 1));
  const am = rank(a);
  const bm = rank(b);
  if (am !== bm) return am - bm;
  const pr = (p) => PRIORITY_RANK[priorityOf(p)];
  if (pr(a.priority) !== pr(b.priority)) return pr(a.priority) - pr(b.priority);
  const aHas = a.target_date ? 0 : 1;
  const bHas = b.target_date ? 0 : 1;
  if (aHas !== bHas) return aHas - bHas;
  if (a.target_date && b.target_date && a.target_date !== b.target_date) {
    return a.target_date < b.target_date ? -1 : 1;
  }
  const ac = a.created_at || '';
  const bc = b.created_at || '';
  return ac < bc ? -1 : ac > bc ? 1 : 0;
}

function sortGoalEntries(entries) {
  return [...entries].sort(goalListSort);
}

function taskListSort(a, b) {
  const pr = (p) => PRIORITY_RANK[priorityOf(p)];
  if (pr(a.priority) !== pr(b.priority)) return pr(a.priority) - pr(b.priority);
  const aHas = a.needs_by ? 0 : 1;
  const bHas = b.needs_by ? 0 : 1;
  if (aHas !== bHas) return aHas - bHas;
  if (a.needs_by && b.needs_by && a.needs_by !== b.needs_by) {
    return a.needs_by < b.needs_by ? -1 : 1;
  }
  const ac = a.created_at || '';
  const bc = b.created_at || '';
  return ac < bc ? -1 : ac > bc ? 1 : 0;
}

function applyTaskDeltaToGoalCounts(counts, before, after) {
  let c = counts || emptyGoalCounts();
  if (before) c = adjustGoalCountsForTask({ ...c }, before, -1);
  if (after) c = adjustGoalCountsForTask({ ...c }, after, 1);
  return c;
}

function applyItemDeltaToGoalCounts(counts, before, after) {
  let c = counts || emptyGoalCounts();
  if (before) c = adjustGoalCountsForItem({ ...c }, before, -1);
  if (after) c = adjustGoalCountsForItem({ ...c }, after, 1);
  return c;
}

function isQueueEligible(item, task) {
  return Boolean(item && item.status === 'open' && task && task.state === 'blocked_on_owner');
}

function derivedCandidatesFor(taskRows) {
  return sortDerivedCandidateRows(deriveCandidateTasks(taskRows)).slice(0, 2);
}

export async function createFirestoreStore({
  projectId = null,
  databaseId = null,
  workspaceId = DEFAULT_WORKSPACE_ID,
  staleAfterMinutes = 30,
  client = null,
  resolveCacheTtlMs = 30_000,
  attachmentStorage = null,
} = {}) {
  const resolvedDatabaseId = databaseId || resolveFirestoreDatabaseId();
  if (!client) {
    if (clientFactoryOverride) {
      client = await clientFactoryOverride({ projectId, databaseId: resolvedDatabaseId });
    } else {
      if (!projectId) {
        throw new Error('TENON_FIRESTORE_PROJECT is required when TENON_STORE=firestore');
      }
      const mod = await import('@google-cloud/firestore');
      const db = new mod.Firestore(buildFirestoreClientOptions({ projectId, databaseId: resolvedDatabaseId }));
      client = {
        db, FieldValue: mod.FieldValue, Timestamp: mod.Timestamp, FieldFilter: mod.FieldFilter,
      };
    }
  }
  const db = client.db || client;
  const FieldValue = client.FieldValue || db.FieldValue;
  const Timestamp = client.Timestamp || db.Timestamp;
  const FieldFilter = client.FieldFilter || null;
  const fsClient = { db, FieldValue, Timestamp };

  const refFor = (path) => {
    const parts = path.split('/');
    const id = parts.pop();
    return db.collection(parts.join('/')).doc(id);
  };

  async function readDoc(tx, path) {
    const ref = refFor(path);
    const snap = tx ? await tx.get(ref) : await ref.get();
    if (!snap.exists) return null;
    return { id: snap.id, data: snap.data() };
  }

  async function queryDocs(tx, query) {
    const snap = tx ? await tx.get(query) : await query.get();
    return snap.docs.map((d) => ({ id: d.id, data: d.data(), ref: d.ref }));
  }

  const paths = {
    workspace: (wid) => `workspaces/${wid}`,
    member: (wid, uid) => `workspaces/${wid}/members/${uid}`,
    invite: (wid, iid) => `workspaces/${wid}/invites/${iid}`,
    inviteLock: (wid, emailHash) => `workspaces/${wid}/invite_locks/${emailHash}`,
    goal: (wid, id) => `workspaces/${wid}/goals/${id}`,
    task: (wid, id) => `workspaces/${wid}/tasks/${id}`,
    item: (wid, id) => `workspaces/${wid}/action_items/${id}`,
    attachment: (id) => `attachments/${id}`,
    itemLock: (wid, hash) => `workspaces/${wid}/action_item_locks/${hash}`,
    taskOpenLock: (wid, taskId) => `workspaces/${wid}/task_open_locks/${taskId}`,
    taskEvent: (wid, id) => `workspaces/${wid}/task_events/${id}`,
    goalEvent: (wid, id) => `workspaces/${wid}/goal_events/${id}`,
    heartbeat: (wid, id) => `workspaces/${wid}/heartbeats/${id}`,
    pullForwardRun: (wid, id) => `workspaces/${wid}/pull_forward_runs/${id}`,
    flow: (wid, id) => `workspaces/${wid}/flows/${id}`,
    flowStepMetadata: (wid, flowId, stepId) =>
      `workspaces/${wid}/flows/${flowId}/step_metadata/${stepId}`,
    flowVersion: (wid, flowId, version) => `workspaces/${wid}/flow_versions/${flowId}__v${version}`,
    flowSchedule: (wid, id) => `workspaces/${wid}/flow_schedules/${id}`,
    flowExecution: (wid, id) => `workspaces/${wid}/flow_executions/${id}`,
    flowExecutionStep: (wid, executionId, stepId) =>
      `workspaces/${wid}/flow_execution_steps/${sha256Hex(`${executionId}\n${stepId}`).slice(0, 32)}`,
    flowImportKey: (wid, keyHash) => `workspaces/${wid}/flow_import_keys/${keyHash}`,
    flowExecutionLock: (wid, hash) => `workspaces/${wid}/flow_execution_locks/${hash}`,
    flowScheduleLock: (wid, hash) => `workspaces/${wid}/flow_schedule_locks/${hash}`,
    metric: (wid, key) => `workspaces/${wid}/metrics/${key}`,
    rootMetric: (key) => `metrics/${key}`,
    rootMetricDaily: (key, date) => `metrics/${key}_daily/${date}`,
    reportSchedule: (wid, id) => `workspaces/${wid}/report_schedules/${id}`,
    goalKpi: (wid, id) => `workspaces/${wid}/goal_kpis/${id}`,
    goalKpiSnapshot: (wid, id) => `workspaces/${wid}/goal_kpi_snapshots/${id}`,
    reportRun: (wid, id) => `workspaces/${wid}/report_runs/${id}`,
    summary: (wid) => `workspaces/${wid}/state/summary`,
    migration: (sourceId) => `migrations/${sourceId}`,
    slug: (slug) => `slugs/${slug}`,
    user: (id) => `users/${id}`,
    userEmail: (email) => `user_emails/${email}`,
    apiKey: (id) => `api_keys/${id}`,
    session: (idHash) => `sessions/${idHash}`,
    oidcState: (stateHash) => `oidc_states/${stateHash}`,
    rateLimit: (keyHash) => `rate_limits/${keyHash}`,
    auditEvent: (id) => `audit_events/${id}`,
  };

  const col = {
    goals: (wid) => db.collection(`workspaces/${wid}/goals`),
    tasks: (wid) => db.collection(`workspaces/${wid}/tasks`),
    items: (wid) => db.collection(`workspaces/${wid}/action_items`),
    taskEvents: (wid) => db.collection(`workspaces/${wid}/task_events`),
    goalEvents: (wid) => db.collection(`workspaces/${wid}/goal_events`),
    heartbeats: (wid) => db.collection(`workspaces/${wid}/heartbeats`),
    pullForwardRuns: (wid) => db.collection(`workspaces/${wid}/pull_forward_runs`),
    flows: (wid) => db.collection(`workspaces/${wid}/flows`),
    flowStepMetadata: (wid, flowId) => db.collection(`workspaces/${wid}/flows/${flowId}/step_metadata`),
    flowVersions: (wid) => db.collection(`workspaces/${wid}/flow_versions`),
    flowSchedules: (wid) => db.collection(`workspaces/${wid}/flow_schedules`),
    flowExecutions: (wid) => db.collection(`workspaces/${wid}/flow_executions`),
    flowExecutionSteps: (wid) => db.collection(`workspaces/${wid}/flow_execution_steps`),
    metrics: (wid) => db.collection(`workspaces/${wid}/metrics`),
    rootMetrics: () => db.collection('metrics'),
    rootMetricDaily: (key) => db.collection(`metrics/${key}_daily`),
    activityEvents: () => db.collection('activity_events'),
    reportSchedules: (wid) => db.collection(`workspaces/${wid}/report_schedules`),
    goalKpis: (wid) => db.collection(`workspaces/${wid}/goal_kpis`),
    goalKpiSnapshots: (wid) => db.collection(`workspaces/${wid}/goal_kpi_snapshots`),
    reportRuns: (wid) => db.collection(`workspaces/${wid}/report_runs`),
    members: (wid) => db.collection(`workspaces/${wid}/members`),
    invites: (wid) => db.collection(`workspaces/${wid}/invites`),
    apiKeys: () => db.collection('api_keys'),
    workspaceKeys: () => db.collection('workspace_keys'),
    sessions: () => db.collection('sessions'),
    oidcStates: () => db.collection('oidc_states'),
    auditEvents: () => db.collection('audit_events'),
  };

  // Root metric documents: metrics/{key} (e.g. external_workspaces, count -> value) and
  // metrics/{key}_daily/{YYYY-MM-DD}. Used only by the main-workspace fallback.
  function normalizeRootMetricData(key, data) {
    if (!data) return null;
    const rawValue = Object.prototype.hasOwnProperty.call(data, 'value') ? data.value : data.count;
    let value = null;
    if (typeof rawValue === 'number') value = Number.isFinite(rawValue) ? rawValue : null;
    else if (typeof rawValue === 'string' && rawValue.trim() !== '') {
      const n = Number(rawValue);
      value = Number.isFinite(n) ? n : null;
    }
    return {
      key,
      value,
      computed_at: data.computed_at ?? null,
      source: data.source ?? null,
      demo: Boolean(data.demo),
      daily: Array.isArray(data.daily) ? data.daily : null,
    };
  }

  async function getRootMetric(key) {
    const raw = await readDoc(null, paths.rootMetric(key));
    if (!raw) return null;
    return normalizeRootMetricData(key, raw.data);
  }

  async function listRootMetricDaily(key) {
    const docs = await queryDocs(null, col.rootMetricDaily(key));
    const out = [];
    for (const d of docs) {
      const data = d.data || {};
      const rawValue = Object.prototype.hasOwnProperty.call(data, 'value') ? data.value : data.count;
      let value = null;
      if (typeof rawValue === 'number') value = Number.isFinite(rawValue) ? rawValue : null;
      else if (typeof rawValue === 'string' && rawValue.trim() !== '') {
        const n = Number(rawValue);
        value = Number.isFinite(n) ? n : null;
      }
      if (value === null) continue;
      out.push({ date: d.id, value });
    }
    out.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    return out;
  }

  async function putRootMetric({ key, data }) {
    if (!key) throw new HttpError(400, 'metric key is required');
    await refFor(paths.rootMetric(key)).set(data || {});
    return getRootMetric(key);
  }

  async function putRootMetricDaily({ key, date, data }) {
    if (!key || !date) throw new HttpError(400, 'metric key and date are required');
    await refFor(paths.rootMetricDaily(key, date)).set(data || {});
    return { key, date, data: data || {} };
  }

  // -------------------------------------------------------------------------
  // Workspace-scoped store
  // -------------------------------------------------------------------------

  function makeWorkspaceStore(wid) {
    async function readWorkspaceRaw(tx) {
      return readDoc(tx, paths.workspace(wid));
    }

    async function readSummary(tx) {
      const raw = await readDoc(tx, paths.summary(wid));
      if (raw) return docToSummary(raw.data);
      const wsRaw = await readWorkspaceRaw(tx);
      const ws = wsRaw ? { id: wid, ...wsRaw.data } : { id: wid, name: wid, slug: wid };
      return {
        workspace: { id: ws.id, name: ws.name, slug: ws.slug },
        version: 0,
        updated_at: null,
        heartbeat: null,
        counts: emptySummaryCounts(),
        queue: [],
        goals: [],
        queue_overflow: false,
        goals_overflow: false,
        workspace_id: wid,
      };
    }

    function writeSummary(tx, summary, now) {
      summary.version = (summary.version || 0) + 1;
      summary.updated_at = now;
      if (typeof summary.counts.queue !== 'number') summary.counts.queue = summary.queue.length;
      summary.workspace_id = wid;
      summary.queue_overflow = summary.counts.queue > SUMMARY_QUEUE_CAP
        || summary.counts.queue > summary.queue.length;
      const goalCount = summary.counts.goals ?? summary.goals.length;
      summary.goals_overflow = goalCount > SUMMARY_GOALS_CAP || goalCount > summary.goals.length;
      tx.set(refFor(paths.summary(wid)), summaryToDoc(fsClient, summary));
    }

    async function readGoalDerived(tx, goalId, extraTasks = []) {
      if (!goalId) return null;
      const goalRaw = await readDoc(tx, paths.goal(wid, goalId));
      const goalRow = goalRaw ? docToRow('goal', goalRaw.id, goalRaw.data) : null;
      const taskDocs = await queryDocs(tx, col.tasks(wid).where('goal_id', '==', goalId));
      const taskRows = taskDocs.map((d) => docToRow('task', d.id, d.data));
      for (const t of extraTasks) {
        if (t && t.goal_id === goalId && !taskRows.some((r) => r.id === t.id)) taskRows.push(t);
      }
      const candidates = derivedCandidatesFor(taskRows);
      for (const t of candidates) {
        if (t.state === 'blocked_on_owner' && t.action_item_id) {
          const itemRaw = await readDoc(tx, paths.item(wid, t.action_item_id));
          if (itemRaw) {
            const itemRow = docToRow('item', itemRaw.id, itemRaw.data);
            if (itemRow.status === 'open' || itemRow.status === 'deferred') {
              t.item_headline = itemRow.headline;
              t.item_needs_by = itemRow.needs_by;
            }
          }
        }
      }
      return { goalRaw, goalRow, taskRows, derivedRows: candidates };
    }

    function derivedFor(goalRow, derivedRows) {
      const explicit = typeof goalRow.next_steps === 'string' ? goalRow.next_steps.trim() : '';
      if (explicit) return { text: explicit, source: 'explicit' };
      const text = derivedNextStepsText(derivedRows);
      if (text) return { text, source: 'derived' };
      return { text: null, source: 'none' };
    }

    function updateGoalEntry(summary, goalRow, derivedRows) {
      if (!goalRow) return;
      const { text, source } = derivedFor(goalRow, derivedRows || []);
      const entry = goalEntryFromRow(goalRow, text, source);
      const idx = summary.goals.findIndex((g) => g.id === goalRow.id);
      if (idx >= 0) summary.goals[idx] = entry;
      else summary.goals.push(entry);
      summary.goals = sortGoalEntries(summary.goals).slice(0, SUMMARY_GOALS_CAP);
    }

    function updateQueueForChange(summary, { itemBefore, itemAfter, taskBefore, taskAfter }) {
      const id = (itemAfter || itemBefore)?.id;
      if (!id) return;
      const wasEligible = isQueueEligible(itemBefore, taskBefore);
      const isEligible = isQueueEligible(itemAfter, taskAfter);
      if (wasEligible !== isEligible) {
        summary.counts.queue = Math.max(0, (summary.counts.queue || 0) + (isEligible ? 1 : -1));
      }
      let queue = summary.queue.filter((e) => e.id !== id);
      if (isQueueEligible(itemAfter, taskAfter)) {
        queue.push(summaryQueueEntry(itemAfter, taskAfter));
      }
      queue = sortQueueEntries(queue).slice(0, SUMMARY_QUEUE_CAP);
      summary.queue = queue;
    }

    function touchTaskInQueue(summary, taskRow) {
      if (!taskRow) return;
      summary.queue = summary.queue.map((e) => (
        e.task_id === taskRow.id
          ? { ...e, goal_id: taskRow.goal_id ?? null, task_title: taskRow.title, project: taskRow.project, parent_id: taskRow.parent_id ?? null, owner_agent: taskRow.owner_agent, task_state: taskRow.state }
          : e
      ));
    }

    async function updateTaskOpenLock(tx, taskId, itemId) {
      if (itemId) tx.set(refFor(paths.taskOpenLock(wid, taskId)), { item_id: itemId, task_id: taskId, workspace_id: wid });
      else tx.delete(refFor(paths.taskOpenLock(wid, taskId)));
    }

    async function readTaskOpenLock(tx, taskId) {
      return readDoc(tx, paths.taskOpenLock(wid, taskId));
    }

    function newEventDoc(type, { taskId = null, actionItemId = null, actor = 'api', data = null, at }) {
      return {
        task_id: taskId,
        action_item_id: actionItemId,
        type,
        actor,
        data: data === null || data === undefined ? null : normalizeUndefined(data),
        created_at: at,
        workspace_id: wid,
      };
    }

    function newGoalEventDoc(type, { goalId, actor = 'api', data = null, at }) {
      return {
        goal_id: goalId,
        type,
        actor,
        data: data === null || data === undefined ? null : normalizeUndefined(data),
        created_at: at,
        workspace_id: wid,
      };
    }

    function writeTaskEvent(tx, payload) {
      const ref = col.taskEvents(wid).doc();
      tx.set(ref, newEventDoc(payload.type, payload));
      return ref.id;
    }

    function writeGoalEvent(tx, payload) {
      const ref = col.goalEvents(wid).doc();
      tx.set(ref, newGoalEventDoc(payload.type, payload));
      return ref.id;
    }

    // --- reads -------------------------------------------------------------

    async function getGoalRow(id) {
      const raw = await readDoc(null, paths.goal(wid, id));
      return raw ? docToRow('goal', raw.id, raw.data) : null;
    }

    async function getTaskRow(id) {
      const raw = await readDoc(null, paths.task(wid, id));
      return raw ? docToRow('task', raw.id, raw.data) : null;
    }

    async function getActionItemRow(id) {
      const raw = await readDoc(null, paths.item(wid, id));
      return raw ? docToRow('item', raw.id, raw.data) : null;
    }

    async function getActionItemByDedupeKey(dedupeKey) {
      if (!dedupeKey) return null;
      const docs = await queryDocs(null, col.items(wid).where('dedupe_key', '==', dedupeKey));
      const rows = docs.map((d) => docToRow('item', d.id, d.data))
        .sort((a, b) => {
          const aOpen = a.status === 'open' || a.status === 'deferred' ? 0 : 1;
          const bOpen = b.status === 'open' || b.status === 'deferred' ? 0 : 1;
          if (aOpen !== bOpen) return aOpen - bOpen;
          return a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0;
        });
      return rows[0] || null;
    }

    // Moves an item off the live dedupe key and removes its lock doc, so a later escalation
    // can own the key again.
    async function releaseActionItemDedupeKey(id, newKey, { now = nowIso() } = {}) {
      return db.runTransaction(async (tx) => {
        const raw = await readDoc(tx, paths.item(wid, id));
        if (!raw) return null;
        const item = docToRow('item', raw.id, raw.data);
        if (item.dedupe_key) {
          const hash = sha256Hex(item.dedupe_key);
          const lock = await readDoc(tx, paths.itemLock(wid, hash));
          if (lock && lock.data && lock.data.item_id === id) {
            tx.delete(refFor(paths.itemLock(wid, hash)));
          }
        }
        const next = {
          ...item,
          dedupe_key: newKey,
          updated_at: now,
          workspace_id: item.workspace_id || wid,
        };
        const { id: itemId, ...doc } = next;
        tx.set(refFor(paths.item(wid, id)), rowToDoc(fsClient, 'item', doc));
        return next;
      });
    }

    async function findOpenActionItem(taskId) {
      const docs = await queryDocs(
        null,
        col.items(wid).where('task_id', '==', taskId).where('status', 'in', ['open', 'deferred'])
      );
      const rows = docs.map((d) => docToRow('item', d.id, d.data))
        .sort((a, b) => (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : (a.id < b.id ? -1 : 1)));
      return rows[0] || null;
    }

    async function readChildren(tx, parentId) {
      const docs = await queryDocs(tx, col.tasks(wid).where('parent_id', '==', parentId));
      return docs.map((d) => docToRow('task', d.id, d.data))
        .sort((a, b) => (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : (a.id < b.id ? -1 : 1)));
    }

    async function readOpenItemsForTaskIds(tx, taskIds) {
      const ids = [...new Set((taskIds || []).filter(Boolean))];
      const out = [];
      for (let i = 0; i < ids.length; i += 10) {
        const chunk = ids.slice(i, i + 10);
        const docs = await queryDocs(tx, col.items(wid).where('task_id', 'in', chunk));
        for (const d of docs) {
          const row = docToRow('item', d.id, d.data);
          if (row.status === 'open' || row.status === 'deferred') out.push(row);
        }
      }
      return out;
    }

    async function listChildTasks(parentId) {
      const docs = await queryDocs(null, col.tasks(wid).where('parent_id', '==', parentId));
      return docs.map((d) => docToRow('task', d.id, d.data))
        .sort((a, b) => (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : (a.id < b.id ? -1 : 1)));
    }

    async function listChildTasksForParents(parentIds) {
      const ids = [...new Set((parentIds || []).filter((id) => typeof id === 'string' && id))];
      if (ids.length === 0) return [];
      const out = [];
      for (let i = 0; i < ids.length; i += 10) {
        const chunk = ids.slice(i, i + 10);
        const docs = await queryDocs(null, col.tasks(wid).where('parent_id', 'in', chunk));
        for (const d of docs) out.push(docToRow('task', d.id, d.data));
      }
      return out.sort((a, b) => (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : (a.id < b.id ? -1 : 1)));
    }

    async function getLatestHeartbeatRow() {
      const docs = await queryDocs(null, col.heartbeats(wid).orderBy('ran_at', 'desc').limit(1));
      if (!docs.length) return null;
      return docToRow('heartbeat', docs[0].id, docs[0].data);
    }

    async function heartbeatStatus({ summary: preloaded = null, includeDue = true, now = new Date() } = {}) {
      const summary = preloaded || await readSummary(null);
      let due = null;
      if (includeDue) {
        const [goalDocs, taskDocs] = await Promise.all([
          queryDocs(null, col.goals(wid)),
          queryDocs(null, col.tasks(wid)),
        ]);
        const goalRows = goalDocs.map((d) => docToRow('goal', d.id, d.data));
        const taskRows = taskDocs.map((d) => docToRow('task', d.id, d.data));
        due = {
          due_tasks: selectDueTasks(taskRows, now).map((row) => taskOut(row)),
          due_goals: selectDueStandingGoals(goalRows, now).map((row) => goalOut(row)),
        };
      }
      return heartbeatStatusFromRow(summary.heartbeat, staleAfterMinutes, Date.now(), due);
    }

    async function healthCounts({ summary: preloaded = null } = {}) {
      const summary = preloaded || await readSummary(null);
      const c = summary.counts;
      return {
        tasks: c.tasks,
        by_state: { ...Object.fromEntries(STATES.map((s) => [s, 0])), ...(c.by_state || {}) },
        goals: c.goals,
        goals_by_state: { ...Object.fromEntries(GOAL_STATES.map((s) => [s, 0])), ...(c.goals_by_state || {}) },
        open_action_items: c.open_action_items,
        queue: c.queue,
      };
    }

    async function listGoals({ activeOnly = false } = {}) {
      const q = activeOnly ? col.goals(wid).where('state', '==', 'active') : col.goals(wid);
      const docs = await queryDocs(null, q);
      const rows = docs.map((d) => docToRow('goal', d.id, d.data));
      return rows.sort(goalListSort);
    }

    function summaryGoalOut(entry, queue, nowMs) {
      const blocked = queue
        .filter((e) => e.goal_id === entry.id)
        .map((e) => ({
          ...actionItemOut(e),
          task_title: e.task_title,
          parent_title: e.parent_title ?? null,
          overdue: Boolean(e.needs_by && Date.parse(e.needs_by) < nowMs),
        }));
      return {
        id: entry.id,
        title: entry.title,
        outcome: entry.outcome,
        status_note: entry.status_note,
        next_steps: entry.next_steps ?? null,
        context_ref: entry.context_ref ?? null,
        is_misc: Boolean(entry.is_misc),
        kind: entry.kind ?? null,
        system_key: entry.system_key ?? null,
        locked: Boolean(entry.locked),
        next_steps_effective: entry.next_steps_effective ?? null,
        next_steps_source: entry.next_steps_source ?? 'none',
        state: entry.state,
        owner_agent: entry.owner_agent,
        target_date: entry.target_date,
        kind: entry.kind || 'dated',
        condition: entry.condition ?? null,
        cadence_days: entry.cadence_days ?? null,
        last_checked_at: entry.last_checked_at ?? null,
        last_result: entry.last_result ?? null,
        last_check_note: entry.last_check_note ?? null,
        last_check_error: entry.last_check_error ?? null,
        last_check_error_at: entry.last_check_error_at ?? null,
        consecutive_check_errors: Number(entry.consecutive_check_errors || 0),
        broken_task_id: entry.broken_task_id ?? null,
        broken_action_item_id: entry.broken_action_item_id ?? null,
        metric_key: entry.metric_key ?? null,
        metric_label: entry.metric_label ?? null,
        metric_target: entry.metric_target === null || entry.metric_target === undefined
          ? null
          : Number(entry.metric_target),
        metric_reached_at: entry.metric_reached_at ?? null,
        priority: priorityOf(entry.priority),
        created_at: entry.created_at ?? null,
        updated_at: entry.updated_at,
        counts: entry.counts,
        blocked,
      };
    }

    async function attachParentTitles(entries) {
      const parentIds = [...new Set((entries || []).map((e) => e.parent_id).filter(Boolean))];
      if (parentIds.length === 0) {
        return (entries || []).map((e) => ({ ...e, parent_title: e.parent_title ?? null }));
      }
      const titles = new Map();
      for (const parentId of parentIds) {
        const raw = await readDoc(null, paths.task(wid, parentId));
        if (raw) titles.set(parentId, raw.data.title);
      }
      return entries.map((e) => ({
        ...e,
        parent_title: e.parent_id ? (titles.get(e.parent_id) ?? null) : null,
      }));
    }

    async function listGoalsSummary() {
      const summary = await readSummary(null);
      const nowMs = Date.now();
      if (!summary.goals_overflow) {
        // Fast path: one summary read. If the queue cap was hit, summary.queue is truncated;
        // serve the blocked arrays from the overflow query so /api/goals matches
        // GET /api/goals/:id (goalBlockedItems).
        const rawQueue = summary.queue_overflow
          ? await queryQueueEntries(nowMs)
          : (summary.queue || []);
        const queue = await attachParentTitles(rawQueue);
        return summary.goals.map((entry) => summaryGoalOut(entry, queue, nowMs));
      }
      // Overflow path: fetch all goal docs and compute the same response shape.
      const docs = await queryDocs(null, col.goals(wid));
      const rows = docs.map((d) => docToRow('goal', d.id, d.data));
      rows.sort(goalListSort);
      const out = [];
      for (const row of rows) {
        const explicit = typeof row.next_steps === 'string' ? row.next_steps.trim() : '';
        let nextStepsEffective = null;
        let nextStepsSource = 'none';
        if (explicit) {
          nextStepsEffective = explicit;
          nextStepsSource = 'explicit';
        } else {
          const derived = await derivedNextSteps(row.id);
          if (derived) {
            nextStepsEffective = derived;
            nextStepsSource = 'derived';
          }
        }
        out.push({
          id: row.id,
          title: row.title,
          outcome: row.outcome,
          status_note: row.status_note,
          next_steps: row.next_steps ?? null,
          context_ref: row.context_ref ?? null,
          is_misc: Boolean(row.is_misc),
          kind: row.kind ?? null,
          system_key: row.system_key ?? null,
          locked: Boolean(row.locked),
          next_steps_effective: nextStepsEffective,
          next_steps_source: nextStepsSource,
          state: row.state,
          owner_agent: row.owner_agent,
          target_date: row.target_date,
          kind: row.kind || 'dated',
          condition: row.condition ?? null,
          cadence_days: row.cadence_days ?? null,
          last_checked_at: row.last_checked_at ?? null,
          last_result: row.last_result ?? null,
          last_check_note: row.last_check_note ?? null,
          last_check_error: row.last_check_error ?? null,
          last_check_error_at: row.last_check_error_at ?? null,
          consecutive_check_errors: Number(row.consecutive_check_errors || 0),
          broken_task_id: row.broken_task_id ?? null,
          broken_action_item_id: row.broken_action_item_id ?? null,
          priority: priorityOf(row.priority),
          created_at: row.created_at ?? null,
          updated_at: row.updated_at,
          counts: row.counts || await goalCounts(row.id),
          blocked: await goalBlockedItems(row.id),
        });
      }
      return out;
    }

    async function listTasks({ state = null, project = null, goalId = null, q = null, parentId = undefined } = {}) {
      // Firestore has no substring LIKE. Pick one indexed equality filter (goal_id, else
      // state, else project), then filter the rest in memory. Documented choice per spec §5.5.
      let query = col.tasks(wid);
      if (typeof parentId === 'string' && parentId) query = query.where('parent_id', '==', parentId);
      else if (goalId) query = query.where('goal_id', '==', goalId);
      else if (state) query = query.where('state', '==', state);
      else if (project) query = query.where('project', '==', project);
      const docs = await queryDocs(null, query);
      let rows = docs.map((d) => docToRow('task', d.id, d.data));
      if (state && (goalId || (typeof parentId === 'string' && parentId))) rows = rows.filter((r) => r.state === state);
      if (project && (goalId || state || (typeof parentId === 'string' && parentId))) rows = rows.filter((r) => r.project === project);
      if (goalId && (typeof parentId === 'string' && parentId)) rows = rows.filter((r) => r.goal_id === goalId);
      if (parentId === null) rows = rows.filter((r) => (r.parent_id ?? null) === null);
      else if (typeof parentId === 'string' && parentId) rows = rows.filter((r) => r.parent_id === parentId);
      if (q) {
        const needle = String(q).toLowerCase();
        rows = rows.filter((r) => [r.title, r.outcome, r.acceptance, r.id]
          .some((v) => typeof v === 'string' && v.toLowerCase().includes(needle)));
      }
      return rows.sort(taskListSort);
    }

    async function listTasksByGoal(goalId, { mode = 'detail' } = {}) {
      const docs = await queryDocs(null, col.tasks(wid).where('goal_id', '==', goalId));
      const rows = docs.map((d) => docToRow('task', d.id, d.data));
      return rows.sort(taskListSort);
    }

    async function listTasksByCreatedBy(createdBy) {
      const docs = await queryDocs(null, col.tasks(wid).where('created_by', '==', createdBy));
      const rows = docs.map((d) => docToRow('task', d.id, d.data));
      return rows.sort(taskListSort);
    }

    async function listAllTasksOrdered() {
      const docs = await queryDocs(null, col.tasks(wid));
      return docs.map((d) => docToRow('task', d.id, d.data)).sort(taskListSort);
    }

    async function listActionItemsByTask(taskId) {
      const docs = await queryDocs(null, col.items(wid).where('task_id', '==', taskId));
      return docs.map((d) => docToRow('item', d.id, d.data))
        .sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0));
    }

    async function itemsForGoal(goalId, statuses) {
      const taskDocs = await queryDocs(null, col.tasks(wid).where('goal_id', '==', goalId));
      const taskRows = taskDocs.map((d) => docToRow('task', d.id, d.data));
      const titleById = new Map(taskRows.map((t) => [t.id, t.title]));
      const parentById = new Map(taskRows.map((t) => [t.id, t.parent_id ?? null]));
      const statusSet = new Set(statuses);
      // One equality filter (goal_id); status is filtered in memory. Real Firestore rejects
      // two `in` clauses in one query.
      const docs = await queryDocs(null, col.items(wid).where('goal_id', '==', goalId));
      const out = [];
      for (const d of docs) {
        const row = docToRow('item', d.id, d.data);
        if (!statusSet.has(row.status)) continue;
        row.task_title = titleById.get(row.task_id) || null;
        row.parent_title = titleById.get(parentById.get(row.task_id)) || null;
        out.push(row);
      }
      return out;
    }

    async function listActionItemsByGoal(goalId) {
      const rows = await itemsForGoal(goalId, ['open', 'deferred', 'answered', 'dropped']);
      return rows.sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
    }

    function parseAttachments(value) {
      const parsed = parseJson(value, []);
      return Array.isArray(parsed) ? parsed : [];
    }

    async function addAttachments(itemId, attachments, { now = nowIso() } = {}) {
      const list = Array.isArray(attachments) ? attachments : [];
      if (!list.length) return { action_item: await getActionItemRow(itemId), attachments: [] };
      return db.runTransaction(async (tx) => {
        const raw = await readDoc(tx, paths.item(wid, itemId));
        if (!raw) throw new HttpError(404, 'Action item not found');
        const item = docToRow('item', raw.id, raw.data);
        const current = parseAttachments(item.attachments);
        if (current.length + list.length > 6) {
          throw new HttpError(409, 'You can attach up to 6 images.', undefined, 'too_many_attachments');
        }
        const existingBytes = current.reduce((sum, att) => sum + (Number(att?.size) || 0), 0);
        const addedBytes = list.reduce((sum, att) => sum + (Number(att?.size) || 0), 0);
        if (existingBytes + addedBytes > MAX_ATTACHMENT_TOTAL_BYTES) {
          throw new HttpError(413, 'Images must total 20 MB or less.', undefined, 'attachments_total_too_large');
        }
        const added = list.map((att) => ({
          id: att.id,
          alt: att.alt ?? '',
          width: Number(att.width),
          height: Number(att.height),
          content_type: att.content_type,
          size: Number(att.size),
          object: att.object,
        }));
        const next = [...current, ...added];
        const itemAfter = { ...item, attachments: next, updated_at: now, workspace_id: wid };
        const taskRaw = await readDoc(tx, paths.task(wid, item.task_id));
        const task = taskRaw ? docToRow('task', taskRaw.id, taskRaw.data) : null;
        const summary = await readSummary(tx);
        tx.set(refFor(paths.item(wid, itemId)), rowToDoc(fsClient, 'item', itemAfter));
        for (const att of added) {
          tx.set(refFor(paths.attachment(att.id)), {
            id: att.id,
            workspace_id: wid,
            action_item_id: itemId,
            object: att.object,
            content_type: att.content_type,
            size: att.size,
            alt: att.alt,
            width: att.width,
            height: att.height,
            created_at: now,
          });
        }
        updateQueueForChange(summary, { itemBefore: item, itemAfter, taskBefore: task, taskAfter: task });
        writeSummary(tx, summary, now);
        return { action_item: itemAfter, attachments: added };
      });
    }

    async function removeAttachment(itemId, attId, { now = nowIso() } = {}) {
      let result;
      result = await db.runTransaction(async (tx) => {
        const raw = await readDoc(tx, paths.item(wid, itemId));
        if (!raw) throw new HttpError(404, 'Action item not found');
        const item = docToRow('item', raw.id, raw.data);
        const current = parseAttachments(item.attachments);
        const idx = current.findIndex((att) => att && att.id === attId);
        if (idx === -1) throw new HttpError(404, 'Attachment not found');
        const removed = current[idx];
        const next = current.slice(0, idx).concat(current.slice(idx + 1));
        const itemAfter = { ...item, attachments: next, updated_at: now, workspace_id: wid };
        const taskRaw = await readDoc(tx, paths.task(wid, item.task_id));
        const task = taskRaw ? docToRow('task', taskRaw.id, taskRaw.data) : null;
        const summary = await readSummary(tx);
        tx.set(refFor(paths.item(wid, itemId)), rowToDoc(fsClient, 'item', itemAfter));
        tx.delete(refFor(paths.attachment(attId)));
        updateQueueForChange(summary, { itemBefore: item, itemAfter, taskBefore: task, taskAfter: task });
        writeSummary(tx, summary, now);
        return { removed, action_item: itemAfter };
      });
      if (result?.removed?.object && attachmentStorage) {
        try { await attachmentStorage.delete(result.removed.object); } catch { /* best effort */ }
      }
      return result;
    }

    async function goalCounts(goalId) {
      const raw = await readDoc(null, paths.goal(wid, goalId));
      if (!raw) return emptyGoalCounts();
      const row = docToRow('goal', raw.id, raw.data);
      if (row.counts) return row.counts;
      const tasks = await listTasksByGoal(goalId);
      const items = await itemsForGoal(goalId, ['open', 'deferred', 'answered', 'dropped']);
      let c = emptyGoalCounts();
      for (const t of tasks) c = adjustGoalCountsForTask(c, t, 1);
      for (const i of items) c = adjustGoalCountsForItem(c, i, 1);
      return c;
    }

    async function goalBlockedItems(goalId) {
      const nowMs = Date.now();
      const rows = await itemsForGoal(goalId, ['open']);
      rows.sort((a, b) => {
        const an = a.needs_by || '9999';
        const bn = b.needs_by || '9999';
        if (an !== bn) return an < bn ? -1 : 1;
        return a.created_at < b.created_at ? -1 : 1;
      });
      return rows.map((r) => ({
        ...actionItemOut(r),
        task_title: r.task_title,
        parent_title: r.parent_title ?? null,
        overdue: Boolean(r.needs_by && Date.parse(r.needs_by) < nowMs),
      }));
    }

    async function goalClosedItems(goalId) {
      const rows = await itemsForGoal(goalId, ['answered', 'dropped']);
      rows.sort((a, b) => {
        const au = a.updated_at || a.created_at;
        const bu = b.updated_at || b.created_at;
        if (au !== bu) return au < bu ? 1 : -1;
        return a.created_at < b.created_at ? 1 : -1;
      });
      return rows.slice(0, 20).map((r) => ({ ...actionItemOut(r), task_title: r.task_title }));
    }

    async function goalInlineItems(goalId) {
      const rows = await itemsForGoal(goalId, ['open', 'deferred']);
      rows.sort((a, b) => (a.created_at < b.created_at ? -1 : 1));
      return rows.map((r) => ({ ...actionItemOut(r), task_title: r.task_title }));
    }

    async function derivedNextSteps(goalId) {
      const taskDocs = await queryDocs(null, col.tasks(wid).where('goal_id', '==', goalId));
      const taskRows = taskDocs.map((d) => docToRow('task', d.id, d.data));
      const candidates = derivedCandidatesFor(taskRows);
      for (const t of candidates) {
        if (t.state === 'blocked_on_owner' && t.action_item_id) {
          const item = await getActionItemRow(t.action_item_id);
          if (item && (item.status === 'open' || item.status === 'deferred')) {
            t.item_headline = item.headline;
            t.item_needs_by = item.needs_by;
          }
        }
      }
      return derivedNextStepsText(candidates);
    }

    function mapQueueRow(r, nowMs) {
      return {
        ...actionItemOut(r),
        task_title: r.task_title,
        project: r.project,
        parent_id: r.parent_id ?? null,
        owner_agent: r.owner_agent,
        task_state: r.task_state,
        overdue: Boolean(r.needs_by && Date.parse(r.needs_by) < nowMs),
        time_left_seconds: r.needs_by ? Math.floor((Date.parse(r.needs_by) - nowMs) / 1000) : null,
      };
    }

    function filterQueueRows(rows, project, filter, nowMs) {
      if (project) rows = rows.filter((r) => r.project === project);
      if (filter === 'overdue') rows = rows.filter((r) => r.needs_by && Date.parse(r.needs_by) < nowMs);
      else if (filter === 'today') {
        const start = new Date(nowMs);
        start.setUTCHours(0, 0, 0, 0);
        const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);
        rows = rows.filter((r) => {
          if (!r.needs_by) return false;
          const t = Date.parse(r.needs_by);
          return t >= start.getTime() && t < end.getTime();
        });
      }
      return sortQueueEntries(rows, nowMs);
    }

    // Overflow path (spec §2.3): query open items + blocked tasks, filter/sort in memory.
    async function queryQueueEntries(nowMs = Date.now()) {
      const taskDocs = await queryDocs(null, col.tasks(wid).where('state', '==', 'blocked_on_owner'));
      const tasksById = new Map(taskDocs.map((d) => [d.id, docToRow('task', d.id, d.data)]));
      const itemDocs = await queryDocs(null, col.items(wid).where('status', '==', 'open'));
      const entries = [];
      for (const d of itemDocs) {
        const item = docToRow('item', d.id, d.data);
        const task = tasksById.get(item.task_id);
        if (!isQueueEligible(item, task)) continue;
        entries.push(summaryQueueEntry(item, task));
      }
      return sortQueueEntries(entries, nowMs);
    }

    async function queryQueueRows({ project = null, filter = 'all', nowMs = Date.now() } = {}) {
      const entries = await queryQueueEntries(nowMs);
      const rows = filterQueueRows(entries, project, filter, nowMs);
      return rows.map((r) => mapQueueRow(r, nowMs));
    }

    async function queueRows({ project = null, filter = 'all', summary: preloaded = null } = {}) {
      const summary = preloaded || await readSummary(null);
      const nowMs = Date.now();
      if (summary.queue_overflow) {
        return queryQueueRows({ project, filter, nowMs });
      }
      const rows = filterQueueRows(summary.queue.map((e) => ({ ...e })), project, filter, nowMs);
      return rows.map((r) => mapQueueRow(r, nowMs));
    }

    async function listTaskEvents({ taskId = null, type = null, limit = 100 } = {}) {
      let query;
      if (taskId) query = col.taskEvents(wid).where('task_id', '==', taskId).orderBy('created_at', 'desc').limit(limit);
      else if (type) query = col.taskEvents(wid).where('type', '==', type).orderBy('created_at', 'desc').limit(limit);
      else query = col.taskEvents(wid).orderBy('created_at', 'desc').limit(limit);
      const docs = await queryDocs(null, query);
      let rows = docs.map((d) => docToRow('event', d.id, d.data));
      if (taskId && type) rows = rows.filter((r) => r.type === type);
      return rows;
    }

    async function listGoalEvents(goalId, limit = 200) {
      const docs = await queryDocs(
        null,
        col.goalEvents(wid).where('goal_id', '==', goalId).orderBy('created_at', 'desc').limit(limit)
      );
      return docs.map((d) => docToRow('event', d.id, d.data));
    }

    async function exportData() {
      const [goals, tasks, items, taskEvents, goalEvents, heartbeats, schedules, kpis, snapshots, reportRuns] = await Promise.all([
        queryDocs(null, col.goals(wid)),
        queryDocs(null, col.tasks(wid)),
        queryDocs(null, col.items(wid)),
        queryDocs(null, col.taskEvents(wid)),
        queryDocs(null, col.goalEvents(wid)),
        queryDocs(null, col.heartbeats(wid)),
        queryDocs(null, col.reportSchedules(wid)),
        queryDocs(null, col.goalKpis(wid)),
        queryDocs(null, col.goalKpiSnapshots(wid)),
        queryDocs(null, col.reportRuns(wid)),
      ]);
      const byCreatedAsc = (a, b) => (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0);
      const byLegacy = (a, b) => {
        const al = a.legacy_id ?? a.id;
        const bl = b.legacy_id ?? b.id;
        return al < bl ? -1 : al > bl ? 1 : 0;
      };
      return {
        goals: goals.map((d) => docToRow('goal', d.id, d.data)).sort(byCreatedAsc),
        goal_events: goalEvents.map((d) => docToRow('event', d.id, d.data)).sort(byLegacy),
        tasks: tasks.map((d) => docToRow('task', d.id, d.data)).sort(byCreatedAsc),
        action_items: items.map((d) => docToRow('item', d.id, d.data)).sort(byCreatedAsc),
        task_events: taskEvents.map((d) => docToRow('event', d.id, d.data)).sort(byLegacy),
        heartbeats: heartbeats.map((d) => docToRow('heartbeat', d.id, d.data))
          .sort((a, b) => (a.ran_at < b.ran_at ? -1 : a.ran_at > b.ran_at ? 1 : (a.id < b.id ? -1 : 1))),
        report_schedules: schedules.map((d) => normalizeScheduleRow(docToRow('reportSchedule', d.id, d.data)))
          .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
        goal_kpis: kpis.map((d) => normalizeKpiRow(docToRow('goalKpi', d.id, d.data)))
          .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
        goal_kpi_snapshots: snapshots.map((d) => normalizeKpiSnapshotRow(docToRow('goalKpiSnapshot', d.id, d.data)))
          .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
        report_runs: reportRuns.map((d) => normalizeReportRunRow(docToRow('reportRun', d.id, d.data)))
          .sort((a, b) => (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))),
      };
    }

    // --- task owner / action item assignee backfill (spec v0 §5) -----------

    async function backfillTaskOwners({ actor = 'system:backfill', now = nowIso(), dryRun = false } = {}) {
      const base = {
        workspace_id: wid,
        applied: false,
        reason: null,
        tasks_assigned: 0,
        action_items_assigned: 0,
      };
      const markerId = `task_owner_backfill_v1__${wid}`;
      if (await readDoc(null, paths.migration(markerId))) {
        return { ...base, reason: 'already_applied' };
      }
      const memberDocs = await queryDocs(null, col.members(wid));
      if (memberDocs.length !== 1) {
        const reason = memberDocs.length === 0 ? 'no_members' : 'multi_member';
        if (!dryRun) {
          await refFor(paths.migration(markerId)).set({
            workspace_id: wid,
            type: 'task_owner_backfill_v1',
            status: `skipped_${reason}`,
            checked_at: now,
            actor,
            members: memberDocs.length,
          });
        }
        return { ...base, reason };
      }

      const soleId = memberDocs[0].id;
      const owners = memberDocs.filter((m) => String((m.data && m.data.role) || '').toLowerCase() === 'owner');
      const soleOwnerId = owners.length === 1 ? owners[0].id : null;

      const [taskDocs, itemDocs] = await Promise.all([
        queryDocs(null, col.tasks(wid)),
        queryDocs(null, col.items(wid)),
      ]);
      const taskOwner = new Map();
      const taskUpdates = [];
      for (const d of taskDocs) {
        const row = docToRow('task', d.id, d.data);
        let owner = row.owner_user_id || null;
        if (!owner && !row.locked && !row.recurring && !row.system_key) {
          owner = soleId;
          taskUpdates.push({ id: d.id, owner_user_id: owner });
        }
        taskOwner.set(d.id, owner);
      }
      const itemUpdates = [];
      for (const d of itemDocs) {
        const row = docToRow('item', d.id, d.data);
        if (row.status !== 'open' && row.status !== 'deferred') continue;
        if (row.assignee_user_id) continue;
        const fromTask = taskOwner.get(row.task_id);
        const assignee = fromTask && fromTask === soleId ? fromTask : soleOwnerId;
        if (assignee) itemUpdates.push({ id: d.id, task_id: row.task_id, assignee_user_id: assignee });
      }
      if (dryRun) {
        return {
          ...base,
          reason: 'dry_run',
          tasks_assigned: taskUpdates.length,
          action_items_assigned: itemUpdates.length,
        };
      }

      const claimed = await db.runTransaction(async (tx) => {
        const existing = await readDoc(tx, paths.migration(markerId));
        if (existing) return false;
        tx.set(refFor(paths.migration(markerId)), {
          workspace_id: wid,
          type: 'task_owner_backfill_v1',
          status: 'running',
          started_at: now,
          actor,
        });
        return true;
      });
      if (!claimed) return { ...base, reason: 'already_applied' };

      let batch = db.batch();
      let writes = 0;
      const flush = async () => {
        if (writes === 0) return;
        await batch.commit();
        batch = db.batch();
        writes = 0;
      };
      for (const u of taskUpdates) {
        batch.update(refFor(paths.task(wid, u.id)), { owner_user_id: u.owner_user_id });
        batch.set(col.taskEvents(wid).doc(), newEventDoc('task_owner_backfilled', {
          taskId: u.id,
          actor,
          data: { old_user_id: null, new_user_id: u.owner_user_id, reason: 'single_member' },
          at: now,
        }));
        writes += 2;
        if (writes >= 400) await flush();
      }
      for (const u of itemUpdates) {
        batch.update(refFor(paths.item(wid, u.id)), { assignee_user_id: u.assignee_user_id });
        batch.set(col.taskEvents(wid).doc(), newEventDoc('action_item_assigned', {
          taskId: u.task_id,
          actionItemId: u.id,
          actor,
          data: { old_user_id: null, new_user_id: u.assignee_user_id, reason: 'backfill' },
          at: now,
        }));
        writes += 2;
        if (writes >= 400) await flush();
      }
      await flush();
      await refFor(paths.migration(markerId)).set({
        workspace_id: wid,
        type: 'task_owner_backfill_v1',
        status: 'done',
        started_at: now,
        finished_at: now,
        actor,
        tasks_assigned: taskUpdates.length,
        action_items_assigned: itemUpdates.length,
      }, { merge: true });
      return {
        ...base,
        applied: true,
        reason: 'applied',
        tasks_assigned: taskUpdates.length,
        action_items_assigned: itemUpdates.length,
      };
    }

    // Operator bulk assign (spec v0 §5).
    async function assignUnowned({ toUserId, actor = 'admin-cli', now = nowIso(), dryRun = false } = {}) {
      if (!(await readDoc(null, paths.member(wid, toUserId)))) {
        throw new HttpError(400, 'Target user is not a current workspace member', undefined, 'assignee_not_member');
      }
      const [taskDocs, itemDocs] = await Promise.all([
        queryDocs(null, col.tasks(wid)),
        queryDocs(null, col.items(wid)),
      ]);
      const taskOwner = new Map();
      const taskUpdates = [];
      let systemTasks = 0;
      let alreadyOwned = 0;
      for (const d of taskDocs) {
        const row = docToRow('task', d.id, d.data);
        const owner = row.owner_user_id || null;
        if (owner) alreadyOwned += 1;
        if (!owner && (row.locked || row.recurring || row.system_key)) systemTasks += 1;
        if (!owner && !row.locked && !row.recurring && !row.system_key) {
          taskUpdates.push({ id: d.id, owner_user_id: toUserId });
          taskOwner.set(d.id, toUserId);
        } else {
          taskOwner.set(d.id, owner);
        }
      }
      const itemUpdates = [];
      let closedItems = 0;
      for (const d of itemDocs) {
        const row = docToRow('item', d.id, d.data);
        if (row.status !== 'open' && row.status !== 'deferred') {
          closedItems += 1;
          continue;
        }
        if (row.assignee_user_id) continue;
        itemUpdates.push({
          id: d.id,
          task_id: row.task_id,
          assignee_user_id: taskOwner.get(row.task_id) || toUserId,
        });
      }
      const skipped = { system_tasks: systemTasks, already_owned: alreadyOwned, closed_items: closedItems };
      if (dryRun) {
        return { tasks_assigned: taskUpdates.length, action_items_assigned: itemUpdates.length, skipped };
      }
      let batch = db.batch();
      let writes = 0;
      const flush = async () => {
        if (writes === 0) return;
        await batch.commit();
        batch = db.batch();
        writes = 0;
      };
      for (const u of taskUpdates) {
        batch.update(refFor(paths.task(wid, u.id)), { owner_user_id: u.owner_user_id });
        batch.set(col.taskEvents(wid).doc(), newEventDoc('task_owner_set', {
          taskId: u.id,
          actor,
          data: { old_user_id: null, new_user_id: u.owner_user_id, reason: 'assign-unowned' },
          at: now,
        }));
        writes += 2;
        if (writes >= 400) await flush();
      }
      for (const u of itemUpdates) {
        batch.update(refFor(paths.item(wid, u.id)), { assignee_user_id: u.assignee_user_id });
        batch.set(col.taskEvents(wid).doc(), newEventDoc('action_item_assigned', {
          taskId: u.task_id,
          actionItemId: u.id,
          actor,
          data: { old_user_id: null, new_user_id: u.assignee_user_id, reason: 'assign-unowned' },
          at: now,
        }));
        writes += 2;
        if (writes >= 400) await flush();
      }
      await flush();
      return { tasks_assigned: taskUpdates.length, action_items_assigned: itemUpdates.length, skipped };
    }

    // --- mutations ---------------------------------------------------------

    async function createGoal({
      id, title, outcome, status_note, next_steps, context_ref = null, is_misc = false, state,
      owner_agent, target_date, kind = 'dated', condition = null, cadence_days = null,
      last_checked_at = null, last_result = null, last_check_note = null,
      last_check_error = null, last_check_error_at = null, consecutive_check_errors = 0,
      broken_task_id = null, broken_action_item_id = null,
      metric_key = null, metric_label = null, metric_target = null, metric_reached_at = null,
      priority = DEFAULT_PRIORITY, actor, now,
    }) {
      return db.runTransaction(async (tx) => {
        const summary = await readSummary(tx);
        const row = {
          id, title, outcome, status_note, next_steps, context_ref, is_misc: Boolean(is_misc), state, owner_agent, target_date,
          kind, condition, cadence_days, last_checked_at, last_result, last_check_note,
          last_check_error, last_check_error_at, consecutive_check_errors,
          broken_task_id, broken_action_item_id,
          metric_key, metric_label, metric_target, metric_reached_at,
          system_key: null, locked: false, priority: priorityOf(priority), created_by: actor ?? null,
          counts: emptyGoalCounts(), created_at: now, updated_at: now, workspace_id: wid,
        };
        const goalRef = refFor(paths.goal(wid, id));
        tx.set(goalRef, rowToDoc(fsClient, 'goal', row));
        writeGoalEvent(tx, { goalId: id, type: 'goal_created', actor, data: { title, state }, at: now });
        adjustSummaryCountsForGoal(summary.counts, row, 1);
        updateGoalEntry(summary, row, []);
        writeSummary(tx, summary, now);
        return row;
      });
    }

    // Idempotent and race-safe: the deterministic document id makes concurrent ensures
    // converge on one goal; the transaction retries and sees the winner.
    async function ensureMiscGoal({ now = nowIso() } = {}) {
      const id = miscGoalId(wid);
      return db.runTransaction(async (tx) => {
        const existing = await readDoc(tx, paths.goal(wid, id));
        if (existing) return docToRow('goal', existing.id, existing.data);
        const summary = await readSummary(tx);
        const row = {
          id, title: MISC_GOAL_TITLE, outcome: MISC_GOAL_OUTCOME, status_note: null,
          next_steps: null, context_ref: null, is_misc: true, state: 'active', created_by: 'system',
          owner_agent: null, target_date: null, kind: 'dated', condition: null, cadence_days: null,
          last_checked_at: null, last_result: null, last_check_note: null,
          last_check_error: null, last_check_error_at: null, consecutive_check_errors: 0,
          broken_task_id: null, broken_action_item_id: null,
          system_key: null, locked: false, priority: DEFAULT_PRIORITY, counts: emptyGoalCounts(),
          created_at: now, updated_at: now, workspace_id: wid,
        };
        tx.set(refFor(paths.goal(wid, id)), rowToDoc(fsClient, 'goal', row));
        writeGoalEvent(tx, {
          goalId: id, type: 'goal_created', actor: 'system',
          data: { title: MISC_GOAL_TITLE, state: 'active' }, at: now,
        });
        adjustSummaryCountsForGoal(summary.counts, row, 1);
        updateGoalEntry(summary, row, []);
        writeSummary(tx, summary, now);
        return row;
      });
    }

    // One-call Misc ask: task created directly in blocked_on_owner with its open item,
    // in one transaction. A repeat dedupe_key returns the existing item and creates no task.
    async function createTaskWithActionItem({ taskId, itemId, taskFields, itemFields, actor, now }) {
      return db.runTransaction(async (tx) => {
        const summary = await readSummary(tx);
        const dedupeKey = itemFields.dedupeKey ?? null;
        const dedupeHash = dedupeKey ? sha256Hex(dedupeKey) : null;
        if (dedupeHash) {
          const lock = await readDoc(tx, paths.itemLock(wid, dedupeHash));
          if (lock && lock.data.item_id) {
            const existingItemRaw = await readDoc(tx, paths.item(wid, lock.data.item_id));
            if (existingItemRaw) {
              const existingItem = docToRow('item', existingItemRaw.id, existingItemRaw.data);
              const existingTaskRaw = await readDoc(tx, paths.task(wid, existingItem.task_id));
              return {
                status: 200,
                deduped: true,
                action_item: existingItem,
                task: existingTaskRaw ? docToRow('task', existingTaskRaw.id, existingTaskRaw.data) : null,
              };
            }
          }
        }
        const goalId = taskFields.goal_id ?? null;
        const goalRaw = goalId ? await readDoc(tx, paths.goal(wid, goalId)) : null;
        if (goalId && !goalRaw) throw new HttpError(400, `Unknown goal_id: ${goalId}`);
        if (goalRaw) {
          const goalRow = docToRow('goal', goalRaw.id, goalRaw.data);
          if (goalRow.locked || isModeGoal(goalRow)) {
            throw new HttpError(409, 'Cannot create a task under a locked mode goal', undefined, 'mode_goal_locked');
          }
        }
        const task = {
          id: taskId,
          title: taskFields.title,
          outcome: taskFields.outcome ?? null,
          acceptance: taskFields.acceptance ?? null,
          state: 'blocked_on_owner',
          project: taskFields.project ?? null,
          goal_id: goalId,
          parent_id: null,
          owner_agent: taskFields.owner_agent ?? null,
          owner_user_id: taskFields.owner_user_id ?? null,
          priority: taskFields.priority ?? DEFAULT_PRIORITY,
          next_check_at: null,
          condition: null,
          timeout_at: null,
          needs_by: taskFields.needs_by ?? null,
          last_checked_at: null,
          links: taskFields.links ?? '[]',
          action_item_id: itemId,
          completed_at: null,
          created_by: taskFields.created_by ?? actor,
          created_at: now,
          updated_at: now,
          workspace_id: wid,
          recurring: false,
          system_key: null,
          locked: false,
        };
        const item = {
          id: itemId,
          task_id: taskId,
          goal_id: goalId,
          headline: itemFields.headline,
          question: itemFields.question,
          context: itemFields.context ?? null,
          options: itemFields.options,
          kind: itemFields.kind,
          recommendation: itemFields.recommendation ?? null,
          needs_by: itemFields.needs_by ?? null,
          if_missed: itemFields.if_missed ?? null,
          amount: itemFields.amount ?? null,
          links: itemFields.links ?? '[]',
          dedupe_key: dedupeKey,
          status: 'open',
          answer: null,
          answer_option: null,
          answer_note: null,
          answered_at: null,
          answered_by: null,
          deferred_until: null,
          drop_reason: null,
          queue_task_id: itemFields.queue_task_id ?? null,
          source: itemFields.source ?? 'api',
          assignee_user_id: itemFields.assignee_user_id ?? null,
          created_by: actor,
          created_at: now,
          updated_at: now,
          workspace_id: wid,
        };
        const goalState = goalId ? await readGoalDerived(tx, goalId, [task]) : null;
        tx.set(refFor(paths.task(wid, taskId)), rowToDoc(fsClient, 'task', task));
        tx.set(refFor(paths.item(wid, itemId)), rowToDoc(fsClient, 'item', item));
        if (dedupeHash) {
          tx.set(refFor(paths.itemLock(wid, dedupeHash)), {
            item_id: itemId, task_id: taskId, dedupe_key: dedupeKey, created_at: now, workspace_id: wid,
          });
        }
        tx.set(refFor(paths.taskOpenLock(wid, taskId)), {
          item_id: itemId, task_id: taskId, created_at: now, workspace_id: wid,
        });
        writeTaskEvent(tx, {
          taskId, type: 'task_created', actor,
          data: { state: 'blocked_on_owner', title: task.title }, at: now,
        });
        if (task.owner_user_id) {
          writeTaskEvent(tx, {
            taskId,
            type: 'task_owner_set',
            actor: taskFields.owner_actor ?? actor,
            data: { old_user_id: null, new_user_id: task.owner_user_id, reason: 'create' },
            at: now,
          });
        }
        writeTaskEvent(tx, {
          taskId, actionItemId: itemId, type: 'action_item_created', actor,
          data: { headline: item.headline, kind: item.kind, dedupe_key: dedupeKey }, at: now,
        });
        if (item.assignee_user_id) {
          writeTaskEvent(tx, {
            taskId,
            actionItemId: itemId,
            type: 'action_item_assigned',
            actor: itemFields.assign_actor ?? actor,
            data: { old_user_id: null, new_user_id: item.assignee_user_id, reason: 'create' },
            at: now,
          });
        }
        if (isCountableTask(task)) adjustSummaryCountsForTask(summary.counts, task, 1);
        adjustSummaryCountsForItem(summary.counts, item, 1);
        updateQueueForChange(summary, { itemBefore: null, itemAfter: item, taskBefore: null, taskAfter: task });
        if (goalState && goalState.goalRow) {
          let counts = applyTaskDeltaToGoalCounts(goalState.goalRow.counts, null, task);
          counts = applyItemDeltaToGoalCounts(counts, null, item);
          const goalAfter = { ...goalState.goalRow, counts, updated_at: goalState.goalRow.updated_at };
          tx.set(refFor(paths.goal(wid, goalId)), rowToDoc(fsClient, 'goal', goalAfter));
          const candidates = derivedCandidatesFor(goalState.taskRows.map((t) => (t.id === taskId ? task : t)));
          const derived = derivedNextStepsText(candidates);
          const entry = goalEntryFromRow(goalAfter, derived, 'none');
          const explicit = typeof goalAfter.next_steps === 'string' ? goalAfter.next_steps.trim() : '';
          if (explicit) { entry.next_steps_effective = explicit; entry.next_steps_source = 'explicit'; }
          else if (derived) { entry.next_steps_effective = derived; entry.next_steps_source = 'derived'; }
          else { entry.next_steps_effective = null; entry.next_steps_source = 'none'; }
          const idx = summary.goals.findIndex((g) => g.id === goalId);
          if (idx >= 0) summary.goals[idx] = entry;
          else summary.goals.push(entry);
          summary.goals = sortGoalEntries(summary.goals).slice(0, SUMMARY_GOALS_CAP);
        }
        writeSummary(tx, summary, now);
        return { status: 201, deduped: false, action_item: item, task };
      });
    }

    async function patchGoal(id, { set, stateChange = null, actor, now, internal = false }) {
      return db.runTransaction(async (tx) => {
        const goalRaw = await readDoc(tx, paths.goal(wid, id));
        if (!goalRaw) throw new HttpError(404, 'Goal not found');
        const before = docToRow('goal', goalRaw.id, goalRaw.data);
        if (!internal && (before.locked || isModeGoal(before))) {
          const keys = Object.keys(set || {});
          const onlyCardFields = keys.length > 0
            && keys.every((k) => PULL_FORWARD_GOAL_CARD_FIELDS.includes(k));
          if (!isModeGoalCardEditable(before) || !onlyCardFields) {
            throw new HttpError(409, 'Pull forward mode goal is locked', undefined, 'mode_goal_locked');
          }
        }
        const hadFields = Object.keys(set).length > 0;
        const nextSet = { ...set };
        // metric_reached_at is set once on the first refresh where value >= target.
        // Clearing the binding (all three binding fields null) is the only way to clear it.
        if (Object.prototype.hasOwnProperty.call(nextSet, 'metric_reached_at')
            && before.metric_reached_at !== null && before.metric_reached_at !== undefined) {
          const clearingBinding = nextSet.metric_key === null && nextSet.metric_label === null
            && nextSet.metric_target === null;
          if (nextSet.metric_reached_at === null && !clearingBinding) {
            delete nextSet.metric_reached_at;
          } else if (nextSet.metric_reached_at !== null
              && nextSet.metric_reached_at !== before.metric_reached_at) {
            delete nextSet.metric_reached_at;
          }
        }
        if (Object.keys(nextSet).length === 0) {
          if (hadFields) return before;
          throw new HttpError(400, 'No updatable fields provided');
        }
        const summary = await readSummary(tx);
        const derived = await readGoalDerived(tx, id);
        const after = { ...before };
        for (const [k, v] of Object.entries(nextSet)) after[k] = v;
        after.workspace_id = before.workspace_id || wid;
        after.updated_at = now;
        tx.set(refFor(paths.goal(wid, id)), rowToDoc(fsClient, 'goal', after));

        const cols = Object.keys(nextSet);
        const otherChanged = cols.filter((c) => c !== 'state');
        if (stateChange) {
          writeGoalEvent(tx, {
            goalId: id, type: 'goal_status_updated', actor,
            data: { from: before.state, to: stateChange.to }, at: now,
          });
        }
        if (otherChanged.length > 0) {
          writeGoalEvent(tx, { goalId: id, type: 'goal_updated', actor, data: { fields: otherChanged }, at: now });
        }
        if (stateChange) {
          if (isCountableGoal(before)) adjustSummaryCountsForGoal(summary.counts, before, -1);
          if (isCountableGoal(after)) adjustSummaryCountsForGoal(summary.counts, after, 1);
        }
        updateGoalEntry(summary, after, derived ? derived.derivedRows : []);
        writeSummary(tx, summary, now);
        return after;
      });
    }

    function standingBrokenTaskRow(goal, id, actionItemId, evidence, now) {
      return {
        id,
        title: standingBrokenTaskTitle(goal),
        outcome: goal.condition
          ? `Keep this condition true: ${goal.condition}`
          : (goal.outcome ?? null),
        acceptance: 'The standing goal condition holds on the next check, with evidence.',
        state: 'blocked_on_owner',
        project: null,
        goal_id: goal.id,
        parent_id: null,
        owner_agent: goal.owner_agent ?? null,
        priority: goal.priority ?? DEFAULT_PRIORITY,
        next_check_at: null,
        condition: null,
        timeout_at: null,
        needs_by: null,
        last_checked_at: null,
        links: JSON.stringify(evidence || []),
        action_item_id: actionItemId,
        completed_at: null,
        created_by: STANDING_SYSTEM_ACTOR,
        created_at: now,
        updated_at: now,
        workspace_id: wid,
        recurring: false,
        system_key: null,
        locked: false,
      };
    }

    function standingBrokenItemRow(goal, id, taskId, note, evidence, dedupeKey, now) {
      return {
        id,
        task_id: taskId,
        goal_id: goal.id,
        headline: standingBrokenActionHeadline(goal),
        question: standingBrokenActionQuestion(goal, note, evidence),
        context: goal.condition ?? null,
        options: '[]',
        kind: 'action',
        recommendation: null,
        needs_by: null,
        if_missed: null,
        amount: null,
        links: JSON.stringify(evidence || []),
        attachments: '[]',
        dedupe_key: dedupeKey,
        status: 'open',
        answer: null,
        answer_option: null,
        answer_note: null,
        answered_at: null,
        answered_by: null,
        deferred_until: null,
        drop_reason: null,
        queue_task_id: null,
        source: 'standing-goal',
        created_by: STANDING_SYSTEM_ACTOR,
        created_at: now,
        updated_at: now,
        workspace_id: wid,
      };
    }

    function standingCheckErrorTaskRow(goal, id, actionItemId, now) {
      return {
        id,
        title: standingCheckErrorTaskTitle(goal),
        outcome: goal.condition
          ? `The standing goal check must run again without error: ${goal.condition}`
          : (goal.outcome ?? null),
        acceptance: 'The standing goal check runs again without error.',
        state: 'blocked_on_owner',
        project: null,
        goal_id: goal.id,
        parent_id: null,
        owner_agent: goal.owner_agent ?? null,
        priority: goal.priority ?? DEFAULT_PRIORITY,
        next_check_at: null,
        condition: null,
        timeout_at: null,
        needs_by: null,
        last_checked_at: null,
        links: '[]',
        action_item_id: actionItemId,
        completed_at: null,
        created_by: STANDING_SYSTEM_ACTOR,
        created_at: now,
        updated_at: now,
        workspace_id: wid,
        recurring: false,
        system_key: null,
        locked: false,
      };
    }

    function standingCheckErrorItemRow(goal, id, taskId, error, consecutive, dedupeKey, now) {
      return {
        id,
        task_id: taskId,
        goal_id: goal.id,
        headline: standingCheckErrorActionHeadline(goal),
        question: standingCheckErrorActionQuestion(goal, error, consecutive),
        context: goal.condition ?? null,
        options: '[]',
        kind: 'action',
        recommendation: null,
        needs_by: null,
        if_missed: null,
        amount: null,
        links: '[]',
        attachments: '[]',
        dedupe_key: dedupeKey,
        status: 'open',
        answer: null,
        answer_option: null,
        answer_note: null,
        answered_at: null,
        answered_by: null,
        deferred_until: null,
        drop_reason: null,
        queue_task_id: null,
        source: 'standing-goal',
        created_by: STANDING_SYSTEM_ACTOR,
        created_at: now,
        updated_at: now,
        workspace_id: wid,
      };
    }

    function sortTaskRows(a, b) {
      return a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1
        : (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    }

    function mergedTaskRows(derived, updatedTask, newTask) {
      const rows = derived && Array.isArray(derived.taskRows) ? derived.taskRows.slice() : [];
      if (updatedTask) {
        const idx = rows.findIndex((t) => t.id === updatedTask.id);
        if (idx >= 0) rows[idx] = updatedTask;
        else rows.push(updatedTask);
      }
      if (newTask) rows.push(newTask);
      return rows;
    }

    // Record one standing-goal check: append the history entry, update the last_* cache,
    // clear check-error state, and on `broken` ensure one linked fix task plus one deduped
    // action item in the same transaction. Callers (server) validate the payload first.
    async function recordGoalCheck({ goalId, result, note, evidence, checkedAt, actor, now }) {
      return db.runTransaction(async (tx) => {
        const goalRaw = await readDoc(tx, paths.goal(wid, goalId));
        if (!goalRaw) throw new HttpError(404, 'Goal not found');
        const before = docToRow('goal', goalRaw.id, goalRaw.data);
        const summary = await readSummary(tx);
        const derived = await readGoalDerived(tx, goalId);
        // Read goal events up front (transactions require all reads before writes) so the
        // last_* cache can be the newest check by checked_at.
        const checkEventDocs = await queryDocs(tx, col.goalEvents(wid).where('goal_id', '==', goalId));
        let newestPrior = null;
        let newestPriorMs = -Infinity;
        for (const d of checkEventDocs) {
          const evRow = d.data || {};
          if (evRow.type !== 'goal_checked') continue;
          const dd = evRow.data || {};
          const ms = Date.parse(dd.checked_at || evRow.created_at || '');
          if (Number.isFinite(ms) && ms > newestPriorMs) { newestPrior = dd; newestPriorMs = ms; }
        }

        let existingTask = null;
        let existingTaskBefore = null;
        let newTask = null;
        let newItem = null;
        let reuseItem = null;
        let closedDedupeItem = null;
        let brokenTaskId = null;
        let brokenActionItemId = null;
        let dedupeKey = null;
        let dedupeHash = null;
        let taskEvent = false;

        if (result === 'broken') {
          dedupeKey = standingBrokenDedupeKey(goalId);
          dedupeHash = sha256Hex(dedupeKey);
          const taskTitle = standingBrokenTaskTitle(before);
          if (before.broken_task_id) {
            const raw = await readDoc(tx, paths.task(wid, before.broken_task_id));
            if (raw) {
              const t = docToRow('task', raw.id, raw.data);
              if (!TERMINAL_STATES.has(t.state)) existingTask = t;
            }
          }
          if (!existingTask) {
            const taskDocs = await queryDocs(tx, col.tasks(wid).where('goal_id', '==', goalId));
            const candidates = taskDocs
              .map((d) => docToRow('task', d.id, d.data))
              .filter((t) => !TERMINAL_STATES.has(t.state)
                && t.created_by === STANDING_SYSTEM_ACTOR
                && t.title === taskTitle)
              .sort(sortTaskRows);
            existingTask = candidates[0] || null;
          }
          const lockRaw = await readDoc(tx, paths.itemLock(wid, dedupeHash));
          let dedupeItem = null;
          if (lockRaw && lockRaw.data.item_id) {
            const raw = await readDoc(tx, paths.item(wid, lockRaw.data.item_id));
            if (raw) dedupeItem = docToRow('item', raw.id, raw.data);
          }
          let openDedupeItem = null;
          if (dedupeItem) {
            if (dedupeItem.status === 'open' || dedupeItem.status === 'deferred') openDedupeItem = dedupeItem;
            else closedDedupeItem = dedupeItem;
          }
          if (openDedupeItem) {
            const tRaw = await readDoc(tx, paths.task(wid, openDedupeItem.task_id));
            if (tRaw) {
              const t = docToRow('task', tRaw.id, tRaw.data);
              if (!TERMINAL_STATES.has(t.state) && (!existingTask || t.id !== existingTask.id)) {
                existingTask = t;
              }
            }
          }
          if (existingTask) {
            existingTaskBefore = existingTask;
            const openLockRaw = await readDoc(tx, paths.taskOpenLock(wid, existingTask.id));
            if (openLockRaw && openLockRaw.data.item_id) {
              const raw = await readDoc(tx, paths.item(wid, openLockRaw.data.item_id));
              if (raw) {
                const it = docToRow('item', raw.id, raw.data);
                if (it.status === 'open' || it.status === 'deferred') reuseItem = it;
              }
            }
            if (openDedupeItem) reuseItem = openDedupeItem;
            const currentLinks = parseJson(existingTask.links, []);
            const nextLinks = appendUniqueStrings(
              Array.isArray(currentLinks) ? currentLinks : [],
              evidence,
            );
            existingTask = {
              ...existingTask,
              links: JSON.stringify(nextLinks),
              updated_at: now,
              workspace_id: existingTask.workspace_id || wid,
            };
            taskEvent = true;
            if (!reuseItem) {
              const itemId = newId('act');
              newItem = standingBrokenItemRow(before, itemId, existingTask.id, note, evidence, dedupeKey, now);
              existingTask = {
                ...existingTask,
                state: 'blocked_on_owner',
                action_item_id: itemId,
                next_check_at: null,
                updated_at: now,
              };
            } else if (existingTask.state !== 'blocked_on_owner' || existingTask.action_item_id !== reuseItem.id) {
              existingTask = {
                ...existingTask,
                state: 'blocked_on_owner',
                action_item_id: reuseItem.id,
                next_check_at: null,
                updated_at: now,
              };
            }
            brokenTaskId = existingTask.id;
            brokenActionItemId = reuseItem ? reuseItem.id : newItem.id;
          } else {
            const taskId = newId('tsk');
            const itemId = newId('act');
            newItem = standingBrokenItemRow(before, itemId, taskId, note, evidence, dedupeKey, now);
            newTask = standingBrokenTaskRow(before, taskId, itemId, evidence, now);
            brokenTaskId = taskId;
            brokenActionItemId = itemId;
          }
        }

        // --- writes ---------------------------------------------------------
        if (newItem && closedDedupeItem) {
          const rekeyed = {
            ...closedDedupeItem,
            dedupe_key: `${dedupeKey}#closed#${closedDedupeItem.id}`,
            updated_at: now,
            workspace_id: closedDedupeItem.workspace_id || wid,
          };
          tx.set(refFor(paths.item(wid, closedDedupeItem.id)), rowToDoc(fsClient, 'item', rekeyed));
        }

        let goalCountsAfter = (derived && derived.goalRow && derived.goalRow.counts)
          || before.counts
          || emptyGoalCounts();

        if (result === 'broken') {
          if (existingTask) {
            tx.set(refFor(paths.task(wid, existingTask.id)), rowToDoc(fsClient, 'task', existingTask));
            if (taskEvent) {
              writeTaskEvent(tx, {
                taskId: existingTask.id,
                type: 'standing_goal_evidence',
                actor,
                data: { goal_id: goalId, result: 'broken', checked_at: checkedAt, note, evidence },
                at: now,
              });
            }
            if (existingTaskBefore && existingTaskBefore.state !== existingTask.state) {
              writeTaskEvent(tx, {
                taskId: existingTask.id,
                actionItemId: existingTask.action_item_id,
                type: 'task_transitioned',
                actor,
                data: { from: existingTaskBefore.state, to: existingTask.state, reason: 'standing goal broken' },
                at: now,
              });
              adjustSummaryCountsForTask(summary.counts, existingTaskBefore, -1);
              adjustSummaryCountsForTask(summary.counts, existingTask, 1);
              goalCountsAfter = applyTaskDeltaToGoalCounts(goalCountsAfter, existingTaskBefore, existingTask);
            }
            if (newItem) {
              tx.set(refFor(paths.item(wid, newItem.id)), rowToDoc(fsClient, 'item', newItem));
              tx.set(refFor(paths.itemLock(wid, dedupeHash)), {
                item_id: newItem.id, task_id: existingTask.id, dedupe_key: dedupeKey, created_at: now, workspace_id: wid,
              });
              tx.set(refFor(paths.taskOpenLock(wid, existingTask.id)), {
                item_id: newItem.id, task_id: existingTask.id, created_at: now, workspace_id: wid,
              });
              writeTaskEvent(tx, {
                taskId: existingTask.id,
                actionItemId: newItem.id,
                type: 'action_item_created',
                actor,
                data: { headline: newItem.headline, kind: newItem.kind, dedupe_key: newItem.dedupe_key },
                at: now,
              });
              adjustSummaryCountsForItem(summary.counts, null, newItem);
              goalCountsAfter = applyItemDeltaToGoalCounts(goalCountsAfter, null, newItem);
              updateQueueForChange(summary, {
                itemBefore: null, itemAfter: newItem, taskBefore: existingTaskBefore, taskAfter: existingTask,
              });
            } else if (existingTaskBefore && existingTaskBefore.state !== existingTask.state) {
              updateQueueForChange(summary, {
                itemBefore: reuseItem, itemAfter: reuseItem, taskBefore: existingTaskBefore, taskAfter: existingTask,
              });
            }
          } else if (newTask && newItem) {
            tx.set(refFor(paths.task(wid, newTask.id)), rowToDoc(fsClient, 'task', newTask));
            tx.set(refFor(paths.item(wid, newItem.id)), rowToDoc(fsClient, 'item', newItem));
            tx.set(refFor(paths.itemLock(wid, dedupeHash)), {
              item_id: newItem.id, task_id: newTask.id, dedupe_key: dedupeKey, created_at: now, workspace_id: wid,
            });
            tx.set(refFor(paths.taskOpenLock(wid, newTask.id)), {
              item_id: newItem.id, task_id: newTask.id, created_at: now, workspace_id: wid,
            });
            writeTaskEvent(tx, {
              taskId: newTask.id, type: 'task_created', actor,
              data: { state: newTask.state, title: newTask.title }, at: now,
            });
            writeTaskEvent(tx, {
              taskId: newTask.id, actionItemId: newItem.id, type: 'action_item_created', actor,
              data: { headline: newItem.headline, kind: newItem.kind, dedupe_key: newItem.dedupe_key }, at: now,
            });
            if (isCountableTask(newTask)) adjustSummaryCountsForTask(summary.counts, newTask, 1);
            goalCountsAfter = applyTaskDeltaToGoalCounts(goalCountsAfter, null, newTask);
            adjustSummaryCountsForItem(summary.counts, null, newItem);
            goalCountsAfter = applyItemDeltaToGoalCounts(goalCountsAfter, null, newItem);
            updateQueueForChange(summary, {
              itemBefore: null, itemAfter: newItem, taskBefore: null, taskAfter: newTask,
            });
          }
        }

        const data = {
          result,
          note,
          evidence,
          checked_at: checkedAt,
          broken_task_id: result === 'broken' ? brokenTaskId : null,
          broken_action_item_id: result === 'broken' ? brokenActionItemId : null,
        };
        // The last_* cache is the newest check by checked_at (same order the UI shows),
        // so a backdated checked_at never becomes the cached result ahead of a newer check.
        const newestMs = Number.isFinite(Date.parse(data.checked_at)) ? Date.parse(data.checked_at) : -Infinity;
        const newest = newestPrior && newestPriorMs > newestMs ? newestPrior : data;
        const after = {
          ...before,
          last_checked_at: newest.checked_at ?? checkedAt,
          last_result: newest.result ?? result,
          last_check_note: newest.note ?? null,
          last_check_error: null,
          last_check_error_at: null,
          consecutive_check_errors: 0,
          broken_task_id: newest.broken_task_id ?? null,
          broken_action_item_id: newest.broken_action_item_id ?? null,
          counts: goalCountsAfter,
          updated_at: now,
          workspace_id: before.workspace_id || wid,
        };
        tx.set(refFor(paths.goal(wid, goalId)), rowToDoc(fsClient, 'goal', after));
        const checkEventId = writeGoalEvent(tx, {
          goalId, type: 'goal_checked', actor, data, at: now,
        });
        const candidates = derivedCandidatesFor(
          mergedTaskRows(derived, existingTask, newTask)
        );
        updateGoalEntry(summary, after, candidates);
        writeSummary(tx, summary, now);
        return {
          goalRow: after,
          checkRow: {
            id: checkEventId,
            goal_id: goalId,
            type: 'goal_checked',
            actor,
            data: normalizeUndefined(data),
            created_at: now,
          },
        };
      });
    }

    // Record one check error: never advances last_checked_at / last_result / last_check_note.
    // After 3 consecutive errors ensure one deduped action item for the owner.
    async function recordGoalCheckError({ goalId, error, checkedAt, actor, now }) {
      return db.runTransaction(async (tx) => {
        const goalRaw = await readDoc(tx, paths.goal(wid, goalId));
        if (!goalRaw) throw new HttpError(404, 'Goal not found');
        const before = docToRow('goal', goalRaw.id, goalRaw.data);
        const summary = await readSummary(tx);
        const derived = await readGoalDerived(tx, goalId);
        const consecutive = Number(before.consecutive_check_errors || 0) + 1;

        let escalation = null;
        if (consecutive >= STANDING_CHECK_ERROR_ESCALATE_AFTER) {
          const dedupeKey = standingCheckErrorsDedupeKey(goalId);
          const dedupeHash = sha256Hex(dedupeKey);
          const lockRaw = await readDoc(tx, paths.itemLock(wid, dedupeHash));
          let dedupeItem = null;
          if (lockRaw && lockRaw.data.item_id) {
            const raw = await readDoc(tx, paths.item(wid, lockRaw.data.item_id));
            if (raw) dedupeItem = docToRow('item', raw.id, raw.data);
          }
          let openDedupe = null;
          let closedDedupe = null;
          if (dedupeItem) {
            if (dedupeItem.status === 'open' || dedupeItem.status === 'deferred') openDedupe = dedupeItem;
            else closedDedupe = dedupeItem;
          }
          const taskTitle = standingCheckErrorTaskTitle(before);
          let task = null;
          if (openDedupe) {
            const tRaw = await readDoc(tx, paths.task(wid, openDedupe.task_id));
            if (tRaw) {
              const t = docToRow('task', tRaw.id, tRaw.data);
              if (!TERMINAL_STATES.has(t.state)) task = t;
            }
            if (!task) {
              closedDedupe = openDedupe;
              openDedupe = null;
            }
          }
          if (!task) {
            const taskDocs = await queryDocs(tx, col.tasks(wid).where('goal_id', '==', goalId));
            const candidates = taskDocs
              .map((d) => docToRow('task', d.id, d.data))
              .filter((t) => !TERMINAL_STATES.has(t.state)
                && t.created_by === STANDING_SYSTEM_ACTOR
                && t.title === taskTitle)
              .sort(sortTaskRows);
            task = candidates[0] || null;
          }
          if (task) {
            const taskBefore = task;
            let openItem = openDedupe;
            if (!openItem) {
              const openLockRaw = await readDoc(tx, paths.taskOpenLock(wid, task.id));
              if (openLockRaw && openLockRaw.data.item_id) {
                const raw = await readDoc(tx, paths.item(wid, openLockRaw.data.item_id));
                if (raw) {
                  const it = docToRow('item', raw.id, raw.data);
                  if (it.status === 'open' || it.status === 'deferred') openItem = it;
                }
              }
            }
            let newItem = null;
            let taskAfter = task;
            if (!openItem) {
              const itemId = newId('act');
              newItem = standingCheckErrorItemRow(before, itemId, task.id, error, consecutive, dedupeKey, now);
              taskAfter = {
                ...task, state: 'blocked_on_owner', action_item_id: itemId,
                next_check_at: null, updated_at: now, workspace_id: task.workspace_id || wid,
              };
            } else if (task.state !== 'blocked_on_owner' || task.action_item_id !== openItem.id) {
              taskAfter = {
                ...task, state: 'blocked_on_owner', action_item_id: openItem.id,
                next_check_at: null, updated_at: now, workspace_id: task.workspace_id || wid,
              };
            }
            escalation = {
              task, taskBefore, taskAfter, openItem, newItem, closedDedupe, dedupeKey, dedupeHash,
            };
          } else {
            const taskId = newId('tsk');
            const itemId = newId('act');
            const newTask = standingCheckErrorTaskRow(before, taskId, itemId, now);
            const newItem = standingCheckErrorItemRow(before, itemId, taskId, error, consecutive, dedupeKey, now);
            escalation = {
              task: null, taskBefore: null, taskAfter: newTask, openItem: null, newItem,
              newTask, closedDedupe, dedupeKey, dedupeHash,
            };
          }
        }

        let goalCountsAfter = (derived && derived.goalRow && derived.goalRow.counts)
          || before.counts
          || emptyGoalCounts();
        let taskForDerived = null;
        let newTaskForDerived = null;

        if (escalation) {
          if (escalation.newItem && escalation.closedDedupe) {
            const rekeyed = {
              ...escalation.closedDedupe,
              dedupe_key: `${escalation.dedupeKey}#closed#${escalation.closedDedupe.id}`,
              updated_at: now,
              workspace_id: escalation.closedDedupe.workspace_id || wid,
            };
            tx.set(refFor(paths.item(wid, escalation.closedDedupe.id)), rowToDoc(fsClient, 'item', rekeyed));
          }
          if (escalation.newTask) {
            const newTask = escalation.newTask;
            const newItem = escalation.newItem;
            tx.set(refFor(paths.task(wid, newTask.id)), rowToDoc(fsClient, 'task', newTask));
            tx.set(refFor(paths.item(wid, newItem.id)), rowToDoc(fsClient, 'item', newItem));
            tx.set(refFor(paths.itemLock(wid, escalation.dedupeHash)), {
              item_id: newItem.id, task_id: newTask.id, dedupe_key: escalation.dedupeKey,
              created_at: now, workspace_id: wid,
            });
            tx.set(refFor(paths.taskOpenLock(wid, newTask.id)), {
              item_id: newItem.id, task_id: newTask.id, created_at: now, workspace_id: wid,
            });
            writeTaskEvent(tx, {
              taskId: newTask.id, type: 'task_created', actor,
              data: { state: newTask.state, title: newTask.title }, at: now,
            });
            writeTaskEvent(tx, {
              taskId: newTask.id, actionItemId: newItem.id, type: 'action_item_created', actor,
              data: { headline: newItem.headline, kind: newItem.kind, dedupe_key: newItem.dedupe_key }, at: now,
            });
            if (isCountableTask(newTask)) adjustSummaryCountsForTask(summary.counts, newTask, 1);
            goalCountsAfter = applyTaskDeltaToGoalCounts(goalCountsAfter, null, newTask);
            adjustSummaryCountsForItem(summary.counts, null, newItem);
            goalCountsAfter = applyItemDeltaToGoalCounts(goalCountsAfter, null, newItem);
            updateQueueForChange(summary, {
              itemBefore: null, itemAfter: newItem, taskBefore: null, taskAfter: newTask,
            });
            newTaskForDerived = newTask;
          } else {
            const { taskBefore, taskAfter, newItem, openItem } = escalation;
            tx.set(refFor(paths.task(wid, taskAfter.id)), rowToDoc(fsClient, 'task', taskAfter));
            if (taskBefore.state !== taskAfter.state) {
              writeTaskEvent(tx, {
                taskId: taskAfter.id,
                actionItemId: taskAfter.action_item_id,
                type: 'task_transitioned',
                actor,
                data: { from: taskBefore.state, to: taskAfter.state, reason: 'standing goal check error' },
                at: now,
              });
              adjustSummaryCountsForTask(summary.counts, taskBefore, -1);
              adjustSummaryCountsForTask(summary.counts, taskAfter, 1);
              goalCountsAfter = applyTaskDeltaToGoalCounts(goalCountsAfter, taskBefore, taskAfter);
            }
            if (newItem) {
              tx.set(refFor(paths.item(wid, newItem.id)), rowToDoc(fsClient, 'item', newItem));
              tx.set(refFor(paths.itemLock(wid, escalation.dedupeHash)), {
                item_id: newItem.id, task_id: taskAfter.id, dedupe_key: escalation.dedupeKey,
                created_at: now, workspace_id: wid,
              });
              tx.set(refFor(paths.taskOpenLock(wid, taskAfter.id)), {
                item_id: newItem.id, task_id: taskAfter.id, created_at: now, workspace_id: wid,
              });
              writeTaskEvent(tx, {
                taskId: taskAfter.id, actionItemId: newItem.id, type: 'action_item_created', actor,
                data: { headline: newItem.headline, kind: newItem.kind, dedupe_key: newItem.dedupe_key },
                at: now,
              });
              adjustSummaryCountsForItem(summary.counts, null, newItem);
              goalCountsAfter = applyItemDeltaToGoalCounts(goalCountsAfter, null, newItem);
              updateQueueForChange(summary, {
                itemBefore: null, itemAfter: newItem, taskBefore, taskAfter,
              });
            } else if (taskBefore.state !== taskAfter.state) {
              updateQueueForChange(summary, {
                itemBefore: openItem, itemAfter: openItem, taskBefore, taskAfter,
              });
            }
            taskForDerived = taskAfter;
          }
        }

        const data = { error, checked_at: checkedAt };
        const after = {
          ...before,
          last_check_error: error,
          last_check_error_at: checkedAt,
          consecutive_check_errors: consecutive,
          counts: goalCountsAfter,
          updated_at: now,
          workspace_id: before.workspace_id || wid,
        };
        tx.set(refFor(paths.goal(wid, goalId)), rowToDoc(fsClient, 'goal', after));
        const eventId = writeGoalEvent(tx, {
          goalId, type: 'goal_check_error', actor, data, at: now,
        });
        const candidates = derivedCandidatesFor(
          mergedTaskRows(derived, taskForDerived, newTaskForDerived)
        );
        updateGoalEntry(summary, after, candidates);
        writeSummary(tx, summary, now);
        return {
          goalRow: after,
          eventRow: {
            id: eventId,
            goal_id: goalId,
            type: 'goal_check_error',
            actor,
            data: normalizeUndefined(data),
            created_at: now,
          },
        };
      });
    }

    async function createTask({ id, fields, actor, now }) {
      return db.runTransaction(async (tx) => {
        const summary = await readSummary(tx);
        const parentId = fields.parent_id ?? null;
        if (parentId !== null && typeof parentId !== 'string') {
          throw new HttpError(400, 'parent_id must be a string or null', undefined, 'invalid_parent_id');
        }
        let goalId = fields.goal_id ?? null;
        let project = fields.project ?? null;
        if (parentId !== null) {
          if (parentId === id) {
            throw new HttpError(400, 'A task cannot be its own parent', undefined, 'parent_cycle');
          }
          const parentRaw = await readDoc(tx, paths.task(wid, parentId));
          if (!parentRaw) {
            throw new HttpError(400, `Unknown parent_id: ${parentId}`, undefined, 'unknown_parent_id');
          }
          const parentRow = docToRow('task', parentRaw.id, parentRaw.data);
          if (parentRow.parent_id) {
            throw new HttpError(400, 'Task hierarchy max depth is 2', undefined, 'max_depth_exceeded');
          }
          if (TERMINAL_STATES.has(parentRow.state)) {
            throw new HttpError(409, 'Cannot add a child to a terminal parent task', undefined, 'parent_is_terminal');
          }
          const goalOmitted = fields.goal_id_provided === false
            || (fields.goal_id_provided === undefined && fields.goal_id === undefined);
          if (goalOmitted) {
            goalId = parentRow.goal_id ?? null;
          } else if ((goalId ?? null) !== (parentRow.goal_id ?? null)) {
            throw new HttpError(400, 'Child goal_id must match the parent task goal_id', undefined, 'parent_goal_mismatch');
          }
          const projectOmitted = fields.project_provided === false
            || (fields.project_provided === undefined && fields.project === undefined);
          if (projectOmitted) {
            project = parentRow.project ?? null;
          } else if ((project ?? null) !== (parentRow.project ?? null)) {
            throw new HttpError(400, 'Child project must match the parent task project', undefined, 'parent_project_mismatch');
          }
          const children = await readChildren(tx, parentId);
          if (children.length >= MAX_SUBTASKS) {
            throw new HttpError(409, `A task may have at most ${MAX_SUBTASKS} sub-stories`, undefined, 'too_many_subtasks');
          }
        }
        let goalState = null;
        if (goalId) {
          goalState = await readGoalDerived(tx, goalId);
          if (!goalState || !goalState.goalRow) throw new HttpError(400, `Unknown goal_id: ${goalId}`);
          if (goalState.goalRow.locked || isModeGoal(goalState.goalRow)) {
            throw new HttpError(409, 'Cannot create a task under a locked mode goal', undefined, 'mode_goal_locked');
          }
        }
        const row = {
          id,
          title: fields.title,
          outcome: fields.outcome,
          acceptance: fields.acceptance,
          state: fields.state,
          project,
          goal_id: goalId,
          parent_id: parentId,
          owner_agent: fields.owner_agent,
          owner_user_id: fields.owner_user_id ?? null,
          priority: fields.priority ?? DEFAULT_PRIORITY,
          next_check_at: fields.next_check_at,
          condition: fields.condition,
          timeout_at: fields.timeout_at,
          needs_by: fields.needs_by,
          last_checked_at: fields.last_checked_at,
          links: fields.links,
          action_item_id: null,
          completed_at: fields.state === 'done' ? now : null,
          created_by: fields.created_by,
          created_at: now,
          updated_at: now,
          workspace_id: wid,
          recurring: Boolean(fields.recurring),
          system_key: fields.system_key ?? null,
          locked: Boolean(fields.locked),
        };
        tx.set(refFor(paths.task(wid, id)), rowToDoc(fsClient, 'task', row));
        writeTaskEvent(tx, { taskId: id, type: 'task_created', actor, data: { state: row.state, title: row.title }, at: now });
        if (row.owner_user_id) {
          writeTaskEvent(tx, {
            taskId: id,
            type: 'task_owner_set',
            actor: fields.owner_actor ?? actor,
            data: { old_user_id: null, new_user_id: row.owner_user_id, reason: 'create' },
            at: now,
          });
        }

        if (isCountableTask(row)) adjustSummaryCountsForTask(summary.counts, row, 1);
        if (goalState && goalState.goalRow) {
          const goalAfter = {
            ...goalState.goalRow,
            counts: applyTaskDeltaToGoalCounts(goalState.goalRow.counts, null, row),
            updated_at: goalState.goalRow.updated_at,
          };
          tx.set(refFor(paths.goal(wid, row.goal_id)), rowToDoc(fsClient, 'goal', goalAfter));
          const candidates = derivedCandidatesFor(goalState.taskRows.concat([row]));
          for (const t of candidates) {
            const prev = goalState.derivedRows.find((d) => d.id === t.id);
            if (prev && prev.item_headline) { t.item_headline = prev.item_headline; t.item_needs_by = prev.item_needs_by; }
          }
          const derived = derivedNextStepsText(candidates);
          updateGoalEntry(summary, goalAfter, candidates);
          const entry = summary.goals.find((g) => g.id === goalAfter.id);
          if (entry) {
            const explicit = typeof goalAfter.next_steps === 'string' ? goalAfter.next_steps.trim() : '';
            if (explicit) { entry.next_steps_effective = explicit; entry.next_steps_source = 'explicit'; }
            else if (derived) { entry.next_steps_effective = derived; entry.next_steps_source = 'derived'; }
            else { entry.next_steps_effective = null; entry.next_steps_source = 'none'; }
          }
        }
        writeSummary(tx, summary, now);
        return row;
      });
    }

    async function patchTask(id, { set, changedCols, actor, now, internal = false }) {
      return db.runTransaction(async (tx) => {
        const taskRaw = await readDoc(tx, paths.task(wid, id));
        if (!taskRaw) throw new HttpError(404, 'Task not found');
        const before = docToRow('task', taskRaw.id, taskRaw.data);
        if (!internal && isSystemTask(before)) {
          throw new HttpError(409, 'System task is locked', undefined, 'system_task_locked');
        }
        const summary = await readSummary(tx);
        const after = { ...before };
        for (const [k, v] of Object.entries(set)) after[k] = v;
        after.workspace_id = before.workspace_id || wid;
        after.updated_at = now;
        const has = (key) => Object.prototype.hasOwnProperty.call(set, key);
        const beforeParent = before.parent_id ?? null;
        const newParent = after.parent_id ?? null;
        if (newParent !== null && typeof newParent !== 'string') {
          throw new HttpError(400, 'parent_id must be a string or null', undefined, 'invalid_parent_id');
        }
        if (newParent === id) {
          throw new HttpError(400, 'A task cannot be its own parent', undefined, 'parent_cycle');
        }
        const parentChanged = has('parent_id') && newParent !== beforeParent;
        const goalChanged = has('goal_id') && (after.goal_id ?? null) !== (before.goal_id ?? null);
        const projectChanged = has('project') && (after.project ?? null) !== (before.project ?? null);
        const children = await readChildren(tx, id);
        if (parentChanged && children.length > 0) {
          throw new HttpError(409, 'Task has children; detach or move them first', undefined, 'task_has_children');
        }
        if ((goalChanged || projectChanged) && children.length > 0) {
          throw new HttpError(409, 'Task has children; goal_id and project cannot change', undefined, 'task_has_children');
        }
        if (newParent !== null && (parentChanged || goalChanged || projectChanged)) {
          const parentRaw = await readDoc(tx, paths.task(wid, newParent));
          if (!parentRaw) {
            throw new HttpError(400, `Unknown parent_id: ${newParent}`, undefined, 'unknown_parent_id');
          }
          const parentRow = docToRow('task', parentRaw.id, parentRaw.data);
          if (parentRow.parent_id === id) {
            throw new HttpError(400, 'Parent would create a cycle', undefined, 'parent_cycle');
          }
          if (parentChanged) {
            if (parentRow.parent_id) {
              throw new HttpError(400, 'Task hierarchy max depth is 2', undefined, 'max_depth_exceeded');
            }
            if (TERMINAL_STATES.has(parentRow.state)) {
              throw new HttpError(409, 'Cannot reparent under a terminal parent task', undefined, 'parent_is_terminal');
            }
          }
          if ((parentChanged || goalChanged) && (after.goal_id ?? null) !== (parentRow.goal_id ?? null)) {
            throw new HttpError(400, 'Child goal_id must match the parent task goal_id', undefined, 'parent_goal_mismatch');
          }
          if ((parentChanged || projectChanged) && (after.project ?? null) !== (parentRow.project ?? null)) {
            throw new HttpError(400, 'Child project must match the parent task project', undefined, 'parent_project_mismatch');
          }
          if (parentChanged) {
            const newParentChildren = await readChildren(tx, newParent);
            if (newParentChildren.length >= MAX_SUBTASKS) {
              throw new HttpError(409, `A task may have at most ${MAX_SUBTASKS} sub-stories`, undefined, 'too_many_subtasks');
            }
          }
        }
        const goalIds = new Set([before.goal_id, after.goal_id].filter(Boolean));
        const goalStates = {};
        for (const gid of goalIds) goalStates[gid] = await readGoalDerived(tx, gid, [after]);
        // Also refresh open items for this task in the summary queue if present.
        // Read inside the transaction so concurrent item changes retry this patch.
        const itemDocs = await queryDocs(tx, col.items(wid).where('task_id', '==', id));
        const items = itemDocs.map((d) => docToRow('item', d.id, d.data));

        tx.set(refFor(paths.task(wid, id)), rowToDoc(fsClient, 'task', after));
        writeTaskEvent(tx, {
          taskId: id, type: 'task_updated', actor, data: { fields: changedCols }, at: now,
        });
        if (goalChanged) {
          for (const item of items) {
            const itemAfter = { ...item, goal_id: after.goal_id ?? null, workspace_id: item.workspace_id || wid, updated_at: now };
            tx.set(refFor(paths.item(wid, item.id)), rowToDoc(fsClient, 'item', itemAfter));
          }
        }

        for (const gid of goalIds) {
          const gs = goalStates[gid];
          if (!gs || !gs.goalRow) continue;
          let counts = gs.goalRow.counts || emptyGoalCounts();
          if (before.goal_id === gid) {
            counts = adjustGoalCountsForTask({ ...counts }, before, -1);
            if (goalChanged) {
              for (const item of items) counts = adjustGoalCountsForItem({ ...counts }, item, -1);
            }
          }
          if (after.goal_id === gid) {
            counts = adjustGoalCountsForTask({ ...counts }, after, 1);
            if (goalChanged) {
              for (const item of items) counts = adjustGoalCountsForItem({ ...counts }, item, 1);
            }
          }
          const goalAfter = { ...gs.goalRow, counts, updated_at: gs.goalRow.updated_at };
          tx.set(refFor(paths.goal(wid, gid)), rowToDoc(fsClient, 'goal', goalAfter));
          const mergedTasks = gs.taskRows
            .map((t) => (t.id === after.id ? after : t))
            .filter((t) => t.goal_id === gid);
          if (after.goal_id === gid && !mergedTasks.some((t) => t.id === after.id)) mergedTasks.push(after);
          const candidates = derivedCandidatesFor(mergedTasks);
          for (const t of candidates) {
            if (t.state === 'blocked_on_owner' && t.action_item_id) {
              const it = items.find((i) => i.id === t.action_item_id);
              if (it && (it.status === 'open' || it.status === 'deferred')) {
                t.item_headline = it.headline;
                t.item_needs_by = it.needs_by;
              }
            }
          }
          const derived = derivedNextStepsText(candidates);
          const entry = goalEntryFromRow(goalAfter, derived, 'none');
          const explicit = typeof goalAfter.next_steps === 'string' ? goalAfter.next_steps.trim() : '';
          if (explicit) { entry.next_steps_effective = explicit; entry.next_steps_source = 'explicit'; }
          else if (derived) { entry.next_steps_effective = derived; entry.next_steps_source = 'derived'; }
          else { entry.next_steps_effective = null; entry.next_steps_source = 'none'; }
          const idx = summary.goals.findIndex((g) => g.id === gid);
          if (idx >= 0) summary.goals[idx] = entry;
          else summary.goals.push(entry);
        }
        summary.goals = sortGoalEntries(summary.goals).slice(0, SUMMARY_GOALS_CAP);
        touchTaskInQueue(summary, after);
        writeSummary(tx, summary, now);
        return after;
      });
    }

    async function patchTaskOwner(id, { newOwnerId = null, actor = 'api', reason = null, now = nowIso(), guard = null } = {}) {
      return db.runTransaction(async (tx) => {
        const taskRaw = await readDoc(tx, paths.task(wid, id));
        if (!taskRaw) throw new HttpError(404, 'Task not found');
        const before = docToRow('task', taskRaw.id, taskRaw.data);
        if (isSystemTask(before)) {
          throw new HttpError(409, 'System task is locked', undefined, 'system_task_locked');
        }
        const oldOwner = before.owner_user_id ?? null;
        const nextOwner = newOwnerId ?? null;
        if (nextOwner === oldOwner) {
          return { task: before, changed: false, action_items_changed: 0 };
        }
        if (typeof guard === 'function') guard(before, oldOwner);
        const summary = await readSummary(tx);
        const itemDocs = await queryDocs(tx, col.items(wid).where('task_id', '==', id));
        const items = itemDocs.map((d) => docToRow('item', d.id, d.data));
        const after = {
          ...before,
          owner_user_id: nextOwner,
          updated_at: now,
          workspace_id: before.workspace_id || wid,
        };
        tx.set(refFor(paths.task(wid, id)), rowToDoc(fsClient, 'task', after));
        writeTaskEvent(tx, {
          taskId: id,
          type: nextOwner === null ? 'task_owner_cleared' : 'task_owner_set',
          actor,
          data: { old_user_id: oldOwner, new_user_id: nextOwner, reason: reason ?? null },
          at: now,
        });
        let changedItems = 0;
        for (const item of items) {
          if (item.status !== 'open' && item.status !== 'deferred') continue;
          const current = item.assignee_user_id ?? null;
          if (!(current === null || current === oldOwner)) continue;
          if (current === nextOwner) continue;
          const itemAfter = {
            ...item,
            assignee_user_id: nextOwner,
            updated_at: now,
            workspace_id: item.workspace_id || wid,
          };
          tx.set(refFor(paths.item(wid, item.id)), rowToDoc(fsClient, 'item', itemAfter));
          writeTaskEvent(tx, {
            taskId: id,
            actionItemId: item.id,
            type: nextOwner === null ? 'action_item_unassigned' : 'action_item_assigned',
            actor,
            data: { old_user_id: current, new_user_id: nextOwner, reason: 'task_owner_changed' },
            at: now,
          });
          updateQueueForChange(summary, {
            itemBefore: item, itemAfter, taskBefore: before, taskAfter: after,
          });
          changedItems += 1;
        }
        writeSummary(tx, summary, now);
        return { task: after, changed: true, action_items_changed: changedItems };
      });
    }

    async function assignActionItem(id, { newAssigneeId = null, actor = 'api', reason = null, now = nowIso(), guard = null } = {}) {
      return db.runTransaction(async (tx) => {
        const itemRaw = await readDoc(tx, paths.item(wid, id));
        if (!itemRaw) throw new HttpError(404, 'Action item not found');
        const item = docToRow('item', itemRaw.id, itemRaw.data);
        if (item.status !== 'open' && item.status !== 'deferred') {
          throw new HttpError(409, 'Action item is closed', undefined, 'action_item_closed');
        }
        const taskRaw = await readDoc(tx, paths.task(wid, item.task_id));
        const task = taskRaw ? docToRow('task', taskRaw.id, taskRaw.data) : null;
        if (typeof guard === 'function') guard(item, task);
        const oldAssignee = item.assignee_user_id ?? null;
        const nextAssignee = newAssigneeId ?? null;
        if (nextAssignee === oldAssignee) {
          return { action_item: item, changed: false };
        }
        const summary = await readSummary(tx);
        const itemAfter = {
          ...item,
          assignee_user_id: nextAssignee,
          updated_at: now,
          workspace_id: item.workspace_id || wid,
        };
        tx.set(refFor(paths.item(wid, id)), rowToDoc(fsClient, 'item', itemAfter));
        writeTaskEvent(tx, {
          taskId: item.task_id,
          actionItemId: id,
          type: nextAssignee === null ? 'action_item_unassigned' : 'action_item_assigned',
          actor,
          data: { old_user_id: oldAssignee, new_user_id: nextAssignee, reason: reason ?? null },
          at: now,
        });
        updateQueueForChange(summary, {
          itemBefore: item, itemAfter, taskBefore: task, taskAfter: task,
        });
        writeSummary(tx, summary, now);
        return { action_item: itemAfter, changed: true };
      });
    }

    async function transitionTask(id, { target, nextCheckAt, actor, reason, evidence, now, internal = false }) {
      return db.runTransaction(async (tx) => {
        const taskRaw = await readDoc(tx, paths.task(wid, id));
        if (!taskRaw) throw new HttpError(404, 'Task not found');
        const before = docToRow('task', taskRaw.id, taskRaw.data);
        if (!internal && isSystemTask(before)) {
          throw new HttpError(409, 'System task is locked', undefined, 'system_task_locked');
        }
        if (!target || !STATES.includes(target)) {
          throw new HttpError(400, `state must be one of: ${STATES.join(', ')}`);
        }
        const allowed = TRANSITIONS[before.state] || [];
        if (!allowed.includes(target)) {
          throw new HttpError(409, `Illegal transition: ${before.state} -> ${target}`, { allowed });
        }
        if (target === 'done' && !hasEvidence(evidence)) {
          throw new HttpError(
            400,
            'evidence is required and must be non-empty to transition to done',
            undefined,
            'evidence_required'
          );
        }
        const children = await readChildren(tx, id);
        if (target === 'done') {
          const openChildren = children.filter((c) => !TERMINAL_STATES.has(c.state));
          if (openChildren.length > 0) {
            throw new HttpError(
              409,
              `Cannot mark task done while ${openChildren.length} sub-storie(s) are open`,
              { open_children: openChildren.length },
              'open_children'
            );
          }
        }
        const openDocs = await queryDocs(
          tx,
          col.items(wid).where('task_id', '==', id).where('status', 'in', ['open', 'deferred'])
        );
        const openItems = openDocs.map((d) => docToRow('item', d.id, d.data));
        if (target === 'blocked_on_owner' && openItems.length === 0) {
          throw new HttpError(
            409,
            'Cannot transition to blocked_on_owner without an open action item; create one with POST /api/tasks/:id/action-items',
            { hint: 'POST /api/tasks/:id/action-items' },
            'action_item_required'
          );
        }
        const summary = await readSummary(tx);
        const goalState = before.goal_id ? await readGoalDerived(tx, before.goal_id, []) : null;

        const cascadeChildren = target === 'dropped'
          ? children.filter((c) => !TERMINAL_STATES.has(c.state))
          : [];
        const cascadeItems = cascadeChildren.length
          ? await readOpenItemsForTaskIds(tx, cascadeChildren.map((c) => c.id))
          : [];
        let parentRow = null;
        let parentAfter = null;
        let siblingRows = [];
        if (TERMINAL_STATES.has(target) && before.parent_id) {
          const parentRaw = await readDoc(tx, paths.task(wid, before.parent_id));
          if (parentRaw) {
            parentRow = docToRow('task', parentRaw.id, parentRaw.data);
            siblingRows = await readChildren(tx, before.parent_id);
          }
        }

        let next = before.next_check_at;
        if (nextCheckAt !== undefined) next = nextCheckAt;
        if (target === 'scheduled' && !next) next = now;
        if (target === 'blocked_on_owner') next = null;
        const blockedItem = target === 'blocked_on_owner' ? openItems[0] : null;
        const after = {
          ...before,
          state: target,
          next_check_at: next,
          action_item_id: blockedItem ? blockedItem.id : null,
          completed_at: target === 'done' ? now : (before.completed_at ?? null),
          updated_at: now,
          workspace_id: before.workspace_id || wid,
        };
        const droppedItems = target !== 'blocked_on_owner'
          ? openItems.map((it) => ({ ...it, status: 'dropped', drop_reason: `task transitioned to ${target}`, deferred_until: null, updated_at: now, workspace_id: it.workspace_id || wid }))
          : [];
        const cascadeAfter = cascadeChildren.map((c) => ({
          ...c,
          state: 'dropped',
          action_item_id: null,
          updated_at: now,
          workspace_id: c.workspace_id || wid,
        }));
        const cascadeItemAfter = cascadeItems.map((it) => ({
          ...it,
          status: 'dropped',
          drop_reason: 'parent dropped',
          deferred_until: null,
          updated_at: now,
          workspace_id: it.workspace_id || wid,
        }));
        if (parentRow && parentRow.state === 'scheduled' && parentRow.next_check_at
          && Date.parse(parentRow.next_check_at) > Date.parse(now)) {
          const stillOpen = siblingRows.some((s) => s.id !== id && !TERMINAL_STATES.has(s.state));
          if (!stillOpen) {
            parentAfter = {
              ...parentRow,
              next_check_at: now,
              updated_at: now,
              workspace_id: parentRow.workspace_id || wid,
            };
          }
        }
        const openLockRaw = await readTaskOpenLock(tx, id);

        tx.set(refFor(paths.task(wid, id)), rowToDoc(fsClient, 'task', after));
        for (const item of droppedItems) {
          tx.set(refFor(paths.item(wid, item.id)), rowToDoc(fsClient, 'item', item));
          writeTaskEvent(tx, {
            taskId: id, actionItemId: item.id, type: 'action_item_dropped', actor: 'service',
            data: { reason: `task transitioned to ${target}` }, at: now,
          });
          updateQueueForChange(summary, { itemBefore: openItems.find((i) => i.id === item.id), itemAfter: item, taskBefore: before, taskAfter: after });
          adjustSummaryCountsForItem(summary.counts, openItems.find((i) => i.id === item.id), -1);
        }
        if (droppedItems.length && openLockRaw && droppedItems.some((it) => it.id === openLockRaw.data.item_id)) {
          tx.delete(refFor(paths.taskOpenLock(wid, id)));
        }
        for (const childBefore of cascadeChildren) {
          const childAfter = cascadeAfter.find((c) => c.id === childBefore.id);
          tx.set(refFor(paths.task(wid, childAfter.id)), rowToDoc(fsClient, 'task', childAfter));
          writeTaskEvent(tx, {
            taskId: childAfter.id, type: 'task_transitioned', actor,
            data: { from: childBefore.state, to: 'dropped', reason: 'parent dropped', evidence: null }, at: now,
          });
          if (isCountableTask(childBefore)) adjustSummaryCountsForTask(summary.counts, childBefore, -1);
          if (isCountableTask(childAfter)) adjustSummaryCountsForTask(summary.counts, childAfter, 1);
          const childItems = cascadeItems.filter((it) => it.task_id === childBefore.id);
          for (const itemBefore of childItems) {
            const itemAfter = cascadeItemAfter.find((it) => it.id === itemBefore.id);
            tx.set(refFor(paths.item(wid, itemAfter.id)), rowToDoc(fsClient, 'item', itemAfter));
            writeTaskEvent(tx, {
              taskId: childBefore.id, actionItemId: itemBefore.id, type: 'action_item_dropped', actor: 'service',
              data: { reason: 'parent dropped' }, at: now,
            });
            updateQueueForChange(summary, {
              itemBefore, itemAfter, taskBefore: childBefore, taskAfter: childAfter,
            });
            adjustSummaryCountsForItem(summary.counts, itemBefore, -1);
          }
          if (childItems.length) tx.delete(refFor(paths.taskOpenLock(wid, childBefore.id)));
        }
        writeTaskEvent(tx, {
          taskId: id, type: 'task_transitioned', actor,
          data: { from: before.state, to: target, reason, evidence }, at: now,
        });

        if (isCountableTask(before)) adjustSummaryCountsForTask(summary.counts, before, -1);
        if (isCountableTask(after)) adjustSummaryCountsForTask(summary.counts, after, 1);
        if (target === 'blocked_on_owner' && blockedItem) {
          updateQueueForChange(summary, { itemBefore: blockedItem, itemAfter: blockedItem, taskBefore: before, taskAfter: after });
        }
        if (parentAfter) {
          tx.set(refFor(paths.task(wid, parentAfter.id)), rowToDoc(fsClient, 'task', parentAfter));
          writeTaskEvent(tx, {
            taskId: parentAfter.id, type: 'subtasks_complete', actor: 'service',
            data: { child_id: id }, at: now,
          });
        }
        if (goalState && goalState.goalRow) {
          let counts = applyTaskDeltaToGoalCounts(goalState.goalRow.counts, before, after);
          for (const item of droppedItems) {
            const old = openItems.find((i) => i.id === item.id);
            counts = applyItemDeltaToGoalCounts(counts, old, item);
          }
          for (const childBefore of cascadeChildren) {
            const childAfter = cascadeAfter.find((c) => c.id === childBefore.id);
            counts = applyTaskDeltaToGoalCounts(counts, childBefore, childAfter);
          }
          for (const itemBefore of cascadeItems) {
            const itemAfter = cascadeItemAfter.find((it) => it.id === itemBefore.id);
            counts = applyItemDeltaToGoalCounts(counts, itemBefore, itemAfter);
          }
          const goalAfter = { ...goalState.goalRow, counts, updated_at: goalState.goalRow.updated_at, workspace_id: goalState.goalRow.workspace_id || wid };
          tx.set(refFor(paths.goal(wid, before.goal_id)), rowToDoc(fsClient, 'goal', goalAfter));
          const cascadeById = new Map(cascadeAfter.map((c) => [c.id, c]));
          const mergedTasks = goalState.taskRows.map((t) => {
            if (t.id === id) return after;
            if (parentAfter && t.id === parentAfter.id) return parentAfter;
            return cascadeById.get(t.id) || t;
          });
          const candidates = derivedCandidatesFor(mergedTasks);
          for (const t of candidates) {
            if (t.state === 'blocked_on_owner' && t.action_item_id) {
              const prev = goalState.derivedRows.find((d) => d.id === t.id);
              if (prev && prev.item_headline) {
                t.item_headline = prev.item_headline;
                t.item_needs_by = prev.item_needs_by;
              }
            }
          }
          const derived = derivedNextStepsText(candidates);
          const entry = goalEntryFromRow(goalAfter, derived, 'none');
          const explicit = typeof goalAfter.next_steps === 'string' ? goalAfter.next_steps.trim() : '';
          if (explicit) { entry.next_steps_effective = explicit; entry.next_steps_source = 'explicit'; }
          else if (derived) { entry.next_steps_effective = derived; entry.next_steps_source = 'derived'; }
          else { entry.next_steps_effective = null; entry.next_steps_source = 'none'; }
          const idx = summary.goals.findIndex((g) => g.id === before.goal_id);
          if (idx >= 0) summary.goals[idx] = entry;
          else summary.goals.push(entry);
          summary.goals = sortGoalEntries(summary.goals).slice(0, SUMMARY_GOALS_CAP);
        }
        writeSummary(tx, summary, now);
        return after;
      });
    }

    async function bumpTask(id, { actor = 'api', now = nowIso() } = {}) {
      return db.runTransaction(async (tx) => {
        const taskRaw = await readDoc(tx, paths.task(wid, id));
        if (!taskRaw) throw new HttpError(404, 'Task not found');
        const before = docToRow('task', taskRaw.id, taskRaw.data);
        if (!['scheduled', 'waiting_on_condition'].includes(before.state)) {
          throw new HttpError(
            409,
            `Cannot bump a task in state ${before.state}`,
            undefined,
            'task_not_bumpable'
          );
        }
        const summary = await readSummary(tx);
        const goalState = before.goal_id
          ? await readGoalDerived(tx, before.goal_id, [])
          : null;
        const after = {
          ...before,
          next_check_at: now,
          updated_at: now,
          workspace_id: before.workspace_id || wid,
        };
        tx.set(refFor(paths.task(wid, id)), rowToDoc(fsClient, 'task', after));
        writeTaskEvent(tx, {
          taskId: id,
          type: 'bumped',
          actor,
          data: { previous_next_check_at: before.next_check_at ?? null, next_check_at: now },
          at: now,
        });
        if (before.goal_id) {
          if (goalState && goalState.goalRow) {
            const merged = goalState.taskRows.map((t) => (t.id === id ? after : t));
            if (!merged.some((t) => t.id === id)) merged.push(after);
            const derived = derivedNextStepsText(derivedCandidatesFor(merged));
            const entry = goalEntryFromRow(goalState.goalRow, derived, 'none');
            const explicit = typeof goalState.goalRow.next_steps === 'string'
              ? goalState.goalRow.next_steps.trim()
              : '';
            if (explicit) {
              entry.next_steps_effective = explicit;
              entry.next_steps_source = 'explicit';
            } else if (derived) {
              entry.next_steps_effective = derived;
              entry.next_steps_source = 'derived';
            } else {
              entry.next_steps_effective = null;
              entry.next_steps_source = 'none';
            }
            const idx = summary.goals.findIndex((g) => g.id === before.goal_id);
            if (idx >= 0) summary.goals[idx] = entry;
            else summary.goals.push(entry);
            summary.goals = sortGoalEntries(summary.goals).slice(0, SUMMARY_GOALS_CAP);
          }
        }
        writeSummary(tx, summary, now);
        return after;
      });
    }

    async function createActionItemInTx(tx, taskId, fields, opts = {}) {
      const { allowExistingOpen = false, keepTaskScheduled = false, nextCheckAt = null } = opts;
      const taskRaw = await readDoc(tx, paths.task(wid, taskId));
      if (!taskRaw) throw new HttpError(404, 'Task not found');
      const task = docToRow('task', taskRaw.id, taskRaw.data);
      if (TERMINAL_STATES.has(task.state)) {
        throw new HttpError(409, `Cannot add an action item to a task in state ${task.state}`);
      }
      if (isSystemTask(task) && !opts.allowSystemTask) {
        throw new HttpError(409, 'System task is locked', undefined, 'system_task_locked');
      }
      const summary = await readSummary(tx);
      const goalState = task.goal_id ? await readGoalDerived(tx, task.goal_id, []) : null;

      const dedupeHash = fields.dedupeKey ? sha256Hex(fields.dedupeKey) : null;
      let dedupeExisting = null;
      if (dedupeHash) {
        const dedupeLockRaw = await readDoc(tx, paths.itemLock(wid, dedupeHash));
        if (dedupeLockRaw && dedupeLockRaw.data.item_id) {
          dedupeExisting = await readDoc(tx, paths.item(wid, dedupeLockRaw.data.item_id));
        }
      }
      const openLockRaw = await readDoc(tx, paths.taskOpenLock(wid, taskId));
      let openExisting = null;
      if (openLockRaw && openLockRaw.data.item_id) {
        const raw = await readDoc(tx, paths.item(wid, openLockRaw.data.item_id));
        if (raw) {
          const row = docToRow('item', raw.id, raw.data);
          if (row.status === 'open' || row.status === 'deferred') openExisting = row;
        }
      }

      const now = fields.now;
      let existingItem = null;
      let deduped = false;
      if (fields.dedupeKey && dedupeExisting) {
        const existing = docToRow('item', dedupeExisting.id, dedupeExisting.data);
        if (existing.task_id !== taskId) {
          throw new HttpError(
            409,
            'dedupe_key is already used by another task',
            { existing_action_item_id: existing.id, task_id: existing.task_id },
            'dedupe_key_conflict'
          );
        }
        if (existing.status === 'open' || existing.status === 'deferred') {
          if (!allowExistingOpen) {
            return { status: 200, deduped: true, action_item: existing, task };
          }
          existingItem = existing;
          deduped = true;
        } else {
          // Only open/deferred items count as dedupe hits. Re-key a closed item so a
          // new escalation can own the dedupe key.
          const closedAfter = {
            ...existing,
            dedupe_key: `${fields.dedupeKey}#closed#${existing.id}`,
            updated_at: fields.now,
            workspace_id: existing.workspace_id || wid,
          };
          tx.set(refFor(paths.item(wid, existing.id)), rowToDoc(fsClient, 'item', closedAfter));
        }
      }
      if (openExisting) {
        if (!allowExistingOpen) {
          throw new HttpError(409, 'Task already has an open action item', {
            existing_action_item_id: openExisting.id,
          });
        }
        existingItem = existingItem || openExisting;
        deduped = true;
      }

      if (existingItem) {
        let taskAfter = task;
        if (keepTaskScheduled) {
          const next = nextCheckAt ?? task.next_check_at;
          taskAfter = {
            ...task, state: 'scheduled', action_item_id: existingItem.id,
            next_check_at: next, updated_at: now, workspace_id: task.workspace_id || wid,
          };
        } else if (task.state !== 'blocked_on_owner' || task.action_item_id !== existingItem.id) {
          taskAfter = {
            ...task, state: 'blocked_on_owner', action_item_id: existingItem.id,
            next_check_at: null, updated_at: now, workspace_id: task.workspace_id || wid,
          };
        }
        const taskChanged = taskAfter.state !== task.state
          || taskAfter.action_item_id !== task.action_item_id
          || taskAfter.next_check_at !== task.next_check_at;
        if (taskChanged) {
          tx.set(refFor(paths.task(wid, taskId)), rowToDoc(fsClient, 'task', taskAfter));
          if (task.state !== taskAfter.state) {
            writeTaskEvent(tx, {
              taskId, actionItemId: existingItem.id, type: 'task_transitioned', actor: fields.actor,
              data: { from: task.state, to: taskAfter.state, reason: 'action item created' }, at: now,
            });
            adjustSummaryCountsForTask(summary.counts, task, -1);
            adjustSummaryCountsForTask(summary.counts, taskAfter, 1);
          }
          updateQueueForChange(summary, {
            itemBefore: existingItem, itemAfter: existingItem, taskBefore: task, taskAfter,
          });
          if (goalState && goalState.goalRow) {
            let counts = applyTaskDeltaToGoalCounts(goalState.goalRow.counts, task, taskAfter);
            const goalAfter = { ...goalState.goalRow, counts, updated_at: goalState.goalRow.updated_at };
            tx.set(refFor(paths.goal(wid, task.goal_id)), rowToDoc(fsClient, 'goal', goalAfter));
            const candidates = derivedCandidatesFor(goalState.taskRows.map((t) => (t.id === taskId ? taskAfter : t)));
            const derived = derivedNextStepsText(candidates);
            const entry = goalEntryFromRow(goalAfter, derived, 'none');
            const explicit = typeof goalAfter.next_steps === 'string' ? goalAfter.next_steps.trim() : '';
            if (explicit) { entry.next_steps_effective = explicit; entry.next_steps_source = 'explicit'; }
            else if (derived) { entry.next_steps_effective = derived; entry.next_steps_source = 'derived'; }
            else { entry.next_steps_effective = null; entry.next_steps_source = 'none'; }
            const idx = summary.goals.findIndex((g) => g.id === task.goal_id);
            if (idx >= 0) summary.goals[idx] = entry;
            else summary.goals.push(entry);
            summary.goals = sortGoalEntries(summary.goals).slice(0, SUMMARY_GOALS_CAP);
          }
          writeSummary(tx, summary, now);
        }
        return { status: 200, deduped, action_item: existingItem, task: taskAfter };
      }

      const { id, headline, question, context = null, options = '[]', kind = 'info',
        recommendation = null, needs_by = null, if_missed = null, amount = null,
        links = '[]', attachments = [], dedupeKey = null, queue_task_id = null,
        source = 'api', assignee_user_id = null, actor = 'api' } = fields;
      const item = {
        id, task_id: taskId, goal_id: task.goal_id ?? null, headline, question, context, options, kind, recommendation,
        needs_by, if_missed, amount, links, attachments, dedupe_key: dedupeKey, status: 'open',
        answer: null, answer_option: null, answer_note: null, answered_at: null, answered_by: null,
        deferred_until: null, drop_reason: null, queue_task_id, source,
        assignee_user_id: assignee_user_id ?? null, created_by: actor,
        created_at: now, updated_at: now, workspace_id: wid,
      };
      const taskAfter = keepTaskScheduled
        ? {
            ...task, state: 'scheduled', action_item_id: id,
            next_check_at: nextCheckAt ?? task.next_check_at, updated_at: now,
            workspace_id: task.workspace_id || wid,
          }
        : (task.state === 'blocked_on_owner'
          ? { ...task, action_item_id: id, next_check_at: null, updated_at: now, workspace_id: task.workspace_id || wid }
          : { ...task, state: 'blocked_on_owner', action_item_id: id, next_check_at: null, updated_at: now, workspace_id: task.workspace_id || wid });

      tx.set(refFor(paths.item(wid, id)), rowToDoc(fsClient, 'item', item));
      if (dedupeHash) tx.set(refFor(paths.itemLock(wid, dedupeHash)), { item_id: id, task_id: taskId, dedupe_key: dedupeKey, created_at: now, workspace_id: wid });
      tx.set(refFor(paths.taskOpenLock(wid, taskId)), { item_id: id, task_id: taskId, created_at: now, workspace_id: wid });
      tx.set(refFor(paths.task(wid, taskId)), rowToDoc(fsClient, 'task', taskAfter));
      if (task.state !== taskAfter.state) {
        writeTaskEvent(tx, {
          taskId, actionItemId: id, type: 'task_transitioned', actor,
          data: { from: task.state, to: taskAfter.state, reason: 'action item created' }, at: now,
        });
      }
      writeTaskEvent(tx, {
        taskId, actionItemId: id, type: 'action_item_created', actor,
        data: { headline, kind, dedupe_key: dedupeKey }, at: now,
      });
      if (item.assignee_user_id) {
        writeTaskEvent(tx, {
          taskId,
          actionItemId: id,
          type: 'action_item_assigned',
          actor: fields.assign_actor ?? actor,
          data: { old_user_id: null, new_user_id: item.assignee_user_id, reason: 'create' },
          at: now,
        });
      }

      adjustSummaryCountsForItem(summary.counts, item, 1);
      if (task.state !== taskAfter.state) {
        adjustSummaryCountsForTask(summary.counts, task, -1);
        adjustSummaryCountsForTask(summary.counts, taskAfter, 1);
      }
      updateQueueForChange(summary, { itemBefore: null, itemAfter: item, taskBefore: task, taskAfter });
      if (goalState && goalState.goalRow) {
        let counts = applyItemDeltaToGoalCounts(goalState.goalRow.counts, null, item);
        if (task.state !== taskAfter.state) counts = applyTaskDeltaToGoalCounts(counts, task, taskAfter);
        const goalAfter = { ...goalState.goalRow, counts, updated_at: goalState.goalRow.updated_at };
        tx.set(refFor(paths.goal(wid, task.goal_id)), rowToDoc(fsClient, 'goal', goalAfter));
        const candidates = derivedCandidatesFor(goalState.taskRows.map((t) => (t.id === taskId ? taskAfter : t)));
        const derived = derivedNextStepsText(candidates);
        const entry = goalEntryFromRow(goalAfter, derived, 'none');
        const explicit = typeof goalAfter.next_steps === 'string' ? goalAfter.next_steps.trim() : '';
        if (explicit) { entry.next_steps_effective = explicit; entry.next_steps_source = 'explicit'; }
        else if (derived) { entry.next_steps_effective = derived; entry.next_steps_source = 'derived'; }
        else { entry.next_steps_effective = null; entry.next_steps_source = 'none'; }
        const idx = summary.goals.findIndex((g) => g.id === task.goal_id);
        if (idx >= 0) summary.goals[idx] = entry;
        else summary.goals.push(entry);
        summary.goals = sortGoalEntries(summary.goals).slice(0, SUMMARY_GOALS_CAP);
      }
      writeSummary(tx, summary, now);
      return { status: 201, deduped: false, action_item: item, task: taskAfter };
    }

    async function createActionItem(taskId, fields, opts = {}) {
      return db.runTransaction((tx) => createActionItemInTx(tx, taskId, fields, opts));
    }

    async function answerActionItem(id, { answerText, answerOption, note, answeredBy, now, kind }) {
      return db.runTransaction(async (tx) => {
        const itemRaw = await readDoc(tx, paths.item(wid, id));
        if (!itemRaw) throw new HttpError(404, 'Action item not found');
        const item = docToRow('item', itemRaw.id, itemRaw.data);
        if (item.status === 'answered') {
          throw new HttpError(409, 'Action item is already answered', undefined, 'already_answered');
        }
        if (item.status === 'dropped') {
          throw new HttpError(409, 'Action item is dropped', undefined, 'already_answered');
        }
        const taskRaw = await readDoc(tx, paths.task(wid, item.task_id));
        const task = taskRaw ? docToRow('task', taskRaw.id, taskRaw.data) : null;
        const summary = await readSummary(tx);
        const goalState = task && task.goal_id ? await readGoalDerived(tx, task.goal_id, []) : null;
        const openLockRaw = await readTaskOpenLock(tx, item.task_id);

        const itemAfter = {
          ...item,
          status: 'answered',
          answer: answerText,
          answer_option: answerOption,
          answer_note: note,
          answered_at: now,
          answered_by: answeredBy,
          deferred_until: null,
          updated_at: now,
          workspace_id: item.workspace_id || wid,
        };
        const moved = Boolean(
          task && !isSystemTask(task)
          && task.state === 'blocked_on_owner' && task.action_item_id === id
        );
        const taskAfter = moved
          ? { ...task, state: 'scheduled', action_item_id: null, next_check_at: now, updated_at: now, workspace_id: task.workspace_id || wid }
          : task;

        tx.set(refFor(paths.item(wid, id)), rowToDoc(fsClient, 'item', itemAfter));
        if (taskAfter) tx.set(refFor(paths.task(wid, taskAfter.id)), rowToDoc(fsClient, 'task', taskAfter));
        if (openLockRaw && openLockRaw.data.item_id === id) {
          tx.delete(refFor(paths.taskOpenLock(wid, item.task_id)));
        }
        writeTaskEvent(tx, {
          taskId: item.task_id, actionItemId: id, type: 'action_item_answered', actor: answeredBy,
          data: { kind, option: answerOption, answer: answerText }, at: now,
        });
        if (moved) {
          writeTaskEvent(tx, {
            taskId: task.id, actionItemId: id, type: 'task_transitioned', actor: answeredBy,
            data: { from: 'blocked_on_owner', to: 'scheduled', reason: 'action item answered', action_item_id: id }, at: now,
          });
        }

        adjustSummaryCountsForItem(summary.counts, item, -1);
        updateQueueForChange(summary, { itemBefore: item, itemAfter, taskBefore: task, taskAfter });
        if (moved) {
          adjustSummaryCountsForTask(summary.counts, task, -1);
          adjustSummaryCountsForTask(summary.counts, taskAfter, 1);
        }
        if (goalState && goalState.goalRow) {
          let counts = applyItemDeltaToGoalCounts(goalState.goalRow.counts, item, itemAfter);
          if (moved) counts = applyTaskDeltaToGoalCounts(counts, task, taskAfter);
          const goalAfter = { ...goalState.goalRow, counts, updated_at: goalState.goalRow.updated_at, workspace_id: goalState.goalRow.workspace_id || wid };
          tx.set(refFor(paths.goal(wid, task.goal_id)), rowToDoc(fsClient, 'goal', goalAfter));
          const candidates = derivedCandidatesFor(goalState.taskRows.map((t) => (t.id === taskAfter?.id ? taskAfter : t)));
          const derived = derivedNextStepsText(candidates);
          const entry = goalEntryFromRow(goalAfter, derived, 'none');
          const explicit = typeof goalAfter.next_steps === 'string' ? goalAfter.next_steps.trim() : '';
          if (explicit) { entry.next_steps_effective = explicit; entry.next_steps_source = 'explicit'; }
          else if (derived) { entry.next_steps_effective = derived; entry.next_steps_source = 'derived'; }
          else { entry.next_steps_effective = null; entry.next_steps_source = 'none'; }
          const idx = summary.goals.findIndex((g) => g.id === task.goal_id);
          if (idx >= 0) summary.goals[idx] = entry;
          else summary.goals.push(entry);
          summary.goals = sortGoalEntries(summary.goals).slice(0, SUMMARY_GOALS_CAP);
        }
        writeSummary(tx, summary, now);
        return { action_item: itemAfter, task: taskAfter };
      });
    }

    async function deferActionItem(id, { until, actor, now }) {
      return db.runTransaction(async (tx) => {
        const itemRaw = await readDoc(tx, paths.item(wid, id));
        if (!itemRaw) throw new HttpError(404, 'Action item not found');
        const item = docToRow('item', itemRaw.id, itemRaw.data);
        if (item.status === 'answered') {
          throw new HttpError(409, 'Action item is already answered', undefined, 'already_answered');
        }
        if (item.status === 'dropped') {
          throw new HttpError(409, 'Action item is dropped', undefined, 'already_answered');
        }
        const taskRaw = await readDoc(tx, paths.task(wid, item.task_id));
        const task = taskRaw ? docToRow('task', taskRaw.id, taskRaw.data) : null;
        const summary = await readSummary(tx);
        const goalState = task && task.goal_id ? await readGoalDerived(tx, task.goal_id, []) : null;

        const itemAfter = { ...item, status: 'deferred', deferred_until: until, updated_at: now, workspace_id: item.workspace_id || wid };
        tx.set(refFor(paths.item(wid, id)), rowToDoc(fsClient, 'item', itemAfter));
        writeTaskEvent(tx, {
          taskId: item.task_id, actionItemId: id, type: 'action_item_deferred', actor,
          data: { until }, at: now,
        });
        updateQueueForChange(summary, { itemBefore: item, itemAfter, taskBefore: task, taskAfter: task });
        if (goalState && goalState.goalRow) {
          const counts = applyItemDeltaToGoalCounts(goalState.goalRow.counts, item, itemAfter);
          const goalAfter = { ...goalState.goalRow, counts, updated_at: goalState.goalRow.updated_at, workspace_id: goalState.goalRow.workspace_id || wid };
          tx.set(refFor(paths.goal(wid, task.goal_id)), rowToDoc(fsClient, 'goal', goalAfter));
          const entry = summary.goals.find((g) => g.id === task.goal_id);
          if (entry) {
            entry.counts = counts;
            entry.blocked_count = counts.items_open || 0;
            entry.updated_at = goalState.goalRow.updated_at;
          } else {
            updateGoalEntry(summary, goalAfter, goalState.derivedRows);
          }
        }
        writeSummary(tx, summary, now);
        return { action_item: itemAfter };
      });
    }

    async function dropActionItem(id, { reason = null, actor, now }) {
      return db.runTransaction(async (tx) => {
        const itemRaw = await readDoc(tx, paths.item(wid, id));
        if (!itemRaw) throw new HttpError(404, 'Action item not found');
        const item = docToRow('item', itemRaw.id, itemRaw.data);
        if (item.status === 'answered') {
          throw new HttpError(409, 'Action item is already answered', undefined, 'already_answered');
        }
        if (item.status === 'dropped') {
          throw new HttpError(409, 'Action item is already dropped', undefined, 'already_answered');
        }
        const taskRaw = await readDoc(tx, paths.task(wid, item.task_id));
        const task = taskRaw ? docToRow('task', taskRaw.id, taskRaw.data) : null;
        const summary = await readSummary(tx);
        const goalState = task && task.goal_id ? await readGoalDerived(tx, task.goal_id, []) : null;
        const openLockRaw = await readTaskOpenLock(tx, item.task_id);

        const itemAfter = { ...item, status: 'dropped', drop_reason: reason ?? null, deferred_until: null, updated_at: now, workspace_id: item.workspace_id || wid };
        const taskMoved = Boolean(
          task && !isSystemTask(task)
          && task.state === 'blocked_on_owner' && task.action_item_id === id
        );
        const taskAfter = taskMoved
          ? { ...task, state: 'dropped', action_item_id: null, updated_at: now, workspace_id: task.workspace_id || wid }
          : task;
        const children = taskMoved ? await readChildren(tx, task.id) : [];
        const cascadeChildren = taskMoved
          ? children.filter((c) => !TERMINAL_STATES.has(c.state))
          : [];
        const cascadeItems = cascadeChildren.length
          ? await readOpenItemsForTaskIds(tx, cascadeChildren.map((c) => c.id))
          : [];
        let parentRow = null;
        let parentAfter = null;
        let siblingRows = [];
        if (taskMoved && task.parent_id) {
          const parentRaw = await readDoc(tx, paths.task(wid, task.parent_id));
          if (parentRaw) {
            parentRow = docToRow('task', parentRaw.id, parentRaw.data);
            siblingRows = await readChildren(tx, task.parent_id);
          }
        }
        const cascadeAfter = cascadeChildren.map((c) => ({
          ...c,
          state: 'dropped',
          action_item_id: null,
          updated_at: now,
          workspace_id: c.workspace_id || wid,
        }));
        const cascadeItemAfter = cascadeItems.map((it) => ({
          ...it,
          status: 'dropped',
          drop_reason: 'parent dropped',
          deferred_until: null,
          updated_at: now,
          workspace_id: it.workspace_id || wid,
        }));
        if (parentRow && parentRow.state === 'scheduled' && parentRow.next_check_at
          && Date.parse(parentRow.next_check_at) > Date.parse(now)) {
          const stillOpen = siblingRows.some((s) => s.id !== task.id && !TERMINAL_STATES.has(s.state));
          if (!stillOpen) {
            parentAfter = {
              ...parentRow,
              next_check_at: now,
              updated_at: now,
              workspace_id: parentRow.workspace_id || wid,
            };
          }
        }

        tx.set(refFor(paths.item(wid, id)), rowToDoc(fsClient, 'item', itemAfter));
        if (taskAfter) tx.set(refFor(paths.task(wid, taskAfter.id)), rowToDoc(fsClient, 'task', taskAfter));
        if (openLockRaw && openLockRaw.data.item_id === id) {
          tx.delete(refFor(paths.taskOpenLock(wid, item.task_id)));
        }
        if (taskMoved) {
          writeTaskEvent(tx, {
            taskId: task.id, actionItemId: id, type: 'task_transitioned', actor,
            data: { from: 'blocked_on_owner', to: 'dropped', reason }, at: now,
          });
          for (const childBefore of cascadeChildren) {
            const childAfter = cascadeAfter.find((c) => c.id === childBefore.id);
            tx.set(refFor(paths.task(wid, childAfter.id)), rowToDoc(fsClient, 'task', childAfter));
            writeTaskEvent(tx, {
              taskId: childAfter.id, type: 'task_transitioned', actor,
              data: { from: childBefore.state, to: 'dropped', reason: 'parent dropped', evidence: null }, at: now,
            });
            adjustSummaryCountsForTask(summary.counts, childBefore, -1);
            adjustSummaryCountsForTask(summary.counts, childAfter, 1);
            const childItems = cascadeItems.filter((it) => it.task_id === childBefore.id);
            for (const itemBefore of childItems) {
              const itemAfterChild = cascadeItemAfter.find((it) => it.id === itemBefore.id);
              tx.set(refFor(paths.item(wid, itemAfterChild.id)), rowToDoc(fsClient, 'item', itemAfterChild));
              writeTaskEvent(tx, {
                taskId: childBefore.id, actionItemId: itemBefore.id, type: 'action_item_dropped', actor: 'service',
                data: { reason: 'parent dropped' }, at: now,
              });
              updateQueueForChange(summary, {
                itemBefore, itemAfter: itemAfterChild, taskBefore: childBefore, taskAfter: childAfter,
              });
              adjustSummaryCountsForItem(summary.counts, itemBefore, -1);
            }
            if (childItems.length) tx.delete(refFor(paths.taskOpenLock(wid, childBefore.id)));
          }
          if (parentAfter) {
            tx.set(refFor(paths.task(wid, parentAfter.id)), rowToDoc(fsClient, 'task', parentAfter));
            writeTaskEvent(tx, {
              taskId: parentAfter.id, type: 'subtasks_complete', actor: 'service',
              data: { child_id: task.id }, at: now,
            });
          }
        }
        writeTaskEvent(tx, {
          taskId: item.task_id, actionItemId: id, type: 'action_item_dropped', actor,
          data: { reason }, at: now,
        });

        adjustSummaryCountsForItem(summary.counts, item, -1);
        updateQueueForChange(summary, { itemBefore: item, itemAfter, taskBefore: task, taskAfter });
        if (taskMoved) {
          adjustSummaryCountsForTask(summary.counts, task, -1);
          adjustSummaryCountsForTask(summary.counts, taskAfter, 1);
        }
        if (goalState && goalState.goalRow) {
          let counts = applyItemDeltaToGoalCounts(goalState.goalRow.counts, item, itemAfter);
          if (taskMoved) counts = applyTaskDeltaToGoalCounts(counts, task, taskAfter);
          for (const childBefore of cascadeChildren) {
            const childAfter = cascadeAfter.find((c) => c.id === childBefore.id);
            counts = applyTaskDeltaToGoalCounts(counts, childBefore, childAfter);
          }
          for (const itemBefore of cascadeItems) {
            const itemAfterChild = cascadeItemAfter.find((it) => it.id === itemBefore.id);
            counts = applyItemDeltaToGoalCounts(counts, itemBefore, itemAfterChild);
          }
          const goalAfter = { ...goalState.goalRow, counts, updated_at: goalState.goalRow.updated_at, workspace_id: goalState.goalRow.workspace_id || wid };
          tx.set(refFor(paths.goal(wid, task.goal_id)), rowToDoc(fsClient, 'goal', goalAfter));
          const cascadeById = new Map(cascadeAfter.map((c) => [c.id, c]));
          const mergedTasks = goalState.taskRows.map((t) => {
            if (taskAfter && t.id === taskAfter.id) return taskAfter;
            if (parentAfter && t.id === parentAfter.id) return parentAfter;
            return cascadeById.get(t.id) || t;
          });
          const candidates = derivedCandidatesFor(mergedTasks);
          for (const t of candidates) {
            if (t.state === 'blocked_on_owner' && t.action_item_id) {
              const prev = goalState.derivedRows.find((d) => d.id === t.id);
              if (prev && prev.item_headline) {
                t.item_headline = prev.item_headline;
                t.item_needs_by = prev.item_needs_by;
              }
            }
          }
          updateGoalEntry(summary, goalAfter, candidates);
        }
        writeSummary(tx, summary, now);
        return { action_item: itemAfter, task: taskAfter };
      });
    }

    async function reopenExpiredDeferred() {
      const now = nowIso();
      const docs = await queryDocs(
        null,
        col.items(wid).where('status', '==', 'deferred').where('deferred_until', '<=', now).limit(100)
      );
      let reopened = 0;
      for (const d of docs) {
        const changed = await db.runTransaction(async (tx) => {
          const itemRaw = await readDoc(tx, paths.item(wid, d.id));
          if (!itemRaw) return 0;
          const item = docToRow('item', itemRaw.id, itemRaw.data);
          if (item.status !== 'deferred' || !item.deferred_until || item.deferred_until > now) return 0;
          const taskRaw = await readDoc(tx, paths.task(wid, item.task_id));
          const task = taskRaw ? docToRow('task', taskRaw.id, taskRaw.data) : null;
          const summary = await readSummary(tx);
          const goalState = task && task.goal_id ? await readGoalDerived(tx, task.goal_id, []) : null;
          const itemAfter = { ...item, status: 'open', deferred_until: null, updated_at: now, workspace_id: item.workspace_id || wid };
          tx.set(refFor(paths.item(wid, item.id)), rowToDoc(fsClient, 'item', itemAfter));
          writeTaskEvent(tx, {
            taskId: item.task_id, actionItemId: item.id, type: 'action_item_reopened', actor: 'service',
            data: { deferred_until: item.deferred_until }, at: now,
          });
          updateQueueForChange(summary, { itemBefore: item, itemAfter, taskBefore: task, taskAfter: task });
          if (goalState && goalState.goalRow) {
            const counts = applyItemDeltaToGoalCounts(goalState.goalRow.counts, item, itemAfter);
            const goalAfter = { ...goalState.goalRow, counts, updated_at: goalState.goalRow.updated_at, workspace_id: goalState.goalRow.workspace_id || wid };
            tx.set(refFor(paths.goal(wid, task.goal_id)), rowToDoc(fsClient, 'goal', goalAfter));
            const entry = summary.goals.find((g) => g.id === task.goal_id);
            if (entry) {
              entry.counts = counts;
              entry.blocked_count = counts.items_open || 0;
              entry.updated_at = goalState.goalRow.updated_at;
            } else {
              updateGoalEntry(summary, goalAfter, goalState.derivedRows);
            }
          }
          writeSummary(tx, summary, now);
          return 1;
        });
        reopened += changed;
      }
      return reopened;
    }

    async function postHeartbeat({ ranAt, tasks_checked, transitions, items_created, pulled_forward = 0, errors, detail, note, source }) {
      // Reopen sweep runs before the heartbeat write (spec §3.1/§2.3).
      await reopenExpiredDeferred();
      return db.runTransaction(async (tx) => {
        const summary = await readSummary(tx);
        const hbRef = col.heartbeats(wid).doc();
        const row = {
          id: hbRef.id, ran_at: ranAt, tasks_checked, transitions, items_created,
          pulled_forward: pulled_forward || 0, errors,
          detail, note, source, workspace_id: wid,
        };
        tx.set(hbRef, rowToDoc(fsClient, 'heartbeat', row));
        // Heartbeat only advances: ignore an older ran_at than the stored summary heartbeat.
        const current = summary.heartbeat && summary.heartbeat.ran_at;
        if (!current || ranAt >= current) {
          summary.heartbeat = row;
          writeSummary(tx, summary, ranAt);
        }
        return row;
      });
    }

    async function logEvent({ taskId = null, actionItemId = null, type, actor = 'api', data = null, at = null }) {
      const ref = col.taskEvents(wid).doc();
      await ref.set(newEventDoc(type, { taskId, actionItemId, actor, data, at: at || nowIso() }));
      return ref.id;
    }

    async function logGoalEvent({ goalId, type, actor = 'api', data = null, at = null }) {
      const ref = col.goalEvents(wid).doc();
      await ref.set(newGoalEventDoc(type, { goalId, actor, data, at: at || nowIso() }));
      return ref.id;
    }

    // Nightly / migration reconcile: recompute goal counts and the summary from data.
    async function reconcileSummary({ now = nowIso() } = {}) {
      await reopenExpiredDeferred();
      return db.runTransaction(async (tx) => {
        const goalDocs = await queryDocs(tx, col.goals(wid));
        const taskDocs = await queryDocs(tx, col.tasks(wid));
        const itemDocs = await queryDocs(tx, col.items(wid));
        const hbDocs = await queryDocs(tx, col.heartbeats(wid).orderBy('ran_at', 'desc').limit(1));
        const summary = await readSummary(tx);
        const goals = goalDocs.map((d) => docToRow('goal', d.id, d.data));
        const tasks = taskDocs.map((d) => docToRow('task', d.id, d.data));
        const items = itemDocs.map((d) => docToRow('item', d.id, d.data));
        const itemByTask = new Map();
        for (const i of items) {
          if (!itemByTask.has(i.task_id)) itemByTask.set(i.task_id, []);
          itemByTask.get(i.task_id).push(i);
        }
        const counts = emptySummaryCounts();
        for (const t of tasks) if (isCountableTask(t)) adjustSummaryCountsForTask(counts, t, 1);
        for (const g of goals) if (isCountableGoal(g)) adjustSummaryCountsForGoal(counts, g, 1);
        for (const i of items) adjustSummaryCountsForItem(counts, i, 1);
        const taskById = new Map(tasks.map((t) => [t.id, t]));
        const hierarchyIssues = [];
        for (const t of tasks) {
          if (!t.parent_id) continue;
          const parent = taskById.get(t.parent_id);
          if (!parent) {
            hierarchyIssues.push({ kind: 'orphan_parent', task_id: t.id, parent_id: t.parent_id });
            continue;
          }
          if (parent.parent_id) {
            hierarchyIssues.push({ kind: 'depth_exceeded', task_id: t.id, parent_id: t.parent_id });
          }
          if (TERMINAL_STATES.has(parent.state) && !TERMINAL_STATES.has(t.state)) {
            hierarchyIssues.push({ kind: 'terminal_parent_open_child', task_id: t.id, parent_id: t.parent_id });
          }
        }
        const queueFull = [];
        let drift = false;
        for (const i of items) {
          const t = taskById.get(i.task_id);
          if (isQueueEligible(i, t)) queueFull.push(summaryQueueEntry(i, t));
          const expectedGoalId = t ? (t.goal_id ?? null) : null;
          if ((i.goal_id ?? null) !== expectedGoalId) {
            drift = true;
            tx.set(refFor(paths.item(wid, i.id)), rowToDoc(fsClient, 'item', {
              ...i, goal_id: expectedGoalId, workspace_id: i.workspace_id || wid,
            }));
          }
        }
        counts.queue = queueFull.length;
        if (JSON.stringify(summary.counts) !== JSON.stringify(counts)) drift = true;

        const goalEntries = [];
        for (const g of goals) {
          const gTasks = tasks.filter((t) => t.goal_id === g.id);
          const gItems = gTasks.flatMap((t) => itemByTask.get(t.id) || []);
          let gc = emptyGoalCounts();
          for (const t of gTasks) gc = adjustGoalCountsForTask(gc, t, 1);
          for (const i of gItems) gc = adjustGoalCountsForItem(gc, i, 1);
          if (JSON.stringify(g.counts || {}) !== JSON.stringify(gc)) drift = true;
          const goalAfter = { ...g, counts: gc, updated_at: g.updated_at, workspace_id: g.workspace_id || wid };
          tx.set(refFor(paths.goal(wid, g.id)), rowToDoc(fsClient, 'goal', goalAfter));
          const candidates = derivedCandidatesFor(gTasks);
          for (const t of candidates) {
            if (t.state === 'blocked_on_owner' && t.action_item_id) {
              const it = items.find((i) => i.id === t.action_item_id);
              if (it && (it.status === 'open' || it.status === 'deferred')) {
                t.item_headline = it.headline;
                t.item_needs_by = it.needs_by;
              }
            }
          }
          const derived = derivedNextStepsText(candidates);
          const explicit = typeof g.next_steps === 'string' ? g.next_steps.trim() : '';
          const entry = goalEntryFromRow(goalAfter, derived, 'none');
          if (explicit) { entry.next_steps_effective = explicit; entry.next_steps_source = 'explicit'; }
          else if (derived) { entry.next_steps_effective = derived; entry.next_steps_source = 'derived'; }
          else { entry.next_steps_effective = null; entry.next_steps_source = 'none'; }
          goalEntries.push(entry);
        }
        if (summary.queue.length !== Math.min(queueFull.length, SUMMARY_QUEUE_CAP)) drift = true;
        summary.counts = counts;
        summary.goals = sortGoalEntries(goalEntries).slice(0, SUMMARY_GOALS_CAP);
        summary.queue = sortQueueEntries(queueFull).slice(0, SUMMARY_QUEUE_CAP);
        summary.counts.queue = queueFull.length;
        summary.queue_overflow = queueFull.length > SUMMARY_QUEUE_CAP;
        summary.goals_overflow = goalEntries.length > SUMMARY_GOALS_CAP;
        if (drift) {
          const evRef = col.taskEvents(wid).doc();
          tx.set(evRef, newEventDoc('summary_reconciled', {
            taskId: null, actionItemId: null, actor: 'service',
            data: { repaired: true }, at: now,
          }));
        }
        if (hierarchyIssues.length > 0) {
          writeTaskEvent(tx, {
            taskId: null, type: 'hierarchy_integrity', actor: 'service',
            data: { issues: hierarchyIssues }, at: now,
          });
        }
        if (hbDocs.length) {
          summary.heartbeat = docToRow('heartbeat', hbDocs[0].id, hbDocs[0].data);
        }
        writeSummary(tx, summary, now);
        return {
          counts: summary.counts,
          goals: summary.goals.length,
          queue: summary.queue.length,
          version: summary.version,
          hierarchy_issues: hierarchyIssues.length,
        };
      });
    }

    // --- pull forward mode ------------------------------------------------

    function pickActiveModeGoal(goals) {
      return (goals || []).filter((g) => (
        isModeGoal(g) && g.system_key === PULL_FORWARD_MODE_GOAL_SYSTEM_KEY && g.state === 'active'
      )).sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')))[0] || null;
    }

    function pickStandingTask(tasks, goalId) {
      return (tasks || []).filter((t) => (
        t.goal_id === goalId && t.system_key === PULL_FORWARD_SCAN_SYSTEM_KEY
      )).sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')))[0] || null;
    }

    async function readRunRow(tx, runId) {
      const raw = await readDoc(tx, paths.pullForwardRun(wid, runId));
      return raw ? docToRow('run', raw.id, raw.data) : null;
    }

    async function listPullForwardRuns({ limit = 30 } = {}) {
      const n = Math.min(Math.max(Number(limit) || 30, 1), 500);
      const docs = await queryDocs(
        null,
        col.pullForwardRuns(wid).orderBy('started_at', 'desc').limit(n)
      );
      return docs.map((d) => docToRow('run', d.id, d.data))
        .sort((a, b) => String(b.started_at || '').localeCompare(String(a.started_at || '')));
    }

    async function getPullForwardRunByRunId(runId) {
      return readRunRow(null, runId);
    }

    async function activeAgentCountFrom(tasks, heartbeats) {
      return activeAgentsFrom({ tasks, heartbeats }).length;
    }

    async function pullForwardStatus() {
      const [wsRaw, goalDocs, taskDocs, hbDocs, runDocs] = await Promise.all([
        readWorkspaceRaw(null),
        queryDocs(null, col.goals(wid)),
        queryDocs(null, col.tasks(wid)),
        queryDocs(null, col.heartbeats(wid)),
        queryDocs(null, col.pullForwardRuns(wid).orderBy('started_at', 'desc').limit(1)),
      ]);
      const wsData = wsRaw ? (wsRaw.data || {}) : {};
      const enabled = wsData.pull_forward_mode === true;
      const goals = goalDocs.map((d) => docToRow('goal', d.id, d.data));
      const tasks = taskDocs.map((d) => docToRow('task', d.id, d.data));
      const heartbeats = hbDocs.map((d) => docToRow('heartbeat', d.id, d.data));
      const count = await activeAgentCountFrom(tasks, heartbeats);
      const modeGoal = pickActiveModeGoal(goals);
      const standing = modeGoal ? pickStandingTask(tasks, modeGoal.id) : null;
      const lastRun = runDocs.length ? docToRow('run', runDocs[0].id, runDocs[0].data) : null;
      const briefLine = lastRun ? briefLineForRun(lastRun) : null;
      if (wsRaw && (wsData.pull_forward_brief_line ?? null) !== briefLine) {
        await refFor(paths.workspace(wid)).update({ pull_forward_brief_line: briefLine });
        cacheDeleteWorkspace(wid);
      }
      return {
        enabled,
        active_agent_count: count,
        can_enable: !enabled && count > 0,
        mode_goal: modeGoal,
        standing_task: standing,
        next_scan_at: enabled ? ((standing && standing.next_check_at) || nextScanAt()) : null,
        last_run: lastRun,
        brief_line: briefLine,
      };
    }

    async function enablePullForward({ now = nowIso(), actor = 'owner' } = {}) {
      const result = await db.runTransaction(async (tx) => {
        const wsRaw = await readDoc(tx, paths.workspace(wid));
        if (!wsRaw) throw new HttpError(404, 'Workspace not found');
        const wsData = wsRaw.data || {};
        const goalDocs = await queryDocs(tx, col.goals(wid));
        const goals = goalDocs.map((d) => docToRow('goal', d.id, d.data));
        const existingGoal = pickActiveModeGoal(goals);
        if (wsData.pull_forward_mode === true && existingGoal) {
          return { idempotent: true };
        }
        const taskDocs = await queryDocs(tx, col.tasks(wid));
        const tasks = taskDocs.map((d) => docToRow('task', d.id, d.data));
        const hbDocs = await queryDocs(tx, col.heartbeats(wid));
        const heartbeats = hbDocs.map((d) => docToRow('heartbeat', d.id, d.data));
        const count = await activeAgentCountFrom(tasks, heartbeats);
        if (count === 0) {
          throw new HttpError(
            409,
            'At least one active agent is required to enable Pull forward mode',
            { active_agent_count: 0 },
            'no_active_agent'
          );
        }
        const summary = await readSummary(tx);
        const goalId = newId('goal');
        const taskId = newId('tsk');
        const nextScan = nextScanAt(now);
        const goalRow = {
          id: goalId, title: PULL_FORWARD_GOAL_TITLE, outcome: PULL_FORWARD_GOAL_OUTCOME,
          status_note: null, next_steps: null, context_ref: null, is_misc: false,
          kind: PULL_FORWARD_MODE_GOAL_KIND, system_key: PULL_FORWARD_MODE_GOAL_SYSTEM_KEY,
          locked: true, created_by: PULL_FORWARD_ACTOR, state: 'active', owner_agent: null, target_date: null,
          priority: DEFAULT_PRIORITY, counts: emptyGoalCounts(),
          created_at: now, updated_at: now, workspace_id: wid,
        };
        tx.set(refFor(paths.goal(wid, goalId)), rowToDoc(fsClient, 'goal', goalRow));
        writeGoalEvent(tx, {
          goalId, type: 'goal_created', actor: PULL_FORWARD_ACTOR,
          data: { title: PULL_FORWARD_GOAL_TITLE, state: 'active', kind: 'mode' }, at: now,
        });
        const taskRow = {
          id: taskId, title: PULL_FORWARD_SCAN_TITLE, outcome: null,
          acceptance: PULL_FORWARD_SCAN_ACCEPTANCE, state: 'scheduled', project: null,
          goal_id: goalId, parent_id: null, owner_agent: PULL_FORWARD_SCAN_OWNER_AGENT, priority: DEFAULT_PRIORITY,
          next_check_at: nextScan, condition: null, timeout_at: null, needs_by: null,
          last_checked_at: null, links: '[]', action_item_id: null, completed_at: null,
          recurring: true, system_key: PULL_FORWARD_SCAN_SYSTEM_KEY, locked: true,
          created_by: PULL_FORWARD_ACTOR, created_at: now, updated_at: now, workspace_id: wid,
        };
        tx.set(refFor(paths.task(wid, taskId)), rowToDoc(fsClient, 'task', taskRow));
        writeTaskEvent(tx, {
          taskId, type: 'task_created', actor: PULL_FORWARD_ACTOR,
          data: { state: 'scheduled', title: PULL_FORWARD_SCAN_TITLE, system_key: PULL_FORWARD_SCAN_SYSTEM_KEY },
          at: now,
        });
        writeGoalEvent(tx, {
          goalId, type: 'mode_enabled', actor: actor || 'owner',
          data: { reason: 'mode_enabled', mode_goal_id: goalId, standing_task_id: taskId, next_scan_at: nextScan },
          at: now,
        });
        updateGoalEntry(summary, goalRow, []);
        writeSummary(tx, summary, now);
        tx.set(refFor(paths.workspace(wid)), { ...wsData, pull_forward_mode: true });
        return { idempotent: false };
      });
      cacheDeleteWorkspace(wid);
      return { ...result, ...(await pullForwardStatus()) };
    }

    async function disablePullForward({ now = nowIso(), actor = 'owner' } = {}) {
      const result = await db.runTransaction(async (tx) => {
        const wsRaw = await readDoc(tx, paths.workspace(wid));
        if (!wsRaw) throw new HttpError(404, 'Workspace not found');
        const wsData = wsRaw.data || {};
        const goalDocs = await queryDocs(tx, col.goals(wid));
        const goals = goalDocs.map((d) => docToRow('goal', d.id, d.data));
        const goal = pickActiveModeGoal(goals);
        if (wsData.pull_forward_mode !== true && !goal) return { idempotent: true };
        const taskDocs = goal
          ? await queryDocs(tx, col.tasks(wid).where('goal_id', '==', goal.id))
          : [];
        const tasks = taskDocs.map((d) => docToRow('task', d.id, d.data));
        const standing = goal ? pickStandingTask(tasks, goal.id) : null;
        const standingTasks = tasks.filter((t) => (
          t.system_key === PULL_FORWARD_SCAN_SYSTEM_KEY && !TERMINAL_STATES.has(t.state)
        ));
        const summary = await readSummary(tx);
        if (goal) {
          const after = { ...goal, state: 'dropped', updated_at: now, workspace_id: goal.workspace_id || wid };
          tx.set(refFor(paths.goal(wid, goal.id)), rowToDoc(fsClient, 'goal', after));
          writeGoalEvent(tx, {
            goalId: goal.id, type: 'mode_disabled', actor: actor || 'owner',
            data: {
              reason: 'mode_disabled', from: goal.state, to: 'dropped',
              mode_goal_id: goal.id, standing_task_id: standing ? standing.id : null,
            },
            at: now,
          });
          for (const task of standingTasks) {
            const taskAfter = {
              ...task, state: 'dropped', next_check_at: null, updated_at: now,
              workspace_id: task.workspace_id || wid,
            };
            tx.set(refFor(paths.task(wid, task.id)), rowToDoc(fsClient, 'task', taskAfter));
            writeTaskEvent(tx, {
              taskId: task.id, type: 'task_transitioned', actor: PULL_FORWARD_ACTOR,
              data: { from: task.state, to: 'dropped', reason: 'mode_disabled', evidence: null }, at: now,
            });
          }
          updateGoalEntry(summary, after, []);
          writeSummary(tx, summary, now);
        }
        tx.set(refFor(paths.workspace(wid)), { ...wsData, pull_forward_mode: false });
        return { idempotent: false };
      });
      cacheDeleteWorkspace(wid);
      return { ...result, ...(await pullForwardStatus()) };
    }

    async function scanPullForward(opts = {}) {
      try {
        return await scanPullForwardTx(opts);
      } catch (err) {
        if (err instanceof HttpError) throw err;
        return recordScanFailure({ ...opts, error: err });
      }
    }

    async function recordScanFailure({
      runId, trigger = 'nightly', now = nowIso(), mode = 'auto', agent = null, error,
    } = {}) {
      return db.runTransaction(async (tx) => {
        const existing = await readRunRow(tx, runId);
        if (existing) return { idempotent: true, run: existing };
        const wsRaw = await readDoc(tx, paths.workspace(wid));
        const wsData = wsRaw ? (wsRaw.data || {}) : {};
        const goalDocs = await queryDocs(tx, col.goals(wid));
        const goals = goalDocs.map((d) => docToRow('goal', d.id, d.data));
        const modeGoal = pickActiveModeGoal(goals);
        const taskDocs = await queryDocs(tx, col.tasks(wid));
        const tasks = taskDocs.map((d) => docToRow('task', d.id, d.data));
        const standing = modeGoal ? pickStandingTask(tasks, modeGoal.id) : null;
        const runDocs = await queryDocs(tx, col.pullForwardRuns(wid));
        const priorRuns = runDocs.map((d) => docToRow('run', d.id, d.data));
        const failure = nextScanFailureState(priorRuns, { now });
        const message = String(error && error.message ? error.message : error || 'scan failed');
        let actionItem = null;
        if (failure.escalated && standing && modeGoal) {
          const owner = workspaceOwnerOf(wsData);
          const dedupeKey = scanFailureDedupeKey(modeGoal.id, failure.streak_start);
          try {
            const created = await createActionItemInTx(tx, standing.id, {
              id: newId('act'),
              headline: 'Pull forward scan failed 3 times',
              question: `The nightly pull-forward scan failed 3 times in a row. Last error: ${message}. Check the run history and fix the cause.`,
              context: JSON.stringify({
                owner, source: 'pull_forward_scan_error', run_id: runId,
                attempts: failure.attempt, last_error: message, retry_at: failure.retry_at,
              }),
              options: JSON.stringify([]),
              kind: 'info',
              links: JSON.stringify([]),
              dedupeKey,
              source: 'pull_forward_scan_error',
              actor: PULL_FORWARD_ACTOR,
              now,
            }, {
              allowExistingOpen: true, keepTaskScheduled: true,
              nextCheckAt: failure.retry_at, allowSystemTask: true,
            });
            actionItem = created.action_item;
          } catch (itemErr) {
            // The failed run and retry schedule must still be recorded.
            void itemErr;
          }
        }
        if (standing) {
          const standingAfter = {
            ...standing, state: 'scheduled',
            action_item_id: actionItem ? actionItem.id : standing.action_item_id,
            next_check_at: failure.retry_at, updated_at: now,
            workspace_id: standing.workspace_id || wid,
          };
          tx.set(refFor(paths.task(wid, standing.id)), rowToDoc(fsClient, 'task', standingAfter));
        }
        const runRow = {
          id: newId('pfr'), workspace_id: wid, run_id: runId,
          mode_goal_id: modeGoal ? modeGoal.id : null, trigger, agent, mode,
          started_at: now, ended_at: now, tasks_scanned: 0, eligible_count: 0,
          moved: [], skipped: {}, deferred_cap: [],
          errors: [{
            message, at: now, attempt: failure.attempt, retry_at: failure.retry_at,
            escalated: failure.escalated, action_item_id: actionItem ? actionItem.id : null,
          }],
          late_by_minutes: trigger === 'nightly' ? lateByMinutes(now) : 0,
          eligible: [], skipped_tasks: [], goal_reports: [], vetoes: [], created_at: now,
        };
        tx.set(refFor(paths.pullForwardRun(wid, runId)), rowToDoc(fsClient, 'run', runRow));
        return { idempotent: false, run: runRow };
      });
    }

    async function scanPullForwardTx({
      runId, trigger = 'nightly', now = nowIso(), mode = 'auto', agent = null, simulateError = null,
    } = {}) {
      if (!runId || typeof runId !== 'string') throw new HttpError(400, 'run_id is required');
      if (!['nightly', 'idle_checkin'].includes(trigger)) {
        throw new HttpError(400, 'trigger must be nightly or idle_checkin');
      }
      if (!['report_only', 'auto'].includes(mode)) {
        throw new HttpError(400, 'mode must be report_only or auto');
      }
      const nowMs = Date.parse(now);
      if (!Number.isFinite(nowMs)) throw new HttpError(400, 'Invalid now timestamp');
      const result = await db.runTransaction(async (tx) => {
        const wsRaw = await readDoc(tx, paths.workspace(wid));
        if (!wsRaw || wsRaw.data.pull_forward_mode !== true) {
          throw new HttpError(409, 'Pull forward mode is not enabled', undefined, 'pull_forward_disabled');
        }
        const goalDocs = await queryDocs(tx, col.goals(wid));
        const goals = goalDocs.map((d) => docToRow('goal', d.id, d.data));
        const modeGoal = pickActiveModeGoal(goals);
        if (!modeGoal) {
          throw new HttpError(409, 'Pull forward mode is not enabled', undefined, 'pull_forward_disabled');
        }
        const existing = await readRunRow(tx, runId);
        if (existing) return { idempotent: true, run: existing };
        if (simulateError) throw new Error(simulateError);
        const taskDocs = await queryDocs(tx, col.tasks(wid));
        const tasks = taskDocs.map((d) => docToRow('task', d.id, d.data));
        const itemDocs = await queryDocs(tx, col.items(wid));
        const openItemTaskIds = new Set(itemDocs
          .map((d) => docToRow('item', d.id, d.data))
          .filter((it) => it.status === 'open' || it.status === 'deferred')
          .map((it) => it.task_id));
        const runDocs = await queryDocs(tx, col.pullForwardRuns(wid));
        const runs = runDocs.map((d) => docToRow('run', d.id, d.data));
        const plan = buildScanPlan({
          tasks, goals, openItemTaskIds, nowMs, trigger, agent, modeGoalId: modeGoal.id,
        });
        const goalReports = buildGoalReports({ goals, tasks, nowMs });
        let moved = [];
        let deferredCap = [];
        const eligible = plan.candidates;
        if (mode === 'auto') {
          const used = dailyMovesUsed(runs, now);
          const dailyRemaining = Math.max(0, PULL_FORWARD_DAILY_CAP - used);
          let cap = PULL_FORWARD_NIGHTLY_CAP;
          if (trigger === 'idle_checkin') {
            // PF-SEC-07: idle check-in scans share the 3-candidate/agent/day budget with
            // pickup/veto, so repeating the scan route cannot exceed it.
            const idleRemaining = Math.max(0,
              PULL_FORWARD_MAX_CANDIDATES_PER_CHECKIN - idleCheckinCandidatesUsed(runs, agent, now));
            cap = Math.min(1, idleRemaining);
          }
          const capped = applyMoveCaps(plan.candidates, {
          cap, dailyRemaining, highPriorityBypass: trigger === 'nightly',
        });
          deferredCap = capped.deferred.map((c) => ({ ...c, reason: 'deferred_cap' }));
          for (const candidate of capped.toMove) {
            const taskRow = tasks.find((t) => t.id === candidate.task_id);
            if (!taskRow) continue;
            const taskAfter = { ...taskRow, next_check_at: now, workspace_id: taskRow.workspace_id || wid };
            tx.set(refFor(paths.task(wid, taskRow.id)), rowToDoc(fsClient, 'task', taskAfter));
            writeTaskEvent(tx, {
              taskId: taskRow.id, type: 'pulled_forward', actor: PULL_FORWARD_ACTOR,
              data: {
                from: candidate.from, to: now, trigger, run_id: runId,
                reason: 'unblocked_future_work', overdue: candidate.overdue,
              },
              at: now,
            });
            moved.push({
              task_id: candidate.task_id, title: candidate.title, from: candidate.from, to: now,
              reason: 'unblocked_future_work', overdue: candidate.overdue,
              lead_seconds: candidate.lead_seconds, at: now,
            });
          }
        }
        const standing = pickStandingTask(tasks, modeGoal.id);
        if (standing) {
          const standingAfter = {
            ...standing, next_check_at: nextScanAt(now), updated_at: now,
            workspace_id: standing.workspace_id || wid,
          };
          tx.set(refFor(paths.task(wid, standing.id)), rowToDoc(fsClient, 'task', standingAfter));
        }
        const runRow = {
          id: newId('pfr'), workspace_id: wid, run_id: runId,
          mode_goal_id: modeGoal.id, trigger, agent, mode,
          started_at: now, ended_at: now, tasks_scanned: plan.tasks_scanned,
          eligible_count: plan.candidates.length, moved, skipped: plan.skipped,
          deferred_cap: deferredCap, errors: [],
          late_by_minutes: trigger === 'nightly' ? lateByMinutes(now) : 0,
          eligible, skipped_tasks: plan.skipped_tasks, goal_reports: goalReports,
          vetoes: [], created_at: now,
        };
        tx.set(refFor(paths.pullForwardRun(wid, runId)), rowToDoc(fsClient, 'run', runRow));
        tx.set(refFor(paths.workspace(wid)), {
          ...(wsRaw.data || {}), pull_forward_brief_line: briefLineForRun(runRow),
        });
        return { idempotent: false, run: runRow };
      });
      cacheDeleteWorkspace(wid);
      return result;
    }

    async function pickupPullForward({ agent, runId = null, now = nowIso() } = {}) {
      if (!agent || typeof agent !== 'string' || !agent.trim()) {
        throw new HttpError(400, 'agent is required');
      }
      const agentName = agent.trim();
      const nowMs = Date.parse(now);
      if (!Number.isFinite(nowMs)) throw new HttpError(400, 'Invalid now timestamp');

      const wsPre = await readWorkspaceRaw(null);
      if (!wsPre || wsPre.data.pull_forward_mode !== true) {
        throw new HttpError(409, 'Pull forward mode is not enabled', undefined, 'pull_forward_disabled');
      }
      const preGoalDocs = await queryDocs(null, col.goals(wid));
      const preGoals = preGoalDocs.map((d) => docToRow('goal', d.id, d.data));
      const preModeGoal = pickActiveModeGoal(preGoals);
      if (!preModeGoal) {
        throw new HttpError(409, 'Pull forward mode is not enabled', undefined, 'pull_forward_disabled');
      }
      const preTaskDocs = await queryDocs(null, col.tasks(wid));
      const preTasks = preTaskDocs.map((d) => docToRow('task', d.id, d.data));
      const preItemDocs = await queryDocs(null, col.items(wid));
      const preOpen = new Set(preItemDocs
        .map((d) => docToRow('item', d.id, d.data))
        .filter((it) => it.status === 'open' || it.status === 'deferred')
        .map((it) => it.task_id));
      const prePlan = buildScanPlan({
        tasks: preTasks, goals: preGoals, openItemTaskIds: preOpen, nowMs,
        trigger: 'idle_checkin', agent: agentName, modeGoalId: preModeGoal.id,
      });
      const chosen = prePlan.candidates[0] || null;
      // Brief pre-read window so concurrent pickups both plan before either transaction
      // commits; the transaction re-verifies the chosen task and the loser gets 409 task_claimed.
      await new Promise((resolve) => setTimeout(resolve, 10));

      return db.runTransaction(async (tx) => {
        const wsRaw = await readDoc(tx, paths.workspace(wid));
        if (!wsRaw || wsRaw.data.pull_forward_mode !== true) {
          throw new HttpError(409, 'Pull forward mode is not enabled', undefined, 'pull_forward_disabled');
        }
        const goalDocs = await queryDocs(tx, col.goals(wid));
        const goals = goalDocs.map((d) => docToRow('goal', d.id, d.data));
        const modeGoal = pickActiveModeGoal(goals);
        if (!modeGoal) {
          throw new HttpError(409, 'Pull forward mode is not enabled', undefined, 'pull_forward_disabled');
        }
        const runDocs = await queryDocs(tx, col.pullForwardRuns(wid));
        const runs = runDocs.map((d) => docToRow('run', d.id, d.data));
        const existingRun = runId ? (runs.find((r) => r.run_id === runId) || null) : null;
        if (existingRun) {
          if (existingRun.trigger !== 'idle_checkin') {
            throw new HttpError(409, 'Run is not an idle check-in run', undefined, 'run_not_idle_checkin');
          }
          if (String(existingRun.agent || '') !== agentName) {
            throw new HttpError(409, 'Run belongs to a different agent', undefined, 'run_agent_mismatch');
          }
          if (!existingRun.mode_goal_id || existingRun.mode_goal_id !== modeGoal.id) {
            throw new HttpError(409, 'Run belongs to a disabled pull forward mode', undefined, 'run_mode_disabled');
          }
          const existingDay = String(existingRun.started_at || existingRun.created_at || '').slice(0, 10);
          if (existingDay !== String(now).slice(0, 10)) {
            throw new HttpError(409, 'Run belongs to a different UTC day', undefined, 'run_day_mismatch');
          }
        }
        if (idleCheckinCandidatesUsed(runs, agentName, now) >= PULL_FORWARD_MAX_CANDIDATES_PER_CHECKIN) {
          throw new HttpError(409, 'Candidate limit reached for this check-in', undefined, 'candidate_limit_reached');
        }
        if (existingRun) {
          const runMoved = parseJson(existingRun.moved, []) || [];
          const runVetoes = parseJson(existingRun.vetoes, []) || [];
          const vetoedIds = new Set((Array.isArray(runVetoes) ? runVetoes : []).map((v) => v && v.task_id));
          const activeMove = (Array.isArray(runMoved) ? runMoved : []).find((m) => m && !vetoedIds.has(m.task_id));
          if (activeMove) {
            return { task: null, run_id: runId, claimed: false, cap_hit: null };
          }
        }
        const taskDocs = await queryDocs(tx, col.tasks(wid));
        const tasks = taskDocs.map((d) => docToRow('task', d.id, d.data));
        const itemDocs = await queryDocs(tx, col.items(wid));
        const openItemTaskIds = new Set(itemDocs
          .map((d) => docToRow('item', d.id, d.data))
          .filter((it) => it.status === 'open' || it.status === 'deferred')
          .map((it) => it.task_id));
        const plan = buildScanPlan({
          tasks, goals, openItemTaskIds, nowMs, trigger: 'idle_checkin', agent: agentName,
          modeGoalId: modeGoal.id,
        });
        const chosenNow = chosen ? plan.candidates.find((c) => c.task_id === chosen.task_id) || null : null;
        if (chosen && !chosenNow) {
          throw new HttpError(409, 'Task was already claimed', { task_id: chosen.task_id }, 'task_claimed');
        }
        const dailyRemaining = Math.max(0, PULL_FORWARD_DAILY_CAP - dailyMovesUsed(runs, now));
        const resolvedRunId = runId || newId('pfp');
        if (!chosenNow || dailyRemaining <= 0) {
          if (!existingRun) {
            const runRow = {
              id: newId('pfr'), workspace_id: wid, run_id: resolvedRunId,
              mode_goal_id: modeGoal.id, trigger: 'idle_checkin',
              agent: agentName, mode: 'auto', started_at: now, ended_at: now,
              tasks_scanned: plan.tasks_scanned, eligible_count: plan.candidates.length,
              moved: [], skipped: plan.skipped,
              deferred_cap: dailyRemaining <= 0
                ? plan.candidates.map((c) => ({ ...c, reason: 'deferred_cap' })) : [],
              errors: [], late_by_minutes: 0, eligible: plan.candidates,
              skipped_tasks: plan.skipped_tasks, goal_reports: [], vetoes: [], created_at: now,
            };
            tx.set(refFor(paths.pullForwardRun(wid, resolvedRunId)), rowToDoc(fsClient, 'run', runRow));
          }
          return {
            task: null, run_id: resolvedRunId, claimed: false,
            cap_hit: dailyRemaining <= 0 ? 'daily' : null,
          };
        }
        const taskRow = tasks.find((t) => t.id === chosenNow.task_id);
        const claimed = !taskRow.owner_agent;
        const taskAfter = {
          ...taskRow, next_check_at: now,
          owner_agent: claimed ? agentName : taskRow.owner_agent,
          workspace_id: taskRow.workspace_id || wid,
        };
        tx.set(refFor(paths.task(wid, taskRow.id)), rowToDoc(fsClient, 'task', taskAfter));
        writeTaskEvent(tx, {
          taskId: taskRow.id, type: 'pulled_forward', actor: PULL_FORWARD_ACTOR,
          data: {
            from: chosenNow.from, to: now, trigger: 'idle_checkin', run_id: resolvedRunId,
            reason: 'unblocked_future_work', overdue: chosenNow.overdue,
            claimed, owner_agent: claimed ? agentName : taskRow.owner_agent,
          },
          at: now,
        });
        const movedEntry = {
          task_id: taskRow.id, title: taskRow.title, from: chosenNow.from, to: now,
          reason: 'unblocked_future_work', overdue: chosenNow.overdue,
          lead_seconds: chosenNow.lead_seconds, at: now, claimed,
        };
        if (existingRun) {
          const moved = [...(parseJson(existingRun.moved, []) || []), movedEntry];
          const runAfter = {
            ...existingRun, moved, eligible_count: plan.candidates.length,
            tasks_scanned: plan.tasks_scanned, skipped: plan.skipped,
            skipped_tasks: plan.skipped_tasks, ended_at: now,
            workspace_id: existingRun.workspace_id || wid,
          };
          tx.set(refFor(paths.pullForwardRun(wid, resolvedRunId)), rowToDoc(fsClient, 'run', runAfter));
        } else {
          const runRow = {
            id: newId('pfr'), workspace_id: wid, run_id: resolvedRunId,
            mode_goal_id: modeGoal.id, trigger: 'idle_checkin',
            agent: agentName, mode: 'auto', started_at: now, ended_at: now,
            tasks_scanned: plan.tasks_scanned, eligible_count: plan.candidates.length,
            moved: [movedEntry], skipped: plan.skipped,
            deferred_cap: plan.candidates.slice(1).map((c) => ({ ...c, reason: 'deferred_cap' })),
            errors: [], late_by_minutes: 0, eligible: plan.candidates,
            skipped_tasks: plan.skipped_tasks, goal_reports: [], vetoes: [], created_at: now,
          };
          tx.set(refFor(paths.pullForwardRun(wid, resolvedRunId)), rowToDoc(fsClient, 'run', runRow));
        }
        return { task: taskAfter, run_id: resolvedRunId, claimed };
      });
    }

    function normalizeVetoOutcome(outcome) {
      if (typeof outcome !== 'string' || !outcome.trim()) {
        throw new HttpError(400, 'outcome is required', undefined, 'invalid_outcome');
      }
      const value = outcome.trim();
      if (value === 'waiting_on_condition') return 'waiting_on_condition';
      if (value === 'blocked_on_owner' || value === 'blocked_on_slava') return 'blocked_on_owner';
      throw new HttpError(
        400,
        'outcome must be waiting_on_condition or blocked_on_owner',
        undefined,
        'invalid_outcome'
      );
    }

    async function vetoPullForward({
      runId, taskId, reason, outcome = null, condition = null, timeoutAt = null,
      agent = null, now = nowIso(),
    } = {}) {
      if (!runId) throw new HttpError(400, 'run_id is required');
      if (!taskId) throw new HttpError(400, 'task_id is required');
      if (!reason || typeof reason !== 'string') throw new HttpError(400, 'reason is required');
      const normalizedOutcome = normalizeVetoOutcome(outcome);
      let conditionText = null;
      if (normalizedOutcome === 'waiting_on_condition') {
        if (condition !== null && condition !== undefined) conditionText = JSON.stringify(condition);
        if (!conditionText || conditionText === 'null' || conditionText === '""') {
          throw new HttpError(400, 'condition is required for waiting_on_condition', undefined, 'condition_required');
        }
        if (!timeoutAt || !Number.isFinite(Date.parse(timeoutAt))) {
          throw new HttpError(400, 'timeout_at is required for waiting_on_condition', undefined, 'timeout_at_required');
        }
      }
      return db.runTransaction(async (tx) => {
        const wsRaw = await readDoc(tx, paths.workspace(wid));
        if (!wsRaw || wsRaw.data.pull_forward_mode !== true) {
          throw new HttpError(409, 'Pull forward mode is not enabled', undefined, 'pull_forward_disabled');
        }
        const goalDocs = await queryDocs(tx, col.goals(wid));
        const goals = goalDocs.map((d) => docToRow('goal', d.id, d.data));
        const modeGoal = pickActiveModeGoal(goals);
        if (!modeGoal) {
          throw new HttpError(409, 'Pull forward mode is not enabled', undefined, 'pull_forward_disabled');
        }
        const run = await readRunRow(tx, runId);
        if (!run) throw new HttpError(404, 'Run not found');
        if (run.trigger !== 'idle_checkin') {
          throw new HttpError(409, 'Run is not an idle check-in run', undefined, 'run_not_idle_checkin');
        }
        if (!run.mode_goal_id || run.mode_goal_id !== modeGoal.id) {
          throw new HttpError(409, 'Run belongs to a disabled pull forward mode', undefined, 'run_mode_disabled');
        }
        if (run.agent && String(run.agent) !== String(agent || '')) {
          throw new HttpError(409, 'Run belongs to a different agent', undefined, 'run_agent_mismatch');
        }
        const runMoved = parseJson(run.moved, []) || [];
        if (!Array.isArray(runMoved) || !runMoved.some((m) => m && m.task_id === taskId)) {
          throw new HttpError(409, 'Task was not moved in this run', undefined, 'task_not_in_run');
        }
        const taskRaw = await readDoc(tx, paths.task(wid, taskId));
        if (!taskRaw) throw new HttpError(404, 'Task not found');
        const task = docToRow('task', taskRaw.id, taskRaw.data);
        if (TERMINAL_STATES.has(task.state)) {
          throw new HttpError(409, `Cannot veto a task in state ${task.state}`);
        }
        if (isSystemTask(task)) {
          throw new HttpError(409, 'System task is locked', undefined, 'system_task_locked');
        }
        let actionItem = null;
        if (normalizedOutcome === 'waiting_on_condition') {
          if (task.state !== 'waiting_on_condition'
            && !['scheduled', 'blocked_on_owner'].includes(task.state)) {
            throw new HttpError(409, `Cannot move task from ${task.state} to waiting_on_condition`);
          }
          const summary = await readSummary(tx);
          const taskAfter = {
            ...task, state: 'waiting_on_condition', condition: conditionText,
            timeout_at: timeoutAt, next_check_at: timeoutAt, updated_at: now,
            workspace_id: task.workspace_id || wid,
          };
          tx.set(refFor(paths.task(wid, taskId)), rowToDoc(fsClient, 'task', taskAfter));
          if (task.state !== 'waiting_on_condition') {
            writeTaskEvent(tx, {
              taskId, type: 'task_transitioned', actor: agent || PULL_FORWARD_ACTOR,
              data: {
                from: task.state, to: 'waiting_on_condition', reason: 'pull_forward_veto',
                run_id: runId, veto_reason: reason, condition: conditionText, timeout_at: timeoutAt,
              },
              at: now,
            });
          }
          touchTaskInQueue(summary, taskAfter);
          writeSummary(tx, summary, now);
        } else {
          const dedupeKey = `pull_forward_veto:${runId}:${taskId}`;
          const created = await createActionItemInTx(tx, taskId, {
            id: newId('act'),
            headline: `Pull forward veto: ${task.title}`,
            question: `Pulled-forward task "${task.title}" cannot be executed: ${reason}. Decide whether to reschedule, reassign, or unblock it.`,
            context: JSON.stringify({
              source: 'pull_forward_veto', run_id: runId, task_id: taskId,
              reason, outcome: normalizedOutcome, agent: agent || null,
            }),
            options: JSON.stringify([]),
            kind: 'info',
            links: JSON.stringify([]),
            dedupeKey,
            source: 'pull_forward_veto',
            actor: agent || PULL_FORWARD_ACTOR,
            now,
          }, { allowExistingOpen: true });
          actionItem = created.action_item;
        }
        const vetoes = [...(parseJson(run.vetoes, []) || [])];
        const veto = {
          task_id: taskId, reason, outcome: normalizedOutcome, agent: agent || null, at: now,
          ...(normalizedOutcome === 'waiting_on_condition'
            ? { condition: conditionText, timeout_at: timeoutAt }
            : { action_item_id: actionItem ? actionItem.id : null }),
        };
        vetoes.push(veto);
        const runAfter = {
          ...run, vetoes, ended_at: now, workspace_id: run.workspace_id || wid,
        };
        tx.set(refFor(paths.pullForwardRun(wid, runId)), rowToDoc(fsClient, 'run', runAfter));
        writeTaskEvent(tx, {
          taskId, type: 'pull_forward_veto', actor: agent || PULL_FORWARD_ACTOR,
          data: {
            reason, outcome: normalizedOutcome, run_id: runId,
            ...(actionItem ? { action_item_id: actionItem.id } : {}),
          },
          at: now,
        });
        return { run: runAfter, veto };
      });
    }

    async function pullForwardMetrics({ now = nowIso() } = {}) {
      const [runDocs, eventDocs, taskDocs] = await Promise.all([
        queryDocs(null, col.pullForwardRuns(wid)),
        queryDocs(null, col.taskEvents(wid)),
        queryDocs(null, col.tasks(wid)),
      ]);
      const runs = runDocs.map((d) => docToRow('run', d.id, d.data));
      const taskEvents = eventDocs.map((d) => docToRow('event', d.id, d.data));
      const tasks = taskDocs.map((d) => docToRow('task', d.id, d.data));
      return computePullForwardMetrics({ runs, taskEvents, tasks, nowMs: Date.parse(now) });
    }

    // --- Flows M1 (PRD v1 §5.2/§5.3) ---------------------------------------

    function flowRowFromDoc(doc) {
      if (!doc) return null;
      const data = fromFsDeep(doc.data);
      const definition = data.definition && typeof data.definition === 'object'
        ? data.definition
        : parseDefinition({ definition_json: data.definition_json });
      const metadata = parseMetadataValue(data.metadata);
      const layout = parseLayoutValue(data.layout);
      return {
        ...data,
        id: doc.id,
        workspace_id: data.workspace_id ?? wid,
        metadata,
        metadata_json: JSON.stringify(metadata),
        layout,
        layout_json: JSON.stringify(layout),
        definition,
        definition_json: JSON.stringify(definition),
        desired_schedule: parseDesiredScheduleValue(data.desired_schedule),
        is_public: Boolean(data.is_public),
        published_at: data.published_at ?? null,
      };
    }

    function versionRowFromDoc(doc) {
      if (!doc) return null;
      const data = fromFsDeep(doc.data);
      const definition = data.definition && typeof data.definition === 'object'
        ? data.definition
        : parseDefinition({ definition_json: data.definition_json });
      return {
        ...data,
        id: doc.id,
        flow_id: data.flow_id,
        version: data.version,
        definition,
        definition_json: JSON.stringify(definition),
      };
    }

    async function getFlowRow(id) {
      const raw = await readDoc(null, paths.flow(wid, id));
      return flowRowFromDoc(raw);
    }

    async function listFlows() {
      const docs = await queryDocs(null, col.flows(wid));
      const rows = docs.map(flowRowFromDoc);
      rows.sort((a, b) => {
        if (a.updated_at !== b.updated_at) return a.updated_at < b.updated_at ? 1 : -1;
        return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
      });
      return rows;
    }

    async function listFlowsUpdatedSince({ t, id = '', limit = 101 } = {}) {
      const baseQuery = col.flows(wid);
      let query = FieldFilter
        ? baseQuery.where(new FieldFilter('updated_at', '>=', t))
        : baseQuery.where('updated_at', '>=', t);
      query = query.orderBy('updated_at', 'asc').limit(limit);
      const docs = await queryDocs(null, query);
      let rows = docs.map(flowRowFromDoc);
      // The pinned query only orders by updated_at; fetch all rows at the cursor
      // timestamp so same-millisecond rows can be paged by (updated_at, id) without gaps.
      if (rows.some((r) => r.updated_at === t)) {
        const same = await queryDocs(null, col.flows(wid).where('updated_at', '==', t));
        const byId = new Map(rows.map((r) => [r.id, r]));
        for (const row of same.map(flowRowFromDoc)) byId.set(row.id, row);
        rows = [...byId.values()];
      }
      const after = (r) => r.updated_at > t || (r.updated_at === t && r.id > id);
      rows = rows.filter(after).sort((a, b) => {
        if (a.updated_at !== b.updated_at) return a.updated_at < b.updated_at ? -1 : 1;
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
      });
      if (rows.length < limit && docs.length === limit) {
        let moreQuery = FieldFilter
          ? col.flows(wid).where(new FieldFilter('updated_at', '>', t))
          : col.flows(wid).where('updated_at', '>', t);
        moreQuery = moreQuery.orderBy('updated_at', 'asc').limit(limit);
        const more = (await queryDocs(null, moreQuery)).map(flowRowFromDoc);
        const byId = new Map(rows.map((r) => [r.id, r]));
        for (const row of more) byId.set(row.id, row);
        rows = [...byId.values()].filter(after).sort((a, b) => {
          if (a.updated_at !== b.updated_at) return a.updated_at < b.updated_at ? -1 : 1;
          return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
        });
      }
      return rows.slice(0, limit);
    }

    async function getFlowStepMetadata(flowId) {
      const docs = await queryDocs(null, col.flowStepMetadata(wid, flowId));
      const out = {};
      for (const doc of docs) out[doc.id] = parseMetadataValue(doc.data.metadata);
      return out;
    }

    async function setFlowStepMetadata(flowId, entries, { now = nowIso() } = {}) {
      await db.runTransaction(async (tx) => {
        for (const entry of entries || []) {
          tx.set(refFor(paths.flowStepMetadata(wid, flowId, entry.step_id)), normalizeUndefined({
            metadata: parseMetadataValue(entry.metadata),
            updated_at: now,
          }));
        }
      });
      return getFlowStepMetadata(flowId);
    }

    async function patchFlowMetadata(flowId, metadata, { now = nowIso() } = {}) {
      const ok = await db.runTransaction(async (tx) => {
        const raw = await readDoc(tx, paths.flow(wid, flowId));
        if (!raw || raw.data.archived_at) return false;
        tx.update(refFor(paths.flow(wid, flowId)), {
          metadata: parseMetadataValue(metadata),
          updated_at: now,
        });
        return true;
      });
      if (!ok) return null;
      return getFlowRow(flowId);
    }

    async function createFlow({
      id, name, goal_id, description = null, runner_agent, definition, desired_schedule = null,
      metadata = {}, stepMetadata = [], is_public = false, published_at = null,
      created_by = null, now = nowIso(),
    }) {
      await db.runTransaction(async (tx) => {
        tx.set(refFor(paths.flow(wid, id)), normalizeUndefined({
          workspace_id: wid,
          name,
          goal_id: goal_id ?? null,
          description: description ?? null,
          runner_agent,
          version: 1,
          definition,
          definition_json: JSON.stringify(definition),
          metadata: parseMetadataValue(metadata),
          desired_schedule: desired_schedule ?? null,
          is_public: Boolean(is_public),
          published_at: published_at ?? null,
          created_by: created_by ?? null,
          created_at: now,
          updated_at: now,
          archived_at: null,
        }));
        tx.set(refFor(paths.flowVersion(wid, id, 1)), normalizeUndefined({
          flow_id: id,
          workspace_id: wid,
          version: 1,
          definition,
          definition_json: JSON.stringify(definition),
          created_at: now,
        }));
        for (const entry of stepMetadata || []) {
          tx.set(refFor(paths.flowStepMetadata(wid, id, entry.step_id)), normalizeUndefined({
            metadata: parseMetadataValue(entry.metadata),
            updated_at: now,
          }));
        }
      });
      return getFlowRow(id);
    }

    async function patchFlow(id, {
      name, goal_id, description, runner_agent, definition, desired_schedule, metadata, stepMetadata,
      layout, is_public, published_at, now = nowIso(),
    }) {
      const result = await db.runTransaction(async (tx) => {
        const raw = await readDoc(tx, paths.flow(wid, id));
        if (!raw) return null;
        const current = flowRowFromDoc(raw);
        if (current.archived_at) return null;
        const otherFieldsAbsent = name === undefined && goal_id === undefined
          && description === undefined && runner_agent === undefined
          && definition === undefined && desired_schedule === undefined;
        // metadata-only and layout-only PATCHes keep version; layout-only also keeps
        // updated_at (editor drags are not flow changes and stay out of sync).
        const metadataOnly = metadata !== undefined && layout === undefined
          && is_public === undefined && otherFieldsAbsent;
        const layoutOnly = layout !== undefined && metadata === undefined
          && is_public === undefined && otherFieldsAbsent;
        // Toggling public visibility keeps version but bumps updated_at.
        const isPublicOnly = is_public !== undefined && metadata === undefined
          && layout === undefined && otherFieldsAbsent;
        const noVersionBump = metadataOnly || layoutOnly || isPublicOnly;
        const nextVersion = noVersionBump ? Number(current.version) : Number(current.version) + 1;
        const nextDef = definition === undefined ? parseDefinition(current) : definition;
        const nextMetadata = metadata === undefined
          ? parseMetadataValue(current.metadata)
          : parseMetadataValue(metadata);
        const nextLayout = layout === undefined
          ? parseLayoutValue(current.layout)
          : parseLayoutValue(layout);
        const nextDesired = desired_schedule === undefined
          ? current.desired_schedule
          : (desired_schedule === null ? null : desired_schedule);
        const nextIsPublic = is_public === undefined ? Boolean(current.is_public) : Boolean(is_public);
        const nextPublishedAt = published_at === undefined
          ? (current.published_at ?? null)
          : (published_at ?? null);
        const next = {
          ...fromFsDeep(raw.data),
          workspace_id: wid,
          name: name === undefined ? current.name : name,
          goal_id: goal_id === undefined ? (current.goal_id ?? null) : (goal_id ?? null),
          description: description === undefined ? (current.description ?? null) : (description ?? null),
          runner_agent: runner_agent === undefined ? current.runner_agent : runner_agent,
          version: nextVersion,
          definition: nextDef,
          definition_json: JSON.stringify(nextDef),
          metadata: nextMetadata,
          layout: nextLayout,
          desired_schedule: nextDesired,
          is_public: nextIsPublic,
          published_at: nextPublishedAt,
          updated_at: layoutOnly ? current.updated_at : now,
        };
        tx.set(refFor(paths.flow(wid, id)), normalizeUndefined(next));
        if (!noVersionBump) {
          tx.set(refFor(paths.flowVersion(wid, id, nextVersion)), normalizeUndefined({
            flow_id: id,
            workspace_id: wid,
            version: nextVersion,
            definition: nextDef,
            definition_json: JSON.stringify(nextDef),
            created_at: now,
          }));
        }
        for (const entry of stepMetadata || []) {
          tx.set(refFor(paths.flowStepMetadata(wid, id, entry.step_id)), normalizeUndefined({
            metadata: parseMetadataValue(entry.metadata),
            updated_at: now,
          }));
        }
        return { id };
      });
      if (!result) return null;
      return getFlowRow(id);
    }

    async function getFlowImportKey(idempotencyKey) {
      const keyHash = sha256Hex(String(idempotencyKey));
      const raw = await readDoc(null, paths.flowImportKey(wid, keyHash));
      return raw?.data?.flow_id ?? null;
    }

    async function setFlowImportKey(idempotencyKey, flowId, { now = nowIso() } = {}) {
      const keyHash = sha256Hex(String(idempotencyKey));
      const ref = refFor(paths.flowImportKey(wid, keyHash));
      const existing = await ref.get();
      if (existing.exists) return;
      await ref.set(normalizeUndefined({
        key_hash: keyHash,
        flow_id: flowId,
        created_at: now,
      }));
    }

    async function archiveFlow(id, { now = nowIso() } = {}) {
      const result = await db.runTransaction(async (tx) => {
        const raw = await readDoc(tx, paths.flow(wid, id));
        if (!raw) return null;
        const data = fromFsDeep(raw.data);
        const scheduleDocs = await queryDocs(
          tx, col.flowSchedules(wid).where('flow_id', '==', id)
        );
        if (!data.archived_at) {
          tx.update(refFor(paths.flow(wid, id)), { archived_at: now, updated_at: now });
        }
        const revoked = [];
        for (const s of scheduleDocs) {
          if (s.data.status === 'active') {
            tx.update(refFor(paths.flowSchedule(wid, s.id)), {
              status: 'revoked', revoked_at: now, revoked_reason: 'flow_deleted',
            });
            revoked.push(s.id);
          }
        }
        return { revoked };
      });
      if (!result) return null;
      return { flow: await getFlowRow(id), revoked: result.revoked };
    }

    async function listFlowVersions(flowId) {
      const docs = await queryDocs(null, col.flowVersions(wid).where('flow_id', '==', flowId));
      return docs.map(versionRowFromDoc).sort((a, b) => Number(b.version) - Number(a.version));
    }

    async function getFlowVersion(flowId, version) {
      const raw = await readDoc(null, paths.flowVersion(wid, flowId, version));
      return versionRowFromDoc(raw);
    }

    function scheduleRowFromDoc(doc) {
      if (!doc) return null;
      const data = fromFsDeep(doc.data);
      return {
        ...data,
        id: doc.id,
        flow_id: data.flow_id,
        workspace_id: data.workspace_id ?? wid,
      };
    }

    async function getFlowScheduleRow(flowId, scheduleId) {
      const raw = await readDoc(null, paths.flowSchedule(wid, scheduleId));
      const row = scheduleRowFromDoc(raw);
      if (!row || row.flow_id !== flowId) return null;
      return row;
    }

    async function listFlowSchedules(flowId) {
      const docs = await queryDocs(null, col.flowSchedules(wid).where('flow_id', '==', flowId));
      return docs.map(scheduleRowFromDoc).sort((a, b) => {
        if (a.registered_at !== b.registered_at) return a.registered_at < b.registered_at ? 1 : -1;
        return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
      });
    }

    async function createFlowSchedule(flowId, {
      id, agent_handle, agent_schedule_id, cadence_text = null, timezone = null,
      next_run_at = null, now = nowIso(),
    }) {
      const lockHash = sha256Hex(`${flowId}\n${agent_handle}\n${agent_schedule_id}`).slice(0, 40);
      const result = await db.runTransaction(async (tx) => {
        const lockRaw = await readDoc(tx, paths.flowScheduleLock(wid, lockHash));
        let scheduleId = lockRaw?.data?.schedule_id || null;
        let created = false;
        let existing = null;
        if (scheduleId) {
          const sRaw = await readDoc(tx, paths.flowSchedule(wid, scheduleId));
          existing = scheduleRowFromDoc(sRaw);
        }
        if (!scheduleId || !existing) {
          scheduleId = id;
          created = true;
        }
        const scheduleDocs = await queryDocs(tx, col.flowSchedules(wid).where('flow_id', '==', flowId));
        const superseded = [];
        for (const s of scheduleDocs) {
          if (s.id !== scheduleId && s.data.status === 'active') {
            tx.update(refFor(paths.flowSchedule(wid, s.id)), {
              status: 'revoked', revoked_at: now, revoked_reason: 'superseded',
            });
            superseded.push(s.id);
          }
        }
        const doc = {
          workspace_id: wid,
          flow_id: flowId,
          agent_handle,
          agent_schedule_id,
          cadence_text: cadence_text ?? null,
          timezone: timezone ?? null,
          next_run_at: next_run_at ?? null,
          status: 'active',
          registered_at: existing ? existing.registered_at : now,
          last_seen_at: now,
          revoked_at: null,
          revoked_reason: null,
        };
        tx.set(refFor(paths.flowSchedule(wid, scheduleId)), normalizeUndefined(doc));
        if (created) {
          tx.set(refFor(paths.flowScheduleLock(wid, lockHash)), {
            schedule_id: scheduleId, flow_id: flowId, agent_handle, agent_schedule_id,
          });
        }
        tx.update(refFor(paths.flow(wid, flowId)), { updated_at: now });
        return { scheduleId, created, superseded };
      });
      return {
        schedule: await getFlowScheduleRow(flowId, result.scheduleId),
        created: result.created,
        superseded: result.superseded,
      };
    }

    async function patchFlowSchedule(flowId, scheduleId, patch, { now = nowIso() } = {}) {
      const result = await db.runTransaction(async (tx) => {
        const raw = await readDoc(tx, paths.flowSchedule(wid, scheduleId));
        if (!raw || raw.data.flow_id !== flowId) return null;
        const current = scheduleRowFromDoc(raw);
        let status = current.status;
        let revokedAt = current.revoked_at ?? null;
        let revokedReason = current.revoked_reason ?? null;
        if (patch.status !== undefined) {
          status = patch.status;
          if (status === 'revoked') {
            revokedAt = now;
            revokedReason = 'agent_revoked';
          } else if (status === 'active') {
            revokedAt = null;
            revokedReason = null;
          }
        }
        const next = {
          ...fromFsDeep(raw.data),
          workspace_id: wid,
          flow_id: flowId,
          cadence_text: patch.cadence_text === undefined ? (current.cadence_text ?? null) : patch.cadence_text,
          timezone: patch.timezone === undefined ? (current.timezone ?? null) : patch.timezone,
          next_run_at: patch.next_run_at === undefined ? (current.next_run_at ?? null) : patch.next_run_at,
          status,
          revoked_at: revokedAt,
          revoked_reason: revokedReason,
          last_seen_at: now,
        };
        const docs = status === 'active'
          ? await queryDocs(tx, col.flowSchedules(wid).where('flow_id', '==', flowId))
          : [];
        tx.set(refFor(paths.flowSchedule(wid, scheduleId)), normalizeUndefined(next));
        const superseded = [];
        if (status === 'active') {
          for (const s of docs) {
            if (s.id !== scheduleId && s.data.status === 'active') {
              tx.update(refFor(paths.flowSchedule(wid, s.id)), {
                status: 'revoked', revoked_at: now, revoked_reason: 'superseded',
              });
              superseded.push(s.id);
            }
          }
        }
        tx.update(refFor(paths.flow(wid, flowId)), { updated_at: now });
        return { superseded };
      });
      if (!result) return null;
      return { schedule: await getFlowScheduleRow(flowId, scheduleId), superseded: result.superseded };
    }

    async function revokeFlowSchedule(flowId, scheduleId, { reason = 'agent_revoked', now = nowIso() } = {}) {
      const ok = await db.runTransaction(async (tx) => {
        const raw = await readDoc(tx, paths.flowSchedule(wid, scheduleId));
        if (!raw || raw.data.flow_id !== flowId) return false;
        if (raw.data.status !== 'revoked') {
          tx.update(refFor(paths.flowSchedule(wid, scheduleId)), {
            status: 'revoked', revoked_at: now, revoked_reason: reason,
          });
        }
        tx.update(refFor(paths.flow(wid, flowId)), { updated_at: now });
        return true;
      });
      if (!ok) return null;
      return { schedule: await getFlowScheduleRow(flowId, scheduleId) };
    }

    function executionRowFromDoc(doc) {
      if (!doc) return null;
      const data = fromFsDeep(doc.data);
      return { ...data, id: doc.id, workspace_id: data.workspace_id ?? wid };
    }

    function stepRowFromDoc(doc) {
      if (!doc) return null;
      const data = fromFsDeep(doc.data);
      return {
        execution_id: data.execution_id,
        step_id: data.step_id,
        state: data.state,
        started_at: data.started_at ?? null,
        finished_at: data.finished_at ?? null,
        output: data.output ?? null,
        output_chars: data.output_chars ?? 0,
        output_truncated: Boolean(data.output_truncated),
        error: data.error ?? null,
        task_id: data.task_id ?? null,
        delivered_at: data.delivered_at ?? null,
        delivery_ref: data.delivery_ref ?? null,
        updated_at: data.updated_at,
      };
    }

    async function listFlowExecutionSteps(executionId) {
      const docs = await queryDocs(
        null, col.flowExecutionSteps(wid).where('execution_id', '==', executionId)
      );
      return docs.map(stepRowFromDoc).sort((a, b) => (a.step_id < b.step_id ? -1 : a.step_id > b.step_id ? 1 : 0));
    }

    async function getFlowExecutionRow(flowId, executionId) {
      const raw = await readDoc(null, paths.flowExecution(wid, executionId));
      const row = executionRowFromDoc(raw);
      if (!row || row.flow_id !== flowId) return null;
      return row;
    }

    async function listFlowExecutions(flowId, { limit = 30, cursor = null } = {}) {
      const docs = await queryDocs(null, col.flowExecutions(wid).where('flow_id', '==', flowId));
      let ordered = sortExecutionsNewestFirst(docs.map(executionRowFromDoc));
      if (cursor) {
        ordered = ordered.filter((r) => executionFollowsCursor(r, cursor));
      }
      const rows = ordered.slice(0, limit);
      const hasMore = ordered.length > limit;
      return { rows, hasMore };
    }

    async function getFlowExecution(flowId, executionId) {
      const execution = await getFlowExecutionRow(flowId, executionId);
      if (!execution) return null;
      return { execution, steps: await listFlowExecutionSteps(executionId) };
    }

    async function requestFlowExecutionCancel(flowId, executionId, { now = nowIso() } = {}) {
      return db.runTransaction(async (tx) => {
        const raw = await readDoc(tx, paths.flowExecution(wid, executionId));
        const row = executionRowFromDoc(raw);
        if (!row || row.flow_id !== flowId) return null;
        const next = { ...row, cancel_requested_at: now, updated_at: now, workspace_id: wid };
        const { id, ...doc } = next;
        tx.set(refFor(paths.flowExecution(wid, executionId)), normalizeUndefined(doc));
        return next;
      });
    }

    async function upsertFlowExecution(flowId, agentExecutionId, report, { now = nowIso() } = {}) {
      const lockHash = sha256Hex(`${flowId}\n${agentExecutionId}`).slice(0, 40);
      const result = await db.runTransaction(async (tx) => {
        const lockRaw = await readDoc(tx, paths.flowExecutionLock(wid, lockHash));
        let executionId = lockRaw?.data?.execution_id || null;
        let existing = null;
        if (executionId) {
          const eRaw = await readDoc(tx, paths.flowExecution(wid, executionId));
          existing = executionRowFromDoc(eRaw);
        }
        if (existing) {
          if (Date.parse(report.reported_at) <= Date.parse(existing.last_reported_at)) {
            return { applied: false, executionId, stale: true };
          }
        } else {
          executionId = newId('flx');
        }
        const oldSteps = await queryDocs(
          tx, col.flowExecutionSteps(wid).where('execution_id', '==', executionId)
        );
        const doc = {
          workspace_id: wid,
          flow_id: flowId,
          flow_version: report.flow_version,
          agent_execution_id: agentExecutionId,
          schedule_id: report.schedule_id ?? null,
          trigger: report.trigger,
          state: report.state,
          started_at: report.started_at ?? null,
          finished_at: report.finished_at ?? null,
          last_reported_at: report.reported_at,
          received_at: now,
          error: report.error ?? null,
          reported_by: report.reported_by ?? null,
          request_task_id: report.request_task_id ?? null,
          cancel_requested_at: existing ? (existing.cancel_requested_at ?? null) : null,
          created_at: existing ? existing.created_at : now,
          updated_at: now,
        };
        for (const s of oldSteps) tx.delete(s.ref);
        tx.set(refFor(paths.flowExecution(wid, executionId)), normalizeUndefined(doc));
        if (!existing) {
          tx.set(refFor(paths.flowExecutionLock(wid, lockHash)), {
            execution_id: executionId, flow_id: flowId, agent_execution_id: agentExecutionId,
          });
        }
        for (const step of report.steps) {
          tx.set(refFor(paths.flowExecutionStep(wid, executionId, step.step_id)), normalizeUndefined({
            execution_id: executionId,
            step_id: step.step_id,
            state: step.state,
            started_at: step.started_at ?? null,
            finished_at: step.finished_at ?? null,
            output: step.output ?? null,
            output_chars: step.output_chars ?? 0,
            output_truncated: Boolean(step.output_truncated),
            error: step.error ?? null,
            task_id: step.task_id ?? null,
            delivered_at: step.delivered_at ?? null,
            delivery_ref: step.delivery_ref ?? null,
            updated_at: now,
          }));
        }
        return { applied: true, executionId };
      });
      const execution = await getFlowExecutionRow(flowId, result.executionId);
      const steps = await listFlowExecutionSteps(result.executionId);
      return { applied: result.applied, execution, steps };
    }
    // --- metric records (workspaces/{wid}/metrics/{metric_key}) --------------

    async function getMetricRecord(metricKey) {
      const raw = await readDoc(null, paths.metric(wid, metricKey));
      if (!raw) return null;
      const data = raw.data || {};
      return {
        key: metricKey,
        value: data.value === undefined ? null : data.value,
        computed_at: data.computed_at ?? null,
        source: data.source ?? null,
        demo: Boolean(data.demo),
        daily: Array.isArray(data.daily) ? data.daily : null,
        label: data.label ?? null,
        target: data.target === undefined || data.target === null ? null : Number(data.target),
        reached_at: data.reached_at ?? null,
      };
    }

    async function putMetricRecord({
      key, value, computed_at = null, source = 'refresh_job', demo = false, daily = null,
      label = null, target = null, reached_at = null, now = nowIso(),
    }) {
      if (!key) throw new HttpError(400, 'metric key is required');
      const doc = {
        value,
        computed_at,
        source,
        demo: Boolean(demo),
        label,
        target,
        reached_at,
        updated_at: now,
        workspace_id: wid,
      };
      if (Array.isArray(daily)) doc.daily = daily;
      await refFor(paths.metric(wid, key)).set(doc);
      return getMetricRecord(key);
    }

    async function deleteMetricRecord(metricKey) {
      await refFor(paths.metric(wid, metricKey)).delete();
      return { removed: 1 };
    }

    // --- work-log report schedules and KPIs ------------------------------
    async function getReportSchedule() {
      const docs = await queryDocs(null, col.reportSchedules(wid).limit(1));
      if (!docs.length) return null;
      return normalizeScheduleRow(docToRow('reportSchedule', docs[0].id, docs[0].data));
    }

    async function saveReportSchedule({ id = null, enabled, cadence, send_time, timezone, goal_scope, channels, now }) {
      return db.runTransaction(async (tx) => {
        const docs = await queryDocs(tx, col.reportSchedules(wid).limit(1));
        const existing = docs[0] || null;
        const scheduleId = existing ? existing.id : id;
        const existingRow = existing ? docToRow('reportSchedule', existing.id, existing.data) : null;
        const enabledAt = enabled
          ? (existingRow && existingRow.enabled && existingRow.enabled_at ? existingRow.enabled_at : now)
          : null;
        const row = {
          id: scheduleId,
          workspace_id: wid,
          enabled: Boolean(enabled),
          cadence,
          send_time,
          timezone,
          goal_scope,
          channels,
          enabled_at: enabledAt,
          created_at: existingRow ? existingRow.created_at : now,
          updated_at: now,
        };
        tx.set(refFor(paths.reportSchedule(wid, scheduleId)), rowToDoc(fsClient, 'reportSchedule', row));
        return normalizeScheduleRow(row);
      });
    }

    async function listGoalKpis(goalId = null) {
      const docs = await queryDocs(
        null,
        goalId ? col.goalKpis(wid).where('goal_id', '==', goalId) : col.goalKpis(wid),
      );
      return docs
        .map((d) => normalizeKpiRow(docToRow('goalKpi', d.id, d.data)))
        .sort((a, b) => (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)));
    }

    async function getGoalKpi(id) {
      const raw = await readDoc(null, paths.goalKpi(wid, id));
      if (!raw) return null;
      return normalizeKpiRow(docToRow('goalKpi', raw.id, raw.data));
    }

    async function createGoalKpi({ id, goal_id, name, unit = null, direction = 'increase', baseline = null, target = null, source = null, source_url = null, updated_by = null, now }) {
      return db.runTransaction(async (tx) => {
        const row = {
          id, workspace_id: wid, goal_id, name, unit, direction, baseline, target,
          current: null, current_as_of: null, source, source_url, updated_by,
          created_at: now, updated_at: now,
        };
        tx.set(refFor(paths.goalKpi(wid, id)), rowToDoc(fsClient, 'goalKpi', row));
        return normalizeKpiRow(row);
      });
    }

    async function updateGoalKpi(id, { set = {}, now }) {
      return db.runTransaction(async (tx) => {
        const raw = await readDoc(tx, paths.goalKpi(wid, id));
        if (!raw) throw new HttpError(404, 'KPI not found');
        const row = docToRow('goalKpi', raw.id, raw.data);
        Object.assign(row, set);
        row.updated_at = now;
        tx.set(refFor(paths.goalKpi(wid, id)), rowToDoc(fsClient, 'goalKpi', row));
        return normalizeKpiRow(row);
      });
    }

    async function getLatestGoalKpiSnapshotAtOrBefore(kpiId, asOf) {
      const docs = await queryDocs(null, col.goalKpiSnapshots(wid).where('kpi_id', '==', kpiId));
      const rows = docs
        .map((d) => normalizeKpiSnapshotRow(docToRow('goalKpiSnapshot', d.id, d.data)))
        .filter((r) => r && String(r.as_of) <= String(asOf));
      rows.sort((a, b) => {
        if (a.as_of !== b.as_of) return a.as_of < b.as_of ? 1 : -1;
        if (a.recorded_at !== b.recorded_at) return a.recorded_at < b.recorded_at ? 1 : -1;
        return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
      });
      return rows[0] || null;
    }

    async function listGoalKpiSnapshots({ kpiId, asOf = null } = {}) {
      const docs = await queryDocs(null, col.goalKpiSnapshots(wid).where('kpi_id', '==', kpiId));
      return docs
        .map((d) => normalizeKpiSnapshotRow(docToRow('goalKpiSnapshot', d.id, d.data)))
        .filter((r) => !asOf || String(r.as_of) <= String(asOf))
        .sort((a, b) => {
          if (a.as_of !== b.as_of) return a.as_of < b.as_of ? -1 : 1;
          if (a.recorded_at !== b.recorded_at) return a.recorded_at < b.recorded_at ? -1 : 1;
          return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
        });
    }

    async function appendGoalKpiSnapshot({ id, kpi_id, goal_id, value, as_of, source, recorded_by = null, recorded_at }) {
      return db.runTransaction(async (tx) => {
        const kpiRaw = await readDoc(tx, paths.goalKpi(wid, kpi_id));
        if (!kpiRaw) throw new HttpError(404, 'KPI not found');
        const kpiRow = docToRow('goalKpi', kpiRaw.id, kpiRaw.data);
        const snapshotDocs = await queryDocs(tx, col.goalKpiSnapshots(wid).where('kpi_id', '==', kpi_id));
        const snapshots = snapshotDocs.map((d) => normalizeKpiSnapshotRow(docToRow('goalKpiSnapshot', d.id, d.data)));
        const newSnapshot = {
          id,
          workspace_id: wid,
          goal_id: goal_id || kpiRow.goal_id,
          kpi_id,
          value,
          as_of,
          source,
          recorded_by,
          recorded_at,
        };
        snapshots.push(newSnapshot);
        snapshots.sort((a, b) => {
          if (a.as_of !== b.as_of) return a.as_of < b.as_of ? 1 : -1;
          if (a.recorded_at !== b.recorded_at) return a.recorded_at < b.recorded_at ? 1 : -1;
          return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
        });
        const latest = snapshots[0];
        kpiRow.current = latest.value;
        kpiRow.current_as_of = latest.as_of;
        kpiRow.source = latest.source;
        kpiRow.updated_at = recorded_at;
        tx.set(refFor(paths.goalKpiSnapshot(wid, id)), rowToDoc(fsClient, 'goalKpiSnapshot', newSnapshot));
        tx.set(refFor(paths.goalKpi(wid, kpi_id)), rowToDoc(fsClient, 'goalKpi', kpiRow));
        return { kpi: normalizeKpiRow(kpiRow), snapshot: normalizeKpiSnapshotRow(newSnapshot) };
      });
    }

    // --- work-log report runs ---------------------------------------------
    async function getReportRun(id) {
      const raw = await readDoc(null, paths.reportRun(wid, id));
      if (!raw) return null;
      return normalizeReportRunRow(docToRow('reportRun', raw.id, raw.data));
    }

    async function listReportRuns({ scheduleId = null, limit = 50 } = {}) {
      const n = Math.min(Math.max(Math.floor(Number(limit) || 50), 1), 500);
      const docs = await queryDocs(
        null,
        scheduleId
          ? col.reportRuns(wid).where('schedule_id', '==', scheduleId)
          : col.reportRuns(wid),
      );
      return docs
        .map((d) => normalizeReportRunRow(docToRow('reportRun', d.id, d.data)))
        .sort((a, b) => {
          if (a.created_at !== b.created_at) return a.created_at < b.created_at ? 1 : -1;
          return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
        })
        .slice(0, n);
    }

    async function getReportRunForPeriod(scheduleId, periodStart, { force = false } = {}) {
      const docs = await queryDocs(
        null,
        col.reportRuns(wid)
          .where('schedule_id', '==', scheduleId)
          .where('period_start', '==', periodStart),
      );
      const rows = docs
        .map((d) => normalizeReportRunRow(docToRow('reportRun', d.id, d.data)))
        .filter((r) => (force ? r.force : !r.force));
      rows.sort((a, b) => {
        if (a.created_at !== b.created_at) return a.created_at < b.created_at ? 1 : -1;
        return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
      });
      return rows[0] || null;
    }

    async function createReportRunIfAbsent(row) {
      return db.runTransaction(async (tx) => {
        if (!row.force) {
          const docs = await queryDocs(
            tx,
            col.reportRuns(wid)
              .where('schedule_id', '==', row.schedule_id)
              .where('period_start', '==', row.period_start),
          );
          const existing = docs
            .map((d) => normalizeReportRunRow(docToRow('reportRun', d.id, d.data)))
            .filter((r) => !r.force)
            .sort((a, b) => {
              if (a.created_at !== b.created_at) return a.created_at < b.created_at ? 1 : -1;
              return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
            })[0];
          if (existing) return { run: existing, created: false };
        }
        const now = row.created_at || nowIso();
        const full = {
          ...row,
          workspace_id: wid,
          schedule_id: row.schedule_id ?? null,
          cadence: row.cadence || 'weekly',
          timezone: row.timezone || 'UTC',
          status: row.status || 'due',
          force: Boolean(row.force),
          first_report: Boolean(row.first_report),
          quiet: Boolean(row.quiet),
          fallback: Boolean(row.fallback),
          delivery_attempts: Number(row.delivery_attempts || 0),
          created_at: now,
          updated_at: row.updated_at || now,
        };
        for (const column of REPORT_RUN_COLUMNS) {
          if (full[column] === undefined) full[column] = null;
        }
        tx.set(refFor(paths.reportRun(wid, row.id)), rowToDoc(fsClient, 'reportRun', full));
        return { run: normalizeReportRunRow(full), created: true };
      });
    }

    async function updateReportRun(id, { set = {}, now = nowIso() } = {}) {
      return db.runTransaction(async (tx) => {
        const raw = await readDoc(tx, paths.reportRun(wid, id));
        if (!raw) return null;
        const row = docToRow('reportRun', raw.id, raw.data);
        const allowed = new Set(REPORT_RUN_COLUMNS.filter((c) => !['id', 'workspace_id', 'created_at'].includes(c)));
        for (const [key, value] of Object.entries(set)) {
          if (allowed.has(key)) row[key] = value;
        }
        row.updated_at = now;
        tx.set(refFor(paths.reportRun(wid, id)), rowToDoc(fsClient, 'reportRun', row));
        return normalizeReportRunRow(docToRow('reportRun', id, rowToDoc(fsClient, 'reportRun', row)));
      });
    }

    async function listTaskEventsInRange({ start, end, type = null } = {}) {
      const docs = await queryDocs(
        null,
        col.taskEvents(wid).where('created_at', '>=', start).where('created_at', '<', end),
      );
      let rows = docs.map((d) => docToRow('event', d.id, d.data));
      if (type) rows = rows.filter((r) => r.type === type);
      rows.sort((a, b) => {
        if (a.created_at !== b.created_at) return a.created_at < b.created_at ? -1 : 1;
        return String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0;
      });
      return rows;
    }

    async function listGoalEventsInRange({ start, end, type = null } = {}) {
      const docs = await queryDocs(
        null,
        col.goalEvents(wid).where('created_at', '>=', start).where('created_at', '<', end),
      );
      let rows = docs.map((d) => docToRow('event', d.id, d.data));
      if (type) rows = rows.filter((r) => r.type === type);
      rows.sort((a, b) => {
        if (a.created_at !== b.created_at) return a.created_at < b.created_at ? -1 : 1;
        return String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0;
      });
      return rows;
    }

    async function listOpenActionItems() {
      const docs = await queryDocs(null, col.items(wid).where('status', '==', 'open'));
      return docs
        .map((d) => docToRow('item', d.id, d.data))
        .sort((a, b) => (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)));
    }

    return {
      workspaceId: wid,
      getWorkspace: () => resolveWorkspace(wid),
      getMetricRecord,
      putMetricRecord,
      deleteMetricRecord,
      getRootMetric: (key) => getRootMetric(key),
      listRootMetricDaily: (key) => listRootMetricDaily(key),
      getTaskRow,
      getGoalRow,
      getActionItemRow,
      findOpenActionItem,
      getLatestHeartbeatRow,
      goalCounts,
      goalBlockedItems,
      goalClosedItems,
      goalInlineItems,
      derivedNextSteps,
      reopenExpiredDeferred,
      queueRows,
      heartbeatStatus,
      healthCounts,
      logEvent,
      logGoalEvent,
      listGoals,
      listGoalsSummary,
      createGoal,
      ensureMiscGoal,
      patchGoal,
      recordGoalCheck,
      recordGoalCheckError,
      listTasks,
      listTasksByGoal,
      listTasksByCreatedBy,
      listChildTasks,
      listChildTasksForParents,
      listAllTasksOrdered,
      createTask,
      createTaskWithActionItem,
      patchTask,
      patchTaskOwner,
      transitionTask,
      bumpTask,
      listActionItemsByTask,
      listActionItemsByGoal,
      addAttachments,
      removeAttachment,
      createActionItem,
      assignActionItem,
      answerActionItem,
      deferActionItem,
      dropActionItem,
      getActionItemByDedupeKey,
      releaseActionItemDedupeKey,
      listTaskEvents,
      listGoalEvents,
      postHeartbeat,
      exportData,
      backfillTaskOwners,
      assignUnowned,
      getReportSchedule,
      saveReportSchedule,
      listGoalKpis,
      getGoalKpi,
      createGoalKpi,
      updateGoalKpi,
      getLatestGoalKpiSnapshotAtOrBefore,
      listGoalKpiSnapshots,
      appendGoalKpiSnapshot,
      getReportRun,
      listReportRuns,
      getReportRunForPeriod,
      createReportRunIfAbsent,
      updateReportRun,
      listTaskEventsInRange,
      listGoalEventsInRange,
      listOpenActionItems,
      reconcileSummary,
      pullForwardStatus,
      enablePullForward,
      disablePullForward,
      scanPullForward,
      pickupPullForward,
      vetoPullForward,
      listPullForwardRuns,
      getPullForwardRunByRunId,
      pullForwardMetrics,
      getFlowRow,
      listFlows,
      listFlowsUpdatedSince,
      createFlow,
      patchFlow,
      patchFlowMetadata,
      getFlowImportKey,
      setFlowImportKey,
      getFlowStepMetadata,
      setFlowStepMetadata,
      archiveFlow,
      listFlowVersions,
      getFlowVersion,
      listFlowSchedules,
      createFlowSchedule,
      patchFlowSchedule,
      revokeFlowSchedule,
      listFlowExecutions,
      getFlowExecution,
      upsertFlowExecution,
      requestFlowExecutionCancel,
      readSummary: () => readSummary(null),
    };
  }

  const wsStores = new Map();
  // Workspace resolution cache: workspace id -> { workspace, expiresAt }.
  // Slugs are never cached: every slug lookup reads slugs/{slug}, the cross-instance source of
  // truth for slug ownership. Workspace metadata is cached by id for a short bounded TTL so
  // renames converge on warm instances instead of persisting for the process lifetime.
  const resolveCache = new Map();
  const cacheTtlMs = Number.isFinite(resolveCacheTtlMs) && resolveCacheTtlMs >= 0
    ? resolveCacheTtlMs
    : 30_000;
  // Bumped on rename so an in-flight lookup that started before the rename cannot repopulate
  // the cache with stale workspace data after invalidation.
  let resolveCacheEpoch = 0;

  function cacheGet(key, nowMs = Date.now()) {
    const entry = resolveCache.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= nowMs) {
      resolveCache.delete(key);
      return null;
    }
    return entry.workspace;
  }

  function cacheSet(key, workspace, nowMs = Date.now()) {
    if (cacheTtlMs <= 0) return;
    resolveCache.set(key, {
      workspace: { ...workspace },
      expiresAt: nowMs + cacheTtlMs,
    });
  }

  function cacheDeleteWorkspace(workspaceId) {
    for (const [key, entry] of resolveCache) {
      if (entry && entry.workspace && entry.workspace.id === workspaceId) resolveCache.delete(key);
    }
  }

  // -------------------------------------------------------------------------
  // Root-level operations (workspaces, members, invites, keys)
  // -------------------------------------------------------------------------

  async function resolveWorkspace(ref, { fresh = false } = {}) {
    if (!ref) return null;
    const cached = fresh ? null : cacheGet(ref);
    if (cached) return { ...cached };
    const startEpoch = resolveCacheEpoch;
    const slugRaw = await readDoc(null, paths.slug(ref));
    let wid = null;
    let viaSlug = false;
    if (slugRaw && slugRaw.data.workspace_id) {
      wid = slugRaw.data.workspace_id;
      viaSlug = true;
    } else {
      wid = ref;
    }
    if (viaSlug && !fresh) {
      const cachedById = cacheGet(wid);
      // A cached workspace whose slug no longer matches the requested slug was renamed on
      // another instance; re-read the workspace document instead of serving stale metadata.
      if (cachedById && cachedById.slug === ref) return { ...cachedById };
    }
    const raw = await readDoc(null, paths.workspace(wid));
    if (!raw) return null;
    const workspace = { id: raw.id, ...raw.data };
    // Do not repopulate the cache from a lookup that raced with a rename/invalidation.
    if (resolveCacheEpoch === startEpoch) cacheSet(wid, workspace);
    return { ...workspace };
  }

  // Public flow lookup by id across workspaces (Flows showcase public read). The
  // collection-group query filters on is_public so only published rows are scanned.
  async function getPublicFlowById(id) {
    if (!id) return null;
    const docs = await queryDocs(
      null,
      db.collectionGroup('flows').where('is_public', '==', true)
    );
    const match = docs.find((d) => d.id === id);
    if (!match) return null;
    const path = match.ref && typeof match.ref.path === 'string' ? match.ref.path : '';
    const parts = path.split('/');
    const wid = parts[0] === 'workspaces' ? parts[1] : null;
    if (!wid) return null;
    const flow = await store.forWorkspace(wid).getFlowRow(id);
    if (!flow) return null;
    const workspace = await resolveWorkspace(wid);
    return {
      flow,
      workspace: workspace ? { id: workspace.id, name: workspace.name, slug: workspace.slug } : null,
    };
  }

  // --- external workspace metric helpers ----------------------------------
  function ownerFieldsFromList(owners, now) {
    const list = Array.isArray(owners) ? owners : [];
    const ids = list.map((o) => o.user_id).filter(Boolean);
    const emails = list.map((o) => (o.email ? String(o.email).toLowerCase() : null));
    return {
      owner_user_id: ids[0] ?? null,
      owner_user_ids: ids,
      owner_emails: emails,
      owner_backfilled_at: now,
    };
  }

  async function ownerListWithEmailsTx(tx, ownerDocs, now) {
    const owners = [];
    const seen = new Set();
    for (const d of ownerDocs) {
      const uid = d.data?.user_id || d.id;
      if (!uid || seen.has(uid)) continue;
      seen.add(uid);
      const userRaw = await readDoc(tx, paths.user(uid));
      owners.push({ user_id: uid, email: userRaw?.data?.email ?? null });
    }
    return owners;
  }

  async function workspaceOwnersFallback(wid) {
    const docs = await queryDocs(null, col.members(wid).where('role', '==', 'owner'));
    const owners = [];
    for (const d of docs) {
      const uid = d.data.user_id || d.id;
      const userRaw = await readDoc(null, paths.user(uid));
      owners.push({ user_id: uid, email: userRaw?.data?.email ?? null });
    }
    return owners;
  }

  async function backfillWorkspaceOwners({ now = nowIso() } = {}) {
    const wsDocs = await queryDocs(null, db.collection('workspaces'));
    const need = wsDocs.filter((d) => !Object.prototype.hasOwnProperty.call(d.data, 'owner_user_ids')
      && !Object.prototype.hasOwnProperty.call(d.data, 'owner_user_id'));
    if (need.length === 0) return { backfilled: 0 };
    const ownerDocs = await queryDocs(null, db.collectionGroup('members').where('role', '==', 'owner'));
    const byWs = new Map();
    for (const d of ownerDocs) {
      const parts = String(d.ref?.path || '').split('/');
      const wid = parts[1];
      if (!wid) continue;
      const uid = d.data.user_id || d.id;
      if (!byWs.has(wid)) byWs.set(wid, []);
      byWs.get(wid).push(uid);
    }
    const allUids = [...new Set([...byWs.values()].flat())];
    const emails = new Map();
    for (const uid of allUids) {
      const u = await readDoc(null, paths.user(uid));
      emails.set(uid, u?.data?.email ?? null);
    }
    for (const doc of need) {
      const ids = byWs.get(doc.id) || [];
      const owners = ids.map((uid) => ({ user_id: uid, email: emails.get(uid) ?? null }));
      await doc.ref.update(ownerFieldsFromList(owners, now));
    }
    return { backfilled: need.length };
  }

  async function refreshExternalWorkspacesMetric({ now = nowIso() } = {}) {
    await backfillWorkspaceOwners({ now });
    const wsDocs = await queryDocs(null, db.collection('workspaces'));
    const entries = [];
    for (const doc of wsDocs) {
      const data = doc.data || {};
      let owners = parseOwnerArrays(data);
      const hasDenormalized = Object.prototype.hasOwnProperty.call(data, 'owner_user_ids')
        || Object.prototype.hasOwnProperty.call(data, 'owner_user_id');
      if (owners.length === 0 && !hasDenormalized) {
        owners = await workspaceOwnersFallback(doc.id);
      } else {
        const filled = [];
        for (const o of owners) {
          let email = o.email;
          if (!email && o.user_id) {
            const u = await readDoc(null, paths.user(o.user_id));
            email = u?.data?.email ?? null;
          }
          filled.push({ user_id: o.user_id, email });
        }
        owners = filled;
      }
      entries.push({ id: doc.id, live: workspaceIsLive(data), owners });
    }
    const metric = computeExternalWorkspacesMetric(entries, { now });
    await refFor(paths.rootMetric(EXTERNAL_WORKSPACES_METRIC_KEY)).set({ ...metric, stale: false });
    return metric;
  }

  async function getExternalWorkspacesMetric({ now = nowIso(), staleMs = EXTERNAL_WORKSPACES_STALE_MS } = {}) {
    const raw = await readDoc(null, paths.rootMetric(EXTERNAL_WORKSPACES_METRIC_KEY));
    const doc = raw ? raw.data : null;
    if (!doc || metricIsStale(doc, { nowMs: Date.parse(now), staleMs })) {
      return refreshExternalWorkspacesMetric({ now });
    }
    return metricFields(doc);
  }

  async function markExternalWorkspacesMetricStale({ now = nowIso() } = {}) {
    const raw = await readDoc(null, paths.rootMetric(EXTERNAL_WORKSPACES_METRIC_KEY));
    if (!raw) return { stale: true };
    await refFor(paths.rootMetric(EXTERNAL_WORKSPACES_METRIC_KEY)).set({ stale: true, stale_at: now }, { merge: true });
    return { stale: true };
  }

  // --- activity events (active-user metric) -------------------------------
  function activityRowOut(data) {
    if (!data) return null;
    return {
      user_id: data.user_id,
      workspace_id: data.workspace_id ?? null,
      product: data.product,
      action: data.action,
      ts: data.ts,
      day: data.day,
    };
  }

  async function recordActivityEvents(events) {
    const validated = validateActivityBatch(events);
    const collection = col.activityEvents();
    let batch = db.batch();
    let pending = 0;
    for (const event of validated) {
      batch.set(collection.doc(), event);
      pending += 1;
      if (pending >= 500) {
        await batch.commit();
        batch = db.batch();
        pending = 0;
      }
    }
    if (pending > 0) await batch.commit();
    return { accepted: validated.length };
  }

  async function recordActivityEvent(event) {
    return recordActivityEvents([validateActivityEvent(event)]);
  }

  async function listActivityEvents({ since = null } = {}) {
    let query = col.activityEvents();
    if (since) query = query.where('ts', '>=', since);
    const docs = await queryDocs(null, query);
    return docs
      .map((d) => activityRowOut(d.data))
      .filter(Boolean)
      .sort((a, b) => {
        if (a.ts !== b.ts) return a.ts < b.ts ? -1 : 1;
        const au = String(a.user_id || '');
        const bu = String(b.user_id || '');
        return au < bu ? -1 : au > bu ? 1 : 0;
      });
  }

  async function getActiveUsersMetric({ days = 30, now = nowIso() } = {}) {
    const win = activityWindow({ days, now });
    const docs = await queryDocs(
      null,
      col.activityEvents().where('ts', '>=', win.windowStart)
    );
    const rows = docs
      .map((d) => activityRowOut(d.data))
      .filter((row) => row && row.ts <= win.nowIso);
    return computeActiveUsersMetric(rows, { days: win.days, now: win.nowIso });
  }

  async function createWorkspace({ id, name, slug, createdBy = 'cli', ownerEmail = null, ownerUserId = null, inviteId = null, now = nowIso() }) {
    const result = await db.runTransaction(async (tx) => {
      const slugRaw = await readDoc(tx, paths.slug(slug));
      if (slugRaw) throw new HttpError(409, `Workspace slug already exists: ${slug}`, undefined, 'slug_taken');
      const existing = await readDoc(tx, paths.workspace(id));
      if (existing) throw new HttpError(409, `Workspace already exists: ${id}`, undefined, 'workspace_exists');
      let invite = null;
      let ownerUser = null;
      if (ownerEmail) {
        const email = String(ownerEmail).trim().toLowerCase();
        const lock = await readDoc(tx, paths.inviteLock(id, sha256Hex(email)));
        if (lock) throw new HttpError(409, 'Pending invite already exists for email', undefined, 'invite_exists');
        const iid = inviteId || newId('inv');
        invite = {
          id: iid, email, role: 'owner', invited_by: createdBy, created_at: now,
          expires_at: inviteExpiresAt(now), expired_at: null,
          accepted_at: null, revoked_at: null, workspace_id: id, status: 'pending',
        };
      } else if (ownerUserId) {
        await readDoc(tx, paths.member(id, ownerUserId));
        ownerUser = await readDoc(tx, paths.user(ownerUserId));
      }
      const summary = {
        workspace: { id, name, slug },
        workspace_id: id,
        version: 0,
        updated_at: now,
        heartbeat: null,
        counts: emptySummaryCounts(),
        queue: [],
        goals: [],
        queue_overflow: false,
        goals_overflow: false,
      };
      // Every workspace has exactly one Misc goal, created in the same transaction.
      const miscId = miscGoalId(id);
      const miscRow = {
        id: miscId, title: MISC_GOAL_TITLE, outcome: MISC_GOAL_OUTCOME, status_note: null,
        next_steps: null, context_ref: null, is_misc: true, state: 'active',
        owner_agent: null, target_date: null, counts: emptyGoalCounts(),
        created_at: now, updated_at: now, workspace_id: id,
      };
      tx.set(refFor(paths.goal(id, miscId)), rowToDoc(fsClient, 'goal', miscRow));
      tx.set(col.goalEvents(id).doc(), {
        goal_id: miscId, type: 'goal_created', actor: 'system',
        data: { title: MISC_GOAL_TITLE, state: 'active' },
        created_at: now, workspace_id: id,
      });
      adjustSummaryCountsForGoal(summary.counts, miscRow, 1);
      summary.goals.push(goalEntryFromRow(miscRow, null, 'none'));
      const ownerFields = ownerUserId
        ? {
          owner_user_id: ownerUserId,
          owner_user_ids: [ownerUserId],
          owner_emails: [ownerUser?.data?.email ? String(ownerUser.data.email).toLowerCase() : null],
          owner_backfilled_at: now,
        }
        : { owner_user_id: null, owner_user_ids: [], owner_emails: [], owner_backfilled_at: now };
      tx.set(refFor(paths.workspace(id)), {
        name, slug, pull_forward_mode: false, created_by: createdBy, created_at: now, ...ownerFields,
      });
      tx.set(refFor(paths.slug(slug)), { workspace_id: id, created_at: now });
      if (invite) {
        tx.set(refFor(paths.invite(id, invite.id)), {
          ...invite, created_at: now,
        });
        tx.set(refFor(paths.inviteLock(id, sha256Hex(invite.email))), {
          invite_id: invite.id, email: invite.email, created_at: now, workspace_id: id,
        });
      }
      if (ownerUserId) {
        tx.set(refFor(paths.member(id, ownerUserId)), {
          role: 'owner', created_at: now, user_id: ownerUserId, workspace_id: id,
        });
        if (ownerUser) {
          const ids = Array.isArray(ownerUser.data.workspace_ids) ? ownerUser.data.workspace_ids : [];
          if (!ids.includes(id)) tx.update(refFor(paths.user(ownerUserId)), { workspace_ids: [...ids, id] });
        }
      }
      tx.set(refFor(paths.summary(id)), summaryToDoc(fsClient, summary));
      return {
        workspace: { id, name, slug, pull_forward_mode: false, created_by: createdBy, created_at: now },
        invite,
      };
    });
    cacheSet(id, result.workspace);
    return result;
  }

  async function ensureDefaultWorkspace() {
    const existing = await resolveWorkspace(DEFAULT_WORKSPACE_ID);
    if (existing) {
      await makeWorkspaceStore(DEFAULT_WORKSPACE_ID).ensureMiscGoal();
      return existing;
    }
    const res = await createWorkspace({
      id: DEFAULT_WORKSPACE_ID,
      name: 'Default',
      slug: DEFAULT_WORKSPACE_SLUG,
      createdBy: 'system',
    });
    return res.workspace;
  }

  // Startup migration: idempotent ensure for every existing workspace.
  async function ensureMiscGoals({ now = nowIso() } = {}) {
    const docs = await queryDocs(null, db.collection('workspaces'));
    const out = [];
    for (const d of docs) {
      const row = await makeWorkspaceStore(d.id).ensureMiscGoal({ now });
      out.push({ workspace_id: d.id, goal: row });
    }
    return out;
  }

  // Operator-run task-owner backfill (spec v0 §5). One marker per workspace makes it
  // idempotent; Firestore runs it from scripts/admin.mjs rather than on every cold start.
  async function backfillTaskOwners({ workspaceId = null, actor = 'system:backfill', now = nowIso(), dryRun = false } = {}) {
    const docs = workspaceId
      ? [{ id: workspaceId }]
      : await queryDocs(null, db.collection('workspaces'));
    const workspaces = [];
    for (const d of docs) {
      if (workspaceId && !(await readDoc(null, paths.workspace(workspaceId)))) {
        throw new HttpError(404, 'Workspace not found');
      }
      workspaces.push(await makeWorkspaceStore(d.id).backfillTaskOwners({ actor, now, dryRun }));
    }
    return {
      workspaces,
      tasks_assigned: workspaces.reduce((n, r) => n + r.tasks_assigned, 0),
      action_items_assigned: workspaces.reduce((n, r) => n + r.action_items_assigned, 0),
    };
  }

  async function renameWorkspace(workspaceId, { name, slug, now = nowIso() } = {}) {
    const norm = normalizeWorkspaceRename({ name, slug });
    const result = await db.runTransaction(async (tx) => {
      const wsRaw = await readDoc(tx, paths.workspace(workspaceId));
      if (!wsRaw) throw new HttpError(404, 'Workspace not found');
      const current = { id: wsRaw.id, ...fromFsDeep(wsRaw.data) };
      const oldSlug = current.slug;
      const targetSlugRaw = norm.slug !== oldSlug ? await readDoc(tx, paths.slug(norm.slug)) : null;
      const oldSlugRaw = oldSlug && oldSlug !== norm.slug ? await readDoc(tx, paths.slug(oldSlug)) : null;
      const summaryRaw = await readDoc(tx, paths.summary(workspaceId));

      if (targetSlugRaw) {
        const owner = targetSlugRaw.data && targetSlugRaw.data.workspace_id;
        if (owner !== workspaceId) {
          throw new HttpError(409, `Workspace slug already exists: ${norm.slug}`, undefined, 'slug_taken');
        }
      }
      if (oldSlugRaw) {
        const owner = oldSlugRaw.data && oldSlugRaw.data.workspace_id;
        if (!owner || owner === workspaceId) tx.delete(refFor(paths.slug(oldSlug)));
      }
      if (norm.slug !== oldSlug) {
        tx.set(refFor(paths.slug(norm.slug)), { workspace_id: workspaceId, created_at: now });
      }
      tx.update(refFor(paths.workspace(workspaceId)), { name: norm.name, slug: norm.slug });
      if (summaryRaw) {
        const summary = docToSummary(summaryRaw.data);
        summary.workspace = { ...(summary.workspace || {}), id: workspaceId, name: norm.name, slug: norm.slug };
        summary.version = (summary.version || 0) + 1;
        summary.updated_at = now;
        summary.workspace_id = workspaceId;
        tx.set(refFor(paths.summary(workspaceId)), summaryToDoc(fsClient, summary));
      }
      return { ...current, name: norm.name, slug: norm.slug };
    });
    resolveCacheEpoch += 1;
    cacheDeleteWorkspace(workspaceId);
    cacheSet(workspaceId, result);
    return { ...result };
  }

  async function deleteRefsInBatches(refs, batchSize = 500) {
    for (let i = 0; i < refs.length; i += batchSize) {
      const batch = db.batch();
      for (const ref of refs.slice(i, i + batchSize)) batch.delete(ref);
      await batch.commit();
    }
  }

  async function updateRefsInBatches(updates, batchSize = 500) {
    for (let i = 0; i < updates.length; i += batchSize) {
      const batch = db.batch();
      for (const u of updates.slice(i, i + batchSize)) batch.update(u.ref, u.data);
      await batch.commit();
    }
  }

  // Hard-delete a workspace and all tenant data. Used by the operator CLI for the
  // privacy-policy deletion commitment (docs/workspace-delete-runbook.md). Audit events
  // are the security log and follow their own 12-month retention; this appends a
  // workspace.delete event instead of deleting the log. Global users are not removed
  // (account deletion is a separate request); only this workspace id is removed from
  // each member's users/{uid}.workspace_ids index.
  async function getAttachmentRecord(id) {
    if (!id) return null;
    const raw = await readDoc(null, paths.attachment(id));
    if (!raw) return null;
    return { ...fromFsDeep(raw.data), id: raw.id };
  }

  async function listAttachmentsByWorkspace(workspaceId) {
    const docs = await queryDocs(null, db.collection('attachments').where('workspace_id', '==', workspaceId));
    return docs.map((d) => ({ ...fromFsDeep(d.data), id: d.id }));
  }

  async function getReportRunById(id) {
    if (!id) return null;
    const docs = await queryDocs(null, db.collectionGroup('report_runs'));
    const hit = docs.find((d) => d.id === id);
    if (!hit) return null;
    return normalizeReportRunRow(docToRow('reportRun', hit.id, hit.data));
  }

  async function deleteWorkspace(workspaceId, {
    actor = 'admin-cli', requestId = null, dryRun = false, now = nowIso(), keepRegistry = false,
  } = {}) {
    const wsRaw = await readDoc(null, paths.workspace(workspaceId));
    if (!wsRaw) throw new HttpError(404, 'Workspace not found');
    const workspace = { id: wsRaw.id, name: wsRaw.data.name, slug: wsRaw.data.slug };

    const subDocs = {};
    for (const name of WORKSPACE_DELETE_SUBCOLLECTIONS) {
      subDocs[name] = await queryDocs(null, db.collection(`workspaces/${workspaceId}/${name}`));
    }
    const flowStepMetadataDocs = [];
    for (const flowDoc of subDocs.flows) {
      const docs = await queryDocs(null, col.flowStepMetadata(workspaceId, flowDoc.id));
      for (const doc of docs) flowStepMetadataDocs.push(doc);
    }
    const summaryRaw = await readDoc(null, paths.summary(workspaceId));
    const keyDocs = await queryDocs(null, col.apiKeys().where('workspace_id', '==', workspaceId));
    const attachmentDocs = await queryDocs(null, db.collection('attachments').where('workspace_id', '==', workspaceId));

    const REGISTRY_SUBCOLLECTIONS = new Set(['members', 'invites', 'invite_locks']);
    const userUpdates = [];
    if (!keepRegistry) for (const m of subDocs.members) {
      const userRaw = await readDoc(null, paths.user(m.id));
      if (!userRaw) continue;
      const ids = Array.isArray(userRaw.data.workspace_ids) ? userRaw.data.workspace_ids : [];
      if (ids.includes(workspaceId)) {
        userUpdates.push({
          ref: refFor(paths.user(m.id)),
          data: { workspace_ids: ids.filter((id) => id !== workspaceId) },
        });
      }
    }

    const counts = {
      tasks: subDocs.tasks.length,
      goals: subDocs.goals.length,
      action_items: subDocs.action_items.length,
      task_events: subDocs.task_events.length,
      goal_events: subDocs.goal_events.length,
      heartbeats: subDocs.heartbeats.length,
      members: subDocs.members.length,
      invites: subDocs.invites.length,
      api_keys: keyDocs.length,
      attachments: attachmentDocs.length,
      flows: subDocs.flows.length,
      flow_step_metadata: flowStepMetadataDocs.length,
      flow_schedules: subDocs.flow_schedules.length,
      flow_executions: subDocs.flow_executions.length,
      metrics: subDocs.metrics.length,
      locks: subDocs.invite_locks.length + subDocs.action_item_locks.length + subDocs.task_open_locks.length,
      summary: summaryRaw ? 1 : 0,
    };
    if (dryRun) {
      return {
        workspace, dry_run: true, deleted: counts, audit_event_id: null, deleted_at: null,
      };
    }

    // Objects first: if GCS deletion fails, the Firestore metadata remains and a retry
    // still finds every object. The SQLite path uses the same order.
    if (attachmentStorage) {
      await attachmentStorage.deletePrefix(`workspaces/${workspaceId}/`);
    }

    // Clean the denormalized user index first: if the run fails partway, a retry can still
    // find the member docs, and listUserWorkspaces self-heals while memberships exist.
    if (userUpdates.length) await updateRefsInBatches(userUpdates);

    const deletionRefs = [];
    // SEC-02: revoke/delete workspace API keys first so a key holder cannot
    // write new tenant data while the purge snapshot is being deleted.
    if (keyDocs.length) await deleteRefsInBatches(keyDocs.map((d) => d.ref));
    for (const name of WORKSPACE_DELETE_SUBCOLLECTIONS) {
      if (keepRegistry && REGISTRY_SUBCOLLECTIONS.has(name)) continue;
      for (const d of subDocs[name]) deletionRefs.push(d.ref);
    }
    for (const d of flowStepMetadataDocs) deletionRefs.push(d.ref);
    if (summaryRaw) deletionRefs.push(refFor(paths.summary(workspaceId)));
    for (const d of attachmentDocs) deletionRefs.push(d.ref);
    if (workspace.slug && !keepRegistry) {
      const slugRaw = await readDoc(null, paths.slug(workspace.slug));
      if (slugRaw && slugRaw.data.workspace_id === workspaceId) {
        deletionRefs.push(refFor(paths.slug(workspace.slug)));
      }
    }
    // Tenant data first, root workspace document last so a failed run can be retried.
    await deleteRefsInBatches(deletionRefs);
    if (!keepRegistry) await deleteRefsInBatches([refFor(paths.workspace(workspaceId))]);

    // SEC-02: post-delete recount; any remaining tenant row keeps the purge
    // incomplete so Spaces never deletes the registry while data remains.
    let remaining = 0;
    for (const name of WORKSPACE_DELETE_SUBCOLLECTIONS) {
      if (keepRegistry && REGISTRY_SUBCOLLECTIONS.has(name)) continue;
      remaining += (await queryDocs(null, db.collection(`workspaces/${workspaceId}/${name}`))).length;
    }
    for (const flowDoc of subDocs.flows) {
      remaining += (await queryDocs(null, col.flowStepMetadata(workspaceId, flowDoc.id))).length;
    }
    if (await readDoc(null, paths.summary(workspaceId))) remaining += 1;
    remaining += (await queryDocs(null, col.apiKeys().where('workspace_id', '==', workspaceId))).length;
    remaining += (await queryDocs(null, db.collection('attachments').where('workspace_id', '==', workspaceId))).length;

    const audit = await appendAuditEvent({
      workspaceId,
      actor,
      action: 'workspace.delete',
      target: workspaceId,
      requestId,
      metadata: { workspace_id: workspaceId, name: workspace.name, slug: workspace.slug, counts },
      now,
    });

    resolveCacheEpoch += 1;
    cacheDeleteWorkspace(workspaceId);
    wsStores.delete(workspaceId);
    return {
      workspace, dry_run: false, deleted: counts, remaining, audit_event_id: audit.id, deleted_at: now,
    };
  }

  async function createInvite(workspaceId, { id, email, role = 'member', invitedBy = 'cli', now = nowIso(), expiresAt = null }) {
    const normalized = String(email).trim().toLowerCase();
    const hash = sha256Hex(normalized);
    const expires = expiresAt || inviteExpiresAt(now);
    return db.runTransaction(async (tx) => {
      const lock = await readDoc(tx, paths.inviteLock(workspaceId, hash));
      if (lock) {
        const existing = lock.data.invite_id ? await readDoc(tx, paths.invite(workspaceId, lock.data.invite_id)) : null;
        if (existing) {
          const d = existing.data;
          const wasPending = (d.status === 'pending' || (!d.status && !d.accepted_at && !d.revoked_at))
            && !d.accepted_at && !d.revoked_at && !d.expired_at;
          if (wasPending && !inviteIsExpired({ ...d, expires_at: d.expires_at }, now)) {
            throw new HttpError(409, 'Pending invite already exists for email', undefined, 'invite_exists');
          }
          if (wasPending && !d.expired_at) {
            // Mark the stale pending invite expired so a fresh invite can take the lock.
            tx.update(refFor(paths.invite(workspaceId, existing.id)), { expired_at: now, status: 'expired' });
          }
        }
      }
      const invite = {
        id, email: normalized, role, invited_by: invitedBy, created_at: now,
        expires_at: expires, expired_at: null,
        accepted_at: null, revoked_at: null, workspace_id: workspaceId, status: 'pending',
      };
      tx.set(refFor(paths.invite(workspaceId, id)), { ...invite, created_at: now });
      tx.set(refFor(paths.inviteLock(workspaceId, hash)), {
        invite_id: id, email: normalized, created_at: now, workspace_id: workspaceId,
      });
      return invite;
    });
  }

  async function listPendingInvitesByEmail(email, { now = nowIso() } = {}) {
    const normalized = String(email).trim().toLowerCase();
    const docs = await queryDocs(
      null,
      db.collectionGroup('invites')
        .where('email', '==', normalized)
        .where('status', '==', 'pending')
        .limit(100)
    );
    return docs
      .map((d) => ({ ...fromFsDeep(d.data), id: d.id }))
      .filter((inv) => !inv.accepted_at && !inv.revoked_at && !inviteIsExpired(inv, now))
      .slice(0, 20);
  }

  async function claimInvite(workspaceId, inviteId, { userId, email, now = nowIso() }) {
    const normalized = String(email).trim().toLowerCase();
    return db.runTransaction(async (tx) => {
      const inviteRaw = await readDoc(tx, paths.invite(workspaceId, inviteId));
      if (!inviteRaw) throw new HttpError(404, 'Invite not found');
      const invite = inviteRaw.data;
      if (invite.status !== 'pending' || invite.accepted_at || invite.revoked_at) {
        throw new HttpError(409, 'Invite is not pending');
      }
      if (inviteIsExpired({ ...invite, expires_at: invite.expires_at }, now)) {
        throw new HttpError(409, 'Invite has expired', undefined, 'invite_expired');
      }
      if (invite.email !== normalized) throw new HttpError(403, 'Invite email mismatch');
      const hash = sha256Hex(normalized);
      await readDoc(tx, paths.inviteLock(workspaceId, hash));
      const userRaw = await readDoc(tx, paths.user(userId));
      const memberRaw = await readDoc(tx, paths.member(workspaceId, userId));
      const role = invite.role ?? 'member';
      let ownerFields = null;
      if (role === 'owner') {
        const ownerDocs = await queryDocs(tx, col.members(workspaceId).where('role', '==', 'owner'));
        const owners = await ownerListWithEmailsTx(tx, ownerDocs, now);
        if (!owners.some((o) => o.user_id === userId)) {
          owners.push({ user_id: userId, email: userRaw?.data?.email ? String(userRaw.data.email).toLowerCase() : null });
        }
        ownerFields = ownerFieldsFromList(owners, now);
      }
      if (!memberRaw) {
        tx.set(refFor(paths.member(workspaceId, userId)), {
          role, created_at: now, user_id: userId, workspace_id: workspaceId,
        });
      }
      if (ownerFields) tx.update(refFor(paths.workspace(workspaceId)), ownerFields);
      if (userRaw) {
        const ids = Array.isArray(userRaw.data.workspace_ids) ? userRaw.data.workspace_ids : [];
        if (!ids.includes(workspaceId)) tx.update(refFor(paths.user(userId)), { workspace_ids: [...ids, workspaceId] });
      }
      tx.update(refFor(paths.invite(workspaceId, inviteId)), { accepted_at: now, status: 'accepted' });
      tx.delete(refFor(paths.inviteLock(workspaceId, hash)));
      return {
        invite: { ...fromFsDeep(invite), id: inviteId, accepted_at: now },
        member_created: !memberRaw,
      };
    });
  }

  async function revokeInvite(workspaceId, inviteId, { now = nowIso() } = {}) {
    return db.runTransaction(async (tx) => {
      const inviteRaw = await readDoc(tx, paths.invite(workspaceId, inviteId));
      if (!inviteRaw) throw new HttpError(404, 'Invite not found');
      const hash = sha256Hex(inviteRaw.data.email);
      const lock = await readDoc(tx, paths.inviteLock(workspaceId, hash));
      tx.update(refFor(paths.invite(workspaceId, inviteId)), { revoked_at: now, status: 'revoked' });
      if (lock && lock.data.invite_id === inviteId) {
        tx.delete(refFor(paths.inviteLock(workspaceId, hash)));
      }
      return { ...fromFsDeep(inviteRaw.data), id: inviteId, revoked_at: now };
    });
  }

  // Cleanup path: mark pending invites whose expiry passed. Expired invites are already
  // excluded from pending lookups and claims; this keeps the list/UI and audit clean.
  async function pruneExpiredInvites({ now = nowIso(), limit = 200 } = {}) {
    const docs = await queryDocs(
      null,
      db.collectionGroup('invites').where('status', '==', 'pending').limit(limit)
    );
    let expired = 0;
    for (const doc of docs) {
      const inv = { ...fromFsDeep(doc.data), id: doc.id };
      if (inv.accepted_at || inv.revoked_at || inv.expired_at) continue;
      if (!inviteIsExpired(inv, now)) continue;
      const wid = inv.workspace_id || doc.ref.parent?.parent?.id || null;
      if (!wid) continue;
      await db.runTransaction(async (tx) => {
        const inviteRaw = await readDoc(tx, paths.invite(wid, inv.id));
        if (!inviteRaw || inviteRaw.data.accepted_at || inviteRaw.data.revoked_at || inviteRaw.data.expired_at) return;
        if (!inviteIsExpired({ ...fromFsDeep(inviteRaw.data), id: inv.id }, now)) return;
        const hash = sha256Hex(String(inviteRaw.data.email || '').trim().toLowerCase());
        const lock = await readDoc(tx, paths.inviteLock(wid, hash));
        tx.update(refFor(paths.invite(wid, inv.id)), { expired_at: now, status: 'expired' });
        if (lock && lock.data.invite_id === inv.id) {
          tx.delete(refFor(paths.inviteLock(wid, hash)));
        }
      });
      expired += 1;
    }
    return { expired };
  }

  async function listMembers(workspaceId) {
    const docs = await queryDocs(null, col.members(workspaceId));
    return docs.map((d) => ({ workspace_id: workspaceId, user_id: d.id, ...fromFsDeep(d.data) }));
  }

  async function setMemberRole(workspaceId, userId, role, { now = nowIso() } = {}) {
    if (!['owner', 'member'].includes(role)) throw new HttpError(400, 'role must be owner or member');
    return db.runTransaction(async (tx) => {
      const memberRaw = await readDoc(tx, paths.member(workspaceId, userId));
      if (!memberRaw) throw new HttpError(404, 'Member not found');
      const ownerDocs = await queryDocs(tx, col.members(workspaceId).where('role', '==', 'owner'));
      if (memberRaw.data.role === 'owner' && role !== 'owner' && ownerDocs.length <= 1) {
        throw new HttpError(409, 'Cannot demote the last owner of a workspace', undefined, 'last_owner');
      }
      let nextOwners = (await ownerListWithEmailsTx(tx, ownerDocs, now)).filter((o) => o.user_id !== userId);
      if (role === 'owner') {
        const userRaw = await readDoc(tx, paths.user(userId));
        nextOwners.push({ user_id: userId, email: userRaw?.data?.email ? String(userRaw.data.email).toLowerCase() : null });
      }
      const ownerFields = ownerFieldsFromList(nextOwners, now);
      tx.update(refFor(paths.member(workspaceId, userId)), { role });
      tx.update(refFor(paths.workspace(workspaceId)), ownerFields);
      return { workspace_id: workspaceId, user_id: userId, ...memberRaw.data, role };
    });
  }

  async function removeMember(workspaceId, userId, { now = nowIso() } = {}) {
    return db.runTransaction(async (tx) => {
      const memberRaw = await readDoc(tx, paths.member(workspaceId, userId));
      if (!memberRaw) throw new HttpError(404, 'Member not found');
      const userRaw = await readDoc(tx, paths.user(userId));
      let ownerFields = null;
      if (memberRaw.data.role === 'owner') {
        const owners = await queryDocs(tx, col.members(workspaceId).where('role', '==', 'owner'));
        if (owners.length <= 1) {
          throw new HttpError(409, 'Cannot remove the last owner of a workspace', undefined, 'last_owner');
        }
        const remaining = owners.filter((d) => (d.data?.user_id || d.id) !== userId);
        const nextOwners = await ownerListWithEmailsTx(tx, remaining, now);
        ownerFields = ownerFieldsFromList(nextOwners, now);
      }
      // Offboarding: revoke every session for this user and every key in this workspace
      // they created, in the same transaction as the membership removal.
      const sessionDocs = await queryDocs(tx, col.sessions().where('user_id', '==', userId));
      const keyDocs = await queryDocs(tx, col.apiKeys().where('workspace_id', '==', workspaceId));
      const email = userRaw && userRaw.data && userRaw.data.email ? String(userRaw.data.email).toLowerCase() : null;
      tx.delete(refFor(paths.member(workspaceId, userId)));
      if (userRaw) {
        const ids = Array.isArray(userRaw.data.workspace_ids) ? userRaw.data.workspace_ids : [];
        const next = ids.filter((id) => id !== workspaceId);
        if (next.length !== ids.length) tx.update(refFor(paths.user(userId)), { workspace_ids: next });
      }
      for (const s of sessionDocs) {
        if (!s.data.revoked_at) tx.update(s.ref, { revoked_at: now });
      }
      for (const k of keyDocs) {
        const createdBy = k.data.created_by ? String(k.data.created_by).toLowerCase() : null;
        if (!k.data.revoked_at && (createdBy === userId || (email && createdBy === email))) {
          tx.update(k.ref, { revoked_at: now });
        }
      }
      if (ownerFields) tx.update(refFor(paths.workspace(workspaceId)), ownerFields);
      return { removed: true, revoked_sessions: sessionDocs.filter((s) => !s.data.revoked_at).length };
    });
  }

  async function createApiKey({ id, workspaceId, keyHash, prefix, label, scopes = null, createdBy, now = nowIso() }) {
    const normalizedScopes = Array.isArray(scopes) ? scopes : null;
    const row = {
      id, workspace_id: workspaceId, key_hash: keyHash, prefix: prefix ?? null, label: label ?? null,
      scopes: normalizedScopes, created_by: createdBy ?? null,
      created_at: now, last_used_at: null, revoked_at: null,
    };
    await refFor(paths.apiKey(id)).set({
      workspace_id: workspaceId, key_hash: keyHash, prefix: prefix ?? null, label: label ?? null,
      scopes: normalizedScopes, created_by: createdBy ?? null,
      created_at: now, last_used_at: null, revoked_at: null,
    });
    return row;
  }

  async function revokeApiKey(workspaceId, keyId, { now = nowIso() } = {}) {
    const raw = await readDoc(null, paths.apiKey(keyId));
    if (!raw || raw.data.workspace_id !== workspaceId) throw new HttpError(404, 'API key not found');
    await refFor(paths.apiKey(keyId)).update({ revoked_at: now });
    return { id: keyId, ...fromFsDeep(raw.data), revoked_at: now };
  }

  async function listApiKeys(workspaceId) {
    const docs = await queryDocs(
      null,
      col.apiKeys().where('workspace_id', '==', workspaceId).orderBy('created_at', 'desc')
    );
    return docs.map((d) => ({ id: d.id, ...fromFsDeep(d.data) }));
  }

  async function findApiKeysByPrefix(prefix) {
    const docs = await queryDocs(null, col.apiKeys().where('prefix', '==', prefix));
    return docs.map((d) => ({ id: d.id, ...fromFsDeep(d.data) }));
  }

  async function touchApiKey(keyId, { now = nowIso() } = {}) {
    const raw = await readDoc(null, paths.apiKey(keyId));
    if (!raw) return null;
    await refFor(paths.apiKey(keyId)).update({ last_used_at: now });
    return { id: keyId, ...fromFsDeep(raw.data), last_used_at: now };
  }

  // Keys M0.2: unified workspace_keys read path (Spaces is the only writer).
  function workspaceKeyFromDoc(doc) {
    if (!doc) return null;
    const data = fromFsDeep(doc.data);
    return {
      id: doc.id,
      ...data,
      scopes: Array.isArray(data.scopes) ? data.scopes.filter((s) => typeof s === 'string') : [],
    };
  }

  async function findWorkspaceKeysByPrefix(prefix) {
    const docs = await queryDocs(null, col.workspaceKeys().where('prefix', '==', prefix));
    return docs.map(workspaceKeyFromDoc);
  }

  async function touchWorkspaceKey(keyId, { now = nowIso() } = {}) {
    const raw = await readDoc(null, `workspace_keys/${keyId}`);
    if (!raw) return null;
    await refFor(`workspace_keys/${keyId}`).update({ last_used_at: now });
    return workspaceKeyFromDoc({ id: keyId, data: raw.data });
  }

  // --- users / sessions / oidc states (Phase 1) ------------------------------

  function userRow(id, data) {
    return { id, ...fromFsDeep(data) };
  }

  async function getUser(userId) {
    const raw = await readDoc(null, paths.user(userId));
    return raw ? userRow(raw.id, raw.data) : null;
  }

  async function getUserByGoogleSub(googleSub) {
    const id = `usr_${sha256Hex(String(googleSub)).slice(0, 12)}`;
    const raw = await readDoc(null, paths.user(id));
    return raw ? userRow(raw.id, raw.data) : null;
  }

  async function getUserByEmail(email) {
    const normalized = String(email || '').trim().toLowerCase();
    const lock = await readDoc(null, paths.userEmail(normalized));
    if (!lock || !lock.data.user_id) return null;
    return getUser(lock.data.user_id);
  }

  async function upsertUser({ googleSub, email, name = null, now = nowIso() }) {
    if (!googleSub) throw new HttpError(400, 'google_sub is required');
    const normalized = String(email || '').trim().toLowerCase();
    if (!normalized) throw new HttpError(400, 'email is required');
    const id = `usr_${sha256Hex(String(googleSub)).slice(0, 12)}`;
    const result = await db.runTransaction(async (tx) => {
      const existing = await readDoc(tx, paths.user(id));
      const emailLock = await readDoc(tx, paths.userEmail(normalized));
      if (emailLock && emailLock.data.user_id && emailLock.data.user_id !== id) {
        throw new HttpError(409, 'Email already belongs to another user', undefined, 'email_taken');
      }
      const oldEmail = existing?.data?.email ? String(existing.data.email).toLowerCase() : null;
      const oldLock = oldEmail && oldEmail !== normalized ? await readDoc(tx, paths.userEmail(oldEmail)) : null;
      let row;
      if (existing) {
        row = {
          ...existing.data,
          google_sub: String(googleSub),
          email: normalized,
          name: name ?? existing.data.name ?? null,
          last_login_at: now,
        };
        tx.set(refFor(paths.user(id)), normalizeUndefined(row));
      } else {
        row = {
          google_sub: String(googleSub),
          email: normalized,
          name: name ?? null,
          created_at: now,
          last_login_at: now,
          workspace_ids: [],
        };
        tx.set(refFor(paths.user(id)), normalizeUndefined(row));
      }
      tx.set(refFor(paths.userEmail(normalized)), { user_id: id });
      if (oldLock && oldLock.data.user_id === id) {
        tx.delete(refFor(paths.userEmail(oldEmail)));
      }
      return { id, ...fromFsDeep(row) };
    });
    const workspaceIds = await reconcileUserWorkspaceIds(id);
    return { ...result, workspace_ids: workspaceIds };
  }

  async function getMembership(workspaceId, userId) {
    const raw = await readDoc(null, paths.member(workspaceId, userId));
    if (!raw) return null;
    return { workspace_id: workspaceId, user_id: userId, ...fromFsDeep(raw.data) };
  }

  // Reconcile the denormalized users.workspace_ids index against the actual memberships
  // (collection-group query on members.user_id, indexed in firestore.indexes.json). This
  // covers memberships created directly via --owner-user-id before the user first signed in.
  async function reconcileUserWorkspaceIds(userId) {
    const userRaw = await readDoc(null, paths.user(userId));
    if (!userRaw) return [];
    const ids = Array.isArray(userRaw.data.workspace_ids) ? userRaw.data.workspace_ids : [];
    let members = [];
    try {
      members = await queryDocs(null, db.collectionGroup('members').where('user_id', '==', userId));
    } catch {
      return ids;
    }
    const missing = [];
    for (const d of members) {
      let wid = d.data && d.data.workspace_id;
      if (!wid && d.ref && d.ref.parent && d.ref.parent.parent) wid = d.ref.parent.parent.id;
      if (wid && !ids.includes(wid) && !missing.includes(wid)) missing.push(wid);
    }
    if (missing.length === 0) return ids;
    const next = [...ids, ...missing];
    await refFor(paths.user(userId)).update({ workspace_ids: next });
    return next;
  }

  async function listUserWorkspaces(userId) {
    const ids = await reconcileUserWorkspaceIds(userId);
    const out = [];
    for (const wid of ids) {
      const [memberRaw, wsRaw] = await Promise.all([
        readDoc(null, paths.member(wid, userId)),
        readDoc(null, paths.workspace(wid)),
      ]);
      if (!memberRaw || !wsRaw) continue;
      out.push({
        workspace_id: wid,
        role: memberRaw.data.role,
        created_at: fromFsDeep(memberRaw.data.created_at ?? null),
        workspace: { id: wsRaw.id, ...fromFsDeep(wsRaw.data) },
      });
    }
    out.sort((a, b) => String(a.workspace.name || '').localeCompare(String(b.workspace.name || '')));
    return out;
  }

  async function listInvites(workspaceId) {
    const docs = await queryDocs(
      null,
      col.invites(workspaceId).orderBy('created_at', 'desc')
    );
    return docs.map((d) => ({ workspace_id: workspaceId, ...fromFsDeep(d.data), id: d.id }));
  }

  async function createSession({ idHash, userId, csrfToken, createdAt, expiresAt }) {
    const row = {
      user_id: userId,
      csrf_token: csrfToken,
      created_at: createdAt,
      expires_at: expiresAt,
      revoked_at: null,
      last_seen_at: null,
    };
    await refFor(paths.session(idHash)).set(row);
    return { id_hash: idHash, ...row };
  }

  async function getSession(idHash) {
    const raw = await readDoc(null, paths.session(idHash));
    if (!raw) return null;
    return { id_hash: idHash, ...fromFsDeep(raw.data) };
  }

  async function revokeSession(idHash, { now = nowIso() } = {}) {
    const raw = await readDoc(null, paths.session(idHash));
    if (!raw) return null;
    await refFor(paths.session(idHash)).update({ revoked_at: now });
    return { id_hash: idHash, ...fromFsDeep(raw.data), revoked_at: now };
  }

  async function touchSession(idHash, { now = nowIso() } = {}) {
    const raw = await readDoc(null, paths.session(idHash));
    if (!raw) return;
    await refFor(paths.session(idHash)).update({ last_seen_at: now });
  }

  async function createOidcState({ stateHash, nonce, codeVerifier, redirectTo, bindingHash = null, createdAt, expiresAt }) {
    const row = {
      nonce,
      code_verifier: codeVerifier,
      binding_hash: bindingHash,
      redirect_to: redirectTo ?? '/',
      created_at: createdAt,
      expires_at: expiresAt,
      used_at: null,
    };
    await refFor(paths.oidcState(stateHash)).set(row);
    return { state_hash: stateHash, ...row };
  }

  async function consumeOidcState(stateHash, { now = nowIso() } = {}) {
    return db.runTransaction(async (tx) => {
      const raw = await readDoc(tx, paths.oidcState(stateHash));
      if (!raw) return null;
      if (raw.data.used_at) return null;
      if (String(raw.data.expires_at) <= now) return null;
      // Single-use: delete immediately so consumed states cannot accumulate.
      tx.delete(refFor(paths.oidcState(stateHash)));
      return { state_hash: stateHash, ...fromFsDeep(raw.data) };
    });
  }

  async function pruneOidcStates({ now = nowIso(), limit = 200 } = {}) {
    const docs = await queryDocs(
      null,
      col.oidcStates().where('expires_at', '<=', now).limit(limit)
    );
    if (!docs.length) return { removed: 0 };
    const batch = db.batch();
    for (const d of docs) batch.delete(d.ref);
    await batch.commit();
    return { removed: docs.length };
  }

  // Shared fixed-window limiter in Firestore, keyed by sha256(identity) (same
  // contract as spaces-store-firestore) so both instances share the same doc.
  async function hitRateLimit({ key, windowMs, max, now: at = nowIso() }) {
    const nowMs = Date.parse(at);
    const keyHash = sha256Hex(key);
    const ref = refFor(paths.rateLimit(keyHash));
    return db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const d = snap.exists ? (snap.data() || {}) : null;
      let windowStart = d ? Number(d.window_start) : nowMs;
      let count = d ? Number(d.count || 0) : 0;
      if (!d || nowMs - windowStart >= windowMs) {
        windowStart = nowMs;
        count = 0;
      }
      if (count >= max) {
        return {
          allowed: false,
          retryAfter: Math.max(1, Math.ceil((windowStart + windowMs - nowMs) / 1000)),
          count,
        };
      }
      count += 1;
      tx.set(ref, {
        key_hash: keyHash,
        window_start: windowStart,
        count,
        expires_at: Timestamp.fromDate(new Date(windowStart + windowMs * 2)),
      });
      return { allowed: true, retryAfter: 0, count };
    });
  }

  // --- audit trail (append-only) ---------------------------------------------

  async function appendAuditEvent({
    id = null, workspaceId = null, actor = null, action, target = null,
    ip = null, requestId = null, metadata = null, now = nowIso(),
  }) {
    if (!action || typeof action !== 'string') throw new HttpError(400, 'audit action is required');
    const rowId = id || newId('aud');
    // Firestore TTL policy (audit_events.expires_at) is defense in depth; the app prune
    // job below enforces the same 12-month window on both stores.
    const expiresAt = new Date(auditRetentionExpiresAt(now));
    const row = {
      workspace_id: workspaceId,
      actor,
      action,
      target,
      ip,
      request_id: requestId,
      metadata: normalizeUndefined(metadata),
      created_at: now,
      expires_at: Timestamp.fromDate(expiresAt),
    };
    await refFor(paths.auditEvent(rowId)).set(row);
    return { id: rowId, ...row };
  }

  async function listAuditEvents(workspaceId = null, { limit = 100 } = {}) {
    const n = Math.min(Math.max(Math.floor(Number(limit) || 100), 1), 1000);
    const base = workspaceId
      ? col.auditEvents().where('workspace_id', '==', workspaceId)
      : col.auditEvents();
    const docs = await queryDocs(null, base.orderBy('created_at', 'desc').limit(n));
    return docs.map((d) => ({ id: d.id, ...fromFsDeep(d.data) }));
  }

  // Retention: delete audit events older than 12 months. Batched; the maintenance job
  // loops until a batch comes back short. Older rows written before expires_at existed
  // are covered here.
  async function pruneAuditEvents({ now = nowIso(), limit = 500 } = {}) {
    const cutoff = auditRetentionCutoff(now);
    const n = Math.min(Math.max(Math.floor(Number(limit) || 500), 1), 500);
    const docs = await queryDocs(
      null,
      col.auditEvents().where('created_at', '<', cutoff).limit(n)
    );
    if (!docs.length) return { removed: 0, cutoff };
    const batch = db.batch();
    for (const d of docs) batch.delete(d.ref);
    await batch.commit();
    return { removed: docs.length, cutoff };
  }

  function normalizeExportRow(kind, row, now) {
    const out = { ...row };
    if (kind === 'task') {
      out.outcome ??= null; out.acceptance ??= null; out.state ??= 'scheduled';
      out.project ??= null; out.goal_id ??= null; out.parent_id ??= null; out.owner_agent ??= null;
      out.next_check_at ??= null; out.condition ??= null; out.timeout_at ??= null;
      out.needs_by ??= null; out.last_checked_at ??= null; out.links ??= [];
      out.action_item_id ??= null; out.completed_at ??= null; out.created_by ??= null;
      out.created_at ??= now; out.updated_at ??= out.created_at;
    } else if (kind === 'goal') {
      out.outcome ??= ''; out.status_note ??= null; out.next_steps ??= null; out.context_ref ??= null;
      out.is_misc = Boolean(out.is_misc);
      out.state ??= 'active'; out.owner_agent ??= null; out.target_date ??= null;
      out.kind ??= 'dated'; out.condition ??= null; out.cadence_days ??= null;
      out.last_checked_at ??= null; out.last_result ??= null; out.last_check_note ??= null;
      out.last_check_error ??= null; out.last_check_error_at ??= null;
      out.consecutive_check_errors ??= 0;
      out.broken_task_id ??= null; out.broken_action_item_id ??= null;
      out.counts = emptyGoalCounts();
      out.created_at ??= now; out.updated_at ??= out.created_at;
    } else if (kind === 'item') {
      out.context ??= null; out.options ??= []; out.kind ??= null;
      out.recommendation ??= null; out.needs_by ??= null; out.if_missed ??= null;
      out.amount ??= null; out.links ??= []; out.dedupe_key ??= null;
      out.status ??= 'open'; out.answer ??= null; out.answer_option ??= null;
      out.answer_note ??= null; out.answered_at ??= null; out.answered_by ??= null;
      out.deferred_until ??= null; out.drop_reason ??= null; out.queue_task_id ??= null;
      out.source ??= null; out.created_by ??= null;
      out.created_at ??= now; out.updated_at ??= out.created_at;
    } else if (kind === 'task_event') {
      out.task_id ??= null; out.action_item_id ??= null; out.actor ??= null;
      out.data ??= null; out.created_at ??= now; out.legacy_id = row.legacy_id ?? row.id ?? null;
    } else if (kind === 'goal_event') {
      out.goal_id ??= null; out.actor ??= null; out.data ??= null;
      out.created_at ??= now; out.legacy_id = row.legacy_id ?? row.id ?? null;
    } else if (kind === 'heartbeat') {
      out.tasks_checked ??= 0; out.transitions ??= 0; out.items_created ??= 0;
      out.errors ??= 0; out.detail ??= null; out.note ??= null; out.source ??= null;
      out.ran_at ??= now; out.legacy_id = row.legacy_id ?? row.id ?? null;
    }
    return out;
  }

  // Idempotent migration import (spec §4.2). Validates conflicts before any write, refuses
  // when migrations/{sourceId} exists unless force=true, uses deterministic doc IDs for all
  // rows (including events/heartbeats), and imports v1 users/members/invites. api_keys are
  // never migrated (spec §4.1/§4.2 step 3); hosted keys are re-minted after import.
  async function importExportData({
    workspaceId = DEFAULT_WORKSPACE_ID,
    workspaceName = 'Default',
    workspaceSlug = DEFAULT_WORKSPACE_SLUG,
    ownerEmail = null,
    data,
    source = 'export.json',
    sourceHash = null,
    migrationId = 'sqlite_v2',
    now = nowIso(),
    force = false,
  }) {
    const wid = workspaceId;
    const conflicts = findMigrationConflicts(data);
    if (conflicts.length > 0) {
      const err = new HttpError(
        409,
        `Migration data has conflicts: ${conflicts.map((c) => (
          c.kind === 'dedupe_key'
            ? `duplicate dedupe_key ${c.dedupe_key} (${c.item_ids.join(', ')})`
            : `task ${c.task_id} has multiple open/deferred items (${c.item_ids.join(', ')})`
        )).join('; ')}`,
        { conflicts },
        'migration_conflict',
      );
      err.conflicts = conflicts;
      throw err;
    }
    const markerRaw = await readDoc(null, paths.migration(migrationId));
    if (markerRaw && !force) {
      throw new HttpError(
        409,
        `Migration marker already exists: ${migrationId}. Pass --force to re-run.`,
        { migration_id: migrationId },
        'migration_exists',
      );
    }
    const miscGoals = (data.goals || []).filter((g) => g && g.is_misc === true);
    if (miscGoals.length > 1) {
      throw new HttpError(
        409,
        'Export has more than one is_misc goal in the same workspace',
        { goal_ids: miscGoals.map((g) => g.id) },
        'misc_goal_conflict',
      );
    }
    const incomingMisc = miscGoals[0] || null;
    const autoMiscId = miscGoalId(wid);
    const miscIdRemap = new Map();
    if (incomingMisc && incomingMisc.id !== autoMiscId) miscIdRemap.set(incomingMisc.id, autoMiscId);

    let createdWorkspace = false;
    let createdInvite = false;
    const existingWs = await resolveWorkspace(wid);
    if (!existingWs) {
      const inviteId = ownerEmail ? `inv_${sha256Hex(String(ownerEmail).toLowerCase()).slice(0, 12)}` : null;
      await createWorkspace({
        id: wid, name: workspaceName, slug: workspaceSlug, createdBy: 'migration',
        ownerEmail, inviteId, now,
      });
      createdWorkspace = true;
      createdInvite = Boolean(ownerEmail);
    } else if (ownerEmail) {
      const email = String(ownerEmail).trim().toLowerCase();
      const lock = await readDoc(null, paths.inviteLock(wid, sha256Hex(email)));
      const owners = await queryDocs(null, col.members(wid).where('role', '==', 'owner').limit(1));
      if (!lock && owners.length === 0) {
        await createInvite(wid, {
          id: `inv_${sha256Hex(email).slice(0, 12)}`, email, role: 'owner',
          invitedBy: 'migration', now,
        });
        createdInvite = true;
      }
    }

    // v1 multi-tenant workspaces, if present.
    const importedWorkspaces = new Map([[wid, workspaceSlug]]);
    const extraWorkspaceRows = (Array.isArray(data.workspaces) ? data.workspaces : [])
      .filter((w) => w && w.id && w.id !== wid);
    for (const w of extraWorkspaceRows) {
      const slug = w.slug || w.id;
      const existingSlug = await readDoc(null, paths.slug(slug));
      if (existingSlug && existingSlug.data.workspace_id !== w.id) {
        throw new HttpError(409, `Workspace slug already exists: ${slug}`, undefined, 'slug_taken');
      }
      const existing = await resolveWorkspace(w.id);
      if (!existing) {
        await createWorkspace({
          id: w.id, name: w.name || w.id, slug, createdBy: w.created_by || 'migration', now,
        });
      }
      importedWorkspaces.set(w.id, slug);
    }

    const ws = makeWorkspaceStore(wid);
    const skipped = {
      goals: 0, tasks: 0, action_items: 0, task_events: 0, goal_events: 0, heartbeats: 0,
      users: 0, workspace_members: 0, invites: 0, api_keys: 0,
    };
    let batch = db.batch();
    let batchCount = 0;
    async function flush() {
      if (batchCount > 0) { await batch.commit(); batch = db.batch(); batchCount = 0; }
    }
    function queueWrite(fn) {
      fn(batch);
      batchCount += 1;
    }
    const legacyDocId = (prefix, legacyId) => `${prefix}_${String(legacyId).padStart(12, '0')}`;

    // Preserve user -> workspace membership lookup for migrated users (workspace_ids is
    // the top-level index used by listUserWorkspaces without a collection-group query).
    const memberWorkspacesByUser = new Map();
    for (const m of data.workspace_members || []) {
      if (!m || !m.user_id) continue;
      const mwid = m.workspace_id || wid;
      const list = memberWorkspacesByUser.get(m.user_id) || [];
      if (!list.includes(mwid)) list.push(mwid);
      memberWorkspacesByUser.set(m.user_id, list);
    }

    // v1 users + user_emails locks.
    for (const u of data.users || []) {
      if (!u || !u.id) continue;
      const existing = await readDoc(null, `users/${u.id}`);
      if (existing && !force) { skipped.users += 1; continue; }
      const email = u.email ? String(u.email).trim().toLowerCase() : null;
      if (email) {
        const emailLock = await readDoc(null, paths.userEmail(email));
        if (emailLock && emailLock.data.user_id && emailLock.data.user_id !== u.id) {
          throw new HttpError(409, `Email ${email} already maps to another user`, undefined, 'email_taken');
        }
      }
      const row = {
        ...u,
        workspace_ids: memberWorkspacesByUser.get(u.id) || [],
        created_at: u.created_at || now,
        updated_at: u.updated_at || u.created_at || now,
      };
      delete row.id;
      queueWrite((b) => b.set(refFor(`users/${u.id}`), row));
      if (email) {
        queueWrite((b) => b.set(refFor(paths.userEmail(email)), { user_id: u.id }));
      }
      if (batchCount >= 400) await flush();
    }

    // v1 workspace members.
    for (const m of data.workspace_members || []) {
      if (!m || !m.user_id) continue;
      const mwid = m.workspace_id || wid;
      const refPath = paths.member(mwid, m.user_id);
      const existing = await readDoc(null, refPath);
      if (existing && !force) { skipped.workspace_members += 1; continue; }
      const row = {
        role: m.role || 'member',
        created_at: m.created_at || now,
        user_id: m.user_id,
        workspace_id: mwid,
      };
      queueWrite((b) => b.set(refFor(refPath), row));
      if (batchCount >= 400) await flush();
    }

    // v1 invites + invite locks.
    for (const inv of data.invites || []) {
      if (!inv || !inv.id || !inv.email) continue;
      const iwid = inv.workspace_id || wid;
      const email = String(inv.email).trim().toLowerCase();
      const status = inv.status || (inv.accepted_at ? 'accepted' : inv.revoked_at ? 'revoked' : 'pending');
      const refPath = paths.invite(iwid, inv.id);
      const existing = await readDoc(null, refPath);
      if (existing && !force) { skipped.invites += 1; continue; }
      const row = {
        ...inv,
        email,
        workspace_id: iwid,
        status,
        invited_by: inv.invited_by ?? null,
        created_at: inv.created_at || now,
        expires_at: inv.expires_at ?? (status === 'pending' ? inviteExpiresAt(inv.created_at || now) : null),
        expired_at: inv.expired_at ?? null,
        accepted_at: inv.accepted_at ?? null,
        revoked_at: inv.revoked_at ?? null,
      };
      delete row.id;
      queueWrite((b) => b.set(refFor(refPath), row));
      if (status === 'pending') {
        const hash = sha256Hex(email);
        const lock = await readDoc(null, paths.inviteLock(iwid, hash));
        if (lock && lock.data.invite_id && lock.data.invite_id !== inv.id) {
          throw new HttpError(409, `Pending invite lock collision for ${email}`, undefined, 'invite_exists');
        }
        queueWrite((b) => b.set(refFor(paths.inviteLock(iwid, hash)), {
          invite_id: inv.id, email, workspace_id: iwid, created_at: inv.created_at || now,
        }));
      }
      if (batchCount >= 400) await flush();
    }

    // Never import api_keys (spec §4.1/§4.2 step 3). Hosted keys are re-minted after import.
    // validateExport rejects bundles that include key rows; this is defense in depth.

    // Goals, tasks, action items: preserve ids and fields; workspace_id mirrored; item.goal_id
    // derived from the parent task.
    const taskGoalById = new Map();
    for (const t of data.tasks || []) {
      const gid = t.goal_id ?? null;
      taskGoalById.set(t.id, gid && miscIdRemap.has(gid) ? miscIdRemap.get(gid) : gid);
    }

    for (const g of data.goals || []) {
      const isMisc = g && g.is_misc === true;
      const goalId = isMisc ? autoMiscId : g.id;
      const existing = await readDoc(null, paths.goal(wid, goalId));
      if (isMisc) {
        // Workspaces are created with the deterministic Misc goal. Import keeps the
        // imported Misc fields at that stable id; never create a second is_misc goal.
      } else if (existing && !force) { skipped.goals += 1; continue; }
      const row = { ...normalizeExportRow('goal', g, now), id: goalId, is_misc: isMisc, workspace_id: wid };
      queueWrite((b) => b.set(refFor(paths.goal(wid, goalId)), rowToDoc(fsClient, 'goal', row)));
      if (batchCount >= 400) await flush();
    }
    for (const t of data.tasks || []) {
      const existing = await readDoc(null, paths.task(wid, t.id));
      if (existing && !force) { skipped.tasks += 1; continue; }
      const rawGoalId = t.goal_id ?? null;
      const goalId = rawGoalId && miscIdRemap.has(rawGoalId) ? miscIdRemap.get(rawGoalId) : rawGoalId;
      const row = { ...normalizeExportRow('task', t, now), goal_id: goalId, workspace_id: wid };
      queueWrite((b) => b.set(refFor(paths.task(wid, t.id)), rowToDoc(fsClient, 'task', row)));
      if (batchCount >= 400) await flush();
    }
    for (const it of data.action_items || []) {
      const existing = await readDoc(null, paths.item(wid, it.id));
      if (existing && !force) { skipped.action_items += 1; continue; }
      const row = {
        ...normalizeExportRow('item', it, now),
        goal_id: taskGoalById.has(it.task_id) ? taskGoalById.get(it.task_id) : (it.goal_id ?? null),
        workspace_id: wid,
      };
      queueWrite((b) => b.set(refFor(paths.item(wid, it.id)), rowToDoc(fsClient, 'item', row)));
      if (batchCount >= 400) await flush();
    }
    await flush();

    // Events and heartbeats use deterministic IDs (e_/ge_/hb_ + 12-digit legacy id).
    for (const ev of [...(data.task_events || [])].sort((a, b) => Number(a.id) - Number(b.id))) {
      const row = normalizeExportRow('task_event', ev, now);
      const docId = legacyDocId('e', row.legacy_id);
      const existing = await readDoc(null, paths.taskEvent(wid, docId));
      if (existing && !force) { skipped.task_events += 1; continue; }
      queueWrite((b) => b.set(refFor(paths.taskEvent(wid, docId)), rowToDoc(fsClient, 'event', { ...row, id: docId, workspace_id: wid })));
      if (batchCount >= 400) await flush();
    }
    for (const ev of [...(data.goal_events || [])].sort((a, b) => Number(a.id) - Number(b.id))) {
      const row = normalizeExportRow('goal_event', ev, now);
      if (row.goal_id && miscIdRemap.has(row.goal_id)) row.goal_id = miscIdRemap.get(row.goal_id);
      const docId = legacyDocId('ge', row.legacy_id);
      const existing = await readDoc(null, paths.goalEvent(wid, docId));
      if (existing && !force) { skipped.goal_events += 1; continue; }
      queueWrite((b) => b.set(refFor(paths.goalEvent(wid, docId)), rowToDoc(fsClient, 'event', { ...row, id: docId, workspace_id: wid })));
      if (batchCount >= 400) await flush();
    }
    for (const hb of [...(data.heartbeats || [])].sort((a, b) => Number(a.id) - Number(b.id))) {
      const row = normalizeExportRow('heartbeat', hb, now);
      const docId = legacyDocId('hb', row.legacy_id);
      const existing = await readDoc(null, paths.heartbeat(wid, docId));
      if (existing && !force) { skipped.heartbeats += 1; continue; }
      const doc = rowToDoc(fsClient, 'heartbeat', { ...row, workspace_id: wid });
      doc.legacy_id = row.legacy_id;
      queueWrite((b) => b.set(refFor(paths.heartbeat(wid, docId)), doc));
      if (batchCount >= 400) await flush();
    }
    await flush();

    // Lock documents: dedupe locks for every non-null dedupe_key; task-open locks for every
    // open/deferred item. Conflicts were rejected above.
    const lockBatch = db.batch();
    let lockCount = 0;
    const items = data.action_items || [];
    const dedupeGroups = new Map();
    for (const it of items) {
      if (it.dedupe_key === null || it.dedupe_key === undefined || it.dedupe_key === '') continue;
      if (!dedupeGroups.has(it.dedupe_key)) dedupeGroups.set(it.dedupe_key, []);
      dedupeGroups.get(it.dedupe_key).push(it);
    }
    for (const [key, group] of dedupeGroups.entries()) {
      const chosen = group[0];
      const hash = sha256Hex(key);
      const existing = await readDoc(null, paths.itemLock(wid, hash));
      if (existing && existing.data.item_id && existing.data.item_id !== chosen.id && !force) {
        throw new HttpError(409, `Dedupe lock conflict for key ${key}`, { existing_item_id: existing.data.item_id, chosen_item_id: chosen.id }, 'migration_conflict');
      }
      lockBatch.set(refFor(paths.itemLock(wid, hash)), {
        item_id: chosen.id, task_id: chosen.task_id, dedupe_key: key,
        created_at: now, workspace_id: wid,
      });
      lockCount += 1;
    }
    const openGroups = new Map();
    for (const it of items) {
      if (it.status !== 'open' && it.status !== 'deferred') continue;
      if (!openGroups.has(it.task_id)) openGroups.set(it.task_id, []);
      openGroups.get(it.task_id).push(it);
    }
    for (const [taskId, group] of openGroups.entries()) {
      const chosen = group[0];
      const existing = await readDoc(null, paths.taskOpenLock(wid, taskId));
      if (existing && existing.data.item_id && existing.data.item_id !== chosen.id && !force) {
        throw new HttpError(409, `Task open lock conflict for ${taskId}`, { existing_item_id: existing.data.item_id, chosen_item_id: chosen.id }, 'migration_conflict');
      }
      lockBatch.set(refFor(paths.taskOpenLock(wid, taskId)), {
        item_id: chosen.id, task_id: taskId, created_at: now, workspace_id: wid,
      });
      lockCount += 1;
    }
    if (lockCount > 0) await lockBatch.commit();

    // Recompute goals.counts and state/summary from the copied data.
    const reconciled = await ws.reconcileSummary({ now });

    const counts = {
      goals: (data.goals || []).length,
      tasks: (data.tasks || []).length,
      action_items: (data.action_items || []).length,
      task_events: (data.task_events || []).length,
      goal_events: (data.goal_events || []).length,
      heartbeats: (data.heartbeats || []).length,
      users: (data.users || []).length,
      workspace_members: (data.workspace_members || []).length,
      invites: (data.invites || []).length,
      api_keys: 0,
    };
    await refFor(paths.migration(migrationId)).set({
      imported_at: now,
      source,
      source_hash: sourceHash,
      workspace_ids: [...importedWorkspaces.keys()],
      workspace_slugs: [...importedWorkspaces.values()],
      counts,
      duplicates: [],
      forced: Boolean(force),
    });

    return {
      workspace_id: wid,
      created_workspace: createdWorkspace,
      created_invite: createdInvite,
      counts,
      skipped,
      duplicates: [],
      locks_written: lockCount,
      summary: reconciled,
      forced: Boolean(force),
    };
  }

  const store = {
    kind: 'firestore',
    projectId,
    client: fsClient,
    db,
    init: async () => { await ensureDefaultWorkspace(); },
    close: async () => { if (typeof db.terminate === 'function') await db.terminate(); },
    forWorkspace: (id) => {
      const key = id || workspaceId;
      if (!wsStores.has(key)) wsStores.set(key, makeWorkspaceStore(key));
      return wsStores.get(key);
    },
    resolveWorkspace,
    getPublicFlowById,
    getRootMetric,
    listRootMetricDaily,
    putRootMetric,
    putRootMetricDaily,
    getAttachmentRecord,
    listAttachmentsByWorkspace,
    getReportRunById,
    ensureDefaultWorkspace,
    ensureMiscGoals,
    backfillTaskOwners,
    createWorkspace,
    renameWorkspace,
    deleteWorkspace,
    createInvite,
    listPendingInvitesByEmail,
    claimInvite,
    revokeInvite,
    listMembers,
    setMemberRole,
    removeMember,
    createApiKey,
    revokeApiKey,
    listApiKeys,
    findApiKeysByPrefix,
    touchApiKey,
    findWorkspaceKeysByPrefix,
    touchWorkspaceKey,
    getUser,
    getUserByGoogleSub,
    getUserByEmail,
    upsertUser,
    getMembership,
    listUserWorkspaces,
    listInvites,
    pruneExpiredInvites,
    hitRateLimit,
    createSession,
    getSession,
    revokeSession,
    touchSession,
    createOidcState,
    consumeOidcState,
    pruneOidcStates,
    appendAuditEvent,
    listAuditEvents,
    pruneAuditEvents,
    backfillWorkspaceOwners,
    refreshExternalWorkspacesMetric,
    getExternalWorkspacesMetric,
    markExternalWorkspacesMetricStale,
    recordActivityEvent,
    recordActivityEvents,
    listActivityEvents,
    getActiveUsersMetric,
    reconcileWorkspaceSummary: (wid, opts) => store.forWorkspace(wid).reconcileSummary(opts),
    importExportData,
  };
  return store;
}
