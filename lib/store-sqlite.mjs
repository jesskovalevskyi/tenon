// SQLite storage adapter. Keeps the original schema and SQL behavior (single tenant,
// default workspace) while exposing the same async interface as the Firestore store.

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  HttpError,
  STATES,
  GOAL_STATES,
  DEFAULT_PRIORITY,
  MISC_GOAL_TITLE,
  MISC_GOAL_OUTCOME,
  miscGoalId,
  TERMINAL_STATES,
  IN_PROGRESS_STATE_SET,
  TRANSITIONS,
  LEGACY_BLOCKED_STATE,
  DEFAULT_WORKSPACE_ID,
  DEFAULT_WORKSPACE_SLUG,
  MAX_SUBTASKS,
  INVITE_TTL_MS,
  inviteExpiresAt,
  inviteIsExpired,
  auditRetentionCutoff,
  nowIso,
  newId,
  sha256Hex,
  parseJson,
  jsonText,
  actionItemOut,
  goalOut,
  taskOut,
  heartbeatStatusFromRow,
  derivedNextStepsText,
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
  pullForwardRunOut,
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
  FLOW_SCHEDULE_STATUSES,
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

const REPORT_RUN_COLUMNS = [
  'id', 'workspace_id', 'schedule_id', 'period_start', 'period_end', 'cadence', 'timezone',
  'goal_scope', 'channels', 'status', 'force', 'first_report', 'quiet', 'fallback',
  'narrative_json', 'pack_json', 'data_pack_hash', 'body_md', 'body_html',
  'delivered_mail_at', 'delivered_mail_id', 'delivered_chat_at', 'delivered_chat_id',
  'delivered_chat_ids', 'failed_mail_at', 'failed_chat_at', 'failed_channel',
  'delivery_attempts', 'error', 'fallback_reason', 'created_at', 'updated_at',
];
const REPORT_RUN_JSON_COLUMNS = new Set([
  'goal_scope', 'channels', 'narrative_json', 'pack_json', 'delivered_chat_ids',
]);
const REPORT_RUN_BOOL_COLUMNS = new Set(['force', 'first_report', 'quiet', 'fallback']);

function reportRunJson(value, fallback = null) {
  if (value === null || value === undefined) return fallback;
  return typeof value === 'string' ? value : JSON.stringify(value);
}

// Match the Firestore adapter: omitted optional event fields are stored as null, not dropped.
function normalizeUndefined(value) {
  if (value === undefined) return null;
  if (Array.isArray(value)) return value.map(normalizeUndefined);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = normalizeUndefined(v);
    return out;
  }
  return value;
}

