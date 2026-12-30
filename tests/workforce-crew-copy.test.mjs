// Workforce M0.2 crew copy: 14 employees / 6 teams / 20 edges fixture -> new ids,
// provenance, draft employees, one transaction, audit in both workspaces, dry run,
// idempotency and service-token auth.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sha256Hex } from '../lib/core.mjs';
import { signSpacesToWorkforceToken } from '../lib/workforce-sso.mjs';
import { planCrewCopy, hasOrgData } from '../lib/workforce-transfer.mjs';
import { createFirestoreWorkforceStore } from '../lib/workforce-store-firestore.mjs';
import { FakeFirestore } from './helpers/fake-firestore.mjs';
import {
  FIXTURE_COUNTS,
  buildCrewFixturePayload,
  hashOrgData,
  seedCrewFixture,
} from './helpers/workforce-crew-fixture.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workforce-crew-copy-'));
const SERVICE_KEY = 'test-spaces-workforce-service-key-0123456789abcdef';

process.env.WORKFORCE_DB = path.join(tmpDir, 'workforce.sqlite');
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
process.env.WORKFORCE_AUTH = 'off';
process.env.WORKFORCE_STORE = 'sqlite';
process.env.WORKFORCE_DEV_INSECURE = '1';
process.env.WORKFORCE_SPACES_SERVICE_KEY = SERVICE_KEY;
process.env.WORKFORCE_DRIFT_INTERVAL_MS = '3600000';
delete process.env.WORKFORCE_SERVICE_TOKEN_KEY;
delete process.env.WORKFORCE_ALLOWED_EMAILS;
delete process.env.NODE_ENV;
delete process.env.K_SERVICE;
delete process.env.WORKFORCE_SURFACE;

const { server, store } = await import('../workforce/server.mjs');
if (!server.listening) await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;

after(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  try { await store.close(); } catch { /* ignore */ }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function req(method, pathname, { headers = {}, body = undefined } = {}) {
  const h = { ...headers };
  let payload = body;
  if (body !== undefined && typeof body !== 'string') {
    h['content-type'] = h['content-type'] ?? 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(base + pathname, { method, headers: h, body: payload, redirect: 'manual' });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: res.status, headers: res.headers, text, json };
}

function serviceToken({
  actorUserId,
  actorEmail,
  from = 'wf_default',
  to = 'ws_target',
  mode = 'copy',
  key = SERVICE_KEY,
}) {
  return signSpacesToWorkforceToken({
    actor_user_id: actorUserId,
    actor_email: actorEmail,
    from_workspace_id: from,
    to_workspace_id: to,
    mode,
  }, key);
}

async function transfer({
  token,
  body,
  idempotencyKey = null,
  contentType = 'application/json',
}) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (idempotencyKey) headers['idempotency-key'] = idempotencyKey;
  if (contentType) headers['content-type'] = contentType;
  return req('POST', '/api/org/transfer', { headers, body });
}

async function addUser(sub, email) {
  return store.upsertUser({ googleSub: sub, email, name: email.split('@')[0] });
}

const owner = await addUser('sub_owner', 'owner@example.com');
const admin = await addUser('sub_admin', 'admin@example.com');
const member = await addUser('sub_member', 'member@example.com');
const manager = await addUser('sub_manager', 'manager@example.com');
const stranger = await addUser('sub_stranger', 'stranger@example.com');

for (const ws of ['ws_target', 'ws_dry', 'ws_occupied', 'ws_idem', 'ws_auth', 'ws_empty_default', 'ws_renamed_org', 'ws_team_only']) {
  await store.createWorkspace({ id: ws, name: ws, slug: ws.replace(/_/g, '-'), createdBy: 'test' });
}

await store.addMember('wf_default', owner.id, 'owner');
await store.addMember('wf_default', admin.id, 'admin');
await store.addMember('wf_default', manager.id, 'manager');
await store.addMember('ws_target', owner.id, 'owner');
await store.addMember('ws_target', admin.id, 'admin');
await store.addMember('ws_target', manager.id, 'manager');
await store.addMember('ws_dry', owner.id, 'owner');
await store.addMember('ws_occupied', owner.id, 'owner');
await store.addMember('ws_idem', owner.id, 'owner');
await store.addMember('ws_auth', owner.id, 'owner');
await store.addMember('ws_empty_default', owner.id, 'owner');
await store.addMember('ws_renamed_org', owner.id, 'owner');
await store.addMember('ws_team_only', owner.id, 'owner');

