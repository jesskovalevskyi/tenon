// Data adapter for the Flows UI routes.
//
// Bob owns the flow store and /api/flows. Hosted UI routes are Kit's (contract §0:
// "Session endpoints for the UI use the existing workspace session and are not
// part of this file"). This adapter calls the real store methods directly:
//   listFlows(), getFlowRow(id), createFlow(input), patchFlow(id, patch),
//   archiveFlow(id), listFlowSchedules(flowId), listFlowExecutions(flowId, {limit}).
// M2 adds requests and the requested schedule. It prefers the M2 store/API
// methods when present (listFlowRequests / createFlowRequest / requestFlowCancel)
// and falls back to the PRD §5.4 request task so the UI works before the M2 API
// is merged. There is no in-memory flow fallback.

import crypto from 'node:crypto';
import { HttpError, newId } from './core.mjs';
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
  const steps = def.steps.map((s) => ({
    id: s.id || newIdLocal('stp'),
    name: String(s.name || '').trim() || s.agent_handle,
    agent_handle: String(s.agent_handle || '').trim(),
    prompt: String(s.prompt || ''),
    timeout_hours: Number.isFinite(Number(s.timeout_hours)) && Number(s.timeout_hours) > 0 ? Number(s.timeout_hours) : 24,
  }));
  const edges = def.edges.map((e) => ({ from_step_id: e.from_step_id, to_step_id: e.to_step_id }));
  return { steps, edges };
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
    const rows = await ws.listFlows();
    const needsTasks = typeof ws.listFlowRequests !== 'function' && typeof ws.listTasks === 'function';
    const tasks = needsTasks ? await ws.listTasks({}) : null;
    const out = [];
    for (const row of rows || []) {
      if (row.archived_at) continue;
      out.push(await enrich(row, { tasks }));
    }
    return out;
  }

  async function getFlow(id) {
    return enrich(await ws.getFlowRow(id));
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

  async function createRequest(flow, kind, { actor = 'ui', flowUrl = '', executionId = null, now = new Date().toISOString() } = {}) {
    const tasks = typeof ws.listTasks === 'function' ? await ws.listTasks({}) : [];
    const requests = await requestsFor(flow, tasks);
    const open = requests.find((r) => r.status === 'open') || null;
    const running = flow.last_execution && flow.last_execution.state === 'running' ? flow.last_execution : null;

    if (kind === 'run') {
      if (open) throw new HttpError(409, 'A request is already open for this flow', { request: open }, 'request_open');
      const def = normalizeDefinition(flow);
      if (!def.steps.length) throw new HttpError(422, 'Add at least one step before asking the agent to run', undefined, 'empty_flow');
      if (running) throw new HttpError(409, 'A run is already in progress', undefined, 'run_running');
    } else if (kind === 'stop') {
      if (!running) throw new HttpError(409, 'No running run to stop', undefined, 'no_running_run');
      if (open && open.kind === 'stop') throw new HttpError(409, 'A stop request is already open', { request: open }, 'stop_requested');
      if (executionId && running.id && executionId !== running.id) {
        throw new HttpError(409, 'That run is no longer the running run', undefined, 'run_changed');
      }
    } else {
      throw new HttpError(422, 'kind must be run or stop', undefined, 'invalid_request');
    }

    // Prefer Bob's M2 store/API method when it is present.
    if (typeof ws.createFlowRequest === 'function') {
      const result = await ws.createFlowRequest(flow.id, {
        kind,
        execution_id: executionId || (kind === 'stop' ? running?.id : null),
        actor,
        flow_url: flowUrl,
        now,
      });
      const req = result?.request || result;
      return normalizeRequests({ requests: [req] })[0] || req;
    }

    if (kind === 'stop') {
      const execId = executionId || running?.id;
      if (execId && typeof ws.requestFlowCancel === 'function') {
        await ws.requestFlowCancel(flow.id, execId, { now });
      } else if (execId && typeof ws.patchFlowExecution === 'function') {
        await ws.patchFlowExecution(flow.id, execId, { cancel_requested_at: now }, { now });
      }
    }

    if (typeof ws.createTask !== 'function') {
      throw new HttpError(500, 'Request tasks are not available', undefined, 'request_unavailable');
    }

    // Fallback (PRD §5.4): one request task for the runner agent.
    const runner = flow.runner_agent || '';
    const taskId = newId('tsk');
    const def = normalizeDefinition(flow);
    let title;
    let outcome;
    if (kind === 'run') {
      title = `Run flow "${flow.name}" now`;
      const stepsText = def.steps.map((s, i) => `${i + 1}. ${s.name || s.agent_handle}: ${s.prompt}`).join(' | ');
      outcome = `Run flow ${flow.name} (version ${flow.version || 1}) now. Steps: ${stepsText}. Report the execution to Tenon at PUT /api/flows/${flow.id}/executions/{agent_execution_id} with trigger=manual and request_task_id=${taskId}.`;
    } else {
      title = `Stop flow "${flow.name}" run ${running?.id || ''}`.trim();
      outcome = `Stop flow ${flow.name} run ${running?.id || ''}. Report the execution as cancelled to Tenon at PUT /api/flows/${flow.id}/executions/${running?.agent_execution_id || '{agent_execution_id}'} with trigger=manual and request_task_id=${taskId}.`;
    }
    const acceptance = 'The execution is reported; every step has an output or an error.';
    const links = flowUrl ? [flowUrl] : [];
    await ws.createTask({
      id: taskId,
      fields: {
        title,
        outcome,
        acceptance,
        state: 'scheduled',
        project: `flow:${flow.id}`,
        goal_id: flow.goal_id,
        goal_id_provided: true,
        project_provided: true,
        owner_agent: runner,
        priority: flow.priority || 'medium',
        next_check_at: now,
        condition: null,
        timeout_at: null,
        needs_by: null,
        links: JSON.stringify(links),
        last_checked_at: null,
        created_by: `flow:${flow.id}`,
      },
      actor: actor || 'ui',
      now,
    });
    return normalizeRequests({
      requests: [{
        id: taskId,
        kind,
        status: 'open',
        task_id: taskId,
        task_title: title,
        task_state: 'scheduled',
        requested_at: now,
        created_at: now,
        next_check_at: now,
      }],
    })[0];
  }

  async function archiveFlow(id) {
    const result = await ws.archiveFlow(id);
    return result?.flow ?? result ?? null;
  }

  return { listFlows, getFlow, createFlow, updateFlow, archiveFlow, saveDesiredSchedule, createRequest, requestsFor };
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
