// Flows M1 shared constants, validation and API serialization.
// Used by lib/flows.mjs (HTTP handlers), lib/store-sqlite.mjs and lib/store-firestore.mjs.
// Field names follow docs/flows-api-contract.md (PRD v1 §5.2/§5.3).

import { newId, parseJson } from './core.mjs';

export const MAX_FLOW_OUTPUT = 20000;
export const MAX_FLOW_METADATA_BYTES = 16 * 1024;
export const MAX_STEP_METADATA_BYTES = 4 * 1024;
export const MAX_TOTAL_METADATA_BYTES = 64 * 1024;
export const MAX_LAYOUT_BYTES = 16 * 1024;
export const FLOW_STATES = ['running', 'done', 'failed', 'cancelled', 'skipped'];
export const TERMINAL_FLOW_STATES = new Set(['done', 'failed', 'cancelled', 'skipped']);
export const FLOW_TRIGGERS = ['schedule', 'manual', 'agent'];
export const FLOW_STEP_STATES = ['pending', 'running', 'done', 'failed', 'skipped', 'waiting_on_human'];
export const FLOW_SCHEDULE_STATUSES = ['active', 'paused', 'revoked'];
export const FLOW_CADENCES = ['daily', 'weekly', 'monthly'];
// Derived-state windows (PRD §5.2, contract §6). All comparisons are strict `>`:
// exactly at the boundary is not yet stale/overdue.
export const FLOW_OVERDUE_AFTER_MS = 60 * 60 * 1000;
export const FLOW_OVERDUE_ACTION_AFTER_MS = 24 * 60 * 60 * 1000;
export const FLOW_STALE_NO_REPORT_MS = 2 * 60 * 60 * 1000;
export const FLOW_STALE_TIMEOUT_GRACE_MS = 60 * 60 * 1000;

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function nonEmptyString(v) {
  return typeof v === 'string' && v.trim().length > 0;
}

export function parseDefinition(row) {
  if (!row) return { steps: [], edges: [] };
  if (row.definition && isPlainObject(row.definition)) return row.definition;
  const parsed = parseJson(row.definition_json, null);
  if (parsed && isPlainObject(parsed)) return parsed;
  return { steps: [], edges: [] };
}

export function parseDesiredScheduleValue(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'string') {
    const parsed = parseJson(value, null);
    return parsed && isPlainObject(parsed) ? parsed : null;
  }
  return isPlainObject(value) ? value : null;
}

export function parseMetadataValue(value) {
  if (value === null || value === undefined || value === '') return {};
  if (typeof value === 'string') {
    const parsed = parseJson(value, null);
    return parsed && isPlainObject(parsed) ? parsed : {};
  }
  return isPlainObject(value) ? value : {};
}

export function metadataByteSize(value) {
  return Buffer.byteLength(JSON.stringify(value ?? {}), 'utf8');
}

// Shape check for a metadata value. Returns null when valid, else { status, code, message }.
export function metadataShapeError(value, { allowNull = false, label = 'metadata' } = {}) {
  if (value === null && allowNull) return null;
  if (!isPlainObject(value)) {
    return {
      status: 400,
      code: 'metadata_must_be_object',
      message: `${label} must be a JSON object`,
    };
  }
  return null;
}

export function metadataSizeError(value, maxBytes, label = 'metadata') {
  if (metadataByteSize(value) > maxBytes) {
    return {
      status: 413,
      code: 'metadata_too_large',
      message: `${label} exceeds ${maxBytes} bytes`,
    };
  }
  return null;
}

// Flow editor layout (docs/flows-api-contract.md, plan §8, Mira's canvas note):
// top-level per-flow field OUTSIDE definition_json, `{ "<step_id>": { "x": int, "y": int } }`.
// Returned on the detail only — never in the list, never in sync, never in metadata.
export function parseLayoutValue(raw) {
  if (raw === null || raw === undefined || raw === '') return {};
  if (typeof raw === 'string') {
    const parsed = parseJson(raw, null);
    return parsed && isPlainObject(parsed) ? parsed : {};
  }
  return isPlainObject(raw) ? raw : {};
}