// Spaces writes workspace-level `member` roles; Workforce's addMember helper only
// accepts its legacy 4-role set, so insert that shared member doc directly.
for (const ws of ['wf_default', 'ws_target']) {
  store.db.prepare(
    'INSERT OR REPLACE INTO workspace_members (workspace_id, user_id, role, created_at) VALUES (?, ?, ?, ?)'
  ).run(ws, member.id, 'member', new Date().toISOString());
}

await seedCrewFixture(store.forWorkspace('wf_default'));
// A target that already has an org.
await seedCrewFixture(store.forWorkspace('ws_occupied'));

function copyArgs(overrides = {}) {
  const key = overrides.key || 'test-key-1';
  return {
    fromWorkspaceId: 'wf_default',
    toWorkspaceId: 'ws_target',
    name: overrides.name ?? null,
    actor: owner.email,
    actorUserId: owner.id,
    actorEmail: owner.email,
    idempotencyKeyHash: sha256Hex(key),
    digest: sha256Hex(JSON.stringify({ key, ...overrides })),
    ip: '127.0.0.1',
    requestId: 'req_test',
    now: '2026-12-27T22:00:00.000Z',
    ...overrides,
  };
}

test('copy: 14 employees / 6 teams / 20 edges -> new ids, provenance, draft employees, byte-identical prompts', async () => {
  const sourceBefore = await store.readOrgData('wf_default');
  const sourceHashBefore = hashOrgData(sourceBefore);
  const sourceAuditBefore = await store.listAuditEvents('wf_default');
  assert.equal(sourceAuditBefore.length, 0);

  const res = await transfer({
    token: serviceToken({ actorUserId: owner.id, actorEmail: owner.email }),
    idempotencyKey: 'copy-key-1',
    body: {
      from_workspace_id: 'wf_default',
      to_workspace_id: 'ws_target',
      mode: 'copy',
    },
  });
  assert.equal(res.status, 201, res.text);
  assert.equal(res.json.ok, true);
  assert.equal(res.json.replayed, false);
  assert.deepEqual(res.json.counts, { org: 1, ...FIXTURE_COUNTS });
  assert.equal(res.json.employees.total, 14);
  assert.equal(res.json.employees.draft, 14);
  assert.equal(res.json.name, 'Spaces Gate Crew (copy)');

  const source = await store.readOrgData('wf_default');
  const target = await store.readOrgData('ws_target');
  assert.equal(target.org.name, 'Spaces Gate Crew (copy)');
  assert.equal(target.org.copied_from_workspace_id, 'wf_default');
  assert.equal(target.teams.length, 6);
  assert.equal(target.positions.length, 14);
  assert.equal(target.employees.length, 14);
  assert.equal(target.reporting_edges.length, 20);
  assert.equal(target.reporting_edges.filter((e) => !e.effective_to).length, 13);
  assert.equal(target.reporting_edges.filter((e) => e.effective_to).length, 7);

  const sourceIds = new Set([
    ...source.teams.map((r) => r.id),
    ...source.positions.map((r) => r.id),
    ...source.employees.map((r) => r.id),
    ...source.reporting_edges.map((r) => r.id),
  ]);
  for (const row of [
    ...target.teams, ...target.positions, ...target.employees, ...target.reporting_edges,
  ]) {
    assert.ok(!sourceIds.has(row.id), `copy must use a new id, got ${row.id}`);
  }

  const targetTeamIds = new Set(target.teams.map((t) => t.id));
  const targetPositionIds = new Set(target.positions.map((p) => p.id));
  const targetEmployeeIds = new Set(target.employees.map((e) => e.id));

  for (const t of target.teams) {
    assert.equal(t.copied_from_workspace_id, 'wf_default');
    assert.ok(t.copied_from_team_id);
    assert.ok(t.parent_team_id === null || targetTeamIds.has(t.parent_team_id));
    assert.ok(t.lead_employee_id === null || targetEmployeeIds.has(t.lead_employee_id));
  }
  for (const p of target.positions) {
    assert.equal(p.copied_from_workspace_id, 'wf_default');
    assert.ok(p.copied_from_position_id);
    assert.ok(targetTeamIds.has(p.team_id));
    assert.ok(p.reports_to_position_id === null || targetPositionIds.has(p.reports_to_position_id));
  }

  const sourceEmployeeById = new Map(source.employees.map((e) => [e.id, e]));
  const sourceById = new Map(source.employees.map((e) => [e.id, e]));
  const copiedBySourceId = new Map(target.employees.map((e) => [e.copied_from_employee_id, e]));
  assert.equal(copiedBySourceId.size, 14);

  for (const [sourceId, copied] of copiedBySourceId) {
    const original = sourceById.get(sourceId);
    assert.ok(original, `copied employee must point at a source employee: ${sourceId}`);
    assert.equal(copied.copied_from_workspace_id, 'wf_default');
    assert.equal(copied.copied_from_employee_id, sourceId);
    assert.equal(copied.source_agent_handle, original.agent_handle);
    assert.equal(copied.agent_handle, null);
    assert.equal(copied.state, 'draft');
    assert.equal(copied.desired_state, 'draft');
    assert.equal(copied.reported_state, null);
    assert.equal(copied.sync_state, 'pending');
    assert.equal(copied.last_synced_at, null);
    assert.equal(copied.budget_used_usd, null);
    assert.deepEqual(copied.runtime, {});
    assert.equal(copied.hired_at, null);
    assert.equal(copied.activated_at, null);
    assert.equal(copied.paused_at, null);
    assert.equal(copied.terminated_at, null);
    assert.equal(copied.termination_reason, null);
    assert.deepEqual(copied.offboard_checklist, {});
    assert.ok(targetTeamIds.has(copied.team_id));
    assert.ok(copied.position_id === null || targetPositionIds.has(copied.position_id));
    assert.ok(copied.reports_to_employee_id === null || targetEmployeeIds.has(copied.reports_to_employee_id));
    assert.equal(copied.display_name, original.display_name);
    assert.equal(copied.title, original.title);
    assert.equal(copied.role_key, original.role_key);
    assert.equal(copied.program, original.program);
    assert.equal(copied.model, original.model);
    assert.deepEqual(copied.tools, original.tools);
    assert.equal(copied.budget_monthly_usd, original.budget_monthly_usd);
    assert.equal(copied.context_ref, original.context_ref);
    assert.equal(copied.shared_agent_id, original.shared_agent_id);
    assert.equal(copied.shared_agent_version, original.shared_agent_version);
    assert.ok(
      Buffer.from(copied.instructions, 'utf8').equals(Buffer.from(original.instructions, 'utf8')),
      `prompt must be byte-identical for ${sourceId}`,
    );
  }

  // The terminated employee must not re-occupy its old position as a draft copy.
  const oldTimer = copiedBySourceId.get('emp_11');
  assert.equal(oldTimer.position_id, null);
  const ada = copiedBySourceId.get('emp_01');
  assert.equal(ada.position_id, target.positions.find((p) => p.copied_from_position_id === 'pos_01').id);

  for (const edge of target.reporting_edges) {
    assert.equal(edge.copied_from_workspace_id, 'wf_default');
    assert.ok(edge.copied_from_edge_id);
    assert.ok(targetEmployeeIds.has(edge.employee_id));
    assert.ok(targetEmployeeIds.has(edge.manager_employee_id));
    assert.ok(['line', 'dotted'].includes(edge.kind));
  }
  const targetEdgeBySource = new Map(target.reporting_edges.map((e) => [e.copied_from_edge_id, e]));
  assert.equal(targetEdgeBySource.get('edge_a01').employee_id, copiedBySourceId.get('emp_02').id);
  assert.equal(targetEdgeBySource.get('edge_a01').manager_employee_id, copiedBySourceId.get('emp_01').id);
  assert.equal(targetEdgeBySource.get('edge_a13').kind, 'dotted');

  // Summary rebuilt for B.
  const summary = await store.forWorkspace('ws_target').getSummary();
  assert.equal(summary.workspace_id, 'ws_target');
  assert.equal(summary.counts.teams, 6);
  assert.equal(summary.counts.positions, 14);
  assert.equal(summary.counts.employees, 14);
  assert.equal(summary.counts.draft_employees, 14);
  assert.equal(summary.counts.reporting_edges, 20);
  assert.equal(summary.version, 1);

  // Source data unchanged, except one audit row in A and one in B.
  const sourceAfter = await store.readOrgData('wf_default');
  assert.equal(hashOrgData(sourceAfter), sourceHashBefore);
  const sourceAuditAfter = await store.listAuditEvents('wf_default');
  assert.equal(sourceAuditAfter.length, 1);
  assert.equal(sourceAuditAfter[0].action, 'crew.copy');
  assert.equal(sourceAuditAfter[0].actor, owner.email);
  assert.equal(sourceAuditAfter[0].target, 'ws_target');
  assert.equal(sourceAuditAfter[0].metadata.transfer_id, res.json.transfer_id);
  assert.deepEqual(sourceAuditAfter[0].metadata.counts, { org: 1, ...FIXTURE_COUNTS });

  const targetAudit = await store.listAuditEvents('ws_target');
  assert.equal(targetAudit.length, 1);
  assert.equal(targetAudit[0].action, 'crew.copy');
  assert.equal(targetAudit[0].actor, owner.email);
  assert.equal(targetAudit[0].target, 'wf_default');
});

