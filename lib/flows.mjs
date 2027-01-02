// Flows M1 HTTP handlers (PRD v1 §5.2/§5.3). Kept out of server.mjs so Kit owns UI
// routes and these API handlers stay in one file. See docs/flows-api-contract.md.

import {
  DEFAULT_PRIORITY, HttpError, TERMINAL_STATES, newId, parseJson, taskOut,
} from './core.mjs';
import {
  FLOW_SCHEDULE_STATUSES,
  FLOW_STATES,
  FLOW_STEP_STATES,
  FLOW_TRIGGERS,
  MAX_FLOW_METADATA_BYTES,
  MAX_STEP_METADATA_BYTES,
  MAX_TOTAL_METADATA_BYTES,
  TERMINAL_FLOW_STATES,
  capFlowOutput,
  decodeExecutionCursor,
  encodeExecutionCursor,
  encodeFlowSyncCursor,
  deriveExecutionStale,
  deriveFlowOverdue,
  deriveFlowOverdueActionDue,
  deriveFlowState,
  definitionStartInfo,
  executionInconsistent,
  executionOut,
  executionSummaryOut,
  flowOverdueDedupeKey,
  flowOut,
  flowSyncOut,
  flowSlug,
  isIsoTimestamp,
  isValidTimezone,
  layoutShapeError,
  layoutSizeError,
  metadataByteSize,
  metadataShapeError,
  metadataSizeError,
  normalizeDefinition,
  normalizeDesiredSchedule,
  normalizeLayoutEntries,
  orderSteps,
  parseDefinition,
  parseFlowSyncSince,
  parseLayoutValue,
  parseMetadataValue,
  pruneLayoutToSteps,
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

function throwMetadataError(err) {
  if (err) throw new HttpError(err.status, err.message, undefined, err.code);
}

function validateFlowMetadata(value, label = 'metadata') {
  throwMetadataError(metadataShapeError(value, { label }));
  throwMetadataError(metadataSizeError(value, MAX_FLOW_METADATA_BYTES, label));
  return value;
}

// Flows showcase spec §1: start_step_id belongs inside definition_json, not on the
// flow body or in metadata. A top-level request field is a 400 start_step_misplaced.
function assertNoTopLevelStart(body) {
  if (Object.prototype.hasOwnProperty.call(body || {}, 'start_step_id')) {
    throw new HttpError(
      400,
      'start_step_id belongs inside the definition, not at the top level',
      undefined,
      'start_step_misplaced',
    );
  }
}

// Accepts the existing top-level steps/edges shape and the definition / definition_json
// object shape (the editor's save payload) so start_step_id can be sent inside the definition.
function parseDefinitionObject(value) {
  if (value === undefined) return null;
  if (typeof value === 'string') {
    const parsed = parseJson(value, null);
    return isPlainObject(parsed) ? parsed : null;
  }
  return isPlainObject(value) ? value : null;
}

function definitionSourceFromBody(body) {
  const nested = parseDefinitionObject(body.definition ?? body.definition_json);
  if (nested) {
    const out = {};
    if (nested.steps !== undefined) out.steps = nested.steps;
    if (nested.edges !== undefined) out.edges = nested.edges;
    if (Object.prototype.hasOwnProperty.call(nested, 'start_step_id')) {
      out.start_step_id = nested.start_step_id;
    }
    return { nested, out };
  }
  return { nested: null, out: null };
}

// rawEntries come from normalizeDefinition().stepMetadata (only steps whose
// `metadata` key was present). null clears to {} on PATCH; on create it is invalid.
function normalizeStepMetadataEntries(rawEntries, { forCreate = false } = {}) {
  const entries = [];
  for (const item of rawEntries || []) {
    const label = `steps[${item.step_id}].metadata`;
    if (item.metadata === null) {
      if (forCreate) {
        throwMetadataError(metadataShapeError(null, { label }));
      } else {
        entries.push({ step_id: item.step_id, metadata: {} });
      }
      continue;
    }
    throwMetadataError(metadataShapeError(item.metadata, { label }));
    throwMetadataError(metadataSizeError(item.metadata, MAX_STEP_METADATA_BYTES, label));
    entries.push({ step_id: item.step_id, metadata: item.metadata });
  }
  return entries;
}

function assertTotalMetadataSize(flowMetadata, stepMetadataMap) {
  let total = metadataByteSize(flowMetadata);
  for (const value of Object.values(stepMetadataMap)) total += metadataByteSize(value);
  if (total > MAX_TOTAL_METADATA_BYTES) {
    throw new HttpError(
      413,
      `Total flow and step metadata exceeds ${MAX_TOTAL_METADATA_BYTES} bytes`,
      undefined,
      'metadata_too_large',
    );
  }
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

// Roster source for the informational agent_missing flag. Crew is not wired into tenon-api
// yet, so fall back to task owner handles (same fallback the M1 UI uses).
async function flowRoster(ws) {
  if (typeof ws.listCrewAgents === 'function') {
    const roster = await ws.listCrewAgents();
    if (Array.isArray(roster)) {
      return {
        source: 'crew',
        handles: roster.map((a) => a.agent_handle || a.handle || a.id).filter(Boolean),
      };
    }
  }
  const tasks = (await ws.listTasks({})) || [];
  const handles = [...new Set(tasks
    .map((t) => t.owner_agent)
    .filter((h) => typeof h === 'string' && h.trim()))];
  if (handles.length) return { source: 'task_roster', handles };
  return { source: 'unavailable', handles: [] };
}

function flowUrlFor(flow, ctx = {}) {
  const base = ctx.baseUrl ? String(ctx.baseUrl).replace(/\/+$/, '') : '';
  const slug = ctx.workspaceSlug;
  if (!base || !slug) return null;
  return `${base}/w/${encodeURIComponent(slug)}/flows/${encodeURIComponent(flow.id)}`;
}

function openRequestOut(task, now) {
  if (!task) return null;
  const nextCheck = task.next_check_at ?? null;
  return {
    task_id: task.id,
    title: task.title,
    state: task.state,
    created_at: task.created_at,
    next_check_at: nextCheck,
    overdue: Boolean(nextCheck && Date.parse(nextCheck) < Date.parse(now)),
  };
}

async function openRequestTasks(ws, flowId) {
  const rows = (await ws.listTasksByCreatedBy(`flow:${flowId}`)) || [];
  return rows
    .filter((t) => !TERMINAL_STATES.has(t.state))
    .sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0));
}

