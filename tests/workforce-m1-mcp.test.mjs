import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createFakeOidc, stateFromAuthUrl } from './helpers/fake-oidc.mjs';
import { signWorkforceServiceToken } from '../lib/workforce-sso.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workforce-m1-mcp-'));
const SERVICE_TOKEN_KEY = 'test-workforce-m1-mcp-service-token-key-0123456789';
const PUBLIC_URL = 'https://crew.tenon.page';
const REDIRECT_URI = 'http://127.0.0.1:18790/oauth/mcp/callback';

process.env.WORKFORCE_DB = path.join(tmpDir, 'workforce.sqlite');
process.env.TASKS_DB = process.env.WORKFORCE_DB;
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
process.env.WORKFORCE_AUTH = 'google';
process.env.WORKFORCE_STORE = 'sqlite';
process.env.WORKFORCE_GOOGLE_CLIENT_ID = 'test-client-id';
process.env.WORKFORCE_GOOGLE_CLIENT_SECRET = 'test-client-secret';
process.env.WORKFORCE_SESSION_SECRET = 'test-session-secret-0123456789abcdef0123456789abcdef';
process.env.WORKFORCE_OAUTH_CONSENT_SECRET = 'test-consent-secret-0123456789abcdef0123456789abcdef';
process.env.WORKFORCE_PUBLIC_URL = PUBLIC_URL;
process.env.WORKFORCE_SERVICE_TOKEN_KEY = SERVICE_TOKEN_KEY;
delete process.env.WORKFORCE_ALLOWED_EMAILS;
delete process.env.NODE_ENV;
delete process.env.K_SERVICE;
delete process.env.WORKFORCE_SURFACE;

const fakeOidc = createFakeOidc();
const { setOidcProviderFactory } = await import('../lib/oidc.mjs');
setOidcProviderFactory(async () => fakeOidc.provider);

const { server, store } = await import('../workforce/server.mjs');
if (!server.listening) await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;