// Shape check for a layout value: must be a plain object (null clears on PATCH).
export function layoutShapeError(value) {
  if (!isPlainObject(value)) {
    return { status: 400, code: 'layout_invalid', message: 'layout must be a JSON object' };
  }
  return null;
}

// Per-entry drop (not 400): an entry that is not an object, or whose x/y are not finite
// numbers, is dropped; valid entries are rounded to integers (no grid rule, no clamp).
export function normalizeLayoutEntries(value) {
  const out = {};
  for (const [stepId, entry] of Object.entries(value || {})) {
    if (!isPlainObject(entry)) continue;
    if (typeof entry.x !== 'number' || typeof entry.y !== 'number') continue;
    if (!Number.isFinite(entry.x) || !Number.isFinite(entry.y)) continue;
    out[stepId] = { x: Math.round(entry.x), y: Math.round(entry.y) };
  }
  return out;
}

// Unknown / removed step ids are dropped on write and pruned on read.
export function pruneLayoutToSteps(layout, definition) {
  const ids = new Set((definition?.steps || []).map((s) => s.id));
  const out = {};
  for (const [stepId, entry] of Object.entries(layout || {})) {
    if (ids.has(stepId)) out[stepId] = entry;
  }
  return out;
}

export function layoutSizeError(layout) {
  if (Buffer.byteLength(JSON.stringify(layout ?? {}), 'utf8') > MAX_LAYOUT_BYTES) {
    return {
      status: 413,
      code: 'layout_too_large',
      message: `layout exceeds ${MAX_LAYOUT_BYTES} bytes`,
    };
  }
  return null;
}

export function encodeFlowSyncCursor(row) {
  if (!row) return null;
  return Buffer.from(JSON.stringify({ t: row.updated_at, id: row.id }), 'utf8')
    .toString('base64url');
}

export function decodeFlowSyncCursor(cursor) {
  if (!cursor) return null;
  try {
    const parsed = JSON.parse(Buffer.from(String(cursor), 'base64url').toString('utf8'));
    if (!parsed || typeof parsed.t !== 'string' || typeof parsed.id !== 'string') return null;
    if (!isIsoTimestamp(parsed.t)) return null;
    return { t: new Date(parsed.t).toISOString(), id: parsed.id };
  } catch {
    return null;
  }
}

// First call may pass an ISO 8601 timestamp; later calls pass next_cursor.
export function parseFlowSyncSince(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  const decoded = decodeFlowSyncCursor(raw);
  if (decoded) return decoded;
  if (isIsoTimestamp(raw)) return { t: new Date(raw).toISOString(), id: '' };
  return null;
}

