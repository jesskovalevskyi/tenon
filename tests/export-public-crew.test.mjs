import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PUBLIC_MODEL_LABEL,
  parseRoleBriefs,
  buildSanitizedCrew,
  assertNoInternalLeaks,
} from '../scripts/export-public-crew.mjs';
import { validateImportPayload } from '../lib/workforce-core.mjs';

const NOW = '2026-12-29T00:00:00.000Z';

function rawFixture() {
  return {
    teams: [
      { id: 'team_a', name: 'Alpha', slug: 'alpha', charter: 'Alpha charter', lead_employee_id: 'emp_lead', created_at: NOW },
      { id: 'team_b', name: 'Beta', slug: 'beta', charter: 'Beta charter', lead_employee_id: null, created_at: NOW },
    ],
    positions: [
      { id: 'pos_lead', team_id: 'team_a', title: 'Lead', role_key: 'lead', reports_to_position_id: null, status: 'filled', default_spec: { program: 'openclaw', model: 'm1', tools: [] } },
      { id: 'pos_member', team_id: 'team_b', title: 'Member', role_key: 'member', reports_to_position_id: 'pos_lead', status: 'filled', default_spec: { program: 'openclaw', model: 'm1', tools: ['shell'] } },
    ],
    employees: [
      {
        id: 'emp_lead', display_name: 'Lead', title: 'Lead', role_key: 'lead', team_id: 'team_a',
        position_id: 'pos_lead', agent_handle: 'lead', state: 'active', reports_to_employee_id: null,
        program: 'openclaw', model: 'm1', tools: [], instructions: 'INTERNAL SECRET slava@example.com',
        runtime: { token: 'wfe_secret' }, context_ref: 'private-project', created_by: 'upload-org',
      },
      {
        id: 'emp_member', display_name: 'Member', title: 'Member', role_key: 'member', team_id: 'team_b',
        position_id: 'pos_member', agent_handle: 'member', state: 'active', reports_to_employee_id: 'emp_lead',
        program: 'openclaw', model: 'm1', tools: ['shell'], instructions: 'INTERNAL',
      },
      { id: 'emp_gone', display_name: 'Gone', title: 'Gone', role_key: 'gone', team_id: 'team_b', state: 'terminated' },
    ],
    reporting_edges: [
      { id: 'old', employee_id: 'emp_member', manager_employee_id: 'emp_lead', kind: 'line', effective_from: '2026-12-01T00:00:00.000Z', effective_to: NOW },
      { id: 'cur', employee_id: 'emp_member', manager_employee_id: 'emp_lead', kind: 'line', effective_from: '2026-12-27T00:00:00.000Z', effective_to: null },
    ],
  };
}

test('parseRoleBriefs maps role_key to the brief body', () => {
  const briefs = parseRoleBriefs(`# pack\n\n## 1. Lead — Lead (\`lead\`, Alpha)\n\nLead brief.\n\n---\n\n## 2. Member — Member (\`member\`, Beta)\n\nMember brief.\n`);
  assert.equal(briefs.get('lead'), 'Lead brief.');
  assert.equal(briefs.get('member'), 'Member brief.');
  assert.equal(briefs.size, 2);
});

test('buildSanitizedCrew keeps roster and replaces internal instructions', () => {
  const briefs = new Map([['lead', 'Sanitized lead brief.'], ['member', 'Sanitized member brief.']]);
  const payload = buildSanitizedCrew(rawFixture(), { briefs, exportedAt: NOW });

  assert.equal(payload.teams.length, 2);
  assert.equal(payload.positions.length, 2);
  assert.equal(payload.employees.length, 2, 'terminated employee is excluded');
  assert.equal(payload.reporting_edges.length, 1);
  assert.equal(payload.reporting_edges[0].effective_from, '2026-12-27T00:00:00.000Z', 'uses the active edge');

  const lead = payload.employees.find((e) => e.id === 'emp_lead');
  assert.equal(lead.instructions, 'Sanitized lead brief.');
  // F6: export bookkeeping fields are stripped from the seed artifact.
  for (const field of [
    'budget_monthly_usd', 'budget_used_usd', 'context_ref', 'runtime',
    'shared_agent_id', 'shared_agent_version', 'source', 'hired_at', 'activated_at',
    'paused_at', 'terminated_at', 'termination_reason', 'offboard_checklist', 'created_by',
  ]) {
    assert.ok(!(field in lead), `bookkeeping field ${field} must be stripped`);
  }
  // F1: public model label, never the internal namespace.
  assert.equal(lead.model, PUBLIC_MODEL_LABEL);
  for (const p of payload.positions) assert.equal(p.default_spec.model, PUBLIC_MODEL_LABEL);
  // F2: showcase state only; no false reported/sync state.
  assert.equal(lead.state, 'active');
  assert.equal(lead.reported_state, null);
  assert.equal(lead.sync_state, 'pending');
  assert.ok(!JSON.stringify(payload).includes('INTERNAL'));
  assert.ok(!JSON.stringify(payload).includes('wfe_secret'));
  assert.ok(!JSON.stringify(payload).includes('private-project'));

  // The import validator accepts the output.
  assert.doesNotThrow(() => validateImportPayload(payload));
});

test('buildSanitizedCrew fails when a role has no sanitized brief', () => {
  const briefs = new Map([['lead', 'Only lead.']]);
  assert.throws(() => buildSanitizedCrew(rawFixture(), { briefs, exportedAt: NOW }), /Missing sanitized role brief/);
});

test('assertNoInternalLeaks rejects personal data and secrets', () => {
  assert.throws(() => assertNoInternalLeaks({ name: 'Slava' }), /internal denylist/);
  assert.throws(() => assertNoInternalLeaks({ contact: 'a@b.co' }), /email address/);
  assert.throws(() => assertNoInternalLeaks({ path: '/home/node/x' }), /denylist/);
  assert.throws(() => assertNoInternalLeaks({ model: 'spark-cluster/DeepSeek' }), /internal denylist/);
  assert.throws(() => assertNoInternalLeaks({ host: 'https://tenon-api-xyz.run.app' }), /internal denylist/);
  assert.throws(() => assertNoInternalLeaks({ name: 'Context4' }), /internal denylist/);
  assert.throws(() => assertNoInternalLeaks({ company: 'Alpaca' }), /internal denylist/);
  assert.doesNotThrow(() => assertNoInternalLeaks({ name: 'Tenon Crew', instructions: 'A generic brief.' }));
});
