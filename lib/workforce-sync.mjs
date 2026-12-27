// Tenon Workforce M1 — sync report / usage validation and webhook event names.
// Pure functions only: no HTTP, no store access.

import { HttpError } from './core.mjs';

// D6 per-field authority: Workforce owns structure and desired state; the chief
// of staff owns runtime facts. Structure fields in a report are rejected, never
// silently ignored.
export const REPORT_EMPLOYEE_ALLOWED_FIELDS = new Set([
  'employee_id', 'agent_handle', 'reported_state', 'last_heartbeat_at',
  'key_count', 'keys_revoked', 'cost_monthly_usd', 'offboard_checklist',
  'notes', 'error', 'sync_error', 'reported_at',
]);

export const STRUCTURE_FIELDS = new Set([
  'display_name', 'title', 'role_key', 'team_id', 'position_id',
  'reports_to_employee_id', 'program', 'model', 'tools', 'budget_monthly_usd',
  'context_ref', 'instructions', 'shared_agent_id', 'shared_agent_version',
  'source', 'state', 'desired_state', 'agent_handle_owner', 'hired_at',
  'activated_at', 'paused_at', 'terminated_at', 'termination_reason',
  'created_by',
]);

export const REPORT_TOP_LEVEL_FIELDS = new Set([
  'report_id', 'ack_change_ids', 'employees', 'discovered_agents', 'reported_at',
]);

export const DISCOVERED_AGENT_FIELDS = new Set([
  'display_name', 'agent_handle', 'program', 'model', 'tools', 'source',
  'reported_state', 'notes', 'title',
]);

export const REPORTABLE_STATES = new Set([
  'draft', 'onboarding', 'active', 'paused', 'terminating', 'terminated', 'archived', 'error', 'failed',
]);

export const WEBHOOK_EVENTS = [
  'employee.hire_requested',
  'employee.activated',
  'employee.paused',
  'employee.resumed',
  'employee.termination_requested',
  'employee.terminated',
  'employee.reinstated',
  'employee.reassigned',
  'employee.sync_failed',
  'employee.drift_detected',
  'employee.archived',
  'employee.created',
];

export const WEBHOOK_EVENT_SET = new Set(WEBHOOK_EVENTS);

export function isIsoTimestamp(value) {
  if (typeof value !== 'string' || !value.trim()) return false;
  return Number.isFinite(Date.parse(value));
}

export function normalizeReportId(value) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new HttpError(400, 'report_id is required and must be a non-empty string');
  }
  const id = value.trim();
  if (id.length > 200) throw new HttpError(400, 'report_id is too long (max 200 chars)');
  return id;
}

export function normalizeAckChangeIds(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new HttpError(400, 'ack_change_ids must be an array');
  const out = [];
  for (const raw of value) {
    if (typeof raw !== 'string' || !raw.trim()) {
      throw new HttpError(400, 'ack_change_ids must contain non-empty strings');
    }
    const id = raw.trim();
    if (!out.includes(id)) out.push(id);
  }
  if (out.length > 500) throw new HttpError(400, 'ack_change_ids is too long (max 500)');
  return out;
}

export function normalizeReportedAt(value, { nowMs = Date.now(), maxFutureMs = 5 * 60 * 1000 } = {}) {
  if (value === undefined || value === null || value === '') return null;
  if (!isIsoTimestamp(value)) throw new HttpError(400, 'reported_at must be an ISO-8601 timestamp');
  const ms = Date.parse(value);
  if (ms > nowMs + maxFutureMs) {
    throw new HttpError(400, 'reported_at must not be more than 5 minutes in the future');
  }
  return new Date(ms).toISOString();
}

export const MAX_COST_USD = 1e7;
export const MAX_TOKENS = 1e12;
export const MAX_PERIOD_MS = 366 * 24 * 60 * 60 * 1000;
export const MAX_NOTE_LENGTH = 2000;

