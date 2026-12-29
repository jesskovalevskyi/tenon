// /w/public preview UI — pure HTML contract tests for renderPublicCrewPage.
// Covers roster/role rendering, reporting lines, brief previews, the import
// form's target picker, escaping and the no-personal-data boundary.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {
  SPACES_CSS,
  SPACES_UI_SCRIPT_BODY,
  renderPublicCrewPage,
} from '../spaces/ui.mjs';

const ctx = {
  user: { email: 'viewer@example.com', name: 'Viewer' },
  csrf: 'csrf-test-token',
};

function crewFixture() {
  return {
    name: 'Tenon Crew',
    created_by: 'owner@example.com',
    slug: 'public',
    teams: [
      { id: 'team_lead', name: 'Leadership', lead_employee_id: 'emp_jess', charter: 'Sets direction.' },
      { id: 'team_eng', name: 'Engineering', lead_employee_id: 'emp_quinn', charter: 'Builds and ships.' },
    ],
    positions: [
      { id: 'pos_1', title: 'Chief of Staff' },
      { id: 'pos_2', title: 'Engineering Manager' },
      { id: 'pos_3', title: 'Backend Developer' },
    ],
    employees: [
      {
        id: 'emp_jess',
        display_name: 'Jessica',
        title: 'Chief of Staff',
        team_id: 'team_lead',
        reports_to_employee_id: null,
        agent_handle: 'private-jess-handle',
        model: 'deepseek-v4.1-flash',
        tools: [],
        instructions: 'You are the chief of staff. You keep the crew aligned and route decisions to the owner. '.repeat(4),
      },
      {
        id: 'emp_quinn',
        display_name: 'Quinn',
        title: 'Engineering Manager',
        team_id: 'team_eng',
        reports_to_employee_id: 'emp_jess',
        agent_handle: 'private-quinn-handle',
        model: 'deepseek-v4.1-flash',
        tools: ['tasks'],
        instructions: 'Short brief.',
      },
      {
        id: 'emp_bob',
        display_name: 'Bob',
        title: 'Staff TL / Backend Developer',
        team_id: 'team_eng',
        reports_to_employee_id: null,
        agent_handle: 'private-bob-handle',
        model: 'deepseek-v4.1-flash',
        tools: [],
        instructions: '',
      },
    ],
    reporting_edges: [
      { employee_id: 'emp_quinn', manager_employee_id: 'emp_jess', kind: 'line' },
      { employee_id: 'emp_bob', manager_employee_id: 'emp_quinn', kind: 'line' },
      { employee_id: 'emp_jess', manager_employee_id: 'emp_quinn', kind: 'dotted' },
    ],
  };
}

const workspaces = [
  { id: 'ws_owner', name: 'Caller Co', slug: 'caller-co', role: 'owner' },
  { id: 'ws_admin', name: 'Admin Co', slug: 'admin-co', role: 'admin' },
  { id: 'ws_member', name: 'Member Co', slug: 'member-co', role: 'member' },
  { id: 'ws_viewer', name: 'Viewer Co', slug: 'viewer-co', role: 'viewer' },
  { id: 'ws_archived', name: 'Archived Co', slug: 'archived-co', role: 'owner', archived_at: '2026-12-01T00:00:00.000Z' },
  { id: 'ws_public', name: 'Public Crew', slug: 'public', role: 'owner' },
];

test('public crew preview: crew name, counts and read-only label', () => {
  const html = renderPublicCrewPage({ ctx, crew: crewFixture(), workspaces, csrf: ctx.csrf, idempotencyKey: 'imp_1' });
  assert.match(html, /^<!doctype html>/);
  assert.match(html, /Public crew · Read-only preview/);
  assert.match(html, /<h1>Tenon Crew<\/h1>/);
  assert.match(html, /3 roles · 2 teams · 3 positions · 3 reporting lines/);
  assert.doesNotMatch(html, /fonts\.googleapis|use\.typekit|<link[^>]+rel="stylesheet"/i);
});

test('public crew preview: teams show role counts and leads', () => {
  const html = renderPublicCrewPage({ ctx, crew: crewFixture(), workspaces });
  assert.match(html, /<h3 class="team-name">Leadership<\/h3>/);
  assert.match(html, /<span class="badge">1 role<\/span>/);
  assert.match(html, /<h3 class="team-name">Engineering<\/h3>/);
  assert.match(html, /<span class="badge">2 roles<\/span>/);
  assert.match(html, /<dt>Lead<\/dt><dd>Jessica<\/dd>/);
  assert.match(html, /<dt>Lead<\/dt><dd>Quinn<\/dd>/);
  assert.match(html, /Sets direction\./);
});

