// Data adapter for the Flows UI routes.
//
// Bob owns the flow store and /api/flows. Hosted UI routes are Kit's (contract §0:
// "Session endpoints for the UI use the existing workspace session and are not
// part of this file"). This adapter calls the real store methods directly:
//   listFlows(), getFlowRow(id), createFlow(input), patchFlow(id, patch),
//   archiveFlow(id), listFlowSchedules(flowId), listFlowExecutions(flowId, {limit}).
// M2 adds requests and the requested schedule. Request creation goes through
// Bob's API handler (handleCreateFlowRequest) so the UI creates the exact same
// PRD §5.4 task, error codes and cancel flag as POST /api/flows/:id/requests.

import crypto from 'node:crypto';
import { HttpError } from './core.mjs';
import {
  handleCreateFlowRequest,
  handleGetFlow,
  handleGetFlowExecution,
  handleListFlowExecutions,
  handleListFlows,
} from './flows.mjs';
import { normalizeDefinition, normalizeRequests, validateFlow } from './flows-ui.mjs';

function newIdLocal(prefix) {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
}

function normalizeFlow(row) {
  if (!row) return null;
  const def = normalizeDefinition({ definition: row.definition ?? row.definition_json });
  const flow = {
    ...row,
    definition: def,
    definition_json: def,
    step_count: def.steps.length,
  };
  if (!Array.isArray(flow.schedules)) flow.schedules = [];
  if (!flow.last_execution) flow.last_execution = null;
  return flow;
}

function validateInput(input, { requireGoal = true, partial = false } = {}) {
  const errors = {};
  if (!partial || input.name !== undefined) {
    if (!String(input.name || '').trim()) errors.name = 'Name is required.';
  }
  if (requireGoal && (!partial || input.goal_id !== undefined)) {
    if (!String(input.goal_id || '').trim()) errors.goal_id = 'Choose a goal.';
  }
  if (!partial && !String(input.runner_agent || '').trim()) {
    errors.runner_agent = 'Choose a runner agent.';
  }
  if (input.description !== undefined && input.description !== null && String(input.description).length > 2000) {
    errors.description = 'Description is too long.';
  }
  return errors;
}

function normalizeStepsForSave(input) {
  const def = normalizeDefinition({ definition: input.definition_json ?? input.definition ?? input });
  const steps = def.steps.map((s) => {
    const id = s.id || newIdLocal('stp');
    if (s.kind === 'user') {
      // User step shape is { id, kind: "user", name } (showcase spec §2).
      return { id, kind: 'user', name: String(s.name || '').trim() || id };
    }
    const step = {
      id,
      name: String(s.name || '').trim() || s.agent_handle,
      agent_handle: String(s.agent_handle || '').trim(),
      prompt: String(s.prompt || ''),
      timeout_hours: Number.isFinite(Number(s.timeout_hours)) && Number(s.timeout_hours) > 0 ? Number(s.timeout_hours) : 24,
    };
    if (s.kind === 'agent') step.kind = 'agent';
    return step;
  });
  const edges = def.edges.map((e) => ({ from_step_id: e.from_step_id, to_step_id: e.to_step_id }));
  const out = { steps, edges, start_step_id: def.start_step_id ?? null };
  return out;
}

function taskRequestKind(title) {
  const t = String(title || '');
  if (/^Run flow ".*" now$/.test(t)) return 'run';
  if (/^Stop flow ".*" run /.test(t)) return 'stop';
  return null;
}