export function checkReportEmployeeEntry(entry, index = 0) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    return { ok: false, ref: `employees[${index}]`, reason: 'invalid_entry' };
  }
  const forbidden = Object.keys(entry).filter((k) => STRUCTURE_FIELDS.has(k) || !REPORT_EMPLOYEE_ALLOWED_FIELDS.has(k));
  if (forbidden.length > 0) {
    return {
      ok: false,
      ref: entry.employee_id || entry.agent_handle || `employees[${index}]`,
      reason: 'structure_field_not_allowed',
      fields: forbidden.sort(),
    };
  }
  const employeeId = typeof entry.employee_id === 'string' && entry.employee_id.trim() ? entry.employee_id.trim() : null;
  const agentHandle = typeof entry.agent_handle === 'string' && entry.agent_handle.trim() ? entry.agent_handle.trim() : null;
  if (!employeeId && !agentHandle) {
    return { ok: false, ref: `employees[${index}]`, reason: 'employee_ref_required' };
  }
  if (entry.reported_state !== undefined && entry.reported_state !== null) {
    if (typeof entry.reported_state !== 'string' || !REPORTABLE_STATES.has(entry.reported_state)) {
      return {
        ok: false,
        ref: employeeId || agentHandle,
        reason: 'invalid_reported_state',
        value: entry.reported_state,
      };
    }
  }
  if (entry.key_count !== undefined && entry.key_count !== null) {
    const n = Number(entry.key_count);
    if (!Number.isFinite(n) || n < 0) {
      return { ok: false, ref: employeeId || agentHandle, reason: 'invalid_key_count' };
    }
  }
  if (entry.keys_revoked !== undefined && entry.keys_revoked !== null) {
    const n = Number(entry.keys_revoked);
    if (!Number.isFinite(n) || n < 0) {
      return { ok: false, ref: employeeId || agentHandle, reason: 'invalid_keys_revoked' };
    }
  }
  if (entry.cost_monthly_usd !== undefined && entry.cost_monthly_usd !== null) {
    const n = Number(entry.cost_monthly_usd);
    if (!Number.isFinite(n) || n < 0 || n > MAX_COST_USD) {
      return { ok: false, ref: employeeId || agentHandle, reason: 'invalid_cost_monthly_usd' };
    }
  }
  if (entry.notes !== undefined && entry.notes !== null) {
    if (typeof entry.notes !== 'string' || entry.notes.length > MAX_NOTE_LENGTH) {
      return { ok: false, ref: employeeId || agentHandle, reason: 'invalid_notes' };
    }
  }
  if (entry.error !== undefined && entry.error !== null && typeof entry.error !== 'string') {
    return { ok: false, ref: employeeId || agentHandle, reason: 'invalid_error' };
  }
  if (entry.sync_error !== undefined && entry.sync_error !== null && typeof entry.sync_error !== 'string') {
    return { ok: false, ref: employeeId || agentHandle, reason: 'invalid_error' };
  }
  if (entry.reported_at !== undefined && entry.reported_at !== null && !isIsoTimestamp(entry.reported_at)) {
    return { ok: false, ref: employeeId || agentHandle, reason: 'invalid_reported_at' };
  }
  if (entry.offboard_checklist !== undefined && entry.offboard_checklist !== null) {
    if (typeof entry.offboard_checklist !== 'object' || Array.isArray(entry.offboard_checklist)) {
      return { ok: false, ref: employeeId || agentHandle, reason: 'invalid_offboard_checklist' };
    }
    const keys = Object.keys(entry.offboard_checklist);
    if (keys.length > 32 || JSON.stringify(entry.offboard_checklist).length > 4000) {
      return { ok: false, ref: employeeId || agentHandle, reason: 'invalid_offboard_checklist' };
    }
  }
  return { ok: true, employee_id: employeeId, agent_handle: agentHandle };
}

