// Spaces crew copy/move HTML routes (M0.2 / M0.5 integration).
// Exercises /w/:slug/crew/copy and /w/:slug/crew/move against a local SQLite
// store and a stub Workforce /api/org/transfer service. No live data.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { signSpacesServiceToken } from '../lib/spaces-sso.mjs';
import { verifySpacesToWorkforceToken } from '../lib/workforce-sso.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spaces-crew-pages-'));
const SSO_KEY = 'test-spaces-crew-pages-sso-key-0123456789abcdef0123';
const SESSION_SECRET = 'test-spaces-crew-pages-session-secret-0123456789abcdef';
const SERVICE_KEY = 'test-spaces-crew-pages-workforce-service-key-0123456789';

// --- Stub Workforce service -------------------------------------------------
const stub = {
  requests: [],
  mode: 'ok',
  blockers: [],
};

const COUNTS = {
  org: 1,
  teams: 6,
  positions: 14,
  employees: 14,
  reporting_edges: 20,
  edges: 20,
  edges_active: 13,
  edges_ended: 7,
};

const workforceStub = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString('utf8');
  let body = null;
  try { body = raw ? JSON.parse(raw) : null; } catch { body = null; }
  const auth = String(req.headers.authorization || '');
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : null;
  const verified = verifySpacesToWorkforceToken(token, SERVICE_KEY);
  stub.requests.push({
    method: req.method,
    url: req.url,
    claims: verified.ok ? verified.claims : null,
    body,
  });
  const send = (status, payload) => {
    const text = JSON.stringify(payload);
    res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
    res.end(text);
  };
  if (!verified.ok) {
    send(401, { error: 'Unauthorized service token', code: 'service_auth_failed' });
    return;
  }
  if (stub.mode === 'target_has_org') {
    send(409, { error: 'Target workspace already has a Workforce org', code: 'target_has_org' });
    return;
  }
  const from = body?.from_workspace_id;
  const to = body?.to_workspace_id;
  const mode = body?.mode || 'copy';
  if (stub.mode === 'quiesce' && mode === 'move' && body?.dry_run !== true) {
    send(409, {
      error: 'Crew is still running',
      code: 'quiesce_violation',
      details: {
        blockers: [{ employee_id: 'emp_ava', name: 'Ava Chen', status: 'active' }],
      },
    });
    return;
  }
  if (body?.dry_run === true) {
    const payload = {
      dry_run: true,
      mode,
      from_workspace_id: from,
      to_workspace_id: to,
      name: body?.name || (mode === 'move' ? 'Crew Source Crew' : 'Crew Source (copy)'),
      counts: COUNTS,
      target: { has_org: false },
    };
    if (mode === 'move') {
      payload.stayed = { tasks: 14, goals: 3, action_items: 9, context_refs: 2, shared_agents: 1 };
      payload.dangling_task_refs = 7;
      payload.blockers = stub.blockers;
    } else {
      payload.source = {
        employees: 14,
        teams: 6,
        positions: 14,
        reporting_edges: 20,
        edges_active: 13,
        edges_ended: 7,
      };
    }
    send(200, payload);
    return;
  }
  const payload = {
    ok: true,
    dry_run: false,
    mode,
    transfer_id: `xfer_stub_${stub.requests.length}`,
    replayed: false,
    from_workspace_id: from,
    to_workspace_id: to,
    name: body?.name || (mode === 'move' ? 'Crew Source Crew' : 'Crew Source (copy)'),
    counts: COUNTS,
  };
  if (mode === 'move') {
    payload.stayed = { tasks: 14, goals: 3, action_items: 9, context_refs: 2, shared_agents: 1 };
    payload.dangling_task_refs = 7;
  } else {
    payload.employees = { total: 14, draft: 14 };
  }
  send(201, payload);
});
await new Promise((resolve) => workforceStub.listen(0, '127.0.0.1', resolve));
const workforceUrl = `http://127.0.0.1:${workforceStub.address().port}`;

