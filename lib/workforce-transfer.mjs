// Workforce M0.2 — crew copy planning (pure) shared by the SQLite and Firestore stores.
//
// A copy creates a NEW crew in the target workspace: every team, position, employee and
// reporting edge gets a new id, and the source id is kept as copied_from_* provenance.
// Employees always land in `draft` with no runtime identity so copied handles cannot
// collide with (or falsely join) work in the target workspace.

import { HttpError, newId } from './core.mjs';
import { buildSummary, DEFAULT_ORG } from './workforce-core.mjs';

const TERMINAL_STATES = new Set(['terminated', 'archived']);

function cloneJson(value) {
  return value === undefined ? null : structuredClone(value);
}

function textOrNull(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

// A workspace gets the default org row ('My company', UTC, USD) as soon as getOrg()
// runs, even though the owner never created a crew. Treat that untouched default org
// as empty so a first crew import/copy/move can replace it. A renamed or edited org
// (or any copied org) still counts as data and keeps its settings.
export function hasOrgData(data) {
  if (!data) return false;
  const org = data.org;
  if (org) {
    const isDefaultOrg = (org.name ?? DEFAULT_ORG.name) === DEFAULT_ORG.name
      && (org.timezone ?? DEFAULT_ORG.timezone) === DEFAULT_ORG.timezone
      && (org.currency ?? DEFAULT_ORG.currency) === DEFAULT_ORG.currency
      && !org.copied_from_workspace_id;
    if (!isDefaultOrg) return true;
  }
  for (const key of [
    'teams', 'positions', 'employees', 'reporting_edges',
    'contracts', 'employee_events', 'sync_changes',
  ]) {
    if (Array.isArray(data[key]) && data[key].length > 0) return true;
  }
  return false;
}

// Pure planning step. `source` is the raw row set read from the source workspace:
// { org, teams, positions, employees, reporting_edges }.
export function planCrewCopy({
  source,
  fromWorkspaceId,
  toWorkspaceId,
  name = null,
  actor = null,
  now,
  idFactory = newId,
}) {
  if (!source || !source.org) {
    throw new HttpError(404, 'Source workspace has no Workforce org', undefined, 'source_no_org');
  }
  const srcTeams = Array.isArray(source.teams) ? source.teams : [];
  const srcPositions = Array.isArray(source.positions) ? source.positions : [];
  const srcEmployees = Array.isArray(source.employees) ? source.employees : [];
  const srcEdges = Array.isArray(source.reporting_edges) ? source.reporting_edges : [];

  const teamIds = new Map();
  const positionIds = new Map();
  const employeeIds = new Map();
  const edgeIds = new Map();
  for (const t of srcTeams) teamIds.set(t.id, idFactory('team'));
  for (const p of srcPositions) positionIds.set(p.id, idFactory('pos'));
  for (const e of srcEmployees) employeeIds.set(e.id, idFactory('emp'));
  for (const ed of srcEdges) edgeIds.set(ed.id, idFactory('edge'));

  // A terminated employee still points at the position it used to hold. Copying it as a
  // draft would make it occupy that position again (and collide with the replacement), so
  // only the live occupant keeps position_id. Historical references stay in the source.
  const positionKeeper = new Map();
  for (const e of srcEmployees) {
    if (!e.position_id) continue;
    if (TERMINAL_STATES.has(e.state ?? 'draft')) continue;
    if (!positionKeeper.has(e.position_id)) positionKeeper.set(e.position_id, e.id);
  }

  const orgName = textOrNull(name) || `${source.org.name || 'My company'} (copy)`;
  const org = {
    name: orgName,
    timezone: source.org.timezone ?? 'UTC',
    currency: source.org.currency ?? 'USD',
    created_at: now,
    updated_at: now,
    copied_from_workspace_id: fromWorkspaceId,
    copied_from_org_name: source.org.name ?? null,
  };

  const teams = srcTeams.map((t) => ({
    id: teamIds.get(t.id),
    name: t.name,
    slug: t.slug ?? null,
    parent_team_id: t.parent_team_id ? (teamIds.get(t.parent_team_id) ?? null) : null,
    lead_employee_id: t.lead_employee_id ? (employeeIds.get(t.lead_employee_id) ?? null) : null,
    charter: t.charter ?? null,
    created_at: now,
    updated_at: now,
    copied_from_workspace_id: fromWorkspaceId,
    copied_from_team_id: t.id,
  }));

  const employees = srcEmployees.map((e) => {
    const keeper = e.position_id ? positionKeeper.get(e.position_id) : null;
    const keepPosition = Boolean(keeper && keeper === e.id);
    return {
      id: employeeIds.get(e.id),
      display_name: e.display_name,
      title: e.title ?? null,
      role_key: e.role_key ?? null,
      team_id: e.team_id ? (teamIds.get(e.team_id) ?? null) : null,
      position_id: keepPosition ? (positionIds.get(e.position_id) ?? null) : null,
      agent_handle: null,
      state: 'draft',
      desired_state: 'draft',
      reported_state: null,
      sync_state: 'pending',
      last_synced_at: null,
      reports_to_employee_id: e.reports_to_employee_id
        ? (employeeIds.get(e.reports_to_employee_id) ?? null)
        : null,
      program: e.program ?? null,
      model: e.model ?? null,
      tools: cloneJson(Array.isArray(e.tools) ? e.tools : []),
      budget_monthly_usd: typeof e.budget_monthly_usd === 'number' ? e.budget_monthly_usd : null,
      budget_used_usd: null,
      context_ref: e.context_ref ?? null,
      instructions: e.instructions ?? null,
      runtime: {},
      shared_agent_id: e.shared_agent_id ?? null,
      shared_agent_version: e.shared_agent_version ?? null,
      source: 'copy',
      hired_at: null,
      activated_at: null,
      paused_at: null,
      terminated_at: null,
      termination_reason: null,
      offboard_checklist: {},
      created_by: actor ?? null,
      created_at: now,
      updated_at: now,
      copied_from_workspace_id: fromWorkspaceId,
      copied_from_employee_id: e.id,
      source_agent_handle: e.agent_handle ?? null,
    };
  });

  const occupiedPositions = new Set(
    employees.map((e) => e.position_id).filter(Boolean),
  );
  const positions = srcPositions.map((p) => {
    const nextId = positionIds.get(p.id);
    let status = p.status ?? 'open';
    if (status !== 'closed') status = occupiedPositions.has(nextId) ? 'filled' : 'open';
    return {
      id: nextId,
      team_id: p.team_id ? (teamIds.get(p.team_id) ?? null) : null,
      title: p.title,
      role_key: p.role_key ?? null,
      reports_to_position_id: p.reports_to_position_id
        ? (positionIds.get(p.reports_to_position_id) ?? null)
        : null,
      status,
      default_spec: cloneJson(p.default_spec ?? {}),
      created_at: now,
      updated_at: now,
      copied_from_workspace_id: fromWorkspaceId,
      copied_from_position_id: p.id,
    };
  });

  const reporting_edges = srcEdges.map((ed) => {
    const employeeId = employeeIds.get(ed.employee_id);
    const managerId = employeeIds.get(ed.manager_employee_id);
    if (!employeeId || !managerId) {
      throw new HttpError(
        409,
        `Source reporting edge ${ed.id} references an employee that was not copied`,
        undefined,
        'invalid_source_edge',
      );
    }
    return {
      id: edgeIds.get(ed.id),
      employee_id: employeeId,
      manager_employee_id: managerId,
      kind: ed.kind ?? 'line',
      effective_from: ed.effective_from ?? ed.created_at ?? now,
      effective_to: ed.effective_to ?? null,
      reason: ed.reason ?? null,
      created_at: now,
      copied_from_workspace_id: fromWorkspaceId,
      copied_from_edge_id: ed.id,
    };
  });

  const employeesByState = {};
  for (const e of srcEmployees) {
    const state = e.state ?? 'draft';
    employeesByState[state] = (employeesByState[state] || 0) + 1;
  }
  const edgesActive = reporting_edges.filter((e) => !e.effective_to).length;
  const edgesEnded = reporting_edges.length - edgesActive;

  return {
    org,
    teams,
    positions,
    employees,
    reporting_edges,
    counts: {
      org: 1,
      teams: teams.length,
      positions: positions.length,
      employees: employees.length,
      reporting_edges: reporting_edges.length,
      edges_active: edgesActive,
      edges_ended: edgesEnded,
    },
    source: {
      org_name: source.org.name ?? null,
      teams: srcTeams.length,
      positions: srcPositions.length,
      employees: srcEmployees.length,
      reporting_edges: srcEdges.length,
      edges_active: edgesActive,
      edges_ended: edgesEnded,
      employees_by_state: employeesByState,
    },
    id_map: {
      teams: Object.fromEntries(teamIds),
      positions: Object.fromEntries(positionIds),
      employees: Object.fromEntries(employeeIds),
      reporting_edges: Object.fromEntries(edgeIds),
    },
  };
}

export function buildCrewCopySummary({ workspaceId, plan, now }) {
  return buildSummary({
    workspaceId,
    org: plan.org,
    teams: plan.teams,
    positions: plan.positions,
    employees: plan.employees,
    edges: plan.reporting_edges,
    contracts: [],
    syncChanges: [],
    version: 1,
    now,
  });
}

// --- M0.5 crew move ---------------------------------------------------------
//
// A move transfers the SAME crew to another workspace: every id is preserved, every
// row's workspace_id is rewritten to the target, and employees keep agent_handle but
// go back to sync_state=pending until the target workspace reports. The source org
// must be quiesced: no employee may be onboarding, active or terminating.

export const MOVE_QUIESCE_BLOCKING_STATES = new Set(['onboarding', 'active', 'terminating']);

export function findCrewMoveBlockers(employees = []) {
  const blockers = [];
  for (const e of employees || []) {
    const status = e.state ?? 'draft';
    if (MOVE_QUIESCE_BLOCKING_STATES.has(status)) {
      blockers.push({
        employee_id: e.id,
        name: e.display_name ?? e.id,
        status,
      });
    }
  }
  blockers.sort((a, b) => String(a.employee_id).localeCompare(String(b.employee_id)));
  return blockers;
}

export function assertCrewMoveQuiesced(blockers = []) {
  if (Array.isArray(blockers) && blockers.length > 0) {
    throw new HttpError(
      409,
      `Source workspace is not quiesced: ${blockers.length} employee${blockers.length === 1 ? '' : 's'} still onboarding, active or terminating`,
      { blockers },
      'quiesce_violation',
    );
  }
}

// Stays-in-A counts for the preview. `sharedAgents` is the list of shared-agent
// definitions owned by A; when a local store has no directory we fall back to the
// distinct shared_agent_id values referenced by the crew being moved.
export function computeCrewMoveStayedStats({
  tasks = [],
  goals = [],
  actionItems = [],
  sharedAgents = null,
  movedEmployees = [],
} = {}) {
  const handles = new Set(
    (movedEmployees || []).map((e) => e.agent_handle).filter((h) => typeof h === 'string' && h),
  );
  const dangling = (tasks || []).filter((t) => t.owner_agent && handles.has(t.owner_agent)).length;
  const contextRefs = (goals || []).filter(
    (g) => typeof g.context_ref === 'string' && g.context_ref.trim() !== '',
  ).length;
  let sharedAgentsCount;
  if (Array.isArray(sharedAgents)) {
    sharedAgentsCount = sharedAgents.length;
  } else {
    sharedAgentsCount = new Set(
      (movedEmployees || []).map((e) => e.shared_agent_id).filter(Boolean),
    ).size;
  }
  return {
    stayed: {
      tasks: (tasks || []).length,
      goals: (goals || []).length,
      action_items: (actionItems || []).length,
      context_refs: contextRefs,
      shared_agents: sharedAgentsCount,
    },
    dangling_task_refs: dangling,
  };
}

// Pure planning step for a move. `source` is the raw row set read from A:
// { org, teams, positions, employees, reporting_edges, contracts, employee_events,
//   sync_changes }. Throws 404 source_no_org when A has no org.
export function planCrewMove({
  source,
  fromWorkspaceId,
  toWorkspaceId,
  actor = null,
  now,
}) {
  if (!source || !source.org) {
    throw new HttpError(404, 'Source workspace has no Workforce org', undefined, 'source_no_org');
  }
  const movedRow = (row) => ({
    ...cloneJson(row),
    workspace_id: toWorkspaceId,
  });
  const srcTeams = Array.isArray(source.teams) ? source.teams : [];
  const srcPositions = Array.isArray(source.positions) ? source.positions : [];
  const srcEmployees = Array.isArray(source.employees) ? source.employees : [];
  const srcEdges = Array.isArray(source.reporting_edges) ? source.reporting_edges : [];
  const srcContracts = Array.isArray(source.contracts) ? source.contracts : [];
  const srcEvents = Array.isArray(source.employee_events) ? source.employee_events : [];
  const srcChanges = Array.isArray(source.sync_changes) ? source.sync_changes : [];

  const org = {
    ...cloneJson(source.org),
    workspace_id: toWorkspaceId,
  };
  const teams = srcTeams.map(movedRow);
  const positions = srcPositions.map(movedRow);
  const employees = srcEmployees.map((e) => ({
    ...movedRow(e),
    agent_handle: e.agent_handle ?? null,
    sync_state: 'pending',
  }));
  const reporting_edges = srcEdges.map(movedRow);
  const contracts = srcContracts.map(movedRow);
  const employee_events = srcEvents.map(movedRow);
  const sync_changes = srcChanges.map(movedRow);

  const blockers = findCrewMoveBlockers(srcEmployees);
  const summary = buildSummary({
    workspaceId: toWorkspaceId,
    org,
    teams,
    positions,
    employees,
    edges: reporting_edges,
    contracts,
    syncChanges: sync_changes,
    version: 1,
    now,
  });

  // Verify the plan against the snapshot before the caller deletes anything from A:
  // ids must be identical, counts equal, handles preserved, sync_state pending.
  const ids = (rows) => (rows || []).map((r) => r.id).sort();
  const sameIds = (a, b) => JSON.stringify(ids(a)) === JSON.stringify(ids(b));
  if (!sameIds(srcTeams, teams)
    || !sameIds(srcPositions, positions)
    || !sameIds(srcEmployees, employees)
    || !sameIds(srcEdges, reporting_edges)) {
    throw new HttpError(500, 'Move verification failed: ids changed', undefined, 'move_verify_failed');
  }
  const sourceById = new Map(srcEmployees.map((e) => [e.id, e]));
  for (const e of employees) {
    const original = sourceById.get(e.id);
    if (!original
      || (e.agent_handle ?? null) !== (original.agent_handle ?? null)
      || e.sync_state !== 'pending'
      || e.workspace_id !== toWorkspaceId) {
      throw new HttpError(
        500,
        'Move verification failed: employee identity changed',
        { employee_id: e.id },
        'move_verify_failed',
      );
    }
  }

  const edgesActive = reporting_edges.filter((e) => !e.effective_to).length;
  const counts = {
    org: 1,
    teams: teams.length,
    positions: positions.length,
    employees: employees.length,
    reporting_edges: reporting_edges.length,
    edges_active: edgesActive,
    edges_ended: reporting_edges.length - edgesActive,
    contracts: contracts.length,
    employee_events: employee_events.length,
    sync_changes: sync_changes.length,
  };

  return {
    org,
    teams,
    positions,
    employees,
    reporting_edges,
    contracts,
    employee_events,
    sync_changes,
    summary,
    counts,
    blockers,
    source: {
      org_name: source.org.name ?? null,
      teams: srcTeams.length,
      positions: srcPositions.length,
      employees: srcEmployees.length,
      reporting_edges: srcEdges.length,
      edges_active: edgesActive,
      edges_ended: reporting_edges.length - edgesActive,
      employees_by_state: (() => {
        const out = {};
        for (const e of srcEmployees) {
          const s = e.state ?? 'draft';
          out[s] = (out[s] || 0) + 1;
        }
        return out;
      })(),
    },
  };
}

export function buildCrewMoveAuditRow({
  id,
  workspaceId,
  actor,
  target,
  digest = null,
  metadata = null,
  ip = null,
  requestId = null,
  outcome = 'ok',
  now,
}) {
  return {
    id,
    workspace_id: workspaceId,
    actor: actor ?? null,
    action: 'crew.move',
    target: target ?? null,
    tool: 'spaces',
    outcome,
    ip: ip ?? null,
    request_id: requestId ?? null,
    args_digest: digest ?? null,
    client_id: null,
    client_name: null,
    metadata: metadata ?? null,
    created_at: now,
  };
}

// Failure rows are written outside the rolled-back transaction (best effort) so a
// blocked/failed destructive move is still visible in both workspaces (SEC-02).
export function buildCrewMoveFailureAuditRow({
  id,
  workspaceId,
  actor,
  target,
  digest = null,
  metadata = null,
  ip = null,
  requestId = null,
  now,
}) {
  return buildCrewMoveAuditRow({
    id,
    workspaceId,
    actor,
    target,
    digest,
    metadata,
    ip,
    requestId,
    outcome: 'error',
    now,
  });
}

// Test-only hook used to inject a failure between import and delete so the tests can
// prove the move rolls back and leaves A intact. Never set in production.
let crewMoveTestHook = null;
export function setCrewMoveTestHook(fn) {
  crewMoveTestHook = typeof fn === 'function' ? fn : null;
}
export function runCrewMoveTestHook(stage, ctx) {
  if (!crewMoveTestHook) return undefined;
  return crewMoveTestHook(stage, ctx);
}

export function buildCrewCopyAuditRow({
  id,
  workspaceId,
  actor,
  target,
  digest = null,
  metadata = null,
  ip = null,
  requestId = null,
  now,
}) {
  return {
    id,
    workspace_id: workspaceId,
    actor: actor ?? null,
    action: 'crew.copy',
    target: target ?? null,
    tool: 'spaces',
    outcome: 'ok',
    ip: ip ?? null,
    request_id: requestId ?? null,
    args_digest: digest ?? null,
    client_id: null,
    client_name: null,
    metadata: metadata ?? null,
    created_at: now,
  };
}