test('dry_run previews counts without mutating or auditing either workspace', async () => {
  const sourceHashBefore = hashOrgData(await store.readOrgData('wf_default'));
  const sourceAuditBefore = (await store.listAuditEvents('wf_default')).length;
  const targetBefore = await store.readOrgData('ws_dry');

  const res = await transfer({
    token: serviceToken({ actorUserId: owner.id, actorEmail: owner.email, to: 'ws_dry' }),
    body: {
      from_workspace_id: 'wf_default',
      to_workspace_id: 'ws_dry',
      mode: 'copy',
      dry_run: true,
    },
  });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.dry_run, true);
  assert.deepEqual(res.json.counts, { org: 1, ...FIXTURE_COUNTS });
  assert.equal(res.json.source.employees_by_state.active, 12);
  assert.equal(res.json.source.employees_by_state.onboarding, 1);
  assert.equal(res.json.source.employees_by_state.terminated, 1);
  assert.equal(res.json.target.has_org, false);

  assert.equal(hashOrgData(await store.readOrgData('wf_default')), sourceHashBefore);
  assert.equal((await store.listAuditEvents('wf_default')).length, sourceAuditBefore);
  const targetAfter = await store.readOrgData('ws_dry');
  assert.equal(targetAfter.org, null);
  assert.equal(targetAfter.teams.length, 0);
  assert.equal(targetAfter.employees.length, 0);
  assert.equal((await store.listAuditEvents('ws_dry')).length, 0);
  assert.equal(hashOrgData(targetAfter), hashOrgData(targetBefore));
});

