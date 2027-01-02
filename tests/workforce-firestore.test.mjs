import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FakeFirestore } from './helpers/fake-firestore.mjs';
import { createFirestoreWorkforceStore } from '../lib/workforce-store-firestore.mjs';
import { sha256Hex } from '../lib/core.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

async function setup() {
  const fake = new FakeFirestore();
  const store = await createFirestoreWorkforceStore({ client: fake });
  await store.init();
  await store.ensureDefaultWorkspace();
  return { fake, store };
}

test('Firestore ensureDefaultWorkspace resolves live slugs/default when workspaces/wf_default is missing', async () => {
  const fake = new FakeFirestore();
  const store = await createFirestoreWorkforceStore({ client: fake });
  await store.init();
  const now = new Date().toISOString();
  // Production state: wf_default deleted, slugs/default -> live ws_default.
  fake.__set('workspaces/ws_default', {
    name: 'Default', slug: 'default', created_by: 'system', created_at: now,
  });
  fake.__set('slugs/default', { workspace_id: 'ws_default', created_at: now });

  const resolved = await store.ensureDefaultWorkspace();
  assert.equal(resolved.id, 'ws_default');
  assert.equal(resolved.slug, 'default');
  assert.equal(fake.__get('workspaces/wf_default'), undefined, 'must not create a duplicate wf_default');
  assert.equal(fake.__get('slugs/default').workspace_id, 'ws_default');

  // Idempotent on subsequent startups.
  assert.equal((await store.ensureDefaultWorkspace()).id, 'ws_default');
});

test('Firestore ensureDefaultWorkspace repairs an orphan default slug without throwing', async () => {
  const fake = new FakeFirestore();
  const store = await createFirestoreWorkforceStore({ client: fake });
  await store.init();
  fake.__set('slugs/default', { workspace_id: 'ws_gone', created_at: new Date().toISOString() });

  const resolved = await store.ensureDefaultWorkspace();
  assert.equal(resolved.id, 'wf_default');
  assert.equal(resolved.slug, 'default');
  assert.equal(fake.__get('slugs/default').workspace_id, 'wf_default');
  assert.equal(fake.__get('workspaces/ws_gone'), undefined);
});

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

test('Firestore adapter enforces uniqueness invariants under concurrent writes', async () => {
  const { store } = await setup();
  const wf = store.forWorkspace('wf_default');
  await wf.seedDefaultOrg({ reset: true });

  const posA = await wf.createPosition({ team_id: 'team_delivery', title: 'Race Seat A' });
  const posB = await wf.createPosition({ team_id: 'team_delivery', title: 'Race Seat B' });
  const posC = await wf.createPosition({ team_id: 'team_delivery', title: 'Race Seat C' });

  const sameHandle = await Promise.allSettled([
    wf.createEmployee({ display_name: 'Race A', team_id: 'team_delivery', position_id: posA.id, agent_handle: 'race' }),
    wf.createEmployee({ display_name: 'Race B', team_id: 'team_delivery', position_id: posB.id, agent_handle: 'race' }),
  ]);
  assert.equal(sameHandle.filter((r) => r.status === 'fulfilled').length, 1);
  const handleReject = sameHandle.find((r) => r.status === 'rejected');
  assert.equal(handleReject.reason.status, 409);

  const samePosition = await Promise.allSettled([
    wf.createEmployee({ display_name: 'Seat A', team_id: 'team_delivery', position_id: posC.id, agent_handle: 'seat_a' }),
    wf.createEmployee({ display_name: 'Seat B', team_id: 'team_delivery', position_id: posC.id, agent_handle: 'seat_b' }),
  ]);
  assert.equal(samePosition.filter((r) => r.status === 'fulfilled').length, 1);
  const posReject = samePosition.find((r) => r.status === 'rejected');
  assert.equal(posReject.reason.status, 409);

  const sameSlug = await Promise.allSettled([
    wf.createTeam({ name: 'Dup Team', slug: 'dup-team' }),
    wf.createTeam({ name: 'Dup Team', slug: 'dup-team' }),
  ]);
  assert.equal(sameSlug.filter((r) => r.status === 'fulfilled').length, 1);
  const slugReject = sameSlug.find((r) => r.status === 'rejected');
  assert.equal(slugReject.reason.status, 409);

  const employees = await wf.listEmployees();
  assert.equal(employees.filter((e) => e.agent_handle === 'race').length, 1);
  assert.equal(employees.filter((e) => e.position_id === posC.id).length, 1);
  assert.equal((await wf.listTeams()).filter((t) => t.slug === 'dup-team').length, 1);
});

