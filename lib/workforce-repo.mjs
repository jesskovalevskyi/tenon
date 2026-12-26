// Workspace-scoped Workforce repository. Business rules live here once; the SQLite and
// Firestore adapters only persist rows and collections.

import { HttpError, nowIso, newId } from './core.mjs';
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

  // --- Org ------------------------------------------------------------------

  async function updateOrg(body, { actor = null } = {}) {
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

  async function createContract(body, { actor = null } = {}) {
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
    createContract,
    listEmployeeEvents,
    listSyncChanges,
    getChart,
    getSummary,
    refreshSummary,
    exportData,
    importData,
    seedDefaultOrg,
    _internals: { appendChange, appendEvent, refreshPositionStatus },
  };
}