test('target with an org is rejected 409 target_has_org and left untouched', async () => {
  const before = hashOrgData(await store.readOrgData('ws_occupied'));
  const res = await transfer({
    token: serviceToken({ actorUserId: owner.id, actorEmail: owner.email, to: 'ws_occupied' }),
    idempotencyKey: 'occupied-key',
    body: {
      from_workspace_id: 'wf_default',
      to_workspace_id: 'ws_occupied',
      mode: 'copy',
    },
  });
  assert.equal(res.status, 409, res.text);
  assert.equal(res.json.code, 'target_has_org');
  assert.equal(hashOrgData(await store.readOrgData('ws_occupied')), before);
});

test('non-admin and legacy manager roles are 403; missing membership is 404', async () => {
  for (const actor of [member, manager]) {
    const res = await transfer({
      token: serviceToken({ actorUserId: actor.id, actorEmail: actor.email }),
      idempotencyKey: `role-${actor.id}`,
      body: { from_workspace_id: 'wf_default', to_workspace_id: 'ws_target', mode: 'copy' },
    });
    assert.equal(res.status, 403, res.text);
    assert.equal(res.json.code, 'forbidden');
  }
  const missing = await transfer({
    token: serviceToken({ actorUserId: stranger.id, actorEmail: stranger.email, to: 'ws_auth' }),
    idempotencyKey: 'stranger-key',
    body: { from_workspace_id: 'wf_default', to_workspace_id: 'ws_auth', mode: 'copy' },
  });
  assert.equal(missing.status, 404, missing.text);
  assert.equal(missing.json.code, 'not_found');
});