// Overdue action item lifecycle (PRD §5.6): one task + action item for the workspace owner
// once a schedule is more than 24h overdue; cleared (and its dedupe key released) when a
// report arrives or the flow no longer has an overdue active schedule.
async function syncFlowOverdue(ws, flow, ctx = {}) {
  const now = ctx.now || new Date().toISOString();
  const schedules = await ws.listFlowSchedules(flow.id);
  const executions = (await ws.listFlowExecutions(flow.id, { limit: 100000 })).rows;
  const nowMs = Date.parse(now);
  const key = flowOverdueDedupeKey(flow.id);
  const existing = typeof ws.getActionItemByDedupeKey === 'function'
    ? await ws.getActionItemByDedupeKey(key)
    : null;
  const due = deriveFlowOverdueActionDue(schedules, executions, nowMs);
  if (due) {
    if (existing) return null;
    const goal = flow.goal_id ? await ws.getGoalRow(flow.goal_id) : null;
    const usableGoal = goal && !goal.locked && goal.kind !== 'mode' ? goal.id : null;
    const overdue = deriveFlowOverdue(schedules, executions, nowMs);
    const url = flowUrlFor(flow, ctx);
    const links = url ? [{ label: 'Open flow', url }] : [];
    const taskId = newId('tsk');
    const itemId = newId('act');
    const runner = flow.runner_agent || 'the runner agent';
    try {
      await ws.createTaskWithActionItem({
        taskId,
        itemId,
        taskFields: {
          title: `Flow "${flow.name}" has not run`,
          outcome: `Flow "${flow.name}" was due at ${overdue.overdue_since} and no run has been reported. Ask ${runner} to run it or check the schedule.`,
          acceptance: 'A run is reported for the flow, or the schedule is updated.',
          project: `flow:${flowSlug(flow)}`,
          goal_id: usableGoal,
          owner_agent: null,
          priority: DEFAULT_PRIORITY,
          next_check_at: null,
          links: JSON.stringify(links),
          created_by: 'system:flows',
        },
        itemFields: {
          headline: `Flow "${flow.name}" is overdue`,
          question: `No run has been reported since ${overdue.overdue_since}. Ask ${runner} to run the flow or check the schedule.`,
          context: null,
          options: '[]',
          kind: 'info',
          recommendation: null,
          links: JSON.stringify(links),
          dedupeKey: key,
          source: 'flows',
        },
        actor: 'system:flows',
        now,
      });
    } catch (err) {
      // A concurrent sync may have won the dedupe race; the existing item is the one we want.
      if (!/dedupe/i.test(String(err && err.message))) throw err;
    }
    return taskId;
  }
  if (existing) {
    if (existing.status === 'open' || existing.status === 'deferred') {
      await ws.dropActionItem(existing.id, {
        reason: 'flow no longer overdue',
        actor: 'system:flows',
        now,
      });
    }
    if (typeof ws.releaseActionItemDedupeKey === 'function') {
      await ws.releaseActionItemDedupeKey(existing.id, `${key}#closed#${existing.id}`, { now });
    }
  }
  return null;
}

