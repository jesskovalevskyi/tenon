import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PUBLIC_MODEL_LABEL,
  scrubInstructions,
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
        program: 'openclaw', model: 'm1', tools: [],
        instructions: 'Slava leads this crew. Mail slava@example.com. Everything else stays as written.',
        runtime: { token: 'wfe_secret' }, context_ref: 'private-project', created_by: 'upload-org',
      },
      {
        id: 'emp_member', display_name: 'Member', title: 'Member', role_key: 'member', team_id: 'team_b',
        position_id: 'pos_member', agent_handle: 'member', state: 'active', reports_to_employee_id: 'emp_lead',
        program: 'openclaw', model: 'm1', tools: ['shell'], instructions: 'A clean prompt that must not change.',
      },
      { id: 'emp_gone', display_name: 'Gone', title: 'Gone', role_key: 'gone', team_id: 'team_b', state: 'terminated' },
    ],
    reporting_edges: [
      { id: 'old', employee_id: 'emp_member', manager_employee_id: 'emp_lead', kind: 'line', effective_from: '2026-12-01T00:00:00.000Z', effective_to: NOW },
      { id: 'cur', employee_id: 'emp_member', manager_employee_id: 'emp_lead', kind: 'line', effective_from: '2026-12-27T00:00:00.000Z', effective_to: null },
    ],
  };
}

test('scrubInstructions replaces the operator name with USER and keeps the rest', () => {
  const input = 'Slava runs this crew. Slava\'s directives win. Everything else stays as written.';
  assert.equal(
    scrubInstructions(input),
    'USER runs this crew. USER\'s directives win. Everything else stays as written.',
  );
});

test('scrubInstructions replaces real and placeholder emails with user@example.com', () => {
  const input = 'Mail jess@kovalevskyi.com or use [redacted-email]. Keep the rest.';
  assert.equal(
    scrubInstructions(input),
    'Mail user@example.com or use user@example.com. Keep the rest.',
  );
});