test('service token auth: missing, wrong key, audience mismatch, request mismatch', async () => {
  const missing = await transfer({
    token: null,
    idempotencyKey: 'no-token',
    body: { from_workspace_id: 'wf_default', to_workspace_id: 'ws_auth', mode: 'copy' },
  });
  assert.equal(missing.status, 401, missing.text);
  assert.equal(missing.json.code, 'service_auth_failed');

  const wrongKey = await transfer({
    token: serviceToken({
      actorUserId: owner.id, actorEmail: owner.email, to: 'ws_auth', key: 'wrong-key-0123456789',
    }),
    idempotencyKey: 'wrong-key',
    body: { from_workspace_id: 'wf_default', to_workspace_id: 'ws_auth', mode: 'copy' },
  });
  assert.equal(wrongKey.status, 401, wrongKey.text);

  const mismatch = await transfer({
    token: serviceToken({ actorUserId: owner.id, actorEmail: owner.email, to: 'ws_target' }),
    idempotencyKey: 'mismatch',
    body: { from_workspace_id: 'wf_default', to_workspace_id: 'ws_auth', mode: 'copy' },
  });
  assert.equal(mismatch.status, 400, mismatch.text);
  assert.equal(mismatch.json.code, 'token_mismatch');
});

test('idempotent retry returns the stored result and does not duplicate data or audit', async () => {
  const body = {
    from_workspace_id: 'wf_default',
    to_workspace_id: 'ws_idem',
    mode: 'copy',
    name: 'Idem Crew',
  };
  const sourceAuditBefore = (await store.listAuditEvents('wf_default')).length;
  const token = serviceToken({ actorUserId: owner.id, actorEmail: owner.email, to: 'ws_idem' });
  const first = await transfer({ token, idempotencyKey: 'idem-key-1', body });
  assert.equal(first.status, 201, first.text);
  assert.equal(first.json.replayed, false);
  assert.equal((await store.listAuditEvents('wf_default')).length, sourceAuditBefore + 1);

  const second = await transfer({ token, idempotencyKey: 'idem-key-1', body });
  assert.equal(second.status, 200, second.text);
  assert.equal(second.json.replayed, true);
  assert.equal(second.json.transfer_id, first.json.transfer_id);
  assert.deepEqual(second.json.counts, first.json.counts);

  const target = await store.readOrgData('ws_idem');
  assert.equal(target.employees.length, 14);
  assert.equal(target.teams.length, 6);
  assert.equal(target.reporting_edges.length, 20);
  assert.equal((await store.listAuditEvents('ws_idem')).length, 1);
  assert.equal((await store.listAuditEvents('wf_default')).length, sourceAuditBefore + 1);

  const conflict = await transfer({
    token,
    idempotencyKey: 'idem-key-1',
    body: { ...body, name: 'Different name' },
  });
  assert.equal(conflict.status, 409, conflict.text);
  assert.equal(conflict.json.code, 'idempotency_conflict');
  assert.equal((await store.listAuditEvents('wf_default')).length, sourceAuditBefore + 1);
});

test('concurrent retries with the same key copy once', async () => {
  const body = { from_workspace_id: 'wf_default', to_workspace_id: 'ws_auth', mode: 'copy' };
  const token = serviceToken({ actorUserId: owner.id, actorEmail: owner.email, to: 'ws_auth' });
  const [a, b] = await Promise.all([
    transfer({ token, idempotencyKey: 'concurrent-key', body }),
    transfer({ token, idempotencyKey: 'concurrent-key', body }),
  ]);
  assert.deepEqual([a.status, b.status].sort(), [200, 201]);
  const target = await store.readOrgData('ws_auth');
  assert.equal(target.employees.length, 14);
  assert.equal((await store.listAuditEvents('ws_auth')).length, 1);
});

