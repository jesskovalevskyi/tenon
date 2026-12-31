// Shared constants, validation, row mappers, and pure count/derivation helpers.
// Used by both the SQLite and Firestore storage adapters.

import crypto from 'node:crypto';

export const SERVICE_VERSION = '0.1.0-m0';
export const DEFAULT_WORKSPACE_ID = 'ws_default';
export const DEFAULT_WORKSPACE_SLUG = 'default';
export const WORKSPACE_NAME_MAX = 100;
export const WORKSPACE_SLUG_MAX = 63;
export const WORKSPACE_SLUG_RE = /^[a-z0-9][a-z0-9-]*$/;
// Invites expire after 14 days; expired invites are not pending and cannot be claimed.
export const INVITE_TTL_MS = 14 * 24 * 60 * 60 * 1000;
// Security audit records are retained for 12 months (see docs/security.md, docs/privacy.md).
export const AUDIT_RETENTION_MONTHS = 12;
export const SUMMARY_QUEUE_CAP = 50;
export const SUMMARY_GOALS_CAP = 100;
// Task hierarchy (sub-stories): one nullable self-reference, max depth 2.
export const MAX_TASK_DEPTH = 2;
export const MAX_SUBTASKS = 50;

export const STATES = ['scheduled', 'waiting_on_condition', 'blocked_on_owner', 'done', 'dropped'];
export const TERMINAL_STATES = new Set(['done', 'dropped']);
export const IN_PROGRESS_STATES = ['blocked_on_owner', 'scheduled', 'waiting_on_condition'];
export const IN_PROGRESS_STATE_SET = new Set(IN_PROGRESS_STATES);
export const GOAL_STATES = ['active', 'paused', 'done', 'dropped'];
export const GOAL_KINDS = ['dated', 'standing'];
// Goal result binding (landing v3, handoff §5.2): all-or-none metric binding.
export const METRIC_KEY_RE = /^[a-z][a-z0-9_]*$/;
export const METRIC_KEY_MAX = 64;
export const METRIC_LABEL_MAX = 24;
export const METRIC_SOURCES = ['refresh_job', 'demo_seed'];
export const GOAL_CHECK_RESULTS = ['ok', 'at_risk', 'broken'];
export const GOAL_CONDITION_MAX = 500;
export const GOAL_CHECK_NOTE_MAX = 2000;
export const GOAL_CHECK_ERROR_MAX = 2000;
export const CADENCE_DAYS_MIN = 1;
export const CADENCE_DAYS_MAX = 90;
export const STANDING_SYSTEM_ACTOR = 'system:standing-goals';
export const STANDING_CHECK_ERROR_ESCALATE_AFTER = 3;
export const ACTION_ITEM_KINDS = ['decision', 'action', 'info'];
export const PRIORITIES = ['high', 'medium', 'low'];
export const DEFAULT_PRIORITY = 'medium';
export const PRIORITY_RANK = { high: 0, medium: 1, low: 2 };
export const MISC_GOAL_TITLE = 'Misc';
export const MISC_GOAL_OUTCOME = 'One-off asks not tied to a goal';
export function miscGoalId(workspaceId) {
  return `goal_misc_${workspaceId}`;
}
// Legacy state name kept only for the idempotent rename migration.
export const LEGACY_BLOCKED_STATE = ['blocked_on', 'slava'].join('_');

export const TRANSITIONS = {
  scheduled: ['scheduled', 'waiting_on_condition', 'blocked_on_owner', 'done', 'dropped'],
  waiting_on_condition: ['scheduled', 'blocked_on_owner', 'done'],
  blocked_on_owner: ['scheduled', 'waiting_on_condition', 'done', 'dropped'],
  done: [],
  dropped: [],
};

export class HttpError extends Error {
  constructor(status, message, details = undefined, code = undefined) {
    super(message);
    this.status = status;
    this.details = details;
    this.code = code;
  }
}

export function inviteExpiresAt(now = nowIso(), ttlMs = INVITE_TTL_MS) {
  const ms = Date.parse(now);
  const base = Number.isFinite(ms) ? ms : Date.now();
  return new Date(base + ttlMs).toISOString();
}

// Fail closed: an invite with no expires_at (legacy row) is treated as expired.
export function inviteIsExpired(invite, now = nowIso()) {
  if (!invite) return true;
  if (invite.expired_at) return true;
  if (!invite.expires_at) return true;
  return String(invite.expires_at) <= String(now);
}

function addUtcMonths(now, months) {
  const d = new Date(now);
  if (!Number.isFinite(d.getTime())) throw new Error('invalid timestamp');
  const total = d.getUTCFullYear() * 12 + d.getUTCMonth() + months;
  const year = Math.floor(total / 12);
  const month = total - year * 12;
  // Clamp the day so e.g. Mar 31 minus 1 month is Feb 28/29, not Mar 3.
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  const day = Math.min(d.getUTCDate(), lastDay);
  return new Date(Date.UTC(
    year, month, day,
    d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), d.getUTCMilliseconds(),
  )).toISOString();
}

// Audit events older than this cutoff (created_at < cutoff) are deleted by the prune job.
export function auditRetentionCutoff(now = nowIso()) {
  return addUtcMonths(now, -AUDIT_RETENTION_MONTHS);
}

// Timestamp used by the Firestore TTL policy as defense in depth.
export function auditRetentionExpiresAt(now = nowIso()) {
  return addUtcMonths(now, AUDIT_RETENTION_MONTHS);
}