async function flowReadContext(ws, flow, { now, roster }) {
  const schedules = await ws.listFlowSchedules(flow.id);
  const executions = (await ws.listFlowExecutions(flow.id, { limit: 100000 })).rows;
  const openRequests = await openRequestTasks(ws, flow.id);
  const runningExecutions = [];
  for (const row of executions) {
    if (row.state !== 'running') continue;
    const detail = await ws.getFlowExecution(flow.id, row.id);
    const versionRow = await ws.getFlowVersion(flow.id, row.flow_version);
    const definition = versionRow ? parseDefinition(versionRow) : parseDefinition(flow);
    const stale = deriveExecutionStale(
      row, detail ? detail.steps : [], definition, Date.parse(now),
    );
    runningExecutions.push({ ...row, stale: stale.stale, stale_reason: stale.stale_reason });
  }
  const derived = deriveFlowState({
    now, flow, schedules, executions, runningExecutions, roster,
  });
  return { schedules, executions, openRequests, derived };
}

async function flowDetail(ws, flow, { now, roster } = {}) {
  const at = now || new Date().toISOString();
  const who = roster || await flowRoster(ws);
  const goalTitle = await goalTitleFor(ws, flow.goal_id);
  const versions = (await ws.listFlowVersions(flow.id)).map(versionOut);
  const stepMetadata = typeof ws.getFlowStepMetadata === 'function'
    ? await ws.getFlowStepMetadata(flow.id)
    : {};
  const ctx = await flowReadContext(ws, flow, { now: at, roster: who });
  // Layout (plan §8): detail only, pruned to the steps that still exist.
  const layout = pruneLayoutToSteps(
    parseLayoutValue(flow.layout ?? flow.layout_json),
    parseDefinition(flow),
  );
  return flowOut(flow, {
    goalTitle,
    stepMetadata,
    extras: {
      layout,
      versions,
      schedules: ctx.schedules.map(scheduleOut),
      last_execution: ctx.executions.length ? executionSummaryOut(ctx.executions[0]) : null,
      derived: ctx.derived,
      open_request: openRequestOut(ctx.openRequests[0], at),
    },
  });
}

async function flowListItem(ws, flow, { now, roster } = {}) {
  const at = now || new Date().toISOString();
  const who = roster || await flowRoster(ws);
  const goalTitle = await goalTitleFor(ws, flow.goal_id);
  const ctx = await flowReadContext(ws, flow, { now: at, roster: who });
  return flowOut(flow, {
    goalTitle,
    includeDefinition: false,
    extras: {
      schedules: ctx.schedules.map(scheduleOut),
      last_execution: ctx.executions.length ? executionSummaryOut(ctx.executions[0]) : null,
      derived: ctx.derived,
      open_request: openRequestOut(ctx.openRequests[0], at),
    },
  });
}

export async function handleListFlows(ws, ctx = {}) {
  const rawSince = ctx.url?.searchParams?.get('updated_since')
    ?? ctx.url?.searchParams?.get('updated_after')
    ?? null;
  if (rawSince !== null && rawSince !== '') {
    const cursor = parseFlowSyncSince(rawSince);
    if (!cursor) throw invalid('invalid_cursor', 'cursor is not valid');
    const rows = await ws.listFlowsUpdatedSince({ t: cursor.t, id: cursor.id, limit: 101 });
    const hasMore = rows.length > 100;
    const page = rows.slice(0, 100);
    const flows = [];
    for (const flow of page) {
      const schedules = await ws.listFlowSchedules(flow.id);
      const stepMetadata = typeof ws.getFlowStepMetadata === 'function'
        ? await ws.getFlowStepMetadata(flow.id)
        : {};
      flows.push(flowSyncOut(flow, { stepMetadata, schedules }));
    }
    return {
      flows,
      next_cursor: hasMore && page.length ? encodeFlowSyncCursor(page[page.length - 1]) : null,
    };
  }
  const now = ctx.now || new Date().toISOString();
  const roster = await flowRoster(ws);
  const rows = (await ws.listFlows()).filter((f) => !f.archived_at);
  const flows = [];
  for (const flow of rows) {
    await syncFlowOverdue(ws, flow, { ...ctx, now });
    flows.push(await flowListItem(ws, flow, { now, roster }));
  }
  return { flows };
}

export async function handleGetFlow(ws, id, ctx = {}) {
  const flow = await requireFlow(ws, id);
  const now = ctx.now || new Date().toISOString();
  await syncFlowOverdue(ws, flow, { ...ctx, now });
  const roster = await flowRoster(ws);
  return { flow: await flowDetail(ws, flow, { now, roster }) };
}