test('plan keeps only the live occupant on a shared position', () => {
  const payload = buildCrewFixturePayload();
  payload.employees.push({
    ...payload.employees.find((e) => e.id === 'emp_01'),
    id: 'emp_terminated_shared',
    display_name: 'Former Lead',
    agent_handle: 'former',
    state: 'terminated',
    position_id: 'pos_01',
  });
  const plan = planCrewCopy({
    source: {
      org: payload.org,
      teams: payload.teams,
      positions: payload.positions,
      employees: payload.employees,
      reporting_edges: payload.reporting_edges,
    },
    fromWorkspaceId: 'wf_default',
    toWorkspaceId: 'ws_x',
    now: '2026-12-27T22:00:00.000Z',
  });
  const live = plan.employees.find((e) => e.copied_from_employee_id === 'emp_01');
  const former = plan.employees.find((e) => e.copied_from_employee_id === 'emp_terminated_shared');
  assert.ok(live.position_id);
  assert.equal(former.position_id, null);
  assert.equal(former.state, 'draft');
  assert.equal(former.source_agent_handle, 'former');
});

test('Firestore store: copy is transactional, provenance persists, audit both, idempotent replay', async () => {
  const fake = new FakeFirestore();
  const fsStore = await createFirestoreWorkforceStore({ client: fake });
  await fsStore.init();
  await fsStore.createWorkspace({
    id: 'wf_default', name: 'Default', slug: 'default', createdBy: 'test', allowReservedSlug: true,
  });
  await fsStore.createWorkspace({ id: 'ws_fs', name: 'FS', slug: 'fs', createdBy: 'test' });
  await seedCrewFixture(fsStore.forWorkspace('wf_default'));

  const sourceBefore = await fsStore.readOrgData('wf_default');
  const sourceHash = hashOrgData(sourceBefore);
  const args = copyArgs({
    toWorkspaceId: 'ws_fs',
    key: 'fs-key-1',
    digest: sha256Hex(JSON.stringify({ fs: true, key: 'fs-key-1' })),
  });
  const first = await fsStore.copyCrewAtomic(args);
  assert.equal(first.replayed, false);
  assert.equal(first.counts.employees, 14);

  const target = await fsStore.readOrgData('ws_fs');
  assert.equal(target.teams.length, 6);
  assert.equal(target.positions.length, 14);
  assert.equal(target.employees.length, 14);
  assert.equal(target.reporting_edges.length, 20);
  const ada = target.employees.find((e) => e.copied_from_employee_id === 'emp_01');
  assert.equal(ada.state, 'draft');
  assert.equal(ada.agent_handle, null);
  assert.equal(ada.source_agent_handle, 'ada');
  assert.equal(ada.budget_used_usd, null);
  assert.equal(ada.copied_from_workspace_id, 'wf_default');
  assert.equal(target.teams.find((t) => t.copied_from_team_id === 'team_leadership').copied_from_workspace_id, 'wf_default');
  assert.equal(target.reporting_edges.find((e) => e.copied_from_edge_id === 'edge_a01').copied_from_workspace_id, 'wf_default');
  assert.equal(hashOrgData(await fsStore.readOrgData('wf_default')), sourceHash);
  assert.equal((await fsStore.listAuditEvents('wf_default')).length, 1);
  assert.equal((await fsStore.listAuditEvents('ws_fs')).length, 1);

  const replay = await fsStore.copyCrewAtomic(args);
  assert.equal(replay.replayed, true);
  assert.equal(replay.transfer_id, first.transfer_id);
  assert.equal((await fsStore.readOrgData('ws_fs')).employees.length, 14);
  assert.equal((await fsStore.listAuditEvents('ws_fs')).length, 1);
});

test('transfer target auto-create refuses a reserved workspace slug (F14)', async () => {
  const res = await transfer({
    token: serviceToken({
      actorUserId: owner.id,
      actorEmail: owner.email,
      from: 'wf_default',
      to: 'ws_reserved_transfer',
    }),
    body: {
      from_workspace_id: 'wf_default',
      to_workspace_id: 'ws_reserved_transfer',
      mode: 'copy',
      target_workspace_name: 'Main',
      target_workspace_slug: 'main',
    },
    idempotencyKey: 'reserved-target-key-1',
  });
  assert.equal(res.status, 409, res.text);
  assert.equal(res.json.code, 'slug_reserved');
  assert.equal(await store.resolveWorkspace('ws_reserved_transfer'), null);
});

