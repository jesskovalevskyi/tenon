// Flows M1 shared constants, validation and API serialization.
// Used by lib/flows.mjs (HTTP handlers), lib/store-sqlite.mjs and lib/store-firestore.mjs.
// Field names follow docs/flows-api-contract.md (PRD v1 §5.2/§5.3).

import { newId, parseJson } from './core.mjs';

export const MAX_FLOW_OUTPUT = 20000;
export const FLOW_STATES = ['running', 'done', 'failed', 'cancelled', 'skipped'];
export const TERMINAL_FLOW_STATES = new Set(['done', 'failed', 'cancelled', 'skipped']);
export const FLOW_TRIGGERS = ['schedule', 'manual', 'agent'];
export const FLOW_STEP_STATES = ['pending', 'running', 'done', 'failed', 'skipped', 'waiting_on_human'];
export const FLOW_SCHEDULE_STATUSES = ['active', 'paused', 'revoked'];
export const FLOW_CADENCES = ['daily', 'weekly', 'monthly'];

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

export function isValidTimezone(tz) {
  if (!nonEmptyString(tz)) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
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

// Validates and normalizes a flow definition: steps[] + edges[] (PRD §4/§5.2).
// Returns {definition, errors}. Generates missing step ids.
export function normalizeDefinition(input) {
  const errors = [];
  if (!isPlainObject(input)) return { definition: null, errors: ['definition must be an object'] };
  const rawSteps = input.steps;
  if (!Array.isArray(rawSteps) || rawSteps.length === 0) {
    errors.push('steps must be a non-empty array');
    return { definition: null, errors };
  }
  const steps = [];
  const seenIds = new Set();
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
    const agentHandle = raw.agent_handle;
    if (!nonEmptyString(agentHandle)) errors.push(`steps[${i}].agent_handle is required`);
    const prompt = raw.prompt;
    if (!nonEmptyString(prompt)) errors.push(`steps[${i}].prompt is required`);
    let name = raw.name;
    if (name === undefined || name === null || name === '') {
      name = nonEmptyString(agentHandle) ? agentHandle.trim() : id;
    } else if (!nonEmptyString(name)) {
      errors.push(`steps[${i}].name must be a non-empty string when provided`);
    } else {
      name = name.trim();
    }
    let timeoutHours = raw.timeout_hours;
    if (timeoutHours === undefined || timeoutHours === null) {
      timeoutHours = 24;
    } else if (typeof timeoutHours !== 'number' || !Number.isFinite(timeoutHours) || timeoutHours <= 0) {
      errors.push(`steps[${i}].timeout_hours must be a positive number`);
    }
    steps.push({
      id,
      name: typeof name === 'string' ? name.trim() : String(name ?? id),
      agent_handle: typeof agentHandle === 'string' ? agentHandle.trim() : agentHandle,
      prompt: typeof prompt === 'string' ? prompt : prompt,
      timeout_hours: timeoutHours,
    });
  }

  const rawEdges = input.edges === undefined || input.edges === null ? [] : input.edges;
  const edges = [];
  if (!Array.isArray(rawEdges)) {
    errors.push('edges must be an array');
  } else {
    const seenEdges = new Set();
    const incoming = new Map();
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
      if (incoming.has(to)) {
        errors.push(`step "${to}" has more than one input (one input per step)`);
      } else {
        incoming.set(to, from);
      }
      edges.push({ from_step_id: from, to_step_id: to });
    }
    // Cycle detection (Kahn).
    if (errors.length === 0) {
      const indeg = new Map(steps.map((s) => [s.id, 0]));
      const out = new Map(steps.map((s) => [s.id, []]));
      for (const e of edges) {
        indeg.set(e.to_step_id, (indeg.get(e.to_step_id) || 0) + 1);
        out.get(e.from_step_id).push(e.to_step_id);
      }
      const queue = [];
      for (const [id, d] of indeg) if (d === 0) queue.push(id);
      let visited = 0;
      while (queue.length) {
        const id = queue.shift();
        visited += 1;
        for (const next of out.get(id) || []) {
          indeg.set(next, indeg.get(next) - 1);
          if (indeg.get(next) === 0) queue.push(next);
        }
      }
      if (visited !== steps.length) errors.push('edges form a cycle (the graph must be a DAG)');
    }
  }

  if (errors.length) return { definition: null, errors };
  return { definition: { steps, edges }, errors: [] };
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

export function flowOut(row, { goalTitle = null, includeDefinition = true, extras = {} } = {}) {
  const definition = parseDefinition(row);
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
    step_count: Array.isArray(definition.steps) ? definition.steps.length : 0,
    desired_schedule: desired,
    created_by: row.created_by ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at,
    archived_at: row.archived_at ?? null,
    ...extras,
  };
  if (includeDefinition) out.definition = definition;
  return out;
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

export function executionOut(row, { inconsistent = false } = {}) {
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

export function sortExecutionsNewestFirst(rows) {
  return [...rows].sort((a, b) => {
    if (a.received_at !== b.received_at) return a.received_at < b.received_at ? 1 : -1;
    return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
  });
}