export function isValidTimezone(tz) {
  if (!nonEmptyString(tz)) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

// Project name for flow tasks (PRD §5.4 `project: flow:{flow slug}`). Flows have no stored
// slug; the slug is derived from the name and is display-only. `created_by: flow:{id}` is the
// stable link.
export function flowSlug(flow) {
  return String(flow?.name || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-')
    .slice(0, 63)
    .replace(/-+$/g, '') || 'flow';
}

export function flowOverdueDedupeKey(flowId) {
  return `flow:${flowId}:overdue`;
}

// A registered schedule is overdue when it is active, next_run_at is more than 1h in the past,
// and no execution has been received since the registration was set (registered_at).
export function deriveScheduleOverdue(schedule, executions, nowMs) {
  if (!schedule || schedule.status !== 'active') return false;
  if (!schedule.next_run_at) return false;
  const next = Date.parse(schedule.next_run_at);
  if (!Number.isFinite(next)) return false;
  if (!(nowMs - next > FLOW_OVERDUE_AFTER_MS)) return false;
  const registered = Date.parse(schedule.registered_at);
  if (!Number.isFinite(registered)) return true;
  return !(executions || []).some((e) => {
    const received = Date.parse(e.received_at);
    return Number.isFinite(received) && received >= registered;
  });
}

export function deriveFlowOverdue(schedules, executions, nowMs) {
  let since = null;
  for (const schedule of schedules || []) {
    if (!deriveScheduleOverdue(schedule, executions, nowMs)) continue;
    if (since === null || Date.parse(schedule.next_run_at) < Date.parse(since)) {
      since = schedule.next_run_at;
    }
  }
  return { overdue: since !== null, overdue_since: since };
}

export function deriveFlowOverdueActionDue(schedules, executions, nowMs) {
  const overdue = deriveFlowOverdue(schedules, executions, nowMs);
  if (!overdue.overdue) return false;
  return nowMs - Date.parse(overdue.overdue_since) > FLOW_OVERDUE_ACTION_AFTER_MS;
}

// A running execution is stale when it has not reported for more than 2h
// (last_reported_at), or a running step is more than its timeout_hours + 1h past started_at.
// no_report wins when both apply.
export function deriveExecutionStale(execution, steps, definition, nowMs) {
  if (!execution || execution.state !== 'running') return { stale: false, stale_reason: null };
  const last = Date.parse(execution.last_reported_at);
  if (Number.isFinite(last) && nowMs - last > FLOW_STALE_NO_REPORT_MS) {
    return { stale: true, stale_reason: 'no_report' };
  }
  const timeouts = new Map();
  for (const step of definition?.steps || []) {
    const hours = Number(step.timeout_hours);
    timeouts.set(step.id, Number.isFinite(hours) && hours > 0 ? hours : 24);
  }
  for (const step of steps || []) {
    if (step.state !== 'running' || !step.started_at) continue;
    const started = Date.parse(step.started_at);
    if (!Number.isFinite(started)) continue;
    const hours = timeouts.has(step.step_id) ? timeouts.get(step.step_id) : 24;
    if (nowMs - started > (hours * 60 * 60 * 1000) + FLOW_STALE_TIMEOUT_GRACE_MS) {
      return { stale: true, stale_reason: 'step_timeout' };
    }
  }
  return { stale: false, stale_reason: null };
}

// Informational only: Tenon never auto-revokes a schedule because the runner is missing.
// roster = { source: 'crew' | 'task_roster' | 'unavailable', handles: [] }.
export function deriveAgentMissing(flow, roster) {
  if (!roster || roster.source === 'unavailable' || !Array.isArray(roster.handles)) {
    return {
      agent_missing: false,
      agent_missing_reason: null,
      agent_missing_source: 'unavailable',
    };
  }
  const missing = !roster.handles.includes(flow?.runner_agent);
  return {
    agent_missing: missing,
    agent_missing_reason: missing ? 'not_in_roster' : null,
    agent_missing_source: roster.source,
  };
}

// "Pause requested" until the agent reports status: paused (PRD §5.6).
export function derivePauseRequested(flow, schedules) {
  const desired = parseDesiredScheduleValue(flow?.desired_schedule);
  if (!desired || desired.enabled !== false) return false;
  return (schedules || []).some((s) => s.status === 'active');
}

export function deriveFlowState({
  now, flow, schedules, executions, runningExecutions, roster,
}) {
  const nowMs = Date.parse(now);
  const overdue = deriveFlowOverdue(schedules, executions, nowMs);
  const agent = deriveAgentMissing(flow, roster);
  return {
    stale: (runningExecutions || []).some((e) => e.stale),
    overdue: overdue.overdue,
    overdue_since: overdue.overdue_since,
    ...agent,
    pause_requested: derivePauseRequested(flow, schedules),
  };
}

export function isIsoTimestamp(value) {
  if (typeof value !== 'string' || !value.trim()) return false;
  return Number.isFinite(Date.parse(value));
}

// Validates and normalizes the user's desired_schedule (PRD §5.2). Returns {value, errors}.
export function normalizeDesiredSchedule(input) {
  if (input === null || input === undefined) return { value: null, errors: [] };
  if (!isPlainObject(input)) return { value: null, errors: ['desired_schedule must be an object or null'] };
  const errors = [];
  const enabled = input.enabled === undefined ? true : input.enabled;
  if (typeof enabled !== 'boolean') errors.push('desired_schedule.enabled must be a boolean');
  const cadence = input.cadence;
  if (!FLOW_CADENCES.includes(cadence)) {
    errors.push(`desired_schedule.cadence must be one of: ${FLOW_CADENCES.join(', ')}`);
  }
  const time = input.time;
  if (typeof time !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) {
    errors.push('desired_schedule.time must be HH:MM (24h)');
  }
  const timezone = input.timezone;
  if (!isValidTimezone(timezone)) errors.push('desired_schedule.timezone must be a valid IANA timezone');
  let dayOfWeek = input.day_of_week === undefined ? null : input.day_of_week;
  let dayOfMonth = input.day_of_month === undefined ? null : input.day_of_month;
  if (cadence === 'weekly') {
    if (!Number.isInteger(dayOfWeek) || dayOfWeek < 0 || dayOfWeek > 6) {
      errors.push('desired_schedule.day_of_week must be an integer 0-6 for weekly cadence');
    }
    dayOfMonth = null;
  } else if (cadence === 'monthly') {
    if (!Number.isInteger(dayOfMonth) || dayOfMonth < 1 || dayOfMonth > 31) {
      errors.push('desired_schedule.day_of_month must be an integer 1-31 for monthly cadence');
    }
    dayOfWeek = null;
  } else if (cadence === 'daily') {
    dayOfWeek = null;
    dayOfMonth = null;
  } else {
    // cadence already flagged; keep shapes null
    dayOfWeek = null;
    dayOfMonth = null;
  }
  if (errors.length) return { value: null, errors };
  return {
    value: {
      enabled,
      cadence,
      time,
      day_of_week: dayOfWeek,
      day_of_month: dayOfMonth,
      timezone,
    },
    errors: [],
  };
}

// First root step: first step in `steps` order with in-degree 0.
export function firstRootStepId(definition) {
  const steps = Array.isArray(definition?.steps) ? definition.steps : [];
  const edges = Array.isArray(definition?.edges) ? definition.edges : [];
  if (!steps.length) return null;
  const incoming = new Map(steps.map((s) => [s.id, 0]));
  for (const e of edges) {
    if (incoming.has(e.to_step_id)) incoming.set(e.to_step_id, incoming.get(e.to_step_id) + 1);
  }
  const root = steps.find((s) => incoming.get(s.id) === 0);
  return root ? root.id : steps[0].id;
}

// Read-time view of a stored definition: legacy rows without start_step_id return the
// default root and start_defaulted: true; the value is stored on the next save.
export function definitionStartInfo(definition) {
  const hasField = isPlainObject(definition)
    && Object.prototype.hasOwnProperty.call(definition, 'start_step_id');
  const steps = Array.isArray(definition?.steps) ? definition.steps : [];
  if (!steps.length) {
    return { start_step_id: hasField ? (definition.start_step_id ?? null) : null, defaulted: false };
  }
  if (hasField && nonEmptyString(definition.start_step_id)) {
    return { start_step_id: definition.start_step_id, defaulted: false };
  }
  return { start_step_id: firstRootStepId(definition), defaulted: true };
}

// Validates and normalizes a flow definition: steps[] + edges[] + start_step_id
// (Flows showcase spec §1/§2). Returns {definition, errors, stepMetadata}.
// Generates missing step ids. New validation failures use the spec's error tokens.
export function normalizeDefinition(input) {
  const errors = [];
  if (!isPlainObject(input)) {
    return { definition: null, errors: ['definition must be an object'], stepMetadata: [] };
  }
  const rawSteps = input.steps;
  if (!Array.isArray(rawSteps) || rawSteps.length === 0) {
    errors.push('steps must be a non-empty array');
    return { definition: null, errors, stepMetadata: [] };
  }
  const steps = [];
  const stepMetadata = [];
  const seenIds = new Set();
  const stepKinds = new Map();
  for (let i = 0; i < rawSteps.length; i += 1) {
    const raw = rawSteps[i];
    if (!isPlainObject(raw)) {
      errors.push(`steps[${i}] must be an object`);
      continue;
    }
    let id = raw.id;
    if (id === undefined || id === null || id === '') {
      id = newId('stp');
    } else if (typeof id !== 'string' || !id.trim()) {
      errors.push(`steps[${i}].id must be a non-empty string`);
      continue;
    } else {
      id = id.trim();
    }
    if (seenIds.has(id)) {
      errors.push(`steps[${i}].id "${id}" is duplicated`);
      continue;
    }
    seenIds.add(id);
    const rawKind = raw.kind;
    let kind = 'agent';
    if (rawKind !== undefined && rawKind !== null) {
      if (rawKind !== 'agent' && rawKind !== 'user') {
        errors.push('step_kind_invalid');
        continue;
      }
      kind = rawKind;
    }
    stepKinds.set(id, kind);
    let name = raw.name;
    if (name === undefined || name === null || name === '') {
      name = kind === 'agent' && nonEmptyString(raw.agent_handle) ? raw.agent_handle.trim() : id;
    } else if (!nonEmptyString(name)) {
      errors.push(`steps[${i}].name must be a non-empty string when provided`);
    } else {
      name = name.trim();
    }
    if (kind === 'user') {
      // User step shape is { id, kind: "user", name }: no agent fields.
      const hasAgentHandle = nonEmptyString(raw.agent_handle);
      const hasPrompt = nonEmptyString(raw.prompt);
      const hasTimeout = raw.timeout_hours !== undefined && raw.timeout_hours !== null && raw.timeout_hours !== '';
      if (hasAgentHandle || hasPrompt || hasTimeout) errors.push('user_step_fields');
      steps.push({
        id,
        kind: 'user',
        name: typeof name === 'string' ? name.trim() : String(name ?? id),
      });
    } else {
      const agentHandle = raw.agent_handle;
      if (!nonEmptyString(agentHandle)) errors.push(`steps[${i}].agent_handle is required`);
      const prompt = raw.prompt;
      if (!nonEmptyString(prompt)) errors.push(`steps[${i}].prompt is required`);
      let timeoutHours = raw.timeout_hours;
      if (timeoutHours === undefined || timeoutHours === null) {
        timeoutHours = 24;
      } else if (typeof timeoutHours !== 'number' || !Number.isFinite(timeoutHours) || timeoutHours <= 0) {
        errors.push(`steps[${i}].timeout_hours must be a positive number`);
      }
      const step = {
        id,
        name: typeof name === 'string' ? name.trim() : String(name ?? id),
        agent_handle: typeof agentHandle === 'string' ? agentHandle.trim() : agentHandle,
        prompt: typeof prompt === 'string' ? prompt : prompt,
        timeout_hours: timeoutHours,
      };
      if (rawKind === 'agent') step.kind = 'agent';
      steps.push(step);
    }
    if (Object.prototype.hasOwnProperty.call(raw, 'metadata')) {
      stepMetadata.push({ step_id: id, metadata: raw.metadata });
    }
  }

  const rawEdges = input.edges === undefined || input.edges === null ? [] : input.edges;
  const edges = [];
  if (!Array.isArray(rawEdges)) {
    errors.push('edges must be an array');
  } else {
    const seenEdges = new Set();
    for (let i = 0; i < rawEdges.length; i += 1) {
      const e = rawEdges[i];
      if (!isPlainObject(e)) {
        errors.push(`edges[${i}] must be an object`);
        continue;
      }
      const from = e.from_step_id;
      const to = e.to_step_id;
      if (!nonEmptyString(from) || !nonEmptyString(to)) {
        errors.push(`edges[${i}] requires from_step_id and to_step_id`);
        continue;
      }
      if (!seenIds.has(from)) errors.push(`edges[${i}].from_step_id "${from}" is not a step`);
      if (!seenIds.has(to)) errors.push(`edges[${i}].to_step_id "${to}" is not a step`);
      if (from === to) errors.push(`edges[${i}] is a self-arrow`);
      const key = `${from}->${to}`;
      if (seenEdges.has(key)) {
        errors.push(`edges[${i}] duplicates ${from} -> ${to}`);
        continue;
      }
      seenEdges.add(key);
      edges.push({ from_step_id: from, to_step_id: to });
    }
  }

  const incoming = new Map(steps.map((s) => [s.id, []]));
  const outgoing = new Map(steps.map((s) => [s.id, []]));
  for (const e of edges) {
    if (incoming.has(e.to_step_id)) incoming.get(e.to_step_id).push(e.from_step_id);
    if (outgoing.has(e.from_step_id)) outgoing.get(e.from_step_id).push(e.to_step_id);
  }

  // Cycle detection (Kahn), only when the structural shape is clean.
  if (errors.length === 0) {
    const indeg = new Map(steps.map((s) => [s.id, incoming.get(s.id).length]));
    const queue = [];
    for (const [id, d] of indeg) if (d === 0) queue.push(id);
    let visited = 0;
    while (queue.length) {
      const id = queue.shift();
      visited += 1;
      for (const next of outgoing.get(id) || []) {
        indeg.set(next, indeg.get(next) - 1);
        if (indeg.get(next) === 0) queue.push(next);
      }
    }
    if (visited !== steps.length) errors.push('edges form a cycle (the graph must be a DAG)');
  }

  // Start node + reachability validation (showcase spec §1/§2).
  if (errors.length === 0) {
    const pushErr = (token) => {
      if (!errors.includes(token)) errors.push(token);
    };
    const hasStartField = Object.prototype.hasOwnProperty.call(input, 'start_step_id');
    let startId = null;
    if (hasStartField) {
      const rawStart = input.start_step_id;
      if (rawStart === null) {
        pushErr('start_step_required');
      } else if (typeof rawStart !== 'string' || !rawStart.trim() || !seenIds.has(rawStart.trim())) {
        pushErr('start_step_not_found');
      } else {
        startId = rawStart.trim();
        if (stepKinds.get(startId) === 'user') pushErr('start_step_is_user');
        if ((incoming.get(startId) || []).length > 0) pushErr('start_step_not_root');
      }
    } else {
      startId = firstRootStepId({ steps, edges });
      if (startId && stepKinds.get(startId) === 'user') pushErr('start_step_is_user');
    }
    if (startId) {
      const reachable = new Set([startId]);
      const queue = [startId];
      while (queue.length) {
        const id = queue.shift();
        for (const next of outgoing.get(id) || []) {
          if (!reachable.has(next)) {
            reachable.add(next);
            queue.push(next);
          }
        }
      }
      for (const step of steps) {
        if (step.kind === 'user' && (outgoing.get(step.id) || []).length > 0) {
          pushErr('user_step_terminal');
        }
        if (step.kind === 'user' && (incoming.get(step.id) || []).length === 0) {
          pushErr('step_no_input');
        }
        if (step.id === startId) continue;
        if ((incoming.get(step.id) || []).length === 0) pushErr('step_no_input');
        if (!reachable.has(step.id)) pushErr('step_unreachable');
      }
    }
    if (errors.length === 0) {
      return { definition: { steps, edges, start_step_id: startId }, errors: [], stepMetadata };
    }
  }

  return { definition: null, errors, stepMetadata: [] };
}

export function capFlowOutput(rawOutput, providedChars) {
  const raw = rawOutput === null || rawOutput === undefined ? null : String(rawOutput);
  if (raw === null) {
    const chars = Number.isInteger(providedChars) && providedChars >= 0 ? providedChars : 0;
    return { output: null, output_chars: chars, output_truncated: chars > MAX_FLOW_OUTPUT };
  }
  let fullLength = raw.length;
  if (Number.isInteger(providedChars) && providedChars >= 0) {
    fullLength = Math.max(raw.length, providedChars);
  }
  const truncated = fullLength > MAX_FLOW_OUTPUT || raw.length > MAX_FLOW_OUTPUT;
  const output = raw.length > MAX_FLOW_OUTPUT ? raw.slice(0, MAX_FLOW_OUTPUT) : raw;
  return {
    output,
    output_chars: truncated ? Math.max(fullLength, raw.length) : fullLength,
    output_truncated: truncated,
  };
}

export function definitionWithStepMetadata(definition, stepMetadata = {}) {
  const steps = Array.isArray(definition?.steps) ? definition.steps : [];
  const edges = Array.isArray(definition?.edges) ? definition.edges : [];
  const start = definitionStartInfo(definition);
  return {
    steps: steps.map((step) => ({
      ...step,
      metadata: parseMetadataValue(stepMetadata?.[step.id]),
    })),
    edges: edges.map((e) => ({ from_step_id: e.from_step_id, to_step_id: e.to_step_id })),
    start_step_id: start.start_step_id,
  };
}

export function flowOut(row, {
  goalTitle = null, includeDefinition = true, stepMetadata = {}, extras = {},
} = {}) {
  const definition = parseDefinition(row);
  const startInfo = definitionStartInfo(definition);
  const desired = parseDesiredScheduleValue(row.desired_schedule);
  const out = {
    id: row.id,
    workspace_id: row.workspace_id,
    name: row.name,
    goal_id: row.goal_id ?? null,
    goal_title: goalTitle ?? null,
    description: row.description ?? null,
    runner_agent: row.runner_agent ?? null,
    version: row.version,
    metadata: parseMetadataValue(row.metadata ?? row.metadata_json),
    step_count: Array.isArray(definition.steps) ? definition.steps.length : 0,
    desired_schedule: desired,
    is_public: Boolean(row.is_public),
    published_at: row.published_at ?? null,
    created_by: row.created_by ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at,
    archived_at: row.archived_at ?? null,
    ...extras,
  };
  if (startInfo.defaulted) out.start_defaulted = true;
  if (includeDefinition) out.definition = definitionWithStepMetadata(definition, stepMetadata);
  return out;
}

// Sync payload (spec §3): exactly these fields, detail shape with step metadata.
export function flowSyncOut(row, { stepMetadata = {}, schedules = [] } = {}) {
  const definition = parseDefinition(row);
  const startInfo = definitionStartInfo(definition);
  const desired = parseDesiredScheduleValue(row.desired_schedule);
  return {
    id: row.id,
    name: row.name,
    goal_id: row.goal_id ?? null,
    runner_agent: row.runner_agent ?? null,
    version: row.version,
    metadata: parseMetadataValue(row.metadata ?? row.metadata_json),
    is_public: Boolean(row.is_public),
    definition: definitionWithStepMetadata(definition, stepMetadata),
    ...(startInfo.defaulted ? { start_defaulted: true } : {}),
    desired_schedule: desired,
    schedules: (schedules || []).map(scheduleOut),
    archived_at: row.archived_at ?? null,
    updated_at: row.updated_at,
  };
}

// Public read payload (Flows showcase spec §3): public definition + flow metadata +
// read-only layout, and nothing private (no workspace id/slug, goal, runner_agent,
// created_by, archived_at, desired_schedule, schedules, executions, keys or members).
export function publicFlowPayload({ flow, workspaceName = null, stepMetadata = {} }) {
  const definition = parseDefinition(flow);
  const start = definitionStartInfo(definition);
  const steps = (definition.steps || []).map((step) => {
    const kind = step.kind === 'user' ? 'user' : 'agent';
    const out = {
      id: step.id,
      kind,
      name: step.name ?? step.agent_handle ?? step.id,
      metadata: parseMetadataValue(stepMetadata?.[step.id]),
    };
    if (kind === 'agent') {
      out.agent_handle = step.agent_handle ?? null;
      out.prompt = step.prompt ?? '';
      out.timeout_hours = step.timeout_hours ?? 24;
    }
    return out;
  });
  return {
    id: flow.id,
    name: flow.name,
    description: flow.description ?? null,
    version: flow.version,
    updated_at: flow.updated_at,
    published_at: flow.published_at ?? null,
    author: { workspace_name: workspaceName ?? null },
    definition: {
      steps,
      edges: (definition.edges || []).map((e) => ({
        from_step_id: e.from_step_id,
        to_step_id: e.to_step_id,
      })),
      start_step_id: start.start_step_id,
    },
    metadata: parseMetadataValue(flow.metadata ?? flow.metadata_json),
    layout: pruneLayoutToSteps(parseLayoutValue(flow.layout ?? flow.layout_json), definition),
    ...(start.defaulted ? { start_defaulted: true } : {}),
  };
}

export function versionOut(row) {
  return { version: row.version, created_at: row.created_at };
}

export function scheduleOut(row) {
  return {
    id: row.id,
    flow_id: row.flow_id,
    workspace_id: row.workspace_id,
    agent_handle: row.agent_handle,
    agent_schedule_id: row.agent_schedule_id,
    cadence_text: row.cadence_text ?? null,
    timezone: row.timezone ?? null,
    next_run_at: row.next_run_at ?? null,
    status: row.status,
    registered_at: row.registered_at,
    last_seen_at: row.last_seen_at ?? null,
    revoked_at: row.revoked_at ?? null,
    revoked_reason: row.revoked_reason ?? null,
  };
}

export function executionOut(row, {
  inconsistent = false, stale = false, staleReason = null,
} = {}) {
  return {
    id: row.id,
    flow_id: row.flow_id,
    flow_version: row.flow_version,
    agent_execution_id: row.agent_execution_id,
    schedule_id: row.schedule_id ?? null,
    trigger: row.trigger,
    state: row.state,
    started_at: row.started_at ?? null,
    finished_at: row.finished_at ?? null,
    last_reported_at: row.last_reported_at,
    received_at: row.received_at,
    error: row.error ?? null,
    reported_by: row.reported_by ?? null,
    request_task_id: row.request_task_id ?? null,
    cancel_requested_at: row.cancel_requested_at ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at,
    inconsistent: Boolean(inconsistent),
    stale: Boolean(stale),
    stale_reason: staleReason ?? null,
  };
}

export function executionSummaryOut(row) {
  return {
    id: row.id,
    state: row.state,
    trigger: row.trigger,
    started_at: row.started_at ?? null,
    finished_at: row.finished_at ?? null,
    received_at: row.received_at,
    last_reported_at: row.last_reported_at,
    error: row.error ?? null,
    reported_by: row.reported_by ?? null,
  };
}

export function stepOut(row) {
  return {
    step_id: row.step_id,
    state: row.state,
    started_at: row.started_at ?? null,
    finished_at: row.finished_at ?? null,
    output: row.output ?? null,
    output_chars: row.output_chars ?? 0,
    output_truncated: Boolean(row.output_truncated),
    error: row.error ?? null,
    task_id: row.task_id ?? null,
    delivered_at: row.delivered_at ?? null,
    delivery_ref: row.delivery_ref ?? null,
    updated_at: row.updated_at,
  };
}

export function executionInconsistent(row, steps) {
  if (!TERMINAL_FLOW_STATES.has(row.state)) return false;
  return (steps || []).some((s) => s.state === 'running');
}

// Orders stored step rows by the pinned definition's step order.
export function orderSteps(definition, steps) {
  const order = new Map();
  const defSteps = Array.isArray(definition?.steps) ? definition.steps : [];
  defSteps.forEach((s, i) => order.set(s.id, i));
  return [...steps].sort((a, b) => {
    const ao = order.has(a.step_id) ? order.get(a.step_id) : Number.MAX_SAFE_INTEGER;
    const bo = order.has(b.step_id) ? order.get(b.step_id) : Number.MAX_SAFE_INTEGER;
    if (ao !== bo) return ao - bo;
    return String(a.step_id).localeCompare(String(b.step_id));
  });
}

export function encodeExecutionCursor(row) {
  if (!row) return null;
  return Buffer.from(JSON.stringify({ received_at: row.received_at, id: row.id }), 'utf8')
    .toString('base64url');
}

export function decodeExecutionCursor(cursor) {
  if (!cursor) return null;
  try {
    const parsed = JSON.parse(Buffer.from(String(cursor), 'base64url').toString('utf8'));
    if (!parsed || typeof parsed.received_at !== 'string' || typeof parsed.id !== 'string') return null;
    return parsed;
  } catch {
    return null;
  }
}

// Keyset comparison for run-history pagination (newest first: received_at DESC, id DESC).
// Comparing the sort key instead of finding the exact cursor row keeps a cursor valid even
// if the row it pointed at receives a newer report between two page requests.
export function executionFollowsCursor(row, cursor) {
  if (!cursor) return true;
  if (row.received_at !== cursor.received_at) return row.received_at < cursor.received_at;
  return row.id < cursor.id;
}

export function sortExecutionsNewestFirst(rows) {
  return [...rows].sort((a, b) => {
    if (a.received_at !== b.received_at) return a.received_at < b.received_at ? 1 : -1;
    return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
  });
}