test('hasOrgData: untouched default org is empty; renamed, edited or populated orgs are data', () => {
  const defaultOrg = { name: 'My company', timezone: 'UTC', currency: 'USD' };
  const empty = { org: defaultOrg, teams: [], positions: [], employees: [], reporting_edges: [] };
  assert.equal(hasOrgData(null), false);
  assert.equal(hasOrgData({ org: null, teams: [], positions: [], employees: [], reporting_edges: [] }), false);
  assert.equal(hasOrgData(empty), false);
  assert.equal(hasOrgData({ ...empty, org: { ...defaultOrg, name: 'Acme' } }), true);
  assert.equal(hasOrgData({ ...empty, org: { ...defaultOrg, timezone: 'America/Los_Angeles' } }), true);
  assert.equal(hasOrgData({ ...empty, org: { ...defaultOrg, currency: 'EUR' } }), true);
  assert.equal(hasOrgData({ ...empty, org: { ...defaultOrg, copied_from_workspace_id: 'ws_src' } }), true);
  assert.equal(hasOrgData({ ...empty, teams: [{ id: 'team_1' }] }), true);
  assert.equal(hasOrgData({ ...empty, positions: [{ id: 'pos_1' }] }), true);
  assert.equal(hasOrgData({ ...empty, employees: [{ id: 'emp_1' }] }), true);
  assert.equal(hasOrgData({ ...empty, reporting_edges: [{ id: 'edge_1' }] }), true);
});

test('copy succeeds when the target has only the default empty org created by getOrg()', async () => {
  const target = store.forWorkspace('ws_empty_default');
  const defaultOrg = await target.getOrg();
  assert.equal(defaultOrg.name, 'My company');
  const before = await store.readOrgData('ws_empty_default');
  assert.equal(before.org.name, 'My company');
  assert.equal(before.teams.length, 0);
  assert.equal(before.positions.length, 0);
  assert.equal(before.employees.length, 0);
  assert.equal(before.reporting_edges.length, 0);
  assert.equal(hasOrgData(before), false);

  const res = await transfer({
    token: serviceToken({ actorUserId: owner.id, actorEmail: owner.email, to: 'ws_empty_default' }),
    idempotencyKey: 'empty-default-key',
    body: {
      from_workspace_id: 'wf_default',
      to_workspace_id: 'ws_empty_default',
      mode: 'copy',
      name: 'Imported Into Default Org',
    },
  });
  assert.equal(res.status, 201, res.text);
  assert.equal(res.json.name, 'Imported Into Default Org');
  const after = await store.readOrgData('ws_empty_default');
  assert.equal(after.org.name, 'Imported Into Default Org');
  assert.equal(after.org.copied_from_workspace_id, 'wf_default');
  assert.equal(after.teams.length, FIXTURE_COUNTS.teams);
  assert.equal(after.employees.length, FIXTURE_COUNTS.employees);

  // A second import into the same workspace is still blocked, not treated as empty.
  const second = await transfer({
    token: serviceToken({ actorUserId: owner.id, actorEmail: owner.email, to: 'ws_empty_default' }),
    idempotencyKey: 'empty-default-key-second',
    body: {
      from_workspace_id: 'wf_default',
      to_workspace_id: 'ws_empty_default',
      mode: 'copy',
    },
  });
  assert.equal(second.status, 409, second.text);
  assert.equal(second.json.code, 'target_has_org');
  const still = await store.readOrgData('ws_empty_default');
  assert.equal(still.teams.length, FIXTURE_COUNTS.teams);
  assert.equal(still.employees.length, FIXTURE_COUNTS.employees);
});

