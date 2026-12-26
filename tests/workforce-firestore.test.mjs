import test from 'node:test';
import assert from 'node:assert/strict';
import { FakeFirestore } from './helpers/fake-firestore.mjs';
import { createFirestoreWorkforceStore } from '../lib/workforce-store-firestore.mjs';

async function setup() {
  const fake = new FakeFirestore();
  const store = await createFirestoreWorkforceStore({ client: fake });
  await store.init();
  await store.ensureDefaultWorkspace();
  return { fake, store };
}

test('Firestore adapter seeds and reads the 6-agent org at the documented paths', async () => {
  const { fake, store } = await setup();
  const wf = store.forWorkspace('wf_default');
  const seeded = await wf.seedDefaultOrg({ reset: true });
  assert.deepEqual(seeded, { org: 'Tenon Crew', teams: 3, positions: 6, employees: 6, reporting_edges: 2 });

  const chart = await wf.getChart();
  assert.deepEqual(chart.counts, { teams: 3, positions: 6, employees: 6, reporting_edges: 2 });
  assert.equal(chart.teams.find((t) => t.id === 'team_research').employees.length, 2);

  const summary = await wf.getSummary();
  assert.equal(summary.counts.active_employees, 6);
  assert.equal(summary.counts.positions_filled, 6);
  assert.equal(summary.pending_changes, 0);

  // Documents live under workspaces/{wid}/... and do not clobber the task service summary.
  assert.ok(fake.__get('workspaces/wf_default/teams/team_leadership'));
  assert.ok(fake.__get('workspaces/wf_default/employees/emp_ada'));
  assert.ok(fake.__get('workspaces/wf_default/reporting_edges/edge_grace_ada'));
  assert.ok(fake.__get('workspaces/wf_default/state/workforce_org'));
  assert.ok(fake.__get('workspaces/wf_default/state/workforce_summary'));
  assert.equal(fake.__get('workspaces/wf_default/state/summary'), undefined);
  assert.equal(fake.__get('workspaces/wf_default/employees/emp_ada').state, 'active');
});

test('Firestore export/import round-trips and isolates workspaces', async () => {
  const { store } = await setup();
  const wf = store.forWorkspace('wf_default');
  await wf.seedDefaultOrg({ reset: true });
  const exported = await wf.exportData({ id: 'wf_default', name: 'Default', slug: 'default' });
  assert.equal(exported.format, 'tenon-workforce-export');
  assert.equal(exported.employees.length, 6);

  await store.createWorkspace({ id: 'ws_second', name: 'Second', slug: 'second', createdBy: 'test' });
  const second = store.forWorkspace('ws_second');
  assert.equal((await second.getChart()).counts.employees, 0);
  const imported = await second.importData(exported, { mode: 'replace' });
  assert.equal(imported.imported.employees, 6);
  const secondChart = await second.getChart();
  assert.deepEqual(secondChart.counts, { teams: 3, positions: 6, employees: 6, reporting_edges: 2 });

  const reexported = await second.exportData({ id: 'ws_second', name: 'Second', slug: 'second' });
  assert.deepEqual(reexported.teams, exported.teams);
  assert.deepEqual(reexported.positions, exported.positions);
  assert.deepEqual(reexported.employees, exported.employees);
  assert.deepEqual(reexported.reporting_edges, exported.reporting_edges);

  // Mutating the second workspace does not touch the first.
  await second.createTeam({ name: 'Second Only' });
  assert.equal((await wf.listTeams()).length, 3);
  assert.equal((await second.listTeams()).length, 4);
});

test('Firestore auth helpers: users, memberships, sessions, OIDC state', async () => {
  const { fake, store } = await setup();
  const now = new Date().toISOString();
  const user = await store.upsertUser({ googleSub: 'sub_fs', email: 'fs@example.com', name: 'FS User', now });
  assert.equal(user.id, 'usr_' + (await import('../lib/core.mjs')).sha256Hex('sub_fs').slice(0, 12));
  assert.equal((await store.getUserByEmail('fs@example.com')).id, user.id);

  await store.createWorkspace({ id: 'ws_fs', name: 'FS Workspace', slug: 'fs-workspace', createdBy: 'test', ownerUserId: user.id, now });
  let memberships = await store.listUserWorkspaces(user.id);
  assert.equal(memberships.length, 1);
  assert.equal(memberships[0].role, 'owner');
  assert.equal((await store.resolveWorkspace('fs-workspace')).id, 'ws_fs');

  await store.addMember('ws_fs', user.id, 'admin', now);
  assert.equal((await store.getMembership('ws_fs', user.id)).role, 'owner', 'existing membership is not downgraded');

  const sessionIdHash = 'sessionhash';
  await store.createSession({ idHash: sessionIdHash, userId: user.id, csrfToken: 'csrf', createdAt: now, expiresAt: now });
  assert.equal((await store.getSession(sessionIdHash)).user_id, user.id);
  await store.revokeSession(sessionIdHash, { now });
  assert.ok((await store.getSession(sessionIdHash)).revoked_at);

  await store.createOidcState({
    stateHash: 'statehash', nonce: 'n', codeVerifier: 'v', redirectTo: '/', bindingHash: 'b', createdAt: now, expiresAt: '1970-01-01T00:00:00.000Z',
  });
  assert.equal(await store.consumeOidcState('statehash', { now }), null);
  // Recreate with a future expiry and consume once.
  const future = new Date(Date.now() + 60_000).toISOString();
  await store.createOidcState({
    stateHash: 'statehash2', nonce: 'n', codeVerifier: 'v', redirectTo: '/', bindingHash: 'b', createdAt: now, expiresAt: future,
  });
  assert.ok(await store.consumeOidcState('statehash2', { now }));
  assert.equal(await store.consumeOidcState('statehash2', { now }), null);
  assert.ok(fake.__get('wf_sessions/sessionhash'));
});
