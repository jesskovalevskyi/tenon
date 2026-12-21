#!/usr/bin/env node
// Tasks service — M0 skeleton for the joint agent/human task list.
// Node 24, built-in node:sqlite, no npm dependencies, no auth (secure local VPC).
// Env: PORT (default 8080), TASKS_DB (default /data/tasks.sqlite).

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || '0.0.0.0';
const DB_PATH = process.env.TASKS_DB || '/data/tasks.sqlite';
const STALE_ENV = Number(process.env.TASKS_STALE_MINUTES);
const STALE_AFTER_MINUTES = Number.isFinite(STALE_ENV) && STALE_ENV > 0 ? STALE_ENV : 30;
const SERVICE_VERSION = '0.1.0-m0';

const STATES = ['scheduled', 'waiting_on_condition', 'blocked_on_owner', 'done', 'dropped'];
const TERMINAL_STATES = new Set(['done', 'dropped']);
const IN_PROGRESS_STATES = ['blocked_on_owner', 'scheduled', 'waiting_on_condition'];
const IN_PROGRESS_STATE_SET = new Set(IN_PROGRESS_STATES);
const GOAL_STATES = ['active', 'paused', 'done', 'dropped'];
const ACTION_ITEM_KINDS = ['decision', 'action', 'info'];
// Legacy state name kept only for the idempotent rename migration.
const LEGACY_BLOCKED_STATE = ['blocked_on', 'slava'].join('_');

// Simple M0 transition map. M1 enforces the full rules (evidence, one open item, etc.).
const TRANSITIONS = {
  scheduled: ['scheduled', 'waiting_on_condition', 'blocked_on_owner', 'done', 'dropped'],
  waiting_on_condition: ['scheduled', 'blocked_on_owner', 'done'],
  blocked_on_owner: ['scheduled', 'waiting_on_condition', 'done', 'dropped'],
  done: [],
  dropped: [],
};

// ---------------------------------------------------------------------------
// Database
// ---------------------------------------------------------------------------

fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA foreign_keys = ON;');
db.exec('PRAGMA busy_timeout = 5000;');

db.exec(`
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  outcome TEXT,
  acceptance TEXT,
  state TEXT NOT NULL DEFAULT 'scheduled',
  project TEXT,
  owner_agent TEXT,
  next_check_at TEXT,
  condition TEXT,
  timeout_at TEXT,
  needs_by TEXT,
  last_checked_at TEXT,
  links TEXT NOT NULL DEFAULT '[]',
  action_item_id TEXT,
  created_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS action_items (
  id TEXT PRIMARY KEY,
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
  dedupe_key TEXT,
  status TEXT NOT NULL DEFAULT 'open',
  answer TEXT,
  answer_option TEXT,
  answer_note TEXT,
  answered_at TEXT,
  answered_by TEXT,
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
  task_id TEXT,
  action_item_id TEXT,
  type TEXT NOT NULL,
  actor TEXT,
  data TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS heartbeats (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ran_at TEXT NOT NULL,
  tasks_checked INTEGER NOT NULL DEFAULT 0,
  transitions INTEGER NOT NULL DEFAULT 0,
  items_created INTEGER NOT NULL DEFAULT 0,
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
CREATE UNIQUE INDEX IF NOT EXISTS idx_action_items_dedupe
  ON action_items(dedupe_key) WHERE dedupe_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_task_events_task ON task_events(task_id);
CREATE INDEX IF NOT EXISTS idx_task_events_created ON task_events(created_at);
`);

db.exec(`
CREATE TABLE IF NOT EXISTS goals (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  outcome TEXT NOT NULL,
  status_note TEXT,
  next_steps TEXT,
  state TEXT NOT NULL DEFAULT 'active',
  owner_agent TEXT,
  target_date TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS goal_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  goal_id TEXT NOT NULL,
  type TEXT NOT NULL,
  actor TEXT,
  data TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_goal_events_goal ON goal_events(goal_id);
CREATE INDEX IF NOT EXISTS idx_goal_events_created ON goal_events(created_at);
`);

// Additive, idempotent migrations for existing databases.
function runMigrations() {
  const taskCols = db.prepare('PRAGMA table_info(tasks)').all().map((c) => c.name);
  if (!taskCols.includes('goal_id')) {
    db.exec('ALTER TABLE tasks ADD COLUMN goal_id TEXT REFERENCES goals(id)');
  }
  if (!taskCols.includes('last_checked_at')) {
    db.exec('ALTER TABLE tasks ADD COLUMN last_checked_at TEXT');
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_tasks_goal ON tasks(goal_id)');

  const goalCols = db.prepare('PRAGMA table_info(goals)').all().map((c) => c.name);
  if (!goalCols.includes('next_steps')) {
    db.exec('ALTER TABLE goals ADD COLUMN next_steps TEXT');
  }

  const itemCols = db.prepare('PRAGMA table_info(action_items)').all().map((c) => c.name);
  if (!itemCols.includes('kind')) {
    db.exec('ALTER TABLE action_items ADD COLUMN kind TEXT');
  }
  if (!itemCols.includes('answered_by')) {
    db.exec('ALTER TABLE action_items ADD COLUMN answered_by TEXT');
  }
  // Backfill only rows without a kind; existing kinds (including explicit action) are kept.
  db.exec(`
    UPDATE action_items
    SET kind = CASE
      WHEN options IS NOT NULL AND TRIM(options) NOT IN ('', '[]') THEN 'decision'
      ELSE 'info'
    END
    WHERE kind IS NULL
  `);

  // Rename the legacy blocked state to blocked_on_owner in rows and event payloads.
  db.prepare('UPDATE tasks SET state = ? WHERE state = ?')
    .run('blocked_on_owner', LEGACY_BLOCKED_STATE);
  db.prepare(
    'UPDATE task_events SET data = REPLACE(data, ?, ?) WHERE data LIKE ?'
  ).run(LEGACY_BLOCKED_STATE, 'blocked_on_owner', `%${LEGACY_BLOCKED_STATE}%`);
}

runMigrations();

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

class HttpError extends Error {
  constructor(status, message, details = undefined, code = undefined) {
    super(message);
    this.status = status;
    this.details = details;
    this.code = code;
  }
}

function normalizeOption(raw, index = 0) {
  if (typeof raw === 'string') {
    const s = raw.trim();
    if (!s) throw new HttpError(400, `options[${index}] must be a non-empty string`);
    return { key: s, label: s };
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const keyRaw = raw.key ?? raw.label;
    const labelRaw = raw.label ?? raw.key;
    if (typeof keyRaw !== 'string' || !keyRaw.trim()) {
      throw new HttpError(400, `options[${index}].key is required and must be a non-empty string`);
    }
    if (typeof labelRaw !== 'string' || !labelRaw.trim()) {
      throw new HttpError(400, `options[${index}].label is required and must be a non-empty string`);
    }
    const out = { key: keyRaw.trim(), label: labelRaw.trim() };
    if (raw.consequence !== undefined && raw.consequence !== null) {
      if (typeof raw.consequence !== 'string') {
        throw new HttpError(400, `options[${index}].consequence must be a string`);
      }
      out.consequence = raw.consequence.trim();
    }
    if (raw.recommended !== undefined) {
      out.recommended = Boolean(raw.recommended);
    }
    return out;
  }
  throw new HttpError(400, `options[${index}] must be a string or an object`);
}

function normalizeOptions(rawOptions) {
  if (!Array.isArray(rawOptions)) return [];
  return rawOptions.map((opt, i) => normalizeOption(opt, i));
}

function itemKindOf(row) {
  if (row && typeof row.kind === 'string' && ACTION_ITEM_KINDS.includes(row.kind)) {
    return row.kind;
  }
  const options = parseJson(row?.options, []);
  return Array.isArray(options) && options.length > 0 ? 'decision' : 'info';
}

function findOption(options, submitted) {
  if (typeof submitted !== 'string') return null;
  const needle = submitted.trim();
  if (!needle) return null;
  for (const raw of Array.isArray(options) ? options : []) {
    try {
      const opt = normalizeOption(raw);
      if (opt.key === needle || opt.label === needle) return opt;
    } catch {
      // Skip malformed legacy option entries.
    }
  }
  return null;
}

function nowIso() {
  return new Date().toISOString();
}

function newId(prefix) {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

function parseJson(value, fallback) {
  if (value === null || value === undefined || value === '') return fallback;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function jsonText(value) {
  if (value === null || value === undefined) return null;
  return JSON.stringify(value);
}

function hasEvidence(value) {
  if (value === null || value === undefined) return false;
  if (typeof value === 'string') return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'object') return Object.keys(value).length > 0;
  return true;
}

function toIso(value, field) {
  if (value === null || value === undefined || value === '') return null;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) {
    throw new HttpError(400, `Invalid timestamp for ${field}`);
  }
  return d.toISOString();
}

function requiredString(body, field, maxLen = 500) {
  const v = body[field];
  if (typeof v !== 'string' || !v.trim()) {
    throw new HttpError(400, `${field} is required and must be a non-empty string`);
  }
  if (v.length > maxLen) {
    throw new HttpError(400, `${field} is too long (max ${maxLen} chars)`);
  }
  return v.trim();
}

function optionalString(body, field, maxLen = 4000) {
  const v = body[field];
  if (v === null || v === undefined) return null;
  if (typeof v !== 'string') {
    throw new HttpError(400, `${field} must be a string`);
  }
  if (v.length > maxLen) {
    throw new HttpError(400, `${field} is too long (max ${maxLen} chars)`);
  }
  return v;
}

function optionalNextSteps(body, field = 'next_steps', maxLen = 240) {
  const v = body[field];
  if (v === null || v === undefined) return null;
  if (typeof v !== 'string') {
    throw new HttpError(400, `${field} must be a string`);
  }
  const trimmed = v.replace(/\r\n?/g, '\n').trim();
  if (!trimmed) return null;
  if (trimmed.length > maxLen) {
    throw new HttpError(400, `${field} must be ${maxLen} characters or fewer`);
  }
  return trimmed.replace(/\n{2,}/g, '\n');
}

function optionalArray(body, field) {
  const v = body[field];
  if (v === null || v === undefined) return [];
  if (!Array.isArray(v)) {
    throw new HttpError(400, `${field} must be an array`);
  }
  return v;
}

function optionalNumber(body, field) {
  const v = body[field];
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new HttpError(400, `${field} must be a number`);
  return n;
}

function optionalDate(body, field) {
  const v = body[field];
  if (v === null || v === undefined || v === '') return null;
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(Date.parse(v))) {
    throw new HttpError(400, `${field} must be an ISO date (YYYY-MM-DD)`);
  }
  return v;
}

function nonNegativeInt(value, field) {
  if (value === null || value === undefined) return 0;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) {
    throw new HttpError(400, `${field} must be a non-negative integer`);
  }
  return n;
}

