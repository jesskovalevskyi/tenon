// Tenon funnel (tsk_41bc0deddcd6 / tsk_96a90b12dbc9): landing two-CTA block,
// hire.tenon.page page + form, boxwith.tenon.page two-option site, and the
// host-based routing on the landing image (Host decides the site; paths never
// cross hosts).
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { createLandingServer } from '../landing/server.mjs';

const BASE_ENV = {
  PORT: '0',
  HOST: '127.0.0.1',
  SITE_URL: 'https://tenon.page',
  TASKS_URL: 'https://tasks.tenon.page',
  CREW_URL: 'https://crew.tenon.page',
  CONTEXT_URL: 'https://context4.tenon.page',
  SIGNUP_URL: 'https://tasks.tenon.page/signup',
  SIGNIN_URL: 'https://tasks.tenon.page/login',
  HIRE_URL: 'https://hire.tenon.page',
  BOXWITH_URL: 'https://boxwith.tenon.page/',
  TENON_GTM_ID: '',
  TENON_GA_ID: '',
};

function request(port, method, pathname, { host, headers = {}, body } = {}) {
  const h = { ...headers };
  if (host) h.host = host;
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1', port, path: pathname, method, headers: h,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* html */ }
        resolve({
          status: res.statusCode,
          headers: res.headers,
          text,
          json,
          location: res.headers.location || null,
        });
      });
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function postJson(port, host, pathname, payload, extra = {}) {
  const body = JSON.stringify(payload);
  return request(port, 'POST', pathname, {
    host,
    headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), ...extra },
    body,
  });
}

const validHire = {
  name: 'Dana Lee',
  email: 'dana@example.com',
  company: 'Example Co',
  role: 'CTO',
  work: 'Triage incoming security questionnaires and draft first answers.',
  roles: ['Chief of Staff', 'Writer'],
  timeline: '2-4 weeks',
  budget: '$10k-$25k/mo',
  notes: 'We have a strict no-SaaS policy.',
  consent: true,
  website: '',
};

let sink;
let sinkUrl;
const sinkCalls = [];
let server;
let port;

before(async () => {
  sink = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      sinkCalls.push({ headers: req.headers, body: JSON.parse(body || '{}') });
      res.writeHead(201, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, id: 'tsk_test' }));
    });
  });
  await new Promise((resolve) => sink.listen(0, '127.0.0.1', resolve));
  sinkUrl = `http://127.0.0.1:${sink.address().port}/api/leads`;

  const started = createLandingServer({
    ...BASE_ENV,
    BOXWITH_LEADS_URL: sinkUrl,
    HIRE_LEADS_SECRET: 'hire-test-secret-0123456789',
    BOXWITH_LEADS_SECRET: 'boxwith-test-secret-0123456789',
  });
  server = started.server;
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  port = server.address().port;
});

after(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  await new Promise((resolve) => sink.close(resolve));
});

let ipCounter = 1;
function nextIp() {
  ipCounter += 1;
  return `203.0.113.${ipCounter}`;
}

// --- landing CTA block ------------------------------------------------------