test('Firestore user upsert stores SSO subjects separately and links by email', async () => {
  const { store } = await setup();
  const now = new Date().toISOString();
  const googleUser = await store.upsertUser({ googleSub: 'sub_google_link', email: 'link@example.com', name: 'Link', now });
  const linked = await store.upsertUser({ ssoSub: 'tenon_usr_link', email: 'link@example.com', name: 'Link SSO', now });
  assert.equal(linked.id, googleUser.id);
  assert.equal(linked.google_sub, 'sub_google_link');
  assert.equal(linked.sso_sub, 'tenon_usr_link');
  assert.equal((await store.getUserBySsoSub('tenon_usr_link')).id, googleUser.id);

  const ssoOnly = await store.upsertUser({ ssoSub: 'tenon_usr_only', email: 'only@example.com', name: 'Only', now });
  assert.equal(ssoOnly.google_sub, null);
  assert.equal(ssoOnly.sso_sub, 'tenon_usr_only');
  assert.equal((await store.getUserByEmail('only@example.com')).id, ssoOnly.id);
});

test('Firestore public_orgs: publish, live lookup, slug ownership, replace and unpublish', async () => {
  const { fake, store } = await setup();
  await store.createWorkspace({ id: 'ws_second', name: 'Second', slug: 'second', createdBy: 'test' });
  const now = new Date().toISOString();

  const pub = await store.publishPublicOrg({
    slug: 'fs-crew', workspaceId: 'wf_default', name: 'Tenon Crew', actor: 'test', now,
  });
  assert.equal(pub.slug, 'fs-crew');
  assert.equal(pub.published, true);
  assert.equal(fake.__get('public_orgs/fs-crew').workspace_id, 'wf_default');
  assert.equal(fake.__get('public_orgs/fs-crew').published, true);
  assert.equal(fake.__get('public_orgs/fs-crew').published_by, 'test');

  assert.equal((await store.getPublication('wf_default')).slug, 'fs-crew');
  assert.equal((await store.getPublicOrgBySlug('fs-crew')).workspace_id, 'wf_default');
  assert.equal((await store.getPublicOrgBySlug('missing')), null);
  assert.equal((await store.listPublicOrgs()).length, 1);

  await assert.rejects(
    store.publishPublicOrg({ slug: 'fs-crew', workspaceId: 'ws_second', name: 'Other', actor: 'test', now }),
    (err) => err.status === 409 && err.code === 'slug_taken'
  );

  const replaced = await store.publishPublicOrg({
    slug: 'fs-crew-v2', workspaceId: 'wf_default', name: 'Tenon Crew', actor: 'test', now,
  });
  assert.equal(replaced.slug, 'fs-crew-v2');
  assert.equal(await store.getPublicOrgBySlug('fs-crew'), null);
  assert.equal((await store.getPublication('wf_default')).slug, 'fs-crew-v2');
  assert.equal((await store.listPublicOrgs()).length, 1);

  await store.unpublishPublicOrg('wf_default');
  assert.equal(await store.getPublication('wf_default'), null);
  assert.equal(await store.getPublicOrgBySlug('fs-crew-v2'), null);
  assert.equal((await store.listPublicOrgs()).length, 0);
});