test('public crew preview: roles show title, team, reporting line and brief preview', () => {
  const html = renderPublicCrewPage({ ctx, crew: crewFixture(), workspaces });
  assert.match(html, /<h3 class="role-name">Jessica<\/h3>/);
  assert.match(html, /<p class="role-title">Chief of Staff<\/p>/);
  assert.match(html, /<span class="badge badge-team">Leadership<\/span>/);
  assert.match(html, /<span class="badge badge-team">Engineering<\/span>/);
  // Quinn reports to Jessica via reports_to_employee_id; Bob only via a reporting edge.
  assert.match(html, /<dt>Reports to<\/dt><dd>Jessica<\/dd>/);
  assert.match(html, /<dt>Reports to<\/dt><dd>Quinn<\/dd>/);
  // The dotted edge must not override Jessica's top-of-line position.
  assert.match(html, /<h3 class="role-name">Jessica<\/h3>[\s\S]*?<dt>Reports to<\/dt><dd>—<\/dd>/);
  assert.match(html, /class="role-brief-preview">You are the chief of staff\./);
  assert.match(html, /Read full brief/);
  assert.match(html, /<pre class="brief">/);
  assert.match(html, /class="role-brief-preview">Short brief\.<\/p>/);
  assert.match(html, /No brief yet\./);
  assert.match(html, /Model: deepseek-v4\.1-flash · Tools: none/);
});

test('public crew preview: import form offers only admin targets and creates by default', () => {
  const html = renderPublicCrewPage({ ctx, crew: crewFixture(), workspaces, csrf: ctx.csrf, idempotencyKey: 'imp_abc' });
  assert.match(html, /<form method="post" action="\/w\/public\/import" class="form import-form" id="public-crew-import-form" data-public-import>/);
  assert.match(html, /name="_csrf" value="csrf-test-token"/);
  assert.match(html, /name="_idempotency_key" value="imp_abc"/);
  assert.match(html, /<option value="">Create a new workspace<\/option>/);
  assert.match(html, /<option value="ws_owner">Caller Co<\/option>/);
  assert.match(html, /<option value="ws_admin">Admin Co<\/option>/);
  assert.doesNotMatch(html, /ws_member|Member Co/);
  assert.doesNotMatch(html, /ws_viewer|Viewer Co/);
  assert.doesNotMatch(html, /ws_archived|Archived Co/);
  assert.doesNotMatch(html, /ws_public|Public Crew/);
  assert.match(html, /<button type="submit" class="btn primary" data-import-submit>Import this crew<\/button>/);
  assert.match(html, /<label for="target_workspace_id">Target workspace<\/label>/);
  assert.match(html, /<label for="name">New workspace name<\/label>/);
});

test('public crew preview: no crew personal data, created_by or handles are rendered', () => {
  const html = renderPublicCrewPage({ ctx, crew: crewFixture(), workspaces });
  assert.doesNotMatch(html, /owner@example\.com/);
  assert.doesNotMatch(html, /created_by/);
  assert.doesNotMatch(html, /private-jess-handle|private-quinn-handle|private-bob-handle/);
  assert.doesNotMatch(html, /agent_handle/);
  // The signed-in viewer's own header email is allowed.
  assert.match(html, /viewer@example\.com/);
});

test('public crew preview: escapes crew fields and error messages', () => {
  const crew = crewFixture();
  crew.name = '<script>alert(1)</script>';
  crew.teams[0].name = '<b>Lead</b>';
  crew.teams[0].charter = '<img src=x>';
  crew.employees[0].display_name = '<em>Jess</em>';
  crew.employees[0].title = '<svg onload=1>';
  crew.employees[0].instructions = '<script>brief</script>';
  const html = renderPublicCrewPage({
    ctx,
    crew,
    workspaces,
    error: '<script>bad</script>',
    errorCode: 'target_has_org',
    status: 409,
  });
  assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/);
  assert.doesNotMatch(html, /<b>Lead<\/b>/);
  assert.doesNotMatch(html, /<img src=x>/);
  assert.doesNotMatch(html, /<em>Jess<\/em>/);
  assert.doesNotMatch(html, /<svg onload=1>/);
  assert.doesNotMatch(html, /<script>bad<\/script>/);
  assert.doesNotMatch(html, /<script>brief<\/script>/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /data-error-code="target_has_org"/);
});

test('public crew preview: friendly import errors keep the error code for tests', () => {
  const conflict = renderPublicCrewPage({
    ctx,
    crew: crewFixture(),
    workspaces,
    error: 'Target workspace already has a Workforce org',
    errorCode: 'target_has_org',
    status: 409,
  });
  assert.match(conflict, /role="alert" data-error-code="target_has_org">That workspace already has a crew\./);

  const missingKey = renderPublicCrewPage({
    ctx,
    crew: crewFixture(),
    workspaces,
    error: 'idempotency_key is required',
    errorCode: 'idempotency_key_required',
    status: 400,
  });
  assert.match(missingKey, /data-error-code="idempotency_key_required"/);
  assert.match(missingKey, /role="alert"/);
});

test('public crew preview: empty crew renders empty states', () => {
  const html = renderPublicCrewPage({ ctx, crew: { name: 'Empty Crew', teams: [], employees: [] }, workspaces: [] });
  assert.match(html, /No teams in the public crew yet\./);
  assert.match(html, /No roles in the public crew yet\./);
  assert.match(html, /0 roles · 0 teams · 0 positions · 0 reporting lines/);
});

test('public crew preview: mobile action note does not reserve column height', () => {
  assert.match(SPACES_CSS, /\.import-actions \.form-note \{ flex: 0 0 auto; \}/);
  assert.doesNotThrow(() => new vm.Script(SPACES_UI_SCRIPT_BODY));
  assert.match(SPACES_UI_SCRIPT_BODY, /data-public-import/);
});