test('scrubInstructions removes family and personal-life references without touching the program', () => {
  const input = [
    '# AGENTS.md',
    '',
    '## Privacy on outbound messages (hard rule)',
    '',
    '**Slava\'s personal life never leaves this machine.** Family, interviews and friends stay private.',
    '',
    '## Memory hygiene',
    '',
    'Keep notes concise.',
  ].join('\n');
  const out = scrubInstructions(input);
  assert.ok(!/personal life|family|interviews|friends/i.test(out));
  assert.match(out, /## Memory hygiene/);
  assert.match(out, /Keep notes concise\./);

  const persona = [
    '- **Facebook Page:** https://www.facebook.com/123 (@JessicaFox)',
    '- **First light:** March 2026, via Telegram direct message',
    '- **Role:** USER\'s assistant',
    '- **`legacy/workspace-ivanna/**` is off-limits** — another principal\'s private assistant.',
    '- **Old infrastructure** (jess-playground, Graphiti, wiki, old Facebook page) is legacy.',
  ].join('\n');
  const scrubbed = scrubInstructions(persona);
  assert.ok(!/facebook|telegram|ivanna/i.test(scrubbed));
  assert.match(scrubbed, /- \*\*Role:\*\* USER's assistant/);
  assert.match(scrubbed, /\(jess-playground, Graphiti, wiki\) is legacy/);
});

test('scrubInstructions removes private hosts and secret-store references', () => {
  const input = [
    '- UI https://tenon.page (run URL https://tenon-ui-abc.us-west1.run.app)',
    '- API https://tenon-api-abc.us-west1.run.app/health',
    'GOG_KEYRING_PASSWORD="$(cat [openclaw-path])"',
    'skills/github-private/scripts/gh.sh',
    '- Secrets `tenon-google-client-secret`, `tenon-session-secret` (Secret Manager)',
    '--remove-secrets TENON_GOOGLE_CLIENT_SECRET,TENON_SESSION_SECRET --remove-env-vars TENON_GOOGLE_CLIENT_ID',
  ].join('\n');
  const out = scrubInstructions(input);
  assert.ok(!/run\.app|keyring|github-private/i.test(out));
  assert.ok(!/tenon-google-client-secret|tenon-session-secret|TENON_|Secret Manager/i.test(out));
  assert.match(out, /https:\/\/tenon\.page/);
  assert.match(out, /https:\/\/api\.tenon\.page\/health/);
  assert.match(out, /\[secret-ref\]/);
  assert.match(out, /skills\/\[private-github\]\/scripts\/gh\.sh/);
  assert.match(out, /- Secrets `\[secret-name\]`, `\[secret-name\]`/);
  assert.match(out, /--remove-secrets \[secret-name\],\[secret-name\] --remove-env-vars \[env-var\]/);
});

test('scrubInstructions leaves a clean prompt byte-for-byte unchanged', () => {
  const clean = '# AGENTS.md\n\n## Scope\n\nYou own a cited brief. Do not publish or decide.\n\n- Read the brief first.\n';
  assert.equal(scrubInstructions(clean), clean);
});

test('buildSanitizedCrew carries real instructions through the scrub', () => {
  const payload = buildSanitizedCrew(rawFixture(), { exportedAt: NOW });

  assert.equal(payload.teams.length, 2);
  assert.equal(payload.positions.length, 2);
  assert.equal(payload.employees.length, 2, 'terminated employee is excluded');
  assert.equal(payload.reporting_edges.length, 1);
  assert.equal(payload.reporting_edges[0].effective_from, '2026-12-27T00:00:00.000Z', 'uses the active edge');

  const lead = payload.employees.find((e) => e.id === 'emp_lead');
  assert.equal(lead.instructions, 'USER leads this crew. Mail user@example.com. Everything else stays as written.');
  const member = payload.employees.find((e) => e.id === 'emp_member');
  assert.equal(member.instructions, 'A clean prompt that must not change.');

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
  assert.ok(!JSON.stringify(payload).includes('wfe_secret'));
  assert.ok(!JSON.stringify(payload).includes('private-project'));

  // The import validator accepts the output.
  assert.doesNotThrow(() => validateImportPayload(payload));
});

test('buildSanitizedCrew fails when a role has no instructions', () => {
  const raw = rawFixture();
  raw.employees[0].instructions = '';
  assert.throws(() => buildSanitizedCrew(raw, { exportedAt: NOW }), /Missing instructions/);
});

test('assertNoInternalLeaks rejects personal data, secrets and private hosts', () => {
  assert.throws(() => assertNoInternalLeaks({ name: 'Slava' }), /denylist/);
  assert.throws(() => assertNoInternalLeaks({ note: 'family' }), /denylist/);
  assert.throws(() => assertNoInternalLeaks({ contact: 'a@b.co' }), /denylist/);
  assert.throws(() => assertNoInternalLeaks({ path: '/home/node/x' }), /denylist/);
  assert.throws(() => assertNoInternalLeaks({ model: 'spark-cluster/DeepSeek' }), /denylist/);
  assert.throws(() => assertNoInternalLeaks({ host: 'https://tenon-api-xyz.run.app' }), /denylist/);
  assert.throws(() => assertNoInternalLeaks({ name: 'Context4' }), /denylist/);
  assert.throws(() => assertNoInternalLeaks({ company: 'Alpaca' }), /denylist/);
  assert.throws(() => assertNoInternalLeaks({ project: 'gen-lang-client-0666974601' }), /denylist/);
  assert.throws(() => assertNoInternalLeaks({ token: 'ghp_abcdefghijklmnop' }), /denylist/);
  assert.throws(() => assertNoInternalLeaks({ name: 'tenon-session-secret' }), /denylist/);
});

test('assertNoInternalLeaks allows the public product and the placeholder email', () => {
  assert.doesNotThrow(() => assertNoInternalLeaks({
    name: 'Tenon Crew',
    instructions: 'USER runs Tenon at https://tenon.page. Mail user@example.com. Deploy with gcloud.',
  }));
});