export async function handleCreateFlow(ws, body, { actor = 'api' } = {}) {
  if (!isPlainObject(body)) throw invalid('invalid_definition', 'Request body must be a JSON object');
  assertNoTopLevelStart(body);
  if (!nonEmptyString(body.name)) throw invalid('invalid_definition', 'name is required', { errors: ['name is required'] });
  if (!nonEmptyString(body.goal_id)) throw invalid('invalid_definition', 'goal_id is required', { errors: ['goal_id is required'] });
  const goal = await ws.getGoalRow(body.goal_id);
  if (!goal) throw invalid('unknown_goal', 'goal_id does not exist in this workspace', { goal_id: body.goal_id });
  const { nested, out: nestedOut } = definitionSourceFromBody(body);
  const hasNestedDefinition = nested !== null && (nested.steps !== undefined || nested.edges !== undefined
    || Object.prototype.hasOwnProperty.call(nested, 'start_step_id'));
  const rawSteps = hasNestedDefinition && nestedOut.steps !== undefined ? nestedOut.steps : body.steps;
  const rawEdges = hasNestedDefinition && nestedOut.edges !== undefined ? nestedOut.edges : body.edges;
  // Decision (Quinn, 2026-12-30 20:50 UTC, contract §8): creating a new flow may start
  // with an empty definition so the editor can open before the first step exists.
  // PATCH still requires a full, valid definition.
  const emptyCreate = Array.isArray(rawSteps) && rawSteps.length === 0
    && (rawEdges === undefined || rawEdges === null
      || (Array.isArray(rawEdges) && rawEdges.length === 0));
  let definition;
  let rawStepMetadata = [];
  if (emptyCreate) {
    definition = { steps: [], edges: [], start_step_id: null };
  } else {
    const defInput = { steps: rawSteps, edges: rawEdges ?? [] };
    if (hasNestedDefinition && Object.prototype.hasOwnProperty.call(nestedOut, 'start_step_id')) {
      defInput.start_step_id = nestedOut.start_step_id;
    }
    const normalized = normalizeDefinition(defInput);
    if (normalized.errors.length) {
      throw invalid('invalid_definition', 'Flow definition is invalid', { errors: normalized.errors });
    }
    definition = normalized.definition;
    rawStepMetadata = normalized.stepMetadata || [];
  }
  const flowMetadata = body.metadata === undefined ? {} : validateFlowMetadata(body.metadata);
  const stepMetadata = normalizeStepMetadataEntries(rawStepMetadata, { forCreate: true });
  const effectiveStepMetadata = {};
  for (const step of definition.steps || []) effectiveStepMetadata[step.id] = {};
  for (const entry of stepMetadata) effectiveStepMetadata[entry.step_id] = entry.metadata;
  assertTotalMetadataSize(flowMetadata, effectiveStepMetadata);
  let runnerAgent = body.runner_agent;
  if (runnerAgent === undefined || runnerAgent === null || runnerAgent === '') {
    if (definition.steps.length === 0) {
      throw invalid('invalid_definition', 'runner_agent is required for an empty flow', { errors: ['runner_agent is required'] });
    }
    const firstAgent = definition.steps.find((s) => s.kind !== 'user' && nonEmptyString(s.agent_handle));
    if (!firstAgent) {
      throw invalid('invalid_definition', 'runner_agent is required when the flow has no agent step', { errors: ['runner_agent is required'] });
    }
    runnerAgent = firstAgent.agent_handle;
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
    metadata: flowMetadata,
    stepMetadata,
    desired_schedule: desired.value,
    created_by: actor ?? null,
    now,
  });
  return { flow: await flowDetail(ws, flow) };
}