export function flowsAdapter(ws) {
  async function requestsFor(flow, tasks = null) {
    if (typeof ws.listFlowRequests === 'function') {
      try {
        const rows = await ws.listFlowRequests(flow.id);
        const list = Array.isArray(rows) ? rows : (rows?.requests || []);
        if (Array.isArray(list)) return normalizeRequests({ requests: list });
      } catch { /* fall through to task derivation */ }
    }
    if (Array.isArray(flow.requests) && flow.requests.length) return normalizeRequests(flow);
    const allTasks = tasks || (typeof ws.listTasks === 'function' ? await ws.listTasks({}) : []);
    const list = [];
    for (const task of allTasks || []) {
      if (task.created_by !== `flow:${flow.id}`) continue;
      const kind = taskRequestKind(task.title);
      if (!kind) continue;
      const terminal = task.state === 'done' || task.state === 'dropped';
      list.push({
        id: task.id,
        kind,
        status: terminal ? 'done' : 'open',
        task_id: task.id,
        task_title: task.title,
        task_state: task.state,
        created_at: task.created_at,
        requested_at: task.created_at,
        next_check_at: task.next_check_at || null,
      });
    }
    return normalizeRequests({ requests: list });
  }

  async function enrich(row, { tasks = null } = {}) {
    const flow = normalizeFlow(row);
    if (!flow) return null;
    flow.schedules = await ws.listFlowSchedules(flow.id);
    const page = await ws.listFlowExecutions(flow.id, { limit: 1 });
    const rows = Array.isArray(page) ? page : (page?.rows || page?.executions || []);
    flow.last_execution = rows[0] || null;
    flow.requests = await requestsFor(flow, tasks);
    flow.open_request = flow.requests.find((r) => r.status === 'open') || null;
    flow.latest_request = flow.requests[0] || null;
    return flow;
  }

  async function listFlows() {
    const storeRows = await ws.listFlows();
    const defs = new Map();
    for (const row of storeRows || []) {
      defs.set(row.id, normalizeDefinition({ definition: row.definition ?? row.definition_json }));
    }
    const { flows } = await handleListFlows(ws);
    const needsTasks = typeof ws.listFlowRequests !== 'function' && typeof ws.listTasks === 'function';
    const tasks = needsTasks ? await ws.listTasks({}) : null;
    const out = [];
    for (const item of flows || []) {
      if (item.archived_at) continue;
      const flow = normalizeFlow({ ...item, definition: defs.get(item.id) || item.definition || { steps: [], edges: [] } });
      flow.schedules = Array.isArray(item.schedules) ? item.schedules : [];
      flow.last_execution = item.last_execution || null;
      flow.derived = item.derived || {};
      flow.requests = await requestsFor(flow, tasks);
      flow.open_request = flow.requests.find((r) => r.status === 'open') || item.open_request || null;
      flow.latest_request = flow.requests[0] || null;
      out.push(flow);
    }
    return out;
  }

  async function getFlow(id) {
    const row = await ws.getFlowRow(id);
    if (!row) return null;
    const { flow: item } = await handleGetFlow(ws, id);
    const flow = normalizeFlow(item);
    flow.schedules = Array.isArray(item.schedules) ? item.schedules : [];
    flow.last_execution = item.last_execution || null;
    flow.derived = item.derived || {};
    flow.requests = await requestsFor(flow);
    flow.open_request = flow.requests.find((r) => r.status === 'open') || item.open_request || null;
    flow.latest_request = flow.requests[0] || null;
    return flow;
  }

  async function listExecutions(id, { limit = 30, cursor = null } = {}) {
    const u = new URL('http://local/flows/x/executions');
    u.searchParams.set('limit', String(limit));
    if (cursor) u.searchParams.set('cursor', cursor);
    return handleListFlowExecutions(ws, id, u);
  }

  async function getExecution(id, executionId) {
    return handleGetFlowExecution(ws, id, executionId);
  }

  async function createFlow(input) {
    const now = new Date().toISOString();
    const definition = normalizeStepsForSave(input);
    const runner = String(input.runner_agent || '').trim() || definition.steps[0]?.agent_handle || '';
    const row = await ws.createFlow({
      id: newIdLocal('flw'),
      name: String(input.name || '').trim(),
      goal_id: input.goal_id || null,
      description: input.description || null,
      runner_agent: runner,
      definition,
      desired_schedule: input.desired_schedule ?? null,
      created_by: input.created_by || 'ui',
      now,
    });
    return normalizeFlow(row);
  }

  async function updateFlow(id, patch) {
    const definition = normalizeStepsForSave(patch);
    const row = await ws.patchFlow(id, {
      name: patch.name,
      goal_id: patch.goal_id,
      description: patch.description,
      runner_agent: patch.runner_agent,
      definition,
    });
    return normalizeFlow(row);
  }

  async function saveDesiredSchedule(id, desired) {
    const row = await ws.patchFlow(id, {
      desired_schedule: desired,
      now: new Date().toISOString(),
    });
    return normalizeFlow(row);
  }

  async function createRequest(flow, kind, {
    actor = 'ui', flowUrl = '', executionId = null, now = new Date().toISOString(),
    baseUrl = null, workspaceSlug = null,
  } = {}) {
    const body = { kind };
    if (kind === 'stop' && executionId) body.execution_id = executionId;
    const result = await handleCreateFlowRequest(ws, flow.id, body, {
      now,
      baseUrl,
      workspaceSlug,
    });
    const req = result?.payload?.request || result?.request;
    if (!req) throw new HttpError(500, 'Could not create the request', undefined, 'request_failed');
    const task = req.task || {};
    return normalizeRequests({
      requests: [{
        id: req.task_id || req.id,
        kind: req.kind || kind,
        status: 'open',
        task_id: req.task_id || req.id,
        task_title: task.title || null,
        task_state: task.state || null,
        requested_at: req.created_at || now,
        created_at: req.created_at || now,
        next_check_at: task.next_check_at || null,
        execution_id: req.execution_id || null,
        cancel_requested_at: req.cancel_requested_at || null,
      }],
    })[0];
  }

  async function archiveFlow(id) {
    const result = await ws.archiveFlow(id);
    return result?.flow ?? result ?? null;
  }

  return {
    listFlows, getFlow, createFlow, updateFlow, archiveFlow, saveDesiredSchedule,
    createRequest, requestsFor, listExecutions, getExecution,
  };
}

export function flowsFormErrors(input, opts = {}) {
  return validateInput(input, opts);
}

export function flowsDefinitionErrors(flow) {
  return validateFlow(flow, { requireGoal: true });
}

export async function flowsAgentsFor(ws) {
  // Crew roster is not wired into tenon-api in M1. Fall back to distinct
  // owner_agent values already used in tasks (PRD §4) and flag the fallback.
  if (typeof ws.listCrewAgents === 'function') {
    const roster = await ws.listCrewAgents();
    if (Array.isArray(roster) && roster.length) {
      return {
        crewFallback: false,
        agents: roster.map((a) => ({
          agent_handle: a.agent_handle || a.handle || a.id,
          display_name: a.display_name || a.name || a.agent_handle || a.handle || a.id,
          role: a.role || a.role_key || '',
          title: a.title || '',
          team: a.team || '',
          connected: a.connected === true ? true : a.connected === false ? false : null,
        })),
      };
    }
  }
  const tasks = typeof ws.listTasks === 'function' ? await ws.listTasks({}) : [];
  const seen = new Map();
  for (const task of tasks || []) {
    const handle = String(task.owner_agent || '').trim();
    if (!handle || seen.has(handle)) continue;
    seen.set(handle, {
      agent_handle: handle,
      display_name: handle,
      role: '',
      title: '',
      team: 'Agents from tasks',
      connected: null,
    });
  }
  const agents = [...seen.values()].sort((a, b) => a.display_name.localeCompare(b.display_name));
  return { crewFallback: agents.length > 0, agents };
}
