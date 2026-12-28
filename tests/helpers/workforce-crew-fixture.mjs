// Shared fixture for the M0.2 crew copy tests: 14 employees, 6 teams, 14 positions,
// 20 reporting edges (13 active + 7 ended). The prompts are multi-line/unicode so a
// byte-identical copy is meaningful.
import { sha256Hex } from '../../lib/core.mjs';

const FIXED_NOW = '2026-12-20T12:00:00.000Z';

function promptFor(i, name) {
  return [
    `You are ${name}, seat ${i}.`,
    '',
    'Rules:',
    `  - keep quotes "straight" and 'single'`,
    `  - preserve backslashes \\n and tabs\t`,
    `  - emoji: 🚀 / ✓`,
    '',
    `Prompt-${String(i).padStart(2, '0')}-end`,
  ].join('\n');
}

const TEAMS = [
  { id: 'team_leadership', name: 'Leadership', slug: 'leadership', parent: null, lead: 'emp_01' },
  { id: 'team_research', name: 'Research', slug: 'research', parent: 'team_leadership', lead: 'emp_02' },
  { id: 'team_delivery', name: 'Delivery', slug: 'delivery', parent: 'team_leadership', lead: 'emp_04' },
  { id: 'team_growth', name: 'Growth', slug: 'growth', parent: 'team_leadership', lead: 'emp_07' },
  { id: 'team_ops', name: 'Ops', slug: 'ops', parent: 'team_delivery', lead: 'emp_09' },
  { id: 'team_support', name: 'Support', slug: 'support', parent: 'team_ops', lead: 'emp_10' },
];

const POSITIONS = [
  { id: 'pos_01', team: 'team_leadership', title: 'Chief of Staff', role: 'chief-of-staff', reports: null },
  { id: 'pos_02', team: 'team_research', title: 'Research Lead', role: 'researcher', reports: 'pos_01' },
  { id: 'pos_03', team: 'team_research', title: 'Researcher', role: 'researcher', reports: 'pos_02' },
  { id: 'pos_04', team: 'team_delivery', title: 'Delivery Lead', role: 'developer', reports: 'pos_01' },
  { id: 'pos_05', team: 'team_delivery', title: 'Backend Engineer', role: 'developer', reports: 'pos_04' },
  { id: 'pos_06', team: 'team_delivery', title: 'Frontend Engineer', role: 'developer', reports: 'pos_04' },
  { id: 'pos_07', team: 'team_growth', title: 'Growth Lead', role: 'growth', reports: 'pos_01' },
  { id: 'pos_08', team: 'team_growth', title: 'Growth Analyst', role: 'growth', reports: 'pos_07' },
  { id: 'pos_09', team: 'team_ops', title: 'Ops Lead', role: 'ops', reports: 'pos_04' },
  { id: 'pos_10', team: 'team_support', title: 'Support Lead', role: 'support', reports: 'pos_09' },
  { id: 'pos_11', team: 'team_support', title: 'Support Agent', role: 'support', reports: 'pos_10' },
  { id: 'pos_12', team: 'team_delivery', title: 'QA Engineer', role: 'qa', reports: 'pos_04' },
  { id: 'pos_13', team: 'team_delivery', title: 'Designer', role: 'designer', reports: 'pos_04' },
  { id: 'pos_14', team: 'team_research', title: 'Data Analyst', role: 'researcher', reports: 'pos_02' },
];