export function createSqliteStore({ dbPath, staleAfterMinutes = 30, attachmentStorage = null } = {}) {
  const DB_PATH = dbPath || process.env.TASKS_DB || '/data/tasks.sqlite';
  fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
  const db = new DatabaseSync(DB_PATH);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');

  db.exec(`
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL DEFAULT 'ws_default',
  title TEXT NOT NULL,
  outcome TEXT,
  acceptance TEXT,
  state TEXT NOT NULL DEFAULT 'scheduled',
  project TEXT,
  parent_id TEXT,
  owner_agent TEXT,
  owner_user_id TEXT,
  priority TEXT NOT NULL DEFAULT 'medium',
  next_check_at TEXT,
  condition TEXT,
  timeout_at TEXT,
  needs_by TEXT,
  last_checked_at TEXT,
  links TEXT NOT NULL DEFAULT '[]',
  action_item_id TEXT,
  completed_at TEXT,
  recurring INTEGER NOT NULL DEFAULT 0,
  system_key TEXT,
  locked INTEGER NOT NULL DEFAULT 0,
  created_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS action_items (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL DEFAULT 'ws_default',
  task_id TEXT NOT NULL REFERENCES tasks(id),
  headline TEXT NOT NULL,
  question TEXT NOT NULL,
  context TEXT,
  options TEXT NOT NULL DEFAULT '[]',
  kind TEXT,
  recommendation TEXT,
  needs_by TEXT,
  if_missed TEXT,
  amount REAL,
  links TEXT NOT NULL DEFAULT '[]',
  attachments TEXT NOT NULL DEFAULT '[]',
  dedupe_key TEXT,
  status TEXT NOT NULL DEFAULT 'open',
  answer TEXT,
  answer_option TEXT,
  answer_note TEXT,
  answered_at TEXT,
  answered_by TEXT,
  assignee_user_id TEXT,
  deferred_until TEXT,
  drop_reason TEXT,
  queue_task_id TEXT,
  source TEXT,
  created_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS task_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace_id TEXT NOT NULL DEFAULT 'ws_default',
  task_id TEXT,
  action_item_id TEXT,
  type TEXT NOT NULL,
  actor TEXT,
  data TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS heartbeats (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace_id TEXT NOT NULL DEFAULT 'ws_default',
  ran_at TEXT NOT NULL,
  tasks_checked INTEGER NOT NULL DEFAULT 0,
  transitions INTEGER NOT NULL DEFAULT 0,
  items_created INTEGER NOT NULL DEFAULT 0,
  pulled_forward INTEGER NOT NULL DEFAULT 0,
  errors INTEGER NOT NULL DEFAULT 0,
  detail TEXT,
  note TEXT,
  source TEXT
);

CREATE INDEX IF NOT EXISTS idx_tasks_state ON tasks(state);
CREATE INDEX IF NOT EXISTS idx_tasks_project ON tasks(project);
CREATE INDEX IF NOT EXISTS idx_action_items_task ON action_items(task_id);
CREATE INDEX IF NOT EXISTS idx_action_items_status ON action_items(status);
CREATE INDEX IF NOT EXISTS idx_action_items_needs_by ON action_items(needs_by);
CREATE INDEX IF NOT EXISTS idx_task_events_task ON task_events(task_id);
CREATE INDEX IF NOT EXISTS idx_task_events_created ON task_events(created_at);

CREATE TABLE IF NOT EXISTS attachments (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  action_item_id TEXT NOT NULL,
  object TEXT NOT NULL,
  content_type TEXT NOT NULL,
  size INTEGER NOT NULL,
  alt TEXT,
  width INTEGER,
  height INTEGER,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_attachments_workspace ON attachments(workspace_id);
CREATE INDEX IF NOT EXISTS idx_attachments_item ON attachments(action_item_id);
`);

  db.exec(`
CREATE TABLE IF NOT EXISTS goals (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL DEFAULT 'ws_default',
  title TEXT NOT NULL,
  outcome TEXT NOT NULL,
  status_note TEXT,
  next_steps TEXT,
  context_ref TEXT,
  is_misc INTEGER NOT NULL DEFAULT 0,
  kind TEXT NOT NULL DEFAULT 'dated',
  system_key TEXT,
  locked INTEGER NOT NULL DEFAULT 0,
  created_by TEXT,
  condition TEXT,
  cadence_days INTEGER,
  last_checked_at TEXT,
  last_result TEXT,
  last_check_note TEXT,
  last_check_error TEXT,
  last_check_error_at TEXT,
  consecutive_check_errors INTEGER NOT NULL DEFAULT 0,
  broken_task_id TEXT,
  broken_action_item_id TEXT,
  state TEXT NOT NULL DEFAULT 'active',
  owner_agent TEXT,
  target_date TEXT,
  priority TEXT NOT NULL DEFAULT 'medium',
  metric_key TEXT,
  metric_label TEXT,
  metric_target INTEGER,
  metric_reached_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS goal_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace_id TEXT NOT NULL DEFAULT 'ws_default',
  goal_id TEXT NOT NULL,
  type TEXT NOT NULL,
  actor TEXT,
  data TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_goal_events_goal ON goal_events(goal_id);
CREATE INDEX IF NOT EXISTS idx_goal_events_created ON goal_events(created_at);

CREATE TABLE IF NOT EXISTS report_schedules (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 0,
  cadence TEXT NOT NULL DEFAULT 'weekly',
  send_time TEXT NOT NULL DEFAULT '09:00',
  timezone TEXT NOT NULL DEFAULT 'UTC',
  goal_scope TEXT NOT NULL DEFAULT '{"mode":"all","goal_ids":[]}',
  channels TEXT NOT NULL DEFAULT '{"mail":{"enabled":true,"to":[]},"chat":{"enabled":false,"target":null}}',
  enabled_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_report_schedules_workspace ON report_schedules(workspace_id);

CREATE TABLE IF NOT EXISTS goal_kpis (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  goal_id TEXT NOT NULL,
  name TEXT NOT NULL,
  unit TEXT,
  direction TEXT NOT NULL DEFAULT 'increase',
  baseline REAL,
  target REAL,
  current REAL,
  current_as_of TEXT,
  source TEXT,
  source_url TEXT,
  updated_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_goal_kpis_goal ON goal_kpis(workspace_id, goal_id);

CREATE TABLE IF NOT EXISTS goal_kpi_snapshots (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  goal_id TEXT NOT NULL,
  kpi_id TEXT NOT NULL,
  value REAL NOT NULL,
  as_of TEXT NOT NULL,
  source TEXT NOT NULL,
  recorded_by TEXT,
  recorded_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_goal_kpi_snapshots_kpi ON goal_kpi_snapshots(workspace_id, kpi_id, as_of);

CREATE TABLE IF NOT EXISTS report_runs (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  schedule_id TEXT,
  period_start TEXT NOT NULL,
  period_end TEXT NOT NULL,
  cadence TEXT NOT NULL DEFAULT 'weekly',
  timezone TEXT NOT NULL DEFAULT 'UTC',
  goal_scope TEXT NOT NULL DEFAULT '{"mode":"all","goal_ids":[]}',
  channels TEXT NOT NULL DEFAULT '{"mail":{"enabled":false,"to":[]},"chat":{"enabled":false,"target":null}}',
  status TEXT NOT NULL DEFAULT 'due',
  force INTEGER NOT NULL DEFAULT 0,
  first_report INTEGER NOT NULL DEFAULT 0,
  quiet INTEGER NOT NULL DEFAULT 0,
  fallback INTEGER NOT NULL DEFAULT 0,
  narrative_json TEXT,
  pack_json TEXT,
  data_pack_hash TEXT,
  body_md TEXT,
  body_html TEXT,
  delivered_mail_at TEXT,
  delivered_mail_id TEXT,
  delivered_chat_at TEXT,
  delivered_chat_id TEXT,
  delivered_chat_ids TEXT,
  failed_mail_at TEXT,
  failed_chat_at TEXT,
  failed_channel TEXT,
  delivery_attempts INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  fallback_reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_report_runs_workspace ON report_runs(workspace_id, created_at);
CREATE INDEX IF NOT EXISTS idx_report_runs_schedule ON report_runs(workspace_id, schedule_id, period_start);
CREATE UNIQUE INDEX IF NOT EXISTS idx_report_runs_period_unique
  ON report_runs(schedule_id, period_start) WHERE force = 0;
`);

  // Workspace-scoped metric records (workspaces/{wid}/metrics/{metric_key}) and the
  // root-level external_workspaces metric documents (Firestore parity).
  db.exec(`
CREATE TABLE IF NOT EXISTS metrics (
  workspace_id TEXT NOT NULL DEFAULT 'ws_default',
  metric_key TEXT NOT NULL,
  value REAL,
  computed_at TEXT,
  source TEXT,
  demo INTEGER NOT NULL DEFAULT 0,
  daily TEXT,
  label TEXT,
  target REAL,
  reached_at TEXT,
  updated_at TEXT,
  PRIMARY KEY (workspace_id, metric_key)
);
CREATE TABLE IF NOT EXISTS root_metrics (
  metric_key TEXT PRIMARY KEY,
  data TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS root_metric_daily (
  metric_key TEXT NOT NULL,
  date TEXT NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY (metric_key, date)
);
CREATE TABLE IF NOT EXISTS activity_events (
  user_id TEXT NOT NULL,
  workspace_id TEXT,
  product TEXT NOT NULL,
  action TEXT NOT NULL,
  ts TEXT NOT NULL,
  day TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_activity_events_ts ON activity_events(ts);
CREATE INDEX IF NOT EXISTS idx_activity_events_day ON activity_events(day);
CREATE INDEX IF NOT EXISTS idx_activity_events_user_ts ON activity_events(user_id, ts);
`);

  // Additive workspace/auth tables used by the bootstrap CLI on SQLite. Tenant tables carry
  // workspace_id so hosted auth on SQLite isolates workspaces like Firestore (spec §2.2).
  db.exec(`
CREATE TABLE IF NOT EXISTS workspaces (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  pull_forward_mode INTEGER NOT NULL DEFAULT 0,
  pull_forward_brief_line TEXT,
  created_by TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS workspace_members (
  workspace_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  role TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, user_id)
);
CREATE TABLE IF NOT EXISTS invites (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  email TEXT NOT NULL,
  role TEXT NOT NULL,
  invited_by TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT,
  expired_at TEXT,
  accepted_at TEXT,
  revoked_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_invites_pending
  ON invites(workspace_id, email)
  WHERE accepted_at IS NULL AND revoked_at IS NULL AND expired_at IS NULL;
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  google_sub TEXT UNIQUE,
  email TEXT UNIQUE,
  name TEXT,
  created_at TEXT,
  last_login_at TEXT
);
CREATE TABLE IF NOT EXISTS api_keys (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  key_hash TEXT NOT NULL,
  prefix TEXT NOT NULL,
  label TEXT,
  scopes TEXT,
  created_by TEXT,
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  revoked_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_api_keys_prefix ON api_keys(prefix);
CREATE TABLE IF NOT EXISTS workspace_keys (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  key_hash TEXT NOT NULL,
  prefix TEXT NOT NULL,
  label TEXT NOT NULL,
  scopes TEXT NOT NULL DEFAULT '[]',
  created_by TEXT,
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  revoked_at TEXT,
  rotated_from TEXT
);
CREATE INDEX IF NOT EXISTS idx_workspace_keys_prefix ON workspace_keys(prefix);
CREATE INDEX IF NOT EXISTS idx_workspace_keys_workspace ON workspace_keys(workspace_id, created_at);
CREATE TABLE IF NOT EXISTS sessions (
  id_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  csrf_token TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  last_seen_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);
CREATE TABLE IF NOT EXISTS oidc_states (
  state_hash TEXT PRIMARY KEY,
  nonce TEXT NOT NULL,
  code_verifier TEXT NOT NULL,
  binding_hash TEXT,
  redirect_to TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT
);
CREATE TABLE IF NOT EXISTS audit_events (
  id TEXT PRIMARY KEY,
  workspace_id TEXT,
  actor TEXT,
  action TEXT NOT NULL,
  target TEXT,
  ip TEXT,
  request_id TEXT,
  metadata TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_events_workspace ON audit_events(workspace_id, created_at);
CREATE INDEX IF NOT EXISTS idx_audit_events_created ON audit_events(created_at);
CREATE TABLE IF NOT EXISTS rate_limits (
  key TEXT PRIMARY KEY,
  window_start INTEGER NOT NULL,
  count INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS pull_forward_runs (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL DEFAULT 'ws_default',
  run_id TEXT NOT NULL,
  mode_goal_id TEXT,
  "trigger" TEXT NOT NULL,
  agent TEXT,
  mode TEXT NOT NULL DEFAULT 'auto',
  started_at TEXT NOT NULL,
  ended_at TEXT,
  tasks_scanned INTEGER NOT NULL DEFAULT 0,
  eligible_count INTEGER NOT NULL DEFAULT 0,
  moved TEXT NOT NULL DEFAULT '[]',
  skipped TEXT NOT NULL DEFAULT '{}',
  deferred_cap TEXT NOT NULL DEFAULT '[]',
  errors TEXT NOT NULL DEFAULT '[]',
  late_by_minutes INTEGER NOT NULL DEFAULT 0,
  eligible TEXT NOT NULL DEFAULT '[]',
  skipped_tasks TEXT NOT NULL DEFAULT '[]',
  goal_reports TEXT NOT NULL DEFAULT '[]',
  vetoes TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_pull_forward_runs_run
  ON pull_forward_runs(workspace_id, run_id);
CREATE INDEX IF NOT EXISTS idx_pull_forward_runs_started
  ON pull_forward_runs(workspace_id, started_at DESC);
`);

  // Flows M1 (PRD v1 §5.2). `flows.desired_schedule` and `definition_json` are JSON text.
  db.exec(`
CREATE TABLE IF NOT EXISTS flows (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL DEFAULT 'ws_default',
  name TEXT NOT NULL,
  goal_id TEXT,
  description TEXT,
  runner_agent TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  definition_json TEXT NOT NULL DEFAULT '{}',
  metadata_json TEXT NOT NULL DEFAULT '{}',
  layout_json TEXT NOT NULL DEFAULT '{}',
  desired_schedule TEXT,
  is_public INTEGER NOT NULL DEFAULT 0,
  published_at TEXT,
  created_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  archived_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_flows_workspace ON flows(workspace_id, updated_at DESC);
CREATE TABLE IF NOT EXISTS flow_versions (
  flow_id TEXT NOT NULL REFERENCES flows(id),
  version INTEGER NOT NULL,
  definition_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (flow_id, version)
);
CREATE TABLE IF NOT EXISTS flow_schedules (
  id TEXT PRIMARY KEY,
  flow_id TEXT NOT NULL REFERENCES flows(id),
  workspace_id TEXT NOT NULL DEFAULT 'ws_default',
  agent_handle TEXT NOT NULL,
  agent_schedule_id TEXT NOT NULL,
  cadence_text TEXT,
  timezone TEXT,
  next_run_at TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  registered_at TEXT NOT NULL,
  last_seen_at TEXT,
  revoked_at TEXT,
  revoked_reason TEXT,
  UNIQUE (flow_id, agent_handle, agent_schedule_id)
);
CREATE INDEX IF NOT EXISTS idx_flow_schedules_flow ON flow_schedules(flow_id, status);
CREATE TABLE IF NOT EXISTS flow_step_metadata (
  flow_id TEXT NOT NULL,
  step_id TEXT NOT NULL,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL,
  PRIMARY KEY (flow_id, step_id)
);
CREATE INDEX IF NOT EXISTS idx_flow_step_metadata_flow ON flow_step_metadata(flow_id);
CREATE TABLE IF NOT EXISTS flow_executions (
  id TEXT PRIMARY KEY,
  flow_id TEXT NOT NULL REFERENCES flows(id),
  workspace_id TEXT NOT NULL DEFAULT 'ws_default',
  flow_version INTEGER NOT NULL,
  agent_execution_id TEXT NOT NULL,
  schedule_id TEXT,
  "trigger" TEXT NOT NULL,
  state TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  last_reported_at TEXT NOT NULL,
  received_at TEXT NOT NULL,
  error TEXT,
  reported_by TEXT,
  request_task_id TEXT,
  cancel_requested_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (flow_id, agent_execution_id)
);
CREATE INDEX IF NOT EXISTS idx_flow_executions_flow ON flow_executions(flow_id, received_at DESC);
CREATE TABLE IF NOT EXISTS flow_execution_steps (
  execution_id TEXT NOT NULL REFERENCES flow_executions(id),
  step_id TEXT NOT NULL,
  state TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  output TEXT,
  output_chars INTEGER,
  output_truncated INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  task_id TEXT,
  delivered_at TEXT,
  delivery_ref TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (execution_id, step_id)
);
CREATE TABLE IF NOT EXISTS flow_import_keys (
  workspace_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  flow_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, idempotency_key)
);
`);

  function runMigrations() {
    const addWorkspaceColumn = (table) => {
      const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
      if (!cols.includes('workspace_id')) {
        db.exec(`ALTER TABLE ${table} ADD COLUMN workspace_id TEXT NOT NULL DEFAULT '${DEFAULT_WORKSPACE_ID}'`);
      }
      return cols;
    };

    const taskCols = addWorkspaceColumn('tasks');
    const flowCols = db.prepare('PRAGMA table_info(flows)').all().map((c) => c.name);
    if (!flowCols.includes('metadata_json')) {
      db.exec("ALTER TABLE flows ADD COLUMN metadata_json TEXT NOT NULL DEFAULT '{}'");
    }
    if (!flowCols.includes('layout_json')) {
      db.exec("ALTER TABLE flows ADD COLUMN layout_json TEXT NOT NULL DEFAULT '{}'");
    }
    if (!flowCols.includes('is_public')) {
      db.exec('ALTER TABLE flows ADD COLUMN is_public INTEGER NOT NULL DEFAULT 0');
    }
    if (!flowCols.includes('published_at')) {
      db.exec('ALTER TABLE flows ADD COLUMN published_at TEXT');
    }
    const flowStepCols = db.prepare('PRAGMA table_info(flow_execution_steps)').all().map((c) => c.name);
    if (!flowStepCols.includes('delivered_at')) {
      db.exec('ALTER TABLE flow_execution_steps ADD COLUMN delivered_at TEXT');
    }
    if (!flowStepCols.includes('delivery_ref')) {
      db.exec('ALTER TABLE flow_execution_steps ADD COLUMN delivery_ref TEXT');
    }
    db.exec(`CREATE TABLE IF NOT EXISTS flow_import_keys (
      workspace_id TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      flow_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (workspace_id, idempotency_key)
    )`);
    // Shared workspace purge state (written by Spaces; read by key auth).
    const wsCols = db.prepare('PRAGMA table_info(workspaces)').all().map((c) => c.name);
    if (!wsCols.includes('pull_forward_mode')) {
      db.exec('ALTER TABLE workspaces ADD COLUMN pull_forward_mode INTEGER NOT NULL DEFAULT 0');
    }
    if (!wsCols.includes('pull_forward_brief_line')) {
      db.exec('ALTER TABLE workspaces ADD COLUMN pull_forward_brief_line TEXT');
    }
    if (!wsCols.includes('purging_at')) db.exec('ALTER TABLE workspaces ADD COLUMN purging_at TEXT');
    if (!wsCols.includes('purging_by')) db.exec('ALTER TABLE workspaces ADD COLUMN purging_by TEXT');
    if (!wsCols.includes('purge_id')) db.exec('ALTER TABLE workspaces ADD COLUMN purge_id TEXT');
    // Archived state is written by Spaces; the shared Firestore workspace doc
    // already carries it. Keep the SQLite schema aligned so tenon can reject
    // mutations on archived workspaces in local/SQLite deployments too.
    if (!wsCols.includes('archived_at')) db.exec('ALTER TABLE workspaces ADD COLUMN archived_at TEXT');
    if (!wsCols.includes('owner_user_id')) db.exec('ALTER TABLE workspaces ADD COLUMN owner_user_id TEXT');
    if (!wsCols.includes('owner_user_ids')) db.exec('ALTER TABLE workspaces ADD COLUMN owner_user_ids TEXT');
    if (!wsCols.includes('owner_emails')) db.exec('ALTER TABLE workspaces ADD COLUMN owner_emails TEXT');
    if (!wsCols.includes('owner_backfilled_at')) db.exec('ALTER TABLE workspaces ADD COLUMN owner_backfilled_at TEXT');
    if (!taskCols.includes('goal_id')) {
      db.exec('ALTER TABLE tasks ADD COLUMN goal_id TEXT REFERENCES goals(id)');
    }
    if (!taskCols.includes('last_checked_at')) {
      db.exec('ALTER TABLE tasks ADD COLUMN last_checked_at TEXT');
    }
    if (!taskCols.includes('parent_id')) {
      db.exec('ALTER TABLE tasks ADD COLUMN parent_id TEXT');
    }
    if (!taskCols.includes('completed_at')) {
      db.exec('ALTER TABLE tasks ADD COLUMN completed_at TEXT');
    }
    if (!taskCols.includes('priority')) {
      db.exec("ALTER TABLE tasks ADD COLUMN priority TEXT NOT NULL DEFAULT 'medium'");
    }
    if (!taskCols.includes('recurring')) {
      db.exec('ALTER TABLE tasks ADD COLUMN recurring INTEGER NOT NULL DEFAULT 0');
    }
    if (!taskCols.includes('system_key')) {
      db.exec('ALTER TABLE tasks ADD COLUMN system_key TEXT');
    }
    if (!taskCols.includes('locked')) {
      db.exec('ALTER TABLE tasks ADD COLUMN locked INTEGER NOT NULL DEFAULT 0');
    }
    if (!taskCols.includes('owner_user_id')) {
      db.exec('ALTER TABLE tasks ADD COLUMN owner_user_id TEXT');
    }
    db.exec('CREATE INDEX IF NOT EXISTS idx_tasks_owner_user ON tasks(owner_user_id, state)');
    // Backfill completion times for tasks that were already done before completed_at
    // existed. Prefer the task's done transition event; fall back to updated_at.
    const legacyDone = db.prepare(
      `SELECT id, workspace_id, updated_at FROM tasks
       WHERE state = 'done' AND (completed_at IS NULL OR completed_at = '')`
    ).all();
    if (legacyDone.length > 0) {
      const doneEvents = db.prepare(
        `SELECT data, created_at FROM task_events
         WHERE workspace_id = ? AND task_id = ? AND type = 'task_transitioned'
         ORDER BY created_at DESC, id DESC`
      );
      const setCompleted = db.prepare(
        `UPDATE tasks SET completed_at = ? WHERE id = ? AND workspace_id = ?`
      );
      for (const row of legacyDone) {
        let completedAt = null;
        for (const ev of doneEvents.all(row.workspace_id, row.id)) {
          const data = parseJson(ev.data, null);
          if (data && data.to === 'done') {
            completedAt = ev.created_at;
            break;
          }
        }
        setCompleted.run(completedAt || row.updated_at || nowIso(), row.id, row.workspace_id);
      }
    }
    db.exec('CREATE INDEX IF NOT EXISTS idx_tasks_goal ON tasks(goal_id)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_tasks_workspace ON tasks(workspace_id)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_tasks_parent ON tasks(workspace_id, parent_id)');

    const goalCols = addWorkspaceColumn('goals');
    if (!goalCols.includes('next_steps')) {
      db.exec('ALTER TABLE goals ADD COLUMN next_steps TEXT');
    }
    if (!goalCols.includes('context_ref')) {
      db.exec('ALTER TABLE goals ADD COLUMN context_ref TEXT');
    }
    if (!goalCols.includes('is_misc')) {
      db.exec('ALTER TABLE goals ADD COLUMN is_misc INTEGER NOT NULL DEFAULT 0');
    }
    if (!goalCols.includes('kind')) {
      db.exec("ALTER TABLE goals ADD COLUMN kind TEXT NOT NULL DEFAULT 'dated'");
    }
    if (!goalCols.includes('condition')) {
      db.exec('ALTER TABLE goals ADD COLUMN condition TEXT');
    }
    if (!goalCols.includes('cadence_days')) {
      db.exec('ALTER TABLE goals ADD COLUMN cadence_days INTEGER');
    }
    if (!goalCols.includes('last_checked_at')) {
      db.exec('ALTER TABLE goals ADD COLUMN last_checked_at TEXT');
    }
    if (!goalCols.includes('last_result')) {
      db.exec('ALTER TABLE goals ADD COLUMN last_result TEXT');
    }
    if (!goalCols.includes('last_check_note')) {
      db.exec('ALTER TABLE goals ADD COLUMN last_check_note TEXT');
    }
    if (!goalCols.includes('last_check_error')) {
      db.exec('ALTER TABLE goals ADD COLUMN last_check_error TEXT');
    }
    if (!goalCols.includes('last_check_error_at')) {
      db.exec('ALTER TABLE goals ADD COLUMN last_check_error_at TEXT');
    }
    if (!goalCols.includes('consecutive_check_errors')) {
      db.exec('ALTER TABLE goals ADD COLUMN consecutive_check_errors INTEGER NOT NULL DEFAULT 0');
    }
    if (!goalCols.includes('broken_task_id')) {
      db.exec('ALTER TABLE goals ADD COLUMN broken_task_id TEXT');
    }
    if (!goalCols.includes('broken_action_item_id')) {
      db.exec('ALTER TABLE goals ADD COLUMN broken_action_item_id TEXT');
    }
    if (!goalCols.includes('priority')) {
      db.exec("ALTER TABLE goals ADD COLUMN priority TEXT NOT NULL DEFAULT 'medium'");
    }
    if (!goalCols.includes('system_key')) {
      db.exec('ALTER TABLE goals ADD COLUMN system_key TEXT');
    }
    if (!goalCols.includes('locked')) {
      db.exec('ALTER TABLE goals ADD COLUMN locked INTEGER NOT NULL DEFAULT 0');
    }
    if (!goalCols.includes('created_by')) {
      db.exec('ALTER TABLE goals ADD COLUMN created_by TEXT');
    }
    if (!goalCols.includes('metric_key')) {
      db.exec('ALTER TABLE goals ADD COLUMN metric_key TEXT');
    }
    if (!goalCols.includes('metric_label')) {
      db.exec('ALTER TABLE goals ADD COLUMN metric_label TEXT');
    }
    if (!goalCols.includes('metric_target')) {
      db.exec('ALTER TABLE goals ADD COLUMN metric_target INTEGER');
    }
    if (!goalCols.includes('metric_reached_at')) {
      db.exec('ALTER TABLE goals ADD COLUMN metric_reached_at TEXT');
    }
    db.exec('CREATE INDEX IF NOT EXISTS idx_goals_workspace ON goals(workspace_id)');
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_goals_misc
      ON goals(workspace_id) WHERE is_misc = 1`);

    const itemCols = addWorkspaceColumn('action_items');
    if (!itemCols.includes('kind')) {
      db.exec('ALTER TABLE action_items ADD COLUMN kind TEXT');
    }
    const scheduleCols = db.prepare('PRAGMA table_info(report_schedules)').all().map((c) => c.name);
    if (!scheduleCols.includes('enabled_at')) {
      db.exec('ALTER TABLE report_schedules ADD COLUMN enabled_at TEXT');
    }
    if (!itemCols.includes('answered_by')) {
      db.exec('ALTER TABLE action_items ADD COLUMN answered_by TEXT');
    }
    if (!itemCols.includes('attachments')) {
      db.exec("ALTER TABLE action_items ADD COLUMN attachments TEXT NOT NULL DEFAULT '[]'");
    }
    if (!itemCols.includes('assignee_user_id')) {
      db.exec('ALTER TABLE action_items ADD COLUMN assignee_user_id TEXT');
    }
    db.exec('CREATE INDEX IF NOT EXISTS idx_action_items_assignee ON action_items(assignee_user_id, status)');
    db.exec(`
      CREATE TABLE IF NOT EXISTS migrations (
        id TEXT PRIMARY KEY,
        workspace_id TEXT,
        applied_at TEXT,
        detail TEXT
      );
    `);
    db.exec(`
      CREATE TABLE IF NOT EXISTS attachments (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        action_item_id TEXT NOT NULL,
        object TEXT NOT NULL,
        content_type TEXT NOT NULL,
        size INTEGER NOT NULL,
        alt TEXT,
        width INTEGER,
        height INTEGER,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_attachments_workspace ON attachments(workspace_id);
      CREATE INDEX IF NOT EXISTS idx_attachments_item ON attachments(action_item_id);
    `);
    db.exec('CREATE INDEX IF NOT EXISTS idx_action_items_workspace ON action_items(workspace_id)');
    // Legacy single-tenant DBs have a global unique dedupe index; scope it per workspace.
    const dedupeIdx = db.prepare(
      "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_action_items_dedupe'"
    ).get();
    if (dedupeIdx && !String(dedupeIdx.sql || '').includes('workspace_id')) {
      db.exec('DROP INDEX idx_action_items_dedupe');
    }
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_action_items_dedupe
      ON action_items(workspace_id, dedupe_key) WHERE dedupe_key IS NOT NULL`);

    addWorkspaceColumn('task_events');
    addWorkspaceColumn('goal_events');
    const hbCols = addWorkspaceColumn('heartbeats');
    if (!hbCols.includes('pulled_forward')) {
      db.exec('ALTER TABLE heartbeats ADD COLUMN pulled_forward INTEGER NOT NULL DEFAULT 0');
    }
    db.exec('CREATE INDEX IF NOT EXISTS idx_task_events_workspace ON task_events(workspace_id)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_goal_events_workspace ON goal_events(workspace_id)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_heartbeats_workspace ON heartbeats(workspace_id)');
    db.exec(`
      UPDATE action_items
      SET kind = CASE
        WHEN options IS NOT NULL AND TRIM(options) NOT IN ('', '[]') THEN 'decision'
        ELSE 'info'
      END
      WHERE kind IS NULL
    `);

    db.prepare('UPDATE tasks SET state = ? WHERE state = ?')
      .run('blocked_on_owner', LEGACY_BLOCKED_STATE);
    db.prepare(
      'UPDATE task_events SET data = REPLACE(data, ?, ?) WHERE data LIKE ?'
    ).run(LEGACY_BLOCKED_STATE, 'blocked_on_owner', `%${LEGACY_BLOCKED_STATE}%`);

    // Invite expiry + audit trail + OIDC browser binding (2026-12 security hardening).
    const inviteCols = db.prepare('PRAGMA table_info(invites)').all().map((c) => c.name);
    if (!inviteCols.includes('expires_at')) {
      db.exec('ALTER TABLE invites ADD COLUMN expires_at TEXT');
    }
    if (!inviteCols.includes('expired_at')) {
      db.exec('ALTER TABLE invites ADD COLUMN expired_at TEXT');
    }
    // Backfill expiry for legacy pending invites (fail closed if created_at is unusable).
    const legacyInvites = db.prepare(
      `SELECT id, created_at FROM invites
       WHERE expires_at IS NULL AND accepted_at IS NULL AND revoked_at IS NULL`
    ).all();
    const setExpires = db.prepare('UPDATE invites SET expires_at = ? WHERE id = ?');
    for (const row of legacyInvites) {
      const created = Date.parse(row.created_at);
      const base = Number.isFinite(created) ? created : Date.now();
      setExpires.run(new Date(base + INVITE_TTL_MS).toISOString(), row.id);
    }
    // Pending uniqueness now ignores expired invites.
    db.exec('DROP INDEX IF EXISTS idx_invites_pending');
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_invites_pending
      ON invites(workspace_id, email)
      WHERE accepted_at IS NULL AND revoked_at IS NULL AND expired_at IS NULL`);

    const oidcCols = db.prepare('PRAGMA table_info(oidc_states)').all().map((c) => c.name);
    if (!oidcCols.includes('binding_hash')) {
      db.exec('ALTER TABLE oidc_states ADD COLUMN binding_hash TEXT');
    }
    const apiKeyCols = db.prepare('PRAGMA table_info(api_keys)').all().map((c) => c.name);
    if (!apiKeyCols.includes('scopes')) {
      db.exec('ALTER TABLE api_keys ADD COLUMN scopes TEXT');
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS audit_events (
        id TEXT PRIMARY KEY,
        workspace_id TEXT,
        actor TEXT,
        action TEXT NOT NULL,
        target TEXT,
        ip TEXT,
        request_id TEXT,
        metadata TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_audit_events_workspace ON audit_events(workspace_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_audit_events_created ON audit_events(created_at);
    `);
    db.exec(`
      CREATE TABLE IF NOT EXISTS pull_forward_runs (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL DEFAULT 'ws_default',
        run_id TEXT NOT NULL,
        mode_goal_id TEXT,
        "trigger" TEXT NOT NULL,
        agent TEXT,
        mode TEXT NOT NULL DEFAULT 'auto',
        started_at TEXT NOT NULL,
        ended_at TEXT,
        tasks_scanned INTEGER NOT NULL DEFAULT 0,
        eligible_count INTEGER NOT NULL DEFAULT 0,
        moved TEXT NOT NULL DEFAULT '[]',
        skipped TEXT NOT NULL DEFAULT '{}',
        deferred_cap TEXT NOT NULL DEFAULT '[]',
        errors TEXT NOT NULL DEFAULT '[]',
        late_by_minutes INTEGER NOT NULL DEFAULT 0,
        eligible TEXT NOT NULL DEFAULT '[]',
        skipped_tasks TEXT NOT NULL DEFAULT '[]',
        goal_reports TEXT NOT NULL DEFAULT '[]',
        vetoes TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_pull_forward_runs_run
        ON pull_forward_runs(workspace_id, run_id);
      CREATE INDEX IF NOT EXISTS idx_pull_forward_runs_started
        ON pull_forward_runs(workspace_id, started_at DESC);
    `);
    const pfRunCols = db.prepare('PRAGMA table_info(pull_forward_runs)').all().map((c) => c.name);
    if (!pfRunCols.includes('mode_goal_id')) {
      db.exec('ALTER TABLE pull_forward_runs ADD COLUMN mode_goal_id TEXT');
    }

    // Every workspace has exactly one Misc goal (idempotent backfill for existing data).
    const existingWorkspaces = db.prepare('SELECT id FROM workspaces').all();
    for (const ws of existingWorkspaces) ensureMiscGoalRow(ws.id);

    // Human task-owner backfill (spec v0 §5). Idempotent per workspace via the
    // migrations marker; safe to run on every store open.
    for (const ws of existingWorkspaces) backfillTaskOwnersForWorkspace(ws.id);
  }

  runMigrations();

  // --- task owner / action item assignee backfill (spec v0 §5) --------------

  function backfillTaskOwnersForWorkspace(wid, { actor = 'system:backfill', now = nowIso(), dryRun = false } = {}) {
    const base = {
      workspace_id: wid,
      applied: false,
      reason: null,
      tasks_assigned: 0,
      action_items_assigned: 0,
    };
    const markerId = `task_owner_backfill_v1:${wid}`;
    if (db.prepare('SELECT id FROM migrations WHERE id = ?').get(markerId)) {
      return { ...base, reason: 'already_applied' };
    }
    const members = db.prepare('SELECT * FROM workspace_members WHERE workspace_id = ?').all(wid);
    if (members.length !== 1) {
      const reason = members.length === 0 ? 'no_members' : 'multi_member';
      if (!dryRun) {
        db.prepare(
          'INSERT OR IGNORE INTO migrations (id, workspace_id, applied_at, detail) VALUES (?, ?, ?, ?)'
        ).run(markerId, wid, now, JSON.stringify({ actor, reason, members: members.length }));
      }
      return { ...base, reason };
    }

    const sole = members[0];
    const owners = members.filter((m) => String(m.role || '').toLowerCase() === 'owner');
    const soleOwnerId = owners.length === 1 ? owners[0].user_id : null;

    const taskRows = db.prepare('SELECT * FROM tasks WHERE workspace_id = ?').all(wid);
    const taskOwner = new Map();
    const taskUpdates = [];
    for (const t of taskRows) {
      let owner = t.owner_user_id || null;
      if (!owner && !t.locked && !t.recurring && !t.system_key) {
        owner = sole.user_id;
        taskUpdates.push({ id: t.id, owner_user_id: owner });
      }
      taskOwner.set(t.id, owner);
    }

    const itemRows = db.prepare(
      `SELECT * FROM action_items WHERE workspace_id = ? AND status IN ('open', 'deferred')`
    ).all(wid);
    const itemUpdates = [];
    for (const it of itemRows) {
      if (it.assignee_user_id) continue;
      const fromTask = taskOwner.get(it.task_id);
      const assignee = fromTask && fromTask === sole.user_id ? fromTask : soleOwnerId;
      if (assignee) itemUpdates.push({ id: it.id, task_id: it.task_id, assignee_user_id: assignee });
    }

    if (dryRun) {
      return {
        ...base,
        reason: 'dry_run',
        tasks_assigned: taskUpdates.length,
        action_items_assigned: itemUpdates.length,
      };
    }

    db.exec('BEGIN IMMEDIATE');
    try {
      if (db.prepare('SELECT id FROM migrations WHERE id = ?').get(markerId)) {
        db.exec('ROLLBACK');
        return { ...base, reason: 'already_applied' };
      }
      db.prepare(
        'INSERT INTO migrations (id, workspace_id, applied_at, detail) VALUES (?, ?, ?, ?)'
      ).run(markerId, wid, now, JSON.stringify({
        actor,
        tasks_assigned: taskUpdates.length,
        action_items_assigned: itemUpdates.length,
      }));
      const updateTask = db.prepare(
        'UPDATE tasks SET owner_user_id = ? WHERE id = ? AND workspace_id = ?'
      );
      const insertEvent = db.prepare(
        `INSERT INTO task_events (workspace_id, task_id, action_item_id, type, actor, data, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      );
      for (const u of taskUpdates) {
        updateTask.run(u.owner_user_id, u.id, wid);
        insertEvent.run(
          wid, u.id, null, 'task_owner_backfilled', actor,
          JSON.stringify({ old_user_id: null, new_user_id: u.owner_user_id, reason: 'single_member' }),
          now
        );
      }
      const updateItem = db.prepare(
        'UPDATE action_items SET assignee_user_id = ? WHERE id = ? AND workspace_id = ?'
      );
      for (const u of itemUpdates) {
        updateItem.run(u.assignee_user_id, u.id, wid);
        insertEvent.run(
          wid, u.task_id, u.id, 'action_item_assigned', actor,
          JSON.stringify({ old_user_id: null, new_user_id: u.assignee_user_id, reason: 'backfill' }),
          now
        );
      }
      db.exec('COMMIT');
      return {
        ...base,
        applied: true,
        reason: 'applied',
        tasks_assigned: taskUpdates.length,
        action_items_assigned: itemUpdates.length,
      };
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  function backfillTaskOwners({ workspaceId = null, actor = 'system:backfill', now = nowIso(), dryRun = false } = {}) {
    const rows = workspaceId
      ? db.prepare('SELECT id FROM workspaces WHERE id = ?').all(workspaceId)
      : db.prepare('SELECT id FROM workspaces').all();
    const workspaces = rows.map((w) => backfillTaskOwnersForWorkspace(w.id, { actor, now, dryRun }));
    return {
      workspaces,
      tasks_assigned: workspaces.reduce((n, r) => n + r.tasks_assigned, 0),
      action_items_assigned: workspaces.reduce((n, r) => n + r.action_items_assigned, 0),
    };
  }

  // Idempotent and race-safe: deterministic id plus the partial unique index
  // (workspace_id) WHERE is_misc = 1 guarantee one Misc goal per workspace.
  function ensureMiscGoalRow(workspaceId, now = nowIso()) {
    const existing = db.prepare(
      'SELECT * FROM goals WHERE workspace_id = ? AND is_misc = 1'
    ).get(workspaceId);
    if (existing) return existing;
    const id = miscGoalId(workspaceId);
    const byId = db.prepare(
      'SELECT * FROM goals WHERE id = ? AND workspace_id = ?'
    ).get(id, workspaceId);
    if (byId) return byId;
    try {
      db.prepare(
        `INSERT INTO goals (
           id, workspace_id, title, outcome, is_misc, state, created_at, updated_at
         ) VALUES (?, ?, ?, ?, 1, 'active', ?, ?)`
      ).run(id, workspaceId, MISC_GOAL_TITLE, MISC_GOAL_OUTCOME, now, now);
      db.prepare(
        `INSERT INTO goal_events (workspace_id, goal_id, type, actor, data, created_at)
         VALUES (?, ?, 'goal_created', 'system', ?, ?)`
      ).run(workspaceId, id, JSON.stringify({ title: MISC_GOAL_TITLE, state: 'active' }), now);
      return db.prepare('SELECT * FROM goals WHERE id = ? AND workspace_id = ?').get(id, workspaceId);
    } catch (err) {
      const row = db.prepare(
        'SELECT * FROM goals WHERE workspace_id = ? AND is_misc = 1'
      ).get(workspaceId);
      if (row) return row;
      throw err;
    }
  }

  // --- workspace-scoped tenant handle ----------------------------------------

  // --- external workspace metric helpers ----------------------------------
  function workspaceOwnerRows(workspaceId) {
    return db.prepare(
      `SELECT m.user_id AS user_id, u.email AS email
       FROM workspace_members m
       LEFT JOIN users u ON u.id = m.user_id
       WHERE m.workspace_id = ? AND m.role = 'owner'
       ORDER BY m.created_at ASC, m.user_id ASC`
    ).all(workspaceId).map((r) => ({ user_id: r.user_id, email: r.email ?? null }));
  }

  function setWorkspaceOwners(workspaceId, owners, now) {
    const list = Array.isArray(owners) ? owners : [];
    const ids = list.map((o) => o.user_id).filter(Boolean);
    const emails = list.map((o) => (o.email ? String(o.email).toLowerCase() : null));
    db.prepare(
      `UPDATE workspaces
       SET owner_user_id = ?, owner_user_ids = ?, owner_emails = ?, owner_backfilled_at = ?
       WHERE id = ?`
    ).run(
      ids[0] ?? null,
      JSON.stringify(ids),
      JSON.stringify(emails),
      now,
      workspaceId,
    );
  }

  function syncWorkspaceOwners(workspaceId, now = nowIso()) {
    setWorkspaceOwners(workspaceId, workspaceOwnerRows(workspaceId), now);
  }

  function backfillWorkspaceOwners({ now = nowIso() } = {}) {
    const rows = db.prepare('SELECT id FROM workspaces WHERE owner_backfilled_at IS NULL').all();
    for (const row of rows) syncWorkspaceOwners(row.id, now);
    return { backfilled: rows.length };
  }

  // External-workspaces root metric uses the root_metrics table (same row landing v3 reads as
  // root metrics/external_workspaces) so the two features coexist without a table-name clash.
  function readMetricDoc() {
    const row = db.prepare('SELECT data FROM root_metrics WHERE metric_key = ?').get(EXTERNAL_WORKSPACES_METRIC_KEY);
    if (!row) return null;
    try { return JSON.parse(row.data); } catch { return null; }
  }

  function writeMetricDoc(doc) {
    db.prepare(
      `INSERT INTO root_metrics (metric_key, data) VALUES (?, ?)
       ON CONFLICT(metric_key) DO UPDATE SET data = excluded.data`
    ).run(EXTERNAL_WORKSPACES_METRIC_KEY, JSON.stringify(doc));
  }

  function refreshExternalWorkspacesMetric({ now = nowIso() } = {}) {
    backfillWorkspaceOwners({ now });
    const wsRows = db.prepare(
      `SELECT id, archived_at, purging_at, owner_user_id, owner_user_ids, owner_emails, owner_backfilled_at
       FROM workspaces`
    ).all();
    const emailStmt = db.prepare('SELECT email FROM users WHERE id = ?');
    const entries = wsRows.map((row) => {
      let owners = parseOwnerArrays(row);
      if (owners.length === 0 && row.owner_backfilled_at === null) {
        owners = workspaceOwnerRows(row.id);
      }
      owners = owners.map((o) => ({
        user_id: o.user_id,
        email: o.email ?? (o.user_id ? (emailStmt.get(o.user_id)?.email ?? null) : null),
      }));
      return { id: row.id, live: workspaceIsLive(row), owners };
    });
    const metric = computeExternalWorkspacesMetric(entries, { now });
    writeMetricDoc({ ...metric, stale: false });
    return metric;
  }

  function getExternalWorkspacesMetric({ now = nowIso(), staleMs = EXTERNAL_WORKSPACES_STALE_MS } = {}) {
    const doc = readMetricDoc();
    if (!doc || metricIsStale(doc, { nowMs: Date.parse(now), staleMs })) {
      return refreshExternalWorkspacesMetric({ now });
    }
    return metricFields(doc);
  }

  function markExternalWorkspacesMetricStale({ now = nowIso() } = {}) {
    const doc = readMetricDoc();
    if (!doc) return { stale: true };
    writeMetricDoc({ ...doc, stale: true });
    return { stale: true };
  }

  // --- activity events (active-user metric) -------------------------------
  function activityRowOut(row) {
    return {
      user_id: row.user_id,
      workspace_id: row.workspace_id ?? null,
      product: row.product,
      action: row.action,
      ts: row.ts,
      day: row.day,
    };
  }

  function recordActivityEvents(events) {
    const validated = validateActivityBatch(events);
    db.exec('BEGIN IMMEDIATE');
    try {
      const stmt = db.prepare(
        `INSERT INTO activity_events (user_id, workspace_id, product, action, ts, day)
         VALUES (?, ?, ?, ?, ?, ?)`
      );
      for (const event of validated) {
        stmt.run(
          event.user_id,
          event.workspace_id,
          event.product,
          event.action,
          event.ts,
          event.day
        );
      }
      db.exec('COMMIT');
      return { accepted: validated.length };
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  function recordActivityEvent(event) {
    return recordActivityEvents([validateActivityEvent(event)]);
  }

  function listActivityEvents({ since = null } = {}) {
    const rows = since
      ? db.prepare(
        `SELECT user_id, workspace_id, product, action, ts, day
         FROM activity_events WHERE ts >= ? ORDER BY ts ASC, user_id ASC`
      ).all(since)
      : db.prepare(
        `SELECT user_id, workspace_id, product, action, ts, day
         FROM activity_events ORDER BY ts ASC, user_id ASC`
      ).all();
    return rows.map(activityRowOut);
  }

  function getActiveUsersMetric({ days = 30, now = nowIso() } = {}) {
    const win = activityWindow({ days, now });
    const rows = db.prepare(
      `SELECT user_id, workspace_id, product, action, ts, day
       FROM activity_events
       WHERE ts >= ? AND ts <= ?
       ORDER BY ts ASC`
    ).all(win.windowStart, win.nowIso);
    return computeActiveUsersMetric(rows, { days: win.days, now: win.nowIso });
  }

  function makeWorkspace(wid) {
  function logEvent({ taskId = null, actionItemId = null, type, actor = 'api', data = null, at = null }) {
    db.prepare(
      `INSERT INTO task_events (workspace_id, task_id, action_item_id, type, actor, data, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(wid, taskId, actionItemId, type, actor, data === null || data === undefined ? null : JSON.stringify(normalizeUndefined(data)), at || nowIso());
  }

  function logGoalEvent({ goalId, type, actor = 'api', data = null, at = null }) {
    db.prepare(
      `INSERT INTO goal_events (workspace_id, goal_id, type, actor, data, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).run(wid, goalId, type, actor, data === null || data === undefined ? null : JSON.stringify(normalizeUndefined(data)), at || nowIso());
  }

  function getTaskRow(id) {
    return db.prepare('SELECT * FROM tasks WHERE id = ? AND workspace_id = ?').get(id, wid);
  }

  function getGoalRow(id) {
    return db.prepare('SELECT * FROM goals WHERE id = ? AND workspace_id = ?').get(id, wid);
  }

  function getActionItemRow(id) {
    return db.prepare('SELECT * FROM action_items WHERE id = ? AND workspace_id = ?').get(id, wid);
  }

  function getActionItemByDedupeKey(dedupeKey) {
    if (!dedupeKey) return null;
    return db.prepare(
      'SELECT * FROM action_items WHERE workspace_id = ? AND dedupe_key = ?'
    ).get(wid, dedupeKey) || null;
  }

  // Moves a closed (or just-dropped) item off the live dedupe key so a later escalation can
  // own the key again. SQLite has no separate lock document.
  function releaseActionItemDedupeKey(id, newKey, { now = nowIso() } = {}) {
    db.prepare(
      'UPDATE action_items SET dedupe_key = ?, updated_at = ? WHERE id = ? AND workspace_id = ?'
    ).run(newKey, now, id, wid);
    return getActionItemRow(id);
  }

  function findOpenActionItem(taskId) {
    return db.prepare(
      `SELECT * FROM action_items WHERE task_id = ? AND workspace_id = ? AND status IN ('open', 'deferred')
       ORDER BY created_at ASC, id ASC LIMIT 1`
    ).get(taskId, wid);
  }

  function getLatestHeartbeatRow() {
    return db.prepare('SELECT * FROM heartbeats WHERE workspace_id = ? ORDER BY ran_at DESC, id DESC LIMIT 1').get(wid);
  }

  function goalCounts(goalId) {
    reopenExpiredDeferred();
    const tc = db.prepare(
      `SELECT
         COUNT(*) AS tasks_total,
         COUNT(CASE WHEN state = 'done' THEN 1 END) AS tasks_done,
         COUNT(CASE WHEN state IN ('blocked_on_owner', 'scheduled', 'waiting_on_condition') THEN 1 END) AS tasks_in_progress,
         COUNT(CASE WHEN state = 'dropped' THEN 1 END) AS tasks_dropped,
         COUNT(CASE WHEN state = 'blocked_on_owner' THEN 1 END) AS blocked_on_owner
       FROM tasks WHERE goal_id = ? AND workspace_id = ?`
    ).get(goalId, wid);
    const ic = db.prepare(
      `SELECT
         COUNT(CASE WHEN ai.status = 'open' THEN 1 END) AS items_open,
         COUNT(CASE WHEN ai.status = 'deferred' THEN 1 END) AS items_deferred,
         COUNT(CASE WHEN ai.status = 'answered' THEN 1 END) AS items_answered,
         COUNT(CASE WHEN ai.status = 'dropped' THEN 1 END) AS items_dropped
       FROM action_items ai
       JOIN tasks t ON t.id = ai.task_id AND t.workspace_id = ai.workspace_id
       WHERE t.goal_id = ? AND t.workspace_id = ?`
    ).get(goalId, wid);
    const n = (v) => Number(v || 0);
    const tasksDone = n(tc.tasks_done);
    const tasksInProgress = n(tc.tasks_in_progress);
    const tasksDropped = n(tc.tasks_dropped);
    const itemsAnswered = n(ic.items_answered);
    const itemsDropped = n(ic.items_dropped);
    return {
      tasks_total: n(tc.tasks_total),
      tasks_done: tasksDone,
      tasks_in_progress: tasksInProgress,
      tasks_dropped: tasksDropped,
      blocked_on_owner: n(tc.blocked_on_owner),
      closed_tasks: tasksDone + tasksDropped,
      items_open: n(ic.items_open),
      items_deferred: n(ic.items_deferred),
      items_answered: itemsAnswered,
      items_dropped: itemsDropped,
      closed_items: itemsAnswered + itemsDropped,
      tasks_open: tasksInProgress,
    };
  }

  function goalBlockedItems(goalId) {
    reopenExpiredDeferred();
    const nowMs = Date.parse(nowIso());
    const rows = db.prepare(
      `SELECT ai.*, t.title AS task_title, p.title AS parent_title
       FROM action_items ai
       JOIN tasks t ON t.id = ai.task_id AND t.workspace_id = ai.workspace_id
       LEFT JOIN tasks p ON p.id = t.parent_id AND p.workspace_id = t.workspace_id
       WHERE t.goal_id = ? AND t.workspace_id = ? AND ai.status = 'open'
       ORDER BY COALESCE(ai.needs_by, '9999') ASC, ai.created_at ASC`
    ).all(goalId, wid);
    return rows.map((r) => ({
      ...actionItemOut(r),
      task_title: r.task_title,
      parent_title: r.parent_title ?? null,
      overdue: Boolean(r.needs_by && Date.parse(r.needs_by) < nowMs),
    }));
  }

  function goalClosedItems(goalId) {
    reopenExpiredDeferred();
    const rows = db.prepare(
      `SELECT ai.*, t.title AS task_title
       FROM action_items ai
       JOIN tasks t ON t.id = ai.task_id AND t.workspace_id = ai.workspace_id
       WHERE t.goal_id = ? AND t.workspace_id = ? AND ai.status IN ('answered', 'dropped')
       ORDER BY COALESCE(ai.updated_at, ai.created_at) DESC, ai.created_at DESC
       LIMIT 20`
    ).all(goalId, wid);
    return rows.map((r) => ({
      ...actionItemOut(r),
      task_title: r.task_title,
    }));
  }

  function goalInlineItems(goalId) {
    reopenExpiredDeferred();
    const rows = db.prepare(
      `SELECT ai.*, t.title AS task_title
       FROM action_items ai
       JOIN tasks t ON t.id = ai.task_id AND t.workspace_id = ai.workspace_id
       WHERE t.goal_id = ? AND t.workspace_id = ? AND ai.status IN ('open', 'deferred')
       ORDER BY ai.created_at ASC`
    ).all(goalId, wid);
    return rows.map((r) => ({
      ...actionItemOut(r),
      task_title: r.task_title,
    }));
  }

  function derivedNextSteps(goalId) {
    const rows = db.prepare(
      `SELECT t.*,
              ai.headline AS item_headline,
              ai.needs_by AS item_needs_by
       FROM tasks t
       LEFT JOIN action_items ai
         ON ai.task_id = t.id AND ai.workspace_id = t.workspace_id AND ai.status IN ('open', 'deferred')
       WHERE t.goal_id = ? AND t.workspace_id = ?
         AND t.state IN ('blocked_on_owner', 'scheduled', 'waiting_on_condition')
         AND (t.state = 'blocked_on_owner' OR NOT EXISTS (
           SELECT 1 FROM tasks c WHERE c.parent_id = t.id AND c.workspace_id = t.workspace_id
         ))
       ORDER BY CASE WHEN t.state = 'blocked_on_owner' THEN 0 ELSE 1 END,
         CASE WHEN t.next_check_at IS NULL THEN 1 ELSE 0 END,
         t.next_check_at ASC,
         t.created_at ASC
       LIMIT 2`
    ).all(goalId, wid);
    if (rows.length === 0) return null;
    return derivedNextStepsText(rows);
  }

  function reopenExpiredDeferred() {
    const now = nowIso();
    const rows = db.prepare(
      `SELECT * FROM action_items
       WHERE workspace_id = ? AND status = 'deferred' AND deferred_until IS NOT NULL AND deferred_until <= ?`
    ).all(wid, now);
    for (const row of rows) {
      db.prepare(
        `UPDATE action_items SET status = 'open', deferred_until = NULL, updated_at = ? WHERE id = ? AND workspace_id = ?`
      ).run(now, row.id, wid);
      logEvent({
        taskId: row.task_id,
        actionItemId: row.id,
        type: 'action_item_reopened',
        actor: 'service',
        data: { deferred_until: row.deferred_until },
        at: now,
      });
    }
  }

  function queueRows({ project = null, filter = 'all' } = {}) {
    reopenExpiredDeferred();
    const now = nowIso();
    const nowMs = Date.parse(now);
    let rows = db.prepare(
      `SELECT ai.*,
              t.title AS task_title,
              t.project AS project,
              t.parent_id AS parent_id,
              t.owner_agent AS owner_agent,
              t.state AS task_state
       FROM action_items ai
       JOIN tasks t ON t.id = ai.task_id AND t.workspace_id = ai.workspace_id
       WHERE ai.status = 'open' AND t.state = 'blocked_on_owner'
         AND ai.workspace_id = ? AND t.workspace_id = ?`
    ).all(wid, wid);

    if (project) rows = rows.filter((r) => r.project === project);

    if (filter === 'overdue') {
      rows = rows.filter((r) => r.needs_by && Date.parse(r.needs_by) < nowMs);
    } else if (filter === 'today') {
      const start = new Date(now);
      start.setUTCHours(0, 0, 0, 0);
      const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);
      rows = rows.filter((r) => {
        if (!r.needs_by) return false;
        const t = Date.parse(r.needs_by);
        return t >= start.getTime() && t < end.getTime();
      });
    }

    rows.sort((a, b) => {
      const aOver = a.needs_by && Date.parse(a.needs_by) < nowMs ? 0 : 1;
      const bOver = b.needs_by && Date.parse(b.needs_by) < nowMs ? 0 : 1;
      if (aOver !== bOver) return aOver - bOver;
      const aHas = a.needs_by ? 0 : 1;
      const bHas = b.needs_by ? 0 : 1;
      if (aHas !== bHas) return aHas - bHas;
      if (a.needs_by && b.needs_by && a.needs_by !== b.needs_by) {
        return a.needs_by < b.needs_by ? -1 : 1;
      }
      return a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0;
    });

    return rows.map((r) => ({
      ...actionItemOut(r),
      task_title: r.task_title,
      project: r.project,
      parent_id: r.parent_id ?? null,
      owner_agent: r.owner_agent,
      task_state: r.task_state,
      overdue: Boolean(r.needs_by && Date.parse(r.needs_by) < nowMs),
      time_left_seconds: r.needs_by
        ? Math.floor((Date.parse(r.needs_by) - nowMs) / 1000)
        : null,
    }));
  }

  function heartbeatStatus({ includeDue = true, now = new Date() } = {}) {
    let due = null;
    if (includeDue) {
      const taskRows = db.prepare('SELECT * FROM tasks WHERE workspace_id = ?').all(wid);
      const goalRows = db.prepare('SELECT * FROM goals WHERE workspace_id = ?').all(wid);
      due = {
        due_tasks: selectDueTasks(taskRows, now).map((row) => taskOut(row)),
        due_goals: selectDueStandingGoals(goalRows, now).map((row) => goalOut(row)),
      };
    }
    return heartbeatStatusFromRow(getLatestHeartbeatRow(), staleAfterMinutes, Date.now(), due);
  }

  function healthCounts() {
    // Mode goals and system tasks (e.g. the nightly standing task) are control objects and
    // never count toward workspace totals, on-time rate, or weekly goal counts.
    const taskRows = db.prepare(
      `SELECT state, COUNT(*) AS n FROM tasks t
       WHERE t.workspace_id = ?
         AND COALESCE(t.locked, 0) = 0
         AND COALESCE(t.recurring, 0) = 0
         AND t.system_key IS NULL
         AND (t.goal_id IS NULL OR t.goal_id NOT IN (
           SELECT id FROM goals WHERE workspace_id = ? AND kind = 'mode'
         ))
       GROUP BY state`
    ).all(wid, wid);
    const byState = Object.fromEntries(STATES.map((s) => [s, 0]));
    let totalTasks = 0;
    for (const r of taskRows) {
      byState[r.state] = r.n;
      totalTasks += r.n;
    }
    const openItems = db.prepare(
      `SELECT COUNT(*) AS n FROM action_items WHERE workspace_id = ? AND status IN ('open', 'deferred')`
    ).get(wid).n;
    const queue = queueRows({ filter: 'all' });
    const goalRows = db.prepare(
      `SELECT state, COUNT(*) AS n FROM goals
       WHERE workspace_id = ? AND COALESCE(kind, '') <> 'mode'
       GROUP BY state`
    ).all(wid);
    const goalsByState = Object.fromEntries(GOAL_STATES.map((s) => [s, 0]));
    let totalGoals = 0;
    for (const r of goalRows) {
      goalsByState[r.state] = r.n;
      totalGoals += r.n;
    }
    return {
      tasks: totalTasks,
      by_state: byState,
      goals: totalGoals,
      goals_by_state: goalsByState,
      open_action_items: openItems,
      queue: queue.length,
    };
  }

  // --- goals ---------------------------------------------------------------

  function listGoals({ activeOnly = false } = {}) {
    if (activeOnly) {
      return db.prepare(
        `SELECT * FROM goals WHERE workspace_id = ? AND state = 'active'
         ORDER BY CASE WHEN kind = 'mode' THEN 0 WHEN is_misc = 1 THEN 2 ELSE 1 END,
         CASE priority WHEN 'high' THEN 0 WHEN 'medium' THEN 1 WHEN 'low' THEN 2 ELSE 1 END ASC,
         CASE WHEN target_date IS NULL OR target_date = '' THEN 1 ELSE 0 END,
         target_date ASC,
         created_at ASC`
      ).all(wid);
    }
    return db.prepare(
      `SELECT * FROM goals WHERE workspace_id = ?
       ORDER BY CASE WHEN kind = 'mode' THEN 0 WHEN is_misc = 1 THEN 2 ELSE 1 END,
       CASE priority WHEN 'high' THEN 0 WHEN 'medium' THEN 1 WHEN 'low' THEN 2 ELSE 1 END ASC,
       CASE WHEN target_date IS NULL OR target_date = '' THEN 1 ELSE 0 END,
       target_date ASC,
       created_at ASC`
    ).all(wid);
  }

  function createGoal({
    id, title, outcome, status_note, next_steps, context_ref = null, is_misc = false, state,
    owner_agent, target_date, kind = 'dated', condition = null, cadence_days = null,
    last_checked_at = null, last_result = null, last_check_note = null,
    metric_key = null, metric_label = null, metric_target = null, metric_reached_at = null,
    priority = DEFAULT_PRIORITY, actor, now,
  }) {
    db.prepare(
      `INSERT INTO goals (
         id, workspace_id, title, outcome, status_note, next_steps, context_ref, is_misc, state,
         owner_agent, target_date, kind, condition, cadence_days, last_checked_at, last_result,
         last_check_note, system_key, locked, created_by, priority,
         metric_key, metric_label, metric_target, metric_reached_at, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id, wid, title, outcome, status_note, next_steps, context_ref, is_misc ? 1 : 0, state,
      owner_agent, target_date, kind, condition, cadence_days, last_checked_at, last_result,
      last_check_note, null, 0, actor ?? null, priority,
      metric_key, metric_label, metric_target, metric_reached_at, now, now
    );
    logGoalEvent({
      goalId: id,
      type: 'goal_created',
      actor,
      data: { title, state },
      at: now,
    });
    return getGoalRow(id);
  }

  function ensureMiscGoal({ now = nowIso() } = {}) {
    return ensureMiscGoalRow(wid, now);
  }

  // One-call Misc ask: task created directly in blocked_on_owner with its open item,
  // atomically. A repeat dedupe_key returns the existing item and creates no task.
  function createTaskWithActionItem({ taskId, itemId, taskFields, itemFields, actor, now }) {
    const dedupeKey = itemFields.dedupeKey ?? null;
    if (dedupeKey) {
      const existing = db.prepare(
        'SELECT * FROM action_items WHERE workspace_id = ? AND dedupe_key = ?'
      ).get(wid, dedupeKey);
      if (existing) {
        return {
          status: 200,
          deduped: true,
          action_item: existing,
          task: getTaskRow(existing.task_id),
        };
      }
    }
    db.exec('BEGIN IMMEDIATE');
    try {
      const goalId = taskFields.goal_id ?? null;
      if (goalId !== null && !getGoalRow(goalId)) {
        throw new HttpError(400, `Unknown goal_id: ${goalId}`);
      }
      db.prepare(
        `INSERT INTO tasks (
           id, workspace_id, title, outcome, acceptance, state, project, goal_id, parent_id, owner_agent, owner_user_id,
           priority, next_check_at, condition, timeout_at, needs_by, links,
           action_item_id, last_checked_at, completed_at, created_by, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, 'blocked_on_owner', ?, ?, NULL, ?, ?, ?, NULL, NULL, NULL, ?, ?, ?, NULL, NULL, ?, ?, ?)`
      ).run(
        taskId, wid, taskFields.title, taskFields.outcome ?? null, taskFields.acceptance ?? null,
        taskFields.project ?? null, goalId, taskFields.owner_agent ?? null, taskFields.owner_user_id ?? null,
        taskFields.priority ?? DEFAULT_PRIORITY, taskFields.needs_by ?? null,
        taskFields.links ?? '[]', itemId, taskFields.created_by ?? actor, now, now
      );
      db.prepare(
        `INSERT INTO action_items (
           id, workspace_id, task_id, headline, question, context, options, kind, recommendation,
           needs_by, if_missed, amount, links, dedupe_key, status,
           queue_task_id, source, assignee_user_id, created_by, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?)`
      ).run(
        itemId, wid, taskId, itemFields.headline, itemFields.question, itemFields.context ?? null,
        itemFields.options, itemFields.kind, itemFields.recommendation ?? null, itemFields.needs_by ?? null,
        itemFields.if_missed ?? null, itemFields.amount ?? null, itemFields.links ?? '[]',
        dedupeKey, itemFields.queue_task_id ?? null, itemFields.source ?? 'api',
        itemFields.assignee_user_id ?? null, actor, now, now
      );
      logEvent({
        taskId,
        type: 'task_created',
        actor,
        data: { state: 'blocked_on_owner', title: taskFields.title },
        at: now,
      });
      if (taskFields.owner_user_id) {
        logEvent({
          taskId,
          type: 'task_owner_set',
          actor: taskFields.owner_actor ?? actor,
          data: { old_user_id: null, new_user_id: taskFields.owner_user_id, reason: 'create' },
          at: now,
        });
      }
      logEvent({
        taskId,
        actionItemId: itemId,
        type: 'action_item_created',
        actor,
        data: { headline: itemFields.headline, kind: itemFields.kind, dedupe_key: dedupeKey },
        at: now,
      });
      if (itemFields.assignee_user_id) {
        logEvent({
          taskId,
          actionItemId: itemId,
          type: 'action_item_assigned',
          actor: itemFields.assign_actor ?? actor,
          data: { old_user_id: null, new_user_id: itemFields.assignee_user_id, reason: 'create' },
          at: now,
        });
      }
      db.exec('COMMIT');
      return {
        status: 201,
        deduped: false,
        action_item: getActionItemRow(itemId),
        task: getTaskRow(taskId),
      };
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      if (itemFields.dedupeKey && /UNIQUE/i.test(String(err && err.message))) {
        const existing = db.prepare(
          'SELECT * FROM action_items WHERE workspace_id = ? AND dedupe_key = ?'
        ).get(wid, itemFields.dedupeKey);
        if (existing) {
          return {
            status: 200,
            deduped: true,
            action_item: existing,
            task: getTaskRow(existing.task_id),
          };
        }
      }
      throw err;
    }
  }

  function patchGoal(id, { set, stateChange = null, actor, now, internal = false }) {
    const row = getGoalRow(id);
    if (!row) throw new HttpError(404, 'Goal not found');
    if (!internal && (row.locked || row.kind === PULL_FORWARD_MODE_GOAL_KIND)) {
      const keys = Object.keys(set || {});
      const onlyCardFields = keys.length > 0
        && keys.every((k) => PULL_FORWARD_GOAL_CARD_FIELDS.includes(k));
      if (!isModeGoalCardEditable(row) || !onlyCardFields) {
        throw new HttpError(409, 'Pull forward mode goal is locked', undefined, 'mode_goal_locked');
      }
    }
    const hadFields = Object.keys(set).length > 0;
    // metric_reached_at is set once on the first refresh where value >= target. Clearing
    // the binding (all three binding fields null) is the only way to clear the date.
    if (Object.prototype.hasOwnProperty.call(set, 'metric_reached_at')
        && row.metric_reached_at !== null && row.metric_reached_at !== undefined) {
      const clearingBinding = set.metric_key === null && set.metric_label === null
        && set.metric_target === null;
      if (set.metric_reached_at === null && !clearingBinding) {
        delete set.metric_reached_at;
      } else if (set.metric_reached_at !== null
          && set.metric_reached_at !== row.metric_reached_at) {
        delete set.metric_reached_at;
      }
    }
    const entries = Object.entries(set);
    const cols = entries.map(([k]) => k);
    const values = entries.map(([, v]) => v);
    if (entries.length === 0) {
      if (hadFields) return row;
      throw new HttpError(400, 'No updatable fields provided');
    }
    const allCols = [...cols, 'updated_at'];
    const allValues = [...values, now];
    db.prepare(`UPDATE goals SET ${allCols.map((c) => `${c} = ?`).join(', ')} WHERE id = ? AND workspace_id = ?`)
      .run(...allValues, id, wid);

    const otherChanged = cols.filter((c) => c !== 'state');
    if (stateChange) {
      logGoalEvent({
        goalId: id,
        type: 'goal_status_updated',
        actor,
        data: { from: row.state, to: stateChange.to },
        at: now,
      });
    }
    if (otherChanged.length > 0) {
      logGoalEvent({
        goalId: id,
        type: 'goal_updated',
        actor,
        data: { fields: otherChanged },
        at: now,
      });
    }
    return getGoalRow(id);
  }

  function getGoalEventRow(id) {
    return db.prepare('SELECT * FROM goal_events WHERE id = ? AND workspace_id = ?').get(id, wid);
  }

  function openStandingTaskForGoal(goal, title) {
    if (goal.broken_task_id) {
      const linked = getTaskRow(goal.broken_task_id);
      if (linked && !TERMINAL_STATES.has(linked.state)) return linked;
    }
    return db.prepare(
      `SELECT * FROM tasks
       WHERE workspace_id = ? AND goal_id = ? AND created_by = ? AND title = ?
         AND state NOT IN ('done', 'dropped')
       ORDER BY created_at ASC, id ASC LIMIT 1`
    ).get(wid, goal.id, STANDING_SYSTEM_ACTOR, title) || null;
  }

  function ensureBrokenGoalTaskAndItem(goal, { note, evidence, checkedAt, actor, now }) {
    const dedupeKey = standingBrokenDedupeKey(goal.id);
    const existingDedupe = db.prepare(
      'SELECT * FROM action_items WHERE workspace_id = ? AND dedupe_key = ?'
    ).get(wid, dedupeKey);
    const dedupeOpen = existingDedupe
      && (existingDedupe.status === 'open' || existingDedupe.status === 'deferred');
    let task = openStandingTaskForGoal(goal, standingBrokenTaskTitle(goal));
    if (dedupeOpen) {
      const dedupeTask = getTaskRow(existingDedupe.task_id);
      if (dedupeTask && !TERMINAL_STATES.has(dedupeTask.state)) task = dedupeTask;
    }

    if (!task) {
      const taskId = newId('tsk');
      task = createTask({
        id: taskId,
        fields: {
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
          links: JSON.stringify(evidence || []),
          last_checked_at: null,
          created_by: STANDING_SYSTEM_ACTOR,
          recurring: false,
          system_key: null,
          locked: false,
        },
        actor: STANDING_SYSTEM_ACTOR,
        now,
        internal: true,
      });
      const res = createActionItem(task.id, {
        id: newId('act'),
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
        dedupeKey,
        queue_task_id: null,
        source: 'standing-goal',
        actor: STANDING_SYSTEM_ACTOR,
        now,
      }, { now });
      return { task: getTaskRow(task.id), action_item: res.action_item };
    }

    const currentLinks = parseJson(task.links, []);
    const nextLinks = appendUniqueStrings(Array.isArray(currentLinks) ? currentLinks : [], evidence);
    if (nextLinks.length !== (Array.isArray(currentLinks) ? currentLinks.length : 0)) {
      db.prepare('UPDATE tasks SET links = ?, updated_at = ? WHERE id = ? AND workspace_id = ?')
        .run(JSON.stringify(nextLinks), now, task.id, wid);
    }
    logEvent({
      taskId: task.id,
      type: 'standing_goal_evidence',
      actor,
      data: { goal_id: goal.id, result: 'broken', checked_at: checkedAt, note, evidence },
      at: now,
    });

    let item = null;
    if (dedupeOpen) item = existingDedupe;
    if (!item) {
      const openItem = findOpenActionItem(task.id);
      if (openItem) item = openItem;
    }
    if (!item) {
      const res = createActionItem(task.id, {
        id: newId('act'),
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
        dedupeKey,
        queue_task_id: null,
        source: 'standing-goal',
        actor: STANDING_SYSTEM_ACTOR,
        now,
      }, { now });
      item = res.action_item;
    }
    return { task: getTaskRow(task.id), action_item: item };
  }

  function ensureCheckErrorEscalation(goal, { error, actor, now, consecutive }) {
    const dedupeKey = standingCheckErrorsDedupeKey(goal.id);
    const existing = db.prepare(
      'SELECT * FROM action_items WHERE workspace_id = ? AND dedupe_key = ?'
    ).get(wid, dedupeKey);
    if (existing && (existing.status === 'open' || existing.status === 'deferred')) {
      return { action_item: existing, task: getTaskRow(existing.task_id) };
    }
    const taskTitle = standingCheckErrorTaskTitle(goal);
    let task = db.prepare(
      `SELECT * FROM tasks
       WHERE workspace_id = ? AND goal_id = ? AND created_by = ? AND title = ?
         AND state NOT IN ('done', 'dropped')
       ORDER BY created_at ASC, id ASC LIMIT 1`
    ).get(wid, goal.id, STANDING_SYSTEM_ACTOR, taskTitle);
    if (!task) {
      task = createTask({
        id: newId('tsk'),
        fields: {
          title: taskTitle,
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
          links: '[]',
          last_checked_at: null,
          created_by: STANDING_SYSTEM_ACTOR,
          recurring: false,
          system_key: null,
          locked: false,
        },
        actor: STANDING_SYSTEM_ACTOR,
        now,
        internal: true,
      });
    }
    const res = createActionItem(task.id, {
      id: newId('act'),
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
      dedupeKey,
      queue_task_id: null,
      source: 'standing-goal',
      actor: STANDING_SYSTEM_ACTOR,
      now,
    }, { now });
    return { action_item: res.action_item, task: res.task };
  }

  // Record one standing-goal check: append the history entry, update the last_* cache,
  // clear any check-error state, and on `broken` ensure one linked fix task plus one
  // deduped action item. Callers (server) validate the payload first.
  function recordGoalCheck({ goalId, result, note, evidence, checkedAt, actor, now }) {
    const row = getGoalRow(goalId);
    if (!row) throw new HttpError(404, 'Goal not found');
    db.exec('BEGIN IMMEDIATE');
    try {
      let brokenTaskId = null;
      let brokenActionItemId = null;
      if (result === 'broken') {
        const ensured = ensureBrokenGoalTaskAndItem(row, { note, evidence, checkedAt, actor, now });
        brokenTaskId = ensured.task ? ensured.task.id : null;
        brokenActionItemId = ensured.action_item ? ensured.action_item.id : null;
      }
      const data = {
        result,
        note,
        evidence,
        checked_at: checkedAt,
        broken_task_id: brokenTaskId,
        broken_action_item_id: brokenActionItemId,
      };
      const inserted = db.prepare(
        `INSERT INTO goal_events (workspace_id, goal_id, type, actor, data, created_at)
         VALUES (?, ?, 'goal_checked', ?, ?, ?)`
      ).run(wid, goalId, actor, JSON.stringify(normalizeUndefined(data)), now);
      // The last_* cache is the newest check by checked_at (same order the UI shows),
      // so a backdated checked_at never becomes the cached result ahead of a newer check.
      let newest = data;
      let newestMs = Number.isFinite(Date.parse(data.checked_at)) ? Date.parse(data.checked_at) : -Infinity;
      const checkRows = db.prepare(
        `SELECT id, data, created_at FROM goal_events
         WHERE workspace_id = ? AND goal_id = ? AND type = 'goal_checked'
         ORDER BY created_at ASC, id ASC`
      ).all(wid, goalId);
      for (const ev of checkRows) {
        let d = {};
        try { d = JSON.parse(ev.data || '{}'); } catch { d = {}; }
        const ms = Date.parse(d.checked_at || ev.created_at || '');
        if (Number.isFinite(ms) && ms > newestMs) { newest = d; newestMs = ms; }
      }
      db.prepare(
        `UPDATE goals
         SET last_checked_at = ?, last_result = ?, last_check_note = ?,
             last_check_error = NULL, last_check_error_at = NULL,
             consecutive_check_errors = 0,
             broken_task_id = ?, broken_action_item_id = ?, updated_at = ?
         WHERE id = ? AND workspace_id = ?`
      ).run(
        newest.checked_at ?? checkedAt, newest.result ?? result, newest.note ?? null,
        newest.broken_task_id ?? null,
        newest.broken_action_item_id ?? null,
        now, goalId, wid
      );
      db.exec('COMMIT');
      return { goalRow: getGoalRow(goalId), checkRow: getGoalEventRow(inserted.lastInsertRowid) };
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  // Record one check error: never advances last_checked_at / last_result / last_check_note.
  // After 3 consecutive errors ensure one deduped action item for the owner.
  function recordGoalCheckError({ goalId, error, checkedAt, actor, now }) {
    const row = getGoalRow(goalId);
    if (!row) throw new HttpError(404, 'Goal not found');
    db.exec('BEGIN IMMEDIATE');
    try {
      const consecutive = Number(row.consecutive_check_errors || 0) + 1;
      db.prepare(
        `UPDATE goals
         SET last_check_error = ?, last_check_error_at = ?, consecutive_check_errors = ?, updated_at = ?
         WHERE id = ? AND workspace_id = ?`
      ).run(error, checkedAt, consecutive, now, goalId, wid);
      const inserted = db.prepare(
        `INSERT INTO goal_events (workspace_id, goal_id, type, actor, data, created_at)
         VALUES (?, ?, 'goal_check_error', ?, ?, ?)`
      ).run(
        wid, goalId, actor,
        JSON.stringify(normalizeUndefined({ error, checked_at: checkedAt })),
        now
      );
      if (consecutive >= STANDING_CHECK_ERROR_ESCALATE_AFTER) {
        ensureCheckErrorEscalation(getGoalRow(goalId), { error, actor, now, consecutive });
      }
      db.exec('COMMIT');
      return { goalRow: getGoalRow(goalId), eventRow: getGoalEventRow(inserted.lastInsertRowid) };
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  // --- tasks ---------------------------------------------------------------

  function listTasks({ state = null, project = null, goalId = null, q = null, parentId = undefined } = {}) {
    const clauses = ['workspace_id = ?'];
    const params = [wid];
    if (state) {
      clauses.push('state = ?');
      params.push(state);
    }
    if (project) {
      clauses.push('project = ?');
      params.push(project);
    }
    if (goalId) {
      clauses.push('goal_id = ?');
      params.push(goalId);
    }
    if (parentId === null) {
      clauses.push('parent_id IS NULL');
    } else if (parentId !== undefined && parentId !== '') {
      clauses.push('parent_id = ?');
      params.push(parentId);
    }
    if (q) {
      clauses.push('(title LIKE ? OR outcome LIKE ? OR acceptance LIKE ? OR id LIKE ?)');
      const like = `%${q}%`;
      params.push(like, like, like, like);
    }
    const where = `WHERE ${clauses.join(' AND ')}`;
    return db.prepare(
      `SELECT * FROM tasks ${where}
       ORDER BY CASE priority WHEN 'high' THEN 0 WHEN 'medium' THEN 1 WHEN 'low' THEN 2 ELSE 1 END ASC,
         CASE WHEN needs_by IS NULL OR needs_by = '' THEN 1 ELSE 0 END,
         needs_by ASC,
         created_at ASC`
    ).all(...params);
  }

  function listTasksByGoal(goalId, { mode = 'detail' } = {}) {
    return db.prepare(
      `SELECT * FROM tasks WHERE goal_id = ? AND workspace_id = ?
       ORDER BY CASE priority WHEN 'high' THEN 0 WHEN 'medium' THEN 1 WHEN 'low' THEN 2 ELSE 1 END ASC,
         CASE WHEN needs_by IS NULL OR needs_by = '' THEN 1 ELSE 0 END,
         needs_by ASC,
         created_at ASC`
    ).all(goalId, wid);
  }

  function listTasksByCreatedBy(createdBy) {
    return db.prepare(
      `SELECT * FROM tasks WHERE workspace_id = ? AND created_by = ?
       ORDER BY created_at DESC, id DESC`
    ).all(wid, createdBy);
  }

  function listAllTasksOrdered() {
    return db.prepare(
      `SELECT * FROM tasks WHERE workspace_id = ?
       ORDER BY CASE priority WHEN 'high' THEN 0 WHEN 'medium' THEN 1 WHEN 'low' THEN 2 ELSE 1 END ASC,
         CASE WHEN needs_by IS NULL OR needs_by = '' THEN 1 ELSE 0 END,
         needs_by ASC,
         created_at ASC`
    ).all(wid);
  }

  function listChildTasks(parentId) {
    return db.prepare(
      `SELECT * FROM tasks WHERE workspace_id = ? AND parent_id = ?
       ORDER BY created_at ASC, id ASC`
    ).all(wid, parentId);
  }

  function listChildTasksForParents(parentIds) {
    const ids = [...new Set((parentIds || []).filter((id) => typeof id === 'string' && id))];
    if (ids.length === 0) return [];
    const out = [];
    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500);
      const placeholders = chunk.map(() => '?').join(', ');
      out.push(...db.prepare(
        `SELECT * FROM tasks WHERE workspace_id = ? AND parent_id IN (${placeholders})
         ORDER BY created_at ASC, id ASC`
      ).all(wid, ...chunk));
    }
    return out;
  }

  function childCount(parentId) {
    return Number(db.prepare(
      'SELECT COUNT(*) AS n FROM tasks WHERE workspace_id = ? AND parent_id = ?'
    ).get(wid, parentId).n || 0);
  }

  function createTask({ id, fields, actor, now, internal = false }) {
    let parentId = fields.parent_id ?? null;
    if (parentId !== null && typeof parentId !== 'string') {
      throw new HttpError(400, 'parent_id must be a string or null', undefined, 'invalid_parent_id');
    }
    let goalId = fields.goal_id ?? null;
    let project = fields.project ?? null;
    if (parentId !== null) {
      if (parentId === id) {
        throw new HttpError(400, 'A task cannot be its own parent', undefined, 'parent_cycle');
      }
      const parent = getTaskRow(parentId);
      if (!parent) {
        throw new HttpError(400, `Unknown parent_id: ${parentId}`, undefined, 'unknown_parent_id');
      }
      if (parent.parent_id) {
        throw new HttpError(400, 'Task hierarchy max depth is 2', undefined, 'max_depth_exceeded');
      }
      if (TERMINAL_STATES.has(parent.state)) {
        throw new HttpError(409, 'Cannot add a child to a terminal parent task', undefined, 'parent_is_terminal');
      }
      const goalOmitted = fields.goal_id_provided === false
        || (fields.goal_id_provided === undefined && fields.goal_id === undefined);
      if (goalOmitted) {
        goalId = parent.goal_id ?? null;
      } else if ((goalId ?? null) !== (parent.goal_id ?? null)) {
        throw new HttpError(400, 'Child goal_id must match the parent task goal_id', undefined, 'parent_goal_mismatch');
      }
      const projectOmitted = fields.project_provided === false
        || (fields.project_provided === undefined && fields.project === undefined);
      if (projectOmitted) {
        project = parent.project ?? null;
      } else if ((project ?? null) !== (parent.project ?? null)) {
        throw new HttpError(400, 'Child project must match the parent task project', undefined, 'parent_project_mismatch');
      }
      if (childCount(parentId) >= MAX_SUBTASKS) {
        throw new HttpError(409, `A task may have at most ${MAX_SUBTASKS} sub-stories`, undefined, 'too_many_subtasks');
      }
    }
    if (goalId !== null) {
      const goal = getGoalRow(goalId);
      if (!goal) throw new HttpError(400, `Unknown goal_id: ${goalId}`);
      if (!internal && (goal.locked || goal.kind === PULL_FORWARD_MODE_GOAL_KIND)) {
        throw new HttpError(409, 'Cannot create a task under a locked mode goal', undefined, 'mode_goal_locked');
      }
    }
    db.prepare(
      `INSERT INTO tasks (
         id, workspace_id, title, outcome, acceptance, state, project, goal_id, parent_id, owner_agent, owner_user_id,
         priority, next_check_at, condition, timeout_at, needs_by, links,
         action_item_id, last_checked_at, completed_at, recurring, system_key, locked, created_by, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      wid,
      fields.title,
      fields.outcome,
      fields.acceptance,
      fields.state,
      project,
      goalId,
      parentId,
      fields.owner_agent,
      fields.owner_user_id ?? null,
      fields.priority ?? DEFAULT_PRIORITY,
      fields.next_check_at,
      fields.condition,
      fields.timeout_at,
      fields.needs_by,
      fields.links,
      fields.last_checked_at,
      fields.state === 'done' ? now : null,
      fields.recurring ? 1 : 0,
      fields.system_key ?? null,
      fields.locked ? 1 : 0,
      fields.created_by,
      now,
      now
    );
    logEvent({
      taskId: id,
      type: 'task_created',
      actor,
      data: { state: fields.state, title: fields.title },
      at: now,
    });
    if (fields.owner_user_id) {
      logEvent({
        taskId: id,
        type: 'task_owner_set',
        actor: fields.owner_actor ?? actor,
        data: { old_user_id: null, new_user_id: fields.owner_user_id, reason: 'create' },
        at: now,
      });
    }
    return getTaskRow(id);
  }

  function patchTask(id, { set, changedCols, actor, now, internal = false }) {
    const row = getTaskRow(id);
    if (!row) throw new HttpError(404, 'Task not found');
    if (!internal && isSystemTask(row)) {
      throw new HttpError(409, 'System task is locked', undefined, 'system_task_locked');
    }
    const has = (key) => Object.prototype.hasOwnProperty.call(set, key);
    const beforeParent = row.parent_id ?? null;
    const newParent = has('parent_id') ? (set.parent_id ?? null) : beforeParent;
    if (newParent !== null && typeof newParent !== 'string') {
      throw new HttpError(400, 'parent_id must be a string or null', undefined, 'invalid_parent_id');
    }
    if (newParent === id) {
      throw new HttpError(400, 'A task cannot be its own parent', undefined, 'parent_cycle');
    }
    const parentChanged = has('parent_id') && newParent !== beforeParent;
    const goalChanged = has('goal_id') && (set.goal_id ?? null) !== (row.goal_id ?? null);
    const projectChanged = has('project') && (set.project ?? null) !== (row.project ?? null);
    const hasChildren = childCount(id) > 0;
    if (parentChanged && hasChildren) {
      throw new HttpError(409, 'Task has children; detach or move them first', undefined, 'task_has_children');
    }
    if ((goalChanged || projectChanged) && hasChildren) {
      throw new HttpError(409, 'Task has children; goal_id and project cannot change', undefined, 'task_has_children');
    }
    if (newParent !== null && (parentChanged || goalChanged || projectChanged)) {
      const parent = getTaskRow(newParent);
      if (!parent) {
        throw new HttpError(400, `Unknown parent_id: ${newParent}`, undefined, 'unknown_parent_id');
      }
      if (parent.parent_id === id) {
        throw new HttpError(400, 'Parent would create a cycle', undefined, 'parent_cycle');
      }
      if (parentChanged) {
        if (parent.parent_id) {
          throw new HttpError(400, 'Task hierarchy max depth is 2', undefined, 'max_depth_exceeded');
        }
        if (TERMINAL_STATES.has(parent.state)) {
          throw new HttpError(409, 'Cannot reparent under a terminal parent task', undefined, 'parent_is_terminal');
        }
      }
      const effectiveGoal = has('goal_id') ? (set.goal_id ?? null) : (row.goal_id ?? null);
      const effectiveProject = has('project') ? (set.project ?? null) : (row.project ?? null);
      if ((parentChanged || goalChanged) && effectiveGoal !== (parent.goal_id ?? null)) {
        throw new HttpError(400, 'Child goal_id must match the parent task goal_id', undefined, 'parent_goal_mismatch');
      }
      if ((parentChanged || projectChanged) && effectiveProject !== (parent.project ?? null)) {
        throw new HttpError(400, 'Child project must match the parent task project', undefined, 'parent_project_mismatch');
      }
      if (parentChanged && childCount(newParent) >= MAX_SUBTASKS) {
        throw new HttpError(409, `A task may have at most ${MAX_SUBTASKS} sub-stories`, undefined, 'too_many_subtasks');
      }
    }
    const entries = Object.entries(set);
    if (entries.length === 0) throw new HttpError(400, 'No updatable fields provided');
    const cols = entries.map(([k]) => k);
    const values = entries.map(([, v]) => v);
    db.prepare(`UPDATE tasks SET ${[...cols, 'updated_at'].map((c) => `${c} = ?`).join(', ')} WHERE id = ? AND workspace_id = ?`)
      .run(...values, now, id, wid);
    logEvent({
      taskId: id,
      type: 'task_updated',
      actor,
      data: { fields: changedCols },
      at: now,
    });
    return getTaskRow(id);
  }

  // Change (or clear) a task's human owner in one transaction. The guard runs against
  // the committed row so a concurrent claim is compare-and-set: the loser gets 403
  // with no write and no event. The follow rule moves open/deferred items that were
  // unassigned or followed the old owner.
  function patchTaskOwner(id, { newOwnerId = null, actor = 'api', reason = null, now = nowIso(), guard = null } = {}) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const row = getTaskRow(id);
      if (!row) throw new HttpError(404, 'Task not found');
      if (isSystemTask(row)) {
        throw new HttpError(409, 'System task is locked', undefined, 'system_task_locked');
      }
      const oldOwner = row.owner_user_id ?? null;
      const nextOwner = newOwnerId ?? null;
      if (nextOwner === oldOwner) {
        db.exec('COMMIT');
        return { task: row, changed: false, action_items_changed: 0 };
      }
      if (typeof guard === 'function') guard(row, oldOwner);
      db.prepare('UPDATE tasks SET owner_user_id = ?, updated_at = ? WHERE id = ? AND workspace_id = ?')
        .run(nextOwner, now, id, wid);
      logEvent({
        taskId: id,
        type: nextOwner === null ? 'task_owner_cleared' : 'task_owner_set',
        actor,
        data: { old_user_id: oldOwner, new_user_id: nextOwner, reason: reason ?? null },
        at: now,
      });
      const openItems = db.prepare(
        `SELECT * FROM action_items WHERE task_id = ? AND workspace_id = ? AND status IN ('open', 'deferred')
         ORDER BY created_at ASC, id ASC`
      ).all(id, wid);
      let changedItems = 0;
      for (const item of openItems) {
        const current = item.assignee_user_id ?? null;
        if (!(current === null || current === oldOwner)) continue;
        if (current === nextOwner) continue;
        db.prepare('UPDATE action_items SET assignee_user_id = ?, updated_at = ? WHERE id = ? AND workspace_id = ?')
          .run(nextOwner, now, item.id, wid);
        logEvent({
          taskId: id,
          actionItemId: item.id,
          type: nextOwner === null ? 'action_item_unassigned' : 'action_item_assigned',
          actor,
          data: { old_user_id: current, new_user_id: nextOwner, reason: 'task_owner_changed' },
          at: now,
        });
        changedItems += 1;
      }
      db.exec('COMMIT');
      return { task: getTaskRow(id), changed: true, action_items_changed: changedItems };
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  // Reassign one open/deferred action item atomically. Same-value writes are no-ops
  // with no event; concurrent authorized writes are last-write-wins with one event
  // per changed row.
  function assignActionItem(id, { newAssigneeId = null, actor = 'api', reason = null, now = nowIso(), guard = null } = {}) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const item = getActionItemRow(id);
      if (!item) throw new HttpError(404, 'Action item not found');
      if (item.status !== 'open' && item.status !== 'deferred') {
        throw new HttpError(409, 'Action item is closed', undefined, 'action_item_closed');
      }
      const task = getTaskRow(item.task_id);
      if (typeof guard === 'function') guard(item, task);
      const oldAssignee = item.assignee_user_id ?? null;
      const nextAssignee = newAssigneeId ?? null;
      if (nextAssignee === oldAssignee) {
        db.exec('COMMIT');
        return { action_item: item, changed: false };
      }
      db.prepare('UPDATE action_items SET assignee_user_id = ?, updated_at = ? WHERE id = ? AND workspace_id = ?')
        .run(nextAssignee, now, id, wid);
      logEvent({
        taskId: item.task_id,
        actionItemId: id,
        type: nextAssignee === null ? 'action_item_unassigned' : 'action_item_assigned',
        actor,
        data: { old_user_id: oldAssignee, new_user_id: nextAssignee, reason: reason ?? null },
        at: now,
      });
      db.exec('COMMIT');
      return { action_item: getActionItemRow(id), changed: true };
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  function cascadeDropChildren(parent, { actor, now }) {
    const children = db.prepare(
      `SELECT * FROM tasks WHERE workspace_id = ? AND parent_id = ?`
    ).all(wid, parent.id);
    const dropped = [];
    for (const child of children) {
      if (TERMINAL_STATES.has(child.state)) continue;
      const openItems = db.prepare(
        `SELECT * FROM action_items WHERE task_id = ? AND workspace_id = ? AND status IN ('open', 'deferred')`
      ).all(child.id, wid);
      for (const item of openItems) {
        db.prepare(
          `UPDATE action_items SET status = 'dropped', drop_reason = ?, deferred_until = NULL, updated_at = ?
           WHERE id = ? AND workspace_id = ?`
        ).run('parent dropped', now, item.id, wid);
        logEvent({
          taskId: child.id,
          actionItemId: item.id,
          type: 'action_item_dropped',
          actor: 'service',
          data: { reason: 'parent dropped' },
          at: now,
        });
      }
      db.prepare(
        `UPDATE tasks SET state = 'dropped', action_item_id = NULL, updated_at = ? WHERE id = ? AND workspace_id = ?`
      ).run(now, child.id, wid);
      logEvent({
        taskId: child.id,
        type: 'task_transitioned',
        actor,
        data: { from: child.state, to: 'dropped', reason: 'parent dropped', evidence: null },
        at: now,
      });
      dropped.push(child.id);
    }
    return dropped;
  }

  function maybeBumpParentAfterChildClosed(childRow, now) {
    if (!childRow || !childRow.parent_id) return false;
    const remaining = Number(db.prepare(
      `SELECT COUNT(*) AS n FROM tasks
       WHERE workspace_id = ? AND parent_id = ? AND id <> ? AND state NOT IN ('done', 'dropped')`
    ).get(wid, childRow.parent_id, childRow.id).n || 0);
    if (remaining > 0) return false;
    const parent = getTaskRow(childRow.parent_id);
    if (!parent || parent.state !== 'scheduled' || !parent.next_check_at) return false;
    if (!(Date.parse(parent.next_check_at) > Date.parse(now))) return false;
    db.prepare(
      'UPDATE tasks SET next_check_at = ?, updated_at = ? WHERE id = ? AND workspace_id = ?'
    ).run(now, now, parent.id, wid);
    logEvent({
      taskId: parent.id,
      type: 'subtasks_complete',
      actor: 'service',
      data: { child_id: childRow.id },
      at: now,
    });
    return true;
  }

  function transitionTask(id, { target, nextCheckAt, actor, reason, evidence, now, internal = false }) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const row = getTaskRow(id);
      if (!row) throw new HttpError(404, 'Task not found');
      if (!internal && isSystemTask(row)) {
        throw new HttpError(409, 'System task is locked', undefined, 'system_task_locked');
      }
      if (!target || !STATES.includes(target)) {
        throw new HttpError(400, `state must be one of: ${STATES.join(', ')}`);
      }
      const allowed = TRANSITIONS[row.state] || [];
      if (!allowed.includes(target)) {
        throw new HttpError(409, `Illegal transition: ${row.state} -> ${target}`, { allowed });
      }
      if (target === 'done' && !hasEvidenceSafe(evidence)) {
        throw new HttpError(
          400,
          'evidence is required and must be non-empty to transition to done',
          undefined,
          'evidence_required'
        );
      }
      if (target === 'done') {
        const openChildren = Number(db.prepare(
          `SELECT COUNT(*) AS n FROM tasks
           WHERE workspace_id = ? AND parent_id = ? AND state NOT IN ('done', 'dropped')`
        ).get(wid, id).n || 0);
        if (openChildren > 0) {
          throw new HttpError(
            409,
            `Cannot mark task done while ${openChildren} sub-storie(s) are open`,
            { open_children: openChildren },
            'open_children'
          );
        }
      }
      let blockedItem = null;
      if (target === 'blocked_on_owner') {
        blockedItem = findOpenActionItem(id);
        if (!blockedItem) {
          throw new HttpError(
            409,
            'Cannot transition to blocked_on_owner without an open action item; create one with POST /api/tasks/:id/action-items',
            { hint: 'POST /api/tasks/:id/action-items' },
            'action_item_required'
          );
        }
      }

      let next = row.next_check_at;
      if (nextCheckAt !== undefined) next = nextCheckAt;
      if (target === 'scheduled' && !next) next = now;
      if (target === 'blocked_on_owner') next = null;

      const actionItemId = target === 'blocked_on_owner' ? blockedItem.id : null;
      const completedAt = target === 'done' ? now : (row.completed_at ?? null);
      db.prepare(
        'UPDATE tasks SET state = ?, next_check_at = ?, action_item_id = ?, completed_at = ?, updated_at = ? WHERE id = ? AND workspace_id = ?'
      ).run(target, next, actionItemId, completedAt, now, id, wid);

      if (target !== 'blocked_on_owner') {
        const openItems = db.prepare(
          `SELECT * FROM action_items WHERE task_id = ? AND workspace_id = ? AND status IN ('open', 'deferred')`
        ).all(id, wid);
        for (const item of openItems) {
          db.prepare(
            `UPDATE action_items SET status = 'dropped', drop_reason = ?, deferred_until = NULL, updated_at = ?
             WHERE id = ? AND workspace_id = ?`
          ).run(`task transitioned to ${target}`, now, item.id, wid);
          logEvent({
            taskId: id,
            actionItemId: item.id,
            type: 'action_item_dropped',
            actor: 'service',
            data: { reason: `task transitioned to ${target}` },
            at: now,
          });
        }
      }

      if (target === 'dropped') {
        cascadeDropChildren(row, { actor, now });
      }

      logEvent({
        taskId: id,
        type: 'task_transitioned',
        actor,
        data: { from: row.state, to: target, reason, evidence },
        at: now,
      });

      const updated = getTaskRow(id);
      if (TERMINAL_STATES.has(target)) maybeBumpParentAfterChildClosed(updated, now);
      db.exec('COMMIT');
      return updated;
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  // --- action items --------------------------------------------------------

  function bumpTask(id, { actor = 'api', now = nowIso() } = {}) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const row = getTaskRow(id);
      if (!row) throw new HttpError(404, 'Task not found');
      if (isSystemTask(row)) {
        throw new HttpError(409, 'System task is locked', undefined, 'system_task_locked');
      }
      if (!['scheduled', 'waiting_on_condition'].includes(row.state)) {
        throw new HttpError(
          409,
          `Cannot bump a task in state ${row.state}`,
          undefined,
          'task_not_bumpable'
        );
      }
      db.prepare(
        'UPDATE tasks SET next_check_at = ?, updated_at = ? WHERE id = ? AND workspace_id = ?'
      ).run(now, now, id, wid);
      logEvent({
        taskId: id,
        type: 'bumped',
        actor,
        data: { previous_next_check_at: row.next_check_at ?? null, next_check_at: now },
        at: now,
      });
      db.exec('COMMIT');
      return getTaskRow(id);
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  function listActionItemsByTask(taskId) {
    return db.prepare(
      'SELECT * FROM action_items WHERE task_id = ? AND workspace_id = ? ORDER BY created_at DESC'
    ).all(taskId, wid);
  }

  function listActionItemsByGoal(goalId) {
    return db.prepare(
      `SELECT ai.*, t.title AS task_title FROM action_items ai
       JOIN tasks t ON t.id = ai.task_id AND t.workspace_id = ai.workspace_id
       WHERE t.goal_id = ? AND t.workspace_id = ?
       ORDER BY ai.created_at DESC`
    ).all(goalId, wid);
  }

  function parseAttachments(value) {
    const parsed = parseJson(value, []);
    return Array.isArray(parsed) ? parsed : [];
  }

  async function addAttachments(itemId, attachments, { now = nowIso() } = {}) {
    const list = Array.isArray(attachments) ? attachments : [];
    if (!list.length) return { action_item: getActionItemRow(itemId), attachments: [] };
    db.exec('BEGIN IMMEDIATE');
    let after;
    let added;
    try {
      const item = getActionItemRow(itemId);
      if (!item) throw new HttpError(404, 'Action item not found');
      const current = parseAttachments(item.attachments);
      if (current.length + list.length > 6) {
        throw new HttpError(409, 'You can attach up to 6 images.', undefined, 'too_many_attachments');
      }
      const existingBytes = current.reduce((sum, att) => sum + (Number(att?.size) || 0), 0);
      const addedBytes = list.reduce((sum, att) => sum + (Number(att?.size) || 0), 0);
      if (existingBytes + addedBytes > MAX_ATTACHMENT_TOTAL_BYTES) {
        throw new HttpError(413, 'Images must total 20 MB or less.', undefined, 'attachments_total_too_large');
      }
      added = list.map((att) => ({
        id: att.id,
        alt: att.alt ?? '',
        width: Number(att.width),
        height: Number(att.height),
        content_type: att.content_type,
        size: Number(att.size),
        object: att.object,
      }));
      const next = [...current, ...added];
      db.prepare(
        'UPDATE action_items SET attachments = ?, updated_at = ? WHERE id = ? AND workspace_id = ?'
      ).run(JSON.stringify(next), now, itemId, wid);
      const insert = db.prepare(
        `INSERT INTO attachments (
           id, workspace_id, action_item_id, object, content_type, size, alt, width, height, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      for (const att of added) {
        insert.run(att.id, wid, itemId, att.object, att.content_type, att.size, att.alt,
          att.width, att.height, now);
      }
      after = getActionItemRow(itemId);
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
    return { action_item: after, attachments: added };
  }

  async function removeAttachment(itemId, attId, { now = nowIso() } = {}) {
    db.exec('BEGIN IMMEDIATE');
    let removed = null;
    let after = null;
    try {
      const item = getActionItemRow(itemId);
      if (!item) throw new HttpError(404, 'Action item not found');
      const current = parseAttachments(item.attachments);
      const idx = current.findIndex((att) => att && att.id === attId);
      if (idx === -1) throw new HttpError(404, 'Attachment not found');
      [removed] = current.splice(idx, 1);
      db.prepare(
        'UPDATE action_items SET attachments = ?, updated_at = ? WHERE id = ? AND workspace_id = ?'
      ).run(JSON.stringify(current), now, itemId, wid);
      db.prepare('DELETE FROM attachments WHERE id = ? AND workspace_id = ? AND action_item_id = ?')
        .run(attId, wid, itemId);
      after = getActionItemRow(itemId);
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
    if (removed && removed.object && attachmentStorage) {
      try { await attachmentStorage.delete(removed.object); } catch { /* best effort */ }
    }
    return { removed, action_item: after };
  }

  function createActionItem(taskId, fields, opts = {}) {
    const { allowExistingOpen = false, keepTaskScheduled = false, nextCheckAt = null } = opts;
    const task = getTaskRow(taskId);
    if (!task) throw new HttpError(404, 'Task not found');
    if (TERMINAL_STATES.has(task.state)) {
      throw new HttpError(409, `Cannot add an action item to a task in state ${task.state}`);
    }
    if (isSystemTask(task) && !opts.allowSystemTask) {
      throw new HttpError(409, 'System task is locked', undefined, 'system_task_locked');
    }
    const {
      id, headline, question, context = null, options = '[]', kind = 'info',
      recommendation = null, needs_by = null, if_missed = null,
      amount = null, links = '[]', attachments = '[]', dedupeKey = null,
      queue_task_id = null, source = 'api', assignee_user_id = null,
      actor = 'api', now = nowIso(),
    } = fields;

    let existingItem = null;
    if (dedupeKey) {
      const existing = db.prepare('SELECT * FROM action_items WHERE workspace_id = ? AND dedupe_key = ?').get(wid, dedupeKey);
      if (existing) {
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
        } else {
          // Only open/deferred items count as dedupe hits. Re-key a closed item so a
          // new escalation can own the dedupe key.
          db.prepare('UPDATE action_items SET dedupe_key = ? WHERE id = ? AND workspace_id = ?')
            .run(`${dedupeKey}#closed#${existing.id}`, existing.id, wid);
        }
      }
    }

    const openExisting = findOpenActionItem(taskId);
    if (openExisting) {
      if (!allowExistingOpen) {
        throw new HttpError(409, 'Task already has an open action item', {
          existing_action_item_id: openExisting.id,
        });
      }
      existingItem = existingItem || openExisting;
    }

    if (existingItem) {
      let nextTask = task;
      if (keepTaskScheduled) {
        const next = nextCheckAt ?? task.next_check_at;
        if (task.state !== 'scheduled' || task.action_item_id !== existingItem.id || task.next_check_at !== next) {
          db.prepare(
            `UPDATE tasks SET state = 'scheduled', action_item_id = ?, next_check_at = ?, updated_at = ?
             WHERE id = ? AND workspace_id = ?`
          ).run(existingItem.id, next, now, taskId, wid);
          if (task.state !== 'scheduled') {
            logEvent({
              taskId, actionItemId: existingItem.id, type: 'task_transitioned', actor,
              data: { from: task.state, to: 'scheduled', reason: 'action item created' }, at: now,
            });
          }
          nextTask = getTaskRow(taskId);
        }
      } else if (task.state !== 'blocked_on_owner' || task.action_item_id !== existingItem.id) {
        db.prepare(
          `UPDATE tasks SET state = 'blocked_on_owner', action_item_id = ?, next_check_at = NULL, updated_at = ?
           WHERE id = ? AND workspace_id = ?`
        ).run(existingItem.id, now, taskId, wid);
        if (task.state !== 'blocked_on_owner') {
          logEvent({
            taskId, actionItemId: existingItem.id, type: 'task_transitioned', actor,
            data: { from: task.state, to: 'blocked_on_owner', reason: 'action item created' }, at: now,
          });
        }
        nextTask = getTaskRow(taskId);
      }
      return { status: 200, deduped: true, action_item: existingItem, task: nextTask };
    }

    try {
      db.prepare(
        `INSERT INTO action_items (
           id, workspace_id, task_id, headline, question, context, options, kind, recommendation,
           needs_by, if_missed, amount, links, attachments, dedupe_key, status,
           queue_task_id, source, assignee_user_id, created_by, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?)`
      ).run(
        id, wid, taskId, headline, question, context, options, kind, recommendation,
        needs_by, if_missed, amount, links, typeof attachments === 'string' ? attachments : JSON.stringify(attachments || []),
        dedupeKey ?? null,
        queue_task_id, source, assignee_user_id ?? null, actor, now, now
      );
    } catch (err) {
      if (dedupeKey && /UNIQUE/i.test(String(err && err.message))) {
        const existing = db.prepare('SELECT * FROM action_items WHERE workspace_id = ? AND dedupe_key = ?').get(wid, dedupeKey);
        if (existing) {
          if (existing.task_id !== taskId) {
            throw new HttpError(
              409,
              'dedupe_key is already used by another task',
              { existing_action_item_id: existing.id, task_id: existing.task_id },
              'dedupe_key_conflict'
            );
          }
          if (existing.status === 'open' || existing.status === 'deferred') {
            return { status: 200, deduped: true, action_item: existing, task };
          }
        }
      }
      throw err;
    }

    if (keepTaskScheduled) {
      const next = nextCheckAt ?? task.next_check_at;
      db.prepare(
        `UPDATE tasks SET state = 'scheduled', action_item_id = ?, next_check_at = ?, updated_at = ?
         WHERE id = ? AND workspace_id = ?`
      ).run(id, next, now, taskId, wid);
      if (task.state !== 'scheduled') {
        logEvent({
          taskId, actionItemId: id, type: 'task_transitioned', actor,
          data: { from: task.state, to: 'scheduled', reason: 'action item created' }, at: now,
        });
      }
    } else if (task.state !== 'blocked_on_owner') {
      db.prepare(
        `UPDATE tasks SET state = 'blocked_on_owner', action_item_id = ?, next_check_at = NULL, updated_at = ? WHERE id = ? AND workspace_id = ?`
      ).run(id, now, taskId, wid);
      logEvent({
        taskId,
        actionItemId: id,
        type: 'task_transitioned',
        actor,
        data: { from: task.state, to: 'blocked_on_owner', reason: 'action item created' },
        at: now,
      });
    } else {
      db.prepare(
        `UPDATE tasks SET action_item_id = ?, next_check_at = NULL, updated_at = ? WHERE id = ? AND workspace_id = ?`
      ).run(id, now, taskId, wid);
    }

    logEvent({
      taskId,
      actionItemId: id,
      type: 'action_item_created',
      actor,
      data: { headline, kind, dedupe_key: dedupeKey },
      at: now,
    });
    if (assignee_user_id) {
      logEvent({
        taskId,
        actionItemId: id,
        type: 'action_item_assigned',
        actor: fields.assign_actor ?? actor,
        data: { old_user_id: null, new_user_id: assignee_user_id, reason: 'create' },
        at: now,
      });
    }

    return {
      status: 201,
      deduped: false,
      action_item: getActionItemRow(id),
      task: getTaskRow(taskId),
    };
  }

  function answerActionItem(id, { answerText, answerOption, note, answeredBy, now, kind }) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const item = getActionItemRow(id);
      if (!item) throw new HttpError(404, 'Action item not found');
      if (item.status === 'answered') {
        throw new HttpError(409, 'Action item is already answered', undefined, 'already_answered');
      }
      if (item.status === 'dropped') {
        throw new HttpError(409, 'Action item is dropped', undefined, 'already_answered');
      }

      db.prepare(
        `UPDATE action_items
         SET status = 'answered', answer = ?, answer_option = ?, answer_note = ?,
             answered_at = ?, answered_by = ?, deferred_until = NULL, updated_at = ?
         WHERE id = ? AND workspace_id = ?`
      ).run(answerText, answerOption, note, now, answeredBy, now, id, wid);

      const task = getTaskRow(item.task_id);
      const moved = Boolean(
        task && !isSystemTask(task)
        && task.state === 'blocked_on_owner' && task.action_item_id === id
      );
      if (moved) {
        db.prepare(
          `UPDATE tasks SET state = 'scheduled', action_item_id = NULL, next_check_at = ?, updated_at = ?
           WHERE id = ? AND workspace_id = ?`
        ).run(now, now, task.id, wid);
      }

      logEvent({
        taskId: item.task_id,
        actionItemId: id,
        type: 'action_item_answered',
        actor: answeredBy,
        data: { kind, option: answerOption, answer: answerText },
        at: now,
      });
      if (moved) {
        logEvent({
          taskId: task.id,
          actionItemId: id,
          type: 'task_transitioned',
          actor: answeredBy,
          data: {
            from: 'blocked_on_owner',
            to: 'scheduled',
            reason: 'action item answered',
            action_item_id: id,
          },
          at: now,
        });
      }

      db.exec('COMMIT');
      return {
        action_item: getActionItemRow(id),
        task: getTaskRow(item.task_id),
      };
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      throw err;
    }
  }

  function deferActionItem(id, { until, actor, now }) {
    const item = getActionItemRow(id);
    if (!item) throw new HttpError(404, 'Action item not found');
    if (item.status === 'answered') {
      throw new HttpError(409, 'Action item is already answered', undefined, 'already_answered');
    }
    if (item.status === 'dropped') {
      throw new HttpError(409, 'Action item is dropped', undefined, 'already_answered');
    }
    db.prepare(
      `UPDATE action_items SET status = 'deferred', deferred_until = ?, updated_at = ? WHERE id = ? AND workspace_id = ?`
    ).run(until, now, id, wid);
    logEvent({
      taskId: item.task_id,
      actionItemId: id,
      type: 'action_item_deferred',
      actor,
      data: { until },
      at: now,
    });
    return { action_item: getActionItemRow(id) };
  }

  function dropActionItem(id, { reason, actor, now }) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const item = getActionItemRow(id);
      if (!item) throw new HttpError(404, 'Action item not found');
      if (item.status === 'answered') {
        throw new HttpError(409, 'Action item is already answered', undefined, 'already_answered');
      }
      if (item.status === 'dropped') {
        throw new HttpError(409, 'Action item is already dropped', undefined, 'already_answered');
      }
      db.prepare(
        `UPDATE action_items
         SET status = 'dropped', drop_reason = ?, deferred_until = NULL, updated_at = ?
         WHERE id = ? AND workspace_id = ?`
      ).run(reason, now, id, wid);

      const task = getTaskRow(item.task_id);
      let taskMoved = false;
      if (task && !isSystemTask(task) && task.state === 'blocked_on_owner' && task.action_item_id === id) {
        taskMoved = true;
        db.prepare(
          `UPDATE tasks SET state = 'dropped', action_item_id = NULL, updated_at = ? WHERE id = ? AND workspace_id = ?`
        ).run(now, task.id, wid);
        cascadeDropChildren(task, { actor, now });
        logEvent({
          taskId: task.id,
          actionItemId: id,
          type: 'task_transitioned',
          actor,
          data: { from: 'blocked_on_owner', to: 'dropped', reason },
          at: now,
        });
      }

      logEvent({
        taskId: item.task_id,
        actionItemId: id,
        type: 'action_item_dropped',
        actor,
        data: { reason },
        at: now,
      });

      if (taskMoved) {
        maybeBumpParentAfterChildClosed(getTaskRow(item.task_id), now);
      }
      db.exec('COMMIT');
      return {
        action_item: getActionItemRow(id),
        task: getTaskRow(item.task_id),
      };
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  // --- events / heartbeat / export -----------------------------------------

  function listTaskEvents({ taskId = null, type = null, limit = 100 } = {}) {
    const clauses = ['workspace_id = ?'];
    const params = [wid];
    if (taskId) {
      clauses.push('task_id = ?');
      params.push(taskId);
    }
    if (type) {
      clauses.push('type = ?');
      params.push(type);
    }
    const where = `WHERE ${clauses.join(' AND ')}`;
    return db.prepare(
      `SELECT * FROM task_events ${where} ORDER BY created_at DESC, id DESC LIMIT ?`
    ).all(...params, limit);
  }

  function listGoalEvents(goalId, limit = 200) {
    return db.prepare(
      'SELECT * FROM goal_events WHERE goal_id = ? AND workspace_id = ? ORDER BY created_at DESC, id DESC LIMIT ?'
    ).all(goalId, wid, limit);
  }

  function postHeartbeat({ ranAt, tasks_checked, transitions, items_created, pulled_forward = 0, errors, detail, note, source }) {
    const result = db.prepare(
      `INSERT INTO heartbeats (
         workspace_id, ran_at, tasks_checked, transitions, items_created, pulled_forward, errors, detail, note, source
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      wid, ranAt, tasks_checked, transitions, items_created, pulled_forward || 0, errors,
      detail === null ? null : JSON.stringify(detail), note, source
    );
    return db.prepare('SELECT * FROM heartbeats WHERE id = ? AND workspace_id = ?').get(result.lastInsertRowid, wid);
  }

  // --- pull forward mode ----------------------------------------------------

  function getPullForwardRunByRunId(runId) {
    return db.prepare(
      'SELECT * FROM pull_forward_runs WHERE workspace_id = ? AND run_id = ?'
    ).get(wid, runId) || null;
  }

  function listPullForwardRuns({ limit = 30 } = {}) {
    const n = Math.min(Math.max(Number(limit) || 30, 1), 500);
    return db.prepare(
      `SELECT * FROM pull_forward_runs WHERE workspace_id = ?
       ORDER BY started_at DESC, created_at DESC, id DESC LIMIT ?`
    ).all(wid, n);
  }

  function insertPullForwardRun(row) {
    db.prepare(
      `INSERT INTO pull_forward_runs (
         id, workspace_id, run_id, mode_goal_id, "trigger", agent, mode, started_at, ended_at,
         tasks_scanned, eligible_count, moved, skipped, deferred_cap, errors, late_by_minutes,
         eligible, skipped_tasks, goal_reports, vetoes, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      row.id, wid, row.run_id, row.mode_goal_id ?? null, row.trigger, row.agent ?? null, row.mode || 'auto',
      row.started_at, row.ended_at ?? null, Number(row.tasks_scanned || 0), Number(row.eligible_count || 0),
      JSON.stringify(row.moved ?? []), JSON.stringify(row.skipped ?? {}),
      JSON.stringify(row.deferred_cap ?? []), JSON.stringify(row.errors ?? []),
      Number(row.late_by_minutes || 0), JSON.stringify(row.eligible ?? []),
      JSON.stringify(row.skipped_tasks ?? []), JSON.stringify(row.goal_reports ?? []),
      JSON.stringify(row.vetoes ?? []), row.created_at
    );
    return getPullForwardRunByRunId(row.run_id);
  }

  function findActiveModeGoal() {
    return db.prepare(
      `SELECT * FROM goals WHERE workspace_id = ? AND kind = 'mode' AND system_key = ? AND state = 'active'
       ORDER BY created_at DESC, id DESC LIMIT 1`
    ).get(wid, PULL_FORWARD_MODE_GOAL_SYSTEM_KEY) || null;
  }

  function findStandingTaskForGoal(goalId) {
    return db.prepare(
      `SELECT * FROM tasks WHERE workspace_id = ? AND goal_id = ? AND system_key = ?
       ORDER BY created_at DESC, id DESC LIMIT 1`
    ).get(wid, goalId, PULL_FORWARD_SCAN_SYSTEM_KEY) || null;
  }

  function activeAgentCount() {
    const tasks = db.prepare('SELECT state, owner_agent FROM tasks WHERE workspace_id = ?').all(wid);
    const heartbeats = db.prepare('SELECT source FROM heartbeats WHERE workspace_id = ?').all(wid);
    return activeAgentsFrom({ tasks, heartbeats }).length;
  }

  function pullForwardStatus() {
    const wsRow = db.prepare('SELECT * FROM workspaces WHERE id = ?').get(wid);
    const enabled = Boolean(wsRow && Number(wsRow.pull_forward_mode) === 1);
    const count = activeAgentCount();
    const modeGoal = findActiveModeGoal();
    const standing = modeGoal ? findStandingTaskForGoal(modeGoal.id) : null;
    const lastRun = listPullForwardRuns({ limit: 1 })[0] || null;
    const briefLine = lastRun ? briefLineForRun(lastRun) : null;
    if (wsRow && (wsRow.pull_forward_brief_line ?? null) !== briefLine) {
      db.prepare('UPDATE workspaces SET pull_forward_brief_line = ? WHERE id = ?').run(briefLine, wid);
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

  function enablePullForward({ now = nowIso(), actor = 'owner' } = {}) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const wsRow = db.prepare('SELECT * FROM workspaces WHERE id = ?').get(wid);
      if (!wsRow) throw new HttpError(404, 'Workspace not found');
      const enabled = Number(wsRow.pull_forward_mode) === 1;
      const existingGoal = findActiveModeGoal();
      if (enabled && existingGoal) {
        db.exec('COMMIT');
        return { idempotent: true, ...pullForwardStatus() };
      }
      const count = activeAgentCount();
      if (count === 0) {
        throw new HttpError(
          409,
          'At least one active agent is required to enable Pull forward mode',
          { active_agent_count: 0 },
          'no_active_agent'
        );
      }
      const goalId = newId('goal');
      const taskId = newId('tsk');
      const nextScan = nextScanAt(now);
      db.prepare(
        `INSERT INTO goals (
           id, workspace_id, title, outcome, status_note, next_steps, context_ref, is_misc,
           kind, system_key, locked, created_by, state, owner_agent, target_date, priority, created_at, updated_at
         ) VALUES (?, ?, ?, ?, NULL, NULL, NULL, 0, 'mode', ?, 1, ?, 'active', NULL, NULL, 'medium', ?, ?)`
      ).run(goalId, wid, PULL_FORWARD_GOAL_TITLE, PULL_FORWARD_GOAL_OUTCOME,
        PULL_FORWARD_MODE_GOAL_SYSTEM_KEY, PULL_FORWARD_ACTOR, now, now);
      logGoalEvent({
        goalId, type: 'goal_created', actor: PULL_FORWARD_ACTOR,
        data: { title: PULL_FORWARD_GOAL_TITLE, state: 'active', kind: 'mode' }, at: now,
      });
      db.prepare(
        `INSERT INTO tasks (
           id, workspace_id, title, outcome, acceptance, state, project, goal_id, parent_id, owner_agent,
           priority, next_check_at, condition, timeout_at, needs_by, links, action_item_id,
           last_checked_at, completed_at, recurring, system_key, locked, created_by, created_at, updated_at
         ) VALUES (?, ?, ?, NULL, ?, 'scheduled', NULL, ?, NULL, ?, 'medium', ?, NULL, NULL, NULL,
           '[]', NULL, NULL, NULL, 1, ?, 1, ?, ?, ?)`
      ).run(taskId, wid, PULL_FORWARD_SCAN_TITLE, PULL_FORWARD_SCAN_ACCEPTANCE, goalId, PULL_FORWARD_SCAN_OWNER_AGENT, nextScan,
        PULL_FORWARD_SCAN_SYSTEM_KEY, PULL_FORWARD_ACTOR, now, now);
      logEvent({
        taskId, type: 'task_created', actor: PULL_FORWARD_ACTOR,
        data: { state: 'scheduled', title: PULL_FORWARD_SCAN_TITLE, system_key: PULL_FORWARD_SCAN_SYSTEM_KEY },
        at: now,
      });
      logGoalEvent({
        goalId, type: 'mode_enabled', actor: actor || 'owner',
        data: { reason: 'mode_enabled', mode_goal_id: goalId, standing_task_id: taskId, next_scan_at: nextScan },
        at: now,
      });
      db.prepare('UPDATE workspaces SET pull_forward_mode = 1 WHERE id = ?').run(wid);
      db.exec('COMMIT');
      return { idempotent: false, ...pullForwardStatus() };
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  function disablePullForward({ now = nowIso(), actor = 'owner' } = {}) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const wsRow = db.prepare('SELECT * FROM workspaces WHERE id = ?').get(wid);
      if (!wsRow) throw new HttpError(404, 'Workspace not found');
      const enabled = Number(wsRow.pull_forward_mode) === 1;
      const goal = findActiveModeGoal();
      if (!enabled && !goal) {
        db.exec('COMMIT');
        return { idempotent: true, ...pullForwardStatus() };
      }
      db.prepare('UPDATE workspaces SET pull_forward_mode = 0 WHERE id = ?').run(wid);
      if (goal) {
        const standing = findStandingTaskForGoal(goal.id);
        const standingTasks = db.prepare(
          `SELECT * FROM tasks WHERE workspace_id = ? AND goal_id = ? AND system_key = ? AND state NOT IN ('done', 'dropped')`
        ).all(wid, goal.id, PULL_FORWARD_SCAN_SYSTEM_KEY);
        db.prepare('UPDATE goals SET state = ?, updated_at = ? WHERE id = ? AND workspace_id = ?')
          .run('dropped', now, goal.id, wid);
        logGoalEvent({
          goalId: goal.id, type: 'mode_disabled', actor: actor || 'owner',
          data: {
            reason: 'mode_disabled', from: goal.state, to: 'dropped',
            mode_goal_id: goal.id, standing_task_id: standing ? standing.id : null,
          },
          at: now,
        });
        for (const task of standingTasks) {
          db.prepare(
            'UPDATE tasks SET state = ?, next_check_at = NULL, updated_at = ? WHERE id = ? AND workspace_id = ?'
          ).run('dropped', now, task.id, wid);
          logEvent({
            taskId: task.id, type: 'task_transitioned', actor: PULL_FORWARD_ACTOR,
            data: { from: task.state, to: 'dropped', reason: 'mode_disabled', evidence: null }, at: now,
          });
        }
      }
      db.exec('COMMIT');
      return { idempotent: false, ...pullForwardStatus() };
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  function scanPullForward(opts = {}) {
    try {
      return scanPullForwardTx(opts);
    } catch (err) {
      if (err instanceof HttpError) throw err;
      return recordScanFailure({ ...opts, error: err });
    }
  }

  function recordScanFailure({
    runId, trigger = 'nightly', now = nowIso(), mode = 'auto', agent = null, error,
  } = {}) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const existing = getPullForwardRunByRunId(runId);
      if (existing) {
        db.exec('COMMIT');
        return { idempotent: true, run: existing };
      }
      const wsRow = db.prepare('SELECT * FROM workspaces WHERE id = ?').get(wid);
      const modeGoal = findActiveModeGoal();
      const standing = modeGoal ? findStandingTaskForGoal(modeGoal.id) : null;
      const priorRuns = db.prepare(
        `SELECT * FROM pull_forward_runs WHERE workspace_id = ?
         ORDER BY started_at DESC, created_at DESC, id DESC`
      ).all(wid);
      const failure = nextScanFailureState(priorRuns, { now });
      const message = String(error && error.message ? error.message : error || 'scan failed');
      let actionItem = null;
      if (failure.escalated && standing && modeGoal) {
        const owner = workspaceOwnerOf(wsRow);
        const dedupeKey = scanFailureDedupeKey(modeGoal.id, failure.streak_start);
        try {
          const created = createActionItem(standing.id, {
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
        db.prepare(
          `UPDATE tasks SET state = 'scheduled', next_check_at = ?, updated_at = ?
           WHERE id = ? AND workspace_id = ?`
        ).run(failure.retry_at, now, standing.id, wid);
      }
      const row = insertPullForwardRun({
        id: newId('pfr'), run_id: runId, mode_goal_id: modeGoal ? modeGoal.id : null,
        trigger, agent, mode, started_at: now, ended_at: now,
        tasks_scanned: 0, eligible_count: 0, moved: [], skipped: {}, deferred_cap: [],
        errors: [{
          message, at: now, attempt: failure.attempt, retry_at: failure.retry_at,
          escalated: failure.escalated, action_item_id: actionItem ? actionItem.id : null,
        }],
        late_by_minutes: trigger === 'nightly' ? lateByMinutes(now) : 0,
        eligible: [], skipped_tasks: [], goal_reports: [], vetoes: [],
        created_at: now,
      });
      db.exec('COMMIT');
      return { idempotent: false, run: row };
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  function scanPullForwardTx({
    runId, trigger = 'nightly', now = nowIso(), mode = 'auto', agent = null, simulateError = null,
  } = {}) {
    if (!runId || typeof runId !== 'string') {
      throw new HttpError(400, 'run_id is required');
    }
    if (!['nightly', 'idle_checkin'].includes(trigger)) {
      throw new HttpError(400, 'trigger must be nightly or idle_checkin');
    }
    if (!['report_only', 'auto'].includes(mode)) {
      throw new HttpError(400, 'mode must be report_only or auto');
    }
    const nowMs = Date.parse(now);
    if (!Number.isFinite(nowMs)) throw new HttpError(400, 'Invalid now timestamp');
    db.exec('BEGIN IMMEDIATE');
    try {
      const wsRow = db.prepare('SELECT * FROM workspaces WHERE id = ?').get(wid);
      if (!wsRow || Number(wsRow.pull_forward_mode) !== 1) {
        throw new HttpError(409, 'Pull forward mode is not enabled', undefined, 'pull_forward_disabled');
      }
      const modeGoal = findActiveModeGoal();
      if (!modeGoal) {
        throw new HttpError(409, 'Pull forward mode is not enabled', undefined, 'pull_forward_disabled');
      }
      const existing = getPullForwardRunByRunId(runId);
      if (existing) {
        db.exec('COMMIT');
        return { idempotent: true, run: existing };
      }
      if (simulateError) throw new Error(simulateError);
      const goals = db.prepare('SELECT * FROM goals WHERE workspace_id = ?').all(wid);
      const tasks = db.prepare('SELECT * FROM tasks WHERE workspace_id = ?').all(wid);
      const openItemRows = db.prepare(
        `SELECT DISTINCT task_id FROM action_items WHERE workspace_id = ? AND status IN ('open', 'deferred')`
      ).all(wid);
      const openItemTaskIds = new Set(openItemRows.map((r) => r.task_id));
      const plan = buildScanPlan({
        tasks, goals, openItemTaskIds, nowMs, trigger, agent, modeGoalId: modeGoal.id,
      });
      const goalReports = buildGoalReports({ goals, tasks, nowMs });
      let moved = [];
      let deferredCap = [];
      let eligible = plan.candidates;
      if (mode === 'auto') {
        const todayRuns = db.prepare(
          `SELECT * FROM pull_forward_runs WHERE workspace_id = ?`
        ).all(wid);
        const used = dailyMovesUsed(todayRuns, now);
        const dailyRemaining = Math.max(0, PULL_FORWARD_DAILY_CAP - used);
        let cap = PULL_FORWARD_NIGHTLY_CAP;
        if (trigger === 'idle_checkin') {
          // PF-SEC-07: idle check-in scans share the 3-candidate/agent/day budget with
          // pickup/veto, so repeating the scan route cannot exceed it.
          const idleRemaining = Math.max(0,
            PULL_FORWARD_MAX_CANDIDATES_PER_CHECKIN - idleCheckinCandidatesUsed(todayRuns, agent, now));
          cap = Math.min(1, idleRemaining);
        }
        const capped = applyMoveCaps(plan.candidates, {
          cap, dailyRemaining, highPriorityBypass: trigger === 'nightly',
        });
        deferredCap = capped.deferred.map((c) => ({ ...c, reason: 'deferred_cap' }));
        for (const candidate of capped.toMove) {
          db.prepare('UPDATE tasks SET next_check_at = ? WHERE id = ? AND workspace_id = ?')
            .run(now, candidate.task_id, wid);
          logEvent({
            taskId: candidate.task_id, type: 'pulled_forward', actor: PULL_FORWARD_ACTOR,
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
      const standing = findStandingTaskForGoal(modeGoal.id);
      if (standing) {
        db.prepare('UPDATE tasks SET next_check_at = ?, updated_at = ? WHERE id = ? AND workspace_id = ?')
          .run(nextScanAt(now), now, standing.id, wid);
      }
      const row = insertPullForwardRun({
        id: newId('pfr'), run_id: runId, mode_goal_id: modeGoal.id,
        trigger, agent, mode, started_at: now, ended_at: now,
        tasks_scanned: plan.tasks_scanned, eligible_count: plan.candidates.length,
        moved, skipped: plan.skipped, deferred_cap: deferredCap, errors: [],
        late_by_minutes: trigger === 'nightly' ? lateByMinutes(now) : 0,
        eligible, skipped_tasks: plan.skipped_tasks, goal_reports: goalReports, vetoes: [],
        created_at: now,
      });
      db.prepare('UPDATE workspaces SET pull_forward_brief_line = ? WHERE id = ?')
        .run(briefLineForRun(row), wid);
      db.exec('COMMIT');
      return { idempotent: false, run: row };
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  async function pickupPullForward({ agent, runId = null, now = nowIso() } = {}) {
    if (!agent || typeof agent !== 'string' || !agent.trim()) {
      throw new HttpError(400, 'agent is required');
    }
    const agentName = agent.trim();
    const nowMs = Date.parse(now);
    if (!Number.isFinite(nowMs)) throw new HttpError(400, 'Invalid now timestamp');

    // Pre-read to pick the first candidate; the transaction re-verifies it so a concurrent
    // pickup that won the same task returns 409 task_claimed instead of silently moving on.
    const wsPre = db.prepare('SELECT * FROM workspaces WHERE id = ?').get(wid);
    if (!wsPre || Number(wsPre.pull_forward_mode) !== 1) {
      throw new HttpError(409, 'Pull forward mode is not enabled', undefined, 'pull_forward_disabled');
    }
    const modeGoalPre = findActiveModeGoal();
    if (!modeGoalPre) {
      throw new HttpError(409, 'Pull forward mode is not enabled', undefined, 'pull_forward_disabled');
    }
    const preGoals = db.prepare('SELECT * FROM goals WHERE workspace_id = ?').all(wid);
    const preTasks = db.prepare('SELECT * FROM tasks WHERE workspace_id = ?').all(wid);
    const preOpenItems = new Set(db.prepare(
      `SELECT DISTINCT task_id FROM action_items WHERE workspace_id = ? AND status IN ('open', 'deferred')`
    ).all(wid).map((r) => r.task_id));
    const prePlan = buildScanPlan({
      tasks: preTasks, goals: preGoals, openItemTaskIds: preOpenItems, nowMs,
      trigger: 'idle_checkin', agent: agentName, modeGoalId: modeGoalPre.id,
    });
    const chosen = prePlan.candidates[0] || null;
    // Brief pre-read window so concurrent pickups both plan before either transaction
    // commits; the transaction re-verifies the chosen task and the loser gets 409 task_claimed.
    await new Promise((resolve) => setTimeout(resolve, 10));

    db.exec('BEGIN IMMEDIATE');
    try {
      const wsRow = db.prepare('SELECT * FROM workspaces WHERE id = ?').get(wid);
      if (!wsRow || Number(wsRow.pull_forward_mode) !== 1) {
        throw new HttpError(409, 'Pull forward mode is not enabled', undefined, 'pull_forward_disabled');
      }
      const modeGoal = findActiveModeGoal();
      if (!modeGoal) {
        throw new HttpError(409, 'Pull forward mode is not enabled', undefined, 'pull_forward_disabled');
      }
      const allRuns = db.prepare('SELECT * FROM pull_forward_runs WHERE workspace_id = ?').all(wid);
      const existingRun = runId ? (allRuns.find((r) => r.run_id === runId) || null) : null;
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
      if (idleCheckinCandidatesUsed(allRuns, agentName, now) >= PULL_FORWARD_MAX_CANDIDATES_PER_CHECKIN) {
        throw new HttpError(409, 'Candidate limit reached for this check-in', undefined, 'candidate_limit_reached');
      }
      if (existingRun) {
        const runMoved = parseJson(existingRun.moved, []) || [];
        const runVetoes = parseJson(existingRun.vetoes, []) || [];
        const vetoedIds = new Set((Array.isArray(runVetoes) ? runVetoes : []).map((v) => v && v.task_id));
        const activeMove = (Array.isArray(runMoved) ? runMoved : []).find((m) => m && !vetoedIds.has(m.task_id));
        if (activeMove) {
          // One move per idle check-in: a repeated pickup returns no new task until the
          // already-picked candidate is vetoed.
          db.exec('COMMIT');
          return { task: null, run_id: runId, claimed: false, cap_hit: null };
        }
      }
      const goals = db.prepare('SELECT * FROM goals WHERE workspace_id = ?').all(wid);
      const tasks = db.prepare('SELECT * FROM tasks WHERE workspace_id = ?').all(wid);
      const openItemRows = db.prepare(
        `SELECT DISTINCT task_id FROM action_items WHERE workspace_id = ? AND status IN ('open', 'deferred')`
      ).all(wid);
      const openItemTaskIds = new Set(openItemRows.map((r) => r.task_id));
      const plan = buildScanPlan({
        tasks, goals, openItemTaskIds, nowMs, trigger: 'idle_checkin', agent: agentName,
        modeGoalId: modeGoal.id,
      });
      const chosenNow = chosen ? plan.candidates.find((c) => c.task_id === chosen.task_id) || null : null;
      if (chosen && !chosenNow) {
        throw new HttpError(409, 'Task was already claimed', { task_id: chosen.task_id }, 'task_claimed');
      }
      const dailyRemaining = Math.max(0, PULL_FORWARD_DAILY_CAP - dailyMovesUsed(allRuns, now));
      const resolvedRunId = runId || newId('pfp');
      if (!chosenNow) {
        if (!existingRun) {
          insertPullForwardRun({
            id: newId('pfr'), run_id: resolvedRunId, mode_goal_id: modeGoal.id, trigger: 'idle_checkin', agent: agentName,
            mode: 'auto', started_at: now, ended_at: now, tasks_scanned: plan.tasks_scanned,
            eligible_count: plan.candidates.length, moved: [], skipped: plan.skipped,
            deferred_cap: dailyRemaining <= 0 ? plan.candidates.map((c) => ({ ...c, reason: 'deferred_cap' })) : [],
            errors: [], late_by_minutes: 0, eligible: plan.candidates,
            skipped_tasks: plan.skipped_tasks, goal_reports: [], vetoes: [], created_at: now,
          });
        }
        db.exec('COMMIT');
        return { task: null, run_id: resolvedRunId, claimed: false, cap_hit: dailyRemaining <= 0 ? 'daily' : null };
      }
      if (dailyRemaining <= 0) {
        if (!existingRun) {
          insertPullForwardRun({
            id: newId('pfr'), run_id: resolvedRunId, mode_goal_id: modeGoal.id, trigger: 'idle_checkin', agent: agentName,
            mode: 'auto', started_at: now, ended_at: now, tasks_scanned: plan.tasks_scanned,
            eligible_count: plan.candidates.length, moved: [], skipped: plan.skipped,
            deferred_cap: plan.candidates.map((c) => ({ ...c, reason: 'deferred_cap' })),
            errors: [], late_by_minutes: 0, eligible: plan.candidates,
            skipped_tasks: plan.skipped_tasks, goal_reports: [], vetoes: [], created_at: now,
          });
        }
        db.exec('COMMIT');
        return { task: null, run_id: resolvedRunId, claimed: false, cap_hit: 'daily' };
      }
      const taskRow = getTaskRow(chosenNow.task_id);
      const claimed = !taskRow.owner_agent;
      db.prepare(
        `UPDATE tasks SET next_check_at = ?, owner_agent = ? WHERE id = ? AND workspace_id = ?`
      ).run(now, claimed ? agentName : taskRow.owner_agent, taskRow.id, wid);
      logEvent({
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
        const vetoes = parseJson(existingRun.vetoes, []) || [];
        db.prepare(
          `UPDATE pull_forward_runs SET moved = ?, eligible_count = ?, tasks_scanned = ?,
             skipped = ?, skipped_tasks = ?, ended_at = ? WHERE id = ? AND workspace_id = ?`
        ).run(
          JSON.stringify(moved), plan.candidates.length, plan.tasks_scanned,
          JSON.stringify(plan.skipped), JSON.stringify(plan.skipped_tasks), now,
          existingRun.id, wid
        );
        void vetoes;
      } else {
        insertPullForwardRun({
          id: newId('pfr'), run_id: resolvedRunId, mode_goal_id: modeGoal.id, trigger: 'idle_checkin', agent: agentName,
          mode: 'auto', started_at: now, ended_at: now, tasks_scanned: plan.tasks_scanned,
          eligible_count: plan.candidates.length, moved: [movedEntry], skipped: plan.skipped,
          deferred_cap: plan.candidates.slice(1).map((c) => ({ ...c, reason: 'deferred_cap' })),
          errors: [], late_by_minutes: 0, eligible: plan.candidates,
          skipped_tasks: plan.skipped_tasks, goal_reports: [], vetoes: [], created_at: now,
        });
      }
      db.exec('COMMIT');
      return { task: getTaskRow(taskRow.id), run_id: resolvedRunId, claimed };
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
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

  function vetoPullForward({
    runId, taskId, reason, outcome = null, condition = null, timeoutAt = null,
    agent = null, now = nowIso(),
  } = {}) {
    if (!runId) throw new HttpError(400, 'run_id is required');
    if (!taskId) throw new HttpError(400, 'task_id is required');
    if (!reason || typeof reason !== 'string') throw new HttpError(400, 'reason is required');
    const normalizedOutcome = normalizeVetoOutcome(outcome);
    let conditionText = null;
    if (normalizedOutcome === 'waiting_on_condition') {
      if (condition !== null && condition !== undefined) {
        conditionText = JSON.stringify(condition);
      }
      if (!conditionText || conditionText === 'null' || conditionText === '""') {
        throw new HttpError(400, 'condition is required for waiting_on_condition', undefined, 'condition_required');
      }
      if (!timeoutAt || !Number.isFinite(Date.parse(timeoutAt))) {
        throw new HttpError(400, 'timeout_at is required for waiting_on_condition', undefined, 'timeout_at_required');
      }
    }
    db.exec('BEGIN IMMEDIATE');
    try {
      const wsRow = db.prepare('SELECT * FROM workspaces WHERE id = ?').get(wid);
      if (!wsRow || Number(wsRow.pull_forward_mode) !== 1) {
        throw new HttpError(409, 'Pull forward mode is not enabled', undefined, 'pull_forward_disabled');
      }
      const modeGoal = findActiveModeGoal();
      if (!modeGoal) {
        throw new HttpError(409, 'Pull forward mode is not enabled', undefined, 'pull_forward_disabled');
      }
      const run = getPullForwardRunByRunId(runId);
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
      const task = getTaskRow(taskId);
      if (!task) throw new HttpError(404, 'Task not found');
      if (TERMINAL_STATES.has(task.state)) {
        throw new HttpError(409, `Cannot veto a task in state ${task.state}`);
      }
      if (isSystemTask(task)) {
        throw new HttpError(409, 'System task is locked', undefined, 'system_task_locked');
      }
      let actionItem = null;
      if (normalizedOutcome === 'waiting_on_condition') {
        if (task.state !== 'waiting_on_condition') {
          if (!['scheduled', 'blocked_on_owner'].includes(task.state)) {
            throw new HttpError(409, `Cannot move task from ${task.state} to waiting_on_condition`);
          }
          db.prepare(
            `UPDATE tasks SET state = 'waiting_on_condition', condition = ?, timeout_at = ?,
               next_check_at = ?, updated_at = ? WHERE id = ? AND workspace_id = ?`
          ).run(conditionText, timeoutAt, timeoutAt, now, taskId, wid);
          logEvent({
            taskId, type: 'task_transitioned', actor: agent || PULL_FORWARD_ACTOR,
            data: {
              from: task.state, to: 'waiting_on_condition', reason: 'pull_forward_veto',
              run_id: runId, veto_reason: reason, condition: conditionText, timeout_at: timeoutAt,
            },
            at: now,
          });
        } else {
          db.prepare(
            `UPDATE tasks SET condition = ?, timeout_at = ?, next_check_at = ?, updated_at = ?
             WHERE id = ? AND workspace_id = ?`
          ).run(conditionText, timeoutAt, timeoutAt, now, taskId, wid);
        }
      } else {
        const dedupeKey = `pull_forward_veto:${runId}:${taskId}`;
        const created = createActionItem(taskId, {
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
      const vetoes = parseJson(run.vetoes, []) || [];
      const veto = {
        task_id: taskId, reason, outcome: normalizedOutcome, agent: agent || null, at: now,
        ...(normalizedOutcome === 'waiting_on_condition'
          ? { condition: conditionText, timeout_at: timeoutAt }
          : { action_item_id: actionItem ? actionItem.id : null }),
      };
      vetoes.push(veto);
      db.prepare('UPDATE pull_forward_runs SET vetoes = ?, ended_at = ? WHERE id = ? AND workspace_id = ?')
        .run(JSON.stringify(vetoes), now, run.id, wid);
      logEvent({
        taskId, type: 'pull_forward_veto', actor: agent || PULL_FORWARD_ACTOR,
        data: {
          reason, outcome: normalizedOutcome, run_id: runId,
          ...(actionItem ? { action_item_id: actionItem.id } : {}),
        },
        at: now,
      });
      db.exec('COMMIT');
      return { run: getPullForwardRunByRunId(runId), veto };
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  function pullForwardMetrics({ now = nowIso() } = {}) {
    const runs = db.prepare(
      'SELECT * FROM pull_forward_runs WHERE workspace_id = ? ORDER BY started_at ASC, created_at ASC'
    ).all(wid);
    const taskEvents = db.prepare(
      `SELECT * FROM task_events WHERE workspace_id = ? AND type IN ('task_transitioned', 'pulled_forward')`
    ).all(wid);
    const tasks = db.prepare('SELECT * FROM tasks WHERE workspace_id = ?').all(wid);
    return computePullForwardMetrics({ runs, taskEvents, tasks, nowMs: Date.parse(now) });
  }

  // --- Flows M1 (PRD v1 §5.2/§5.3) -----------------------------------------

  function flowRowOut(row) {
    if (!row) return null;
    return {
      ...row,
      metadata: parseMetadataValue(row.metadata_json),
      layout: parseLayoutValue(row.layout_json),
      definition: parseDefinition(row),
      desired_schedule: parseDesiredScheduleValue(row.desired_schedule),
      is_public: Boolean(row.is_public),
      published_at: row.published_at ?? null,
    };
  }

  function versionRowOut(row) {
    if (!row) return null;
    return { ...row, definition: parseDefinition(row) };
  }

  function getFlowRow(id) {
    return flowRowOut(db.prepare('SELECT * FROM flows WHERE id = ? AND workspace_id = ?').get(id, wid));
  }

  function listFlows() {
    return db.prepare(
      'SELECT * FROM flows WHERE workspace_id = ? ORDER BY updated_at DESC, id DESC'
    ).all(wid).map(flowRowOut);
  }

  function listFlowsUpdatedSince({ t, id = '', limit = 101 } = {}) {
    return db.prepare(
      `SELECT * FROM flows
       WHERE workspace_id = ? AND (updated_at > ? OR (updated_at = ? AND id > ?))
       ORDER BY updated_at ASC, id ASC LIMIT ?`
    ).all(wid, t, t, id, limit).map(flowRowOut);
  }

  function getFlowStepMetadata(flowId) {
    const rows = db.prepare(
      'SELECT * FROM flow_step_metadata WHERE flow_id = ? ORDER BY step_id ASC'
    ).all(flowId);
    const out = {};
    for (const row of rows) out[row.step_id] = parseMetadataValue(row.metadata_json);
    return out;
  }

  function upsertFlowStepMetadata(flowId, entries, now) {
    for (const entry of entries || []) {
      db.prepare(
        `INSERT INTO flow_step_metadata (flow_id, step_id, metadata_json, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(flow_id, step_id) DO UPDATE SET
           metadata_json = excluded.metadata_json, updated_at = excluded.updated_at`
      ).run(flowId, entry.step_id, JSON.stringify(parseMetadataValue(entry.metadata)), now);
    }
  }

  function setFlowStepMetadata(flowId, entries, { now = nowIso() } = {}) {
    db.exec('BEGIN IMMEDIATE');
    try {
      upsertFlowStepMetadata(flowId, entries, now);
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
    return getFlowStepMetadata(flowId);
  }

  function patchFlowMetadata(flowId, metadata, { now = nowIso() } = {}) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const current = db.prepare('SELECT * FROM flows WHERE id = ? AND workspace_id = ?').get(flowId, wid);
      if (!current || current.archived_at) {
        db.exec('ROLLBACK');
        return null;
      }
      db.prepare(
        'UPDATE flows SET metadata_json = ?, updated_at = ? WHERE id = ? AND workspace_id = ?'
      ).run(JSON.stringify(parseMetadataValue(metadata)), now, flowId, wid);
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
    return getFlowRow(flowId);
  }

  function createFlow({
    id, name, goal_id, description = null, runner_agent, definition, desired_schedule = null,
    metadata = {}, stepMetadata = [], is_public = false, published_at = null,
    created_by = null, now = nowIso(),
  }) {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(
        `INSERT INTO flows (id, workspace_id, name, goal_id, description, runner_agent, version,
           definition_json, metadata_json, desired_schedule, is_public, published_at, created_by,
           created_at, updated_at, archived_at)
         VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`
      ).run(
        id, wid, name, goal_id ?? null, description ?? null, runner_agent,
        JSON.stringify(definition), JSON.stringify(parseMetadataValue(metadata)),
        desired_schedule === null ? null : JSON.stringify(desired_schedule),
        is_public ? 1 : 0, published_at ?? null, created_by, now, now,
      );
      db.prepare(
        'INSERT INTO flow_versions (flow_id, version, definition_json, created_at) VALUES (?, 1, ?, ?)'
      ).run(id, JSON.stringify(definition), now);
      upsertFlowStepMetadata(id, stepMetadata, now);
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
    return getFlowRow(id);
  }

  function patchFlow(id, {
    name, goal_id, description, runner_agent, definition, desired_schedule, metadata, stepMetadata,
    layout, is_public, published_at, now = nowIso(),
  }) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const current = db.prepare('SELECT * FROM flows WHERE id = ? AND workspace_id = ?').get(id, wid);
      if (!current || current.archived_at) {
        db.exec('ROLLBACK');
        return null;
      }
      const otherFieldsAbsent = name === undefined && goal_id === undefined
        && description === undefined && runner_agent === undefined
        && definition === undefined && desired_schedule === undefined;
      // A metadata-only or layout-only PATCH keeps version; a layout-only PATCH also
      // keeps updated_at (editor drags must not show up as flow changes in sync).
      const metadataOnly = metadata !== undefined && layout === undefined
        && is_public === undefined && otherFieldsAbsent;
      const layoutOnly = layout !== undefined && metadata === undefined
        && is_public === undefined && otherFieldsAbsent;
      // Toggling public visibility does not bump version, but it does bump updated_at.
      const isPublicOnly = is_public !== undefined && metadata === undefined
        && layout === undefined && otherFieldsAbsent;
      const noVersionBump = metadataOnly || layoutOnly || isPublicOnly;
      const nextVersion = noVersionBump ? Number(current.version) : Number(current.version) + 1;
      const nextUpdatedAt = layoutOnly ? current.updated_at : now;
      const nextDef = definition === undefined ? parseDefinition(current) : definition;
      const nextMetadata = metadata === undefined
        ? current.metadata_json
        : JSON.stringify(parseMetadataValue(metadata));
      const nextLayout = layout === undefined
        ? current.layout_json
        : JSON.stringify(parseLayoutValue(layout));
      const nextDesired = desired_schedule === undefined
        ? current.desired_schedule
        : (desired_schedule === null ? null : JSON.stringify(desired_schedule));
      const nextIsPublic = is_public === undefined ? (current.is_public ? 1 : 0) : (is_public ? 1 : 0);
      const nextPublishedAt = published_at === undefined
        ? (current.published_at ?? null)
        : (published_at ?? null);
      db.prepare(
        `UPDATE flows SET name = ?, goal_id = ?, description = ?, runner_agent = ?, version = ?,
           definition_json = ?, metadata_json = ?, layout_json = ?, desired_schedule = ?,
           is_public = ?, published_at = ?, updated_at = ?
         WHERE id = ? AND workspace_id = ?`
      ).run(
        name === undefined ? current.name : name,
        goal_id === undefined ? current.goal_id : (goal_id ?? null),
        description === undefined ? current.description : (description ?? null),
        runner_agent === undefined ? current.runner_agent : runner_agent,
        nextVersion,
        JSON.stringify(nextDef),
        nextMetadata,
        nextLayout,
        nextDesired,
        nextIsPublic,
        nextPublishedAt,
        nextUpdatedAt, id, wid,
      );
      if (!noVersionBump) {
        db.prepare(
          'INSERT INTO flow_versions (flow_id, version, definition_json, created_at) VALUES (?, ?, ?, ?)'
        ).run(id, nextVersion, JSON.stringify(nextDef), now);
      }
      if (stepMetadata && stepMetadata.length) upsertFlowStepMetadata(id, stepMetadata, now);
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
    return getFlowRow(id);
  }

  function getFlowImportKey(idempotencyKey) {
    const row = db.prepare(
      'SELECT flow_id FROM flow_import_keys WHERE workspace_id = ? AND idempotency_key = ?'
    ).get(wid, idempotencyKey);
    return row ? row.flow_id : null;
  }

  function setFlowImportKey(idempotencyKey, flowId, { now = nowIso() } = {}) {
    db.prepare(
      `INSERT INTO flow_import_keys (workspace_id, idempotency_key, flow_id, created_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(workspace_id, idempotency_key) DO NOTHING`
    ).run(wid, idempotencyKey, flowId, now);
  }

  function archiveFlow(id, { now = nowIso() } = {}) {
    db.exec('BEGIN IMMEDIATE');
    let revoked = [];
    try {
      const current = db.prepare('SELECT * FROM flows WHERE id = ? AND workspace_id = ?').get(id, wid);
      if (!current) {
        db.exec('ROLLBACK');
        return null;
      }
      if (!current.archived_at) {
        db.prepare('UPDATE flows SET archived_at = ?, updated_at = ? WHERE id = ? AND workspace_id = ?')
          .run(now, now, id, wid);
      }
      const active = db.prepare(
        "SELECT id FROM flow_schedules WHERE flow_id = ? AND workspace_id = ? AND status = 'active'"
      ).all(id, wid);
      for (const row of active) {
        db.prepare(
          "UPDATE flow_schedules SET status = 'revoked', revoked_at = ?, revoked_reason = 'flow_deleted' WHERE id = ?"
        ).run(now, row.id);
        revoked.push(row.id);
      }
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
    return { flow: getFlowRow(id), revoked };
  }

  function listFlowVersions(flowId) {
    return db.prepare(
      'SELECT * FROM flow_versions WHERE flow_id = ? ORDER BY version DESC'
    ).all(flowId).map(versionRowOut);
  }

  function getFlowVersion(flowId, version) {
    return versionRowOut(db.prepare(
      'SELECT * FROM flow_versions WHERE flow_id = ? AND version = ?'
    ).get(flowId, version));
  }

  function getFlowScheduleRow(flowId, scheduleId) {
    return db.prepare(
      'SELECT * FROM flow_schedules WHERE id = ? AND flow_id = ? AND workspace_id = ?'
    ).get(scheduleId, flowId, wid) || null;
  }

  function listFlowSchedules(flowId) {
    return db.prepare(
      'SELECT * FROM flow_schedules WHERE flow_id = ? AND workspace_id = ? ORDER BY registered_at DESC, id DESC'
    ).all(flowId, wid);
  }

  function createFlowSchedule(flowId, {
    id, agent_handle, agent_schedule_id, cadence_text = null, timezone = null,
    next_run_at = null, now = nowIso(),
  }) {
    db.exec('BEGIN IMMEDIATE');
    let created = false;
    let scheduleId = id;
    let superseded = [];
    try {
      const existing = db.prepare(
        `SELECT * FROM flow_schedules
         WHERE flow_id = ? AND agent_handle = ? AND agent_schedule_id = ? AND workspace_id = ?`
      ).get(flowId, agent_handle, agent_schedule_id, wid);
      if (existing) {
        scheduleId = existing.id;
        db.prepare(
          `UPDATE flow_schedules SET cadence_text = ?, timezone = ?, next_run_at = ?,
             status = 'active', last_seen_at = ?, revoked_at = NULL, revoked_reason = NULL
           WHERE id = ?`
        ).run(cadence_text, timezone, next_run_at, now, scheduleId);
      } else {
        db.prepare(
          `INSERT INTO flow_schedules (id, flow_id, workspace_id, agent_handle, agent_schedule_id,
             cadence_text, timezone, next_run_at, status, registered_at, last_seen_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`
        ).run(scheduleId, flowId, wid, agent_handle, agent_schedule_id,
          cadence_text, timezone, next_run_at, now, now);
        created = true;
      }
      const others = db.prepare(
        "SELECT id FROM flow_schedules WHERE flow_id = ? AND workspace_id = ? AND status = 'active' AND id != ?"
      ).all(flowId, wid, scheduleId);
      for (const row of others) {
        db.prepare(
          "UPDATE flow_schedules SET status = 'revoked', revoked_at = ?, revoked_reason = 'superseded' WHERE id = ?"
        ).run(now, row.id);
        superseded.push(row.id);
      }
      db.prepare('UPDATE flows SET updated_at = ? WHERE id = ? AND workspace_id = ?')
        .run(now, flowId, wid);
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
    return { schedule: getFlowScheduleRow(flowId, scheduleId), created, superseded };
  }

  function patchFlowSchedule(flowId, scheduleId, patch, { now = nowIso() } = {}) {
    db.exec('BEGIN IMMEDIATE');
    let superseded = [];
    try {
      const current = getFlowScheduleRow(flowId, scheduleId);
      if (!current) {
        db.exec('ROLLBACK');
        return null;
      }
      let status = current.status;
      let revokedAt = current.revoked_at;
      let revokedReason = current.revoked_reason;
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
      db.prepare(
        `UPDATE flow_schedules SET cadence_text = ?, timezone = ?, next_run_at = ?, status = ?,
           revoked_at = ?, revoked_reason = ?, last_seen_at = ?
         WHERE id = ? AND flow_id = ? AND workspace_id = ?`
      ).run(
        patch.cadence_text === undefined ? current.cadence_text : patch.cadence_text,
        patch.timezone === undefined ? current.timezone : patch.timezone,
        patch.next_run_at === undefined ? current.next_run_at : patch.next_run_at,
        status, revokedAt, revokedReason, now, scheduleId, flowId, wid,
      );
      if (status === 'active') {
        const others = db.prepare(
          "SELECT id FROM flow_schedules WHERE flow_id = ? AND workspace_id = ? AND status = 'active' AND id != ?"
        ).all(flowId, wid, scheduleId);
        for (const row of others) {
          db.prepare(
            "UPDATE flow_schedules SET status = 'revoked', revoked_at = ?, revoked_reason = 'superseded' WHERE id = ?"
          ).run(now, row.id);
          superseded.push(row.id);
        }
      }
      db.prepare('UPDATE flows SET updated_at = ? WHERE id = ? AND workspace_id = ?')
        .run(now, flowId, wid);
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
    return { schedule: getFlowScheduleRow(flowId, scheduleId), superseded };
  }

  function revokeFlowSchedule(flowId, scheduleId, { reason = 'agent_revoked', now = nowIso() } = {}) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const current = getFlowScheduleRow(flowId, scheduleId);
      if (!current) {
        db.exec('ROLLBACK');
        return null;
      }
      if (current.status !== 'revoked') {
        db.prepare(
          "UPDATE flow_schedules SET status = 'revoked', revoked_at = ?, revoked_reason = ? WHERE id = ?"
        ).run(now, reason, scheduleId);
      }
      db.prepare('UPDATE flows SET updated_at = ? WHERE id = ? AND workspace_id = ?')
        .run(now, flowId, wid);
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
    return { schedule: getFlowScheduleRow(flowId, scheduleId) };
  }

  function listFlowExecutionSteps(executionId) {
    return db.prepare(
      'SELECT * FROM flow_execution_steps WHERE execution_id = ? ORDER BY step_id ASC'
    ).all(executionId).map((row) => ({ ...row, output_truncated: Boolean(row.output_truncated) }));
  }

  function getFlowExecutionRow(flowId, executionId) {
    return db.prepare(
      'SELECT * FROM flow_executions WHERE id = ? AND flow_id = ? AND workspace_id = ?'
    ).get(executionId, flowId, wid) || null;
  }

  function listFlowExecutions(flowId, { limit = 30, cursor = null } = {}) {
    const rows = db.prepare(
      'SELECT * FROM flow_executions WHERE flow_id = ? AND workspace_id = ?'
    ).all(flowId, wid);
    let ordered = sortExecutionsNewestFirst(rows);
    if (cursor) {
      ordered = ordered.filter((r) => executionFollowsCursor(r, cursor));
    }
    const page = ordered.slice(0, limit);
    const hasMore = ordered.length > limit;
    return { rows: page, hasMore };
  }

  function getFlowExecution(flowId, executionId) {
    const row = getFlowExecutionRow(flowId, executionId);
    if (!row) return null;
    return { execution: row, steps: listFlowExecutionSteps(executionId) };
  }

  function requestFlowExecutionCancel(flowId, executionId, { now = nowIso() } = {}) {
    const current = getFlowExecutionRow(flowId, executionId);
    if (!current) return null;
    db.prepare(
      `UPDATE flow_executions SET cancel_requested_at = ?, updated_at = ?
       WHERE id = ? AND flow_id = ? AND workspace_id = ?`
    ).run(now, now, executionId, flowId, wid);
    return getFlowExecutionRow(flowId, executionId);
  }

  function upsertFlowExecution(flowId, agentExecutionId, report, { now = nowIso() } = {}) {
    db.exec('BEGIN IMMEDIATE');
    let applied = false;
    let executionId;
    try {
      const existing = db.prepare(
        'SELECT * FROM flow_executions WHERE flow_id = ? AND agent_execution_id = ? AND workspace_id = ?'
      ).get(flowId, agentExecutionId, wid);
      if (existing) {
        executionId = existing.id;
        if (Date.parse(report.reported_at) <= Date.parse(existing.last_reported_at)) {
          db.exec('COMMIT');
          return { applied: false, execution: existing, steps: listFlowExecutionSteps(executionId) };
        }
        db.prepare(
          `UPDATE flow_executions SET flow_version = ?, schedule_id = ?, "trigger" = ?, state = ?,
             started_at = ?, finished_at = ?, last_reported_at = ?, received_at = ?, error = ?,
             reported_by = ?, request_task_id = ?, updated_at = ?
           WHERE id = ?`
        ).run(
          report.flow_version, report.schedule_id ?? null, report.trigger, report.state,
          report.started_at ?? null, report.finished_at ?? null, report.reported_at, now,
          report.error ?? null, report.reported_by ?? null, report.request_task_id ?? null,
          now, executionId,
        );
        db.prepare('DELETE FROM flow_execution_steps WHERE execution_id = ?').run(executionId);
      } else {
        executionId = newId('flx');
        db.prepare(
          `INSERT INTO flow_executions (id, flow_id, workspace_id, flow_version, agent_execution_id,
             schedule_id, "trigger", state, started_at, finished_at, last_reported_at, received_at,
             error, reported_by, request_task_id, cancel_requested_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`
        ).run(
          executionId, flowId, wid, report.flow_version, agentExecutionId,
          report.schedule_id ?? null, report.trigger, report.state,
          report.started_at ?? null, report.finished_at ?? null, report.reported_at, now,
          report.error ?? null, report.reported_by ?? null, report.request_task_id ?? null,
          now, now,
        );
      }
      const insertStep = db.prepare(
        `INSERT INTO flow_execution_steps (execution_id, step_id, state, started_at, finished_at,
           output, output_chars, output_truncated, error, task_id, delivered_at, delivery_ref, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      for (const step of report.steps) {
        insertStep.run(
          executionId, step.step_id, step.state, step.started_at ?? null, step.finished_at ?? null,
          step.output ?? null, step.output_chars ?? 0, step.output_truncated ? 1 : 0,
          step.error ?? null, step.task_id ?? null, step.delivered_at ?? null,
          step.delivery_ref ?? null, now,
        );
      }
      db.exec('COMMIT');
      applied = true;
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
    return {
      applied,
      execution: getFlowExecutionRow(flowId, executionId),
      steps: listFlowExecutionSteps(executionId),
    };
  }
  // --- metric records (workspaces/{wid}/metrics/{metric_key}) ----------------

  function getMetricRecord(metricKey) {
    const row = db.prepare(
      'SELECT * FROM metrics WHERE workspace_id = ? AND metric_key = ?'
    ).get(wid, metricKey);
    if (!row) return null;
    return {
      key: row.metric_key,
      value: row.value === null || row.value === undefined ? null : Number(row.value),
      computed_at: row.computed_at ?? null,
      source: row.source ?? null,
      demo: Boolean(row.demo),
      daily: row.daily ? parseJson(row.daily, null) : null,
      label: row.label ?? null,
      target: row.target === null || row.target === undefined ? null : Number(row.target),
      reached_at: row.reached_at ?? null,
    };
  }

  function putMetricRecord({
    key, value, computed_at = null, source = 'refresh_job', demo = false, daily = null,
    label = null, target = null, reached_at = null, now = nowIso(),
  }) {
    if (!key) throw new HttpError(400, 'metric key is required');
    const dailyText = Array.isArray(daily) ? JSON.stringify(daily) : null;
    db.prepare(
      `INSERT INTO metrics (
         workspace_id, metric_key, value, computed_at, source, demo, daily, label, target, reached_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(workspace_id, metric_key) DO UPDATE SET
         value = excluded.value, computed_at = excluded.computed_at, source = excluded.source,
         demo = excluded.demo, daily = excluded.daily, label = excluded.label,
         target = excluded.target, reached_at = excluded.reached_at, updated_at = excluded.updated_at`
    ).run(
      wid, key, value, computed_at, source, demo ? 1 : 0, dailyText, label, target, reached_at, now,
    );
    return getMetricRecord(key);
  }

  function deleteMetricRecord(metricKey) {
    const res = db.prepare('DELETE FROM metrics WHERE workspace_id = ? AND metric_key = ?').run(wid, metricKey);
    return { removed: Number(res.changes || 0) };
  }

  function exportData() {
    return {
      goals: db.prepare('SELECT * FROM goals WHERE workspace_id = ? ORDER BY created_at ASC').all(wid),
      goal_events: db.prepare('SELECT * FROM goal_events WHERE workspace_id = ? ORDER BY id ASC').all(wid),
      tasks: db.prepare('SELECT * FROM tasks WHERE workspace_id = ? ORDER BY created_at ASC').all(wid),
      action_items: db.prepare('SELECT * FROM action_items WHERE workspace_id = ? ORDER BY created_at ASC').all(wid),
      task_events: db.prepare('SELECT * FROM task_events WHERE workspace_id = ? ORDER BY id ASC').all(wid),
      heartbeats: db.prepare('SELECT * FROM heartbeats WHERE workspace_id = ? ORDER BY ran_at ASC, id ASC').all(wid),
      report_schedules: db.prepare('SELECT * FROM report_schedules WHERE workspace_id = ? ORDER BY id ASC').all(wid).map(normalizeScheduleRow),
      goal_kpis: db.prepare('SELECT * FROM goal_kpis WHERE workspace_id = ? ORDER BY id ASC').all(wid).map(normalizeKpiRow),
      goal_kpi_snapshots: db.prepare('SELECT * FROM goal_kpi_snapshots WHERE workspace_id = ? ORDER BY id ASC').all(wid).map(normalizeKpiSnapshotRow),
      report_runs: db.prepare('SELECT * FROM report_runs WHERE workspace_id = ? ORDER BY created_at ASC, id ASC').all(wid).map(normalizeReportRunRow),
    };
  }

  // Operator bulk assign (spec v0 §5): give every unowned non-system task and every
  // unassigned open action item to one current member. Emits the same events as the
  // interactive API so the history is complete.
  function assignUnowned({ toUserId, actor = 'admin-cli', now = nowIso(), dryRun = false } = {}) {
    const target = db.prepare(
      'SELECT * FROM workspace_members WHERE workspace_id = ? AND user_id = ?'
    ).get(wid, toUserId);
    if (!target) {
      throw new HttpError(400, 'Target user is not a current workspace member', undefined, 'assignee_not_member');
    }
    const taskRows = db.prepare('SELECT * FROM tasks WHERE workspace_id = ?').all(wid);
    const taskOwner = new Map();
    const taskUpdates = [];
    let systemTasks = 0;
    let alreadyOwned = 0;
    for (const t of taskRows) {
      const owner = t.owner_user_id || null;
      if (owner) alreadyOwned += 1;
      if (!owner && (t.locked || t.recurring || t.system_key)) systemTasks += 1;
      if (!owner && !t.locked && !t.recurring && !t.system_key) {
        taskUpdates.push({ id: t.id, owner_user_id: toUserId });
        taskOwner.set(t.id, toUserId);
      } else {
        taskOwner.set(t.id, owner);
      }
    }
    const itemRows = db.prepare(
      `SELECT * FROM action_items WHERE workspace_id = ? AND status IN ('open', 'deferred')`
    ).all(wid);
    const itemUpdates = [];
    for (const it of itemRows) {
      if (it.assignee_user_id) continue;
      const assignee = taskOwner.get(it.task_id) || toUserId;
      itemUpdates.push({ id: it.id, task_id: it.task_id, assignee_user_id: assignee });
    }
    const closedItems = Number(db.prepare(
      `SELECT COUNT(*) AS n FROM action_items WHERE workspace_id = ? AND status NOT IN ('open', 'deferred')`
    ).get(wid).n || 0);
    const skipped = {
      system_tasks: systemTasks,
      already_owned: alreadyOwned,
      closed_items: closedItems,
    };
    if (dryRun) {
      return {
        tasks_assigned: taskUpdates.length,
        action_items_assigned: itemUpdates.length,
        skipped,
      };
    }
    db.exec('BEGIN IMMEDIATE');
    try {
      const updateTask = db.prepare('UPDATE tasks SET owner_user_id = ? WHERE id = ? AND workspace_id = ?');
      for (const u of taskUpdates) {
        updateTask.run(u.owner_user_id, u.id, wid);
        logEvent({
          taskId: u.id,
          type: 'task_owner_set',
          actor,
          data: { old_user_id: null, new_user_id: u.owner_user_id, reason: 'assign-unowned' },
          at: now,
        });
      }
      const updateItem = db.prepare('UPDATE action_items SET assignee_user_id = ? WHERE id = ? AND workspace_id = ?');
      for (const u of itemUpdates) {
        updateItem.run(u.assignee_user_id, u.id, wid);
        logEvent({
          taskId: u.task_id,
          actionItemId: u.id,
          type: 'action_item_assigned',
          actor,
          data: { old_user_id: null, new_user_id: u.assignee_user_id, reason: 'assign-unowned' },
          at: now,
        });
      }
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
    return {
      tasks_assigned: taskUpdates.length,
      action_items_assigned: itemUpdates.length,
      skipped,
    };
  }
  // --- work-log report schedules and KPIs --------------------------------
  function getReportSchedule() {
    const row = db.prepare('SELECT * FROM report_schedules WHERE workspace_id = ?').get(wid);
    return normalizeScheduleRow(row);
  }

  function saveReportSchedule({ id = null, enabled, cadence, send_time, timezone, goal_scope, channels, now }) {
    const existing = db.prepare('SELECT * FROM report_schedules WHERE workspace_id = ?').get(wid);
    const goalScopeText = typeof goal_scope === 'string' ? goal_scope : JSON.stringify(goal_scope);
    const channelsText = typeof channels === 'string' ? channels : JSON.stringify(channels);
    const enabledAt = enabled
      ? (existing && existing.enabled && existing.enabled_at ? existing.enabled_at : now)
      : null;
    if (existing) {
      db.prepare(
        `UPDATE report_schedules
         SET enabled = ?, cadence = ?, send_time = ?, timezone = ?, goal_scope = ?, channels = ?,
             enabled_at = ?, updated_at = ?
         WHERE id = ? AND workspace_id = ?`
      ).run(enabled ? 1 : 0, cadence, send_time, timezone, goalScopeText, channelsText, enabledAt, now, existing.id, wid);
    } else {
      db.prepare(
        `INSERT INTO report_schedules (
           id, workspace_id, enabled, cadence, send_time, timezone, goal_scope, channels, enabled_at, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(id, wid, enabled ? 1 : 0, cadence, send_time, timezone, goalScopeText, channelsText, enabledAt, now, now);
    }
    return getReportSchedule();
  }

  function listGoalKpis(goalId = null) {
    const rows = goalId
      ? db.prepare(
        'SELECT * FROM goal_kpis WHERE workspace_id = ? AND goal_id = ? ORDER BY created_at ASC, id ASC'
      ).all(wid, goalId)
      : db.prepare('SELECT * FROM goal_kpis WHERE workspace_id = ? ORDER BY created_at ASC, id ASC').all(wid);
    return rows.map(normalizeKpiRow);
  }

  function getGoalKpi(id) {
    const row = db.prepare('SELECT * FROM goal_kpis WHERE workspace_id = ? AND id = ?').get(wid, id);
    return normalizeKpiRow(row);
  }

  function createGoalKpi({ id, goal_id, name, unit = null, direction = 'increase', baseline = null, target = null, source = null, source_url = null, updated_by = null, now }) {
    db.prepare(
      `INSERT INTO goal_kpis (
         id, workspace_id, goal_id, name, unit, direction, baseline, target,
         current, current_as_of, source, source_url, updated_by, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?)`
    ).run(
      id, wid, goal_id, name, unit, direction, baseline, target,
      source, source_url, updated_by, now, now,
    );
    return getGoalKpi(id);
  }

  function updateGoalKpi(id, { set = {}, now }) {
    const entries = Object.entries(set);
    if (entries.length === 0) throw new HttpError(400, 'No updatable fields provided');
    const cols = entries.map(([k]) => k);
    const values = entries.map(([, v]) => v);
    db.prepare(
      `UPDATE goal_kpis SET ${cols.map((c) => `${c} = ?`).join(', ')}, updated_at = ? WHERE id = ? AND workspace_id = ?`
    ).run(...values, now, id, wid);
    return getGoalKpi(id);
  }

  function getLatestGoalKpiSnapshotAtOrBefore(kpiId, asOf) {
    const row = db.prepare(
      `SELECT * FROM goal_kpi_snapshots
       WHERE workspace_id = ? AND kpi_id = ? AND as_of <= ?
       ORDER BY as_of DESC, recorded_at DESC, id DESC LIMIT 1`
    ).get(wid, kpiId, asOf);
    return normalizeKpiSnapshotRow(row);
  }

  function listGoalKpiSnapshots({ kpiId, asOf = null } = {}) {
    const rows = asOf
      ? db.prepare(
        `SELECT * FROM goal_kpi_snapshots
         WHERE workspace_id = ? AND kpi_id = ? AND as_of <= ?
         ORDER BY as_of ASC, recorded_at ASC, id ASC`
      ).all(wid, kpiId, asOf)
      : db.prepare(
        `SELECT * FROM goal_kpi_snapshots
         WHERE workspace_id = ? AND kpi_id = ?
         ORDER BY as_of ASC, recorded_at ASC, id ASC`
      ).all(wid, kpiId);
    return rows.map(normalizeKpiSnapshotRow);
  }

  function appendGoalKpiSnapshot({ id, kpi_id, goal_id, value, as_of, source, recorded_by = null, recorded_at }) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const kpi = getGoalKpi(kpi_id);
      if (!kpi) throw new HttpError(404, 'KPI not found');
      db.prepare(
        `INSERT INTO goal_kpi_snapshots (
           id, workspace_id, goal_id, kpi_id, value, as_of, source, recorded_by, recorded_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(id, wid, goal_id || kpi.goal_id, kpi_id, value, as_of, source, recorded_by, recorded_at);
      const latest = db.prepare(
        `SELECT * FROM goal_kpi_snapshots
         WHERE workspace_id = ? AND kpi_id = ?
         ORDER BY as_of DESC, recorded_at DESC, id DESC LIMIT 1`
      ).get(wid, kpi_id);
      db.prepare(
        `UPDATE goal_kpis
         SET current = ?, current_as_of = ?, source = ?, updated_at = ?
         WHERE id = ? AND workspace_id = ?`
      ).run(latest.value, latest.as_of, latest.source, recorded_at, kpi_id, wid);
      db.exec('COMMIT');
      return {
        kpi: getGoalKpi(kpi_id),
        snapshot: normalizeKpiSnapshotRow(
          db.prepare('SELECT * FROM goal_kpi_snapshots WHERE id = ? AND workspace_id = ?').get(id, wid)
        ),
      };
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  // --- work-log report runs -----------------------------------------------
  function getReportRun(id) {
    const row = db.prepare('SELECT * FROM report_runs WHERE workspace_id = ? AND id = ?').get(wid, id);
    return normalizeReportRunRow(row);
  }

  function listReportRuns({ scheduleId = null, limit = 50 } = {}) {
    const n = Math.min(Math.max(Math.floor(Number(limit) || 50), 1), 500);
    const rows = scheduleId
      ? db.prepare(
        `SELECT * FROM report_runs WHERE workspace_id = ? AND schedule_id = ?
         ORDER BY created_at DESC, id DESC LIMIT ?`
      ).all(wid, scheduleId, n)
      : db.prepare(
        'SELECT * FROM report_runs WHERE workspace_id = ? ORDER BY created_at DESC, id DESC LIMIT ?'
      ).all(wid, n);
    return rows.map(normalizeReportRunRow);
  }

  function getReportRunForPeriod(scheduleId, periodStart, { force = false } = {}) {
    const row = force
      ? db.prepare(
        `SELECT * FROM report_runs WHERE workspace_id = ? AND schedule_id = ? AND period_start = ?
         ORDER BY created_at DESC, id DESC LIMIT 1`
      ).get(wid, scheduleId, periodStart)
      : db.prepare(
        `SELECT * FROM report_runs
         WHERE workspace_id = ? AND schedule_id = ? AND period_start = ? AND force = 0
         ORDER BY created_at DESC, id DESC LIMIT 1`
      ).get(wid, scheduleId, periodStart);
    return normalizeReportRunRow(row);
  }

  function createReportRunIfAbsent(row) {
    db.exec('BEGIN IMMEDIATE');
    try {
      if (!row.force) {
        const existing = db.prepare(
          `SELECT * FROM report_runs
           WHERE workspace_id = ? AND schedule_id = ? AND period_start = ? AND force = 0
           ORDER BY created_at DESC, id DESC LIMIT 1`
        ).get(wid, row.schedule_id, row.period_start);
        if (existing) {
          db.exec('COMMIT');
          return { run: normalizeReportRunRow(existing), created: false };
        }
      }
      const now = row.created_at || nowIso();
      const values = REPORT_RUN_COLUMNS.map((col) => {
        switch (col) {
          case 'workspace_id': return wid;
          case 'schedule_id': return row.schedule_id ?? null;
          case 'cadence': return row.cadence || 'weekly';
          case 'timezone': return row.timezone || 'UTC';
          case 'goal_scope': return reportRunJson(row.goal_scope, '{"mode":"all","goal_ids":[]}');
          case 'channels': return reportRunJson(row.channels, '{"mail":{"enabled":false,"to":[]},"chat":{"enabled":false,"target":null}}');
          case 'status': return row.status || 'due';
          case 'force': return row.force ? 1 : 0;
          case 'first_report': return row.first_report ? 1 : 0;
          case 'quiet': return row.quiet ? 1 : 0;
          case 'fallback': return row.fallback ? 1 : 0;
          case 'narrative_json': return reportRunJson(row.narrative_json, null);
          case 'pack_json': return reportRunJson(row.pack_json, null);
          case 'delivered_chat_ids': return reportRunJson(row.delivered_chat_ids, null);
          case 'delivery_attempts': return Number(row.delivery_attempts || 0);
          case 'created_at': return now;
          case 'updated_at': return row.updated_at || now;
          default: return row[col] ?? null;
        }
      });
      db.prepare(
        `INSERT INTO report_runs (${REPORT_RUN_COLUMNS.join(', ')})
         VALUES (${REPORT_RUN_COLUMNS.map(() => '?').join(', ')})`
      ).run(...values);
      db.exec('COMMIT');
      return { run: getReportRun(row.id), created: true };
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  function updateReportRun(id, { set = {}, now = nowIso() } = {}) {
    const allowed = new Set(REPORT_RUN_COLUMNS.filter((c) => !['id', 'workspace_id', 'created_at'].includes(c)));
    const entries = Object.entries(set).filter(([k]) => allowed.has(k));
    if (entries.length === 0) return getReportRun(id);
    const values = entries.map(([k, v]) => {
      if (REPORT_RUN_JSON_COLUMNS.has(k)) return reportRunJson(v, null);
      if (REPORT_RUN_BOOL_COLUMNS.has(k)) return v ? 1 : 0;
      if (k === 'delivery_attempts') return Number(v || 0);
      return v ?? null;
    });
    db.prepare(
      `UPDATE report_runs SET ${entries.map(([k]) => `${k} = ?`).join(', ')}, updated_at = ?
       WHERE id = ? AND workspace_id = ?`
    ).run(...values, now, id, wid);
    return getReportRun(id);
  }

  function listTaskEventsInRange({ start, end, type = null } = {}) {
    const rows = type
      ? db.prepare(
        `SELECT * FROM task_events
         WHERE workspace_id = ? AND created_at >= ? AND created_at < ? AND type = ?
         ORDER BY created_at ASC, id ASC`
      ).all(wid, start, end, type)
      : db.prepare(
        `SELECT * FROM task_events
         WHERE workspace_id = ? AND created_at >= ? AND created_at < ?
         ORDER BY created_at ASC, id ASC`
      ).all(wid, start, end);
    return rows;
  }

  function listGoalEventsInRange({ start, end, type = null } = {}) {
    const rows = type
      ? db.prepare(
        `SELECT * FROM goal_events
         WHERE workspace_id = ? AND created_at >= ? AND created_at < ? AND type = ?
         ORDER BY created_at ASC, id ASC`
      ).all(wid, start, end, type)
      : db.prepare(
        `SELECT * FROM goal_events
         WHERE workspace_id = ? AND created_at >= ? AND created_at < ?
         ORDER BY created_at ASC, id ASC`
      ).all(wid, start, end);
    return rows;
  }

  function listOpenActionItems() {
    return db.prepare(
      `SELECT * FROM action_items
       WHERE workspace_id = ? AND status = 'open'
       ORDER BY created_at ASC, id ASC`
    ).all(wid);  }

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
    assignUnowned,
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
  };
  }

  // --- workspace / auth helpers (minimal Phase 0 surface) -------------------

  function resolveWorkspace(ref) {
    if (!ref) return null;
    const row = db.prepare('SELECT * FROM workspaces WHERE id = ? OR slug = ?').get(ref, ref);
    return row || null;
  }

  // Public flow lookup by id across workspaces (Flows showcase public read). Returns
  // the flow row plus its workspace name/slug; the handler checks is_public/archived.
  function getPublicFlowById(id) {
    const row = db.prepare(
      'SELECT id, workspace_id FROM flows WHERE id = ? AND is_public = 1 AND archived_at IS NULL'
    ).get(id);
    if (!row) return null;
    const flow = forWorkspace(row.workspace_id).getFlowRow(row.id);
    if (!flow) return null;
    const workspace = resolveWorkspace(row.workspace_id);
    return {
      flow,
      workspace: workspace ? { id: workspace.id, name: workspace.name, slug: workspace.slug } : null,
    };
  }

  // Root-level metric documents (metrics/{key} and metrics/{key}_daily/{date}).
  // Firestore parity for the main workspace's external_workspaces metric.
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

  function getRootMetric(key) {
    const row = db.prepare('SELECT data FROM root_metrics WHERE metric_key = ?').get(key);
    if (!row) return null;
    return normalizeRootMetricData(key, parseJson(row.data, null));
  }

  function listRootMetricDaily(key) {
    const rows = db.prepare(
      'SELECT date, data FROM root_metric_daily WHERE metric_key = ? ORDER BY date ASC'
    ).all(key);
    const out = [];
    for (const row of rows) {
      const data = parseJson(row.data, null);
      if (!data) continue;
      const rawValue = Object.prototype.hasOwnProperty.call(data, 'value') ? data.value : data.count;
      let value = null;
      if (typeof rawValue === 'number') value = Number.isFinite(rawValue) ? rawValue : null;
      else if (typeof rawValue === 'string' && rawValue.trim() !== '') {
        const n = Number(rawValue);
        value = Number.isFinite(n) ? n : null;
      }
      if (value === null) continue;
      out.push({ date: row.date, value });
    }
    return out;
  }

  function putRootMetric({ key, data, now = nowIso() }) {
    if (!key) throw new HttpError(400, 'metric key is required');
    db.prepare(
      `INSERT INTO root_metrics (metric_key, data) VALUES (?, ?)
       ON CONFLICT(metric_key) DO UPDATE SET data = excluded.data`
    ).run(key, JSON.stringify(data || {}));
    return getRootMetric(key);
  }

  function putRootMetricDaily({ key, date, data, now = nowIso() }) {
    if (!key || !date) throw new HttpError(400, 'metric key and date are required');
    db.prepare(
      `INSERT INTO root_metric_daily (metric_key, date, data) VALUES (?, ?, ?)
       ON CONFLICT(metric_key, date) DO UPDATE SET data = excluded.data`
    ).run(key, date, JSON.stringify(data || {}));
    return { key, date, data: data || {} };
  }

  function getAttachmentRecord(id) {
    if (!id) return null;
    const row = db.prepare('SELECT * FROM attachments WHERE id = ?').get(id);
    if (!row) return null;
    return {
      id: row.id,
      workspace_id: row.workspace_id,
      action_item_id: row.action_item_id,
      object: row.object,
      content_type: row.content_type,
      size: Number(row.size),
      alt: row.alt ?? '',
      width: row.width === null || row.width === undefined ? null : Number(row.width),
      height: row.height === null || row.height === undefined ? null : Number(row.height),
      created_at: row.created_at,
    };
  }

  function listAttachmentsByWorkspace(workspaceId) {
    return db.prepare('SELECT * FROM attachments WHERE workspace_id = ? ORDER BY created_at ASC').all(workspaceId);
  }

  function getReportRunById(id) {
    if (!id) return null;
    const row = db.prepare('SELECT * FROM report_runs WHERE id = ?').get(id);
    return normalizeReportRunRow(row);
  }

  function ensureDefaultWorkspace() {
    const existing = db.prepare('SELECT * FROM workspaces WHERE id = ?').get(DEFAULT_WORKSPACE_ID);
    if (existing) {
      ensureMiscGoalRow(DEFAULT_WORKSPACE_ID);
      return existing;
    }
    const now = nowIso();
    db.prepare(
      'INSERT INTO workspaces (id, name, slug, created_by, created_at) VALUES (?, ?, ?, ?, ?)'
    ).run(DEFAULT_WORKSPACE_ID, 'Default', DEFAULT_WORKSPACE_SLUG, 'system', now);
    ensureMiscGoalRow(DEFAULT_WORKSPACE_ID, now);
    return resolveWorkspace(DEFAULT_WORKSPACE_ID);
  }

  function createWorkspace({ id, name, slug, createdBy = 'cli', ownerEmail = null, ownerUserId = null, inviteId = null, now = nowIso() }) {
    db.exec('BEGIN IMMEDIATE');
    try {
      if (db.prepare('SELECT 1 AS x FROM workspaces WHERE slug = ?').get(slug)) {
        throw new HttpError(409, `Workspace slug already exists: ${slug}`, undefined, 'slug_taken');
      }
      db.prepare(
        'INSERT INTO workspaces (id, name, slug, created_by, created_at) VALUES (?, ?, ?, ?, ?)'
      ).run(id, name, slug, createdBy, now);
      ensureMiscGoalRow(id, now);
      let invite = null;
      if (ownerEmail) {
        const email = String(ownerEmail).trim().toLowerCase();
        const pending = db.prepare(
          `SELECT 1 AS x FROM invites
           WHERE workspace_id = ? AND email = ? AND accepted_at IS NULL AND revoked_at IS NULL AND expired_at IS NULL`
        ).get(id, email);
        if (pending) throw new HttpError(409, 'Pending invite already exists for email', undefined, 'invite_exists');
        const iid = inviteId || `inv_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
        const expiresAt = inviteExpiresAt(now);
        db.prepare(
          `INSERT INTO invites (id, workspace_id, email, role, invited_by, created_at, expires_at)
           VALUES (?, ?, ?, 'owner', ?, ?, ?)`
        ).run(iid, id, email, createdBy, now, expiresAt);
        invite = {
          id: iid, workspace_id: id, email, role: 'owner', invited_by: createdBy,
          created_at: now, expires_at: expiresAt,
        };
      } else if (ownerUserId) {
        db.prepare(
          `INSERT INTO workspace_members (workspace_id, user_id, role, created_at)
           VALUES (?, ?, 'owner', ?)`
        ).run(id, ownerUserId, now);
        syncWorkspaceOwners(id, now);
      }
      db.exec('COMMIT');
      return { workspace: resolveWorkspace(id), invite };
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  function renameWorkspace(workspaceId, { name, slug, now = nowIso() } = {}) {
    const norm = normalizeWorkspaceRename({ name, slug });
    db.exec('BEGIN IMMEDIATE');
    try {
      const current = db.prepare('SELECT * FROM workspaces WHERE id = ?').get(workspaceId);
      if (!current) throw new HttpError(404, 'Workspace not found');
      if (norm.slug !== current.slug) {
        const taken = db.prepare('SELECT id FROM workspaces WHERE slug = ? AND id <> ?').get(norm.slug, workspaceId);
        if (taken) {
          throw new HttpError(409, `Workspace slug already exists: ${norm.slug}`, undefined, 'slug_taken');
        }
      }
      db.prepare('UPDATE workspaces SET name = ?, slug = ? WHERE id = ?').run(norm.name, norm.slug, workspaceId);
      db.exec('COMMIT');
      return resolveWorkspace(workspaceId);
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      if (err && /UNIQUE constraint failed: workspaces\.slug/i.test(String(err.message || ''))) {
        throw new HttpError(409, `Workspace slug already exists: ${norm.slug}`, undefined, 'slug_taken');
      }
      throw err;
    }
  }

  function countWorkspaceData(workspaceId) {
    const count = (sql) => Number(db.prepare(sql).get(workspaceId)?.n || 0);
    return {
      tasks: count('SELECT COUNT(*) AS n FROM tasks WHERE workspace_id = ?'),
      goals: count('SELECT COUNT(*) AS n FROM goals WHERE workspace_id = ?'),
      action_items: count('SELECT COUNT(*) AS n FROM action_items WHERE workspace_id = ?'),
      task_events: count('SELECT COUNT(*) AS n FROM task_events WHERE workspace_id = ?'),
      goal_events: count('SELECT COUNT(*) AS n FROM goal_events WHERE workspace_id = ?'),
      heartbeats: count('SELECT COUNT(*) AS n FROM heartbeats WHERE workspace_id = ?'),
      members: count('SELECT COUNT(*) AS n FROM workspace_members WHERE workspace_id = ?'),
      invites: count('SELECT COUNT(*) AS n FROM invites WHERE workspace_id = ?'),
      api_keys: count('SELECT COUNT(*) AS n FROM api_keys WHERE workspace_id = ?'),
      attachments: count('SELECT COUNT(*) AS n FROM attachments WHERE workspace_id = ?'),
      flows: count('SELECT COUNT(*) AS n FROM flows WHERE workspace_id = ?'),
      flow_step_metadata: count(
        'SELECT COUNT(*) AS n FROM flow_step_metadata WHERE flow_id IN (SELECT id FROM flows WHERE workspace_id = ?)'
      ),
      flow_schedules: count('SELECT COUNT(*) AS n FROM flow_schedules WHERE workspace_id = ?'),
      flow_executions: count('SELECT COUNT(*) AS n FROM flow_executions WHERE workspace_id = ?'),
      metrics: count('SELECT COUNT(*) AS n FROM metrics WHERE workspace_id = ?'),
      report_schedules: count('SELECT COUNT(*) AS n FROM report_schedules WHERE workspace_id = ?'),
      goal_kpis: count('SELECT COUNT(*) AS n FROM goal_kpis WHERE workspace_id = ?'),
      goal_kpi_snapshots: count('SELECT COUNT(*) AS n FROM goal_kpi_snapshots WHERE workspace_id = ?'),
      report_runs: count('SELECT COUNT(*) AS n FROM report_runs WHERE workspace_id = ?'),      locks: 0,
      summary: 0,
    };
  }

  // Startup migration / idempotent ensure for every existing workspace.
  function ensureMiscGoals({ now = nowIso() } = {}) {
    const rows = db.prepare('SELECT id FROM workspaces').all();
    return rows.map((row) => ({ workspace_id: row.id, goal: ensureMiscGoalRow(row.id, now) }));
  }

  // Hard-delete a workspace and all tenant data. Used by the operator CLI for the
  // privacy-policy deletion commitment (docs/workspace-delete-runbook.md). Audit events
  // are the security log and follow their own 12-month retention; this appends a
  // workspace.delete event instead of deleting the log. Global users are not removed
  // (account deletion is a separate request), only their membership in this workspace.
  async function deleteWorkspace(workspaceId, {
    actor = 'admin-cli', requestId = null, dryRun = false, now = nowIso(), keepRegistry = false,
  } = {}) {
    const current = db.prepare('SELECT * FROM workspaces WHERE id = ?').get(workspaceId);
    if (!current) throw new HttpError(404, 'Workspace not found');
    const workspace = { id: current.id, name: current.name, slug: current.slug };
    if (dryRun) {
      return {
        workspace, dry_run: true, deleted: countWorkspaceData(workspaceId),
        audit_event_id: null, deleted_at: null,
      };
    }
    // Objects first: if storage deletion fails, the metadata remains and a retry
    // still finds every object. Firestore's delete path uses the same order.
    if (attachmentStorage) {
      await attachmentStorage.deletePrefix(`workspaces/${workspaceId}/`);
    }
    db.exec('BEGIN IMMEDIATE');
    let counts;
    let audit;
    try {
      counts = countWorkspaceData(workspaceId);
      const del = (table) => db.prepare(`DELETE FROM ${table} WHERE workspace_id = ?`).run(workspaceId);
      // SEC-02: revoke/delete workspace API keys first.
      del('api_keys');
      // action_items references tasks(id); delete children before parents.
      del('action_items');
      del('attachments');
      del('metrics');
      del('tasks');
      del('goals');
      // Flows: steps reference executions, executions/schedules/versions reference flows.
      db.prepare(
        'DELETE FROM flow_execution_steps WHERE execution_id IN (SELECT id FROM flow_executions WHERE workspace_id = ?)'
      ).run(workspaceId);
      del('flow_executions');
      del('flow_schedules');
      db.prepare(
        'DELETE FROM flow_step_metadata WHERE flow_id IN (SELECT id FROM flows WHERE workspace_id = ?)'
      ).run(workspaceId);
      db.prepare('DELETE FROM flow_versions WHERE flow_id IN (SELECT id FROM flows WHERE workspace_id = ?)')
        .run(workspaceId);
      del('flows');
      del('task_events');
      del('goal_events');
      del('heartbeats');
      del('report_schedules');
      del('goal_kpis');
      del('goal_kpi_snapshots');
      del('report_runs');
      if (!keepRegistry) del('workspace_members');
      if (!keepRegistry) del('invites');
      if (!keepRegistry) db.prepare('DELETE FROM workspaces WHERE id = ?').run(workspaceId);
      audit = appendAuditEvent({
        workspaceId,
        actor,
        action: 'workspace.delete',
        target: workspaceId,
        requestId,
        metadata: { workspace_id: workspaceId, name: workspace.name, slug: workspace.slug, counts },
        now,
      });
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
    // SEC-02: post-delete recount; Spaces refuses to delete the registry while
    // any tenant row remains.
    const after = countWorkspaceData(workspaceId);
    let remaining = after.tasks + after.goals + after.action_items + after.task_events
      + after.goal_events + after.heartbeats + after.api_keys + after.attachments
      + after.flows + after.flow_step_metadata + after.flow_schedules + after.flow_executions
      + after.metrics;
    if (!keepRegistry) remaining += after.members + after.invites;
    return {
      workspace, dry_run: false, deleted: counts, remaining, audit_event_id: audit.id, deleted_at: now,
    };
  }

  function createInvite(workspaceId, { id, email, role = 'member', invitedBy = 'cli', now = nowIso(), expiresAt = null }) {
    const normalized = String(email).trim().toLowerCase();
    const expires = expiresAt || inviteExpiresAt(now);
    db.exec('BEGIN IMMEDIATE');
    try {
      const existing = db.prepare(
        `SELECT * FROM invites
         WHERE workspace_id = ? AND email = ? AND accepted_at IS NULL AND revoked_at IS NULL AND expired_at IS NULL`
      ).get(workspaceId, normalized);
      if (existing) {
        if (!inviteIsExpired(existing, now)) {
          throw new HttpError(409, 'Pending invite already exists for email', undefined, 'invite_exists');
        }
        // Expired pending invite no longer blocks a fresh invite.
        db.prepare('UPDATE invites SET expired_at = ? WHERE id = ?').run(now, existing.id);
      }
      db.prepare(
        `INSERT INTO invites (id, workspace_id, email, role, invited_by, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      ).run(id, workspaceId, normalized, role, invitedBy, now, expires);
      db.exec('COMMIT');
      return db.prepare('SELECT * FROM invites WHERE id = ?').get(id);
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  function listPendingInvitesByEmail(email, { now = nowIso() } = {}) {
    const normalized = String(email).trim().toLowerCase();
    return db.prepare(
      `SELECT * FROM invites
       WHERE email = ? AND accepted_at IS NULL AND revoked_at IS NULL AND expired_at IS NULL
         AND expires_at IS NOT NULL AND expires_at > ?
       LIMIT 20`
    ).all(normalized, now);
  }

  function claimInvite(workspaceId, inviteId, { userId, email, now = nowIso() }) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const invite = db.prepare('SELECT * FROM invites WHERE id = ? AND workspace_id = ?').get(inviteId, workspaceId);
      if (!invite) throw new HttpError(404, 'Invite not found');
      if (invite.accepted_at || invite.revoked_at) throw new HttpError(409, 'Invite is not pending');
      if (inviteIsExpired(invite, now)) {
        throw new HttpError(409, 'Invite has expired', undefined, 'invite_expired');
      }
      if (String(email).trim().toLowerCase() !== invite.email) throw new HttpError(403, 'Invite email mismatch');
      const member = db.prepare('SELECT * FROM workspace_members WHERE workspace_id = ? AND user_id = ?').get(workspaceId, userId);
      if (!member) {
        db.prepare(
          `INSERT INTO workspace_members (workspace_id, user_id, role, created_at) VALUES (?, ?, ?, ?)`
        ).run(workspaceId, userId, invite.role, now);
      }
      db.prepare('UPDATE invites SET accepted_at = ? WHERE id = ?').run(now, inviteId);
      syncWorkspaceOwners(workspaceId, now);
      db.exec('COMMIT');
      return { invite: db.prepare('SELECT * FROM invites WHERE id = ?').get(inviteId), member_created: !member };
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  function revokeInvite(workspaceId, inviteId, { now = nowIso() } = {}) {
    const invite = db.prepare('SELECT * FROM invites WHERE id = ? AND workspace_id = ?').get(inviteId, workspaceId);
    if (!invite) throw new HttpError(404, 'Invite not found');
    db.prepare('UPDATE invites SET revoked_at = ? WHERE id = ?').run(now, inviteId);
    return db.prepare('SELECT * FROM invites WHERE id = ?').get(inviteId);
  }

  // Cleanup path: mark pending invites whose expiry passed. Expired invites are already
  // excluded from pending lookups and claims; this keeps the list/UI and audit clean.
  function pruneExpiredInvites({ now = nowIso() } = {}) {
    const res = db.prepare(
      `UPDATE invites SET expired_at = ?
       WHERE accepted_at IS NULL AND revoked_at IS NULL AND expired_at IS NULL
         AND (expires_at IS NULL OR expires_at <= ?)`
    ).run(now, now);
    return { expired: Number(res.changes || 0) };
  }

  // Shared fixed-window limiter (same contract as spaces-store-sqlite) so both
  // Cloud Run instances contend on the same row.
  function hitRateLimit({ key, windowMs, max, now: at = nowIso() }) {
    const nowMs = Date.parse(at);
    db.exec('BEGIN IMMEDIATE');
    try {
      const row = db.prepare('SELECT * FROM rate_limits WHERE key = ?').get(key);
      let windowStart = row ? Number(row.window_start) : nowMs;
      let count = row ? Number(row.count || 0) : 0;
      if (!row || nowMs - windowStart >= windowMs) {
        windowStart = nowMs;
        count = 0;
      }
      if (count >= max) {
        db.exec('COMMIT');
        return {
          allowed: false,
          retryAfter: Math.max(1, Math.ceil((windowStart + windowMs - nowMs) / 1000)),
          count,
        };
      }
      count += 1;
      db.prepare(
        `INSERT INTO rate_limits (key, window_start, count) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET window_start = excluded.window_start, count = excluded.count`
      ).run(key, windowStart, count);
      db.exec('COMMIT');
      return { allowed: true, retryAfter: 0, count };
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  function listMembers(workspaceId) {
    return db.prepare('SELECT * FROM workspace_members WHERE workspace_id = ? ORDER BY created_at ASC').all(workspaceId);
  }

  function setMemberRole(workspaceId, userId, role, { now = nowIso() } = {}) {
    if (!['owner', 'member'].includes(role)) throw new HttpError(400, 'role must be owner or member');
    db.exec('BEGIN IMMEDIATE');
    try {
      const member = db.prepare('SELECT * FROM workspace_members WHERE workspace_id = ? AND user_id = ?').get(workspaceId, userId);
      if (!member) throw new HttpError(404, 'Member not found');
      if (member.role === 'owner' && role !== 'owner') {
        const owners = db.prepare(
          "SELECT user_id FROM workspace_members WHERE workspace_id = ? AND role = 'owner' LIMIT 2"
        ).all(workspaceId);
        if (owners.length <= 1) {
          throw new HttpError(409, 'Cannot demote the last owner of a workspace', undefined, 'last_owner');
        }
      }
      db.prepare('UPDATE workspace_members SET role = ? WHERE workspace_id = ? AND user_id = ?').run(role, workspaceId, userId);
      syncWorkspaceOwners(workspaceId, now);
      db.exec('COMMIT');
      return db.prepare('SELECT * FROM workspace_members WHERE workspace_id = ? AND user_id = ?').get(workspaceId, userId);
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  function removeMember(workspaceId, userId, { now = nowIso() } = {}) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const member = db.prepare('SELECT * FROM workspace_members WHERE workspace_id = ? AND user_id = ?').get(workspaceId, userId);
      if (!member) throw new HttpError(404, 'Member not found');
      if (member.role === 'owner') {
        const owners = db.prepare(
          "SELECT user_id FROM workspace_members WHERE workspace_id = ? AND role = 'owner' LIMIT 2"
        ).all(workspaceId);
        if (owners.length <= 1) {
          throw new HttpError(409, 'Cannot remove the last owner of a workspace', undefined, 'last_owner');
        }
      }
      const user = db.prepare('SELECT email FROM users WHERE id = ?').get(userId);
      const email = user && user.email ? String(user.email).toLowerCase() : null;
      db.prepare('DELETE FROM workspace_members WHERE workspace_id = ? AND user_id = ?').run(workspaceId, userId);
      // Offboarding: revoke every session for this user and every key in this workspace
      // they created, in the same transaction as the membership removal.
      const sessionRes = db.prepare(
        'UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL'
      ).run(now, userId);
      db.prepare(
        `UPDATE api_keys SET revoked_at = ?
         WHERE workspace_id = ? AND revoked_at IS NULL
           AND (created_by = ? OR (created_by IS NOT NULL AND lower(created_by) = ?))`
      ).run(now, workspaceId, userId, email);
      syncWorkspaceOwners(workspaceId, now);
      db.exec('COMMIT');
      return { removed: true, revoked_sessions: Number(sessionRes.changes || 0) };
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  function createApiKey({ id, workspaceId, keyHash, prefix, label, scopes = null, createdBy, now = nowIso() }) {
    const scopesJson = Array.isArray(scopes) ? JSON.stringify(scopes) : null;
    db.prepare(
      `INSERT INTO api_keys (id, workspace_id, key_hash, prefix, label, scopes, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(id, workspaceId, keyHash, prefix, label, scopesJson, createdBy, now);
    return db.prepare('SELECT * FROM api_keys WHERE id = ?').get(id);
  }

  function revokeApiKey(workspaceId, keyId, { now = nowIso() } = {}) {
    const key = db.prepare('SELECT * FROM api_keys WHERE id = ? AND workspace_id = ?').get(keyId, workspaceId);
    if (!key) throw new HttpError(404, 'API key not found');
    db.prepare('UPDATE api_keys SET revoked_at = ? WHERE id = ?').run(now, keyId);
    return db.prepare('SELECT * FROM api_keys WHERE id = ?').get(keyId);
  }

  function listApiKeys(workspaceId) {
    return db.prepare('SELECT * FROM api_keys WHERE workspace_id = ? ORDER BY created_at DESC').all(workspaceId);
  }

  function findApiKeysByPrefix(prefix) {
    return db.prepare('SELECT * FROM api_keys WHERE prefix = ?').all(prefix);
  }

  function touchApiKey(keyId, { now = nowIso() } = {}) {
    db.prepare('UPDATE api_keys SET last_used_at = ? WHERE id = ?').run(now, keyId);
    return db.prepare('SELECT * FROM api_keys WHERE id = ?').get(keyId) || null;
  }

  // Keys M0.2: unified workspace_keys read path (Spaces is the only writer).
  function workspaceKeyRow(row) {
    if (!row) return null;
    let scopes = [];
    if (Array.isArray(row.scopes)) {
      scopes = row.scopes.filter((s) => typeof s === 'string');
    } else if (typeof row.scopes === 'string') {
      try {
        const parsed = JSON.parse(row.scopes);
        scopes = Array.isArray(parsed) ? parsed.filter((s) => typeof s === 'string') : [];
      } catch {
        scopes = [];
      }
    }
    return { ...row, scopes };
  }

  function findWorkspaceKeysByPrefix(prefix) {
    return db.prepare('SELECT * FROM workspace_keys WHERE prefix = ?').all(prefix).map(workspaceKeyRow);
  }

  function touchWorkspaceKey(keyId, { now = nowIso() } = {}) {
    db.prepare('UPDATE workspace_keys SET last_used_at = ? WHERE id = ?').run(now, keyId);
    return workspaceKeyRow(db.prepare('SELECT * FROM workspace_keys WHERE id = ?').get(keyId)) || null;
  }

  // --- users / sessions / oidc states (Phase 1) ------------------------------

  function getUser(userId) {
    return db.prepare('SELECT * FROM users WHERE id = ?').get(userId) || null;
  }

  function getUserByGoogleSub(googleSub) {
    return db.prepare('SELECT * FROM users WHERE google_sub = ?').get(googleSub) || null;
  }

  function getUserByEmail(email) {
    const normalized = String(email || '').trim().toLowerCase();
    return db.prepare('SELECT * FROM users WHERE email = ?').get(normalized) || null;
  }

  function upsertUser({ googleSub, email, name = null, now = nowIso() }) {
    if (!googleSub) throw new HttpError(400, 'google_sub is required');
    const normalized = String(email || '').trim().toLowerCase();
    if (!normalized) throw new HttpError(400, 'email is required');
    const id = `usr_${sha256Hex(String(googleSub)).slice(0, 12)}`;
    db.exec('BEGIN IMMEDIATE');
    try {
      const existing = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
      const emailOwner = db.prepare('SELECT * FROM users WHERE email = ?').get(normalized);
      if (emailOwner && emailOwner.id !== id) {
        throw new HttpError(409, 'Email already belongs to another user', undefined, 'email_taken');
      }
      if (existing) {
        db.prepare(
          'UPDATE users SET google_sub = ?, email = ?, name = ?, last_login_at = ? WHERE id = ?'
        ).run(String(googleSub), normalized, name ?? existing.name ?? null, now, id);
      } else {
        db.prepare(
          'INSERT INTO users (id, google_sub, email, name, created_at, last_login_at) VALUES (?, ?, ?, ?, ?, ?)'
        ).run(id, String(googleSub), normalized, name ?? null, now, now);
      }
      db.exec('COMMIT');
      return getUser(id);
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  function getMembership(workspaceId, userId) {
    return db.prepare(
      'SELECT * FROM workspace_members WHERE workspace_id = ? AND user_id = ?'
    ).get(workspaceId, userId) || null;
  }

  function listUserWorkspaces(userId) {
    const rows = db.prepare(
      `SELECT wm.workspace_id, wm.role, wm.created_at AS member_created_at,
              w.id AS w_id, w.name AS w_name, w.slug AS w_slug,
              w.created_by AS w_created_by, w.created_at AS w_created_at
       FROM workspace_members wm
       JOIN workspaces w ON w.id = wm.workspace_id
       WHERE wm.user_id = ?
       ORDER BY w.name ASC, w.id ASC`
    ).all(userId);
    return rows.map((r) => ({
      workspace_id: r.workspace_id,
      role: r.role,
      created_at: r.member_created_at,
      workspace: {
        id: r.w_id,
        name: r.w_name,
        slug: r.w_slug,
        created_by: r.w_created_by,
        created_at: r.w_created_at,
      },
    }));
  }

  function listInvites(workspaceId) {
    return db.prepare(
      'SELECT * FROM invites WHERE workspace_id = ? ORDER BY created_at DESC'
    ).all(workspaceId);
  }

  function createSession({ idHash, userId, csrfToken, createdAt, expiresAt }) {
    db.prepare(
      `INSERT INTO sessions (id_hash, user_id, csrf_token, created_at, expires_at, revoked_at, last_seen_at)
       VALUES (?, ?, ?, ?, ?, NULL, NULL)`
    ).run(idHash, userId, csrfToken, createdAt, expiresAt);
    return getSession(idHash);
  }

  function getSession(idHash) {
    return db.prepare('SELECT * FROM sessions WHERE id_hash = ?').get(idHash) || null;
  }

  function revokeSession(idHash, { now = nowIso() } = {}) {
    db.prepare('UPDATE sessions SET revoked_at = ? WHERE id_hash = ? AND revoked_at IS NULL').run(now, idHash);
    return getSession(idHash);
  }

  function touchSession(idHash, { now = nowIso() } = {}) {
    db.prepare('UPDATE sessions SET last_seen_at = ? WHERE id_hash = ?').run(now, idHash);
  }

  function createOidcState({ stateHash, nonce, codeVerifier, redirectTo, bindingHash = null, createdAt, expiresAt }) {
    db.prepare(
      `INSERT INTO oidc_states (state_hash, nonce, code_verifier, binding_hash, redirect_to, created_at, expires_at, used_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`
    ).run(stateHash, nonce, codeVerifier, bindingHash, redirectTo ?? '/', createdAt, expiresAt);
  }

  function consumeOidcState(stateHash, { now = nowIso() } = {}) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const row = db.prepare('SELECT * FROM oidc_states WHERE state_hash = ?').get(stateHash);
      if (!row || row.used_at || row.expires_at <= now) {
        db.exec('ROLLBACK');
        return null;
      }
      // Single-use: delete immediately so consumed states cannot accumulate.
      db.prepare('DELETE FROM oidc_states WHERE state_hash = ?').run(stateHash);
      db.exec('COMMIT');
      return { ...row };
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  function pruneOidcStates({ now = nowIso() } = {}) {
    const res = db.prepare(
      'DELETE FROM oidc_states WHERE used_at IS NOT NULL OR expires_at <= ?'
    ).run(now);
    return { removed: Number(res.changes || 0) };
  }

  // --- audit trail (append-only) ---------------------------------------------

  function appendAuditEvent({
    id = null, workspaceId = null, actor = null, action, target = null,
    ip = null, requestId = null, metadata = null, now = nowIso(),
  }) {
    if (!action || typeof action !== 'string') throw new HttpError(400, 'audit action is required');
    const rowId = id || newId('aud');
    db.prepare(
      `INSERT INTO audit_events (id, workspace_id, actor, action, target, ip, request_id, metadata, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      rowId, workspaceId, actor, action, target, ip, requestId,
      metadata === null || metadata === undefined ? null : jsonText(metadata), now
    );
    return {
      id: rowId, workspace_id: workspaceId, actor, action, target, ip,
      request_id: requestId, metadata, created_at: now,
    };
  }

  function listAuditEvents(workspaceId = null, { limit = 100 } = {}) {
    const n = Math.min(Math.max(Math.floor(Number(limit) || 100), 1), 1000);
    const rows = workspaceId
      ? db.prepare(
        `SELECT * FROM audit_events WHERE workspace_id = ? ORDER BY created_at DESC, id DESC LIMIT ?`
      ).all(workspaceId, n)
      : db.prepare(
        'SELECT * FROM audit_events ORDER BY created_at DESC, id DESC LIMIT ?'
      ).all(n);
    return rows.map((r) => ({
      ...r,
      metadata: r.metadata === null || r.metadata === undefined ? null : parseJson(r.metadata, null),
    }));
  }

  // Retention: delete audit events older than 12 months. Batched so a large backlog
  // does not hold the write lock for long; the maintenance job drains it in a loop.
  function pruneAuditEvents({ now = nowIso(), limit = 500 } = {}) {
    const cutoff = auditRetentionCutoff(now);
    const n = Math.min(Math.max(Math.floor(Number(limit) || 500), 1), 500);
    const rows = db.prepare(
      'SELECT id FROM audit_events WHERE created_at < ? ORDER BY created_at ASC, id ASC LIMIT ?'
    ).all(cutoff, n);
    if (!rows.length) return { removed: 0, cutoff };
    const del = db.prepare('DELETE FROM audit_events WHERE id = ?');
    let removed = 0;
    db.exec('BEGIN');
    try {
      for (const row of rows) removed += Number(del.run(row.id).changes || 0);
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
    return { removed, cutoff };
  }

  const wsHandles = new Map();
  function forWorkspace(workspaceId = DEFAULT_WORKSPACE_ID) {
    const wid = workspaceId || DEFAULT_WORKSPACE_ID;
    let handle = wsHandles.get(wid);
    if (!handle) {
      handle = makeWorkspace(wid);
      wsHandles.set(wid, handle);
    }
    return handle;
  }

  return {
    kind: 'sqlite',
    db,
    dbPath: DB_PATH,
    init: async () => { ensureDefaultWorkspace(); },
    close: async () => { try { db.close(); } catch { /* ignore */ } },
    runMigrations,
    forWorkspace,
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
  };
}

function hasEvidenceSafe(value) {
  if (value === null || value === undefined) return false;
  if (typeof value === 'string') return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'object') return Object.keys(value).length > 0;
  return true;
}