function logEvent({ taskId = null, actionItemId = null, type, actor = 'api', data = null, at = null }) {
  db.prepare(
    `INSERT INTO task_events (task_id, action_item_id, type, actor, data, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(taskId, actionItemId, type, actor, data === null ? null : JSON.stringify(data), at || nowIso());
}

function logGoalEvent({ goalId, type, actor = 'api', data = null, at = null }) {
  db.prepare(
    `INSERT INTO goal_events (goal_id, type, actor, data, created_at)
     VALUES (?, ?, ?, ?, ?)`
  ).run(goalId, type, actor, data === null ? null : JSON.stringify(data), at || nowIso());
}

function goalOut(row) {
  if (!row) return null;
  return {
    id: row.id,
    title: row.title,
    outcome: row.outcome,
    status_note: row.status_note,
    next_steps: row.next_steps ?? null,
    state: row.state,
    owner_agent: row.owner_agent,
    target_date: row.target_date,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function goalEventOut(row) {
  return {
    id: row.id,
    goal_id: row.goal_id,
    type: row.type,
    actor: row.actor,
    data: parseJson(row.data, null),
    created_at: row.created_at,
  };
}

function taskOut(row) {
  if (!row) return null;
  return {
    id: row.id,
    title: row.title,
    outcome: row.outcome,
    acceptance: row.acceptance,
    state: row.state,
    project: row.project,
    goal_id: row.goal_id ?? null,
    owner_agent: row.owner_agent,
    next_check_at: row.next_check_at,
    condition: parseJson(row.condition, null),
    timeout_at: row.timeout_at,
    needs_by: row.needs_by,
    last_checked_at: row.last_checked_at ?? null,
    links: parseJson(row.links, []),
    action_item_id: row.action_item_id,
    created_by: row.created_by,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function actionItemOut(row) {
  if (!row) return null;
  return {
    id: row.id,
    task_id: row.task_id,
    headline: row.headline,
    question: row.question,
    context: row.context,
    options: parseJson(row.options, []),
    kind: itemKindOf(row),
    recommendation: row.recommendation,
    needs_by: row.needs_by,
    if_missed: row.if_missed,
    amount: row.amount,
    links: parseJson(row.links, []),
    dedupe_key: row.dedupe_key,
    status: row.status,
    answer: row.answer,
    answer_option: row.answer_option,
    answer_note: row.answer_note,
    answered_at: row.answered_at,
    answered_by: row.answered_by ?? null,
    deferred_until: row.deferred_until,
    drop_reason: row.drop_reason,
    queue_task_id: row.queue_task_id,
    source: row.source,
    created_by: row.created_by,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function eventOut(row) {
  return {
    id: row.id,
    task_id: row.task_id,
    action_item_id: row.action_item_id,
    type: row.type,
    actor: row.actor,
    data: parseJson(row.data, null),
    created_at: row.created_at,
  };
}

function heartbeatOut(row) {
  if (!row) return null;
  return {
    id: row.id,
    ran_at: row.ran_at,
    tasks_checked: row.tasks_checked,
    transitions: row.transitions,
    items_created: row.items_created,
    errors: row.errors,
    detail: parseJson(row.detail, null),
    note: row.note,
    source: row.source,
  };
}

function getTaskRow(id) {
  return db.prepare('SELECT * FROM tasks WHERE id = ?').get(id);
}

function getGoalRow(id) {
  return db.prepare('SELECT * FROM goals WHERE id = ?').get(id);
}

function requireGoalExists(goalId) {
  if (goalId === null || goalId === undefined || goalId === '') return null;
  if (typeof goalId !== 'string') throw new HttpError(400, 'goal_id must be a string');
  if (!getGoalRow(goalId)) throw new HttpError(400, `Unknown goal_id: ${goalId}`);
  return goalId;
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
     FROM tasks WHERE goal_id = ?`
  ).get(goalId);
  const ic = db.prepare(
    `SELECT
       COUNT(CASE WHEN ai.status = 'open' THEN 1 END) AS items_open,
       COUNT(CASE WHEN ai.status = 'deferred' THEN 1 END) AS items_deferred,
       COUNT(CASE WHEN ai.status = 'answered' THEN 1 END) AS items_answered,
       COUNT(CASE WHEN ai.status = 'dropped' THEN 1 END) AS items_dropped
     FROM action_items ai
     JOIN tasks t ON t.id = ai.task_id
     WHERE t.goal_id = ?`
  ).get(goalId);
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
    // Deprecated alias kept for API compatibility; the UI uses tasks_in_progress.
    tasks_open: tasksInProgress,
  };
}

function goalBlockedItems(goalId) {
  reopenExpiredDeferred();
  const nowMs = Date.parse(nowIso());
  const rows = db.prepare(
    `SELECT ai.*, t.title AS task_title
     FROM action_items ai
     JOIN tasks t ON t.id = ai.task_id
     WHERE t.goal_id = ? AND ai.status = 'open'
     ORDER BY COALESCE(ai.needs_by, '9999') ASC, ai.created_at ASC`
  ).all(goalId);
  return rows.map((r) => ({
    ...actionItemOut(r),
    task_title: r.task_title,
    overdue: Boolean(r.needs_by && Date.parse(r.needs_by) < nowMs),
  }));
}

function goalClosedItems(goalId) {
  reopenExpiredDeferred();
  const rows = db.prepare(
    `SELECT ai.*, t.title AS task_title
     FROM action_items ai
     JOIN tasks t ON t.id = ai.task_id
     WHERE t.goal_id = ? AND ai.status IN ('answered', 'dropped')
     ORDER BY COALESCE(ai.updated_at, ai.created_at) DESC, ai.created_at DESC
     LIMIT 20`
  ).all(goalId);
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
     JOIN tasks t ON t.id = ai.task_id
     WHERE t.goal_id = ? AND ai.status IN ('open', 'deferred')
     ORDER BY ai.created_at ASC`
  ).all(goalId);
  return rows.map((r) => ({
    ...actionItemOut(r),
    task_title: r.task_title,
  }));
}

function goalWithRollup(row) {
  return {
    ...goalOut(row),
    ...nextStepsFields(row),
    counts: goalCounts(row.id),
    blocked: goalBlockedItems(row.id),
  };
}

function derivedNextSteps(goalId) {
  const rows = db.prepare(
    `SELECT t.*,
            ai.headline AS item_headline,
            ai.needs_by AS item_needs_by
     FROM tasks t
     LEFT JOIN action_items ai
       ON ai.task_id = t.id AND ai.status IN ('open', 'deferred')
     WHERE t.goal_id = ?
       AND t.state IN ('blocked_on_owner', 'scheduled', 'waiting_on_condition')
     ORDER BY CASE WHEN t.state = 'blocked_on_owner' THEN 0 ELSE 1 END,
       CASE WHEN t.next_check_at IS NULL THEN 1 ELSE 0 END,
       t.next_check_at ASC,
       t.created_at ASC
     LIMIT 2`
  ).all(goalId);
  if (rows.length === 0) return null;
  const parts = rows.map((t) => {
    const owner = t.owner_agent || 'unassigned';
    if (t.state === 'blocked_on_owner') {
      const headline = t.item_headline || 'decision';
      const by = t.item_needs_by || t.needs_by;
      return `${t.title}: waiting on owner, ${headline}${by ? ` (by ${fmtTime(by)})` : ''}`;
    }
    if (t.state === 'scheduled') {
      if (!t.next_check_at) return `${t.title}: start not scheduled (owner ${owner})`;
      return `${t.title}: starts ${fmtTime(t.next_check_at)} (owner ${owner})`;
    }
    const cond = conditionText(parseJson(t.condition, null));
    return `${t.title}: waiting on ${cond || 'condition'} (check ${fmtTime(t.next_check_at)})`;
  });
  const joined = parts.join(' · ');
  return joined.length > 240 ? joined.slice(0, 240) : joined;
}

function nextStepsFields(row) {
  const explicit = typeof row.next_steps === 'string' ? row.next_steps.trim() : '';
  if (explicit) {
    return { next_steps_effective: explicit, next_steps_source: 'explicit' };
  }
  const derived = derivedNextSteps(row.id);
  if (derived) {
    return { next_steps_effective: derived, next_steps_source: 'derived' };
  }
  return { next_steps_effective: null, next_steps_source: 'none' };
}

function getActionItemRow(id) {
  return db.prepare('SELECT * FROM action_items WHERE id = ?').get(id);
}

function findOpenActionItem(taskId) {
  return db.prepare(
    `SELECT * FROM action_items WHERE task_id = ? AND status IN ('open', 'deferred')
     ORDER BY created_at ASC, id ASC LIMIT 1`
  ).get(taskId);
}

function getLatestHeartbeatRow() {
  return db.prepare('SELECT * FROM heartbeats ORDER BY ran_at DESC, id DESC LIMIT 1').get();
}

function heartbeatStatus() {
  const now = Date.now();
  const row = getLatestHeartbeatRow();
  const last = heartbeatOut(row);
  let ageSeconds = null;
  if (last) {
    ageSeconds = Math.max(0, Math.floor((now - new Date(last.ran_at).getTime()) / 1000));
  }
  const stale = !last || ageSeconds > STALE_AFTER_MINUTES * 60;
  return {
    now: new Date(now).toISOString(),
    last_heartbeat: last,
    stale,
    stale_after_minutes: STALE_AFTER_MINUTES,
    age_seconds: ageSeconds,
  };
}

// Re-open deferred items whose reminder time has arrived.
function reopenExpiredDeferred() {
  const now = nowIso();
  const rows = db.prepare(
    `SELECT * FROM action_items
     WHERE status = 'deferred' AND deferred_until IS NOT NULL AND deferred_until <= ?`
  ).all(now);
  for (const row of rows) {
    db.prepare(
      `UPDATE action_items SET status = 'open', deferred_until = NULL, updated_at = ? WHERE id = ?`
    ).run(now, row.id);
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
            t.owner_agent AS owner_agent,
            t.state AS task_state
     FROM action_items ai
     JOIN tasks t ON t.id = ai.task_id
     WHERE ai.status = 'open' AND t.state = 'blocked_on_owner'`
  ).all();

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
    owner_agent: r.owner_agent,
    task_state: r.task_state,
    overdue: Boolean(r.needs_by && Date.parse(r.needs_by) < nowMs),
    time_left_seconds: r.needs_by
      ? Math.floor((Date.parse(r.needs_by) - nowMs) / 1000)
      : null,
  }));
}

// ---------------------------------------------------------------------------
// HTML status page with action-item resolution controls
// ---------------------------------------------------------------------------

function esc(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function fmtTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return esc(iso);
  return `${d.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function fmtDay(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return esc(iso);
  return `${MONTHS_SHORT[d.getUTCMonth()]} ${d.getUTCDate()}`;
}

function fmtHumanTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return esc(iso);
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `${MONTHS_SHORT[d.getUTCMonth()]} ${d.getUTCDate()} ${hh}:${mm} UTC`;
}

function fmtAgeCompact(seconds) {
  const s = Math.max(0, Math.floor(seconds));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 ? `${h}h ${m % 60}m` : `${h}h`;
  const d = Math.floor(h / 24);
  return h % 24 ? `${d}d ${h % 24}h` : `${d}d`;
}

function fmtRelDuration(ms) {
  const abs = Math.abs(ms);
  if (abs < 60_000) return `${Math.max(1, Math.round(abs / 1000))}s`;
  const m = Math.floor(abs / 60_000);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h`;
  const d = Math.floor(h / 24);
  return `${d}d`;
}

function conditionText(condition) {
  if (condition === null || condition === undefined) return null;
  if (typeof condition === 'string') return condition;
  if (typeof condition === 'object') {
    if (typeof condition.text === 'string') return condition.text;
    if (typeof condition.description === 'string') return condition.description;
    return JSON.stringify(condition);
  }
  return String(condition);
}

function progressLine(counts) {
  return `Progress: ${counts.tasks_done}/${counts.tasks_total} tasks done · ${counts.tasks_in_progress} in progress (${counts.blocked_on_owner} blocked on owner) · ${counts.tasks_dropped} dropped`;
}

function livenessHtml(task, hb) {
  if (!task.last_checked_at) {
    return task.state === 'scheduled' ? ' · <span class="meta">not started</span>' : '';
  }
  const checkedMs = Date.parse(task.last_checked_at);
  if (Number.isNaN(checkedMs)) {
    return task.state === 'scheduled' ? ' · <span class="meta">not started</span>' : '';
  }
  const ageMs = Math.max(0, Date.now() - checkedMs);
  if (ageMs <= 15 * 60 * 1000 && !hb.stale) {
    return ' · <span class="live-badge">Working now</span>';
  }
  return ` · <span class="meta">last checked ${fmtAgeCompact(ageMs / 1000)} ago</span>`;
}