test('landing CTA block: two ways in at the designed position with exact copy', async () => {
  const res = await request(port, 'GET', '/', { host: 'tenon.page' });
  assert.equal(res.status, 200);
  const html = res.text;
  const proof = html.indexOf('id="proof-title"');
  const next = html.indexOf('id="next-step-title"');
  const footer = html.indexOf('<footer class="site-footer"');
  assert.ok(proof > 0 && next > proof && footer > next, 'next-step block sits after proof, before footer');
  assert.match(html, /<span class="label">NEXT STEP<\/span>/);
  assert.match(html, /<h2 id="next-step-title">Two ways to put this crew to work\.<\/h2>/);
  assert.match(html, /Hire the crew behind Tenon, or run it on your own hardware\./);
  assert.match(html, /href="https:\/\/hire\.tenon\.page" data-cta="cta_hire_crew">Hire the crew /);
  assert.match(html, /href="https:\/\/boxwith\.tenon\.page\/" data-cta="cta_deploy_local">Deploy locally /);
  assert.match(html, /href="https:\/\/tasks\.tenon\.page\/signup" data-cta="cta_start_free">Or start free /);
  assert.match(html, /\.next-cards \{ display: grid; grid-template-columns: repeat\(2, minmax\(0, 1fr\)\); gap: 24px; \}/);
  assert.match(html, /\.next-card \{ display: flex; flex-direction: column; gap: 12px; padding: 24px; border: 1px solid var\(--line\); border-radius: 12px;/);
});

// --- hire.tenon.page --------------------------------------------------------

test('hire.tenon.page renders the page, the form and the landing chrome', async () => {
  const res = await request(port, 'GET', '/', { host: 'hire.tenon.page' });
  assert.equal(res.status, 200);
  const html = res.text;
  assert.match(html, /<title>Hire the crew behind Tenon<\/title>/);
  assert.match(html, /<link rel="canonical" href="https:\/\/hire\.tenon\.page\/">/);
  assert.equal((html.match(/<h1\b/g) || []).length, 1, 'one h1');
  assert.match(html, /<h1 id="hire-title">Hire the crew behind Tenon\.<\/h1>/);
  assert.match(html, /We run this exact crew for you: a chief of staff, the specialists your work needs, and one queue for the decisions that need you\./);
  assert.match(html, /<a class="btn btn-primary" href="#hire-form">Tell us what to hand off<\/a>/);
  assert.match(html, /<a class="btn btn-secondary" href="https:\/\/crew\.tenon\.page">See the crew<\/a>/);
  // What you get (four bullets) and how it works (three steps).
  assert.match(html, /A named chief of staff and the specialists your work needs, configured to your tools\./);
  assert.match(html, /One queue for decisions; you answer, the crew resumes\./);
  assert.match(html, /A workspace you keep: every task has an owner, a state, and evidence\./);
  assert.match(html, /Optional local deployment through BoxWith\./);
  assert.match(html, /<strong>20-minute scoping call\.<\/strong> We map one workflow and the roles it needs\./);
  assert.match(html, /<strong>We configure the crew\.<\/strong> Your workspace, first workflow, and decision queue\./);
  assert.match(html, /<strong>You approve the plan\.<\/strong> The crew runs; you answer only what needs you\./);
  // Chrome: same header/footer as the landing, links back to tenon.page.
  assert.match(html, /<header class="site-header">/);
  assert.match(html, /<a class="brand" href="https:\/\/tenon\.page\/" aria-label="Tenon home">/);
  assert.match(html, /<a href="https:\/\/tenon\.page\/changelog">Changelog<\/a>/);
  assert.match(html, /<a href="https:\/\/tenon\.page\/privacy">Privacy<\/a>/);
  assert.match(html, /<footer class="site-footer">/);
  assert.match(html, /<script src="\/assets\/hire\.js" defer><\/script>/);
  // Form fields.
  assert.match(html, /<form class="hire-form" id="hire-request-form" action="\/api\/contact" method="post" novalidate data-hire-form>/);
  for (const field of ['name', 'email', 'company', 'role', 'work', 'timeline', 'budget', 'notes']) {
    assert.match(html, new RegExp(`name="${field}"`), `field ${field}`);
  }
  for (const role of ['Chief of Staff', 'Planner', 'Researcher', 'Writer', 'Designer', 'Developer', 'QA', 'Finance/Legal', 'Other', 'Not sure yet']) {
    assert.ok(html.includes(`name="roles" value="${role}"`), `role checkbox ${role}`);
  }
  for (const t of ['This week', '2-4 weeks', 'This quarter', 'Exploring']) assert.ok(html.includes(`>${t}</option>`), `timeline ${t}`);
  for (const b of ['Under $5k/mo', '$5k-$10k/mo', '$10k-$25k/mo', '$25k+/mo', 'Not sure yet']) assert.ok(html.includes(`>${b}</option>`), `budget ${b}`);
  assert.match(html, /name="consent" type="checkbox" value="1" required/);
  assert.match(html, /I agree to be contacted about this request\./);
  assert.match(html, /class="hire-hp" aria-hidden="true"/);
  assert.match(html, /id="hire-success" role="status" hidden/);
  assert.match(html, /Thanks\. We read every request\. If it's a fit, Jess sends a calendar link within one business day\./);
  assert.match(html, /Could not send\. Email viacheslav@kovalevskyi\.com\.|hire-error/);
  // Mobile: cards/grid stack, 390 headline step.
  assert.match(html, /@media \(max-width: 760px\)[\s\S]*?\.hire-two, \.hire-grid-2, \.hire-check-grid \{ grid-template-columns: 1fr; \}/);
  assert.match(html, /@media \(max-width: 390px\) \{[\s\S]*?\.hire-hero h1 \{ font-size: 32px; \}/);
});

test('host routing: the Host header decides the site; paths do not cross hosts', async () => {
  // tenon.page never serves the hire page or the boxwith site.
  const landing = await request(port, 'GET', '/', { host: 'tenon.page' });
  assert.doesNotMatch(landing.text, /Hire the crew behind Tenon\./);
  assert.doesNotMatch(landing.text, /TWO WAYS TO RUN THE CREW/);
  // hire host has one page only; unknown paths are 404.
  for (const p of ['/security', '/pricing', '/w/acme', '/admin']) {
    const res = await request(port, 'GET', p, { host: 'hire.tenon.page' });
    assert.equal(res.status, 404, `hire ${p}`);
  }
  // POST /api/contact on the landing host never reaches the hire handler: the
  // landing redirects /api/* to tasks.tenon.page (308), so the payload is not accepted here.
  const landingPost = await postJson(port, 'tenon.page', '/api/contact', validHire, { 'x-forwarded-for': nextIp() });
  assert.equal(landingPost.status, 308);
  assert.equal(landingPost.location, 'https://tasks.tenon.page/api/contact');
  // boxwith host serves the boxwith site only.
  const boxwith = await request(port, 'GET', '/', { host: 'boxwith.tenon.page' });
  assert.equal(boxwith.status, 200);
  assert.match(boxwith.text, /A crew of AI agents that never leaves your network\./);
  assert.doesNotMatch(boxwith.text, /Hire the crew behind Tenon\./);
  // Health works on every host.
  for (const host of ['tenon.page', 'hire.tenon.page', 'boxwith.tenon.page']) {
    const health = await request(port, 'GET', '/health', { host });
    assert.equal(health.status, 200, `health on ${host}`);
  }
});

// --- hire form POST /api/contact --------------------------------------------

test('hire form: validation rejects missing/invalid fields with the field name', async () => {
  const cases = [
    [{ ...validHire, name: '' }, 'name'],
    [{ ...validHire, email: 'not-an-email' }, 'email'],
    [{ ...validHire, company: '' }, 'company'],
    [{ ...validHire, work: 'too short' }, 'work'],
    [{ ...validHire, roles: [] }, 'roles'],
    [{ ...validHire, roles: ['Wizard'] }, 'roles'],
    [{ ...validHire, timeline: 'Someday' }, 'timeline'],
    [{ ...validHire, budget: 'Free' }, 'budget'],
    [{ ...validHire, consent: false }, 'consent'],
  ];
  for (const [payload, field] of cases) {
    const res = await postJson(port, 'hire.tenon.page', '/api/contact', payload, { 'x-forwarded-for': nextIp() });
    assert.equal(res.status, 400, `${field}: ${res.text}`);
    assert.equal(res.json.error, 'invalid_lead');
    assert.equal(res.json.field, field);
  }
  const notJson = await request(port, 'POST', '/api/contact', {
    host: 'hire.tenon.page',
    headers: { 'content-type': 'text/plain', 'x-forwarded-for': nextIp() },
    body: 'name=x',
  });
  assert.equal(notJson.status, 415);
});

test('hire form: a valid submission forwards source=hire to the sink with x-leads-secret and no PII in logs', async () => {
  const logs = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...args) => { logs.push(args.join(' ')); };
  console.error = (...args) => { logs.push(args.join(' ')); };
  let res;
  try {
    sinkCalls.length = 0;
    res = await postJson(port, 'hire.tenon.page', '/api/contact', validHire, { 'x-forwarded-for': nextIp() });
  } finally {
    console.log = origLog;
    console.error = origErr;
  }
  assert.equal(res.status, 201, res.text);
  assert.deepEqual(res.json, { ok: true });
  assert.equal(sinkCalls.length, 1);
  const call = sinkCalls[0];
  assert.equal(call.headers['x-leads-secret'], 'hire-test-secret-0123456789');
  assert.equal(call.body.source, 'hire');
  assert.equal(call.body.name, 'Dana Lee');
  assert.equal(call.body.email, 'dana@example.com');
  assert.equal(call.body.company, 'Example Co');
  assert.equal(call.body.role, 'CTO');
  assert.equal(call.body.work, validHire.work);
  assert.deepEqual(call.body.roles, ['Chief of Staff', 'Writer']);
  assert.equal(call.body.timeline, '2-4 weeks');
  assert.equal(call.body.budget, '$10k-$25k/mo');
  assert.equal(call.body.notes, 'We have a strict no-SaaS policy.');
  assert.equal(call.body.website, undefined, 'honeypot is not forwarded');
  assert.match(call.body.submitted_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
  // No PII in logs: never the email, name or free text.
  const joined = logs.join('\n');
  assert.ok(!joined.includes('dana@example.com'), 'email not logged');
  assert.ok(!joined.includes('Dana Lee'), 'name not logged');
  assert.ok(!joined.includes('security questionnaires'), 'work text not logged');
});

test('hire form: honeypot submissions look accepted but are not forwarded', async () => {
  sinkCalls.length = 0;
  const res = await postJson(port, 'hire.tenon.page', '/api/contact', { ...validHire, website: 'http://spam.example' }, { 'x-forwarded-for': nextIp() });
  assert.equal(res.status, 201);
  assert.equal(sinkCalls.length, 0);
});

test('hire form: fails closed with 503 when the sink or its secret is unset', async () => {
  const started = createLandingServer({ ...BASE_ENV });
  const s = started.server;
  s.listen(0, '127.0.0.1');
  await once(s, 'listening');
  try {
    const p = s.address().port;
    const noSink = await postJson(p, 'hire.tenon.page', '/api/contact', validHire, { 'x-forwarded-for': nextIp() });
    assert.equal(noSink.status, 503);
    assert.equal(noSink.json.error, 'send_failed');
  } finally {
    s.closeAllConnections?.();
    await new Promise((resolve) => s.close(resolve));
  }
  const noSecret = createLandingServer({ ...BASE_ENV, BOXWITH_LEADS_URL: sinkUrl, HIRE_LEADS_SECRET: '' });
  const s2 = noSecret.server;
  s2.listen(0, '127.0.0.1');
  await once(s2, 'listening');
  try {
    const p2 = s2.address().port;
    const res = await postJson(p2, 'hire.tenon.page', '/api/contact', validHire, { 'x-forwarded-for': nextIp() });
    assert.equal(res.status, 503);
  } finally {
    s2.closeAllConnections?.();
    await new Promise((resolve) => s2.close(resolve));
  }
});

test('hire form: rate limited at 10 submissions per 10 minutes per IP', async () => {
  const ip = '198.51.100.7';
  for (let i = 0; i < 10; i += 1) {
    const res = await postJson(port, 'hire.tenon.page', '/api/contact', { ...validHire, name: '' }, { 'x-forwarded-for': ip });
    assert.equal(res.status, 400, `attempt ${i + 1}`);
  }
  const blocked = await postJson(port, 'hire.tenon.page', '/api/contact', validHire, { 'x-forwarded-for': ip });
  assert.equal(blocked.status, 429);
  assert.equal(blocked.json.error, 'rate_limited');
  assert.equal(blocked.headers['retry-after'], '600');
  // Another IP is not affected.
  const other = await postJson(port, 'hire.tenon.page', '/api/contact', { ...validHire, name: '' }, { 'x-forwarded-for': nextIp() });
  assert.equal(other.status, 400);
});

// --- boxwith.tenon.page -----------------------------------------------------

test('boxwith.tenon.page serves the BoxWith site with the two setup options', async () => {
  const home = await request(port, 'GET', '/', { host: 'boxwith.tenon.page' });
  assert.equal(home.status, 200);
  assert.match(home.text, /<title>BoxWith AI — A crew of AI agents that never leaves your network<\/title>/);
  assert.match(home.text, /id="setup"/);
  assert.match(home.text, /TWO WAYS TO RUN THE CREW/);
  assert.match(home.text, /<h2 id="setup-title">Local model, or bring your own\.<\/h2>/);
  assert.match(home.text, /<h3>Local model<\/h3>/);
  assert.match(home.text, /<h3>Bring your own model<\/h3>/);
  assert.match(home.text, /No DGX Spark required\./);
  assert.match(home.text, /href="\/contact">Book a deployment review /);
  assert.match(home.text, /href="\/contact">Talk to us about your stack /);
  const security = await request(port, 'GET', '/security', { host: 'boxwith.tenon.page' });
  assert.equal(security.status, 200);
  assert.match(security.text, /Built for your security review\./);
  const css = await request(port, 'GET', '/assets/boxwith.css', { host: 'boxwith.tenon.page' });
  assert.equal(css.status, 200);
  assert.match(css.headers['content-type'] || '', /text\/css/);
  const js = await request(port, 'GET', '/assets/boxwith.js', { host: 'boxwith.tenon.page' });
  assert.equal(js.status, 200);
  assert.match(js.headers['content-type'] || '', /javascript/);
  const missing = await request(port, 'GET', '/no-such-page', { host: 'boxwith.tenon.page' });
  assert.equal(missing.status, 404);
  assert.match(missing.text, /That page moved\. Start with the crew\./);
  const trav = await request(port, 'GET', '/assets/..%2F..%2Fserver.mjs', { host: 'boxwith.tenon.page' });
  assert.equal(trav.status, 404);
  const postPage = await request(port, 'POST', '/security', { host: 'boxwith.tenon.page' });
  assert.equal(postPage.status, 405);
});

test('boxwith.tenon.page contact form forwards source=boxwith-contact with its own secret', async () => {
  sinkCalls.length = 0;
  const res = await postJson(port, 'boxwith.tenon.page', '/api/contact', {
    email: 'cto@example.com', team_size: '10-50 engineers', blocker: 'Source code and customer data',
  }, { 'x-forwarded-for': nextIp() });
  assert.equal(res.status, 201, res.text);
  assert.equal(sinkCalls.length, 1);
  assert.equal(sinkCalls[0].headers['x-leads-secret'], 'boxwith-test-secret-0123456789');
  assert.equal(sinkCalls[0].body.source, 'boxwith-contact');
  assert.equal(sinkCalls[0].body.email, 'cto@example.com');
  assert.equal(sinkCalls[0].body.team_size, '10-50 engineers');
  assert.equal(sinkCalls[0].body.blocker, 'Source code and customer data');
  const bad = await postJson(port, 'boxwith.tenon.page', '/api/contact', { email: 'nope' }, { 'x-forwarded-for': nextIp() });
  assert.equal(bad.status, 400);
});
