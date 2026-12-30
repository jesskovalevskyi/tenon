// Data adapter for the Flows M1 UI routes.
//
// Bob owns the flow store and /api/flows. Hosted UI routes are Kit's (contract §0:
// "Session endpoints for the UI use the existing workspace session and are not
// part of this file"). This adapter calls the real store methods directly:
//   listFlows(), getFlowRow(id), createFlow(input), patchFlow(id, patch),
//   archiveFlow(id), listFlowSchedules(flowId), listFlowExecutions(flowId, {limit}).
// There is no in-memory fallback: a store without these methods is a wiring bug.

import crypto from 'node:crypto';
import { normalizeDefinition, validateFlow } from './flows-ui.mjs';

function newId(prefix) {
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
  async function enrich(row) {
    const flow = normalizeFlow(row);
    if (!flow) return null;
    flow.schedules = await ws.listFlowSchedules(flow.id);
    const page = await ws.listFlowExecutions(flow.id, { limit: 1 });
    const rows = Array.isArray(page) ? page : (page?.rows || page?.executions || []);
    flow.last_execution = rows[0] || null;
    return flow;
  }

  async function listFlows() {
    const rows = await ws.listFlows();
    const out = [];
    for (const row of rows || []) {
      if (row.archived_at) continue;
      out.push(await enrich(row));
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
      id: newId('flw'),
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

  async function archiveFlow(id) {
    const result = await ws.archiveFlow(id);
    return result?.flow ?? result ?? null;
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