export function normalizeOption(raw, index = 0) {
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

export function normalizeOptions(rawOptions) {
  if (!Array.isArray(rawOptions)) return [];
  return rawOptions.map((opt, i) => normalizeOption(opt, i));
}

export function itemKindOf(row) {
  if (row && typeof row.kind === 'string' && ACTION_ITEM_KINDS.includes(row.kind)) {
    return row.kind;
  }
  const options = parseJson(row?.options, []);
  return Array.isArray(options) && options.length > 0 ? 'decision' : 'info';
}

export function findOption(options, submitted) {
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

export function nowIso() {
  return new Date().toISOString();
}

export function newId(prefix) {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

export function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

export function parseJson(value, fallback) {
  if (value === null || value === undefined || value === '') return fallback;
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

export function jsonText(value) {
  if (value === null || value === undefined) return null;
  return JSON.stringify(value);
}

export function hasEvidence(value) {
  if (value === null || value === undefined) return false;
  if (typeof value === 'string') return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'object') return Object.keys(value).length > 0;
  return true;
}

export function toIso(value, field) {
  if (value === null || value === undefined || value === '') return null;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) {
    throw new HttpError(400, `Invalid timestamp for ${field}`);
  }
  return d.toISOString();
}

export function requiredString(body, field, maxLen = 500) {
  const v = body[field];
  if (typeof v !== 'string' || !v.trim()) {
    throw new HttpError(400, `${field} is required and must be a non-empty string`);
  }
  if (v.length > maxLen) {
    throw new HttpError(400, `${field} is too long (max ${maxLen} chars)`);
  }
  return v.trim();
}

export function optionalString(body, field, maxLen = 4000) {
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

export function optionalNextSteps(body, field = 'next_steps', maxLen = 240) {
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

const CONTEXT_REF_PART_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const CONTEXT_REF_SHAPE_MSG = 'context_ref must be <login>/<context_id>, a context4.ai or context4.tenon.page /p/<login>/<context_id> URL, or a /view-context?id=<context_id>&owner=<login> URL';

// context_ref is a Context4 pointer: "<login>/<context_id>". Accept the plain
// ref, the "/context/" form, a pasted context4.ai or context4.tenon.page /p/... URL, and the Context4
// viewer URL (/view-context?id=...&owner=...); store canonical.
export function optionalContextRef(body, field = 'context_ref') {
  const v = body[field];
  if (v === null || v === undefined) return null;
  if (typeof v !== 'string') {
    throw new HttpError(400, `${field} must be a string`);
  }
  let s = v.trim();
  if (!s) return null;
  if (s.length > 200) {
    throw new HttpError(400, `${field} must be 200 characters or fewer`);
  }
  if (/\s/.test(s)) {
    throw new HttpError(400, `${field} must not contain spaces`);
  }

  let path = s;
  if (/^(?:https?:\/\/)?(?:www\.)?(?:context4\.ai|context4\.tenon\.page)(?:\/|$)/i.test(s)) {
    const viewer = s.match(
      /^(?:https?:\/\/)?(?:www\.)?(?:context4\.ai|context4\.tenon\.page)\/view-context\/?(?:\?([^#]*))?(?:#.*)?$/i,
    );
    if (viewer) {
      const params = new URLSearchParams(viewer[1] || '');
      const contextId = params.get('id');
      const owner = params.get('owner');
      if (!contextId || !owner) throw new HttpError(400, CONTEXT_REF_SHAPE_MSG);
      path = `${owner}/${contextId}`;
    } else {
      const m = s.match(/^(?:https?:\/\/)?(?:www\.)?(?:context4\.ai|context4\.tenon\.page)\/p\/([^?#]+)/i);
      if (!m) throw new HttpError(400, CONTEXT_REF_SHAPE_MSG);
      path = m[1];
    }
  } else if (/^https?:\/\//i.test(s)) {
    throw new HttpError(400, CONTEXT_REF_SHAPE_MSG);
  }

  let parts = path.replace(/^\/+|\/+$/g, '').split('/').filter((p) => p !== '');
  if (parts.length === 3 && parts[1].toLowerCase() === 'context') {
    parts = [parts[0], parts[2]];
  }
  if (parts.length !== 2) throw new HttpError(400, CONTEXT_REF_SHAPE_MSG);
  const [login, contextId] = parts;
  if (!CONTEXT_REF_PART_RE.test(login) || !CONTEXT_REF_PART_RE.test(contextId)) {
    throw new HttpError(400, CONTEXT_REF_SHAPE_MSG);
  }
  const canonical = `${login}/${contextId}`;
  if (canonical.length > 200) {
    throw new HttpError(400, `${field} must be 200 characters or fewer`);
  }
  return canonical;
}

export function optionalArray(body, field) {
  const v = body[field];
  if (v === null || v === undefined) return [];
  if (!Array.isArray(v)) {
    throw new HttpError(400, `${field} must be an array`);
  }
  return v;
}

// parent_id is optional on create/patch: undefined means "not provided", null detaches.
export function optionalParentId(body, field = 'parent_id') {
  const v = body[field];
  if (v === undefined) return undefined;
  if (v === null) return null;
  if (typeof v !== 'string') {
    throw new HttpError(400, 'parent_id must be a string or null', undefined, 'invalid_parent_id');
  }
  const trimmed = v.trim();
  if (!trimmed) {
    throw new HttpError(400, 'parent_id must be a string or null', undefined, 'invalid_parent_id');
  }
  return trimmed;
}

export function optionalNumber(body, field) {
  const v = body[field];
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new HttpError(400, `${field} must be a number`);
  return n;
}

export function optionalDate(body, field) {
  const v = body[field];
  if (v === null || v === undefined || v === '') return null;
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(Date.parse(v))) {
    throw new HttpError(400, `${field} must be an ISO date (YYYY-MM-DD)`);
  }
  return v;
}

// Priority is optional on create (defaults to medium) and on PATCH (omitted means
// unchanged). An explicit null or any value outside the enum is a 400.
export function optionalPriority(body, field = 'priority') {
  if (!Object.prototype.hasOwnProperty.call(body, field) || body[field] === undefined) {
    return undefined;
  }
  const v = body[field];
  if (typeof v !== 'string' || !PRIORITIES.includes(v)) {
    throw new HttpError(400, `${field} must be one of: ${PRIORITIES.join(', ')}`);
  }
  return v;
}

// Standing goals (spec 2026-12-29): kind defaults to dated; standing carries a testable
// condition and a 1-90 day cadence. Every new validation error has an explicit code.
export function parseGoalKind(body) {
  const v = body?.kind;
  if (v === undefined || v === null || v === '') return 'dated';
  if (typeof v !== 'string' || !GOAL_KINDS.includes(v)) {
    throw new HttpError(400, `kind must be one of: ${GOAL_KINDS.join(', ')}`, undefined, 'invalid_kind');
  }
  return v;
}

export function requiredGoalCondition(body) {
  const v = body?.condition;
  if (typeof v !== 'string' || !v.trim()) {
    throw new HttpError(
      400,
      'condition is required and must be a non-empty string',
      undefined,
      'condition_required',
    );
  }
  const trimmed = v.trim();
  if (trimmed.length > GOAL_CONDITION_MAX) {
    throw new HttpError(
      400,
      `condition must be ${GOAL_CONDITION_MAX} characters or fewer`,
      undefined,
      'condition_too_long',
    );
  }
  return trimmed;
}

export function requiredCadenceDays(body) {
  const v = body?.cadence_days;
  if (v === undefined || v === null || v === '') {
    throw new HttpError(400, 'cadence_days is required', undefined, 'cadence_days_required');
  }
  if (typeof v !== 'number' || !Number.isInteger(v)
      || v < CADENCE_DAYS_MIN || v > CADENCE_DAYS_MAX) {
    throw new HttpError(
      400,
      `cadence_days must be an integer from ${CADENCE_DAYS_MIN} to ${CADENCE_DAYS_MAX}`,
      undefined,
      'cadence_days_invalid',
    );
  }
  return v;
}

export function parseCheckResult(body) {
  const v = body?.result;
  if (typeof v !== 'string' || !GOAL_CHECK_RESULTS.includes(v)) {
    throw new HttpError(
      400,
      `result must be one of: ${GOAL_CHECK_RESULTS.join(', ')}`,
      undefined,
      'invalid_result',
    );
  }
  return v;
}

// Evidence is required on every check: a non-empty string or a non-empty array of non-empty
// strings (a version string, commit sha or link). Stored normalized as string[].
export function parseCheckEvidence(value) {
  if (value === undefined || value === null || value === '') {
    throw new HttpError(400, 'evidence is required and must be non-empty', undefined, 'evidence_required');
  }
  if (typeof value === 'string') {
    const s = value.trim();
    if (!s) {
      throw new HttpError(400, 'evidence is required and must be non-empty', undefined, 'evidence_required');
    }
    return [s];
  }
  if (!Array.isArray(value)) {
    throw new HttpError(
      400,
      'evidence must be a string or an array of strings',
      undefined,
      'invalid_evidence',
    );
  }
  const out = [];
  for (const entry of value) {
    if (typeof entry !== 'string') {
      throw new HttpError(
        400,
        'evidence must be a string or an array of strings',
        undefined,
        'invalid_evidence',
      );
    }
    const s = entry.trim();
    if (s) out.push(s);
  }
  if (out.length === 0) {
    throw new HttpError(400, 'evidence is required and must be non-empty', undefined, 'evidence_required');
  }
  return out;
}

export function parseCheckNote(body) {
  const v = body?.note;
  if (v === undefined || v === null) return null;
  if (typeof v !== 'string') {
    throw new HttpError(400, 'note must be a string or null', undefined, 'invalid_note');
  }
  const trimmed = v.trim();
  if (!trimmed) return null;
  if (trimmed.length > GOAL_CHECK_NOTE_MAX) {
    throw new HttpError(
      400,
      `note must be ${GOAL_CHECK_NOTE_MAX} characters or fewer`,
      undefined,
      'note_too_long',
    );
  }
  return trimmed;
}

export function parseCheckCheckedAt(body, now = nowIso()) {
  const v = body?.checked_at;
  if (v === undefined || v === null || v === '') return now;
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) {
    throw new HttpError(
      400,
      'checked_at must be an ISO timestamp',
      undefined,
      'invalid_checked_at',
    );
  }
  return d.toISOString();
}

// Check errors are recorded separately from a check result: they never advance
// last_checked_at and never set last_result. A non-empty one-line reason is required.
export function parseCheckError(body) {
  const v = body?.error;
  if (typeof v !== 'string' || !v.trim()) {
    throw new HttpError(
      400,
      'error is required and must be a non-empty string',
      undefined,
      'error_required',
    );
  }
  const trimmed = v.trim();
  if (trimmed.length > GOAL_CHECK_ERROR_MAX) {
    throw new HttpError(
      400,
      `error must be ${GOAL_CHECK_ERROR_MAX} characters or fewer`,
      undefined,
      'error_too_long',
    );
  }
  return trimmed;
}

// Derived due rule for standing goals (never stored). An active standing goal is due when it
// has never been checked or when last_checked_at + cadence_days <= now.
export function isStandingGoalDue(goal, now = new Date()) {
  if (!goal || goal.kind !== 'standing' || goal.state !== 'active') return false;
  const cadence = Number(goal.cadence_days);
  if (!Number.isInteger(cadence) || cadence < CADENCE_DAYS_MIN || cadence > CADENCE_DAYS_MAX) {
    return false;
  }
  if (goal.last_checked_at === null || goal.last_checked_at === undefined || goal.last_checked_at === '') {
    return true;
  }
  const lastMs = Date.parse(goal.last_checked_at);
  if (Number.isNaN(lastMs)) return true;
  const nowMs = now instanceof Date ? now.getTime() : Date.parse(now);
  if (Number.isNaN(nowMs)) return false;
  return lastMs + cadence * 24 * 60 * 60 * 1000 <= nowMs;
}

// Deterministic due rule for tasks (docs/agents.md): a scheduled task is due when its
// next_check_at is in the past; a waiting_on_condition task is due when its timeout_at has
// passed. Missing/unparseable start times are not due (never "due now" by accident).
export function taskDueAt(task, now = new Date()) {
  if (!task) return null;
  const nowMs = now instanceof Date ? now.getTime() : Date.parse(now);
  if (!Number.isFinite(nowMs)) return null;
  let dueIso = null;
  if (task.state === 'scheduled') dueIso = task.next_check_at ?? null;
  else if (task.state === 'waiting_on_condition') dueIso = task.timeout_at ?? null;
  if (!dueIso) return null;
  const dueMs = Date.parse(dueIso);
  if (!Number.isFinite(dueMs) || dueMs > nowMs) return null;
  return dueIso;
}

export function isTaskDue(task, now = new Date()) {
  return taskDueAt(task, now) !== null;
}

function compareDue(aDue, aId, bDue, bId) {
  if (aDue !== bDue) {
    if (aDue === null) return -1;
    if (bDue === null) return 1;
    return aDue < bDue ? -1 : 1;
  }
  return String(aId || '') < String(bId || '') ? -1 : String(aId || '') > String(bId || '') ? 1 : 0;
}

export function selectDueTasks(taskRows, now = new Date()) {
  const due = [];
  for (const task of taskRows || []) {
    const at = taskDueAt(task, now);
    if (at !== null) due.push({ task, dueAt: at });
  }
  due.sort((a, b) => compareDue(a.dueAt, a.task.id, b.dueAt, b.task.id));
  return due.map((entry) => entry.task);
}

export function standingGoalDueAt(goal, now = new Date()) {
  if (!isStandingGoalDue(goal, now)) return null;
  if (goal.last_checked_at === null || goal.last_checked_at === undefined || goal.last_checked_at === '') {
    return null;
  }
  const lastMs = Date.parse(goal.last_checked_at);
  if (!Number.isFinite(lastMs)) return null;
  const cadence = Number(goal.cadence_days);
  return new Date(lastMs + cadence * 24 * 60 * 60 * 1000).toISOString();
}

export function selectDueStandingGoals(goalRows, now = new Date()) {
  const due = [];
  for (const goal of goalRows || []) {
    if (!isStandingGoalDue(goal, now)) continue;
    due.push({ goal, dueAt: standingGoalDueAt(goal, now) });
  }
  due.sort((a, b) => compareDue(a.dueAt, a.goal.id, b.dueAt, b.goal.id));
  return due.map((entry) => entry.goal);
}

export function appendUniqueStrings(existing, additions) {
  const out = Array.isArray(existing) ? [...existing] : [];
  const seen = new Set(out.map((v) => JSON.stringify(v)));
  for (const value of additions || []) {
    if (value === null || value === undefined) continue;
    const key = JSON.stringify(value);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(value);
  }
  return out;
}

export function truncateText(value, max) {
  const s = String(value ?? '');
  return s.length <= max ? s : s.slice(0, max);
}

export function standingBrokenDedupeKey(goalId) {
  return `standing:${goalId}:broken`;
}

export function standingCheckErrorsDedupeKey(goalId) {
  return `standing:${goalId}:check_errors`;
}

export function standingBrokenTaskTitle(goal) {
  const title = String(goal?.title ?? '').trim() || 'Fix broken standing goal';
  return truncateText(title, 300);
}

export function standingBrokenActionHeadline(goal) {
  const title = String(goal?.title ?? '').trim() || 'standing goal';
  return truncateText(`Standing goal broken: ${title}`, 120);
}

export function standingBrokenActionQuestion(goal, note, evidence) {
  const title = String(goal?.title ?? '').trim() || 'standing goal';
  const reason = (typeof note === 'string' && note.trim())
    || (Array.isArray(evidence) && evidence.length ? String(evidence[0]) : '')
    || goal?.condition
    || 'the condition no longer holds';
  return truncateText(
    `Standing goal "${title}" is broken: ${reason}. Assign or approve the fix.`,
    1000,
  );
}

export function standingCheckErrorTaskTitle(goal) {
  const title = String(goal?.title ?? '').trim() || 'standing goal';
  return truncateText(`Fix standing goal check: ${title}`, 300);
}

export function standingCheckErrorActionHeadline(goal) {
  const title = String(goal?.title ?? '').trim() || 'standing goal';
  return truncateText(`Standing goal check failing: ${title}`, 120);
}

export function standingCheckErrorActionQuestion(goal, error, consecutive) {
  const title = String(goal?.title ?? '').trim() || 'standing goal';
  return truncateText(
    `The check for standing goal "${title}" has failed ${consecutive} times in a row: ${error}`,
    1000,
  );
}

// Legacy rows (and missing Firestore fields) read as medium.
export function priorityOf(value) {
  return PRIORITIES.includes(value) ? value : DEFAULT_PRIORITY;
}

export function normalizeWorkspaceRename(input = {}) {
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (!name) throw new HttpError(400, 'Workspace name is required');
  if (name.length > WORKSPACE_NAME_MAX) {
    throw new HttpError(400, `Workspace name is too long (max ${WORKSPACE_NAME_MAX} chars)`);
  }
  const slug = typeof input.slug === 'string' ? input.slug.trim() : '';
  if (!slug) throw new HttpError(400, 'Workspace slug is required');
  if (slug.length > WORKSPACE_SLUG_MAX) {
    throw new HttpError(400, `Workspace slug is too long (max ${WORKSPACE_SLUG_MAX} chars)`);
  }
  if (!WORKSPACE_SLUG_RE.test(slug)) {
    throw new HttpError(400, 'Workspace slug must match ^[a-z0-9][a-z0-9-]*$');
  }
  return { name, slug };
}

export function nonNegativeInt(value, field) {
  if (value === null || value === undefined) return 0;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) {
    throw new HttpError(400, `${field} must be a non-negative integer`);
  }
  return n;
}

// ---------------------------------------------------------------------------
// Output mappers (API shapes stay unchanged)
// ---------------------------------------------------------------------------

export function goalOut(row) {
  if (!row) return null;
  return {
    id: row.id,
    title: row.title,
    outcome: row.outcome,
    status_note: row.status_note,
    next_steps: row.next_steps ?? null,
    context_ref: row.context_ref ?? null,
    is_misc: Boolean(row.is_misc),
    system_key: row.system_key ?? null,
    locked: Boolean(row.locked),
    created_by: row.created_by ?? null,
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
    metric_key: row.metric_key ?? null,
    metric_label: row.metric_label ?? null,
    metric_target: row.metric_target === null || row.metric_target === undefined
      ? null
      : Number(row.metric_target),
    metric_reached_at: row.metric_reached_at ?? null,
    priority: priorityOf(row.priority),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function metricFieldPresent(value) {
  if (value === null || value === undefined) return false;
  if (typeof value === 'string') return value.trim() !== '';
  return true;
}

function validateMetricKey(value) {
  if (typeof value !== 'string') {
    throw new HttpError(400, 'metric_key must be a string', undefined, 'invalid_metric_key');
  }
  const key = value.trim();
  if (!key || key.length > METRIC_KEY_MAX || !METRIC_KEY_RE.test(key)) {
    throw new HttpError(
      400,
      `metric_key must match ${METRIC_KEY_RE} and be at most ${METRIC_KEY_MAX} characters`,
      undefined,
      'invalid_metric_key',
    );
  }
  return key;
}

function validateMetricLabel(value) {
  if (typeof value !== 'string') {
    throw new HttpError(400, 'metric_label must be a string', undefined, 'invalid_metric_label');
  }
  const label = value.trim();
  if (!label || label.length > METRIC_LABEL_MAX) {
    throw new HttpError(
      400,
      `metric_label must be 1-${METRIC_LABEL_MAX} characters`,
      undefined,
      'invalid_metric_label',
    );
  }
  return label;
}

function validateMetricTarget(value) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new HttpError(
      400,
      'metric_target must be a positive integer',
      undefined,
      'invalid_metric_target',
    );
  }
  return value;
}

function validateMetricReachedAt(value, field = 'metric_reached_at') {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(value))) {
    throw new HttpError(400, `${field} must be an ISO date (YYYY-MM-DD)`, undefined, 'invalid_metric_reached_at');
  }
  return value;
}

// POST /api/goals: metric_key, metric_label and metric_target are all-or-none.
// metric_reached_at is optional and only allowed when the goal is bound.
export function parseMetricBindingCreate(body = {}) {
  const hasKey = metricFieldPresent(body.metric_key);
  const hasLabel = metricFieldPresent(body.metric_label);
  const hasTarget = metricFieldPresent(body.metric_target);
  const hasReached = metricFieldPresent(body.metric_reached_at);
  if (!hasKey && !hasLabel && !hasTarget) {
    if (hasReached) {
      throw new HttpError(
        400,
        'metric_reached_at requires metric_key, metric_label and metric_target',
        undefined,
        'metric_binding_incomplete',
      );
    }
    return { metric_key: null, metric_label: null, metric_target: null, metric_reached_at: null };
  }
  if (!hasKey || !hasLabel || !hasTarget) {
    throw new HttpError(
      400,
      'metric_key, metric_label and metric_target must be provided together',
      undefined,
      'metric_binding_incomplete',
    );
  }
  return {
    metric_key: validateMetricKey(body.metric_key),
    metric_label: validateMetricLabel(body.metric_label),
    metric_target: validateMetricTarget(body.metric_target),
    metric_reached_at: validateMetricReachedAt(body.metric_reached_at),
  };
}

// PATCH /api/goals/:id: merge the binding fields with the existing row, then enforce
// all-or-none. Clearing means setting all three binding fields to null. Returns only
// the fields that should be written.
export function parseMetricBindingPatch(body = {}, existing = {}) {
  const bindingFields = ['metric_key', 'metric_label', 'metric_target'];
  const provided = bindingFields.filter((k) => Object.prototype.hasOwnProperty.call(body, k));
  const reachedProvided = Object.prototype.hasOwnProperty.call(body, 'metric_reached_at');
  if (provided.length === 0 && !reachedProvided) return {};

  const current = {
    metric_key: existing.metric_key ?? null,
    metric_label: existing.metric_label ?? null,
    metric_target: existing.metric_target ?? null,
    metric_reached_at: existing.metric_reached_at ?? null,
  };
  const out = {};
  if (provided.length > 0 && provided.length !== bindingFields.length) {
    throw new HttpError(
      400,
      'metric_key, metric_label and metric_target must be provided together',
      undefined,
      'metric_binding_incomplete',
    );
  }
  if (provided.length > 0) {
    const presentCount = bindingFields.filter((k) => metricFieldPresent(body[k])).length;
    if (presentCount === 0) {
      // Explicit unbind: clear all three fields and the reached date.
      if (reachedProvided && metricFieldPresent(body.metric_reached_at)) {
        throw new HttpError(
          400,
          'metric_reached_at requires metric_key, metric_label and metric_target',
          undefined,
          'metric_binding_incomplete',
        );
      }
      out.metric_key = null;
      out.metric_label = null;
      out.metric_target = null;
      out.metric_reached_at = null;
      return out;
    }
    if (presentCount !== bindingFields.length) {
      throw new HttpError(
        400,
        'metric_key, metric_label and metric_target must be provided together',
        undefined,
        'metric_binding_incomplete',
      );
    }
    out.metric_key = validateMetricKey(body.metric_key);
    out.metric_label = validateMetricLabel(body.metric_label);
    out.metric_target = validateMetricTarget(
      typeof body.metric_target === 'number' ? body.metric_target : Number(body.metric_target),
    );
  } else {
    // Reached-date-only PATCH requires an existing complete binding.
    const presentCount = bindingFields.filter((k) => metricFieldPresent(current[k])).length;
    if (presentCount !== bindingFields.length) {
      if (reachedProvided && metricFieldPresent(body.metric_reached_at)) {
        throw new HttpError(
          400,
          'metric_reached_at requires metric_key, metric_label and metric_target',
          undefined,
          'metric_binding_incomplete',
        );
      }
      return out;
    }
  }
  if (reachedProvided) {
    const nextReached = validateMetricReachedAt(body.metric_reached_at);
    // Set once: once a reached date exists it is not overwritten. Clearing the binding
    // above is the only way to clear it.
    if (current.metric_reached_at === null) {
      out.metric_reached_at = nextReached;
    } else if (nextReached !== null && nextReached !== current.metric_reached_at) {
      out.metric_reached_at = current.metric_reached_at;
    }
  }
  return out;
}

export function goalEventOut(row) {
  return {
    id: row.id,
    goal_id: row.goal_id,
    type: row.type,
    actor: row.actor,
    data: parseJson(row.data, null),
    created_at: row.created_at,
  };
}

export function taskOut(row, subtasks = null) {
  if (!row) return null;
  // Guard against Array.prototype.map(taskOut) passing the index as the second argument.
  const rollup = subtasks && typeof subtasks === 'object' ? subtasks : null;
  return {
    id: row.id,
    title: row.title,
    outcome: row.outcome,
    acceptance: row.acceptance,
    state: row.state,
    project: row.project,
    goal_id: row.goal_id ?? null,
    parent_id: row.parent_id ?? null,
    owner_agent: row.owner_agent,
    owner_user_id: row.owner_user_id ?? null,
    priority: priorityOf(row.priority),
    recurring: Boolean(row.recurring),
    system_key: row.system_key ?? null,
    locked: Boolean(row.locked),
    next_check_at: row.next_check_at,
    condition: parseJson(row.condition, null),
    timeout_at: row.timeout_at,
    needs_by: row.needs_by,
    last_checked_at: row.last_checked_at ?? null,
    links: parseJson(row.links, []),
    action_item_id: row.action_item_id,
    completed_at: row.completed_at ?? null,
    created_by: row.created_by,
    created_at: row.created_at,
    updated_at: row.updated_at,
    subtasks: rollup,
  };
}

// Read-side rollup for a parent task. Returns null for leaves.
export function subtasksRollup(children) {
  const rows = Array.isArray(children) ? children : [];
  if (rows.length === 0) return null;
  let done = 0;
  let dropped = 0;
  let inProgress = 0;
  let blocked = 0;
  for (const child of rows) {
    if (child.state === 'done') done += 1;
    else if (child.state === 'dropped') dropped += 1;
    if (IN_PROGRESS_STATE_SET.has(child.state)) inProgress += 1;
    if (child.state === 'blocked_on_owner') blocked += 1;
  }
  const total = rows.length;
  return {
    total,
    done,
    dropped,
    in_progress: inProgress,
    blocked_on_owner: blocked,
    all_closed: total > 0 && done + dropped === total,
  };
}

export function subtasksRollupsForTasks(taskRows) {
  const childrenByParent = new Map();
  for (const row of taskRows || []) {
    if (!row || !row.parent_id) continue;
    if (!childrenByParent.has(row.parent_id)) childrenByParent.set(row.parent_id, []);
    childrenByParent.get(row.parent_id).push(row);
  }
  const out = new Map();
  for (const [parentId, children] of childrenByParent.entries()) {
    out.set(parentId, subtasksRollup(children));
  }
  return out;
}

// derivedNextSteps skips a non-blocked parent with children: its children are the next steps.
export function deriveCandidateTasks(taskRows) {
  const parentIds = new Set();
  for (const t of taskRows || []) {
    if (t && t.parent_id) parentIds.add(t.parent_id);
  }
  return (taskRows || []).filter((t) => (
    IN_PROGRESS_STATE_SET.has(t.state)
    && (t.state === 'blocked_on_owner' || !parentIds.has(t.id))
  ));
}

export function sortDerivedCandidateRows(rows) {
  return [...rows].sort((a, b) => {
    const ar = a.state === 'blocked_on_owner' ? 0 : 1;
    const br = b.state === 'blocked_on_owner' ? 0 : 1;
    if (ar !== br) return ar - br;
    const an = a.next_check_at ? 0 : 1;
    const bn = b.next_check_at ? 0 : 1;
    if (an !== bn) return an - bn;
    if (a.next_check_at && b.next_check_at && a.next_check_at !== b.next_check_at) {
      return a.next_check_at < b.next_check_at ? -1 : 1;
    }
    return a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0;
  });
}

export function actionItemOut(row) {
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
    attachments: (() => {
      const value = parseJson(row.attachments, []);
      return Array.isArray(value) ? value : [];
    })(),
    dedupe_key: row.dedupe_key,
    status: row.status,
    answer: row.answer,
    answer_option: row.answer_option,
    answer_note: row.answer_note,
    answered_at: row.answered_at,
    answered_by: row.answered_by ?? null,
    assignee_user_id: row.assignee_user_id ?? null,
    deferred_until: row.deferred_until,
    drop_reason: row.drop_reason,
    queue_task_id: row.queue_task_id,
    source: row.source,
    created_by: row.created_by,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function eventOut(row) {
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

export function heartbeatOut(row) {
  if (!row) return null;
  return {
    id: row.id,
    ran_at: row.ran_at,
    tasks_checked: row.tasks_checked,
    transitions: row.transitions,
    items_created: row.items_created,
    pulled_forward: Number(row.pulled_forward || 0),
    errors: row.errors,
    detail: parseJson(row.detail, null),
    note: row.note,
    source: row.source,
  };
}

// ---------------------------------------------------------------------------
// Formatting / derivation helpers
// ---------------------------------------------------------------------------

export function esc(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

// HTML tags are matched first so a URL in an attribute is never linkified; a
// URL in visible text is. This also keeps linkify from nesting anchors if the
// input happens to contain anchor markup.
const TOKEN_PATTERN = /(<\/?[a-zA-Z][^>]*>|<!--[\s\S]*?-->)|(https?:\/\/[^\s<>"'`]+)/gi;
const URL_TRAILING_PUNCTUATION = new Set(['.', ',', ';', ':', '!', '?']);
const URL_CLOSING_PAIRS = new Map([[')', '('], [']', '['], ['}', '{']]);

function trimUrlTrailingPunctuation(url) {
  let out = url;
  while (out.length > 0) {
    const last = out[out.length - 1];
    if (URL_TRAILING_PUNCTUATION.has(last)) {
      out = out.slice(0, -1);
      continue;
    }
    const opener = URL_CLOSING_PAIRS.get(last);
    if (opener) {
      const opens = out.split(opener).length - 1;
      const closes = out.split(last).length - 1;
      if (closes > opens) {
        out = out.slice(0, -1);
        continue;
      }
    }
    break;
  }
  return out;
}

// Escape text and turn http(s) URLs into safe outbound links. Escaping happens
// for every plain-text segment and for the URL itself, so untrusted text can
// never inject markup and a URL is never wrapped in a second anchor.
export function linkify(value) {
  const text = String(value ?? '');
  if (!text) return '';
  const re = new RegExp(TOKEN_PATTERN.source, TOKEN_PATTERN.flags);
  let out = '';
  let cursor = 0;
  let match;
  while ((match = re.exec(text)) !== null) {
    const start = match.index;
    const token = match[0];
    if (match[1]) {
      out += esc(text.slice(cursor, start));
      out += esc(token);
      cursor = start + token.length;
      continue;
    }
    const url = trimUrlTrailingPunctuation(match[2]);
    if (!url || !/^https?:\/\/[^\s<>"'`]+$/i.test(url)) continue;
    const end = start + url.length;
    out += esc(text.slice(cursor, start));
    out += `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(url)}</a>`;
    out += esc(text.slice(end, start + token.length));
    cursor = start + token.length;
  }
  out += esc(text.slice(cursor));
  return out;
}

export function fmtTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return esc(iso);
  return `${d.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

export function conditionText(condition) {
  if (condition === null || condition === undefined) return null;
  if (typeof condition === 'string') return condition;
  if (typeof condition === 'object') {
    if (typeof condition.text === 'string') return condition.text;
    if (typeof condition.description === 'string') return condition.description;
    return JSON.stringify(condition);
  }
  return String(condition);
}

// rows: [{ title, state, owner_agent, next_check_at, needs_by, condition, item_headline, item_needs_by }]
export function derivedNextStepsText(rows) {
  if (!rows || rows.length === 0) return null;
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

// ---------------------------------------------------------------------------
// Count helpers (shared by SQLite reads, Firestore summary/goal deltas, tests)
// ---------------------------------------------------------------------------

export function emptyGoalCounts() {
  return {
    tasks_total: 0,
    tasks_done: 0,
    tasks_in_progress: 0,
    tasks_dropped: 0,
    blocked_on_owner: 0,
    closed_tasks: 0,
    items_open: 0,
    items_deferred: 0,
    items_answered: 0,
    items_dropped: 0,
    closed_items: 0,
    tasks_open: 0,
  };
}

function finalizeGoalCounts(c) {
  c.closed_tasks = c.tasks_done + c.tasks_dropped;
  c.closed_items = c.items_answered + c.items_dropped;
  c.tasks_open = c.tasks_in_progress;
  return c;
}

export function adjustGoalCountsForTask(counts, task, sign) {
  if (!task) return counts;
  const c = counts || emptyGoalCounts();
  c.tasks_total += sign;
  if (task.state === 'done') c.tasks_done += sign;
  if (task.state === 'dropped') c.tasks_dropped += sign;
  if (task.state === 'blocked_on_owner') c.blocked_on_owner += sign;
  if (IN_PROGRESS_STATE_SET.has(task.state)) c.tasks_in_progress += sign;
  return finalizeGoalCounts(c);
}

export function adjustGoalCountsForItem(counts, item, sign) {
  if (!item) return counts;
  const c = counts || emptyGoalCounts();
  if (item.status === 'open') c.items_open += sign;
  else if (item.status === 'deferred') c.items_deferred += sign;
  else if (item.status === 'answered') c.items_answered += sign;
  else if (item.status === 'dropped') c.items_dropped += sign;
  return finalizeGoalCounts(c);
}

export function computeGoalCounts(tasks, items) {
  const c = emptyGoalCounts();
  for (const t of tasks) adjustGoalCountsForTask(c, t, 1);
  for (const i of items) adjustGoalCountsForItem(c, i, 1);
  return c;
}

export function emptySummaryCounts() {
  return {
    tasks: 0,
    by_state: Object.fromEntries(STATES.map((s) => [s, 0])),
    goals: 0,
    goals_by_state: Object.fromEntries(GOAL_STATES.map((s) => [s, 0])),
    open_action_items: 0,
    queue: 0,
  };
}

export function adjustSummaryCountsForTask(counts, task, sign) {
  if (!task) return counts;
  const c = counts || emptySummaryCounts();
  c.tasks += sign;
  c.by_state[task.state] = (c.by_state[task.state] || 0) + sign;
  return c;
}

export function adjustSummaryCountsForGoal(counts, goal, sign) {
  if (!goal) return counts;
  const c = counts || emptySummaryCounts();
  c.goals += sign;
  c.goals_by_state[goal.state] = (c.goals_by_state[goal.state] || 0) + sign;
  return c;
}

export function adjustSummaryCountsForItem(counts, item, sign) {
  if (!item) return counts;
  const c = counts || emptySummaryCounts();
  if (item.status === 'open' || item.status === 'deferred') c.open_action_items += sign;
  return c;
}

export function heartbeatStatusFromRow(row, staleAfterMinutes, now = Date.now(), due = null) {
  const last = heartbeatOut(row);
  let ageSeconds = null;
  if (last) {
    ageSeconds = Math.max(0, Math.floor((now - new Date(last.ran_at).getTime()) / 1000));
  }
  const stale = !last || ageSeconds > staleAfterMinutes * 60;
  const out = {
    now: new Date(now).toISOString(),
    last_heartbeat: last,
    stale,
    stale_after_minutes: staleAfterMinutes,
    age_seconds: ageSeconds,
  };
  if (due) {
    out.due_tasks = Array.isArray(due.due_tasks) ? due.due_tasks : [];
    out.due_goals = Array.isArray(due.due_goals) ? due.due_goals : [];
  }
  return out;
}

// Migration conflicts that must fail before any write (spec §4.2 step 6):
// duplicate dedupe keys within a workspace and more than one open/deferred item per task.
export function findMigrationConflicts(data) {
  const conflicts = [];
  const items = Array.isArray(data?.action_items) ? data.action_items : [];
  const dedupeGroups = new Map();
  const openGroups = new Map();
  for (const it of items) {
    const wsKey = it.workspace_id || '';
    if (it.dedupe_key !== null && it.dedupe_key !== undefined && it.dedupe_key !== '') {
      const key = `${wsKey}\u0000${it.dedupe_key}`;
      if (!dedupeGroups.has(key)) dedupeGroups.set(key, { workspace_id: wsKey || null, dedupe_key: it.dedupe_key, item_ids: [] });
      dedupeGroups.get(key).item_ids.push(it.id);
    }
    if (it.status === 'open' || it.status === 'deferred') {
      const key = `${wsKey}\u0000${it.task_id}`;
      if (!openGroups.has(key)) openGroups.set(key, { workspace_id: wsKey || null, task_id: it.task_id, item_ids: [] });
      openGroups.get(key).item_ids.push(it.id);
    }
  }
  for (const g of dedupeGroups.values()) {
    if (g.item_ids.length > 1) conflicts.push({ kind: 'dedupe_key', ...g });
  }
  for (const g of openGroups.values()) {
    if (g.item_ids.length > 1) conflicts.push({ kind: 'task_open', ...g });
  }
  return conflicts;
}