function taskMetaLineHtml(task, inlineItem, hb) {
  const ownerHtml = task.owner_agent
    ? `owner: ${esc(task.owner_agent)}`
    : '<span class="owner-unassigned">owner: unassigned</span>';
  const parts = [ownerHtml];
  if (task.state === 'scheduled') {
    if (task.next_check_at) {
      const diff = Date.parse(task.next_check_at) - Date.now();
      if (Number.isFinite(diff) && diff >= 0) {
        parts.push(`starts in ${fmtRelDuration(diff)} (${fmtHumanTime(task.next_check_at)})`);
      } else {
        parts.push(`<span class="overdue">start overdue ${fmtRelDuration(diff)}</span>`);
      }
    } else {
      parts.push('<span class="overdue">start not scheduled</span>');
    }
    if (task.needs_by) parts.push(`due ${fmtDay(task.needs_by)}`);
  } else if (task.state === 'blocked_on_owner') {
    if (inlineItem) {
      const by = inlineItem.needs_by ? ` (by ${fmtDay(inlineItem.needs_by)})` : '';
      parts.push(`waiting on owner: ${esc(inlineItem.headline)}${by}`);
    } else {
      parts.push('waiting on owner');
      if (task.needs_by) parts.push(`due ${fmtDay(task.needs_by)}`);
    }
  } else if (task.state === 'waiting_on_condition') {
    const cond = conditionText(task.condition);
    parts.push(`waiting on: ${esc(cond || 'condition')}`);
    if (task.next_check_at) parts.push(`check ${fmtDay(task.next_check_at)}`);
    if (task.needs_by) parts.push(`due ${fmtDay(task.needs_by)}`);
  }
  return `<div class="meta">${parts.join(' · ')}${livenessHtml(task, hb)}</div>`;
}

function fmtAge(seconds) {
  if (seconds === null || seconds === undefined) return 'never';
  const s = Math.max(0, Math.floor(seconds));
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  const rem = m % 60;
  if (h < 24) return `${h}h ${rem}m ago`;
  const d = Math.floor(h / 24);
  return `${d}d ${h % 24}h ago`;
}

function fmtDuration(seconds) {
  if (seconds === null || seconds === undefined) return 'no deadline';
  const abs = Math.abs(Math.floor(seconds));
  const sign = seconds < 0 ? 'overdue ' : 'left ';
  if (abs < 60) return `${sign}${abs}s`;
  const m = Math.floor(abs / 60);
  if (m < 60) return `${sign}${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${sign}${h}h ${m % 60}m`;
  const d = Math.floor(h / 24);
  return `${sign}${d}d ${h % 24}h`;
}

function linkListHtml(links) {
  if (!Array.isArray(links) || links.length === 0) return '';
  const parts = [];
  for (const link of links) {
    let url = null;
    let label = null;
    if (typeof link === 'string') {
      url = link;
      label = link;
    } else if (link && typeof link === 'object') {
      url = link.url || link.href || null;
      label = link.label || link.title || link.name || url;
    }
    if (!url || typeof url !== 'string') continue;
    let safeUrl = null;
    try {
      const u = new URL(url);
      if (u.protocol === 'http:' || u.protocol === 'https:') safeUrl = u.href;
    } catch {
      safeUrl = null;
    }
    if (safeUrl) {
      parts.push(
        `<a href="${esc(safeUrl)}" target="_blank" rel="noopener noreferrer">${esc(label || safeUrl)}</a>`
      );
    } else {
      parts.push(`<span>${esc(label || url)}</span>`);
    }
  }
  return parts.length ? `<div class="links">Links: ${parts.join(' · ')}</div>` : '';
}

function stateBadge(state) {
  return `<span class="badge state-${esc(state)}">${esc(state)}</span>`;
}

function nextStepsHtml(goal) {
  if (!goal || !goal.next_steps_effective || goal.next_steps_source === 'none') return '';
  let suffix = '';
  if (goal.next_steps_source === 'explicit' && goal.updated_at) {
    const ageMs = Date.now() - Date.parse(goal.updated_at);
    if (Number.isFinite(ageMs) && ageMs > 24 * 60 * 60 * 1000) {
      const days = Math.max(1, Math.floor(ageMs / (24 * 60 * 60 * 1000)));
      suffix = ` <span class="meta"> · set ${days}d ago</span>`;
    }
  }
  return `<p class="next-steps"><strong>Next:</strong> ${esc(goal.next_steps_effective)}${suffix}</p>`;
}

const PAGE_CSS = `
  :root { color-scheme: light; }
  * { box-sizing: border-box; }
  body { margin: 0; padding: 16px; font: 16px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #f4f5f7; color: #1f2937; }
  main { max-width: 860px; margin: 0 auto; }
  h1 { font-size: 1.35rem; margin: 0 0 4px; }
  h2 { font-size: 1.05rem; margin: 22px 0 8px; display: flex; align-items: center; gap: 8px; }
  .sub { color: #6b7280; font-size: .85rem; margin-bottom: 12px; }
  .banner { padding: 10px 12px; border-radius: 10px; margin: 10px 0; font-size: .9rem; }
  .banner.stale { background: #fee2e2; color: #991b1b; border: 1px solid #fecaca; font-weight: 600; }
  .banner.err { background: #fee2e2; color: #991b1b; border: 1px solid #fecaca; font-weight: 600; }
  .banner.ok { background: #dcfce7; color: #166534; border: 1px solid #bbf7d0; }
  .banner.flash { font-weight: 600; }
  .card { background: #fff; border-radius: 12px; padding: 12px 14px; margin-bottom: 10px; box-shadow: 0 1px 2px rgba(0,0,0,.06); border: 1px solid #e5e7eb; }
  .queue-item { border-left: 4px solid #d97706; }
  .goal-card { border-left: 4px solid #2563eb; }
  .goal-card { position: relative; cursor: pointer; }
  .goal-card:hover, .goal-card:focus-within { border-color: #93c5fd; box-shadow: 0 2px 8px rgba(37,99,235,.12); background: #f8fafc; }
  .goal-title { font-weight: 700; font-size: 1.05rem; color: inherit; text-decoration: none; }
  .goal-title::after { content: ""; position: absolute; inset: 0; border-radius: 12px; }
  .goal-title:focus-visible::after { outline: 2px solid #1d4ed8; outline-offset: 2px; }
  .goal-card a:not(.goal-title) { position: relative; z-index: 1; }
  a.goal-title:hover { text-decoration: underline; color: #1d4ed8; }
  .status-note { margin: 8px 0 6px; white-space: pre-line; }
  .next-steps { margin: 6px 0 4px; white-space: pre-line; color: #374151; }
  .progress { font-size: .85rem; color: #374151; margin-top: 4px; }
  .goal-blocked { margin: 8px 0 0; padding-left: 18px; font-size: .88rem; }
  .goal-blocked li { margin-top: 3px; }
  .goal-blocked-headline { font-weight: 600; }
  .goal-due { color: #6b7280; font-size: .8rem; margin-left: 6px; }
  .goal-due.overdue { color: #b91c1c; font-weight: 700; }
  .task-due.overdue { color: #b91c1c; font-weight: 700; }
  .overdue { color: #b91c1c; font-weight: 700; }
  .owner-unassigned { color: #b45309; font-weight: 600; }
  .live-badge { background: #dcfce7; color: #166534; border-radius: 999px; padding: 1px 7px; font-size: .72rem; font-weight: 700; }
  .closed-group-title { font-size: .92rem; margin: 14px 0 6px; color: #374151; }
  .inline-item { margin-top: 10px; padding: 8px 0 0 10px; border-left: 3px solid #d97706; }
  .closed-task .title { text-decoration: line-through; }
  details { margin-top: 22px; }
  summary { cursor: pointer; font-size: 1.05rem; font-weight: 600; margin-bottom: 8px; }
  .state-active { background: #dbeafe; color: #1e40af; }
  .state-paused { background: #fef3c7; color: #92400e; }
  .state-done { background: #dcfce7; color: #166534; }
  .state-dropped { background: #f3f4f6; color: #6b7280; }
  .queue-item.is-overdue { border-left-color: #dc2626; }
  .headline { font-weight: 700; }
  .row { display: flex; justify-content: space-between; align-items: flex-start; gap: 10px; }
  .title { font-weight: 600; }
  .meta { color: #6b7280; font-size: .82rem; margin-top: 2px; }
  .question { margin-top: 4px; }
  .context { color: #374151; font-size: .9rem; white-space: pre-line; margin-top: 4px; }
  .rec { margin-top: 6px; font-size: .9rem; color: #065f46; }
  .deadline { margin-top: 6px; font-size: .85rem; color: #374151; }
  .deadline.overdue { color: #b91c1c; font-weight: 700; }
  .acceptance { margin-top: 4px; font-size: .88rem; color: #374151; }
  .links { margin-top: 6px; font-size: .82rem; word-break: break-word; }
  .links a { color: #1d4ed8; }
  .badge { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: .72rem; font-weight: 600; white-space: nowrap; background: #e5e7eb; color: #374151; }
  .state-blocked_on_owner { background: #fef3c7; color: #92400e; }
  .state-scheduled { background: #dbeafe; color: #1e40af; }
  .state-waiting_on_condition { background: #ede9fe; color: #5b21b6; }
  .state-done { background: #dcfce7; color: #166534; }
  .state-dropped { background: #f3f4f6; color: #6b7280; }
  .empty { background: #fff; border: 1px dashed #d1d5db; border-radius: 12px; padding: 14px; color: #6b7280; }
  .count { background: #1f2937; color: #fff; border-radius: 999px; padding: 1px 8px; font-size: .75rem; }
  .back { display: inline-block; margin-bottom: 10px; color: #1d4ed8; font-size: .88rem; text-decoration: none; }
  .back:hover { text-decoration: underline; }
  .table-wrap { overflow-x: auto; background: #fff; border: 1px solid #e5e7eb; border-radius: 12px; }
  .task-table { width: 100%; border-collapse: collapse; font-size: .85rem; }
  .task-table th { text-align: left; font-size: .75rem; text-transform: uppercase; letter-spacing: .03em; color: #6b7280; padding: 8px 10px; border-bottom: 1px solid #e5e7eb; white-space: nowrap; }
  .task-table td { padding: 8px 10px; border-bottom: 1px solid #f1f2f4; vertical-align: top; }
  .task-table tr:last-child td { border-bottom: none; }
  .task-table .task-title { font-weight: 600; }
  .task-row.muted { opacity: .55; }
  .task-row.muted .task-title { font-weight: 500; text-decoration: line-through; }
  .controls { margin-top: 10px; display: flex; flex-direction: column; gap: 6px; }
  .action-form { margin: 0; }
  .option-list { display: flex; flex-wrap: wrap; gap: 6px; }
  .btn { display: inline-flex; align-items: center; gap: 6px; padding: 7px 11px; border: 1px solid #d1d5db; border-radius: 8px; background: #fff; color: #1f2937; font: inherit; font-size: .88rem; font-weight: 600; cursor: pointer; }
  .btn:hover { background: #f9fafb; }
  .btn.primary { background: #1d4ed8; border-color: #1d4ed8; color: #fff; }
  .btn.primary:hover { background: #1e40af; }
  .btn.small { padding: 4px 8px; font-size: .8rem; }
  .btn.danger { color: #b91c1c; border-color: #fecaca; }
  .btn:disabled { opacity: .5; cursor: default; }
  .option-btn { display: flex; flex-direction: column; align-items: flex-start; gap: 2px; text-align: left; max-width: 100%; }
  .opt-label { font-weight: 600; }
  .opt-consequence { font-size: .78rem; color: #6b7280; font-weight: 400; }
  .rec-badge { background: #dcfce7; color: #166534; border-radius: 999px; padding: 1px 7px; font-size: .7rem; font-weight: 700; }
  details.other, details.more { margin-top: 6px; }
  details.other summary, details.more summary { cursor: pointer; font-size: .85rem; font-weight: 600; color: #4b5563; margin: 0; }
  textarea, input[type="text"] { width: 100%; padding: 8px; border: 1px solid #d1d5db; border-radius: 8px; font: inherit; }
  .action-form textarea { margin-bottom: 6px; }
  .more-body { margin-top: 6px; display: flex; flex-direction: column; gap: 6px; }
  .inline-form { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin: 0; }
  .more-label { font-size: .8rem; color: #6b7280; }
  .drop-form input[type="text"] { flex: 1 1 180px; width: auto; padding: 6px 8px; font-size: .85rem; }
  .closed-item { border-left: 4px solid #d1d5db; opacity: .88; }
  .closed-item .headline { font-weight: 600; }
  .closed-meta { color: #6b7280; font-size: .8rem; margin-top: 3px; }
  footer { margin: 24px 0 8px; color: #6b7280; font-size: .8rem; }
  footer a { color: #4b5563; margin-right: 10px; }
  @media (max-width: 520px) {
    body { padding: 10px; }
    .row { flex-direction: column; gap: 4px; }
  }
`;