test('Firestore adapter: OAuth collections, webhooks, sync reports and usage', async () => {
  const { fake, store } = await setup();
  const now = new Date().toISOString();
  const future = new Date(Date.now() + 60_000).toISOString();

  // OAuth client/code/token TTL collections.
  await store.saveOauthClient({
    clientId: 'wfclient_test', data: { client_name: 'Test', redirect_uris: ['https://x.test/cb'] }, expiresAt: future, now,
  });
  assert.equal((await store.getOauthClient('wfclient_test')).client_name, 'Test');
  await store.saveOauthClient({
    clientId: 'wfclient_expired', data: { client_name: 'Old' }, expiresAt: '1970-01-01T00:00:00.000Z', now,
  });
  assert.equal(await store.getOauthClient('wfclient_expired'), null);

  await store.saveOauthCode({ codeHash: 'codehash', data: { kind: 'code', client_id: 'wfclient_test' }, expiresAt: future, now });
  assert.equal((await store.getOauthCode('codehash')).client_id, 'wfclient_test');
  await store.deleteOauthCode('codehash');
  assert.equal(await store.getOauthCode('codehash'), null);

  await store.saveOauthToken({ tokenHash: 'tokhash', data: { kind: 'access', scopes: ['workforce:read'] }, expiresAt: future, now });
  assert.equal((await store.getOauthToken('tokhash')).kind, 'access');
  await store.deleteOauthToken('tokhash');
  assert.equal(await store.getOauthToken('tokhash'), null);

  // Webhooks + deliveries.
  const hook = await store.createWebhook({
    id: 'wh_test', workspaceId: 'wf_default', url: 'https://hook.test/x', events: ['employee.hired'], now,
  });
  assert.equal(hook.id, 'wh_test');
  assert.equal((await store.listWebhooks('wf_default')).length, 1);
  assert.equal((await store.getWebhook('wf_default', 'wh_test')).url, 'https://hook.test/x');
  await store.createWebhookDelivery({
    id: 'whd_test', workspaceId: 'wf_default', webhookId: 'wh_test', eventId: 'evt1',
    eventType: 'employee.hired', payload: { a: 1 }, nextAttemptAt: now, now,
  });
  assert.equal((await store.listDueWebhookDeliveries({ now: future })).length, 1);
  await store.updateWebhookDelivery('whd_test', { status: 'delivered', attempts: 1, delivered_at: now });
  assert.equal((await store.listWebhookDeliveries('wf_default')).length, 1);
  assert.equal((await store.listDueWebhookDeliveries({ now: future })).length, 0);
  await store.deleteWebhook('wf_default', 'wh_test');
  assert.equal(await store.getWebhook('wf_default', 'wh_test'), null);

  // Sync report / sync status / usage through the workspace repo on Firestore.
  const wf = store.forWorkspace('wf_default');
  await wf.seedDefaultOrg({ reset: true });
  const draft = await wf.createEmployee({
    display_name: 'FS M1', title: 'Agent', team_id: 'team_delivery',
    reports_to_employee_id: 'emp_mira', agent_handle: 'fs-m1',
  });
  await wf.hireEmployee(draft.id);
  const report = await wf.applySyncReport({
    report_id: 'rep_fs_1',
    employees: [{ agent_handle: 'fs-m1', reported_state: 'active' }],
  });
  assert.equal(report.applied.find((a) => a.agent_handle === 'fs-m1').state, 'active');
  assert.equal((await wf.getEmployee(draft.id)).state, 'active');
  const status = await wf.getSyncStatus();
  assert.equal(typeof status.stale, 'boolean');
  assert.ok(Array.isArray(status.drift));
  const usage = await wf.recordUsage({
    employee_id: draft.id,
    period_start: '2026-12-01T00:00:00.000Z',
    period_end: '2026-12-08T00:00:00.000Z',
    cost_usd: 2.5,
    tokens: { input: 10, output: 5 },
  });
  assert.equal(usage.recorded, true);
  assert.equal((await wf.getEmployee(draft.id)).budget_used_usd, 2.5);
  assert.ok(fake.__get('workspaces/wf_default/state/workforce_sync'));
});

test('Firestore rate limits: expiresAt is a Timestamp, prune removes expired rows, TTL index stays enabled', async () => {
  const { fake, store } = await setup();
  const old = '2020-01-01T00:00:00.000Z';
  const fresh = '2035-01-01T00:00:00.000Z';
  await store.hitRateLimit({ key: 'old:key', windowMs: 60_000, max: 10, now: old });
  await store.hitRateLimit({ key: 'fresh:key', windowMs: 60_000, max: 10, now: fresh });

  const oldDoc = fake.__get(`workforce_rate_limits/${sha256Hex('old:key')}`);
  assert.equal(typeof oldDoc.expiresAt, 'object');
  assert.equal(typeof oldDoc.expiresAt.toDate, 'function', 'expiresAt must be a native Timestamp, not a string');
  assert.equal(oldDoc.expiresAt.toDate().toISOString(), '2020-01-01T00:02:00.000Z');

  const removed = await store.pruneRateLimits({ now: new Date().toISOString() });
  assert.equal(removed, 1);
  assert.equal(fake.__get(`workforce_rate_limits/${sha256Hex('old:key')}`), undefined);
  assert.ok(fake.__get(`workforce_rate_limits/${sha256Hex('fresh:key')}`));

  const indexes = JSON.parse(fs.readFileSync(path.join(ROOT, 'firestore.indexes.json'), 'utf8'));
  const override = indexes.fieldOverrides.find(
    (o) => o.collectionGroup === 'workforce_rate_limits' && o.fieldPath === 'expiresAt'
  );
  assert.ok(override, 'TTL field override must exist');
  assert.equal(override.ttl, true);
  assert.ok(
    override.indexes.some((i) => i.order === 'ASCENDING' && i.queryScope === 'COLLECTION'),
    'prune query needs the single-field index on expiresAt'
  );
});
