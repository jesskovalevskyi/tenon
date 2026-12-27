// Tenon Workforce M1 — desired-state lifecycle rules and drift helpers.
// Pure functions only: no HTTP, no store access.

import { HttpError } from './core.mjs';

export const WORKFORCE_STATES = [
  'draft', 'onboarding', 'active', 'paused', 'terminating', 'terminated', 'archived',
];
export const WORKFORCE_STATE_SET = new Set(WORKFORCE_STATES);

// Legal desired-state transitions. Workforce owns structure and desired state;
// the chief of staff confirms runtime facts through a sync report.
export const ALLOWED_TRANSITIONS = Object.freeze({
  draft: ['onboarding', 'archived'],
  onboarding: ['active', 'terminating'],
  active: ['paused', 'terminating'],
  paused: ['active', 'terminating'],
  terminating: ['terminated'],
  terminated: ['archived', 'onboarding'],
  archived: [],
});

export const LIFECYCLE_ACTIONS = Object.freeze({
  hire: { from: ['draft'], to: 'onboarding', event: 'employee.hire_requested', action: 'employee.hire' },
  pause: { from: ['active'], to: 'paused', event: 'employee.paused', action: 'employee.pause' },
  resume: { from: ['paused'], to: 'active', event: 'employee.resumed', action: 'employee.resume' },
  terminate: { from: ['onboarding', 'active', 'paused'], to: 'terminating', event: 'employee.termination_requested', action: 'employee.terminate' },
  reinstate: { from: ['terminated'], to: 'onboarding', event: 'employee.reinstated', action: 'employee.reinstate' },
  archive: { from: ['terminated'], to: 'archived', event: 'employee.archived', action: 'employee.archive' },
});

export const TERMINATION_CHECKLIST_STEPS = [
  'task_assignment_blocked',
  'heartbeat_stopped',
  'keys_revoked',
  'tasks_reassigned',
  'context_access_revoked',
  'agent_stopped',
];

export const STALE_AFTER_MINUTES = 15;
export const STALE_AFTER_MS = STALE_AFTER_MINUTES * 60 * 1000;
export const PULL_INTERVAL_SECONDS = 300;
export const REINSTATE_WINDOW_DAYS = 30;
export const ARCHIVE_AFTER_DAYS = 30;

export function canTransition(from, to) {
  const allowed = ALLOWED_TRANSITIONS[from];
  return Array.isArray(allowed) && allowed.includes(to);
}

export function assertTransition(from, to, code = 'illegal_transition') {
  if (!canTransition(from, to)) {
    throw new HttpError(
      409,
      `Illegal lifecycle transition: ${from} -> ${to}`,
      { from, to, allowed: ALLOWED_TRANSITIONS[from] || [] },
      code,
    );
  }
}

// A checklist step may be a boolean, a timestamp string, or an object
// { done/confirmed: true, at }. Anything falsy or explicitly not done fails.
export function isChecklistStepConfirmed(value) {
  if (value === true) return true;
  if (typeof value === 'string') return value.trim().length > 0;
  if (value && typeof value === 'object') {
    if (value.done === true || value.confirmed === true || value.completed === true) return true;
    if (value.done === false || value.confirmed === false || value.completed === false) return false;
    return Boolean(value.at || value.timestamp || value.reported_at);
  }
  return false;
}

export function normalizeChecklist(value) {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new HttpError(400, 'offboard_checklist must be an object');
  }
  return { ...value };
}

export function evaluateTerminationConfirmation(entry = {}, { now = null } = {}) {
  const checklist = normalizeChecklist(entry.offboard_checklist);
  const missing = TERMINATION_CHECKLIST_STEPS.filter(
    (step) => !isChecklistStepConfirmed(checklist[step])
  );
  const keyCount = Number.isFinite(Number(entry.key_count)) ? Math.max(0, Math.trunc(Number(entry.key_count))) : 0;
  const keysRevoked = Number.isFinite(Number(entry.keys_revoked)) ? Math.max(0, Math.trunc(Number(entry.keys_revoked))) : 0;
  const liveKeys = Math.max(0, keyCount - keysRevoked);
  const ok = missing.length === 0 && liveKeys === 0;
  return {
    ok,
    missing,
    key_count: keyCount,
    keys_revoked: keysRevoked,
    live_keys: liveKeys,
    confirmed_at: ok ? (now || null) : null,
  };
}

export function minutesSince(iso, nowMs = Date.now()) {
  const ms = Date.parse(iso || '');
  if (!Number.isFinite(ms)) return null;
  return Math.max(0, Math.round((nowMs - ms) / 60000));
}

export function isOlderThan(iso, ms, nowMs = Date.now()) {
  const parsed = Date.parse(iso || '');
  if (!Number.isFinite(parsed)) return false;
  return nowMs - parsed > ms;
}

export function isStale(lastSyncedAt, nowMs = Date.now()) {
  const parsed = Date.parse(lastSyncedAt || '');
  if (!Number.isFinite(parsed)) return true;
  return nowMs - parsed > STALE_AFTER_MS;
}

// Reinstatement is allowed within 30 days of termination; archived is final.
export function canReinstate(employee, nowMs = Date.now()) {
  if (!employee || employee.state !== 'terminated') return false;
  const terminatedMs = Date.parse(employee.terminated_at || '');
  if (!Number.isFinite(terminatedMs)) return false;
  return nowMs - terminatedMs <= REINSTATE_WINDOW_DAYS * 24 * 60 * 60 * 1000;
}

export function shouldAutoArchive(employee, nowMs = Date.now()) {
  if (!employee || employee.state !== 'terminated') return false;
  const terminatedMs = Date.parse(employee.terminated_at || '');
  if (!Number.isFinite(terminatedMs)) return false;
  return nowMs - terminatedMs > ARCHIVE_AFTER_DAYS * 24 * 60 * 60 * 1000;
}
