// Data adapter for the Flows M1 UI routes.
//
// Bob owns the flow store and /api/flows. Hosted UI routes are ours (contract §0:
// "Session endpoints for the UI use the existing workspace session and are not
// part of this file (Kit wires UI routes)"). When the store exposes flow methods
// we use them; until that branch is merged we keep a process-local fallback so
// the UI routes and tests are exercisable on their own. The fallback stores only
// the PRD §5.2 fields and never serves /api/flows.

import crypto from 'node:crypto';
import { normalizeDefinition, validateFlow } from './flows-ui.mjs';

const fallbacks = new WeakMap();

function newId(prefix) {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
}

function parseJsonMaybe(value, fallback) {
  if (value === null || value === undefined) return fallback;
  if (typeof value === 'object') return value;
  try { return JSON.parse(value); } catch { return fallback; }
}

function fallbackFor(ws) {
  let state = fallbacks.get(ws);
  if (!state) {
    state = { flows: new Map(), schedules: new Map(), executions: new Map() };
    fallbacks.set(ws, state);
  }
  return state;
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
  if (typeof flow.desired_schedule === 'string') {
    flow.desired_schedule = parseJsonMaybe(flow.desired_schedule, null);
  }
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
  if (input.description !== undefined && input.description !== null && String(input.description).length > 2000) {
    errors.description = 'Description is too long.';
  }
  return errors;
}

function normalizeStepsForSave(input) {
  const def = normalizeDefinition({ definition: input.definition_json ?? input.definition ?? input });
  const steps = def.steps.map((s) => ({
    id: s.id || newId('stp'),
    name: String(s.name || '').trim() || s.agent_handle,
    agent_handle: String(s.agent_handle || '').trim(),
    prompt: String(s.prompt || ''),
    timeout_hours: Number.isFinite(Number(s.timeout_hours)) && Number(s.timeout_hours) > 0 ? Number(s.timeout_hours) : 24,
  }));
  const edges = def.edges.map((e) => ({ from_step_id: e.from_step_id, to_step_id: e.to_step_id }));
  return { steps, edges };
}

export function flowsAdapter(ws) {
  const fallback = fallbackFor(ws);

  function hasRealStore() {
    return typeof ws.listFlows === 'function'
      || typeof ws.getFlowRow === 'function'
      || typeof ws.getFlow === 'function';
  }

  async function enrich(row) {
    const flow = normalizeFlow(row);
    if (!flow) return null;
    if (!flow.schedules?.length) {
      try {
        if (typeof ws.listFlowSchedules === 'function') flow.schedules = await ws.listFlowSchedules(flow.id);
        else if (typeof ws.listSchedules === 'function') flow.schedules = await ws.listSchedules(flow.id);
      } catch { /* keep [] */ }
    }
    if (!flow.last_execution) {
      try {
        if (typeof ws.getLastFlowExecution === 'function') flow.last_execution = await ws.getLastFlowExecution(flow.id);
        else if (typeof ws.listFlowExecutions === 'function') {
          const list = await ws.listFlowExecutions(flow.id, { limit: 1 });
          flow.last_execution = Array.isArray(list) ? (list[0] || null) : (list?.executions?.[0] || null);
        }
      } catch { /* keep null */ }
    }
    return flow;
  }

  async function listFlows() {
    if (hasRealStore() && typeof ws.listFlows === 'function') {
      const result = await ws.listFlows();
      const rows = Array.isArray(result) ? result : (result?.flows || []);
      const out = [];
      for (const row of rows || []) {
        if (row.archived_at) continue;
        out.push(await enrich(row));
      }
      return out;
    }
    return [...fallback.flows.values()]
      .filter((f) => !f.archived_at)
      .sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')));
  }

  async function getFlow(id) {
    if (hasRealStore()) {
      let row = null;
      if (typeof ws.getFlowRow === 'function') row = await ws.getFlowRow(id);
      else if (typeof ws.getFlow === 'function') row = await ws.getFlow(id);
      return enrich(row);
    }
    const row = fallback.flows.get(id);
    return row ? normalizeFlow(row) : null;
  }

  async function createFlow(input) {
    const now = new Date().toISOString();
    const def = normalizeStepsForSave(input);
    const runner = String(input.runner_agent || '').trim() || def.steps[0]?.agent_handle || '';
    const base = {
      name: String(input.name || '').trim(),
      goal_id: input.goal_id || null,
      description: input.description || null,
      runner_agent: runner,
      definition: def,
      definition_json: def,
      desired_schedule: input.desired_schedule ?? null,
      created_by: input.created_by || 'ui',
      created_at: now,
      updated_at: now,
      archived_at: null,
    };
    if (hasRealStore() && typeof ws.createFlow === 'function') {
      const row = await ws.createFlow({ id: newId('flw'), ...base, definition_json: def, steps: def.steps, edges: def.edges });
      return normalizeFlow(row);
    }
    const id = newId('flw');
    const flow = normalizeFlow({ id, workspace_id: ws.workspaceId, version: 1, ...base });
    fallback.flows.set(id, flow);
    return flow;
  }

  async function updateFlow(id, patch) {
    const now = new Date().toISOString();
    const def = normalizeStepsForSave(patch);
    if (hasRealStore() && (typeof ws.updateFlow === 'function' || typeof ws.patchFlow === 'function')) {
      const fn = typeof ws.updateFlow === 'function' ? ws.updateFlow : ws.patchFlow;
      const row = await fn(id, {
        name: patch.name,
        goal_id: patch.goal_id,
        description: patch.description,
        runner_agent: patch.runner_agent,
        definition_json: def,
        definition: def,
        steps: def.steps,
        edges: def.edges,
      });
      return normalizeFlow(row);
    }
    const existing = fallback.flows.get(id);
    if (!existing || existing.archived_at) return null;
    const next = normalizeFlow({
      ...existing,
      name: patch.name !== undefined ? String(patch.name).trim() : existing.name,
      goal_id: patch.goal_id !== undefined ? patch.goal_id : existing.goal_id,
      description: patch.description !== undefined ? patch.description : existing.description,
      runner_agent: patch.runner_agent !== undefined ? patch.runner_agent : existing.runner_agent,
      definition: def,
      definition_json: def,
      version: Number(existing.version || 1) + 1,
      updated_at: now,
    });
    fallback.flows.set(id, next);
    return next;
  }

  async function archiveFlow(id) {
    const now = new Date().toISOString();
    if (hasRealStore() && (typeof ws.archiveFlow === 'function' || typeof ws.deleteFlow === 'function')) {
      const fn = typeof ws.archiveFlow === 'function' ? ws.archiveFlow : ws.deleteFlow;
      return fn(id);
    }
    const existing = fallback.flows.get(id);
    if (!existing) return null;
    existing.archived_at = existing.archived_at || now;
    existing.updated_at = now;
    return existing;
  }

  return { listFlows, getFlow, createFlow, updateFlow, archiveFlow };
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