const EMPLOYEES = [
  { id: 'emp_01', name: 'Ada', title: 'Chief of Staff', role: 'chief-of-staff', team: 'team_leadership', pos: 'pos_01', state: 'active', handle: 'ada' },
  { id: 'emp_02', name: 'Grace', title: 'Research Lead', role: 'researcher', team: 'team_research', pos: 'pos_02', state: 'active', handle: 'grace' },
  { id: 'emp_03', name: 'Linus', title: 'Researcher', role: 'researcher', team: 'team_research', pos: 'pos_03', state: 'active', handle: 'linus' },
  { id: 'emp_04', name: 'Mira', title: 'Delivery Lead', role: 'developer', team: 'team_delivery', pos: 'pos_04', state: 'active', handle: 'mira' },
  { id: 'emp_05', name: 'Bob', title: 'Backend Engineer', role: 'developer', team: 'team_delivery', pos: 'pos_05', state: 'active', handle: 'bob' },
  { id: 'emp_06', name: 'Kit', title: 'Frontend Engineer', role: 'developer', team: 'team_delivery', pos: 'pos_06', state: 'active', handle: 'kit' },
  { id: 'emp_07', name: 'Quinn', title: 'Growth Lead', role: 'growth', team: 'team_growth', pos: 'pos_07', state: 'active', handle: 'quinn' },
  { id: 'emp_08', name: 'Suds', title: 'Growth Analyst', role: 'growth', team: 'team_growth', pos: 'pos_08', state: 'active', handle: 'suds' },
  { id: 'emp_09', name: 'Otto', title: 'Ops Lead', role: 'ops', team: 'team_ops', pos: 'pos_09', state: 'active', handle: 'otto' },
  { id: 'emp_10', name: 'Jess', title: 'Support Lead', role: 'support', team: 'team_support', pos: 'pos_10', state: 'onboarding', handle: 'jess' },
  { id: 'emp_11', name: 'Old Timer', title: 'Support Agent', role: 'support', team: 'team_support', pos: 'pos_11', state: 'terminated', handle: 'oldtimer' },
  { id: 'emp_12', name: 'Vera', title: 'QA Engineer', role: 'qa', team: 'team_delivery', pos: 'pos_12', state: 'active', handle: 'vera' },
  { id: 'emp_13', name: 'Nimbus', title: 'Designer', role: 'designer', team: 'team_delivery', pos: 'pos_13', state: 'active', handle: 'nimbus' },
  { id: 'emp_14', name: 'Cipher', title: 'Data Analyst', role: 'researcher', team: 'team_research', pos: 'pos_14', state: 'active', handle: 'cipher' },
];

const ACTIVE_EDGES = [
  ['edge_a01', 'emp_02', 'emp_01', 'line'],
  ['edge_a02', 'emp_03', 'emp_02', 'line'],
  ['edge_a03', 'emp_04', 'emp_01', 'line'],
  ['edge_a04', 'emp_05', 'emp_04', 'line'],
  ['edge_a05', 'emp_06', 'emp_04', 'line'],
  ['edge_a06', 'emp_07', 'emp_01', 'line'],
  ['edge_a07', 'emp_08', 'emp_07', 'line'],
  ['edge_a08', 'emp_09', 'emp_04', 'line'],
  ['edge_a09', 'emp_10', 'emp_09', 'line'],
  ['edge_a10', 'emp_12', 'emp_04', 'line'],
  ['edge_a11', 'emp_13', 'emp_04', 'line'],
  ['edge_a12', 'emp_14', 'emp_02', 'line'],
  ['edge_a13', 'emp_06', 'emp_02', 'dotted'],
];

const ENDED_EDGES = [
  ['edge_e01', 'emp_11', 'emp_09', 'line'],
  ['edge_e02', 'emp_11', 'emp_10', 'line'],
  ['edge_e03', 'emp_05', 'emp_01', 'line'],
  ['edge_e04', 'emp_07', 'emp_04', 'line'],
  ['edge_e05', 'emp_13', 'emp_09', 'line'],
  ['edge_e06', 'emp_12', 'emp_01', 'line'],
  ['edge_e07', 'emp_08', 'emp_02', 'line'],
];