after(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  try { await store.close(); } catch { /* ignore */ }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function req(method, pathname, { cookie = null, headers = {}, body = undefined, form = null } = {}) {
  const h = { ...headers };
  if (cookie) h.cookie = cookie;
  let payload = body;
  if (form) {
    h['content-type'] = 'application/x-www-form-urlencoded';
    payload = new URLSearchParams(form).toString();
  } else if (body !== undefined && typeof body !== 'string') {
    h['content-type'] = h['content-type'] ?? 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(base + pathname, { method, headers: h, body: payload, redirect: 'manual' });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not json */ }
  return {
    status: res.status,
    headers: res.headers,
    text,
    json,
    location: res.headers.get('location'),
    setCookies: res.headers.getSetCookie ? res.headers.getSetCookie() : [res.headers.get('set-cookie')].filter(Boolean),
  };
}

function cookieFrom(res, name) {
  const raw = res.setCookies.find((c) => c.startsWith(`${name}=`));
  return raw ? raw.split(';')[0] : null;
}

function decodeEntities(value) {
  return String(value)
    .replaceAll('&amp;', '&').replaceAll('&lt;', '<').replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"').replaceAll('&#39;', "'");
}

function parseHiddenInputs(html) {
  const out = {};
  const re = /<input type="hidden" name="([^"]+)" value="([^"]*)">/g;
  let m;
  while ((m = re.exec(html)) !== null) out[decodeEntities(m[1])] = decodeEntities(m[2]);
  return out;
}

function pkcePair() {
  const verifier = crypto.randomBytes(48).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

let claimSeq = 0;
async function registerClient({ clientName = 'OpenClaw', scopes = null } = {}) {
  const body = {
    client_name: clientName,
    redirect_uris: [REDIRECT_URI],
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
  };
  if (scopes) body.scope = scopes;
  const res = await req('POST', '/register', { body });
  assert.equal(res.status, 201, res.text);
  assert.ok(res.json.client_id);
  return res.json;
}

async function authorizeAndExchange({ client, scope = 'workforce:read workforce:sync', claims, verifier = null, redirectUri = REDIRECT_URI, extraCallbackParams = null }) {
  const pkce = verifier ? { verifier, challenge: crypto.createHash('sha256').update(verifier).digest('base64url') } : pkcePair();
  const state = `clientstate_${++claimSeq}`;
  const authUrl = `/authorize?client_id=${encodeURIComponent(client.client_id)}&redirect_uri=${encodeURIComponent(redirectUri)}`
    + `&response_type=code&code_challenge=${encodeURIComponent(pkce.challenge)}&code_challenge_method=S256`
    + `&scope=${encodeURIComponent(scope)}&state=${encodeURIComponent(state)}`;
  const consentGet = await req('GET', authUrl);
  assert.equal(consentGet.status, 200, consentGet.text);
  const consentCookie = cookieFrom(consentGet, '__Host-wf_consent');
  assert.ok(consentCookie, 'consent page must bind a host-only cookie');
  assert.ok(consentGet.text.includes(client.client_name), 'consent page must name the client');
  assert.ok(consentGet.text.includes('127.0.0.1:18790'), 'consent page must name the redirect host');
  if (scope.includes('workforce:sync')) {
    assert.ok(consentGet.text.includes('workforce:sync'));
    assert.ok(consentGet.text.includes('report runtime facts'));
  }
  const hidden = parseHiddenInputs(consentGet.text);
  assert.ok(hidden.consent_token);

  const consentPost = await req('POST', '/authorize', {
    cookie: consentCookie,
    form: { ...hidden, decision: 'approve' },
  });
  assert.equal(consentPost.status, 302, consentPost.text);
  const googleState = stateFromAuthUrl(consentPost.location);
  assert.ok(googleState);
  fakeOidc.setClaimsForState(googleState, claims);

  let callbackPath = `/callback?code=google-code-${claimSeq}&state=${encodeURIComponent(googleState)}`;
  if (extraCallbackParams) callbackPath += `&${new URLSearchParams(extraCallbackParams).toString()}`;
  const callback = await req('GET', callbackPath);
  assert.equal(callback.status, 302, callback.text);
  const redirect = new URL(callback.location);
  assert.equal(redirect.origin + redirect.pathname, redirectUri);
  const code = redirect.searchParams.get('code');
  assert.ok(code);
  assert.equal(redirect.searchParams.get('state'), state);

  const token = await req('POST', '/token', {
    form: {
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
      client_id: client.client_id,
      code_verifier: pkce.verifier,
    },
  });
  assert.equal(token.status, 200, token.text);
  assert.ok(token.json.access_token);
  assert.ok(token.json.refresh_token);
  assert.equal(token.json.token_type, 'Bearer');
  return { token: token.json, code, verifier: pkce.verifier, state };
}

async function mcp(accessToken, message, extraHeaders = {}) {
  return req('POST', '/mcp', {
    headers: {
      authorization: `Bearer ${accessToken}`,
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2025-06-18',
      ...extraHeaders,
    },
    body: message,
  });
}

async function callTool(accessToken, name, args = {}) {
  const res = await mcp(accessToken, {
    jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args },
  });
  return res;
}

function toolPayload(res) {
  assert.equal(res.status, 200, res.text);
  assert.ok(res.json.result, res.text);
  return JSON.parse(res.json.result.content[0].text);
}

// --- Fixtures ---------------------------------------------------------------

await store.createWorkspace({ id: 'ws_mcp', name: 'MCP Crew', slug: 'mcp', createdBy: 'test' });
await store.createWorkspace({ id: 'ws_other_mcp', name: 'Other MCP Crew', slug: 'other-mcp', createdBy: 'test' });
const wfMcp = store.forWorkspace('ws_mcp');
const wfOther = store.forWorkspace('ws_other_mcp');
await wfMcp.seedDefaultOrg({ reset: true });
await wfOther.seedDefaultOrg({ reset: true });
await wfOther.updateOrg({ name: 'Other MCP Org' }, { actor: 'test' });

const ownerUser = await store.upsertUser({ googleSub: 'sub_oauth_owner', email: 'oauth-owner@example.com', name: 'OAuth Owner' });
await store.addMember('ws_mcp', ownerUser.id, 'owner');
const managerUser = await store.upsertUser({ googleSub: 'sub_oauth_manager', email: 'oauth-manager@example.com', name: 'OAuth Manager' });
await store.addMember('ws_mcp', managerUser.id, 'manager');
const viewerUser = await store.upsertUser({ googleSub: 'sub_oauth_viewer', email: 'oauth-viewer@example.com', name: 'OAuth Viewer' });
await store.addMember('ws_mcp', viewerUser.id, 'viewer');
const otherUser = await store.upsertUser({ googleSub: 'sub_oauth_other', email: 'oauth-other@example.com', name: 'Other Owner' });
await store.addMember('ws_other_mcp', otherUser.id, 'owner');

const ownerClaims = { sub: 'sub_oauth_owner', email: 'oauth-owner@example.com', email_verified: true, name: 'OAuth Owner' };
const managerClaims = { sub: 'sub_oauth_manager', email: 'oauth-manager@example.com', email_verified: true, name: 'OAuth Manager' };
const viewerClaims = { sub: 'sub_oauth_viewer', email: 'oauth-viewer@example.com', email_verified: true, name: 'OAuth Viewer' };
const otherClaims = { sub: 'sub_oauth_other', email: 'oauth-other@example.com', email_verified: true, name: 'Other Owner' };

let client;
let ownerToken;
let readOnlyToken;
let managerToken;

// --- Tests ------------------------------------------------------------------

test('1. unauthenticated POST /mcp is 401 with resource_metadata; discovery uses crew.tenon.page', async () => {
  const unauth = await req('POST', '/mcp', { body: { jsonrpc: '2.0', id: 1, method: 'tools/list' } });
  assert.equal(unauth.status, 401, unauth.text);
  assert.equal(unauth.headers.get('set-cookie'), null);
  const header = unauth.headers.get('www-authenticate');
  assert.match(header, /resource_metadata="https:\/\/crew\.tenon\.page\/\.well-known\/oauth-protected-resource"/);

  const prm = await req('GET', '/.well-known/oauth-protected-resource');
  assert.equal(prm.status, 200, prm.text);
  assert.equal(prm.json.resource, 'https://crew.tenon.page/mcp');
  assert.deepEqual(prm.json.authorization_servers, ['https://crew.tenon.page']);
  assert.deepEqual(prm.json.scopes_supported, ['workforce:read', 'workforce:sync']);
  assert.equal(prm.json.bearer_methods_supported[0], 'header');

  const prmPath = await req('GET', '/.well-known/oauth-protected-resource/mcp');
  assert.equal(prmPath.status, 200, prmPath.text);
  assert.equal(prmPath.json.resource, 'https://crew.tenon.page/mcp');

  const asm = await req('GET', '/.well-known/oauth-authorization-server');
  assert.equal(asm.status, 200, asm.text);
  assert.equal(asm.json.issuer, 'https://crew.tenon.page');
  assert.equal(asm.json.authorization_endpoint, 'https://crew.tenon.page/authorize');
  assert.equal(asm.json.token_endpoint, 'https://crew.tenon.page/token');
  assert.equal(asm.json.registration_endpoint, 'https://crew.tenon.page/register');
  assert.equal(asm.json.revocation_endpoint, 'https://crew.tenon.page/revoke');
  assert.deepEqual(asm.json.code_challenge_methods_supported, ['S256']);

  // Bad bearer on /mcp is 401 with resource_metadata and no cookie.
  const bad = await mcp('not-a-real-token', { jsonrpc: '2.0', id: 1, method: 'ping' });
  assert.equal(bad.status, 401, bad.text);
  assert.match(bad.headers.get('www-authenticate'), /resource_metadata=/);
  assert.equal(bad.headers.get('set-cookie'), null);
});

test('2. DCR, PKCE and Google login complete; whoami returns the right workspace and role', async () => {
  // DCR allowlist: https or loopback only.
  const badRedirect = await req('POST', '/register', {
    body: { client_name: 'Bad', redirect_uris: ['javascript:alert(1)'] },
  });
  assert.equal(badRedirect.status, 400, badRedirect.text);
  assert.equal(badRedirect.json.error, 'invalid_redirect_uri');

  client = await registerClient({ clientName: 'OpenClaw' });
  assert.deepEqual(client.redirect_uris, [REDIRECT_URI]);
  assert.equal(client.token_endpoint_auth_method, 'none');

  // Missing PKCE is rejected at /authorize.
  const noPkce = await req('GET', `/authorize?client_id=${encodeURIComponent(client.client_id)}&redirect_uri=${encodeURIComponent(REDIRECT_URI)}&response_type=code&state=abc`);
  assert.equal(noPkce.status, 302, noPkce.text);
  assert.match(noPkce.location, /error=invalid_request/);

  const auth = await authorizeAndExchange({ client, claims: ownerClaims });
  ownerToken = auth.token;

  // Token is stored by SHA-256 hash only.
  const rawHash = crypto.createHash('sha256').update(ownerToken.access_token).digest('hex');
  const row = store.db.prepare('SELECT * FROM workforce_oauth_tokens WHERE token_hash = ?').get(rawHash);
  assert.ok(row, 'access token row must be stored by hash');
  assert.ok(!store.db.prepare('SELECT * FROM workforce_oauth_tokens WHERE token_hash = ?').get(ownerToken.access_token));
  assert.ok(!JSON.stringify(row).includes(ownerToken.access_token));

  // tools/list: six tools, no destructive tools.
  const list = await mcp(ownerToken.access_token, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.equal(list.status, 200, list.text);
  assert.deepEqual(list.json.result.tools.map((t) => t.name).sort(), [
    'get_change_feed', 'get_org_snapshot', 'get_sync_status', 'report_usage', 'submit_sync_report', 'whoami',
  ]);
  for (const t of list.json.result.tools) {
    assert.equal(t.scope, undefined, 'tool scope metadata must not leak');
  }

  const who = await callTool(ownerToken.access_token, 'whoami');
  const whoPayload = toolPayload(who);
  assert.equal(whoPayload.email, 'oauth-owner@example.com');
  assert.equal(whoPayload.client_name, 'OpenClaw');
  assert.equal(whoPayload.auth, 'oauth');
  assert.deepEqual(whoPayload.scopes, ['workforce:read', 'workforce:sync']);
  const ws = whoPayload.workspaces.find((w) => w.id === 'ws_mcp');
  assert.ok(ws);
  assert.equal(ws.role, 'owner');
  assert.ok(whoPayload.token_expires_at);
  assert.equal(whoPayload.client_id, client.client_id);
});

test('3. token for workspace A: snapshot on B is 404; report on B writes nothing and returns 404', async () => {
  const snapA = await callTool(ownerToken.access_token, 'get_org_snapshot', { workspace_id: 'ws_mcp' });
  const payloadA = toolPayload(snapA);
  assert.equal(payloadA.org.name, 'Tenon Crew');

  const snapB = await callTool(ownerToken.access_token, 'get_org_snapshot', { workspace_id: 'ws_other_mcp' });
  assert.equal(snapB.status, 404, snapB.text);
  assert.equal(snapB.json.error.code, -32004);

  const beforeOther = await wfOther.listSyncChanges({ limit: 1000 });
  const reportB = await callTool(ownerToken.access_token, 'submit_sync_report', {
    workspace_id: 'ws_other_mcp',
    report_id: 'rep_cross_b',
    employees: [{ agent_handle: 'ada', reported_state: 'paused' }],
  });
  assert.equal(reportB.status, 404, reportB.text);
  const afterOther = await wfOther.listSyncChanges({ limit: 1000 });
  assert.equal(afterOther.length, beforeOther.length, 'cross-workspace report must write nothing');
  assert.equal((await wfOther.getEmployee('emp_ada')).state, 'active');

  // Discovered agents land in the caller workspace only, as draft with source reported.
  const discover = await callTool(ownerToken.access_token, 'submit_sync_report', {
    workspace_id: 'ws_mcp',
    report_id: 'rep_discover_mcp',
    discovered_agents: [{ display_name: 'MCP Discovered', agent_handle: 'mcp-discovered', program: 'openclaw', tools: ['tasks'], source: 'reported' }],
  });
  const discoverPayload = toolPayload(discover);
  assert.ok(discoverPayload.applied.some((a) => a.agent_handle === 'mcp-discovered' && a.created === true));
  const discovered = (await wfMcp.listEmployees()).find((e) => e.agent_handle === 'mcp-discovered');
  assert.ok(discovered);
  assert.equal(discovered.state, 'draft');
  assert.equal(discovered.source, 'reported');
  assert.equal((await wfOther.listEmployees()).find((e) => e.agent_handle === 'mcp-discovered'), undefined);
});

test('4. read-only scope: submit_sync_report refused, read tools work; manager with sync scope also refused', async () => {
  const readClient = await registerClient({ clientName: 'Read Client' });
  const readAuth = await authorizeAndExchange({ client: readClient, scope: 'workforce:read', claims: ownerClaims });
  readOnlyToken = readAuth.token;
  assert.equal(readOnlyToken.expires_in, 3600);
  assert.equal(readOnlyToken.scope, 'workforce:read');

  const list = await mcp(readOnlyToken.access_token, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.deepEqual(list.json.result.tools.map((t) => t.name).sort(), [
    'get_change_feed', 'get_org_snapshot', 'get_sync_status', 'whoami',
  ]);

  const snapshot = await callTool(readOnlyToken.access_token, 'get_org_snapshot', { workspace_id: 'ws_mcp' });
  assert.equal(snapshot.status, 200, snapshot.text);

  const denied = await callTool(readOnlyToken.access_token, 'submit_sync_report', {
    workspace_id: 'ws_mcp', report_id: 'rep_ro_denied',
  });
  assert.equal(denied.status, 403, denied.text);
  assert.equal(denied.json.error.code, -32003);
  assert.match(denied.headers.get('www-authenticate'), /scope="workforce:sync"/);

  // A manager can hold workforce:sync scope, but write tools require owner/admin.
  const managerAuth = await authorizeAndExchange({ client: readClient, scope: 'workforce:read workforce:sync', claims: managerClaims });
  managerToken = managerAuth.token;
  assert.equal(managerToken.expires_in, 900);
  const managerDenied = await callTool(managerToken.access_token, 'submit_sync_report', {
    workspace_id: 'ws_mcp', report_id: 'rep_manager_denied',
  });
  assert.equal(managerDenied.status, 403, managerDenied.text);
  const managerRead = await callTool(managerToken.access_token, 'get_sync_status', { workspace_id: 'ws_mcp' });
  assert.equal(managerRead.status, 200, managerRead.text);
});

test('5. same report_id applies once; same change_id acks once (over MCP)', async () => {
  const draft = await wfMcp.createEmployee({
    display_name: 'MCP Hire', title: 'Agent', team_id: 'team_delivery',
    reports_to_employee_id: 'emp_mira', agent_handle: 'mcp-hire',
  }, { actor: 'test' });
  const hired = await wfMcp.hireEmployee(draft.id, { actor: 'test' });
  assert.equal(hired.employee.state, 'onboarding');

  const feed = await callTool(ownerToken.access_token, 'get_change_feed', { workspace_id: 'ws_mcp', limit: 200 });
  const feedPayload = toolPayload(feed);
  const hireChange = feedPayload.changes.find((c) => c.entity_id === draft.id && c.payload?.state === 'onboarding');
  assert.ok(hireChange, 'hire change must appear in the feed');

  const report = {
    workspace_id: 'ws_mcp',
    report_id: 'rep_mcp_idem',
    ack_change_ids: [hireChange.change_id],
    employees: [{ agent_handle: 'mcp-hire', reported_state: 'active', last_heartbeat_at: new Date().toISOString(), key_count: 1, keys_revoked: 0 }],
  };
  const first = await callTool(ownerToken.access_token, 'submit_sync_report', report);
  const firstPayload = toolPayload(first);
  const firstEmployee = firstPayload.applied.find((a) => a.agent_handle === 'mcp-hire');
  assert.equal(firstEmployee.state, 'active');
  assert.ok(firstPayload.applied.some((a) => a.change_id === hireChange.change_id && a.acked));

  const second = await callTool(ownerToken.access_token, 'submit_sync_report', report);
  const secondPayload = toolPayload(second);
  assert.equal(secondPayload.idempotent, true);
  assert.deepEqual(secondPayload.applied, firstPayload.applied);

  // Ack the same change id in a different report -> already_acked, no second ack timestamp.
  const third = await callTool(ownerToken.access_token, 'submit_sync_report', {
    workspace_id: 'ws_mcp', report_id: 'rep_mcp_idem_2', ack_change_ids: [hireChange.change_id],
  });
  const thirdPayload = toolPayload(third);
  assert.ok(thirdPayload.applied.some((a) => a.change_id === hireChange.change_id && a.already_acked === true));
  const changes = await wfMcp.listSyncChanges({ limit: 1000 });
  const acked = changes.find((c) => c.id === hireChange.change_id);
  const firstAck = firstPayload.applied.find((a) => a.change_id === hireChange.change_id);
  assert.equal(acked.acked_at, firstAck.acked_at);

  const events = await wfMcp.listEmployeeEvents({ employee_id: draft.id });
  assert.equal(events.filter((e) => e.type === 'employee.activated').length, 1);
  assert.equal((await wfMcp.getEmployee(draft.id)).state, 'active');
});

test('6. change feed pages with cursor; ack clears pending_changes; 15 minutes without report sets stale and raises drift', async () => {
  await wfMcp.updateOrg({ currency: 'USD' }, { actor: 'test' });
  await wfMcp.updateOrg({ currency: 'USD' }, { actor: 'test' });
  await wfMcp.updateOrg({ currency: 'USD' }, { actor: 'test' });

  const page1 = toolPayload(await callTool(ownerToken.access_token, 'get_change_feed', { workspace_id: 'ws_mcp', limit: 1 }));
  assert.equal(page1.changes.length, 1);
  assert.equal(page1.has_more, true);
  const page2 = toolPayload(await callTool(ownerToken.access_token, 'get_change_feed', {
    workspace_id: 'ws_mcp', cursor: page1.next_cursor, limit: 1,
  }));
  assert.equal(page2.changes.length, 1);
  assert.notEqual(page2.changes[0].change_id, page1.changes[0].change_id);

  // Ack all pending changes.
  const all = await wfMcp.listSyncChanges({ limit: 1000 });
  const pendingIds = all.filter((c) => !c.acked_at).map((c) => c.id);
  assert.ok(pendingIds.length > 0);
  const acked = toolPayload(await callTool(ownerToken.access_token, 'submit_sync_report', {
    workspace_id: 'ws_mcp', report_id: 'rep_ack_all', ack_change_ids: pendingIds,
  }));
  assert.ok(acked.applied.every((a) => a.acked));
  const status = toolPayload(await callTool(ownerToken.access_token, 'get_sync_status', { workspace_id: 'ws_mcp' }));
  assert.equal(status.pending_changes, 0);
  assert.equal(status.stale, false);

  // 20 minutes without a report -> stale true and drift raised.
  const old = new Date(Date.now() - 20 * 60 * 1000).toISOString();
  await wfMcp.setSyncMeta({ last_synced_at: old, updated_at: old });
  const staleStatus = toolPayload(await callTool(ownerToken.access_token, 'get_sync_status', { workspace_id: 'ws_mcp' }));
  assert.equal(staleStatus.stale, true);
  assert.ok(staleStatus.drift.some((d) => d.type === 'sync_stale'));
  assert.equal(staleStatus.stale_after_minutes, 15);
  assert.equal(staleStatus.pull_interval_seconds, 300);
});

test('7. every tool call produces one audit row with actor and client; no token or code appears in audit', async () => {
  const rows = (await store.listAuditEvents('ws_mcp', { limit: 2000 })).filter((r) => r.action === 'mcp.tools/call');
  assert.ok(rows.length >= 10);
  const ownerRows = rows.filter((r) => r.actor === 'oauth-owner@example.com');
  assert.ok(ownerRows.length >= 5);
  for (const row of rows) {
    assert.ok(row.client_id);
    assert.ok(row.client_name);
  }
  const openClawRows = ownerRows.filter((r) => r.client_id === client.client_id);
  assert.ok(openClawRows.length >= 5);
  for (const row of openClawRows) {
    assert.equal(row.client_id, client.client_id);
    assert.equal(row.client_name, 'OpenClaw');
    assert.ok(row.tool);
    assert.ok(row.outcome);
    assert.ok(row.request_id);
    assert.ok(row.ip);
    assert.match(row.args_digest, /^[0-9a-f]{64}$/);
    assert.ok(row.workspace_id);
  }
  const denied = rows.find((r) => r.tool === 'submit_sync_report' && r.outcome === 'insufficient_scope');
  assert.ok(denied, 'insufficient_scope must be audited');
  const notFound = rows.find((r) => r.outcome === 'not_found');
  assert.ok(notFound, '404 must be audited');

  const serialized = JSON.stringify(rows);
  for (const secret of [
    ownerToken.access_token, ownerToken.refresh_token,
    readOnlyToken.access_token, readOnlyToken.refresh_token,
    managerToken.access_token, managerToken.refresh_token,
  ]) {
    assert.ok(!serialized.includes(secret), 'audit must not contain raw OAuth tokens');
  }
  assert.ok(!serialized.includes('google-code-'));
  assert.ok(!serialized.includes('"instructions"'), 'raw snapshot payload must not be in audit');
});

test('8. rate limit returns 429 with Retry-After; a normal 5-minute poll stays under 10% of the limit', async () => {
  const rateUser = await store.upsertUser({ googleSub: 'sub_rate_user', email: 'rate-user@example.com', name: 'Rate User' });
  await store.addMember('ws_mcp', rateUser.id, 'owner');
  const rateClient = await registerClient({ clientName: 'Rate Client' });
  const rateAuth = await authorizeAndExchange({
    client: rateClient, scope: 'workforce:read', claims: { sub: 'sub_rate_user', email: 'rate-user@example.com', email_verified: true },
  });
  const token = rateAuth.token.access_token;
  let saw429 = null;
  for (let i = 0; i < 125; i += 1) {
    const res = await mcp(token, { jsonrpc: '2.0', id: i, method: 'ping' });
    if (res.status === 429) {
      saw429 = res;
      break;
    }
    assert.equal(res.status, 200, `request ${i + 1}: ${res.text}`);
  }
  assert.ok(saw429, 'the 121st read in a minute must be rate limited');
  assert.ok(Number(saw429.headers.get('retry-after')) >= 1);
  assert.equal(saw429.headers.get('set-cookie'), null);

  // 5-minute poll = 12 calls/hour; 12 / (120 * 60) = 0.17% of the read budget.
  const pollCallsPerHour = 12;
  const readBudgetPerHour = 120 * 60;
  assert.ok(pollCallsPerHour / readBudgetPerHour < 0.10);
  const pollUser = await store.upsertUser({ googleSub: 'sub_poll_user', email: 'poll-user@example.com', name: 'Poll User' });
  await store.addMember('ws_mcp', pollUser.id, 'owner');
  const pollClient = await registerClient({ clientName: 'Poll Client' });
  const pollAuth = await authorizeAndExchange({
    client: pollClient, scope: 'workforce:read', claims: { sub: 'sub_poll_user', email: 'poll-user@example.com', email_verified: true },
  });
  for (let i = 0; i < pollCallsPerHour; i += 1) {
    const res = await mcp(pollAuth.token.access_token, { jsonrpc: '2.0', id: i, method: 'ping' });
    assert.equal(res.status, 200, `poll call ${i + 1}: ${res.text}`);
  }
});

test('9. end to end over MCP: six tools, hire request becomes active on report, termination only after checklist', async () => {
  const list = await mcp(ownerToken.access_token, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.equal(list.json.result.tools.length, 6);

  const draft = await wfMcp.createEmployee({
    display_name: 'E2E Agent', title: 'Agent', team_id: 'team_delivery',
    reports_to_employee_id: 'emp_mira', agent_handle: 'e2e-agent',
  }, { actor: 'owner@example.com' });
  const hired = await wfMcp.hireEmployee(draft.id, { actor: 'owner@example.com' });
  assert.equal(hired.employee.state, 'onboarding');

  const feed = toolPayload(await callTool(ownerToken.access_token, 'get_change_feed', { workspace_id: 'ws_mcp', limit: 200 }));
  const hireChange = feed.changes.find((c) => c.entity_id === draft.id && c.payload?.state === 'onboarding');
  assert.ok(hireChange);

  const active = toolPayload(await callTool(ownerToken.access_token, 'submit_sync_report', {
    workspace_id: 'ws_mcp',
    report_id: 'rep_e2e_active',
    ack_change_ids: [hireChange.change_id],
    employees: [{ agent_handle: 'e2e-agent', reported_state: 'active', last_heartbeat_at: new Date().toISOString(), key_count: 1, keys_revoked: 0 }],
  }));
  assert.equal(active.applied.find((a) => a.agent_handle === 'e2e-agent').state, 'active');
  assert.equal((await wfMcp.getEmployee(draft.id)).state, 'active');

  // Terminate request, then report terminated with an incomplete checklist.
  await wfMcp.terminateEmployee(draft.id, { reason: 'done', task_disposition: 'team_queue' }, { actor: 'owner@example.com' });
  const incomplete = toolPayload(await callTool(ownerToken.access_token, 'submit_sync_report', {
    workspace_id: 'ws_mcp',
    report_id: 'rep_e2e_term_incomplete',
    employees: [{
      agent_handle: 'e2e-agent', reported_state: 'terminated', key_count: 1, keys_revoked: 1,
      offboard_checklist: { task_assignment_blocked: true, heartbeat_stopped: true, keys_revoked: true },
    }],
  }));
  assert.ok(incomplete.rejected.some((r) => r.reason === 'termination_not_confirmed'));
  assert.equal((await wfMcp.getEmployee(draft.id)).state, 'terminating');

  const complete = toolPayload(await callTool(ownerToken.access_token, 'submit_sync_report', {
    workspace_id: 'ws_mcp',
    report_id: 'rep_e2e_term_complete',
    employees: [{
      agent_handle: 'e2e-agent', reported_state: 'terminated', key_count: 1, keys_revoked: 1,
      offboard_checklist: {
        task_assignment_blocked: true, heartbeat_stopped: true, keys_revoked: true,
        tasks_reassigned: true, context_access_revoked: true, agent_stopped: true,
      },
    }],
  }));
  assert.equal(complete.applied.find((a) => a.agent_handle === 'e2e-agent').state, 'terminated');
  const terminated = await wfMcp.getEmployee(draft.id);
  assert.equal(terminated.state, 'terminated');
  assert.ok(terminated.terminated_at);

  // report_usage over MCP.
  const usage = toolPayload(await callTool(ownerToken.access_token, 'report_usage', {
    workspace_id: 'ws_mcp', employee_id: draft.id,
    period_start: '2026-12-01T00:00:00.000Z', period_end: '2026-12-08T00:00:00.000Z',
    cost_usd: 3.25, tokens: { input: 100, output: 50 }, source: 'openclaw', note: 'e2e',
  }));
  assert.equal(usage.recorded, true);
  assert.ok(usage.period_id);
});

test('10. refresh rotation: old access token rejected after refresh; revocation kills the session', async () => {
  const refreshClient = await registerClient({ clientName: 'Refresh Client' });
  const auth = await authorizeAndExchange({ client: refreshClient, scope: 'workforce:read', claims: ownerClaims });
  const oldAccess = auth.token.access_token;
  const oldRefresh = auth.token.refresh_token;

  const before = await mcp(oldAccess, { jsonrpc: '2.0', id: 1, method: 'ping' });
  assert.equal(before.status, 200, before.text);

  const refreshed = await req('POST', '/token', {
    form: {
      grant_type: 'refresh_token',
      refresh_token: oldRefresh,
      client_id: refreshClient.client_id,
    },
  });
  assert.equal(refreshed.status, 200, refreshed.text);
  assert.notEqual(refreshed.json.access_token, oldAccess);
  assert.notEqual(refreshed.json.refresh_token, oldRefresh);
  assert.equal(refreshed.headers.get('set-cookie'), null);

  const oldAccessAfter = await mcp(oldAccess, { jsonrpc: '2.0', id: 2, method: 'ping' });
  assert.equal(oldAccessAfter.status, 401, oldAccessAfter.text);

  const oldRefreshReplay = await req('POST', '/token', {
    form: {
      grant_type: 'refresh_token',
      refresh_token: oldRefresh,
      client_id: refreshClient.client_id,
    },
  });
  assert.equal(oldRefreshReplay.status, 400, oldRefreshReplay.text);
  assert.equal(oldRefreshReplay.json.error, 'invalid_grant');

  const newAccess = await mcp(refreshed.json.access_token, { jsonrpc: '2.0', id: 3, method: 'ping' });
  assert.equal(newAccess.status, 200, newAccess.text);

  const revoke = await req('POST', '/revoke', { form: { token: refreshed.json.access_token } });
  assert.equal(revoke.status, 200, revoke.text);
  const afterRevoke = await mcp(refreshed.json.access_token, { jsonrpc: '2.0', id: 4, method: 'ping' });
  assert.equal(afterRevoke.status, 401, afterRevoke.text);
});

test('11. host isolation: UI session cookie has no Domain; /mcp sets no cookie', async () => {
  const token = signWorkforceServiceToken({
    sub: 'sub_oauth_owner', email: 'oauth-owner@example.com', name: 'OAuth Owner',
    workspace_id: 'ws_mcp', workspace_slug: 'mcp', workspace_name: 'MCP Crew', role: 'owner',
  }, SERVICE_TOKEN_KEY);
  const sso = await req('GET', `/auth/sso?token=${encodeURIComponent(token)}`);
  assert.equal(sso.status, 303, sso.text);
  const sessionCookie = sso.setCookies.find((c) => c.startsWith('__Host-wf_session='));
  assert.ok(sessionCookie);
  assert.ok(!/;\s*Domain=/i.test(sessionCookie), 'session cookie must be host-only');

  const unauth = await req('POST', '/mcp', { body: { jsonrpc: '2.0', id: 1, method: 'ping' } });
  assert.equal(unauth.status, 401);
  assert.equal(unauth.headers.get('set-cookie'), null);

  const ok = await mcp(ownerToken.access_token, { jsonrpc: '2.0', id: 1, method: 'ping' });
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.headers.get('set-cookie'), null);

  const tool = await callTool(ownerToken.access_token, 'whoami');
  assert.equal(tool.status, 200, tool.text);
  assert.equal(tool.headers.get('set-cookie'), null);

  // The consent cookie is host-prefixed and has no Domain.
  const consent = await req('GET', `/authorize?client_id=${encodeURIComponent(client.client_id)}&redirect_uri=${encodeURIComponent(REDIRECT_URI)}&response_type=code&code_challenge=${'A'.repeat(43)}&code_challenge_method=S256&state=s1`);
  const consentCookie = consent.setCookies.find((c) => c.startsWith('__Host-wf_consent='));
  assert.ok(consentCookie);
  assert.ok(!/;\s*Domain=/i.test(consentCookie));
});

async function authorizeCodeOnly({ client, scope = 'workforce:read', claims, redirectUri = REDIRECT_URI }) {
  const pkce = pkcePair();
  const state = `clientstate_${++claimSeq}`;
  const authUrl = `/authorize?client_id=${encodeURIComponent(client.client_id)}&redirect_uri=${encodeURIComponent(redirectUri)}`
    + `&response_type=code&code_challenge=${encodeURIComponent(pkce.challenge)}&code_challenge_method=S256`
    + `&scope=${encodeURIComponent(scope)}&state=${encodeURIComponent(state)}`;
  const consentGet = await req('GET', authUrl);
  assert.equal(consentGet.status, 200, consentGet.text);
  const consentCookie = cookieFrom(consentGet, '__Host-wf_consent');
  const hidden = parseHiddenInputs(consentGet.text);
  const consentPost = await req('POST', '/authorize', {
    cookie: consentCookie,
    form: { ...hidden, decision: 'approve' },
  });
  assert.equal(consentPost.status, 302, consentPost.text);
  const googleState = stateFromAuthUrl(consentPost.location);
  fakeOidc.setClaimsForState(googleState, claims);
  const callback = await req('GET', `/callback?code=google-code-${claimSeq}&state=${encodeURIComponent(googleState)}`);
  assert.equal(callback.status, 302, callback.text);
  const redirect = new URL(callback.location);
  assert.equal(redirect.origin + redirect.pathname, redirectUri);
  return { code: redirect.searchParams.get('code'), verifier: pkce.verifier, state };
}

test('12. authorize deny requires a valid consent token and a registered redirect_uri', async () => {
  const denyClient = await registerClient({ clientName: 'Deny Client' });

  // Unauthenticated/forged deny POST with an arbitrary redirect must not redirect.
  const forged = await req('POST', '/authorize', {
    form: { decision: 'deny', redirect_uri: 'https://evil.example/phish', state: 'x' },
  });
  assert.equal(forged.status, 400, forged.text);
  assert.equal(forged.location, null);
  assert.equal(forged.json.error, 'invalid_request');

  const pkce = pkcePair();
  const state = `deny_${++claimSeq}`;
  const authUrl = `/authorize?client_id=${encodeURIComponent(denyClient.client_id)}&redirect_uri=${encodeURIComponent(REDIRECT_URI)}`
    + `&response_type=code&code_challenge=${encodeURIComponent(pkce.challenge)}&code_challenge_method=S256`
    + `&scope=${encodeURIComponent('workforce:read')}&state=${encodeURIComponent(state)}`;
  const consentGet = await req('GET', authUrl);
  assert.equal(consentGet.status, 200, consentGet.text);
  const cookie = cookieFrom(consentGet, '__Host-wf_consent');
  const hidden = parseHiddenInputs(consentGet.text);

  // Valid consent token but tampered redirect_uri: rejected, no redirect.
  const tampered = await req('POST', '/authorize', {
    cookie,
    form: { ...hidden, redirect_uri: 'https://evil.example/phish', decision: 'deny' },
  });
  assert.equal(tampered.status, 400, tampered.text);
  assert.equal(tampered.location, null);

  // Genuine deny redirects only to the registered redirect_uri.
  const deny = await req('POST', '/authorize', {
    cookie,
    form: { ...hidden, decision: 'deny' },
  });
  assert.equal(deny.status, 302, deny.text);
  const location = new URL(deny.location);
  assert.equal(location.origin + location.pathname, REDIRECT_URI);
  assert.equal(location.searchParams.get('error'), 'access_denied');
  assert.equal(location.searchParams.get('state'), state);
});

test('13. revoking an access token also revokes its paired refresh token', async () => {
  const revokeClient = await registerClient({ clientName: 'Revoke Access Client' });
  const auth = await authorizeAndExchange({ client: revokeClient, scope: 'workforce:read', claims: ownerClaims });
  const revoke = await req('POST', '/revoke', { form: { token: auth.token.access_token } });
  assert.equal(revoke.status, 200, revoke.text);
  assert.equal(revoke.json.revoked, true);

  const refreshed = await req('POST', '/token', {
    form: {
      grant_type: 'refresh_token',
      refresh_token: auth.token.refresh_token,
      client_id: revokeClient.client_id,
    },
  });
  assert.equal(refreshed.status, 400, refreshed.text);
  assert.equal(refreshed.json.error, 'invalid_grant');
  assert.equal(refreshed.json.access_token, undefined);

  const after = await mcp(auth.token.access_token, { jsonrpc: '2.0', id: 1, method: 'ping' });
  assert.equal(after.status, 401, after.text);
});

test('14. authorization code and refresh token consumption is atomic under concurrent replay', async () => {
  const concurrentClient = await registerClient({ clientName: 'Concurrent Client' });
  const { code, verifier } = await authorizeCodeOnly({ client: concurrentClient, scope: 'workforce:read', claims: ownerClaims });
  const codeForm = {
    grant_type: 'authorization_code',
    code,
    redirect_uri: REDIRECT_URI,
    client_id: concurrentClient.client_id,
    code_verifier: verifier,
  };
  const codeResults = await Promise.all([
    req('POST', '/token', { form: codeForm }),
    req('POST', '/token', { form: codeForm }),
  ]);
  const codeWinners = codeResults.filter((r) => r.status === 200);
  const codeLosers = codeResults.filter((r) => r.status === 400 && r.json?.error === 'invalid_grant');
  assert.equal(codeWinners.length, 1, codeResults.map((r) => `${r.status} ${r.text}`).join(' | '));
  assert.equal(codeLosers.length, 1, codeResults.map((r) => `${r.status} ${r.text}`).join(' | '));
  const winner = codeWinners[0].json;
  assert.equal((await mcp(winner.access_token, { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 200);

  const refreshForm = {
    grant_type: 'refresh_token',
    refresh_token: winner.refresh_token,
    client_id: concurrentClient.client_id,
  };
  const refreshResults = await Promise.all([
    req('POST', '/token', { form: refreshForm }),
    req('POST', '/token', { form: refreshForm }),
  ]);
  const refreshWinners = refreshResults.filter((r) => r.status === 200);
  const refreshLosers = refreshResults.filter((r) => r.status === 400 && r.json?.error === 'invalid_grant');
  assert.equal(refreshWinners.length, 1, refreshResults.map((r) => `${r.status} ${r.text}`).join(' | '));
  assert.equal(refreshLosers.length, 1, refreshResults.map((r) => `${r.status} ${r.text}`).join(' | '));
  const rotated = refreshWinners[0].json;
  assert.notEqual(rotated.access_token, winner.access_token);
  // The concurrent loser is inside the grace window, so the winner stays valid.
  assert.equal((await mcp(rotated.access_token, { jsonrpc: '2.0', id: 2, method: 'ping' })).status, 200);
});

test('15. OAuth lifecycle writes audit rows with client_id, actor and IP but no token or code values', async () => {
  const rows = await store.listAuditEvents('oauth', { limit: 1000 });
  const actions = new Set(rows.map((r) => r.action));
  for (const action of [
    'oauth.client.register',
    'oauth.consent.approve',
    'oauth.consent.deny',
    'oauth.token.issue',
    'oauth.token.refresh',
    'oauth.token.revoke',
  ]) {
    assert.ok(actions.has(action), `missing audit action ${action}`);
  }
  const issue = rows.find((r) => r.action === 'oauth.token.issue');
  assert.ok(issue.client_id, 'token audit row must carry client_id');
  assert.ok(issue.ip, 'token audit row must carry IP');
  assert.match(String(issue.actor), /@example\.com$/, 'token audit row must identify the user');
  const serialized = JSON.stringify(rows);
  assert.ok(!serialized.includes('access_token'));
  assert.ok(!serialized.includes('refresh_token'));
  assert.ok(!serialized.includes('authorization_code'));
  assert.ok(!serialized.includes('"code"'));
});

test('16. MCP OAuth callback forwards Google iss and the full query string to exchangeCallback', async () => {
  fakeOidc.setRequireIssuer('https://accounts.google.com');
  try {
    const issClient = await registerClient({ clientName: 'OpenClaw ISS' });
    const auth = await authorizeAndExchange({
      client: issClient,
      claims: ownerClaims,
      extraCallbackParams: { iss: 'https://accounts.google.com', hd: 'example.com' },
    });
    assert.ok(auth.token.access_token);
    const forwarded = new URL(fakeOidc.lastCallbackUrl);
    assert.equal(forwarded.origin + forwarded.pathname, `${PUBLIC_URL}/callback`);
    assert.equal(forwarded.searchParams.get('iss'), 'https://accounts.google.com');
    assert.equal(forwarded.searchParams.get('hd'), 'example.com');
    assert.ok(forwarded.searchParams.get('state'));
    assert.notEqual(forwarded.searchParams.get('state'), auth.state);
    assert.ok(forwarded.searchParams.get('code'));
  } finally {
    fakeOidc.setRequireIssuer(null);
  }
});