export function normalizeDiscoveredAgent(entry, index = 0) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new HttpError(400, `discovered_agents[${index}] must be an object`);
  }
  const unknown = Object.keys(entry).filter((k) => !DISCOVERED_AGENT_FIELDS.has(k));
  if (unknown.length > 0) {
    throw new HttpError(400, `discovered_agents[${index}] has unsupported fields: ${unknown.join(', ')}`);
  }
  const displayName = typeof entry.display_name === 'string' ? entry.display_name.trim() : '';
  const agentHandle = typeof entry.agent_handle === 'string' ? entry.agent_handle.trim() : '';
  if (!displayName) throw new HttpError(400, `discovered_agents[${index}].display_name is required`);
  if (!agentHandle) throw new HttpError(400, `discovered_agents[${index}].agent_handle is required`);
  const tools = Array.isArray(entry.tools)
    ? entry.tools.filter((t) => typeof t === 'string' && t.trim()).map((t) => t.trim())
    : [];
  return {
    display_name: displayName,
    agent_handle: agentHandle,
    program: typeof entry.program === 'string' ? entry.program.trim() || null : null,
    model: typeof entry.model === 'string' ? entry.model.trim() || null : null,
    tools,
    source: 'reported',
    title: typeof entry.title === 'string' ? entry.title.trim() || null : null,
    reported_state: typeof entry.reported_state === 'string' ? entry.reported_state : null,
    notes: typeof entry.notes === 'string' ? entry.notes : null,
  };
}

export function normalizeUsageInput(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, 'Body must be a JSON object');
  }
  const employeeId = typeof body.employee_id === 'string' && body.employee_id.trim() ? body.employee_id.trim() : null;
  if (!employeeId) throw new HttpError(400, 'employee_id is required');
  const periodStart = body.period_start;
  const periodEnd = body.period_end;
  if (!isIsoTimestamp(periodStart)) throw new HttpError(400, 'period_start must be an ISO-8601 timestamp');
  if (!isIsoTimestamp(periodEnd)) throw new HttpError(400, 'period_end must be an ISO-8601 timestamp');
  if (Date.parse(periodEnd) <= Date.parse(periodStart)) {
    throw new HttpError(400, 'period_end must be after period_start');
  }
  const nowMs = Date.now();
  if (Date.parse(periodEnd) - Date.parse(periodStart) > MAX_PERIOD_MS) {
    throw new HttpError(400, 'usage period must not exceed 366 days');
  }
  if (Date.parse(periodEnd) > nowMs + 5 * 60 * 1000) {
    throw new HttpError(400, 'period_end must not be in the future');
  }
  const costUsd = Number(body.cost_usd);
  if (!Number.isFinite(costUsd) || costUsd < 0 || costUsd > MAX_COST_USD) {
    throw new HttpError(400, 'cost_usd must be a non-negative number no greater than 1e7');
  }
  const tokensRaw = body.tokens && typeof body.tokens === 'object' && !Array.isArray(body.tokens) ? body.tokens : {};
  const inputTokens = tokensRaw.input === undefined ? 0 : Number(tokensRaw.input);
  const outputTokens = tokensRaw.output === undefined ? 0 : Number(tokensRaw.output);
  if (!Number.isFinite(inputTokens) || inputTokens < 0 || inputTokens > MAX_TOKENS
    || !Number.isFinite(outputTokens) || outputTokens < 0 || outputTokens > MAX_TOKENS) {
    throw new HttpError(400, 'tokens.input and tokens.output must be non-negative numbers');
  }
  const source = typeof body.source === 'string' && body.source.trim() ? body.source.trim().slice(0, 80) : null;
  const note = typeof body.note === 'string' ? body.note.slice(0, 2000) : null;
  return {
    employee_id: employeeId,
    period_start: new Date(periodStart).toISOString(),
    period_end: new Date(periodEnd).toISOString(),
    cost_usd: costUsd,
    tokens: { input: Math.trunc(inputTokens), output: Math.trunc(outputTokens) },
    source,
    note,
  };
}