export async function handlePatchFlow(ws, id, body, ctx = {}) {
  if (!isPlainObject(body)) throw invalid('invalid_definition', 'Request body must be a JSON object');
  assertNoTopLevelStart(body);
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
  const { nested, out: nestedOut } = definitionSourceFromBody(body);
  const hasNestedDefinition = nested !== null && (nested.steps !== undefined || nested.edges !== undefined
    || Object.prototype.hasOwnProperty.call(nested, 'start_step_id'));
  let rawStepMetadata = [];
  if (hasNestedDefinition || body.steps !== undefined || body.edges !== undefined) {
    const currentDef = parseDefinition(current);
    const stepsInput = hasNestedDefinition && nestedOut.steps !== undefined
      ? nestedOut.steps
      : (body.steps !== undefined ? body.steps : currentDef.steps);
    const edgesInput = hasNestedDefinition && nestedOut.edges !== undefined
      ? nestedOut.edges
      : (body.edges !== undefined ? body.edges : (currentDef.edges || []));
    const defInput = { steps: stepsInput, edges: edgesInput };
    if (hasNestedDefinition && Object.prototype.hasOwnProperty.call(nestedOut, 'start_step_id')) {
      defInput.start_step_id = nestedOut.start_step_id;
    }
    const { definition, errors, stepMetadata } = normalizeDefinition(defInput);
    if (errors.length) throw invalid('invalid_definition', 'Flow definition is invalid', { errors });
    patch.definition = definition;
    rawStepMetadata = stepMetadata || [];
  }
  if (body.is_public !== undefined) {
    if (typeof body.is_public !== 'boolean') {
      throw new HttpError(400, 'is_public must be a boolean', undefined, 'is_public_invalid');
    }
    // Fail closed (Cipher F1/F2): an unresolved role is not an owner.
    const role = ctx.callerRole ? String(ctx.callerRole).toLowerCase() : null;
    if (!role || !['owner', 'admin'].includes(role)) {
      throw new HttpError(403, 'Only workspace owners or admins can change public visibility', undefined, 'forbidden');
    }
    patch.is_public = body.is_public;
    if (body.is_public) {
      patch.published_at = current.is_public ? (current.published_at ?? null) : new Date().toISOString();
    } else {
      patch.published_at = null;
    }
  }
  if (body.metadata !== undefined) {
    patch.metadata = body.metadata === null ? {} : validateFlowMetadata(body.metadata);
  }
  if (body.layout !== undefined) {
    // null clears to {}; anything that is not a plain object is 400 layout_invalid;
    // bad entries are dropped (PATCH still succeeds), unknown step ids are dropped.
    if (body.layout === null) {
      patch.layout = {};
    } else {
      const shapeErr = layoutShapeError(body.layout);
      if (shapeErr) throw new HttpError(shapeErr.status, shapeErr.message, undefined, shapeErr.code);
      patch.layout = normalizeLayoutEntries(body.layout);
    }
  }
  if (body.desired_schedule !== undefined) {
    const desired = normalizeDesiredSchedule(body.desired_schedule);
    if (desired.errors.length) throw invalid('invalid_schedule', 'desired_schedule is invalid', { errors: desired.errors });
    patch.desired_schedule = desired.value;
  }
  if (rawStepMetadata.length || patch.definition !== undefined || patch.metadata !== undefined
      || patch.layout !== undefined) {
    const stepMetadata = normalizeStepMetadataEntries(rawStepMetadata);
    const stored = typeof ws.getFlowStepMetadata === 'function'
      ? await ws.getFlowStepMetadata(id)
      : {};
    const effectiveDefinition = patch.definition ?? parseDefinition(current);
    const effectiveStepMetadata = { ...stored };
    for (const step of effectiveDefinition.steps || []) {
      if (!Object.prototype.hasOwnProperty.call(effectiveStepMetadata, step.id)) {
        effectiveStepMetadata[step.id] = {};
      }
    }
    for (const entry of stepMetadata) effectiveStepMetadata[entry.step_id] = entry.metadata;
    const effectiveFlowMetadata = patch.metadata !== undefined
      ? patch.metadata
      : parseMetadataValue(current.metadata ?? current.metadata_json);
    assertTotalMetadataSize(effectiveFlowMetadata, effectiveStepMetadata);
    patch.stepMetadata = stepMetadata;
    if (patch.layout !== undefined) {
      patch.layout = pruneLayoutToSteps(patch.layout, effectiveDefinition);
      const sizeErr = layoutSizeError(patch.layout);
      if (sizeErr) throw new HttpError(sizeErr.status, sizeErr.message, undefined, sizeErr.code);
    }
  }
  patch.now = new Date().toISOString();
  const updated = await ws.patchFlow(id, patch);
  if (!updated) throw new HttpError(404, 'Flow not found', undefined, 'not_found');
  return { flow: await flowDetail(ws, updated) };
}

