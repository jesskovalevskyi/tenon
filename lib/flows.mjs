// Flows M1 HTTP handlers (PRD v1 §5.2/§5.3). Kept out of server.mjs so Kit owns UI
// routes and these API handlers stay in one file. See docs/flows-api-contract.md.

import { HttpError, newId } from './core.mjs';
import {
  FLOW_SCHEDULE_STATUSES,
  FLOW_STATES,
  FLOW_STEP_STATES,
  FLOW_TRIGGERS,
  TERMINAL_FLOW_STATES,
  capFlowOutput,
  decodeExecutionCursor,
  encodeExecutionCursor,
  executionInconsistent,
  executionOut,
  executionSummaryOut,
  flowOut,
  isIsoTimestamp,
  isValidTimezone,
  normalizeDefinition,
  normalizeDesiredSchedule,
  orderSteps,
  parseDefinition,
  scheduleOut,
  stepOut,
  versionOut,
} from './flows-core.mjs';

function nonEmptyString(v) {
  return typeof v === 'string' && v.trim().length > 0;
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function invalid(code, message, details) {
  return new HttpError(422, message, details, code);
}

async function requireFlow(ws, id, { allowArchived = true } = {}) {
  const flow = await ws.getFlowRow(id);
  if (!flow) throw new HttpError(404, 'Flow not found', undefined, 'not_found');
  if (!allowArchived && flow.archived_at) {
    throw new HttpError(404, 'Flow not found', undefined, 'not_found');
  }
  return flow;
}

async function goalTitleFor(ws, goalId) {
  if (!goalId) return null;
  const goal = await ws.getGoalRow(goalId);
  return goal ? goal.title : null;
}

async function lastExecutionFor(ws, flowId) {
  const { rows } = await ws.listFlowExecutions(flowId, { limit: 1 });
  return rows.length ? executionSummaryOut(rows[0]) : null;
}

async function flowDetail(ws, flow) {
  const goalTitle = await goalTitleFor(ws, flow.goal_id);
  const versions = (await ws.listFlowVersions(flow.id)).map(versionOut);
  const schedules = (await ws.listFlowSchedules(flow.id)).map(scheduleOut);
  const lastExecution = await lastExecutionFor(ws, flow.id);
  return flowOut(flow, {
    goalTitle,
    extras: { versions, schedules, last_execution: lastExecution },
  });
}

async function flowListItem(ws, flow) {
  const goalTitle = await goalTitleFor(ws, flow.goal_id);
  const schedules = (await ws.listFlowSchedules(flow.id)).map(scheduleOut);
  const lastExecution = await lastExecutionFor(ws, flow.id);
  return flowOut(flow, {
    goalTitle,
    includeDefinition: false,
    extras: { schedules, last_execution: lastExecution },
  });
}

export async function handleListFlows(ws) {
  const rows = (await ws.listFlows()).filter((f) => !f.archived_at);
  const flows = [];
  for (const flow of rows) flows.push(await flowListItem(ws, flow));
  return { flows };
}

export async function handleGetFlow(ws, id) {
  const flow = await requireFlow(ws, id);
  return { flow: await flowDetail(ws, flow) };
}

export async function handleCreateFlow(ws, body, { actor = 'api' } = {}) {
  if (!isPlainObject(body)) throw invalid('invalid_definition', 'Request body must be a JSON object');
  if (!nonEmptyString(body.name)) throw invalid('invalid_definition', 'name is required', { errors: ['name is required'] });
  if (!nonEmptyString(body.goal_id)) throw invalid('invalid_definition', 'goal_id is required', { errors: ['goal_id is required'] });
  const goal = await ws.getGoalRow(body.goal_id);
  if (!goal) throw invalid('unknown_goal', 'goal_id does not exist in this workspace', { goal_id: body.goal_id });
  // Decision (Quinn, 2026-12-30 20:50 UTC, contract §8): creating a new flow may start
  // with an empty definition so the editor can open before the first step exists.
  // PATCH still requires a full, valid definition.
  const emptyCreate = Array.isArray(body.steps) && body.steps.length === 0
    && (body.edges === undefined || body.edges === null
      || (Array.isArray(body.edges) && body.edges.length === 0));
  let definition;
  if (emptyCreate) {
    definition = { steps: [], edges: [] };
  } else {
    const normalized = normalizeDefinition({ steps: body.steps, edges: body.edges ?? [] });
    if (normalized.errors.length) {
      throw invalid('invalid_definition', 'Flow definition is invalid', { errors: normalized.errors });
    }
    definition = normalized.definition;
  }
  let runnerAgent = body.runner_agent;
  if (runnerAgent === undefined || runnerAgent === null || runnerAgent === '') {
    if (definition.steps.length === 0) {
      throw invalid('invalid_definition', 'runner_agent is required for an empty flow', { errors: ['runner_agent is required'] });
    }
    runnerAgent = definition.steps[0].agent_handle;
  } else if (!nonEmptyString(runnerAgent)) {
    throw invalid('invalid_definition', 'runner_agent must be a non-empty string', { errors: ['runner_agent is invalid'] });
  } else {
    runnerAgent = runnerAgent.trim();
  }
  let description = body.description;
  if (description !== undefined && description !== null && typeof description !== 'string') {
    throw invalid('invalid_definition', 'description must be a string or null', { errors: ['description is invalid'] });
  }
  if (description === '') description = null;
  const desired = normalizeDesiredSchedule(body.desired_schedule);
  if (desired.errors.length) throw invalid('invalid_schedule', 'desired_schedule is invalid', { errors: desired.errors });

  const id = newId('flw');
  const now = new Date().toISOString();
  const flow = await ws.createFlow({
    id,
    name: body.name.trim(),
    goal_id: body.goal_id,
    description: description ?? null,
    runner_agent: runnerAgent,
    definition,
    desired_schedule: desired.value,
    created_by: actor ?? null,
    now,
  });
  return { flow: await flowDetail(ws, flow) };
}

export async function handlePatchFlow(ws, id, body) {
  if (!isPlainObject(body)) throw invalid('invalid_definition', 'Request body must be a JSON object');
  const current = await requireFlow(ws, id, { allowArchived: false });
  const patch = {};

  if (body.name !== undefined) {
    if (!nonEmptyString(body.name)) throw invalid('invalid_definition', 'name must be a non-empty string', { errors: ['name is invalid'] });
    patch.name = body.name.trim();
  }
  if (body.goal_id !== undefined) {
    if (!nonEmptyString(body.goal_id)) throw invalid('invalid_definition', 'goal_id must be a non-empty string', { errors: ['goal_id is invalid'] });
    const goal = await ws.getGoalRow(body.goal_id);
    if (!goal) throw invalid('unknown_goal', 'goal_id does not exist in this workspace', { goal_id: body.goal_id });
    patch.goal_id = body.goal_id;
  }
  if (body.description !== undefined) {
    if (body.description !== null && typeof body.description !== 'string') {
      throw invalid('invalid_definition', 'description must be a string or null', { errors: ['description is invalid'] });
    }
    patch.description = body.description === '' ? null : body.description;
  }
  if (body.runner_agent !== undefined) {
    if (!nonEmptyString(body.runner_agent)) {
      throw invalid('invalid_definition', 'runner_agent must be a non-empty string', { errors: ['runner_agent is invalid'] });
    }
    patch.runner_agent = body.runner_agent.trim();
  }
  if (body.steps !== undefined || body.edges !== undefined) {
    const currentDef = parseDefinition(current);
    const { definition, errors } = normalizeDefinition({
      steps: body.steps !== undefined ? body.steps : currentDef.steps,
      edges: body.edges !== undefined ? body.edges : (currentDef.edges || []),
    });
    if (errors.length) throw invalid('invalid_definition', 'Flow definition is invalid', { errors });
    patch.definition = definition;
  }
  if (body.desired_schedule !== undefined) {
    const desired = normalizeDesiredSchedule(body.desired_schedule);
    if (desired.errors.length) throw invalid('invalid_schedule', 'desired_schedule is invalid', { errors: desired.errors });
    patch.desired_schedule = desired.value;
  }
  patch.now = new Date().toISOString();
  const updated = await ws.patchFlow(id, patch);
  if (!updated) throw new HttpError(404, 'Flow not found', undefined, 'not_found');
  return { flow: await flowDetail(ws, updated) };
}

export async function handleArchiveFlow(ws, id) {
  const result = await ws.archiveFlow(id, { now: new Date().toISOString() });
  if (!result) throw new HttpError(404, 'Flow not found', undefined, 'not_found');
  const goalTitle = await goalTitleFor(ws, result.flow.goal_id);
  return {
    flow: flowOut(result.flow, { goalTitle }),
    revoked_schedules: result.revoked.length,
  };
}

export async function handleListFlowExecutions(ws, id, url) {
  const flow = await requireFlow(ws, id);
  const rawLimit = url?.searchParams?.get('limit');
  let limit = 30;
  if (rawLimit !== null && rawLimit !== undefined && rawLimit !== '') {
    if (!/^\d+$/.test(rawLimit)) throw invalid('invalid_limit', 'limit must be an integer 1-100');
    limit = Number(rawLimit);
    if (limit < 1 || limit > 100) throw invalid('invalid_limit', 'limit must be an integer 1-100');
  }
  const rawCursor = url?.searchParams?.get('cursor');
  let cursor = null;
  if (rawCursor) {
    cursor = decodeExecutionCursor(rawCursor);
    if (!cursor) throw invalid('invalid_cursor', 'cursor is not valid');
  }
  const { rows, hasMore } = await ws.listFlowExecutions(flow.id, { limit, cursor });
  const executions = [];
  for (const row of rows) {
    const detail = await ws.getFlowExecution(flow.id, row.id);
    const steps = detail ? detail.steps : [];
    executions.push({
      ...executionOut(row, { inconsistent: executionInconsistent(row, steps) }),
      steps_done: steps.filter((s) => s.state === 'done').length,
      steps_total: steps.length,
    });
  }
  return {
    executions,
    next_cursor: hasMore && rows.length ? encodeExecutionCursor(rows[rows.length - 1]) : null,
  };
}

async function executionDetail(ws, flow, executionId) {
  const detail = await ws.getFlowExecution(flow.id, executionId);
  if (!detail) throw new HttpError(404, 'Execution not found', undefined, 'not_found');
  const { execution, steps } = detail;
  const versionRow = await ws.getFlowVersion(flow.id, execution.flow_version);
  const definition = versionRow ? parseDefinition(versionRow) : parseDefinition(flow);
  const ordered = orderSteps(definition, steps);
  return {
    execution: executionOut(execution, { inconsistent: executionInconsistent(execution, steps) }),
    steps: ordered.map(stepOut),
    definition,
  };
}

export async function handleGetFlowExecution(ws, id, executionId) {
  const flow = await requireFlow(ws, id);
  return executionDetail(ws, flow, executionId);
}

export async function handleRegisterFlowSchedule(ws, id, body) {
  if (!isPlainObject(body)) throw invalid('invalid_schedule', 'Request body must be a JSON object');
  const flow = await requireFlow(ws, id, { allowArchived: false });
  if (!nonEmptyString(body.agent_handle)) {
    throw invalid('invalid_schedule', 'agent_handle is required', { errors: ['agent_handle is required'] });
  }
  const agentHandle = body.agent_handle.trim();
  if (agentHandle !== flow.runner_agent) {
    throw invalid('not_runner', 'agent_handle must equal the flow runner_agent', {
      agent_handle: agentHandle,
      runner_agent: flow.runner_agent,
    });
  }
  if (!nonEmptyString(body.agent_schedule_id)) {
    throw invalid('invalid_schedule', 'agent_schedule_id is required', { errors: ['agent_schedule_id is required'] });
  }
  const errors = [];
  let cadenceText = body.cadence_text;
  if (cadenceText !== undefined && cadenceText !== null && typeof cadenceText !== 'string') {
    errors.push('cadence_text must be a string or null');
    cadenceText = null;
  }
  let timezone = body.timezone;
  if (timezone !== undefined && timezone !== null) {
    if (!isValidTimezone(timezone)) errors.push('timezone must be a valid IANA timezone');
  } else {
    timezone = null;
  }
  let nextRunAt = body.next_run_at;
  if (nextRunAt !== undefined && nextRunAt !== null) {
    if (!isIsoTimestamp(nextRunAt)) errors.push('next_run_at must be an ISO timestamp or null');
  } else {
    nextRunAt = null;
  }
  if (errors.length) throw invalid('invalid_schedule', 'Schedule registration is invalid', { errors });

  const now = new Date().toISOString();
  const result = await ws.createFlowSchedule(flow.id, {
    id: newId('fls'),
    agent_handle: agentHandle,
    agent_schedule_id: body.agent_schedule_id.trim(),
    cadence_text: cadenceText ?? null,
    timezone,
    next_run_at: nextRunAt,
    now,
  });
  return {
    status: result.created ? 201 : 200,
    payload: { schedule: scheduleOut(result.schedule), superseded: result.superseded },
  };
}

export async function handlePatchFlowSchedule(ws, id, scheduleId, body) {
  if (!isPlainObject(body)) throw invalid('invalid_schedule', 'Request body must be a JSON object');
  const flow = await requireFlow(ws, id, { allowArchived: false });
  const errors = [];
  const patch = {};
  if (body.cadence_text !== undefined) {
    if (body.cadence_text !== null && typeof body.cadence_text !== 'string') errors.push('cadence_text must be a string or null');
    patch.cadence_text = body.cadence_text;
  }
  if (body.timezone !== undefined) {
    if (body.timezone !== null && !isValidTimezone(body.timezone)) errors.push('timezone must be a valid IANA timezone');
    patch.timezone = body.timezone;
  }
  if (body.next_run_at !== undefined) {
    if (body.next_run_at !== null && !isIsoTimestamp(body.next_run_at)) errors.push('next_run_at must be an ISO timestamp or null');
    patch.next_run_at = body.next_run_at;
  }
  if (body.status !== undefined) {
    if (!FLOW_SCHEDULE_STATUSES.includes(body.status)) {
      errors.push(`status must be one of: ${FLOW_SCHEDULE_STATUSES.join(', ')}`);
    } else {
      patch.status = body.status;
    }
  }
  if (errors.length) throw invalid('invalid_schedule', 'Schedule update is invalid', { errors });
  const result = await ws.patchFlowSchedule(flow.id, scheduleId, patch, { now: new Date().toISOString() });
  if (!result) throw new HttpError(404, 'Schedule not found', undefined, 'not_found');
  return { schedule: scheduleOut(result.schedule) };
}

export async function handleDeleteFlowSchedule(ws, id, scheduleId) {
  const flow = await requireFlow(ws, id);
  const result = await ws.revokeFlowSchedule(flow.id, scheduleId, {
    reason: 'agent_revoked',
    now: new Date().toISOString(),
  });
  if (!result) throw new HttpError(404, 'Schedule not found', undefined, 'not_found');
  return { schedule: scheduleOut(result.schedule) };
}

export async function handlePutFlowExecution(ws, id, agentExecutionId, body) {
  if (!isPlainObject(body)) throw invalid('invalid_report', 'Request body must be a JSON object');
  const flow = await requireFlow(ws, id);

  // 1. agent_handle must equal the flow's runner agent.
  if (!nonEmptyString(body.agent_handle)) {
    throw invalid('invalid_report', 'agent_handle is required', { errors: ['agent_handle is required'] });
  }
  const agentHandle = body.agent_handle.trim();
  if (agentHandle !== flow.runner_agent) {
    throw invalid('not_runner', 'agent_handle must equal the flow runner_agent', {
      agent_handle: agentHandle,
      runner_agent: flow.runner_agent,
    });
  }

  // 2. flow_version must exist for this flow.
  if (!Number.isInteger(body.flow_version)) {
    throw invalid('invalid_report', 'flow_version must be an integer', { errors: ['flow_version must be an integer'] });
  }
  const versions = await ws.listFlowVersions(flow.id);
  const knownVersions = versions.map((v) => v.version).sort((a, b) => a - b);
  if (!knownVersions.includes(body.flow_version)) {
    throw invalid('unknown_flow_version', 'flow_version does not exist for this flow', {
      flow_version: body.flow_version,
      known_versions: knownVersions,
    });
  }
  const versionRow = await ws.getFlowVersion(flow.id, body.flow_version);
  const definition = parseDefinition(versionRow);
  const stepIds = new Set((definition.steps || []).map((s) => s.id));

  // 3. Report shape.
  const errors = [];
  if (!FLOW_STATES.includes(body.state)) errors.push(`state must be one of: ${FLOW_STATES.join(', ')}`);
  if (!FLOW_TRIGGERS.includes(body.trigger)) errors.push(`trigger must be one of: ${FLOW_TRIGGERS.join(', ')}`);
  if (!isIsoTimestamp(body.started_at)) errors.push('started_at must be an ISO timestamp');
  if (!isIsoTimestamp(body.reported_at)) errors.push('reported_at must be an ISO timestamp');
  if (body.finished_at !== undefined && body.finished_at !== null && !isIsoTimestamp(body.finished_at)) {
    errors.push('finished_at must be an ISO timestamp or null');
  }
  if (body.error !== undefined && body.error !== null && typeof body.error !== 'string') {
    errors.push('error must be a string or null');
  }
  if (body.schedule_id !== undefined && body.schedule_id !== null && typeof body.schedule_id !== 'string') {
    errors.push('schedule_id must be a string or null');
  }
  if (body.request_task_id !== undefined && body.request_task_id !== null && typeof body.request_task_id !== 'string') {
    errors.push('request_task_id must be a string or null');
  }
  if (!Array.isArray(body.steps)) {
    errors.push('steps must be an array');
  }
  if (errors.length) throw invalid('invalid_report', 'Execution report is invalid', { errors });

  // 4. Step ids must exist in the pinned version; step states must be valid.
  const unknownStepIds = [];
  const stepErrors = [];
  const normalizedSteps = [];
  const seenStepIds = new Set();
  const duplicateStepIds = [];
  for (let i = 0; i < body.steps.length; i += 1) {
    const raw = body.steps[i];
    if (!isPlainObject(raw)) {
      stepErrors.push(`steps[${i}] must be an object`);
      continue;
    }
    if (!nonEmptyString(raw.step_id)) {
      stepErrors.push(`steps[${i}].step_id is required`);
      continue;
    }
    if (seenStepIds.has(raw.step_id)) {
      if (!duplicateStepIds.includes(raw.step_id)) duplicateStepIds.push(raw.step_id);
      stepErrors.push(`steps[${i}].step_id "${raw.step_id}" is duplicated`);
      continue;
    }
    seenStepIds.add(raw.step_id);
    if (!stepIds.has(raw.step_id)) {
      unknownStepIds.push(raw.step_id);
      continue;
    }
    if (!FLOW_STEP_STATES.includes(raw.state)) {
      stepErrors.push(`steps[${i}].state must be one of: ${FLOW_STEP_STATES.join(', ')}`);
    }
    if (raw.started_at !== undefined && raw.started_at !== null && !isIsoTimestamp(raw.started_at)) {
      stepErrors.push(`steps[${i}].started_at must be an ISO timestamp or null`);
    }
    if (raw.finished_at !== undefined && raw.finished_at !== null && !isIsoTimestamp(raw.finished_at)) {
      stepErrors.push(`steps[${i}].finished_at must be an ISO timestamp or null`);
    }
    if (raw.output !== undefined && raw.output !== null && typeof raw.output !== 'string') {
      stepErrors.push(`steps[${i}].output must be a string or null`);
    }
    if (raw.output_chars !== undefined && raw.output_chars !== null
        && (!Number.isInteger(raw.output_chars) || raw.output_chars < 0)) {
      stepErrors.push(`steps[${i}].output_chars must be a non-negative integer`);
    }
    if (raw.error !== undefined && raw.error !== null && typeof raw.error !== 'string') {
      stepErrors.push(`steps[${i}].error must be a string or null`);
    }
    if (raw.task_id !== undefined && raw.task_id !== null && typeof raw.task_id !== 'string') {
      stepErrors.push(`steps[${i}].task_id must be a string or null`);
    }
    const capped = capFlowOutput(raw.output ?? null, raw.output_chars);
    normalizedSteps.push({
      step_id: raw.step_id,
      state: raw.state,
      started_at: raw.started_at ?? null,
      finished_at: raw.finished_at ?? null,
      output: capped.output,
      output_chars: capped.output_chars,
      output_truncated: capped.output_truncated,
      error: raw.error ?? null,
      task_id: raw.task_id ?? null,
    });
  }
  if (unknownStepIds.length) {
    throw invalid('unknown_step', 'One or more step ids do not exist in this flow_version', {
      unknown_step_ids: [...new Set(unknownStepIds)],
      flow_version: body.flow_version,
    });
  }
  if (stepErrors.length) {
    throw invalid('invalid_report', 'Execution report steps are invalid', {
      errors: stepErrors,
      ...(duplicateStepIds.length ? { duplicate_step_ids: duplicateStepIds } : {}),
    });
  }

  // 5. Terminal state rules.
  if (TERMINAL_FLOW_STATES.has(body.state) && !isIsoTimestamp(body.finished_at)) {
    throw invalid('terminal_requires_finished_at', `state "${body.state}" requires finished_at`, {
      state: body.state,
    });
  }
  if (body.state === 'failed' && !nonEmptyString(body.error)) {
    throw invalid('failed_requires_error', 'state "failed" requires error', { state: body.state });
  }

  const report = {
    flow_version: body.flow_version,
    schedule_id: body.schedule_id ?? null,
    trigger: body.trigger,
    state: body.state,
    started_at: body.started_at,
    finished_at: body.finished_at ?? null,
    reported_at: body.reported_at,
    error: body.error ?? null,
    reported_by: agentHandle,
    request_task_id: body.request_task_id ?? null,
    steps: normalizedSteps,
  };
  const now = new Date().toISOString();
  const result = await ws.upsertFlowExecution(flow.id, agentExecutionId, report, { now });
  const execution = result.execution;
  const pinnedVersion = await ws.getFlowVersion(flow.id, execution.flow_version);
  const pinnedDef = pinnedVersion ? parseDefinition(pinnedVersion) : definition;
  const ordered = orderSteps(pinnedDef, result.steps);
  return {
    applied: result.applied,
    execution: {
      ...executionOut(execution, { inconsistent: executionInconsistent(execution, result.steps) }),
      steps: ordered.map(stepOut),
    },
  };
}
