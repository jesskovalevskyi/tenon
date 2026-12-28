// Workspace-scoped Workforce repository. Business rules live here once; the SQLite and
// Firestore adapters only persist rows and collections.

import { HttpError, nowIso, newId, sha256Hex } from './core.mjs';
import { encodeCursor } from './workforce-keyed-mcp.mjs';
import {
  ALLOWED_TRANSITIONS,
  LIFECYCLE_ACTIONS,
  STALE_AFTER_MS,
  PULL_INTERVAL_SECONDS,
  assertTransition,
  canReinstate,
  evaluateTerminationConfirmation,
  isOlderThan,
  isStale,
  minutesSince,
  normalizeChecklist,
  shouldAutoArchive,
} from './workforce-lifecycle.mjs';
import {
  REPORT_TOP_LEVEL_FIELDS,
  checkReportEmployeeEntry,
  isIsoTimestamp,
  normalizeAckChangeIds,
  normalizeDiscoveredAgent,
  normalizeReportId,
  normalizeReportedAt,
  normalizeUsageInput,
} from './workforce-sync.mjs';
import {
  DEFAULT_ORG,
  EMPLOYEE_STATE_SET,
  POSITION_STATUS_SET,
  SYNC_STATE_SET,
  normalizeOrgPatch,
  normalizeTeamFields,
  normalizePositionFields,
  normalizeEmployeeCreate,
  normalizeEmployeePatch,
  buildOrgChart,
  buildSummary,
  buildExport,
  validateImportPayload,
  slugify,
  uniqueSlug,
  orgOut,
  teamOut,
  positionOut,
  employeeOut,
  edgeOut,
  contractOut,
  eventOut,
  syncChangeOut,
} from './workforce-core.mjs';

function conflict(message, code = undefined) {
  return new HttpError(409, message, undefined, code);
}

function notFound(what) {
  return new HttpError(404, `${what} not found`);
}