const FLASH_OK_CODES = new Set(['answered', 'answered_text', 'done', 'deferred', 'dropped']);
const FLASH_ERR_CODES = new Set([
  'already_answered',
  'empty_answer',
  'unknown_option',
  'reason_required',
  'bad_defer',
  'bad_request',
  'not_found',
]);

function displayOptions(options) {
  if (!Array.isArray(options)) return [];
  return options.map((raw, i) => {
    try {
      return normalizeOption(raw, i);
    } catch {
      return { key: String(raw ?? ''), label: String(raw ?? '') };
    }
  });
}

function flashHtml(url) {
  const code = url.searchParams.get('flash');
  if (!code || (!FLASH_OK_CODES.has(code) && !FLASH_ERR_CODES.has(code))) return '';
  const itemId = url.searchParams.get('item');
  const item = itemId ? getActionItemRow(itemId) : null;
  let message = '';

  if (code === 'answered') {
    if (item) {
      const opt = findOption(parseJson(item.options, []), item.answer_option);
      const label = opt ? opt.label : (item.answer_option || item.answer || '');
      message = `Answered: ${item.headline} — ${label}`;
    } else {
      message = 'Answered';
    }
  } else if (code === 'answered_text') {
    message = 'Answer sent';
  } else if (code === 'done') {
    message = 'Marked done';
  } else if (code === 'deferred') {
    message = item
      ? `Deferred: ${item.headline} until ${fmtTime(item.deferred_until)}`
      : 'Deferred';
  } else if (code === 'dropped') {
    message = item ? `Dropped: ${item.headline}` : 'Dropped';
  } else if (code === 'already_answered') {
    if (item && item.status === 'dropped') {
      message = `Already dropped: ${item.drop_reason || ''}`;
    } else if (item) {
      message = `Already answered: ${item.answer || ''}`;
    } else {
      message = 'Already answered';
    }
  } else if (code === 'empty_answer') {
    message = 'Answer cannot be empty';
  } else if (code === 'unknown_option') {
    message = 'That option is not available for this item';
  } else if (code === 'reason_required') {
    message = 'A reason is required to drop an item';
  } else if (code === 'bad_defer') {
    message = 'Choose a defer time between 1 and 720 hours';
  } else if (code === 'not_found') {
    message = 'Action item not found';
  } else {
    message = 'Could not update that item';
  }

  const cls = FLASH_ERR_CODES.has(code) ? 'err' : 'ok';
  return `<div class="banner ${cls} flash">${esc(message)}</div>`;
}

function actionControls(item, returnPath) {
  const id = encodeURIComponent(item.id);
  const hidden = `<input type="hidden" name="return" value="${esc(returnPath)}">`;
  const options = displayOptions(item.options);
  let kind = item.kind || (options.length > 0 ? 'decision' : 'info');
  if (kind === 'decision' && options.length === 0) kind = 'info';

  let main = '';
  if (kind === 'decision') {
    main = `<form method="post" action="/ui/action-items/${id}/answer" class="action-form">
      ${hidden}
      <div class="option-list">
        ${options.map((opt) => `<button type="submit" name="option" value="${esc(opt.key)}" class="btn option-btn">
          <span class="opt-label">${esc(opt.label)}</span>
          ${opt.recommended ? '<span class="rec-badge">Recommended</span>' : ''}
          ${opt.consequence ? `<span class="opt-consequence">${esc(opt.consequence)}</span>` : ''}
        </button>`).join('')}
      </div>
    </form>
    <details class="other">
      <summary>Other answer…</summary>
      <form method="post" action="/ui/action-items/${id}/answer" class="action-form">
        ${hidden}
        <textarea name="answer" required maxlength="4000" rows="3" placeholder="Type your answer"></textarea>
        <button type="submit" class="btn">Send answer</button>
      </form>
    </details>`;
  } else if (kind === 'action') {
    main = `<form method="post" action="/ui/action-items/${id}/answer" class="action-form">
      ${hidden}
      <button type="submit" class="btn primary">I did it</button>
    </form>`;
  } else {
    main = `<form method="post" action="/ui/action-items/${id}/answer" class="action-form">
      ${hidden}
      <textarea name="answer" required maxlength="4000" rows="3" placeholder="Your answer"></textarea>
      <button type="submit" class="btn primary">Send answer</button>
    </form>`;
  }

  const more = `<details class="more">
    <summary>More</summary>
    <div class="more-body">
      <form method="post" action="/ui/action-items/${id}/defer" class="inline-form">
        ${hidden}
        <span class="more-label">Defer</span>
        <button type="submit" name="defer_hours" value="4" class="btn small">+4h</button>
        <button type="submit" name="defer_hours" value="24" class="btn small">+1 day</button>
        <button type="submit" name="defer_hours" value="72" class="btn small">+3 days</button>
      </form>
      <form method="post" action="/ui/action-items/${id}/drop" class="inline-form drop-form">
        ${hidden}
        <input type="text" name="reason" required maxlength="1000" placeholder="Reason for dropping (required)">
        <button type="submit" class="btn small danger">Drop</button>
      </form>
    </div>
  </details>`;

  return `<div class="controls">${main}${more}</div>`;
}

const REFRESH_SCRIPT = `<script>
(function () {
  function busy() {
    var el = document.activeElement;
    if (el && /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)) return true;
    var fields = document.querySelectorAll('textarea, input[type="text"], input[type="search"]');
    for (var i = 0; i < fields.length; i++) {
      if (fields[i].value && fields[i].value.trim() !== '') return true;
    }
    return false;
  }
  setInterval(function () {
    if (!busy()) location.reload();
  }, 60000);
  document.addEventListener('submit', function (e) {
    var form = e.target;
    if (form && form.dataset) {
      if (form.dataset.submitting === '1') {
        e.preventDefault();
        return;
      }
      form.dataset.submitting = '1';
    }
    var btn = e.submitter;
    if (btn) {
      setTimeout(function () { btn.disabled = true; }, 0);
    }
  }, true);
})();
</script>`;