test('a renamed org keeps its settings: copy is 409 target_has_org', async () => {
  const target = store.forWorkspace('ws_renamed_org');
  await target.getOrg();
  await target.updateOrg({ name: 'Renamed Co' }, { actor: owner.email });
  const before = await store.readOrgData('ws_renamed_org');
  assert.equal(before.org.name, 'Renamed Co');
  assert.equal(hasOrgData(before), true);

  const res = await transfer({
    token: serviceToken({ actorUserId: owner.id, actorEmail: owner.email, to: 'ws_renamed_org' }),
    idempotencyKey: 'renamed-org-key',
    body: {
      from_workspace_id: 'wf_default',
      to_workspace_id: 'ws_renamed_org',
      mode: 'copy',
    },
  });
  assert.equal(res.status, 409, res.text);
  assert.equal(res.json.code, 'target_has_org');
  const after = await store.readOrgData('ws_renamed_org');
  assert.equal(after.org.name, 'Renamed Co');
  assert.equal(after.teams.length, 0);
  assert.equal(after.employees.length, 0);
});

test('a team in the target still blocks copy with 409 target_has_org', async () => {
  const target = store.forWorkspace('ws_team_only');
  await target.getOrg();
  await target.createTeam({ name: 'Only Team', slug: 'only-team' }, { actor: owner.email });
  const before = await store.readOrgData('ws_team_only');
  assert.equal(before.teams.length, 1);
  assert.equal(hasOrgData(before), true);

  const res = await transfer({
    token: serviceToken({ actorUserId: owner.id, actorEmail: owner.email, to: 'ws_team_only' }),
    idempotencyKey: 'team-only-key',
    body: {
      from_workspace_id: 'wf_default',
      to_workspace_id: 'ws_team_only',
      mode: 'copy',
    },
  });
  assert.equal(res.status, 409, res.text);
  assert.equal(res.json.code, 'target_has_org');
  assert.equal((await store.readOrgData('ws_team_only')).teams.length, 1);
});

test('Firestore store: copy succeeds into a workspace with only the default empty org', async () => {
  const fake = new FakeFirestore();
  const fsStore = await createFirestoreWorkforceStore({ client: fake });
  await fsStore.init();
  await fsStore.createWorkspace({
    id: 'wf_default', name: 'Default', slug: 'default', createdBy: 'test', allowReservedSlug: true,
  });
  await fsStore.createWorkspace({ id: 'ws_empty_fs', name: 'Empty FS', slug: 'empty-fs', createdBy: 'test' });
  await fsStore.createWorkspace({ id: 'ws_renamed_fs', name: 'Renamed FS', slug: 'renamed-fs', createdBy: 'test' });
  await seedCrewFixture(fsStore.forWorkspace('wf_default'));

  await fsStore.forWorkspace('ws_empty_fs').getOrg();
  const targetBefore = await fsStore.readOrgData('ws_empty_fs');
  assert.equal(targetBefore.org.name, 'My company');
  assert.equal(targetBefore.teams.length, 0);
  assert.equal(hasOrgData(targetBefore), false);

  const key = 'fs-empty-default-key';
  const first = await fsStore.copyCrewAtomic(copyArgs({
    toWorkspaceId: 'ws_empty_fs',
    key,
    digest: sha256Hex(JSON.stringify({ fsEmpty: true, key })),
  }));
  assert.equal(first.replayed, false);
  assert.equal(first.counts.employees, FIXTURE_COUNTS.employees);
  const targetAfter = await fsStore.readOrgData('ws_empty_fs');
  assert.equal(targetAfter.org.copied_from_workspace_id, 'wf_default');
  assert.equal(targetAfter.teams.length, FIXTURE_COUNTS.teams);
  assert.equal(targetAfter.employees.length, FIXTURE_COUNTS.employees);

  const renamed = fsStore.forWorkspace('ws_renamed_fs');
  await renamed.getOrg();
  await renamed.updateOrg({ name: 'Renamed Co' }, { actor: owner.email });
  assert.equal(hasOrgData(await fsStore.readOrgData('ws_renamed_fs')), true);
  const key2 = 'fs-renamed-org-key';
  await assert.rejects(
    () => fsStore.copyCrewAtomic(copyArgs({
      toWorkspaceId: 'ws_renamed_fs',
      key: key2,
      digest: sha256Hex(JSON.stringify({ fsRenamed: true, key: key2 })),
    })),
    (err) => err.status === 409 && err.code === 'target_has_org',
  );
  assert.equal((await fsStore.readOrgData('ws_renamed_fs')).org.name, 'Renamed Co');
});