export function createWorkforceRepo(adapter, { workspaceId }) {
  const list = (collection) => adapter.list(collection);
  const get = (collection, id) => adapter.get(collection, id);
  const put = (collection, id, row) => adapter.put(collection, id, row);
  const remove = (collection, id) => adapter.remove(collection, id);
  // Crew move lock (SEC-01): every mutation rejects 409 move_in_progress while the
  // workspace is being moved. Adapter put/remove also re-check inside their tx.
  const assertWritable = () => (
    typeof adapter.assertWritable === 'function' ? adapter.assertWritable() : undefined
  );

  async function getOrg() {
    let org = await adapter.getSingleton('org');
    if (!org) {
      const now = nowIso();
      org = {
        name: DEFAULT_ORG.name,
        timezone: DEFAULT_ORG.timezone,
        currency: DEFAULT_ORG.currency,
        created_at: now,
        updated_at: now,
      };
      await adapter.setSingleton('org', org);
    }
    return org;
  }

  async function nextChangeVersion() {
    const changes = await list('sync_changes');
    let max = 0;
    for (const c of changes) max = Math.max(max, Number(c.version) || 0);
    return max + 1;
  }

  async function appendChange({ entity, entity_id = null, op, payload = {}, actor = null, at = null }) {
    const created_at = at || nowIso();
    const row = {
      id: newId('chg'),
      entity,
      entity_id,
      op,
      payload: { ...payload, ...(actor ? { _actor: actor } : {}) },
      version: await nextChangeVersion(),
      created_at,
      acked_at: null,
      acked_by: null,
    };
    await put('sync_changes', row.id, row);
    return row;
  }

  async function appendEvent({ employee_id = null, type, actor = null, data = {}, at = null }) {
    const row = {
      id: newId('evt'),
      employee_id,
      type,
      actor,
      data,
      created_at: at || nowIso(),
    };
    await put('employee_events', row.id, row);
    return row;
  }

  async function refreshSummary() {
    const [org, teams, positions, employees, edges, contracts, syncChanges, prev] = await Promise.all([
      getOrg(),
      list('teams'),
      list('positions'),
      list('employees'),
      list('reporting_edges'),
      list('contracts'),
      list('sync_changes'),
      adapter.getSingleton('summary'),
    ]);
    const version = Number(prev?.version || 0) + 1;
    const summary = buildSummary({
      workspaceId,
      org,
      teams,
      positions,
      employees,
      edges,
      contracts,
      syncChanges,
      version,
      now: nowIso(),
    });
    await adapter.setSingleton('summary', summary);
    return summary;
  }

  async function getSummary() {
    const existing = await adapter.getSingleton('summary');
    if (existing) return existing;
    return refreshSummary();
  }

  async function getSyncMeta() {
    return (await adapter.getSingleton('sync')) || {};
  }

  async function setSyncMeta(patch = {}) {
    const current = await getSyncMeta();
    const next = { ...current, ...patch, updated_at: patch.updated_at || nowIso() };
    await adapter.setSingleton('sync', next);
    return next;
  }

  // --- Org ------------------------------------------------------------------

  async function updateOrg(body, { actor = null } = {}) {
    await assertWritable();
    const patch = normalizeOrgPatch(body);
    const current = await getOrg();
    const now = nowIso();
    const next = { ...current, ...patch, updated_at: now };
    await adapter.setSingleton('org', next);
    await appendChange({ entity: 'org', entity_id: 'org', op: 'update', payload: patch, actor, at: now });
    await refreshSummary();
    return orgOut(next);
  }

  // --- Teams ----------------------------------------------------------------

  async function listTeams() {
    return (await list('teams')).map(teamOut).sort((a, b) => a.name.localeCompare(b.name));
  }

  async function getTeam(id) {
    return teamOut(await get('teams', id));
  }

  async function requireTeam(id) {
    const row = await get('teams', id);
    if (!row) throw new HttpError(400, `Unknown team_id: ${id}`);
    return row;
  }

  async function createTeam(body, { actor = null } = {}) {
    await assertWritable();
    const fields = normalizeTeamFields(body);
    const teams = await list('teams');
    const now = nowIso();
    const id = newId('team');
    if (fields.parent_team_id) {
      if (!teams.some((t) => t.id === fields.parent_team_id)) {
        throw new HttpError(400, `Unknown parent_team_id: ${fields.parent_team_id}`);
      }
    }
    let lead = null;
    if (fields.lead_employee_id) {
      lead = await get('employees', fields.lead_employee_id);
      if (!lead) throw new HttpError(400, `Unknown lead_employee_id: ${fields.lead_employee_id}`);
    }
    const takenSlugs = new Set(teams.map((t) => t.slug));
    let slug;
    if (fields.slug) {
      if (takenSlugs.has(fields.slug)) throw conflict(`Team slug already exists: ${fields.slug}`, 'slug_taken');
      slug = fields.slug;
    } else {
      slug = uniqueSlug(fields.name, takenSlugs);
    }
    const row = {
      id,
      name: fields.name,
      slug,
      parent_team_id: fields.parent_team_id ?? null,
      lead_employee_id: fields.lead_employee_id ?? null,
      charter: fields.charter ?? null,
      created_at: now,
      updated_at: now,
    };
    await put('teams', id, row);
    if (lead && !lead.team_id) {
      lead.team_id = id;
      lead.updated_at = now;
      await put('employees', lead.id, lead);
    }
    await appendChange({ entity: 'team', entity_id: id, op: 'create', payload: teamOut(row), actor, at: now });
    await refreshSummary();
    return teamOut(row);
  }

  async function updateTeam(id, body, { actor = null } = {}) {
    await assertWritable();
    const current = await get('teams', id);
    if (!current) throw notFound('Team');
    const patch = normalizeTeamFields(body, { partial: true });
    const teams = await list('teams');
    const now = nowIso();
    const next = { ...current, ...patch, updated_at: now };

    if (patch.parent_team_id !== undefined) {
      if (patch.parent_team_id === id) throw new HttpError(400, 'A team cannot be its own parent');
      if (patch.parent_team_id) {
        if (!teams.some((t) => t.id === patch.parent_team_id)) {
          throw new HttpError(400, `Unknown parent_team_id: ${patch.parent_team_id}`);
        }
        let cursor = patch.parent_team_id;
        const seen = new Set([id]);
        while (cursor) {
          if (seen.has(cursor)) throw new HttpError(400, 'Team parent hierarchy would form a cycle');
          seen.add(cursor);
          const node = teams.find((t) => t.id === cursor);
          cursor = node ? node.parent_team_id : null;
        }
      }
    }
    if (patch.lead_employee_id) {
      const lead = await get('employees', patch.lead_employee_id);
      if (!lead) throw new HttpError(400, `Unknown lead_employee_id: ${patch.lead_employee_id}`);
      if (lead.team_id !== id) throw new HttpError(400, 'lead_employee_id must belong to the team');
    }
    if (patch.slug !== undefined) {
      if (patch.slug !== current.slug && teams.some((t) => t.slug === patch.slug && t.id !== id)) {
        throw conflict(`Team slug already exists: ${patch.slug}`, 'slug_taken');
      }
    }
    await put('teams', id, next);
    await appendChange({ entity: 'team', entity_id: id, op: 'update', payload: patch, actor, at: now });
    await refreshSummary();
    return teamOut(next);
  }

  async function deleteTeam(id, { actor = null } = {}) {
    await assertWritable();
    const current = await get('teams', id);
    if (!current) throw notFound('Team');
    const [positions, employees, teams] = await Promise.all([list('positions'), list('employees'), list('teams')]);
    if (positions.some((p) => p.team_id === id)) throw conflict('Team still has positions; close or move them first');
    if (employees.some((e) => e.team_id === id)) throw conflict('Team still has employees; reassign them first');
    if (teams.some((t) => t.parent_team_id === id)) throw conflict('Team still has child teams; move them first');
    await remove('teams', id);
    const now = nowIso();
    await appendChange({ entity: 'team', entity_id: id, op: 'delete', payload: { id }, actor, at: now });
    await refreshSummary();
    return { deleted: true, id };
  }

  // --- Positions ------------------------------------------------------------

  async function listPositions() {
    return (await list('positions')).map(positionOut).sort((a, b) => a.title.localeCompare(b.title));
  }

  async function getPosition(id) {
    return positionOut(await get('positions', id));
  }

  async function createPosition(body, { actor = null } = {}) {
    await assertWritable();
    const fields = normalizePositionFields(body);
    const [teams, positions] = await Promise.all([list('teams'), list('positions')]);
    if (!teams.some((t) => t.id === fields.team_id)) {
      throw new HttpError(400, `Unknown team_id: ${fields.team_id}`);
    }
    if (fields.reports_to_position_id) {
      if (!positions.some((p) => p.id === fields.reports_to_position_id)) {
        throw new HttpError(400, `Unknown reports_to_position_id: ${fields.reports_to_position_id}`);
      }
    }
    if (fields.status === 'filled') {
      throw new HttpError(400, 'A position becomes filled when an employee is assigned; create it open');
    }
    const now = nowIso();
    const id = newId('pos');
    const row = {
      id,
      team_id: fields.team_id,
      title: fields.title,
      role_key: fields.role_key ?? null,
      reports_to_position_id: fields.reports_to_position_id ?? null,
      status: fields.status ?? 'open',
      default_spec: fields.default_spec ?? {},
      created_at: now,
      updated_at: now,
    };
    await put('positions', id, row);
    await appendChange({ entity: 'position', entity_id: id, op: 'create', payload: positionOut(row), actor, at: now });
    await refreshSummary();
    return positionOut(row);
  }

  async function updatePosition(id, body, { actor = null } = {}) {
    await assertWritable();
    const current = await get('positions', id);
    if (!current) throw notFound('Position');
    const patch = normalizePositionFields(body, { partial: true });
    const [teams, positions, employees] = await Promise.all([list('teams'), list('positions'), list('employees')]);
    const now = nowIso();
    const next = { ...current, ...patch, updated_at: now };
    const occupants = employees.filter((e) => e.position_id === id && !['terminated', 'archived'].includes(e.state));

    if (patch.team_id !== undefined) {
      if (!teams.some((t) => t.id === patch.team_id)) {
        throw new HttpError(400, `Unknown team_id: ${patch.team_id}`);
      }
      if (patch.team_id !== current.team_id && occupants.length > 0) {
        throw conflict('Position has employees; reassign them before moving it to another team');
      }
    }
    if (patch.reports_to_position_id !== undefined) {
      if (patch.reports_to_position_id === id) throw new HttpError(400, 'A position cannot report to itself');
      if (patch.reports_to_position_id) {
        if (!positions.some((p) => p.id === patch.reports_to_position_id)) {
          throw new HttpError(400, `Unknown reports_to_position_id: ${patch.reports_to_position_id}`);
        }
        let cursor = patch.reports_to_position_id;
        const seen = new Set([id]);
        while (cursor) {
          if (seen.has(cursor)) throw new HttpError(400, 'Position reporting hierarchy would form a cycle');
          seen.add(cursor);
          const node = positions.find((p) => p.id === cursor);
          cursor = node ? node.reports_to_position_id : null;
        }
      }
    }
    if (patch.status !== undefined) {
      if (!POSITION_STATUS_SET.has(patch.status)) throw new HttpError(400, 'Invalid position status');
      if (patch.status === 'filled' && occupants.length === 0) {
        throw new HttpError(400, 'Cannot mark a position filled without an employee');
      }
      if (patch.status !== 'filled' && occupants.length > 0) {
        throw conflict('Position has employees; reassign them before changing its status');
      }
    }
    await put('positions', id, next);
    await appendChange({ entity: 'position', entity_id: id, op: 'update', payload: patch, actor, at: now });
    await refreshSummary();
    return positionOut(next);
  }

  async function refreshPositionStatus(positionId) {
    if (!positionId) return;
    const pos = await get('positions', positionId);
    if (!pos || pos.status === 'closed') return;
    const employees = await list('employees');
    const occupied = employees.some(
      (e) => e.position_id === positionId && !['terminated', 'archived'].includes(e.state)
    );
    const nextStatus = occupied ? 'filled' : 'open';
    if (pos.status !== nextStatus) {
      pos.status = nextStatus;
      pos.updated_at = nowIso();
      await put('positions', pos.id, pos);
    }
  }

  // --- Employees ------------------------------------------------------------

  async function listEmployees({ state = null, team = null, sync = null, q = null } = {}) {
    let rows = (await list('employees')).map(employeeOut);
    if (state) {
      const states = String(state).split(',').map((s) => s.trim()).filter(Boolean);
      for (const s of states) if (!EMPLOYEE_STATE_SET.has(s)) throw new HttpError(400, `Unknown state filter: ${s}`);
      rows = rows.filter((e) => states.includes(e.state));
    }
    if (team) rows = rows.filter((e) => e.team_id === team);
    if (sync) {
      const syncs = String(sync).split(',').map((s) => s.trim()).filter(Boolean);
      for (const s of syncs) if (!SYNC_STATE_SET.has(s)) throw new HttpError(400, `Unknown sync filter: ${s}`);
      rows = rows.filter((e) => syncs.includes(e.sync_state));
    }
    if (q) {
      const needle = String(q).trim().toLowerCase();
      if (needle) {
        rows = rows.filter((e) => [e.display_name, e.title, e.role_key, e.agent_handle]
          .some((v) => typeof v === 'string' && v.toLowerCase().includes(needle)));
      }
    }
    return rows.sort((a, b) => a.display_name.localeCompare(b.display_name) || a.id.localeCompare(b.id));
  }

  async function getEmployee(id) {
    return employeeOut(await get('employees', id));
  }

  async function requireEmployee(id, field = 'employee') {
    const row = await get('employees', id);
    if (!row) throw new HttpError(400, `Unknown ${field}: ${id}`);
    return row;
  }

  async function assertManagerNoCycle(employeeId, managerId, employees) {
    if (!managerId) return;
    if (employeeId && managerId === employeeId) throw new HttpError(400, 'An employee cannot report to itself');
    let cursor = managerId;
    const seen = new Set(employeeId ? [employeeId] : []);
    while (cursor) {
      if (seen.has(cursor)) throw new HttpError(400, 'Reporting line would form a cycle');
      seen.add(cursor);
      const node = employees.find((e) => e.id === cursor);
      cursor = node ? node.reports_to_employee_id : null;
    }
  }

  async function createEmployee(body, { actor = null } = {}) {
    await assertWritable();
    const fields = normalizeEmployeeCreate(body);
    const [teams, positions, employees, edges] = await Promise.all([
      list('teams'), list('positions'), list('employees'), list('reporting_edges'),
    ]);
    let teamId = fields.team_id;
    let position = null;
    if (fields.position_id) {
      position = positions.find((p) => p.id === fields.position_id);
      if (!position) throw new HttpError(400, `Unknown position_id: ${fields.position_id}`);
      if (position.status === 'closed') throw conflict('Position is closed');
      if (!teamId) teamId = position.team_id;
      else if (teamId !== position.team_id) throw new HttpError(400, 'team_id must match the position team');
    }
    if (!teamId) throw new HttpError(400, 'team_id is required');
    if (!teams.some((t) => t.id === teamId)) throw new HttpError(400, `Unknown team_id: ${teamId}`);
    if (fields.reports_to_employee_id) {
      await requireEmployee(fields.reports_to_employee_id, 'reports_to_employee_id');
      await assertManagerNoCycle(null, fields.reports_to_employee_id, employees);
    }
    if (fields.agent_handle && employees.some((e) => e.agent_handle === fields.agent_handle)) {
      throw conflict(`agent_handle already in use: ${fields.agent_handle}`, 'agent_handle_taken');
    }
    if (position) {
      const occupied = employees.find(
        (e) => e.position_id === position.id && !['terminated', 'archived'].includes(e.state)
      );
      if (occupied) throw conflict('Position already has an employee');
    }

    const spec = position?.default_spec && typeof position.default_spec === 'object' ? position.default_spec : {};
    const now = nowIso();
    const id = newId('emp');
    const row = {
      id,
      display_name: fields.display_name,
      title: fields.title ?? position?.title ?? 'Agent',
      role_key: fields.role_key ?? position?.role_key ?? null,
      team_id: teamId,
      position_id: fields.position_id ?? null,
      agent_handle: fields.agent_handle ?? null,
      state: 'draft',
      desired_state: 'draft',
      reported_state: null,
      sync_state: 'in_sync',
      last_synced_at: null,
      reports_to_employee_id: fields.reports_to_employee_id ?? null,
      program: fields.program ?? spec.program ?? null,
      model: fields.model ?? spec.model ?? null,
      tools: fields.tools.length ? fields.tools : (Array.isArray(spec.tools) ? spec.tools : []),
      budget_monthly_usd: fields.budget_monthly_usd ?? (typeof spec.budget_monthly_usd === 'number' ? spec.budget_monthly_usd : null),
      budget_used_usd: 0,
      context_ref: fields.context_ref ?? spec.context_ref ?? null,
      instructions: fields.instructions ?? spec.instructions ?? null,
      runtime: {},
      shared_agent_id: null,
      shared_agent_version: null,
      source: fields.source ?? 'manual',
      hired_at: null,
      activated_at: null,
      paused_at: null,
      terminated_at: null,
      termination_reason: null,
      offboard_checklist: {},
      created_by: actor,
      created_at: now,
      updated_at: now,
    };
    await put('employees', id, row);
    if (row.reports_to_employee_id) {
      const edge = {
        id: newId('edge'),
        employee_id: id,
        manager_employee_id: row.reports_to_employee_id,
        kind: 'line',
        effective_from: now,
        effective_to: null,
        reason: 'initial reporting line',
        created_at: now,
      };
      await put('reporting_edges', edge.id, edge);
    }
    if (row.position_id) await refreshPositionStatus(row.position_id);
    await appendEvent({ employee_id: id, type: 'employee.created', actor, data: { state: row.state, team_id: teamId }, at: now });
    await appendChange({ entity: 'employee', entity_id: id, op: 'create', payload: employeeOut(row), actor, at: now });
    await refreshSummary();
    return employeeOut(row);
  }

  async function updateEmployee(id, body, { actor = null } = {}) {
    await assertWritable();
    const current = await get('employees', id);
    if (!current) throw notFound('Employee');
    const patch = normalizeEmployeePatch(body);
    const [teams, positions, employees] = await Promise.all([list('teams'), list('positions'), list('employees')]);
    const now = nowIso();
    const next = { ...current, ...patch, updated_at: now };
    const oldPositionId = current.position_id || null;

    if (patch.team_id !== undefined) {
      if (patch.team_id !== null && !teams.some((t) => t.id === patch.team_id)) {
        throw new HttpError(400, `Unknown team_id: ${patch.team_id}`);
      }
      if (patch.position_id === undefined && next.position_id) {
        const pos = positions.find((p) => p.id === next.position_id);
        if (pos && pos.team_id !== patch.team_id) next.position_id = null;
      }
    }
    if (patch.position_id !== undefined) {
      if (patch.position_id !== null) {
        const pos = positions.find((p) => p.id === patch.position_id);
        if (!pos) throw new HttpError(400, `Unknown position_id: ${patch.position_id}`);
        if (pos.status === 'closed' && patch.position_id !== oldPositionId) throw conflict('Position is closed');
        if (patch.team_id !== undefined && patch.team_id !== pos.team_id) {
          throw new HttpError(400, 'team_id must match the position team');
        }
        if (patch.team_id === undefined) next.team_id = pos.team_id;
        const occupied = employees.find(
          (e) => e.id !== id && e.position_id === pos.id && !['terminated', 'archived'].includes(e.state)
        );
        if (occupied) throw conflict('Position already has an employee');
      }
    }
    if (patch.reports_to_employee_id !== undefined) {
      if (patch.reports_to_employee_id !== null) {
        await requireEmployee(patch.reports_to_employee_id, 'reports_to_employee_id');
        await assertManagerNoCycle(id, patch.reports_to_employee_id, employees);
      }
    }
    if (patch.agent_handle !== undefined && patch.agent_handle) {
      if (employees.some((e) => e.id !== id && e.agent_handle === patch.agent_handle)) {
        throw conflict(`agent_handle already in use: ${patch.agent_handle}`, 'agent_handle_taken');
      }
    }
    const desiredChanged = ['display_name', 'title', 'role_key', 'team_id', 'position_id', 'reports_to_employee_id',
      'program', 'model', 'tools', 'budget_monthly_usd', 'context_ref', 'instructions']
      .some((field) => Object.prototype.hasOwnProperty.call(patch, field));
    if (desiredChanged && current.state !== 'draft') next.sync_state = 'pending';

    await put('employees', id, next);
    if (patch.reports_to_employee_id !== undefined && patch.reports_to_employee_id !== current.reports_to_employee_id) {
      const edges = await list('reporting_edges');
      for (const edge of edges) {
        if (edge.employee_id === id && edge.kind === 'line' && !edge.effective_to) {
          edge.effective_to = now;
          await put('reporting_edges', edge.id, edge);
        }
      }
      if (patch.reports_to_employee_id) {
        const edge = {
          id: newId('edge'),
          employee_id: id,
          manager_employee_id: patch.reports_to_employee_id,
          kind: 'line',
          effective_from: now,
          effective_to: null,
          reason: 'reassigned',
          created_at: now,
        };
        await put('reporting_edges', edge.id, edge);
      }
    }
    if (oldPositionId && oldPositionId !== next.position_id) await refreshPositionStatus(oldPositionId);
    if (next.position_id) await refreshPositionStatus(next.position_id);
    await appendEvent({
      employee_id: id,
      type: 'employee.updated',
      actor,
      data: { fields: Object.keys(patch) },
      at: now,
    });
    await appendChange({ entity: 'employee', entity_id: id, op: 'update', payload: employeeOut(next), actor, at: now });
    await refreshSummary();
    return employeeOut(next);
  }

  // --- Lifecycle ------------------------------------------------------------

  async function requireEmployeeRow(id) {
    const row = await get('employees', id);
    if (!row) throw notFound('Employee');
    return row;
  }

  function actionMeta(action) {
    return LIFECYCLE_ACTIONS[action];
  }

  async function recordLifecycle(row, { action, from, to, actor, now, extraEventData = {} }) {
    await assertWritable();
    const eventType = actionMeta(action).event;
    const event = await appendEvent({
      employee_id: row.id,
      type: eventType,
      actor,
      data: { from, to, desired_state: row.desired_state, ...extraEventData },
      at: now,
    });
    await appendChange({
      entity: 'employee',
      entity_id: row.id,
      op: 'update',
      payload: employeeOut(row),
      actor,
      at: now,
    });
    await refreshSummary();
    return { employee: employeeOut(row), event };
  }

  async function hireEmployee(id, { actor = null } = {}) {
    const current = await requireEmployeeRow(id);
    const meta = actionMeta('hire');
    assertTransition(current.state, meta.to);
    if (!current.team_id) {
      throw new HttpError(400, 'team_id is required before an agent can be hired', undefined, 'team_required');
    }
    const now = nowIso();
    const runtime = { ...(current.runtime || {}), hire_requested_at: now };
    const next = {
      ...current,
      state: 'onboarding',
      desired_state: 'onboarding',
      sync_state: 'pending',
      hired_at: now,
      updated_at: now,
      runtime,
    };
    await put('employees', id, next);
    return recordLifecycle(next, { action: 'hire', from: current.state, to: 'onboarding', actor, now });
  }

  async function pauseEmployee(id, { actor = null } = {}) {
    const current = await requireEmployeeRow(id);
    assertTransition(current.state, 'paused');
    const now = nowIso();
    const next = {
      ...current,
      state: 'paused',
      desired_state: 'paused',
      sync_state: 'pending',
      paused_at: now,
      updated_at: now,
    };
    await put('employees', id, next);
    return recordLifecycle(next, { action: 'pause', from: current.state, to: 'paused', actor, now });
  }

  async function resumeEmployee(id, { actor = null } = {}) {
    const current = await requireEmployeeRow(id);
    assertTransition(current.state, 'active');
    const now = nowIso();
    const next = {
      ...current,
      state: 'active',
      desired_state: 'active',
      sync_state: 'pending',
      paused_at: null,
      updated_at: now,
    };
    await put('employees', id, next);
    return recordLifecycle(next, { action: 'resume', from: current.state, to: 'active', actor, now });
  }

  function normalizeTerminateBody(body = {}) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new HttpError(400, 'Body must be a JSON object');
    }
    const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
    if (!reason) throw new HttpError(400, 'reason is required and must be a non-empty string');
    const disposition = body.task_disposition === undefined ? 'team_queue' : body.task_disposition;
    if (!['reassign', 'team_queue'].includes(disposition)) {
      throw new HttpError(400, 'task_disposition must be "reassign" or "team_queue"');
    }
    let effectiveAt = null;
    if (body.effective_at !== undefined && body.effective_at !== null && body.effective_at !== '') {
      if (!isIsoTimestamp(body.effective_at)) {
        throw new HttpError(400, 'effective_at must be an ISO-8601 timestamp');
      }
      effectiveAt = new Date(body.effective_at).toISOString();
    }
    const reassignTo = typeof body.reassign_to_employee_id === 'string' && body.reassign_to_employee_id.trim()
      ? body.reassign_to_employee_id.trim()
      : null;
    if (disposition === 'reassign' && !reassignTo) {
      throw new HttpError(400, 'reassign_to_employee_id is required when task_disposition is "reassign"');
    }
    if (disposition !== 'reassign' && reassignTo) {
      throw new HttpError(400, 'reassign_to_employee_id is only allowed with task_disposition "reassign"');
    }
    return { reason, effective_at: effectiveAt, task_disposition: disposition, reassign_to_employee_id: reassignTo };
  }

  async function terminateEmployee(id, body = {}, { actor = null } = {}) {
    const current = await requireEmployeeRow(id);
    assertTransition(current.state, 'terminating');
    const fields = normalizeTerminateBody(body);
    if (fields.reassign_to_employee_id) {
      if (fields.reassign_to_employee_id === id) {
        throw new HttpError(400, 'An employee cannot be reassigned to itself');
      }
      const target = await get('employees', fields.reassign_to_employee_id);
      if (!target) throw new HttpError(400, `Unknown reassign_to_employee_id: ${fields.reassign_to_employee_id}`);
    }
    const now = nowIso();
    const runtime = {
      ...(current.runtime || {}),
      termination_requested_at: now,
      effective_at: fields.effective_at,
      task_disposition: fields.task_disposition,
      reassign_to_employee_id: fields.reassign_to_employee_id,
    };
    const next = {
      ...current,
      state: 'terminating',
      desired_state: 'terminated',
      sync_state: 'pending',
      termination_reason: fields.reason,
      updated_at: now,
      runtime,
    };
    await put('employees', id, next);
    return recordLifecycle(next, {
      action: 'terminate',
      from: current.state,
      to: 'terminating',
      actor,
      now,
      extraEventData: {
        reason: fields.reason,
        effective_at: fields.effective_at,
        task_disposition: fields.task_disposition,
        reassign_to_employee_id: fields.reassign_to_employee_id,
      },
    });
  }

  async function reinstateEmployee(id, { actor = null } = {}) {
    const current = await requireEmployeeRow(id);
    if (current.state !== 'terminated') {
      throw new HttpError(409, `Illegal lifecycle transition: ${current.state} -> onboarding`, {
        from: current.state,
        to: 'onboarding',
        allowed: ALLOWED_TRANSITIONS[current.state] || [],
      }, 'illegal_transition');
    }
    if (!canReinstate(current)) {
      throw new HttpError(409, 'Reinstatement window (30 days) has expired', undefined, 'reinstate_expired');
    }
    const now = nowIso();
    const next = {
      ...current,
      state: 'onboarding',
      desired_state: 'onboarding',
      reported_state: null,
      sync_state: 'pending',
      terminated_at: null,
      termination_reason: null,
      offboard_checklist: {},
      updated_at: now,
      runtime: { ...(current.runtime || {}), reinstated_at: now, hire_requested_at: now },
    };
    await put('employees', id, next);
    return recordLifecycle(next, { action: 'reinstate', from: current.state, to: 'onboarding', actor, now });
  }

  async function archiveEmployee(id, { actor = null } = {}) {
    const current = await requireEmployeeRow(id);
    assertTransition(current.state, 'archived');
    const now = nowIso();
    const next = {
      ...current,
      state: 'archived',
      desired_state: 'archived',
      updated_at: now,
    };
    await put('employees', id, next);
    return recordLifecycle(next, { action: 'archive', from: current.state, to: 'archived', actor, now });
  }

  // --- Sync report ----------------------------------------------------------

  async function applySyncReport(body = {}, { actor = null } = {}) {
    await assertWritable();
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new HttpError(400, 'Body must be a JSON object');
    }
    const reportId = normalizeReportId(body.report_id);
    const existingReport = await get('sync_reports', reportId);
    if (existingReport) {
      const replay = { ...(existingReport.data || {}), idempotent: true };
      delete replay.events;
      return replay;
    }
    const unknownTopLevel = Object.keys(body).filter((k) => !REPORT_TOP_LEVEL_FIELDS.has(k));
    if (unknownTopLevel.length > 0) {
      throw new HttpError(400, `Unsupported top-level report fields: ${unknownTopLevel.sort().join(', ')}`);
    }
    const ackIds = normalizeAckChangeIds(body.ack_change_ids);
    // Staleness and lifecycle timestamps always use server receipt time. The
    // client's reported_at is informational only and cannot move the clock.
    const reportedAt = normalizeReportedAt(body.reported_at);
    const now = nowIso();
    const employeesInput = body.employees === undefined || body.employees === null ? [] : body.employees;
    if (!Array.isArray(employeesInput)) throw new HttpError(400, 'employees must be an array');
    const discoveredInput = body.discovered_agents === undefined || body.discovered_agents === null
      ? []
      : body.discovered_agents;
    if (!Array.isArray(discoveredInput)) throw new HttpError(400, 'discovered_agents must be an array');

    const applied = [];
    const rejected = [];
    const conflicts = [];
    const events = [];
    const employeeResults = [];
    const employees = await list('employees');
    const changes = await list('sync_changes');

    // Acks are idempotent by change_id.
    for (const changeId of ackIds) {
      const row = changes.find((c) => c.id === changeId);
      if (!row) {
        rejected.push({ ref: changeId, reason: 'change_not_found' });
        continue;
      }
      if (row.acked_at) {
        applied.push({ change_id: changeId, acked: true, already_acked: true, acked_at: row.acked_at });
        continue;
      }
      row.acked_at = now;
      row.acked_by = reportId;
      await put('sync_changes', row.id, row);
      applied.push({ change_id: changeId, acked: true, acked_at: now });
    }

    const seenEmployeeIds = new Set();
    for (let index = 0; index < employeesInput.length; index += 1) {
      const entry = employeesInput[index];
      const check = checkReportEmployeeEntry(entry, index);
      if (!check.ok) {
        rejected.push({ ref: check.ref, reason: check.reason, ...(check.fields ? { fields: check.fields } : {}), ...(check.value !== undefined ? { value: check.value } : {}) });
        continue;
      }
      let current = null;
      if (check.employee_id) {
        current = employees.find((e) => e.id === check.employee_id) || null;
        if (current && check.agent_handle && current.agent_handle && current.agent_handle !== check.agent_handle) {
          rejected.push({ ref: check.employee_id, reason: 'agent_handle_mismatch' });
          continue;
        }
      }
      if (!current && check.agent_handle) {
        current = employees.find((e) => e.agent_handle === check.agent_handle) || null;
      }
      if (!current) {
        rejected.push({ ref: check.employee_id || check.agent_handle, reason: 'employee_not_found' });
        continue;
      }
      if (seenEmployeeIds.has(current.id)) {
        rejected.push({ ref: current.id, reason: 'duplicate_employee_entry' });
        continue;
      }
      seenEmployeeIds.add(current.id);

      const runtime = { ...(current.runtime || {}) };
      if (entry.last_heartbeat_at !== undefined) runtime.last_heartbeat_at = entry.last_heartbeat_at;
      if (entry.key_count !== undefined) runtime.key_count = Math.trunc(Number(entry.key_count));
      if (entry.keys_revoked !== undefined) runtime.keys_revoked = Math.trunc(Number(entry.keys_revoked));
      if (entry.cost_monthly_usd !== undefined) runtime.cost_monthly_usd = Number(entry.cost_monthly_usd);
      if (entry.notes !== undefined) runtime.notes = entry.notes;
      runtime.reported_at = reportedAt || now;

      const next = { ...current, runtime, last_synced_at: now, updated_at: now };
      const reported = entry.reported_state ?? null;
      const errorText = entry.error || entry.sync_error || null;
      let eventType = null;
      let eventData = {};
      let rejectReason = null;
      let drift = false;

      if (reported === 'error' || reported === 'failed' || errorText) {
        next.reported_state = reported || 'error';
        next.sync_state = 'error';
        runtime.last_error = String(errorText || 'reported failure').slice(0, 500);
        eventType = 'employee.sync_failed';
        eventData = { error: runtime.last_error };
      } else if (current.state === 'onboarding' && reported === 'active') {
        next.state = 'active';
        next.desired_state = 'active';
        next.reported_state = 'active';
        next.activated_at = now;
        next.sync_state = 'in_sync';
        eventType = 'employee.activated';
        eventData = { from: 'onboarding', to: 'active' };
      } else if (current.state === 'terminating' && reported === 'terminated') {
        const evaluation = evaluateTerminationConfirmation(entry, { now });
        next.offboard_checklist = normalizeChecklist(entry.offboard_checklist);
        next.reported_state = 'terminated';
        if (evaluation.ok) {
          next.state = 'terminated';
          next.desired_state = 'terminated';
          next.terminated_at = now;
          next.sync_state = 'in_sync';
          runtime.termination_confirmed_at = now;
          eventType = 'employee.terminated';
          eventData = { from: 'terminating', to: 'terminated', checklist: next.offboard_checklist };
        } else {
          next.sync_state = 'drift';
          rejectReason = {
            ref: current.id,
            reason: 'termination_not_confirmed',
            missing: evaluation.missing,
            live_keys: evaluation.live_keys,
          };
          eventType = 'employee.drift_detected';
          eventData = { reason: 'termination_not_confirmed', missing: evaluation.missing, live_keys: evaluation.live_keys };
          drift = true;
        }
      } else if (reported && reported !== current.state && reported !== current.desired_state) {
        next.reported_state = reported;
        next.sync_state = 'drift';
        eventType = 'employee.drift_detected';
        eventData = { reason: 'reported_state_mismatch', desired_state: current.desired_state, reported_state: reported };
        drift = true;
      } else {
        if (reported) next.reported_state = reported;
        if (reported && reported !== next.desired_state) {
          next.sync_state = 'pending';
        } else {
          next.sync_state = 'in_sync';
        }
      }

      await put('employees', current.id, next);
      if (rejectReason) rejected.push(rejectReason);
      if (eventType) {
        const event = await appendEvent({
          employee_id: current.id,
          type: eventType,
          actor,
          data: eventData,
          at: now,
        });
        events.push({ employee_id: current.id, type: eventType, data: eventData, event });
      }
      await appendChange({
        entity: 'employee',
        entity_id: current.id,
        op: 'update',
        payload: employeeOut(next),
        actor,
        at: now,
      });
      const out = employeeOut(next);
      applied.push({
        ref: check.employee_id || check.agent_handle,
        employee_id: out.id,
        agent_handle: out.agent_handle,
        state: out.state,
        desired_state: out.desired_state,
        reported_state: out.reported_state,
        sync_state: out.sync_state,
        drift,
      });
      employeeResults.push({
        employee_id: out.id,
        agent_handle: out.agent_handle,
        state: out.state,
        desired_state: out.desired_state,
        reported_state: out.reported_state,
        sync_state: out.sync_state,
        last_synced_at: out.last_synced_at,
      });
      // Keep the in-memory list fresh for duplicate/agent_handle lookups below.
      const idx = employees.findIndex((e) => e.id === current.id);
      if (idx >= 0) employees[idx] = next;
    }

    for (let index = 0; index < discoveredInput.length; index += 1) {
      let agent;
      try {
        agent = normalizeDiscoveredAgent(discoveredInput[index], index);
      } catch (err) {
        if (err instanceof HttpError) {
          rejected.push({ ref: `discovered_agents[${index}]`, reason: err.message });
          continue;
        }
        throw err;
      }
      const existing = employees.find((e) => e.agent_handle === agent.agent_handle);
      if (existing) {
        applied.push({
          ref: agent.agent_handle,
          agent_handle: agent.agent_handle,
          employee_id: existing.id,
          created: false,
          existing: true,
        });
        continue;
      }
      const id = newId('emp');
      const row = {
        id,
        display_name: agent.display_name,
        title: agent.title || 'Discovered agent',
        role_key: null,
        team_id: null,
        position_id: null,
        agent_handle: agent.agent_handle,
        state: 'draft',
        desired_state: 'draft',
        reported_state: agent.reported_state,
        sync_state: 'in_sync',
        last_synced_at: now,
        reports_to_employee_id: null,
        program: agent.program,
        model: agent.model,
        tools: agent.tools,
        budget_monthly_usd: null,
        budget_used_usd: 0,
        context_ref: null,
        instructions: null,
        runtime: { discovered: true, notes: agent.notes, reported_at: now },
        shared_agent_id: null,
        shared_agent_version: null,
        source: 'reported',
        hired_at: null,
        activated_at: null,
        paused_at: null,
        terminated_at: null,
        termination_reason: null,
        offboard_checklist: {},
        created_by: actor,
        created_at: now,
        updated_at: now,
      };
      try {
        await put('employees', id, row);
      } catch (err) {
        if (err instanceof HttpError && err.status === 409) {
          conflicts.push({ ref: agent.agent_handle, reason: 'agent_handle_taken' });
          continue;
        }
        throw err;
      }
      employees.push(row);
      await appendEvent({
        employee_id: id,
        type: 'employee.created',
        actor,
        data: { source: 'reported', agent_handle: agent.agent_handle },
        at: now,
      });
      await appendChange({
        entity: 'employee',
        entity_id: id,
        op: 'create',
        payload: employeeOut(row),
        actor,
        at: now,
      });
      applied.push({
        ref: agent.agent_handle,
        agent_handle: agent.agent_handle,
        employee_id: id,
        created: true,
        state: 'draft',
        desired_state: 'draft',
      });
      events.push({
        employee_id: id,
        type: 'employee.created',
        data: { source: 'reported', agent_handle: agent.agent_handle },
      });
    }

    await setSyncMeta({
      last_synced_at: now,
      last_report_id: reportId,
      last_report_at: now,
      client_reported_at: reportedAt || null,
      reported_by: actor,
      updated_at: now,
    });
    const summary = await refreshSummary();
    const latestChanges = await list('sync_changes');
    const maxVersion = latestChanges.reduce((max, c) => Math.max(max, Number(c.version) || 0), 0);
    const result = {
      report_id: reportId,
      applied,
      rejected,
      conflicts,
      next_cursor: encodeCursor(maxVersion),
      employees: employeeResults,
      sync_state: {
        last_synced_at: now,
        stale: false,
        pending_changes: summary.pending_changes ?? 0,
        drift_count: summary.drift_count ?? 0,
      },
      events,
    };
    // Store the applied result without the transient event list so an
    // idempotent replay cannot re-emit webhook side effects.
    const stored = { ...result };
    delete stored.events;
    await put('sync_reports', reportId, { id: reportId, data: stored, created_at: now });
    return result;
  }

  async function recordUsage(body = {}, { actor = null } = {}) {
    await assertWritable();
    const fields = normalizeUsageInput(body);
    const employee = await get('employees', fields.employee_id);
    if (!employee) throw notFound('Employee');
    const now = nowIso();
    const periodId = `use_${sha256Hex(`${fields.employee_id}|${fields.period_start}|${fields.period_end}`).slice(0, 20)}`;
    const existing = await get('usage', periodId);
    const row = {
      id: periodId,
      employee_id: fields.employee_id,
      period_start: fields.period_start,
      period_end: fields.period_end,
      cost_usd: fields.cost_usd,
      tokens: fields.tokens,
      source: fields.source,
      note: fields.note,
      recorded_at: now,
    };
    await put('usage', periodId, row);
    const allUsage = (await list('usage')).filter((u) => u.employee_id === fields.employee_id);
    const used = allUsage.reduce((sum, u) => sum + (Number(u.cost_usd) || 0), 0);
    const nextEmployee = { ...employee, budget_used_usd: used, updated_at: now };
    await put('employees', employee.id, nextEmployee);
    await appendEvent({
      employee_id: employee.id,
      type: 'employee.usage_reported',
      actor,
      data: { period_id: periodId, period_start: fields.period_start, period_end: fields.period_end, cost_usd: fields.cost_usd },
      at: now,
    });
    await refreshSummary();
    return { recorded: true, period_id: periodId, updated: Boolean(existing), employee_id: employee.id };
  }

  // --- Drift / stale --------------------------------------------------------

  async function runDriftScan({ now = nowIso() } = {}) {
    await assertWritable();
    const nowMs = Date.parse(now);
    const employees = await list('employees');
    const events = [];
    let changed = false;
    for (const current of employees) {
      if (shouldAutoArchive(current, nowMs)) {
        const next = { ...current, state: 'archived', desired_state: 'archived', updated_at: now };
        await put('employees', current.id, next);
        const event = await appendEvent({
          employee_id: current.id,
          type: 'employee.archived',
          actor: 'system',
          data: { reason: 'auto_archive_after_30_days' },
          at: now,
        });
        await appendChange({ entity: 'employee', entity_id: current.id, op: 'update', payload: employeeOut(next), actor: 'system', at: now });
        events.push({ employee_id: current.id, type: 'employee.archived', data: { reason: 'auto_archive_after_30_days' }, event });
        changed = true;
        continue;
      }
      if (current.state === 'onboarding' && isOlderThan(current.hired_at, STALE_AFTER_MS, nowMs)
        && current.sync_state !== 'drift') {
        const next = { ...current, sync_state: 'drift', updated_at: now };
        await put('employees', current.id, next);
        const event = await appendEvent({
          employee_id: current.id,
          type: 'employee.drift_detected',
          actor: 'system',
          data: { reason: 'onboarding_unconfirmed', minutes: minutesSince(current.hired_at, nowMs) },
          at: now,
        });
        await appendChange({ entity: 'employee', entity_id: current.id, op: 'update', payload: employeeOut(next), actor: 'system', at: now });
        events.push({ employee_id: current.id, type: 'employee.drift_detected', data: { reason: 'onboarding_unconfirmed' }, event });
        changed = true;
        continue;
      }
      if (current.state === 'terminating') {
        const requestedAt = current.runtime?.termination_requested_at || current.updated_at;
        if (isOlderThan(requestedAt, STALE_AFTER_MS, nowMs) && current.sync_state !== 'drift') {
          const next = { ...current, sync_state: 'drift', updated_at: now };
          await put('employees', current.id, next);
          const event = await appendEvent({
            employee_id: current.id,
            type: 'employee.drift_detected',
            actor: 'system',
            data: { reason: 'termination_unconfirmed', minutes: minutesSince(requestedAt, nowMs) },
            at: now,
          });
          await appendChange({ entity: 'employee', entity_id: current.id, op: 'update', payload: employeeOut(next), actor: 'system', at: now });
          events.push({ employee_id: current.id, type: 'employee.drift_detected', data: { reason: 'termination_unconfirmed' }, event });
          changed = true;
        }
      }
    }
    if (changed) await refreshSummary();
    return events;
  }

  async function getSyncStatus({ now = nowIso(), scan = true } = {}) {
    const events = scan ? await runDriftScan({ now }) : [];
    const nowMs = Date.parse(now);
    const [summary, syncMeta, employees] = await Promise.all([
      getSummary(),
      getSyncMeta(),
      list('employees'),
    ]);
    const lastSyncedAt = syncMeta.last_synced_at || summary.last_sync_at || null;
    const stale = isStale(lastSyncedAt, nowMs);
    const drift = [];
    for (const e of employees) {
      if (e.sync_state === 'drift') {
        drift.push({
          type: 'employee_drift',
          employee_id: e.id,
          display_name: e.display_name,
          state: e.state,
          desired_state: e.desired_state,
          reported_state: e.reported_state ?? null,
          sync_state: e.sync_state,
        });
      }
    }
    if (stale) {
      drift.push({
        type: 'sync_stale',
        entity: 'workspace',
        last_synced_at: lastSyncedAt,
        stale_after_minutes: 15,
      });
    }
    const unconfirmedTerminations = employees
      .filter((e) => e.state === 'terminating')
      .map((e) => {
        const requestedAt = e.runtime?.termination_requested_at || e.updated_at;
        const minutes = minutesSince(requestedAt, nowMs);
        return {
          employee_id: e.id,
          display_name: e.display_name,
          termination_requested_at: requestedAt,
          minutes_since: minutes,
          overdue: minutes !== null && minutes >= 15,
          sync_state: e.sync_state,
        };
      });
    return {
      last_synced_at: lastSyncedAt,
      stale,
      stale_after_minutes: 15,
      pull_interval_seconds: PULL_INTERVAL_SECONDS,
      pending_changes: summary.pending_changes ?? 0,
      drift,
      drift_count: Math.max(drift.length, summary.drift_count ?? 0),
      unconfirmed_terminations: unconfirmedTerminations,
      alerts: Array.isArray(summary.alerts) ? summary.alerts : [],
      version: summary.version ?? null,
      generated_at: now,
      _events: events,
    };
  }

  async function getEmployeeDetail(id) {
    const row = await get('employees', id);
    if (!row) return null;
    const employee = employeeOut(row);
    const [teams, positions, employees, edges, events, contracts] = await Promise.all([
      list('teams'), list('positions'), list('employees'), list('reporting_edges'), list('employee_events'), list('contracts'),
    ]);
    const team = teams.find((t) => t.id === employee.team_id) || null;
    const position = positions.find((p) => p.id === employee.position_id) || null;
    const manager = employee.reports_to_employee_id
      ? employees.find((e) => e.id === employee.reports_to_employee_id) || null
      : null;
    const directReports = employees.filter((e) => e.reports_to_employee_id === id).map(employeeOut);
    const employeeEdges = edges.filter((e) => e.employee_id === id).map(edgeOut);
    const employeeEvents = events.filter((e) => e.employee_id === id).map(eventOut)
      .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
    const employeeContracts = contracts.filter((c) => c.employee_id === id).map(contractOut);
    return {
      ...employee,
      team: teamOut(team),
      position: positionOut(position),
      manager: manager ? { id: manager.id, display_name: manager.display_name, title: manager.title } : null,
      direct_reports: directReports,
      reporting_edges: employeeEdges,
      contracts: employeeContracts,
      events: employeeEvents,
    };
  }

  // --- Edges / contracts / logs ---------------------------------------------

  async function listReportingEdges() {
    return (await list('reporting_edges')).map(edgeOut);
  }

  async function listContracts() {
    return (await list('contracts')).map(contractOut);
  }

  async function createContract(body, { actor = null } = {}) {
    await assertWritable();
    const employeeId = body?.employee_id;
    if (typeof employeeId !== 'string' || !employeeId) throw new HttpError(400, 'employee_id is required');
    await requireEmployee(employeeId, 'employee_id');
    const now = nowIso();
    const row = {
      id: newId('ctr'),
      employee_id: employeeId,
      type: typeof body.type === 'string' ? body.type : 'engagement',
      terms_ref: typeof body.terms_ref === 'string' ? body.terms_ref : null,
      start_date: typeof body.start_date === 'string' ? body.start_date : null,
      end_date: typeof body.end_date === 'string' ? body.end_date : null,
      status: typeof body.status === 'string' ? body.status : 'active',
      created_at: now,
      updated_at: now,
    };
    await put('contracts', row.id, row);
    await appendChange({ entity: 'contract', entity_id: row.id, op: 'create', payload: contractOut(row), actor, at: now });
    await refreshSummary();
    return contractOut(row);
  }

  async function listEmployeeEvents({ employee_id = null, limit = 200 } = {}) {
    let rows = (await list('employee_events')).map(eventOut);
    if (employee_id) rows = rows.filter((e) => e.employee_id === employee_id);
    rows.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
    return rows.slice(0, limit);
  }

  async function listSyncChanges({ limit = 500 } = {}) {
    const rows = (await list('sync_changes')).map(syncChangeOut);
    rows.sort((a, b) => Number(a.version || 0) - Number(b.version || 0));
    return rows.slice(0, limit);
  }

  // --- Chart / export / import ----------------------------------------------

  async function getChart() {
    const [org, teams, positions, employees, edges] = await Promise.all([
      getOrg(), list('teams'), list('positions'), list('employees'), list('reporting_edges'),
    ]);
    return buildOrgChart({ org, teams, positions, employees, edges });
  }

  async function exportData(workspace) {
    const [org, teams, positions, employees, edges, contracts, events, syncChanges] = await Promise.all([
      getOrg(),
      list('teams'),
      list('positions'),
      list('employees'),
      list('reporting_edges'),
      list('contracts'),
      list('employee_events'),
      list('sync_changes'),
    ]);
    return buildExport({
      workspace,
      org,
      teams,
      positions,
      employees,
      edges,
      contracts,
      events,
      syncChanges,
    });
  }

  async function importData(payload, { mode = 'replace', actor = null } = {}) {
    await assertWritable();
    const normalizedMode = mode === 'merge' ? 'merge' : 'replace';
    let existing = null;
    if (normalizedMode === 'merge') {
      const [teams, positions, employees] = await Promise.all([
        list('teams'), list('positions'), list('employees'),
      ]);
      existing = { teams, positions, employees };
    }
    const data = validateImportPayload(payload, { existing });
    if (normalizedMode === 'replace') {
      await adapter.replaceAll(data);
    } else {
      await adapter.setSingleton('org', data.org);
      for (const [collection, rows] of [
        ['teams', data.teams],
        ['positions', data.positions],
        ['employees', data.employees],
        ['reporting_edges', data.reporting_edges],
        ['contracts', data.contracts],
        ['employee_events', data.employee_events],
        ['sync_changes', data.sync_changes],
      ]) {
        for (const row of rows) await put(collection, row.id, row);
      }
    }
    await refreshSummary();
    return {
      mode: normalizedMode,
      imported: {
        org: 1,
        teams: data.teams.length,
        positions: data.positions.length,
        employees: data.employees.length,
        reporting_edges: data.reporting_edges.length,
        contracts: data.contracts.length,
        employee_events: data.employee_events.length,
        sync_changes: data.sync_changes.length,
      },
      actor,
    };
  }

  // --- Seed helper ----------------------------------------------------------

  // Idempotent fixture used by scripts/seed-workforce.mjs and tests: one org, three teams,
  // six positions, six employees and two reporting edges. Refuses to run on a non-empty org
  // unless reset is requested.
  async function seedDefaultOrg({ reset = false } = {}) {
    await assertWritable();
    const [existingEmployees, existingTeams] = await Promise.all([list('employees'), list('teams')]);
    if ((existingEmployees.length > 0 || existingTeams.length > 0) && !reset) {
      throw conflict('Workspace already has org data; pass reset=true to replace the seed fixture');
    }
    if (reset) {
      await adapter.replaceAll({
        org: {
          name: 'Tenon Crew',
          timezone: 'UTC',
          currency: 'USD',
          created_at: nowIso(),
          updated_at: nowIso(),
        },
        teams: [],
        positions: [],
        employees: [],
        reporting_edges: [],
        contracts: [],
        employee_events: [],
        sync_changes: [],
      });
    }
    const now = nowIso();
    await adapter.setSingleton('org', {
      name: 'Tenon Crew',
      timezone: 'UTC',
      currency: 'USD',
      created_at: now,
      updated_at: now,
    });

    const teams = [
      { id: 'team_leadership', name: 'Leadership', slug: 'leadership', charter: 'Sets direction and keeps the crew aligned.' },
      { id: 'team_research', name: 'Research', slug: 'research', charter: 'Finds evidence and turns it into decisions.' },
      { id: 'team_delivery', name: 'Delivery', slug: 'delivery', charter: 'Builds, verifies and ships the work.' },
    ];
    for (const t of teams) {
      await put('teams', t.id, {
        id: t.id, name: t.name, slug: t.slug, parent_team_id: null, lead_employee_id: null,
        charter: t.charter, created_at: now, updated_at: now,
      });
    }

    const positions = [
      { id: 'pos_chief_of_staff', team_id: 'team_leadership', title: 'Chief of Staff', role_key: 'chief-of-staff', reports_to_position_id: null, default_spec: { program: 'openclaw', model: 'default', tools: ['tasks', 'memory'], budget_monthly_usd: 200 } },
      { id: 'pos_research_lead', team_id: 'team_research', title: 'Research Lead', role_key: 'researcher', reports_to_position_id: 'pos_chief_of_staff', default_spec: { program: 'openclaw', model: 'default', tools: ['web_search'], budget_monthly_usd: 150 } },
      { id: 'pos_research_analyst', team_id: 'team_research', title: 'Research Analyst', role_key: 'researcher', reports_to_position_id: 'pos_research_lead', default_spec: { program: 'openclaw', model: 'default', tools: ['web_search'], budget_monthly_usd: 100 } },
      { id: 'pos_delivery_lead', team_id: 'team_delivery', title: 'Delivery Lead', role_key: 'developer', reports_to_position_id: 'pos_chief_of_staff', default_spec: { program: 'openclaw', model: 'default', tools: ['github', 'tasks'], budget_monthly_usd: 200 } },
      { id: 'pos_qa', team_id: 'team_delivery', title: 'QA Engineer', role_key: 'qa', reports_to_position_id: 'pos_delivery_lead', default_spec: { program: 'openclaw', model: 'default', tools: ['browser', 'tasks'], budget_monthly_usd: 120 } },
      { id: 'pos_backend', team_id: 'team_delivery', title: 'Backend Engineer', role_key: 'developer', reports_to_position_id: 'pos_delivery_lead', default_spec: { program: 'openclaw', model: 'default', tools: ['github', 'tasks'], budget_monthly_usd: 180 } },
    ];
    for (const p of positions) {
      await put('positions', p.id, {
        id: p.id, team_id: p.team_id, title: p.title, role_key: p.role_key,
        reports_to_position_id: p.reports_to_position_id, status: 'open',
        default_spec: p.default_spec, created_at: now, updated_at: now,
      });
    }

    const employees = [
      { id: 'emp_ada', display_name: 'Ada', title: 'Chief of Staff', role_key: 'chief-of-staff', team_id: 'team_leadership', position_id: 'pos_chief_of_staff', reports_to_employee_id: null, agent_handle: 'ada', model: 'default', tools: ['tasks', 'memory'], budget_monthly_usd: 200 },
      { id: 'emp_grace', display_name: 'Grace', title: 'Research Lead', role_key: 'researcher', team_id: 'team_research', position_id: 'pos_research_lead', reports_to_employee_id: 'emp_ada', agent_handle: 'grace', model: 'default', tools: ['web_search'], budget_monthly_usd: 150 },
      { id: 'emp_linus', display_name: 'Linus', title: 'Research Analyst', role_key: 'researcher', team_id: 'team_research', position_id: 'pos_research_analyst', reports_to_employee_id: 'emp_grace', agent_handle: 'linus', model: 'default', tools: ['web_search'], budget_monthly_usd: 100 },
      { id: 'emp_mira', display_name: 'Mira', title: 'Delivery Lead', role_key: 'developer', team_id: 'team_delivery', position_id: 'pos_delivery_lead', reports_to_employee_id: null, agent_handle: 'mira', model: 'default', tools: ['github', 'tasks'], budget_monthly_usd: 200 },
      { id: 'emp_kit', display_name: 'Kit', title: 'QA Engineer', role_key: 'qa', team_id: 'team_delivery', position_id: 'pos_qa', reports_to_employee_id: null, agent_handle: 'kit', model: 'default', tools: ['browser', 'tasks'], budget_monthly_usd: 120 },
      { id: 'emp_bob', display_name: 'Bob', title: 'Backend Engineer', role_key: 'developer', team_id: 'team_delivery', position_id: 'pos_backend', reports_to_employee_id: null, agent_handle: 'bob', model: 'default', tools: ['github', 'tasks'], budget_monthly_usd: 180 },
    ];
    for (const e of employees) {
      await put('employees', e.id, {
        id: e.id,
        display_name: e.display_name,
        title: e.title,
        role_key: e.role_key,
        team_id: e.team_id,
        position_id: e.position_id,
        agent_handle: e.agent_handle,
        state: 'active',
        desired_state: 'active',
        reported_state: 'active',
        sync_state: 'in_sync',
        last_synced_at: now,
        reports_to_employee_id: e.reports_to_employee_id,
        program: 'openclaw',
        model: e.model,
        tools: e.tools,
        budget_monthly_usd: e.budget_monthly_usd,
        budget_used_usd: 0,
        context_ref: null,
        instructions: null,
        runtime: {},
        shared_agent_id: null,
        shared_agent_version: null,
        source: 'manual',
        hired_at: now,
        activated_at: now,
        paused_at: null,
        terminated_at: null,
        termination_reason: null,
        offboard_checklist: {},
        created_by: 'seed',
        created_at: now,
        updated_at: now,
      });
    }
    // Exactly two reporting edges in the M0 fixture: Grace -> Ada and Linus -> Grace.
    // The other seats get their manager from the position hierarchy on the chart.
    const edges = [
      { id: 'edge_grace_ada', employee_id: 'emp_grace', manager_employee_id: 'emp_ada' },
      { id: 'edge_linus_grace', employee_id: 'emp_linus', manager_employee_id: 'emp_grace' },
    ];
    for (const edge of edges) {
      await put('reporting_edges', edge.id, {
        id: edge.id,
        employee_id: edge.employee_id,
        manager_employee_id: edge.manager_employee_id,
        kind: 'line',
        effective_from: now,
        effective_to: null,
        reason: 'seed fixture',
        created_at: now,
      });
    }
    for (const p of positions) {
      await put('positions', p.id, {
        id: p.id, team_id: p.team_id, title: p.title, role_key: p.role_key,
        reports_to_position_id: p.reports_to_position_id, status: 'filled',
        default_spec: p.default_spec, created_at: now, updated_at: now,
      });
    }
    // Seed changes/events are intentionally minimal but give the UI real history.
    for (const e of employees) {
      await put('employee_events', `evt_seed_${e.id}`, {
        id: `evt_seed_${e.id}`,
        employee_id: e.id,
        type: 'employee.created',
        actor: 'seed',
        data: { state: 'active', seeded: true },
        created_at: now,
      });
    }
    await put('sync_changes', 'chg_seed_org', {
      id: 'chg_seed_org', entity: 'org', entity_id: 'org', op: 'create',
      payload: { seeded: true }, version: 1, created_at: now, acked_at: now, acked_by: 'seed',
    });
    await refreshSummary();
    return {
      org: 'Tenon Crew',
      teams: teams.length,
      positions: positions.length,
      employees: employees.length,
      reporting_edges: edges.length,
    };
  }

  return {
    workspaceId,
    getOrg,
    updateOrg,
    listTeams,
    getTeam,
    createTeam,
    updateTeam,
    deleteTeam,
    listPositions,
    getPosition,
    createPosition,
    updatePosition,
    listEmployees,
    getEmployee,
    getEmployeeDetail,
    createEmployee,
    updateEmployee,
    listReportingEdges,
    listContracts,
    createContract,
    listEmployeeEvents,
    listSyncChanges,
    getChart,
    getSummary,
    refreshSummary,
    getSyncMeta,
    setSyncMeta,
    hireEmployee,
    pauseEmployee,
    resumeEmployee,
    terminateEmployee,
    reinstateEmployee,
    archiveEmployee,
    applySyncReport,
    recordUsage,
    runDriftScan,
    getSyncStatus,
    exportData,
    importData,
    seedDefaultOrg,
    _internals: { appendChange, appendEvent, refreshPositionStatus },
  };
}