export async function handleArchiveFlow(ws, id, ctx = {}) {
  const now = ctx.now || new Date().toISOString();
  const result = await ws.archiveFlow(id, { now });
  if (!result) throw new HttpError(404, 'Flow not found', undefined, 'not_found');
  // Archiving revokes schedules, so any open overdue action item is cleared here.
  await syncFlowOverdue(ws, result.flow, { ...ctx, now });
  const goalTitle = await goalTitleFor(ws, result.flow.goal_id);
  const stepMetadata = typeof ws.getFlowStepMetadata === 'function'
    ? await ws.getFlowStepMetadata(result.flow.id)
    : {};
  return {
    flow: flowOut(result.flow, { goalTitle, stepMetadata }),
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
  const nowMs = Date.parse(new Date().toISOString());
  const executions = [];
  for (const row of rows) {
    const detail = await ws.getFlowExecution(flow.id, row.id);
    const steps = detail ? detail.steps : [];
    const versionRow = await ws.getFlowVersion(flow.id, row.flow_version);
    const definition = versionRow ? parseDefinition(versionRow) : parseDefinition(flow);
    const stale = deriveExecutionStale(row, steps, definition, nowMs);
    executions.push({
      ...executionOut(row, {
        inconsistent: executionInconsistent(row, steps),
        stale: stale.stale,
        staleReason: stale.stale_reason,
      }),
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
  const stale = deriveExecutionStale(execution, steps, definition, Date.parse(new Date().toISOString()));
  return {
    execution: executionOut(execution, {
      inconsistent: executionInconsistent(execution, steps),
      stale: stale.stale,
      staleReason: stale.stale_reason,
    }),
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
  const now = new Date().toISOString();
  const result = await ws.patchFlowSchedule(flow.id, scheduleId, patch, { now });
  if (!result) throw new HttpError(404, 'Schedule not found', undefined, 'not_found');
  await syncFlowOverdue(ws, flow, { now });
  return { schedule: scheduleOut(result.schedule) };
}

export async function handleDeleteFlowSchedule(ws, id, scheduleId) {
  const flow = await requireFlow(ws, id);
  const now = new Date().toISOString();
  const result = await ws.revokeFlowSchedule(flow.id, scheduleId, {
    reason: 'agent_revoked',
    now,
  });
  if (!result) throw new HttpError(404, 'Schedule not found', undefined, 'not_found');
  await syncFlowOverdue(ws, flow, { now });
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
    if (raw.delivered_at !== undefined && raw.delivered_at !== null && !isIsoTimestamp(raw.delivered_at)) {
      stepErrors.push(`steps[${i}].delivered_at must be an ISO timestamp or null`);
    }
    if (raw.delivery_ref !== undefined && raw.delivery_ref !== null && typeof raw.delivery_ref !== 'string') {
      stepErrors.push(`steps[${i}].delivery_ref must be a string or null`);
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
      delivered_at: raw.delivered_at ?? null,
      delivery_ref: raw.delivery_ref ?? null,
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
  // A report clears any overdue escalation for this flow (PRD §5.6).
  await syncFlowOverdue(ws, flow, { now });
  const stale = deriveExecutionStale(execution, result.steps, pinnedDef, Date.parse(now));
  return {
    applied: result.applied,
    execution: {
      ...executionOut(execution, {
        inconsistent: executionInconsistent(execution, result.steps),
        stale: stale.stale,
        staleReason: stale.stale_reason,
      }),
      steps: ordered.map(stepOut),
    },
  };
}

// Serializes request creation per flow in this process so two tabs cannot both pass the
// open-request check. The open-request check itself is server-side (tasks with
// created_by flow:{id} that are not done/dropped).
const flowRequestChains = new Map();
async function withFlowRequestLock(flowId, fn) {
  const prev = flowRequestChains.get(flowId) || Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.catch(() => {});
  flowRequestChains.set(flowId, tail);
  try {
    return await run;
  } finally {
    if (flowRequestChains.get(flowId) === tail) flowRequestChains.delete(flowId);
  }
}

async function createFlowRequestTask(ws, flow, {
  kind, execution = null, now, ctx = {},
}) {
  const taskId = newId('tsk');
  const definition = parseDefinition(flow);
  const url = flowUrlFor(flow, ctx);
  const links = url ? [{ label: 'Open flow', url }] : [];
  const createdBy = `flow:${flow.id}`;
  const common = {
    state: 'scheduled',
    project: `flow:${flowSlug(flow)}`,
    goal_id: flow.goal_id,
    parent_id: null,
    goal_id_provided: true,
    project_provided: true,
    owner_agent: flow.runner_agent,
    priority: DEFAULT_PRIORITY,
    next_check_at: now,
    condition: null,
    timeout_at: null,
    needs_by: null,
    links: JSON.stringify(links),
    last_checked_at: null,
    created_by: createdBy,
  };
  let fields;
  if (kind === 'run') {
    const stepNames = (definition.steps || [])
      .map((s) => s.name || s.agent_handle || s.id);
    fields = {
      ...common,
      title: `Run flow "${flow.name}" now`,
      outcome: `Run flow ${flow.name} (version ${flow.version}) now. Steps: ${stepNames.join(' -> ')}. Report the execution to Tenon at PUT /api/flows/${flow.id}/executions/{agent_execution_id} with trigger=manual and request_task_id=${taskId}.`,
      acceptance: 'The execution is reported; every step has an output or an error.',
    };
  } else {
    fields = {
      ...common,
      title: `Stop flow "${flow.name}" run ${execution.id}`,
      outcome: `Stop flow ${flow.name} run ${execution.id} (agent execution id ${execution.agent_execution_id}). Report the run as cancelled to Tenon at PUT /api/flows/${flow.id}/executions/${execution.agent_execution_id}.`,
      acceptance: 'The run is reported cancelled, done, or failed; the run record reflects the agent\'s report.',
    };
  }
  const task = await ws.createTask({
    id: taskId,
    fields,
    actor: createdBy,
    now,
  });
  return task;
}

async function runningExecutionsFor(ws, flowId) {
  const rows = (await ws.listFlowExecutions(flowId, { limit: 100000 })).rows;
  return rows
    .filter((e) => e.state === 'running')
    .sort((a, b) => {
      if (a.received_at !== b.received_at) return a.received_at < b.received_at ? 1 : -1;
      return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
    });
}

export async function handleCreateFlowRequest(ws, id, body, ctx = {}) {
  if (!isPlainObject(body)) throw invalid('invalid_request', 'Request body must be a JSON object');
  const kind = body.kind;
  if (kind !== 'run' && kind !== 'stop') {
    throw invalid('invalid_request', 'kind must be "run" or "stop"', {
      errors: ['kind must be "run" or "stop"'],
    });
  }
  if (kind === 'run' && body.execution_id !== undefined && body.execution_id !== null) {
    throw invalid('invalid_request', 'execution_id is only valid for kind "stop"', {
      errors: ['execution_id is only valid for kind "stop"'],
    });
  }
  if (kind === 'stop' && body.execution_id !== undefined && body.execution_id !== null
      && !nonEmptyString(body.execution_id)) {
    throw invalid('invalid_request', 'execution_id must be a non-empty string', {
      errors: ['execution_id must be a non-empty string'],
    });
  }
  return withFlowRequestLock(id, async () => {
    const flow = await requireFlow(ws, id, { allowArchived: false });
    const now = ctx.now || new Date().toISOString();
    const open = await openRequestTasks(ws, flow.id);
    if (open.length) {
      throw new HttpError(409, 'An open request task already exists for this flow', {
        task_id: open[0].id,
        task_title: open[0].title,
      }, 'request_open');
    }
    if (kind === 'run') {
      const definition = parseDefinition(flow);
      if (!Array.isArray(definition.steps) || definition.steps.length === 0) {
        throw invalid('invalid_request', 'flow has no steps to run', {
          errors: ['flow has no steps'],
        });
      }
      const running = await runningExecutionsFor(ws, flow.id);
      if (running.length) {
        throw new HttpError(409, 'A reported run is still running', {
          execution_id: running[0].id,
        }, 'run_active');
      }
      const task = await createFlowRequestTask(ws, flow, { kind, now, ctx });
      return {
        status: 201,
        payload: {
          request: {
            kind,
            flow_id: flow.id,
            task_id: task.id,
            task: taskOut(task),
            execution_id: null,
            cancel_requested_at: null,
            created_at: now,
          },
        },
      };
    }
    // stop
    let execution;
    if (body.execution_id !== undefined && body.execution_id !== null) {
      const detail = await ws.getFlowExecution(flow.id, body.execution_id);
      if (!detail) throw new HttpError(404, 'Execution not found', undefined, 'not_found');
      execution = detail.execution;
      if (execution.state !== 'running') {
        throw new HttpError(409, 'The run is not running', {
          execution_id: execution.id,
          state: execution.state,
        }, 'run_not_active');
      }
    } else {
      const running = await runningExecutionsFor(ws, flow.id);
      if (!running.length) {
        throw new HttpError(409, 'No running run to stop', {}, 'run_not_active');
      }
      execution = running[0];
    }
    const updated = await ws.requestFlowExecutionCancel(flow.id, execution.id, { now });
    if (!updated) throw new HttpError(404, 'Execution not found', undefined, 'not_found');
    const task = await createFlowRequestTask(ws, flow, { kind, execution: updated, now, ctx });
    return {
      status: 201,
      payload: {
        request: {
          kind,
          flow_id: flow.id,
          task_id: task.id,
          task: taskOut(task),
          execution_id: updated.id,
          cancel_requested_at: updated.cancel_requested_at,
          created_at: now,
        },
      },
    };
  });
}

// POST /api/flows/import (Flows showcase spec §3). Copies the public definition and
// flow metadata into the caller's workspace as a new private flow; never copies
// layout, schedules, executions, keys, versions or the source goal, and never writes
// to the source workspace.
export async function handleImportFlow(ws, body, ctx = {}) {
  if (!isPlainObject(body)) throw invalid('invalid_definition', 'Request body must be a JSON object');
  const idempotencyKey = nonEmptyString(ctx.idempotencyKey) ? ctx.idempotencyKey.trim() : '';
  if (!idempotencyKey) {
    throw new HttpError(400, 'Idempotency-Key header is required', undefined, 'idempotency_key_required');
  }
  if (!nonEmptyString(body.public_flow_id)) {
    throw invalid('invalid_definition', 'public_flow_id is required', { errors: ['public_flow_id is required'] });
  }
  if (!nonEmptyString(body.goal_id)) {
    throw invalid('invalid_definition', 'goal_id is required', { errors: ['goal_id is required'] });
  }
  const workspace = ctx.workspace || null;
  if (body.workspace_id !== undefined && body.workspace_id !== null && body.workspace_id !== '') {
    const requested = String(body.workspace_id);
    if (!workspace || (requested !== workspace.id && requested !== workspace.slug)) {
      throw new HttpError(404, 'Workspace not found', undefined, 'not_found');
    }
  }
  // Fail closed (Cipher F1/F2): an unresolved role is not an owner.
  const role = ctx.callerRole ? String(ctx.callerRole).toLowerCase() : null;
  if (!role || !['owner', 'admin'].includes(role)) {
    throw new HttpError(403, 'Only workspace owners or admins can import flows', undefined, 'forbidden');
  }
  if (typeof ws.getFlowImportKey === 'function') {
    const existingId = await ws.getFlowImportKey(idempotencyKey);
    if (existingId) {
      const existing = await ws.getFlowRow(existingId);
      if (existing) {
        return { status: 200, payload: { flow: await flowDetail(ws, existing), replayed: true } };
      }
    }
  }
  const goal = await ws.getGoalRow(body.goal_id);
  if (!goal) throw invalid('unknown_goal', 'goal_id does not exist in this workspace', { goal_id: body.goal_id });
  const store = ctx.store;
  if (!store || typeof store.getPublicFlowById !== 'function') {
    throw new HttpError(500, 'Flow import is unavailable', undefined, 'import_unavailable');
  }
  const source = await store.getPublicFlowById(body.public_flow_id.trim());
  if (!source || !source.flow || !source.flow.is_public || source.flow.archived_at) {
    throw new HttpError(404, 'Flow not found', undefined, 'not_found');
  }
  const sourceDef = parseDefinition(source.flow);
  const startInfo = definitionStartInfo(sourceDef);
  const copyDef = {
    steps: (sourceDef.steps || []).map((s) => ({
      ...JSON.parse(JSON.stringify(s)),
      kind: s.kind === 'user' ? 'user' : 'agent',
    })),
    edges: (sourceDef.edges || []).map((e) => ({ from_step_id: e.from_step_id, to_step_id: e.to_step_id })),
    start_step_id: startInfo.start_step_id,
  };
  const sourceWs = store.forWorkspace(source.flow.workspace_id);
  const sourceStepMetadata = typeof sourceWs.getFlowStepMetadata === 'function'
    ? await sourceWs.getFlowStepMetadata(source.flow.id)
    : {};
  const stepIds = new Set(copyDef.steps.map((s) => s.id));
  const stepMetadata = [];
  for (const [stepId, metadata] of Object.entries(sourceStepMetadata || {})) {
    if (stepIds.has(stepId)) {
      stepMetadata.push({ step_id: stepId, metadata: parseMetadataValue(metadata) });
    }
  }
  for (const step of sourceDef.steps || []) {
    if (isPlainObject(step.metadata)
        && !Object.prototype.hasOwnProperty.call(sourceStepMetadata, step.id)) {
      stepMetadata.push({ step_id: step.id, metadata: parseMetadataValue(step.metadata) });
    }
  }
  const firstAgent = copyDef.steps.find((s) => s.kind !== 'user' && nonEmptyString(s.agent_handle));
  if (!firstAgent) {
    throw invalid('invalid_definition', 'Flow has no agent step to run', { errors: ['runner_agent is required'] });
  }
  const flowMetadata = parseMetadataValue(source.flow.metadata ?? source.flow.metadata_json);
  const id = newId('flw');
  const now = new Date().toISOString();
  const created = await ws.createFlow({
    id,
    name: source.flow.name,
    goal_id: body.goal_id,
    description: source.flow.description ?? null,
    runner_agent: firstAgent.agent_handle,
    definition: copyDef,
    metadata: flowMetadata,
    stepMetadata,
    desired_schedule: null,
    is_public: false,
    published_at: null,
    created_by: ctx.importer || ctx.actor || 'api',
    now,
  });
  if (typeof ws.setFlowImportKey === 'function') {
    await ws.setFlowImportKey(idempotencyKey, created.id, { now });
  }
  return { status: 201, payload: { flow: await flowDetail(ws, created), replayed: false } };
}