function renderPage(url) {
  const hb = heartbeatStatus();
  const queue = queueRows({ filter: 'all' });
  const flash = flashHtml(url);
  const goalRows = db.prepare(
    `SELECT * FROM goals WHERE state = 'active'
     ORDER BY COALESCE(target_date, '9999-99-99') ASC, updated_at DESC`
  ).all();
  const goals = goalRows.map(goalWithRollup);
  const tasks = db.prepare(
    `SELECT * FROM tasks
     ORDER BY CASE state
       WHEN 'blocked_on_owner' THEN 0
       WHEN 'scheduled' THEN 1
       WHEN 'waiting_on_condition' THEN 2
       ELSE 3 END,
       COALESCE(needs_by, '9999') ASC,
       created_at DESC`
  ).all();

  const banner = hb.stale
    ? `<div class="banner stale">${
        hb.last_heartbeat
          ? `Chief of Staff has not checked since ${esc(fmtTime(hb.last_heartbeat.ran_at))} (${esc(fmtAge(hb.age_seconds))}).`
          : 'Chief of Staff has not checked yet — no heartbeat recorded.'
      }</div>`
    : `<div class="banner ok">Chief of Staff checked ${esc(fmtAge(hb.age_seconds))} (${esc(fmtTime(hb.last_heartbeat.ran_at))}).</div>`;

  const goalsHtml = goals.length
    ? goals.map((g) => {
        const blockedItems = g.blocked.length
          ? `<ul class="goal-blocked">${g.blocked.map((item) => {
              const due = item.needs_by
                ? `<span class="goal-due ${item.overdue ? 'overdue' : ''}">needs by ${esc(fmtTime(item.needs_by))}</span>`
                : '<span class="goal-due">no deadline</span>';
              return `<li><a class="goal-blocked-headline" href="/#item-${esc(item.id)}">${esc(item.headline)}</a> ${due}</li>`;
            }).join('')}</ul>`
          : '<div class="meta">Nothing blocked on owner.</div>';
        return `<div class="card goal-card" id="goal-${esc(g.id)}">
          <div class="row">
            <a class="goal-title" href="/goals/${encodeURIComponent(g.id)}">${esc(g.title)}</a>
            <span class="badge state-${esc(g.state)}">${esc(g.state)}</span>
          </div>
          <div class="meta">${g.target_date ? `Target ${esc(g.target_date)}` : 'No target date'} · owner: ${esc(g.owner_agent || 'unassigned')} · ${esc(g.id)}</div>
          ${g.status_note ? `<p class="status-note">${esc(g.status_note)}</p>` : ''}
          ${nextStepsHtml(g)}
          <div class="progress">${progressLine(g.counts)}</div>
          ${blockedItems}
        </div>`;
      }).join('')
    : '<div class="empty">No active goals yet.</div>';

  const queueHtml = queue.length
    ? queue.map((item) => {
        const rec = item.recommendation ? `<div class="rec">Recommendation: ${esc(item.recommendation)}</div>` : '';
        const deadline = item.needs_by
          ? `<div class="deadline ${item.overdue ? 'overdue' : ''}">Due ${esc(fmtTime(item.needs_by))} · ${esc(fmtDuration(item.time_left_seconds))}</div>`
          : '<div class="deadline">No deadline</div>';
        return `<div class="card queue-item ${item.overdue ? 'is-overdue' : ''}" id="item-${esc(item.id)}">
          <div class="headline">${esc(item.headline)}</div>
          <div class="meta">${esc(item.project || 'no project')} · task: ${esc(item.task_title)}</div>
          <div class="question">${esc(item.question)}</div>
          ${item.context ? `<div class="context">${esc(item.context)}</div>` : ''}
          ${rec}
          ${deadline}
          ${linkListHtml(item.links)}
          ${actionControls(item, '/')}
        </div>`;
      }).join('')
    : `<div class="empty">Nothing is waiting on you. Chief of Staff checked ${esc(fmtAge(hb.age_seconds))}.</div>`;

  const tasksHtml = tasks.length
    ? tasks.map((t) => {
        const task = taskOut(t);
        const nextCheck = task.next_check_at ? `Next check ${esc(fmtTime(task.next_check_at))}` : 'No next check set';
        const deadline = task.needs_by ? ` · needs by ${esc(fmtTime(task.needs_by))}` : '';
        return `<div class="card task-item" id="task-${esc(task.id)}">
          <div class="row"><span class="title">${esc(task.title)}</span>${stateBadge(task.state)}</div>
          <div class="meta">${esc(task.project || 'no project')} · owner: ${esc(task.owner_agent || 'unassigned')} · ${esc(task.id)}</div>
          <div class="meta">${nextCheck}${deadline}</div>
          ${task.acceptance ? `<div class="acceptance">Done means: ${esc(task.acceptance)}</div>` : ''}
          ${linkListHtml(task.links)}
        </div>`;
      }).join('')
    : '<div class="empty">No work items yet.</div>';

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Goals — Tenon</title>
<style>
${PAGE_CSS}
</style>
</head>
<body>
<main>
  <h1>Goals</h1>
  <div class="sub">Answer, defer, or drop items · refreshed every 60s · other edits stay in chat</div>
  ${banner}
  ${flash}

  <h2>Active goals <span class="count">${goals.length}</span></h2>
  ${goalsHtml}

  <h2>Blocked on owner <span class="count">${queue.length}</span></h2>
  ${queueHtml}

  <details>
    <summary>All tasks <span class="count">${tasks.length}</span></summary>
    ${tasksHtml}
  </details>

  <footer>
    <a href="/health">health</a>
    <a href="/api/goals">goals JSON</a>
    <a href="/api/tasks">tasks JSON</a>
    <a href="/api/queue">queue JSON</a>
    <a href="/api/heartbeat">heartbeat JSON</a>
    <a href="/api/export">export JSON</a>
  </footer>
</main>
${REFRESH_SCRIPT}
</body>
</html>`;
}

function renderGoalPage(goalRow, url) {
  const goal = { ...goalOut(goalRow), ...nextStepsFields(goalRow) };
  const counts = goalCounts(goal.id);
  const closed = goalClosedItems(goal.id);
  const inlineItems = goalInlineItems(goal.id);
  const hb = heartbeatStatus();
  const flash = flashHtml(url);
  const returnPath = `/goals/${goal.id}`;
  const allTasks = db.prepare(
    `SELECT * FROM tasks WHERE goal_id = ?
     ORDER BY CASE WHEN state IN ('done', 'dropped') THEN 1 ELSE 0 END,
       COALESCE(updated_at, created_at) DESC,
       created_at DESC`
  ).all(goal.id).map(taskOut);

  const stateRank = { blocked_on_owner: 0, scheduled: 1, waiting_on_condition: 2 };
  const inProgress = allTasks
    .filter((t) => IN_PROGRESS_STATE_SET.has(t.state))
    .sort((a, b) => {
      const rank = stateRank[a.state] - stateRank[b.state];
      if (rank) return rank;
      const an = a.needs_by || '9999';
      const bn = b.needs_by || '9999';
      if (an !== bn) return an < bn ? -1 : 1;
      const ac = a.next_check_at || '9999';
      const bc = b.next_check_at || '9999';
      if (ac !== bc) return ac < bc ? -1 : 1;
      return String(b.created_at).localeCompare(String(a.created_at));
    });
  const terminalTasks = allTasks
    .filter((t) => TERMINAL_STATES.has(t.state))
    .sort((a, b) =>
      String(b.updated_at || b.created_at).localeCompare(String(a.updated_at || a.created_at))
    );
  const inlineByTask = new Map();
  for (const item of inlineItems) {
    if (!inlineByTask.has(item.task_id)) inlineByTask.set(item.task_id, item);
  }
  const nowMs = Date.now();

  const inProgressHtml = inProgress.map((t) => {
    const inlineItem = inlineByTask.get(t.id) || null;
    let itemHtml = '';
    if (t.state === 'blocked_on_owner') {
      const item = inlineItem;
      if (item && item.status === 'deferred') {
        itemHtml = `<div class="inline-item" id="item-${esc(item.id)}">
          <div class="headline">${esc(item.headline)}</div>
          <div class="meta">Deferred until ${esc(fmtTime(item.deferred_until))}</div>
          <div class="question">${esc(item.question)}</div>
          ${actionControls(item, returnPath)}
        </div>`;
      } else if (item) {
        const itemOverdue = Boolean(item.needs_by && Date.parse(item.needs_by) < nowMs);
        itemHtml = `<div class="inline-item" id="item-${esc(item.id)}">
          <div class="headline">${esc(item.headline)}</div>
          <div class="meta">needs by <span class="goal-due ${itemOverdue ? 'overdue' : ''}">${esc(fmtTime(item.needs_by))}</span></div>
          <div class="question">${esc(item.question)}</div>
          ${actionControls(item, returnPath)}
        </div>`;
      } else {
        itemHtml = '<div class="meta">No open action item</div>';
      }
    }
    return `<div class="card task-item" id="progress-task-${esc(t.id)}">
      <div class="row"><span class="title">${esc(t.title)}</span>${stateBadge(t.state)}</div>
      ${taskMetaLineHtml(t, inlineItem, hb)}
      ${t.acceptance ? `<div class="acceptance">Done means: ${esc(t.acceptance)}</div>` : ''}
      ${itemHtml}
    </div>`;
  }).join('');

  const inProgressBody = inProgress.length
    ? inProgressHtml
    : `<div class="empty">${
        allTasks.length === 0
          ? 'No tasks in this goal yet.'
          : `Nothing in progress. ${terminalTasks.length} tasks closed.`
      }</div>`;
  const inProgressSection = `<h2>In progress (${counts.tasks_in_progress})</h2>
    ${inProgressBody}`;

  const closedItemsHtml = closed.map((item) => {
    let body = '';
    if (item.status === 'answered') {
      const opts = Array.isArray(item.options) ? item.options : parseJson(item.options, []);
      const opt = findOption(opts, item.answer_option);
      const optLabel = item.answer_option ? (opt ? opt.label : item.answer_option) : null;
      body = `<div class="closed-meta">Answered: ${esc(item.answer || '')}${
        optLabel ? ` · option: ${esc(optLabel)}` : ''
      } · ${esc(fmtTime(item.answered_at))}${
        item.answered_by ? ` · by ${esc(item.answered_by)}` : ''
      }</div>`;
    } else if (item.status === 'dropped') {
      body = `<div class="closed-meta">Dropped: ${esc(item.drop_reason || '')}</div>`;
    }
    return `<div class="card closed-item" id="closed-${esc(item.id)}">
      <div class="headline">${esc(item.headline)}</div>
      <div class="meta">task: ${esc(item.task_title || item.task_id)} · ${esc(item.status)}</div>
      ${body}
    </div>`;
  }).join('');

  const closedTasksHtml = terminalTasks.map((t) => `<div class="card closed-item closed-task" id="closed-task-${esc(t.id)}">
    <div class="row"><span class="title">${esc(t.title)}</span>${stateBadge(t.state)}</div>
    <div class="meta">owner: ${esc(t.owner_agent || 'unassigned')} · updated ${esc(fmtTime(t.updated_at))}</div>
  </div>`).join('');

  let closedSummary = null;
  if (counts.closed_tasks > 0 && counts.closed_items > 0) {
    closedSummary = `Closed: ${counts.closed_tasks} tasks · ${counts.closed_items} items`;
  } else if (counts.closed_tasks > 0) {
    closedSummary = `Closed: ${counts.closed_tasks} tasks`;
  } else if (counts.closed_items > 0) {
    closedSummary = `Closed: ${counts.closed_items} items`;
  }
  const closedTasksGroup = counts.closed_tasks > 0
    ? `<h3 class="closed-group-title">Closed tasks (${counts.closed_tasks})</h3>${closedTasksHtml}`
    : '';
  const closedItemsNote = counts.closed_items > 20
    ? `<div class="meta">Showing latest 20 of ${counts.closed_items}.</div>`
    : '';
  const closedItemsGroup = counts.closed_items > 0
    ? `<h3 class="closed-group-title">Closed items (${counts.closed_items})</h3>${closedItemsNote}${closedItemsHtml}`
    : '';
  const closedDetails = closedSummary
    ? `<details class="closed"><summary>${closedSummary}</summary>
        ${closedTasksGroup}
        ${closedItemsGroup}
      </details>`
    : '';

  const tasksTable = allTasks.length
    ? `<div class="table-wrap"><table class="task-table">
        <thead><tr>
          <th>Task</th><th>State</th><th>Owner</th><th>Needs by</th><th>Next check</th><th>Updated</th>
        </tr></thead>
        <tbody>${allTasks.map((t) => {
          const terminal = TERMINAL_STATES.has(t.state);
          return `<tr class="task-row ${terminal ? 'muted' : ''}" id="task-${esc(t.id)}">
            <td class="task-title">${esc(t.title)}</td>
            <td>${stateBadge(t.state)}</td>
            <td>${esc(t.owner_agent || 'unassigned')}</td>
            <td>${esc(fmtTime(t.needs_by))}</td>
            <td>${esc(fmtTime(t.next_check_at))}</td>
            <td>${esc(fmtTime(t.updated_at))}</td>
          </tr>`;
        }).join('')}</tbody>
      </table></div>`
    : '';

  const allTasksDetails = allTasks.length
    ? `<details class="all-tasks"><summary>All tasks (${counts.tasks_total})</summary>
        ${tasksTable}
      </details>`
    : '';

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(goal.title)} — Tenon</title>
<style>${PAGE_CSS}</style>
</head>
<body>
<main>
  <a class="back" href="/">← All goals</a>
  <h1>${esc(goal.title)}</h1>
  <div class="sub">Goal ${esc(goal.id)} · <span class="badge state-${esc(goal.state)}">${esc(goal.state)}</span></div>
  ${flash}

  <div class="card goal-detail">
    <div class="meta">Target date: ${goal.target_date ? esc(goal.target_date) : 'none'} · Owner: ${esc(goal.owner_agent || 'unassigned')} · State: ${esc(goal.state)}</div>
    ${goal.outcome ? `<p class="outcome">${esc(goal.outcome)}</p>` : ''}
    ${goal.status_note ? `<p class="status-note">${esc(goal.status_note)}</p>` : '<p class="meta">No status note yet.</p>'}
    ${nextStepsHtml(goal)}
    <div class="progress">${progressLine(counts)}</div>
  </div>

  ${inProgressSection}
  ${closedDetails}
  ${allTasksDetails}

  <footer>
    <a href="/">goals</a>
    <a href="/api/goals/${encodeURIComponent(goal.id)}">goal JSON</a>
    <a href="/health">health</a>
  </footer>
</main>
${REFRESH_SCRIPT}
</body>
</html>`;
}

function renderNotFoundPage(message) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Not found — Tenon</title>
<style>${PAGE_CSS}</style>
</head>
<body>
<main>
  <a class="back" href="/">← All goals</a>
  <h1>Not found</h1>
  <div class="card"><p>${esc(message)}</p></div>
</main>
</body>
</html>`;
}

// ---------------------------------------------------------------------------
// HTTP handlers
// ---------------------------------------------------------------------------

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload, null, 2);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

function sendHtml(res, status, html) {
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(html),
  });
  res.end(html);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 1_000_000) {
        reject(new HttpError(413, 'Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        const parsed = JSON.parse(raw);
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return reject(new HttpError(400, 'JSON body must be an object'));
        }
        resolve(parsed);
      } catch {
        reject(new HttpError(400, 'Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function readFormBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 1_000_000) {
        reject(new HttpError(413, 'Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const params = new URLSearchParams(raw);
      const out = {};
      for (const [key, value] of params) {
        if (!Object.prototype.hasOwnProperty.call(out, key)) out[key] = value;
      }
      resolve(out);
    });
    req.on('error', reject);
  });
}

function checkSameOrigin(req) {
  const origin = req.headers.origin;
  if (origin !== undefined && origin !== '') {
    let originHost = null;
    try {
      originHost = new URL(origin).host;
    } catch {
      originHost = null;
    }
    const host = req.headers.host;
    if (!originHost || !host || originHost !== host) {
      throw new HttpError(403, 'Cross-origin request rejected');
    }
  }
  const fetchSite = req.headers['sec-fetch-site'];
  if (fetchSite !== undefined && fetchSite !== '' && fetchSite !== 'same-origin') {
    throw new HttpError(403, 'Cross-origin request rejected');
  }
}

function requireJsonContentType(req) {
  const raw = req.headers['content-type'];
  const type = typeof raw === 'string' ? raw.split(';')[0].trim().toLowerCase() : '';
  if (type !== 'application/json') {
    throw new HttpError(415, 'content-type must be application/json');
  }
}

function safeReturnPath(value) {
  if (typeof value !== 'string') return '/';
  if (value === '/') return '/';
  if (/^\/goals\/[A-Za-z0-9_-]+$/.test(value)) return value;
  return '/';
}

function sendRedirect(res, location) {
  res.writeHead(303, {
    location,
    'cache-control': 'no-store',
    'content-length': 0,
  });
  res.end();
}

function uiRedirect(res, returnPath, flash, itemId) {
  const q = new URLSearchParams();
  if (flash) q.set('flash', flash);
  if (itemId) q.set('item', itemId);
  const qs = q.toString();
  sendRedirect(res, qs ? `${returnPath}?${qs}` : returnPath);
}

function handleHealth() {
  const hb = heartbeatStatus();
  const taskRows = db.prepare('SELECT state, COUNT(*) AS n FROM tasks GROUP BY state').all();
  const byState = Object.fromEntries(STATES.map((s) => [s, 0]));
  let totalTasks = 0;
  for (const r of taskRows) {
    byState[r.state] = r.n;
    totalTasks += r.n;
  }
  const openItems = db.prepare(
    `SELECT COUNT(*) AS n FROM action_items WHERE status IN ('open', 'deferred')`
  ).get().n;
  const queue = queueRows({ filter: 'all' });
  const goalRows = db.prepare('SELECT state, COUNT(*) AS n FROM goals GROUP BY state').all();
  const goalsByState = Object.fromEntries(GOAL_STATES.map((s) => [s, 0]));
  let totalGoals = 0;
  for (const r of goalRows) {
    goalsByState[r.state] = r.n;
    totalGoals += r.n;
  }
  return {
    ok: true,
    service: 'tasks-service',
    version: SERVICE_VERSION,
    now: hb.now,
    last_heartbeat: hb.last_heartbeat,
    stale: hb.stale,
    stale_after_minutes: hb.stale_after_minutes,
    counts: {
      tasks: totalTasks,
      by_state: byState,
      goals: totalGoals,
      goals_by_state: goalsByState,
      open_action_items: openItems,
      queue: queue.length,
    },
  };
}

function handleListGoals() {
  const rows = db.prepare(
    `SELECT * FROM goals
     ORDER BY CASE state
       WHEN 'active' THEN 0
       WHEN 'paused' THEN 1
       WHEN 'done' THEN 2
       ELSE 3 END,
       COALESCE(target_date, '9999-99-99') ASC,
       updated_at DESC`
  ).all();
  return { goals: rows.map(goalWithRollup), count: rows.length };
}

function handleCreateGoal(body) {
  const title = requiredString(body, 'title', 300);
  const outcome = requiredString(body, 'outcome', 4000);
  const statusNote = optionalString(body, 'status_note', 4000);
  const nextSteps = optionalNextSteps(body, 'next_steps', 240);
  const state = body.state === undefined || body.state === null ? 'active' : body.state;
  if (!GOAL_STATES.includes(state)) {
    throw new HttpError(400, `state must be one of: ${GOAL_STATES.join(', ')}`);
  }
  const ownerAgent = optionalString(body, 'owner_agent', 300);
  const targetDate = optionalDate(body, 'target_date');
  const id = newId('goal');
  const now = nowIso();
  const actor = optionalString(body, 'actor') || optionalString(body, 'created_by') || 'api';
  db.prepare(
    `INSERT INTO goals (
       id, title, outcome, status_note, next_steps, state, owner_agent, target_date, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(id, title, outcome, statusNote, nextSteps, state, ownerAgent, targetDate, now, now);
  logGoalEvent({
    goalId: id,
    type: 'goal_created',
    actor,
    data: { title, state },
    at: now,
  });
  return { goal: goalWithRollup(getGoalRow(id)) };
}