export function buildCrewFixturePayload({ quiesced = false } = {}) {
  const now = FIXED_NOW;
  const teams = TEAMS.map((t) => ({
    id: t.id,
    name: t.name,
    slug: t.slug,
    parent_team_id: t.parent,
    lead_employee_id: t.lead,
    charter: `${t.name} charter.`,
    created_at: now,
    updated_at: now,
  }));
  const positions = POSITIONS.map((p, i) => ({
    id: p.id,
    team_id: p.team,
    title: p.title,
    role_key: p.role,
    reports_to_position_id: p.reports,
    status: 'open',
    default_spec: {
      program: 'openclaw',
      model: 'default',
      tools: ['tasks', 'memory'],
      budget_monthly_usd: 100 + i * 10,
      instructions: promptFor(100 + i, `${p.title} seat`),
    },
    created_at: now,
    updated_at: now,
  }));
  const employees = EMPLOYEES.map((e, i) => {
    const terminated = e.state === 'terminated';
    // A quiesced crew has no onboarding/active/terminating employees: everyone not
    // terminated is paused. Ids, handles and reporting edges are unchanged.
    const state = quiesced && !terminated ? 'paused' : e.state;
    return {
      id: e.id,
      display_name: e.name,
      title: e.title,
      role_key: e.role,
      team_id: e.team,
      position_id: e.pos,
      agent_handle: e.handle,
      state,
      desired_state: state,
      reported_state: state === 'onboarding' ? null : state,
      sync_state: 'in_sync',
      last_synced_at: now,
      reports_to_employee_id: null,
      program: 'openclaw',
      model: 'default',
      tools: ['tasks', 'memory', `tool_${i}`],
      budget_monthly_usd: 100 + i * 10,
      budget_used_usd: i * 1.5,
      context_ref: i === 1 ? 'ctx_ref_grace' : null,
      instructions: promptFor(i + 1, e.name),
      runtime: { session_id: `sess_${i + 1}`, last_tool: 'tasks' },
      shared_agent_id: i === 0 ? 'sha_ada_1' : null,
      shared_agent_version: i === 0 ? '1' : null,
      source: 'manual',
      hired_at: now,
      activated_at: now,
      paused_at: null,
      terminated_at: terminated ? '2026-12-01T00:00:00.000Z' : null,
      termination_reason: terminated ? 'role closed' : null,
      offboard_checklist: terminated ? { revoke_keys: true } : {},
      created_by: 'fixture',
      created_at: now,
      updated_at: now,
    };
  });
  const activeEdges = ACTIVE_EDGES.map(([id, employee, manager, kind]) => ({
    id,
    employee_id: employee,
    manager_employee_id: manager,
    kind,
    effective_from: '2026-11-01T00:00:00.000Z',
    effective_to: null,
    reason: 'active reporting line',
    created_at: '2026-11-01T00:00:00.000Z',
  }));
  const endedEdges = ENDED_EDGES.map(([id, employee, manager, kind]) => ({
    id,
    employee_id: employee,
    manager_employee_id: manager,
    kind,
    effective_from: '2026-01-01T00:00:00.000Z',
    effective_to: '2026-10-31T00:00:00.000Z',
    reason: 'historical reporting line',
    created_at: '2026-01-01T00:00:00.000Z',
  }));
  return {
    format: 'tenon-workforce-export',
    format_version: 1,
    exported_at: now,
    workspace: null,
    org: {
      name: 'Spaces Gate Crew',
      timezone: 'UTC',
      currency: 'USD',
      created_at: now,
      updated_at: now,
    },
    teams,
    positions,
    employees,
    reporting_edges: [...activeEdges, ...endedEdges],
    contracts: [],
    employee_events: [],
    sync_changes: [],
  };
}

export async function seedCrewFixture(wf, { quiesced = false } = {}) {
  const payload = buildCrewFixturePayload({ quiesced });
  await wf.importData(payload, { mode: 'replace' });
  return payload;
}

// Hash of everything that must not change on the source workspace. Audit rows are
// deliberately excluded; the caller asserts the audit delta separately.
export function hashOrgData(data) {
  const sortById = (rows) => [...(rows || [])].sort((a, b) => String(a.id).localeCompare(String(b.id)));
  return sha256Hex(JSON.stringify({
    org: data.org || null,
    teams: sortById(data.teams),
    positions: sortById(data.positions),
    employees: sortById(data.employees),
    reporting_edges: sortById(data.reporting_edges),
    contracts: sortById(data.contracts),
    employee_events: sortById(data.employee_events),
    sync_changes: sortById(data.sync_changes),
    summary: data.summary || null,
  }));
}

export const FIXTURE_COUNTS = {
  teams: 6,
  positions: 14,
  employees: 14,
  reporting_edges: 20,
  edges_active: 13,
  edges_ended: 7,
};