// --- Spaces server ----------------------------------------------------------
const DB_PATH = path.join(tmpDir, 'spaces.sqlite');
process.env.SPACES_DB = DB_PATH;
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
process.env.SPACES_STORE = 'sqlite';
process.env.SPACES_AUTH = 'tenon-sso';
process.env.SPACES_SSO_KEY = SSO_KEY;
process.env.SPACES_SESSION_SECRET = SESSION_SECRET;
process.env.SPACES_PUBLIC_URL = 'http://spaces.test';
process.env.SPACES_WORKFORCE_URL = workforceUrl;
process.env.SPACES_WORKFORCE_SERVICE_KEY = SERVICE_KEY;
process.env.SPACES_LOGIN_LIMIT = '10000';
process.env.SPACES_API_LIMIT = '10000';
process.env.SPACES_WRITE_LIMIT = '10000';
delete process.env.NODE_ENV;
delete process.env.K_SERVICE;

const { server, store } = await import('../spaces/server.mjs');
if (!server.listening) await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;

after(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  workforceStub.closeAllConnections?.();
  await new Promise((resolve) => workforceStub.close(resolve));
  try { await store.close(); } catch { /* ignore */ }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function req(method, pathname, { cookie = null, headers = {}, body = undefined, form = undefined } = {}) {
  const h = { ...headers };
  if (cookie) h.cookie = cookie;
  let payload = body;
  if (form !== undefined) {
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

async function ssoLogin(sub, email, name = null) {
  const token = signSpacesServiceToken({ sub, email, name }, SSO_KEY);
  const res = await req('POST', '/auth/sso', {
    headers: { origin: 'https://tenon.page', 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token }).toString(),
  });
  assert.equal(res.status, 303, res.text);
  const cookie = cookieFrom(res, '__Host-spaces_session');
  assert.ok(cookie, 'SSO must set __Host-spaces_session');
  const session = await req('GET', '/api/session', { cookie });
  assert.equal(session.status, 200, session.text);
  return { cookie, csrf: session.json.csrf_token };
}

const owner = await store.upsertUser({ googleSub: 'sub_cp_owner', email: 'cp-owner@example.com', name: 'Owner' });
const member = await store.upsertUser({ googleSub: 'sub_cp_member', email: 'cp-member@example.com', name: 'Member' });
const stranger = await store.upsertUser({ googleSub: 'sub_cp_stranger', email: 'cp-stranger@example.com', name: 'Stranger' });

for (const ws of [
  { id: 'ws_cp_src', name: 'Crew Source', slug: 'crew-src' },
  { id: 'ws_cp_dst', name: 'Crew Target', slug: 'crew-dst' },
  { id: 'ws_cp_arch', name: 'Crew Archived', slug: 'crew-arch' },
  { id: 'ws_cp_life', name: 'Crew Lifecycle', slug: 'crew-life' },
]) {
  await store.createWorkspace({
    id: ws.id,
    name: ws.name,
    slug: ws.slug,
    actor: 'cp-owner@example.com',
    ownerUserId: owner.id,
    auditId: `aud_${ws.id}`,
  });
}
await store.addMember('ws_cp_src', member.id, 'member');
await store.archiveWorkspace('ws_cp_arch', { actor: 'cp-owner@example.com', auditId: 'aud_cp_arch' });

const ownerLogin = await ssoLogin('sub_cp_owner', 'cp-owner@example.com', 'Owner');
const memberLogin = await ssoLogin('sub_cp_member', 'cp-member@example.com', 'Member');
const strangerLogin = await ssoLogin('sub_cp_stranger', 'cp-stranger@example.com', 'Stranger');

function postForm(pathname, { cookie, csrf, fields = {} }) {
  return req('POST', pathname, {
    cookie,
    form: csrf === undefined ? fields : { _csrf: csrf, ...fields },
  });
}

test('route: crew copy and move pages redirect anonymous users to login', async () => {
  for (const page of ['copy', 'move']) {
    const res = await req('GET', `/w/crew-src/crew/${page}`);
    assert.equal(res.status, 303, res.text);
    assert.equal(res.location, `/login?redirect_to=%2Fw%2Fcrew-src%2Fcrew%2F${page}`);
  }
});

test('route: owner sees copy page with target picker and CSRF', async () => {
  const res = await req('GET', '/w/crew-src/crew/copy', { cookie: ownerLogin.cookie });
  assert.equal(res.status, 200, res.text);
  assert.match(res.headers.get('content-type'), /text\/html/);
  assert.match(res.text, /<h1>Copy crew<\/h1>/);
  assert.match(res.text, /<form method="post" action="\/w\/crew-src\/crew\/copy" class="form" id="crew-copy-form">/);
  assert.match(res.text, /<fieldset class="copy-targets"/);
  assert.match(res.text, /name="target_workspace_id" value="ws_cp_dst"/);
  assert.doesNotMatch(res.text, /name="target_workspace_id" value="ws_cp_src"/);
  assert.match(res.text, /name="_csrf" value="/);
  assert.match(res.text, /id="crew-copy-form"[\s\S]*name="dry_run" value="1"/);
});

test('route: owner sees move page with target picker, warnings and CSRF', async () => {
  const res = await req('GET', '/w/crew-src/crew/move', { cookie: ownerLogin.cookie });
  assert.equal(res.status, 200, res.text);
  assert.match(res.headers.get('content-type'), /text\/html/);
  assert.match(res.text, /<h1>Move crew<\/h1>/);
  assert.match(res.text, /<form method="post" action="\/w\/crew-src\/crew\/move" class="form" id="crew-move-form">/);
  assert.match(res.text, /name="target_workspace_id" value="ws_cp_dst"/);
  assert.doesNotMatch(res.text, /name="target_workspace_id" value="ws_cp_src"/);
  assert.match(res.text, /id="move-warnings-title">Before you move<\/h2>/);
  assert.match(res.text, /name="_csrf" value="/);
});

test('route: non-member gets 404 and plain member gets 403 on both pages', async () => {
  for (const page of ['copy', 'move']) {
    const strangerRes = await req('GET', `/w/crew-src/crew/${page}`, { cookie: strangerLogin.cookie });
    assert.equal(strangerRes.status, 404, strangerRes.text);
    assert.match(strangerRes.text, /That page does not exist\./);
    const memberRes = await req('GET', `/w/crew-src/crew/${page}`, { cookie: memberLogin.cookie });
    assert.equal(memberRes.status, 403, memberRes.text);
    assert.match(memberRes.text, /Only workspace owners or admins can/);
  }
});

test('route: copy preview returns 200 with counts and confirm form', async () => {
  stub.mode = 'ok';
  const before = stub.requests.length;
  const res = await postForm('/w/crew-src/crew/copy', {
    cookie: ownerLogin.cookie,
    csrf: ownerLogin.csrf,
    fields: { target_workspace_id: 'ws_cp_dst', name: 'New Crew', dry_run: '1' },
  });
  assert.equal(res.status, 200, res.text);
  assert.match(res.text, /<h1>Copy crew<\/h1>/);
  assert.match(res.text, /Preview: copy to Crew Target/);
  assert.match(res.text, /Preview counts/);
  assert.match(res.text, /id="crew-copy-confirm-form"/);
  assert.match(res.text, /action="\/w\/crew-src\/crew\/copy"/);
  assert.match(res.text, /name="target_workspace_id" value="ws_cp_dst"/);
  assert.match(res.text, /name="name" value="New Crew"/);
  assert.equal(stub.requests.length, before + 1);
  const sent = stub.requests.at(-1);
  assert.equal(sent.body.mode, 'copy');
  assert.equal(sent.body.dry_run, true);
  assert.equal(sent.body.from_workspace_id, 'ws_cp_src');
  assert.equal(sent.body.to_workspace_id, 'ws_cp_dst');
  assert.equal(sent.claims.mode, 'copy');
});

test('route: copy confirm renders the result page', async () => {
  stub.mode = 'ok';
  const res = await postForm('/w/crew-src/crew/copy', {
    cookie: ownerLogin.cookie,
    csrf: ownerLogin.csrf,
    fields: { target_workspace_id: 'ws_cp_dst', name: 'New Crew', dry_run: '0' },
  });
  assert.equal(res.status, 200, res.text);
  assert.match(res.text, /<h1>Crew copied<\/h1>/);
  assert.match(res.text, /Crew copied to Crew Target\./);
  assert.match(res.text, /What was copied/);
  assert.match(res.text, /Transfer ID: <code>xfer_stub_/);
  assert.match(res.text, /Open Crew Target/);
  const sent = stub.requests.at(-1);
  assert.equal(sent.body.mode, 'copy');
  assert.equal(sent.body.dry_run, false);
});

test('route: copy 409 target_has_org renders the page with the message', async () => {
  stub.mode = 'target_has_org';
  const res = await postForm('/w/crew-src/crew/copy', {
    cookie: ownerLogin.cookie,
    csrf: ownerLogin.csrf,
    fields: { target_workspace_id: 'ws_cp_dst', dry_run: '1' },
  });
  stub.mode = 'ok';
  assert.equal(res.status, 409, res.text);
  assert.match(res.text, /<h1>Copy crew<\/h1>/);
  assert.match(res.text, /That workspace already has a crew\. Pick a different target\./);
  assert.match(res.text, /id="crew-copy-form"/);
});

test('route: move preview shows counts, stayed warning and confirm form', async () => {
  stub.mode = 'ok';
  stub.blockers = [];
  const res = await postForm('/w/crew-src/crew/move', {
    cookie: ownerLogin.cookie,
    csrf: ownerLogin.csrf,
    fields: { target_workspace_id: 'ws_cp_dst', dry_run: '1' },
  });
  assert.equal(res.status, 200, res.text);
  assert.match(res.text, /<h1>Move crew<\/h1>/);
  assert.match(res.text, /Preview: move to Crew Target/);
  assert.match(res.text, /Moved counts|Preview counts/);
  assert.match(res.text, /14 tasks stay in Crew Source/);
  assert.match(res.text, /id="crew-move-confirm-form"/);
  assert.match(res.text, /name="confirm_slug"/);
  assert.match(res.text, /action="\/w\/crew-src\/crew\/move"/);
  const sent = stub.requests.at(-1);
  assert.equal(sent.body.mode, 'move');
  assert.equal(sent.body.dry_run, true);
  assert.equal(sent.claims.mode, 'move');
});

test('route: move preview with blockers lists employees and hides confirm', async () => {
  stub.mode = 'ok';
  stub.blockers = [{ employee_id: 'emp_ava', name: 'Ava Chen', status: 'active' }];
  const res = await postForm('/w/crew-src/crew/move', {
    cookie: ownerLogin.cookie,
    csrf: ownerLogin.csrf,
    fields: { target_workspace_id: 'ws_cp_dst', dry_run: '1' },
  });
  stub.blockers = [];
  assert.equal(res.status, 200, res.text);
  assert.match(res.text, /Crew is still running/);
  assert.match(res.text, /Ava Chen/);
  assert.doesNotMatch(res.text, /id="crew-move-confirm-form"/);
});

test('route: move confirm requires the typed source slug and then renders the result', async () => {
  stub.mode = 'ok';
  const wrong = await postForm('/w/crew-src/crew/move', {
    cookie: ownerLogin.cookie,
    csrf: ownerLogin.csrf,
    fields: { target_workspace_id: 'ws_cp_dst', dry_run: '0', confirm_slug: 'wrong-slug' },
  });
  assert.equal(wrong.status, 400, wrong.text);
  assert.match(wrong.text, /Type the source workspace slug exactly to confirm the move\./);
  assert.doesNotMatch(wrong.text, /Crew moved/);
  assert.match(wrong.text, /id="crew-move-form"/);

  const ok = await postForm('/w/crew-src/crew/move', {
    cookie: ownerLogin.cookie,
    csrf: ownerLogin.csrf,
    fields: { target_workspace_id: 'ws_cp_dst', dry_run: '0', confirm_slug: 'crew-src' },
  });
  assert.equal(ok.status, 200, ok.text);
  assert.match(ok.text, /<h1>Crew moved<\/h1>/);
  assert.match(ok.text, /Crew moved to Crew Target\./);
  assert.match(ok.text, /What was moved/);
  assert.match(ok.text, /Transfer ID: <code>xfer_stub_/);
  const sent = stub.requests.at(-1);
  assert.equal(sent.body.mode, 'move');
  assert.equal(sent.body.dry_run, false);
});

test('route: move 409 quiesce_violation renders blockers and message', async () => {
  stub.mode = 'quiesce';
  const res = await postForm('/w/crew-src/crew/move', {
    cookie: ownerLogin.cookie,
    csrf: ownerLogin.csrf,
    fields: { target_workspace_id: 'ws_cp_dst', dry_run: '0', confirm_slug: 'crew-src' },
  });
  stub.mode = 'ok';
  assert.equal(res.status, 409, res.text);
  assert.match(res.text, /This crew is still running\. Quiesce onboarding, active and terminating employees before moving\./);
  assert.match(res.text, /Ava Chen/);
  assert.match(res.text, /Crew is still running/);
});

test('route: CSRF is required for copy and move POSTs', async () => {
  stub.mode = 'ok';
  for (const page of ['copy', 'move']) {
    const before = stub.requests.length;
    const missing = await postForm(`/w/crew-src/crew/${page}`, {
      cookie: ownerLogin.cookie,
      fields: { target_workspace_id: 'ws_cp_dst', dry_run: '1' },
    });
    assert.equal(missing.status, 403, missing.text);
    assert.match(missing.text, /Your session expired\. Reload the page and try again\./);
    const wrong = await postForm(`/w/crew-src/crew/${page}`, {
      cookie: ownerLogin.cookie,
      csrf: 'wrong-token',
      fields: { target_workspace_id: 'ws_cp_dst', dry_run: '1' },
    });
    assert.equal(wrong.status, 403, wrong.text);
    assert.equal(stub.requests.length, before, `${page}: CSRF failure must not call Workforce`);
  }
});

test('route: archived workspace is guarded on copy and move pages', async () => {
  for (const page of ['copy', 'move']) {
    const getRes = await req('GET', `/w/crew-arch/crew/${page}`, { cookie: ownerLogin.cookie });
    assert.equal(getRes.status, 409, getRes.text);
    assert.match(getRes.text, /Archived workspaces can(?:'|&#39;)t (copy|move) or receive a crew\./);
    const postRes = await postForm(`/w/crew-arch/crew/${page}`, {
      cookie: ownerLogin.cookie,
      csrf: ownerLogin.csrf,
      fields: { target_workspace_id: 'ws_cp_dst', dry_run: '1' },
    });
    assert.equal(postRes.status, 409, postRes.text);
    assert.match(postRes.text, /Archived workspaces can(?:'|&#39;)t (copy|move) or receive a crew\./);
  }
});

test('route: members, overview, services, settings, archive and restore remain reachable after merge', async () => {
  const overview = await req('GET', '/w/crew-src', { cookie: ownerLogin.cookie });
  assert.equal(overview.status, 200, overview.text);
  assert.match(overview.text, /<h1>Crew Source<\/h1>/);

  const services = await req('GET', '/w/crew-src/services', { cookie: ownerLogin.cookie });
  assert.equal(services.status, 200, services.text);
  assert.match(services.text, /<h1>Services<\/h1>/);

  const members = await req('GET', '/w/crew-src/members', { cookie: ownerLogin.cookie });
  assert.equal(members.status, 200, members.text);
  assert.match(members.text, /<h1>Members<\/h1>/);
  assert.match(members.text, /id="invite-form"/);

  const settings = await req('GET', '/w/crew-src/settings', { cookie: ownerLogin.cookie });
  assert.equal(settings.status, 200, settings.text);
  assert.match(settings.text, /id="archive-workspace-form"/);

  const archived = await postForm('/w/crew-life/archive', {
    cookie: ownerLogin.cookie,
    csrf: ownerLogin.csrf,
    fields: { confirm_slug: 'crew-life' },
  });
  assert.equal(archived.status, 303, archived.text);
  assert.equal(archived.location, '/w/crew-life/settings?flash=archived');

  const restored = await postForm('/w/crew-life/restore', {
    cookie: ownerLogin.cookie,
    csrf: ownerLogin.csrf,
  });
  assert.equal(restored.status, 303, restored.text);
  assert.equal(restored.location, '/w/crew-life/settings?flash=restored');
});