function handleGetGoal(id) {
  const row = getGoalRow(id);
  if (!row) throw new HttpError(404, 'Goal not found');
  const tasks = db.prepare(
    `SELECT * FROM tasks WHERE goal_id = ?
     ORDER BY CASE state
       WHEN 'blocked_on_owner' THEN 0
       WHEN 'scheduled' THEN 1
       WHEN 'waiting_on_condition' THEN 2
       ELSE 3 END,
       COALESCE(needs_by, '9999') ASC,
       created_at DESC`
  ).all(id);
  const items = db.prepare(
    `SELECT ai.* FROM action_items ai
     JOIN tasks t ON t.id = ai.task_id
     WHERE t.goal_id = ?
     ORDER BY ai.created_at DESC`
  ).all(id);
  const history = db.prepare(
    'SELECT * FROM goal_events WHERE goal_id = ? ORDER BY created_at DESC, id DESC LIMIT 200'
  ).all(id);
  return {
    goal: { ...goalOut(row), ...nextStepsFields(row) },
    counts: goalCounts(id),
    blocked: goalBlockedItems(id),
    tasks: tasks.map(taskOut),
    action_items: items.map(actionItemOut),
    history: history.map(goalEventOut),
  };
}

function handlePatchGoal(id, body) {
  const row = getGoalRow(id);
  if (!row) throw new HttpError(404, 'Goal not found');
  const fields = [];
  const values = [];
  const changed = [];
  const add = (col, value) => {
    fields.push(`${col} = ?`);
    values.push(value);
    changed.push(col);
  };
  if (body.title !== undefined) add('title', requiredString(body, 'title', 300));
  if (body.outcome !== undefined) add('outcome', requiredString(body, 'outcome', 4000));
  if (body.status_note !== undefined) add('status_note', optionalString(body, 'status_note', 4000));
  if (body.next_steps !== undefined) add('next_steps', optionalNextSteps(body, 'next_steps', 240));
  if (body.owner_agent !== undefined) add('owner_agent', optionalString(body, 'owner_agent', 300));
  if (body.target_date !== undefined) add('target_date', optionalDate(body, 'target_date'));
  let nextState = null;
  if (body.state !== undefined) {
    if (!GOAL_STATES.includes(body.state)) {
      throw new HttpError(400, `state must be one of: ${GOAL_STATES.join(', ')}`);
    }
    nextState = body.state;
    add('state', nextState);
  }
  if (fields.length === 0) {
    throw new HttpError(400, 'No updatable fields provided');
  }
  const now = nowIso();
  const actor = optionalString(body, 'actor') || 'api';
  add('updated_at', now);
  values.push(id);
  db.prepare(`UPDATE goals SET ${fields.join(', ')} WHERE id = ?`).run(...values);

  const stateChanged = nextState !== null && nextState !== row.state;
  const otherChanged = changed.filter((c) => c !== 'state');
  if (stateChanged) {
    logGoalEvent({
      goalId: id,
      type: 'goal_status_updated',
      actor,
      data: { from: row.state, to: nextState },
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
  return { goal: goalWithRollup(getGoalRow(id)) };
}

function handleListTasks(url) {
  const state = url.searchParams.get('state');
  const project = url.searchParams.get('project');
  const q = url.searchParams.get('q');
  const goalId = url.searchParams.get('goal_id');
  const clauses = [];
  const params = [];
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
  if (q) {
    clauses.push('(title LIKE ? OR outcome LIKE ? OR acceptance LIKE ? OR id LIKE ?)');
    const like = `%${q}%`;
    params.push(like, like, like, like);
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const rows = db.prepare(
    `SELECT * FROM tasks ${where} ORDER BY updated_at DESC, created_at DESC`
  ).all(...params);
  return { tasks: rows.map(taskOut), count: rows.length };
}

function handleCreateTask(body) {
  const title = requiredString(body, 'title', 300);
  const state = body.state === undefined || body.state === null ? 'scheduled' : body.state;
  if (!STATES.includes(state)) {
    throw new HttpError(400, `state must be one of: ${STATES.join(', ')}`);
  }
  const goalId = requireGoalExists(body.goal_id);
  const id = newId('tsk');
  const now = nowIso();
  let nextCheckAt = toIso(body.next_check_at, 'next_check_at');
  if (state === 'scheduled' && !nextCheckAt) nextCheckAt = now;
  const lastCheckedAt = body.last_checked_at === undefined
    ? null
    : toIso(body.last_checked_at, 'last_checked_at');
  const condition = body.condition === undefined ? null : jsonText(body.condition);
  const links = optionalArray(body, 'links');
  db.prepare(
    `INSERT INTO tasks (
       id, title, outcome, acceptance, state, project, goal_id, owner_agent,
       next_check_at, condition, timeout_at, needs_by, links,
       action_item_id, last_checked_at, created_by, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`
  ).run(
    id,
    title,
    optionalString(body, 'outcome'),
    optionalString(body, 'acceptance'),
    state,
    optionalString(body, 'project'),
    goalId,
    optionalString(body, 'owner_agent'),
    nextCheckAt,
    condition,
    toIso(body.timeout_at, 'timeout_at'),
    toIso(body.needs_by, 'needs_by'),
    JSON.stringify(links),
    lastCheckedAt,
    optionalString(body, 'created_by') || 'api',
    now,
    now
  );
  logEvent({
    taskId: id,
    type: 'task_created',
    actor: optionalString(body, 'created_by') || 'api',
    data: { state, title },
    at: now,
  });
  return { task: taskOut(getTaskRow(id)) };
}

function handleGetTask(id) {
  const row = getTaskRow(id);
  if (!row) throw new HttpError(404, 'Task not found');
  const items = db.prepare(
    'SELECT * FROM action_items WHERE task_id = ? ORDER BY created_at DESC'
  ).all(id);
  const history = db.prepare(
    'SELECT * FROM task_events WHERE task_id = ? ORDER BY created_at DESC, id DESC LIMIT 200'
  ).all(id);
  return {
    task: taskOut(row),
    action_items: items.map(actionItemOut),
    history: history.map(eventOut),
  };
}

function handlePatchTask(id, body) {
  const row = getTaskRow(id);
  if (!row) throw new HttpError(404, 'Task not found');
  if (Object.prototype.hasOwnProperty.call(body, 'state')) {
    throw new HttpError(400, 'Use POST /api/tasks/:id/transition to change state');
  }
  const fields = [];
  const values = [];
  const changed = [];

  const add = (col, value) => {
    fields.push(`${col} = ?`);
    values.push(value);
    changed.push(col);
  };

  if (body.title !== undefined) add('title', requiredString(body, 'title', 300));
  if (body.outcome !== undefined) add('outcome', optionalString(body, 'outcome'));
  if (body.acceptance !== undefined) add('acceptance', optionalString(body, 'acceptance'));
  if (body.project !== undefined) add('project', optionalString(body, 'project'));
  if (body.goal_id !== undefined) add('goal_id', requireGoalExists(body.goal_id));
  if (body.owner_agent !== undefined) add('owner_agent', optionalString(body, 'owner_agent'));
  if (body.next_check_at !== undefined) {
    const nextCheckAt = toIso(body.next_check_at, 'next_check_at');
    if (row.state === 'scheduled' && !nextCheckAt) {
      throw new HttpError(400, 'next_check_at is required for scheduled tasks');
    }
    add('next_check_at', nextCheckAt);
  }
  if (body.last_checked_at !== undefined) {
    add('last_checked_at', toIso(body.last_checked_at, 'last_checked_at'));
  }
  if (body.condition !== undefined) add('condition', jsonText(body.condition));
  if (body.timeout_at !== undefined) add('timeout_at', toIso(body.timeout_at, 'timeout_at'));
  if (body.needs_by !== undefined) add('needs_by', toIso(body.needs_by, 'needs_by'));
  if (body.links !== undefined) add('links', JSON.stringify(optionalArray(body, 'links')));
  if (body.action_item_id !== undefined) add('action_item_id', optionalString(body, 'action_item_id'));

  if (fields.length === 0) {
    throw new HttpError(400, 'No updatable fields provided');
  }
  const now = nowIso();
  add('updated_at', now);
  values.push(id);
  db.prepare(`UPDATE tasks SET ${fields.join(', ')} WHERE id = ?`).run(...values);
  logEvent({
    taskId: id,
    type: 'task_updated',
    actor: optionalString(body, 'actor') || 'api',
    data: { fields: changed },
    at: now,
  });
  return { task: taskOut(getTaskRow(id)) };
}

function handleTransition(id, body) {
  const row = getTaskRow(id);
  if (!row) throw new HttpError(404, 'Task not found');
  const target = body.state ?? body.to;
  if (!target || !STATES.includes(target)) {
    throw new HttpError(400, `state must be one of: ${STATES.join(', ')}`);
  }
  const allowed = TRANSITIONS[row.state] || [];
  if (!allowed.includes(target)) {
    throw new HttpError(409, `Illegal transition: ${row.state} -> ${target}`, { allowed });
  }
  if (target === 'done' && !hasEvidence(body.evidence)) {
    throw new HttpError(
      400,
      'evidence is required and must be non-empty to transition to done',
      undefined,
      'evidence_required'
    );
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
  const now = nowIso();
  const actor = optionalString(body, 'actor') || 'api';
  const reason = optionalString(body, 'reason');
  const evidence = body.evidence ?? null;

  let nextCheckAt = row.next_check_at;
  if (body.next_check_at !== undefined) {
    nextCheckAt = toIso(body.next_check_at, 'next_check_at');
  }
  if (target === 'scheduled' && !nextCheckAt) nextCheckAt = now;
  if (target === 'blocked_on_owner') nextCheckAt = null;

  const actionItemId = target === 'blocked_on_owner' ? blockedItem.id : null;
  db.prepare(
    'UPDATE tasks SET state = ?, next_check_at = ?, action_item_id = ?, updated_at = ? WHERE id = ?'
  ).run(target, nextCheckAt, actionItemId, now, id);

  // Leaving blocked_on_owner closes any still-open action item for the task.
  if (target !== 'blocked_on_owner') {
    const openItems = db.prepare(
      `SELECT * FROM action_items WHERE task_id = ? AND status IN ('open', 'deferred')`
    ).all(id);
    for (const item of openItems) {
      db.prepare(
        `UPDATE action_items SET status = 'dropped', drop_reason = ?, deferred_until = NULL, updated_at = ?
         WHERE id = ?`
      ).run(`task transitioned to ${target}`, now, item.id);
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

  logEvent({
    taskId: id,
    type: 'task_transitioned',
    actor,
    data: { from: row.state, to: target, reason, evidence },
    at: now,
  });
  return { task: taskOut(getTaskRow(id)) };
}

function handleListTaskActionItems(id) {
  const row = getTaskRow(id);
  if (!row) throw new HttpError(404, 'Task not found');
  const items = db.prepare(
    'SELECT * FROM action_items WHERE task_id = ? ORDER BY created_at DESC'
  ).all(id);
  return { action_items: items.map(actionItemOut), count: items.length };
}

function handleCreateActionItem(taskId, body) {
  const task = getTaskRow(taskId);
  if (!task) throw new HttpError(404, 'Task not found');
  if (TERMINAL_STATES.has(task.state)) {
    throw new HttpError(409, `Cannot add an action item to a task in state ${task.state}`);
  }
  const headline = requiredString(body, 'headline', 120);
  const question = requiredString(body, 'question', 1000);
  const rawOptions = optionalArray(body, 'options');
  if (rawOptions.length > 4) {
    throw new HttpError(400, 'options may have at most 4 entries');
  }
  const options = normalizeOptions(rawOptions);
  let kind = body.kind;
  if (kind === undefined || kind === null || kind === '') {
    kind = options.length > 0 ? 'decision' : 'info';
  } else if (typeof kind !== 'string' || !ACTION_ITEM_KINDS.includes(kind)) {
    throw new HttpError(400, `kind must be one of: ${ACTION_ITEM_KINDS.join(', ')}`);
  }
  if (kind === 'decision') {
    if (options.length < 1 || options.length > 4) {
      throw new HttpError(400, 'decision items require 1-4 options');
    }
    const keys = new Set();
    for (const opt of options) {
      if (keys.has(opt.key)) {
        throw new HttpError(400, `Duplicate option key: ${opt.key}`);
      }
      keys.add(opt.key);
    }
  } else if (options.length > 0) {
    throw new HttpError(400, `${kind} items must not have options`);
  }
  const links = optionalArray(body, 'links');
  let dedupeKey = null;
  if (body.dedupe_key !== undefined && body.dedupe_key !== null && String(body.dedupe_key).trim()) {
    dedupeKey = String(body.dedupe_key).trim();
  } else if (
    body.blocking_event_id !== undefined &&
    body.blocking_event_id !== null &&
    String(body.blocking_event_id).trim()
  ) {
    dedupeKey = `${taskId}:${String(body.blocking_event_id).trim()}`;
  }

  if (dedupeKey) {
    const existing = db.prepare('SELECT * FROM action_items WHERE dedupe_key = ?').get(dedupeKey);
    if (existing) {
      if (existing.task_id !== taskId) {
        throw new HttpError(
          409,
          'dedupe_key is already used by another task',
          { existing_action_item_id: existing.id, task_id: existing.task_id },
          'dedupe_key_conflict'
        );
      }
      return { status: 200, payload: { action_item: actionItemOut(existing), deduped: true } };
    }
  }

  const openExisting = findOpenActionItem(taskId);
  if (openExisting) {
    throw new HttpError(409, 'Task already has an open action item', {
      existing_action_item_id: openExisting.id,
    });
  }

  const now = nowIso();
  const id = newId('act');
  const actor = optionalString(body, 'actor') || optionalString(body, 'created_by') || 'api';
  try {
    db.prepare(
      `INSERT INTO action_items (
         id, task_id, headline, question, context, options, kind, recommendation,
         needs_by, if_missed, amount, links, dedupe_key, status,
         queue_task_id, source, created_by, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?)`
    ).run(
      id,
      taskId,
      headline,
      question,
      optionalString(body, 'context'),
      JSON.stringify(options),
      kind,
      optionalString(body, 'recommendation'),
      toIso(body.needs_by, 'needs_by'),
      optionalString(body, 'if_missed'),
      optionalNumber(body, 'amount'),
      JSON.stringify(links),
      dedupeKey,
      optionalString(body, 'queue_task_id'),
      optionalString(body, 'source') || 'api',
      actor,
      now,
      now
    );
  } catch (err) {
    if (dedupeKey && /UNIQUE/i.test(String(err && err.message))) {
      const existing = db.prepare('SELECT * FROM action_items WHERE dedupe_key = ?').get(dedupeKey);
      if (existing) {
        if (existing.task_id !== taskId) {
          throw new HttpError(
            409,
            'dedupe_key is already used by another task',
            { existing_action_item_id: existing.id, task_id: existing.task_id },
            'dedupe_key_conflict'
          );
        }
        return { status: 200, payload: { action_item: actionItemOut(existing), deduped: true } };
      }
    }
    throw err;
  }

  if (task.state !== 'blocked_on_owner') {
    db.prepare(
      `UPDATE tasks SET state = 'blocked_on_owner', action_item_id = ?, next_check_at = NULL, updated_at = ? WHERE id = ?`
    ).run(id, now, taskId);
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
      `UPDATE tasks SET action_item_id = ?, next_check_at = NULL, updated_at = ? WHERE id = ?`
    ).run(id, now, taskId);
  }

  logEvent({
    taskId,
    actionItemId: id,
    type: 'action_item_created',
    actor,
    data: { headline, kind, dedupe_key: dedupeKey },
    at: now,
  });

  return {
    status: 201,
    payload: { action_item: actionItemOut(getActionItemRow(id)), task: taskOut(getTaskRow(taskId)) },
  };
}

function handleQueue(url) {
  const project = url.searchParams.get('project') || null;
  const filter = url.searchParams.get('filter') || 'all';
  if (!['all', 'today', 'overdue'].includes(filter)) {
    throw new HttpError(400, 'filter must be one of: all, today, overdue');
  }
  const items = queueRows({ project, filter });
  const hb = heartbeatStatus();
  return {
    generated_at: hb.now,
    count: items.length,
    filter,
    project,
    items,
    heartbeat: {
      last_heartbeat: hb.last_heartbeat,
      stale: hb.stale,
      age_seconds: hb.age_seconds,
      stale_after_minutes: hb.stale_after_minutes,
    },
  };
}

function handleAnswerActionItem(id, body) {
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

    const kind = itemKindOf(item);
    const options = parseJson(item.options, []);
    const rawOption = body.option ?? body.option_key ?? null;
    const rawAnswer = body.answer ?? null;
    const rawNote = body.note ?? null;

    if (rawOption !== null && typeof rawOption !== 'string') {
      throw new HttpError(400, 'option must be a string');
    }
    if (rawAnswer !== null && typeof rawAnswer !== 'string') {
      throw new HttpError(400, 'answer must be a string');
    }
    if (rawNote !== null && typeof rawNote !== 'string') {
      throw new HttpError(400, 'note must be a string');
    }

    let answerText = null;
    let answerOption = null;
    let note = rawNote === null ? null : rawNote.trim();
    if (note === '') note = null;
    if (note !== null && note.length > 4000) {
      throw new HttpError(400, 'note is too long (max 4000 chars)', undefined, 'bad_answer');
    }

    if (kind === 'decision') {
      if (rawOption !== null && rawOption.trim() !== '') {
        if (rawAnswer !== null && rawAnswer.trim() !== '') {
          throw new HttpError(400, 'Provide either option or answer, not both', undefined, 'bad_answer');
        }
        const match = findOption(options, rawOption);
        if (!match) {
          throw new HttpError(400, `Unknown option: ${rawOption}`, undefined, 'unknown_option');
        }
        answerOption = match.key;
        answerText = `option: ${match.key}`;
      } else {
        const text = rawAnswer === null ? '' : rawAnswer.trim();
        if (!text) {
          throw new HttpError(400, 'answer is required and must be non-empty', undefined, 'empty_answer');
        }
        if (text.length > 4000) {
          throw new HttpError(400, 'answer is too long (max 4000 chars)', undefined, 'bad_answer');
        }
        answerText = text;
      }
    } else if (kind === 'info') {
      if (rawOption !== null && rawOption.trim() !== '') {
        throw new HttpError(400, 'info items do not accept an option', undefined, 'unknown_option');
      }
      const text = rawAnswer === null ? '' : rawAnswer.trim();
      if (!text) {
        throw new HttpError(400, 'answer is required and must be non-empty', undefined, 'empty_answer');
      }
      if (text.length > 4000) {
        throw new HttpError(400, 'answer is too long (max 4000 chars)', undefined, 'bad_answer');
      }
      answerText = text;
    } else {
      // action
      if (rawOption !== null && rawOption.trim() !== '') {
        throw new HttpError(400, 'action items do not accept an option', undefined, 'bad_answer');
      }
      const text = rawAnswer === null ? '' : rawAnswer.trim();
      if (text.length > 4000) {
        throw new HttpError(400, 'answer is too long (max 4000 chars)', undefined, 'bad_answer');
      }
      answerText = text || 'done';
    }

    const answeredBy = optionalString(body, 'answered_by') || optionalString(body, 'actor') || 'owner';
    const now = nowIso();
    db.prepare(
      `UPDATE action_items
       SET status = 'answered', answer = ?, answer_option = ?, answer_note = ?,
           answered_at = ?, answered_by = ?, deferred_until = NULL, updated_at = ?
       WHERE id = ?`
    ).run(answerText, answerOption, note, now, answeredBy, now, id);

    const task = getTaskRow(item.task_id);
    const moved = Boolean(task && task.state === 'blocked_on_owner' && task.action_item_id === id);
    if (moved) {
      db.prepare(
        `UPDATE tasks SET state = 'scheduled', action_item_id = NULL, next_check_at = ?, updated_at = ?
         WHERE id = ?`
      ).run(now, now, task.id);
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
      action_item: actionItemOut(getActionItemRow(id)),
      task: taskOut(getTaskRow(item.task_id)),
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

function handleDeferActionItem(id, body) {
  const item = getActionItemRow(id);
  if (!item) throw new HttpError(404, 'Action item not found');
  if (item.status === 'answered') {
    throw new HttpError(409, 'Action item is already answered', undefined, 'already_answered');
  }
  if (item.status === 'dropped') {
    throw new HttpError(409, 'Action item is dropped', undefined, 'already_answered');
  }

  const until = toIso(body.until ?? body.deferred_until ?? body.remind_at, 'until');
  if (!until) throw new HttpError(400, 'until is required');

  const now = nowIso();
  const actor = optionalString(body, 'actor') || 'owner';
  db.prepare(
    `UPDATE action_items SET status = 'deferred', deferred_until = ?, updated_at = ? WHERE id = ?`
  ).run(until, now, id);
  logEvent({
    taskId: item.task_id,
    actionItemId: id,
    type: 'action_item_deferred',
    actor,
    data: { until },
    at: now,
  });
  return { action_item: actionItemOut(getActionItemRow(id)) };
}

function handleDropActionItem(id, body) {
  const item = getActionItemRow(id);
  if (!item) throw new HttpError(404, 'Action item not found');
  if (item.status === 'answered') {
    throw new HttpError(409, 'Action item is already answered', undefined, 'already_answered');
  }
  if (item.status === 'dropped') {
    throw new HttpError(409, 'Action item is already dropped', undefined, 'already_answered');
  }

  const reasonRaw = body.reason;
  if (typeof reasonRaw !== 'string' || !reasonRaw.trim()) {
    throw new HttpError(400, 'reason is required and must be a non-empty string', undefined, 'reason_required');
  }
  if (reasonRaw.length > 1000) {
    throw new HttpError(400, 'reason is too long (max 1000 chars)', undefined, 'reason_required');
  }
  const reason = reasonRaw.trim();
  const now = nowIso();
  const actor = optionalString(body, 'actor') || 'owner';
  db.prepare(
    `UPDATE action_items
     SET status = 'dropped', drop_reason = ?, deferred_until = NULL, updated_at = ?
     WHERE id = ?`
  ).run(reason, now, id);

  const task = getTaskRow(item.task_id);
  if (task && task.state === 'blocked_on_owner' && task.action_item_id === id) {
    db.prepare(
      `UPDATE tasks SET state = 'dropped', action_item_id = NULL, updated_at = ? WHERE id = ?`
    ).run(now, task.id);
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

  return {
    action_item: actionItemOut(getActionItemRow(id)),
    task: taskOut(getTaskRow(item.task_id)),
  };
}

function handlePostHeartbeat(body) {
  const now = nowIso();
  let errors = 0;
  let detail = null;
  if (Array.isArray(body.errors)) {
    errors = body.errors.length;
    detail = body.errors;
  } else {
    errors = nonNegativeInt(body.errors, 'errors');
  }
  const ranAt = body.ran_at ? toIso(body.ran_at, 'ran_at') : now;
  const result = db.prepare(
    `INSERT INTO heartbeats (
       ran_at, tasks_checked, transitions, items_created, errors, detail, note, source
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    ranAt,
    nonNegativeInt(body.tasks_checked, 'tasks_checked'),
    nonNegativeInt(body.transitions, 'transitions'),
    nonNegativeInt(body.items_created, 'items_created'),
    errors,
    detail === null ? null : JSON.stringify(detail),
    optionalString(body, 'note'),
    optionalString(body, 'source') || 'openclaw-cron'
  );
  const row = db.prepare('SELECT * FROM heartbeats WHERE id = ?').get(result.lastInsertRowid);
  const status = heartbeatStatus();
  return { heartbeat: heartbeatOut(row), stale: status.stale, age_seconds: status.age_seconds };
}

function handleGetHeartbeat() {
  return heartbeatStatus();
}

function handleEvents(url) {
  const taskId = url.searchParams.get('task_id');
  const type = url.searchParams.get('type');
  const limitRaw = Number(url.searchParams.get('limit') || 100);
  const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(Math.floor(limitRaw), 1), 1000) : 100;
  const clauses = [];
  const params = [];
  if (taskId) {
    clauses.push('task_id = ?');
    params.push(taskId);
  }
  if (type) {
    clauses.push('type = ?');
    params.push(type);
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const rows = db.prepare(
    `SELECT * FROM task_events ${where} ORDER BY created_at DESC, id DESC LIMIT ?`
  ).all(...params, limit);
  return { events: rows.map(eventOut), count: rows.length };
}

function handleExport() {
  const goals = db.prepare('SELECT * FROM goals ORDER BY created_at ASC').all().map(goalOut);
  const goalEvents = db.prepare('SELECT * FROM goal_events ORDER BY id ASC').all().map(goalEventOut);
  const tasks = db.prepare('SELECT * FROM tasks ORDER BY created_at ASC').all().map(taskOut);
  const actionItems = db.prepare('SELECT * FROM action_items ORDER BY created_at ASC').all().map(actionItemOut);
  const events = db.prepare('SELECT * FROM task_events ORDER BY id ASC').all().map(eventOut);
  const heartbeats = db.prepare('SELECT * FROM heartbeats ORDER BY ran_at ASC, id ASC').all().map(heartbeatOut);
  return {
    exported_at: nowIso(),
    version: SERVICE_VERSION,
    goals,
    goal_events: goalEvents,
    tasks,
    action_items: actionItems,
    task_events: events,
    heartbeats,
  };
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    let seg;
    try {
      seg = url.pathname.split('/').filter(Boolean).map((s) => decodeURIComponent(s));
    } catch {
      throw new HttpError(400, 'Invalid URL encoding');
    }
    const method = req.method || 'GET';

    if (seg.length === 0) {
      if (method !== 'GET' && method !== 'HEAD') {
        throw new HttpError(405, 'Method not allowed');
      }
      const html = renderPage(url);
      if (method === 'HEAD') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end();
      } else {
        sendHtml(res, 200, html);
      }
      return;
    }

    if (seg.length === 1 && seg[0] === 'health') {
      if (method !== 'GET') throw new HttpError(405, 'Method not allowed');
      sendJson(res, 200, handleHealth());
      return;
    }

    if (seg[0] === 'goals') {
      if (method !== 'GET' && method !== 'HEAD') {
        throw new HttpError(405, 'Method not allowed');
      }
      if (seg.length === 2) {
        const row = getGoalRow(seg[1]);
        if (row) {
          const html = renderGoalPage(row, url);
          if (method === 'HEAD') {
            res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
            res.end();
          } else {
            sendHtml(res, 200, html);
          }
          return;
        }
        const html = renderNotFoundPage(`No goal with id "${seg[1]}".`);
        if (method === 'HEAD') {
          res.writeHead(404, { 'content-type': 'text/html; charset=utf-8' });
          res.end();
        } else {
          sendHtml(res, 404, html);
        }
        return;
      }
      const html = renderNotFoundPage('That goal page does not exist.');
      if (method === 'HEAD') {
        res.writeHead(404, { 'content-type': 'text/html; charset=utf-8' });
        res.end();
      } else {
        sendHtml(res, 404, html);
      }
      return;
    }

    if (seg[0] === 'api') {
      if (!['GET', 'HEAD', 'OPTIONS'].includes(method)) {
        checkSameOrigin(req);
        requireJsonContentType(req);
      }
      if (seg[1] === 'goals') {
        if (seg.length === 2) {
          if (method === 'GET') {
            sendJson(res, 200, handleListGoals());
            return;
          }
          if (method === 'POST') {
            const body = await readBody(req);
            sendJson(res, 201, handleCreateGoal(body));
            return;
          }
          throw new HttpError(405, 'Method not allowed');
        }
        if (seg.length === 3) {
          const id = seg[2];
          if (method === 'GET') {
            sendJson(res, 200, handleGetGoal(id));
            return;
          }
          if (method === 'PATCH') {
            const body = await readBody(req);
            sendJson(res, 200, handlePatchGoal(id, body));
            return;
          }
          throw new HttpError(405, 'Method not allowed');
        }
      }

      if (seg[1] === 'tasks') {
        if (seg.length === 2) {
          if (method === 'GET') {
            sendJson(res, 200, handleListTasks(url));
            return;
          }
          if (method === 'POST') {
            const body = await readBody(req);
            sendJson(res, 201, handleCreateTask(body));
            return;
          }
          throw new HttpError(405, 'Method not allowed');
        }
        if (seg.length === 3) {
          const id = seg[2];
          if (method === 'GET') {
            sendJson(res, 200, handleGetTask(id));
            return;
          }
          if (method === 'PATCH') {
            const body = await readBody(req);
            sendJson(res, 200, handlePatchTask(id, body));
            return;
          }
          throw new HttpError(405, 'Method not allowed');
        }
        if (seg.length === 4 && seg[3] === 'transition') {
          if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
          const body = await readBody(req);
          sendJson(res, 200, handleTransition(seg[2], body));
          return;
        }
        if (seg.length === 4 && seg[3] === 'action-items') {
          if (method === 'GET') {
            sendJson(res, 200, handleListTaskActionItems(seg[2]));
            return;
          }
          if (method === 'POST') {
            const body = await readBody(req);
            const result = handleCreateActionItem(seg[2], body);
            sendJson(res, result.status, result.payload);
            return;
          }
          throw new HttpError(405, 'Method not allowed');
        }
      }

      if (seg.length === 2 && seg[1] === 'queue') {
        if (method !== 'GET') throw new HttpError(405, 'Method not allowed');
        sendJson(res, 200, handleQueue(url));
        return;
      }

      if (seg[1] === 'action-items' && seg.length === 4) {
        if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
        const id = seg[2];
        const action = seg[3];
        const body = await readBody(req);
        if (action === 'answer') {
          sendJson(res, 200, handleAnswerActionItem(id, body));
          return;
        }
        if (action === 'defer') {
          sendJson(res, 200, handleDeferActionItem(id, body));
          return;
        }
        if (action === 'drop') {
          sendJson(res, 200, handleDropActionItem(id, body));
          return;
        }
        throw new HttpError(404, 'Unknown action item action');
      }

      if (seg.length === 2 && seg[1] === 'heartbeat') {
        if (method === 'GET') {
          sendJson(res, 200, handleGetHeartbeat());
          return;
        }
        if (method === 'POST') {
          const body = await readBody(req);
          sendJson(res, 201, handlePostHeartbeat(body));
          return;
        }
        throw new HttpError(405, 'Method not allowed');
      }

      if (seg.length === 2 && seg[1] === 'events') {
        if (method !== 'GET') throw new HttpError(405, 'Method not allowed');
        sendJson(res, 200, handleEvents(url));
        return;
      }

      if (seg.length === 2 && seg[1] === 'export') {
        if (method !== 'GET') throw new HttpError(405, 'Method not allowed');
        sendJson(res, 200, handleExport());
        return;
      }
    }

    if (seg[0] === 'ui') {
      if (
        seg.length === 4 &&
        seg[1] === 'action-items' &&
        ['answer', 'defer', 'drop'].includes(seg[3])
      ) {
        if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
        checkSameOrigin(req);
        const id = seg[2];
        const action = seg[3];
        const form = await readFormBody(req);
        const returnPath = safeReturnPath(form.return);
        try {
          if (action === 'answer') {
            const result = handleAnswerActionItem(id, {
              option: form.option ?? null,
              answer: form.answer ?? null,
              note: form.note ?? null,
              answered_by: 'owner',
              actor: 'owner',
            });
            const flash = result.action_item.kind === 'action'
              ? 'done'
              : result.action_item.answer_option
                ? 'answered'
                : 'answered_text';
            uiRedirect(res, returnPath, flash, id);
            return;
          }
          if (action === 'defer') {
            const rawHours = form.defer_hours;
            const hours = rawHours === undefined || rawHours === '' ? NaN : Number(rawHours);
            if (!Number.isFinite(hours) || hours < 1 || hours > 720) {
              throw new HttpError(400, 'defer_hours must be between 1 and 720', undefined, 'bad_defer');
            }
            const until = new Date(Date.now() + hours * 3600 * 1000).toISOString();
            handleDeferActionItem(id, { until, actor: 'owner' });
            uiRedirect(res, returnPath, 'deferred', id);
            return;
          }
          handleDropActionItem(id, { reason: form.reason, actor: 'owner' });
          uiRedirect(res, returnPath, 'dropped', id);
          return;
        } catch (err) {
          if (err instanceof HttpError) {
            let code;
            if (err.status === 409) code = 'already_answered';
            else if (err.status === 404) code = 'not_found';
            else if (err.status === 400) {
              code = err.code && FLASH_ERR_CODES.has(err.code) ? err.code : 'bad_request';
            } else {
              code = 'bad_request';
            }
            uiRedirect(res, returnPath, code, id);
            return;
          }
          throw err;
        }
      }
      throw new HttpError(404, 'Not found');
    }

    throw new HttpError(404, 'Not found');
  } catch (err) {
    if (err instanceof HttpError) {
      const payload = { error: err.message };
      if (err.details !== undefined) payload.details = err.details;
      sendJson(res, err.status, payload);
    } else {
      console.error('[tasks-service] unhandled error:', err);
      sendJson(res, 500, { error: 'Internal server error' });
    }
  }
});

server.listen(PORT, HOST, () => {
  const addr = server.address();
  const actualPort = addr && typeof addr === 'object' ? addr.port : PORT;
  console.log(`[tasks-service] listening on http://${HOST}:${actualPort} (db: ${DB_PATH})`);
});

export { server, db, runMigrations };

function shutdown(signal) {
  console.log(`[tasks-service] ${signal} received, shutting down`);
  server.close(() => {
    try {
      db.close();
    } catch {
      // ignore
    }
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 5000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
