// Tenon landing service: apex page (copy v2), CTA map, /skill.md, /agents.md,
// legal pages, assets, redirects, and hardening contracts.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createLandingServer, buildConfig } from '../landing/server.mjs';

let server;
let base;
let config;

const TEST_ENV = {
  PORT: '0',
  HOST: '127.0.0.1',
  SITE_URL: 'https://tenon.page',
  TASKS_URL: 'https://tasks.tenon.page',
  CREW_URL: 'https://crew.tenon.page',
  CONTEXT_URL: 'https://context4.tenon.page',
  SIGNUP_URL: 'https://tasks.tenon.page/signup',
  SIGNIN_URL: 'https://tasks.tenon.page/login',
  IMPORT_CREW_LABEL: 'Import the public crew',
  IMPORT_CREW_ONE_CLICK: '1',
  MCP_IMPORT_AVAILABLE: '1',
  PUBLIC_CREW_AVAILABLE: '1',
  PUBLIC_CREW_AGENTS: '14',
  PUBLIC_CREW_TEAMS: '6',
  PUBLIC_CREW_REPORTING_LINES: '13',
  TENON_GTM_ID: '',
  TENON_GA_ID: '',
};

before(async () => {
  const started = createLandingServer(TEST_ENV);
  server = started.server;
  config = started.config;
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
});

async function req(method, pathname, { headers = {}, body } = {}) {
  const res = await fetch(base + pathname, { method, headers, body, redirect: 'manual' });
  const text = await res.text();
  return {
    status: res.status,
    headers: res.headers,
    text,
    location: res.headers.get('location'),
    setCookies: res.headers.getSetCookie ? res.headers.getSetCookie() : [],
  };
}

function rawRequestPath(path, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const parsedBase = new URL(base);
    const request = http.request({
      hostname: parsedBase.hostname,
      port: parsedBase.port,
      path,
      method,
      headers,
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        text: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    request.on('error', reject);
    if (body) request.write(body);
    request.end();
  });
}

function hget(headers, name) {
  if (typeof headers.get === 'function') return headers.get(name);
  return headers[name.toLowerCase()] ?? null;
}

function assertSecurityHeaders(res, label) {
  assert.match(hget(res.headers, 'strict-transport-security') || '', /max-age=31536000/, `${label}: HSTS`);
  const csp = hget(res.headers, 'content-security-policy') || '';
  assert.match(csp, /default-src 'self'/, `${label}: CSP default-src`);
  assert.match(csp, /frame-ancestors 'none'/, `${label}: CSP frame-ancestors`);
  assert.match(csp, /style-src 'self' 'unsafe-inline'/, `${label}: CSP style`);
  const scriptSrc = csp.split(';').map((part) => part.trim()).find((part) => part.startsWith('script-src')) || '';
  assert.doesNotMatch(scriptSrc, /unsafe-inline/, `${label}: no unsafe-inline script-src`);
  assert.equal(hget(res.headers, 'x-frame-options'), 'DENY', `${label}: X-Frame-Options`);
  assert.equal(hget(res.headers, 'x-content-type-options'), 'nosniff', `${label}: nosniff`);
  assert.equal(hget(res.headers, 'referrer-policy'), 'same-origin', `${label}: Referrer-Policy`);
  assert.equal(hget(res.headers, 'access-control-allow-origin'), null, `${label}: no ACAO`);
}

test('GET /health returns 200 JSON', async () => {
  const res = await req('GET', '/health');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /application\/json/);
  assert.deepEqual(JSON.parse(res.text), { ok: true });
});

test('landing page has v3 metadata, OG/Twitter, canonical, security headers, and section order', async () => {
  const res = await req('GET', '/');
  assert.equal(res.status, 200);
  assert.equal(res.location, null);
  assert.match(res.headers.get('content-type'), /text\/html/);
  assertSecurityHeaders(res, 'landing /');

  const html = res.text;
  assert.match(html, /<title>Tenon: your own workforce of agents<\/title>/);
  assert.match(html, /<meta name="description" content="Every role you need, working around the clock\. Tasks are the interface: work lives in tasks, and the few that need you arrive in one decision in one queue\.">/);
  assert.match(html, /<link rel="canonical" href="https:\/\/tenon\.page\/">/);
  assert.match(html, /<meta property="og:title" content="Tenon: your own workforce of agents">/);
  assert.match(html, /<meta property="og:description" content="Every role you need, working around the clock\. Tasks are the interface:/);
  assert.match(html, /<meta property="og:url" content="https:\/\/tenon\.page\/">/);
  assert.match(html, /<meta property="og:image" content="https:\/\/tenon\.page\/og\.png">/);
  assert.match(html, /<meta property="og:image:width" content="1200">/);
  assert.match(html, /<meta property="og:image:height" content="630">/);
  assert.match(html, /<meta name="twitter:card" content="summary_large_image">/);
  assert.match(html, /<meta name="twitter:title" content="Tenon: your own workforce of agents">/);
  assert.match(html, /<meta name="twitter:description" content="Every role you need, working around the clock\. Tasks are the interface:/);
  assert.match(html, /<meta name="twitter:image" content="https:\/\/tenon\.page\/og\.png">/);

  const markers = [
    '<header class="site-header"',
    'id="hero-title"',
    'id="why-title"',
    'class="proof-strip"',
    'class="engines"',
    'id="import"',
    'id="proof-title"',
    'id="next-title"',
    '<footer class="site-footer"',
  ];
  let last = -1;
  for (const marker of markers) {
    const index = html.indexOf(marker);
    assert.ok(index > last, `${marker} should appear after the previous section`);
    last = index;
  }
  assert.doesNotMatch(html, /\son[a-z]+\s*=/i, 'no inline event handlers');
  assert.doesNotMatch(html, /Your own company of agents|Why a company|Four parts\. One company|Your company is one import away/);
  assert.doesNotMatch(html, /WHY A STAFF|THE PILLARS|pillars-title|Why a staff, not a chat|Four parts\. One staff\./);
});

test('header has Crew/Tasks/Context/Docs, Sign in, no Start free, and a mobile disclosure without Flows', async () => {
  const res = await req('GET', '/');
  const html = res.text;
  const header = html.slice(html.indexOf('<header class="site-header"'), html.indexOf('</header>') + 9);
  assert.match(header, /<a class="brand" href="\/" aria-label="Tenon home">/);
  assert.match(header, /<a href="https:\/\/crew\.tenon\.page">Crew<\/a>/);
  assert.match(header, /<a href="https:\/\/tasks\.tenon\.page">Tasks<\/a>/);
  assert.match(header, /<a href="https:\/\/context4\.tenon\.page">Context<\/a>/);
  assert.match(header, /<a href="https:\/\/tenon\.page\/agents\.md">Docs<\/a>/);
  assert.match(header, /<a class="signin" href="https:\/\/tasks\.tenon\.page\/login">Sign in<\/a>/);
  assert.doesNotMatch(header, /Start free/, 'spec 4.1: no Start free in the header');
  assert.match(header, /<details class="nav-disclosure">/);
  assert.match(header, /<summary aria-label="Open menu">Menu<\/summary>/);
  assert.match(header, /<nav class="disclosure-nav" aria-label="Mobile">/);
  assert.doesNotMatch(header, /Flows/i);
  assert.match(html, /@media \(max-width: 900px\)/);
  assert.match(html, /\.primary-nav \{ display: none; \}/);
  assert.match(html, /\.nav-disclosure \{ display: block; \}/);
  assert.doesNotMatch(html, /\.signin \{ display: none; \}/);
});

test('hero is text only with headline, sub, micro and CTAs; old staff visual is gone', async () => {
  const res = await req('GET', '/');
  const html = res.text;
  assert.match(html, /<h1 id="hero-title">Your own workforce of agents\.<\/h1>/);
  assert.match(html, /Every role you need, working around the clock\. <strong>Tasks are the interface:<\/strong> work lives in tasks, and the few that need you arrive in one decision in one queue\./);
  assert.match(html, /Free to start\. Sign in with Google\./);
  assert.match(html, /<a class="btn btn-primary" href="https:\/\/tasks\.tenon\.page\/signup" data-cta="cta_start_free">Start free<\/a>/);
  assert.match(html, /<a class="btn btn-secondary" href="#import" data-cta="cta_import_crew">Import the public crew<\/a>/);
  assert.match(html, /Free to start\. Sign in with Google\.<br>Sign in to browse the crew; your agent imports it in three steps\.<\/p>/);

  assert.doesNotMatch(html, /class="company-frame"/);
  assert.doesNotMatch(html, /aria-label="Your staff: the public crew/);
  assert.doesNotMatch(html, /The public crew, 14 agents across 6 teams\. Example tasks and queue\./);
  assert.doesNotMatch(html, /Which pricing do we launch\?/);
});

test('proof strip shows the public crew is real with configured stats and live links', async () => {
  const res = await req('GET', '/');
  const html = res.text;
  const stripStart = html.indexOf('class="proof-strip"');
  const strip = html.slice(stripStart, html.indexOf('</section>', stripStart));
  assert.match(strip, /THE PUBLIC CREW IS REAL/);
  assert.match(strip, /Importable in three steps\./);
  assert.match(strip, /<div class="proof-stat"><strong>14<\/strong><span>agents<\/span><\/div>/);
  assert.match(strip, /<div class="proof-stat"><strong>6<\/strong><span>teams<\/span><\/div>/);
  assert.match(strip, /<div class="proof-stat"><strong>3<\/strong><span>steps<\/span><\/div>/);
  assert.match(strip, /<span class="live">Live<\/span>/);
  assert.match(strip, /<a href="https:\/\/crew\.tenon\.page">crew\.tenon\.page<\/a>/);
  assert.match(strip, /<a href="https:\/\/tasks\.tenon\.page">tasks\.tenon\.page<\/a>/);
  assert.match(strip, /<a href="https:\/\/context4\.tenon\.page">context4\.tenon\.page<\/a>/);
});

test('why band has the four acts with screenshots, captions, alts and note', async () => {
  const res = await req('GET', '/');
  const html = res.text;
  const bandStart = html.indexOf('<section class="why-band"');
  assert.ok(bandStart > 0, 'why band present');
  const band = html.slice(bandStart, html.indexOf('</section>', bandStart));
  assert.match(band, /WHY IT WORKS/);
  assert.match(band, /<h2 id="why-title">From a goal to a result\.<\/h2>/);
  assert.match(band, /One goal\. Four real screens\. Start to finish\./);
  assert.match(band, /Real Tenon UI\. Example workspace and data\./);
  assert.equal((band.match(/class="act"/g) || []).length, 4, 'four acts');
  for (const num of ['01', '02', '03', '04']) {
    assert.match(band, new RegExp(`<span class="act-num" aria-hidden="true">${num}<\\/span>`));
  }
  const acts = [
    ['SET THE GOAL', 'It starts with a goal.', 'One outcome, an owner, and a date. The crew turns it into tasks.', 'Goal detail, example workspace.', 'act-1-goal', 'Tenon goal detail for Get 2,000 customers by end of year: target 2026-12-31, owner Jessica, active; 18 tasks across six teams; 0 of 18 done.'],
    ['THE WORK', 'The work log fills up.', 'Every task has an owner, a state, and a next step. Finished work stays on the record.', 'Work log, example workspace.', 'act-2-work', 'Tenon work log for 16 Dec 2026: completed tasks grouped by day, each with its goal and owner.'],
    ['YOUR DECISION', 'One decision waits on you.', 'Only what needs a human reaches the queue. Pick an option and the work resumes.', 'Decision queue, example workspace.', 'act-3-decision', 'Tenon decision card for Approve the launch channel mix with three options: Reddit and warm intros (Recommended), Show HN first, Product Hunt first; due 31 Dec 2026.'],
    ['THE RESULT', 'The goal closes at 2,000.', 'The same goal page shows the outcome against the target. No report to assemble.', 'Example workspace. 2,000 customers is example data, not a real count.', 'act-4-result', 'Tenon goal detail, done: Result 2,000 customers, target 2,000, reached 18 Dec 2026.'],
  ];
  const actsDir = fileURLToPath(new URL('../assets/acts/', import.meta.url));
  for (const [label, h3, body, caption, slug, alt] of acts) {
    assert.ok(band.includes(label), `missing act label ${label}`);
    assert.ok(band.includes(`<h3>${h3}</h3>`), `missing act h3 ${h3}`);
    assert.ok(band.includes(body), `missing act body ${body}`);
    const shotOnDisk = fs.existsSync(`${actsDir}${slug}.png`) && fs.existsSync(`${actsDir}${slug}-mobile.png`);
    if (!shotOnDisk) {
      // Not captured yet: the act renders without the frame, never a broken <img>.
      assert.ok(!band.includes(`src="/assets/acts/${slug}.png"`), `act ${slug} has no files on disk, so it must not reference an image`);
      continue;
    }
    assert.ok(band.includes(caption), `missing caption ${caption}`);
    assert.ok(band.includes(`src="/assets/acts/${slug}.png"`), `missing desktop image ${slug}`);
    assert.ok(band.includes(`srcset="/assets/acts/${slug}-mobile.png"`), `missing mobile image ${slug}`);
    assert.ok(band.includes(`alt="${alt}"`), `missing alt ${slug}`);
  }
  assert.match(html, /\.why-band \{ background: var\(--paper\); border-top: 1px solid var\(--line\); padding: 88px 0 96px; \}/);
  assert.match(html, /\.act \{ display: grid; grid-template-columns: 24px 276px 768px; column-gap: 26px;/);
  // LANDING-V3-02: the import screenshot fits its 560px column; the step body can shrink (V3-03).
  assert.match(html, /\.import-shot \.act-shot \{ width: 100%; height: auto; aspect-ratio: 768 \/ 420; \}/);
  assert.match(html, /\.import-step-body \{ min-width: 0; \}/);
  // LANDING-V3-02 residual: the fixed four-act grid only fits from 1200px up.
  assert.match(html, /@media \(max-width: 1200px\) \{\n  \.act \{ grid-template-columns: 24px minmax\(0, 1fr\); \}/);
  assert.match(html, /@media \(max-width: 767px\)[\s\S]*?\.act \{ display: block; \}/);
});

test('every act image referenced by the landing page exists and is served', async () => {
  const res = await req('GET', '/');
  assert.equal(res.status, 200);
  const refs = new Set();
  for (const m of res.text.matchAll(/(?:src|srcset)="(\/assets\/acts\/[^"]+)"/g)) refs.add(m[1]);
  assert.ok(refs.size >= 7, `expected desktop + mobile act images, got ${refs.size}`);
  for (const ref of refs) {
    const file = fileURLToPath(new URL(`../assets/acts/${ref.split('/').pop()}`, import.meta.url));
    assert.ok(fs.existsSync(file), `missing act image on disk: ${ref}`);
    const img = await req('GET', ref);
    assert.equal(img.status, 200, `act image not served: ${ref}`);
    assert.match(img.headers.get('content-type') || '', /image\/png/, `content-type for ${ref}`);
  }
  // Missing / invalid act names are a clean 404, not a 500.
  for (const bad of ['/assets/acts/act-9-missing.png', '/assets/acts/not-a-shot.png', '/assets/acts/..%2f..%2fpackage.json']) {
    const missing = await req('GET', bad);
    assert.equal(missing.status, 404, `expected 404 for ${bad}`);
  }
});

test('all four acts have desktop and mobile screenshots on disk', () => {
  // Gate: the band references four real screens; this fails until Nimbus's capture lands.
  for (const slug of ['act-1-goal', 'act-2-work', 'act-3-decision', 'act-4-result']) {
    for (const name of [`${slug}.png`, `${slug}-mobile.png`]) {
      const file = fileURLToPath(new URL(`../assets/acts/${name}`, import.meta.url));
      assert.ok(fs.existsSync(file), `missing act image on disk: assets/acts/${name}`);
    }
  }
});

test('import how-to has the #import anchor, two-column layout, three steps, code blocks, and Copy buttons', async () => {
  const res = await req('GET', '/');
  const html = res.text;
  assert.match(html, /<section class="import" id="import" aria-labelledby="import-title">/);
  assert.match(html, /HOW IT WORKS/);
  assert.match(html, /<h2 id="import-title">Import the public crew\.<\/h2>/);
  assert.match(html, /Three steps: add the MCP server, connect your agent, import the crew\. No download\. No pasted roster\./);

  assert.match(html, /\.import-grid \{ display: grid; grid-template-columns: 360px 1fr; gap: 64px; align-items: start; \}/);
  assert.match(html, /<span class="step-num">01<\/span>/);
  assert.match(html, /<h3>Add the MCP server\.<\/h3>/);
  assert.match(html, /Sign in at tasks\.tenon\.page, create a workspace, and mint a key\. Add Tenon to your agent's MCP config\./);
  assert.match(html, /<span class="code-name">mcp\.json<\/span>/);
  assert.match(html, /&quot;mcpServers&quot;/);
  assert.match(html, /&quot;url&quot;: &quot;https:\/\/api\.tenon\.page\/mcp&quot;/);
  assert.match(html, /&quot;Authorization&quot;: &quot;Bearer tnn_\.\.\.&quot;/);
  assert.match(html, /Replace tnn_\.\.\. with your workspace key\./);
  assert.match(html, /<a class="import-link" href="https:\/\/tasks\.tenon\.page">Get a workspace key →<\/a>/);

  assert.match(html, /<span class="step-num">02<\/span>/);
  assert.match(html, /<h3>Connect your agent\.<\/h3>/);
  assert.match(html, /Give it the skill\. It walks through sign-in, the key, and the first run\./);
  assert.match(html, /<pre id="import-code-skill"><code>https:\/\/tenon\.page\/skill\.md<\/code><\/pre>/);
  assert.match(html, /<a class="import-link" href="https:\/\/tenon\.page\/skill\.md">Read the skill →<\/a>/);

  assert.match(html, /<span class="step-num">03<\/span>/);
  assert.match(html, /<h3>Import the public crew\.<\/h3>/);
  assert.match(html, /<p>Tell your agent:<\/p>/);
  assert.match(html, /<pre id="import-code-prompt"><code>Import the public crew into my workspace\.<\/code><\/pre>/);
  assert.match(html, /It copies 14 agents, 6 teams, and 13 reporting lines into your workspace\./);
  assert.match(html, /<a class="import-link" href="https:\/\/tenon\.page\/agents\.md">Agent docs →<\/a>/);
  assert.match(html, /<figure class="import-shot">/);
  assert.match(html, /src="\/assets\/acts\/act-5-crew\.png"/);
  assert.match(html, /<figcaption>Imported crew, example workspace\.<\/figcaption>/);

  assert.equal((html.match(/class="copy-btn"/g) || []).length, 3, 'three Copy buttons');
  assert.match(html, /data-copy="import-code-mcp"/);
  assert.match(html, /data-copy="import-code-skill"/);
  assert.match(html, /data-copy="import-code-prompt"/);
  assert.match(html, /@media \(max-width: 640px\)[\s\S]*?\.import-step \{ grid-template-columns: 1fr; gap: 0; \}/);
});

test('step 01 Get a workspace key uses config.tasksUrl', async () => {
  const started = createLandingServer({
    ...TEST_ENV,
    TASKS_URL: 'https://tasks.staging.tenon.page',
    SIGNUP_URL: 'https://tasks.staging.tenon.page/signup',
    SIGNIN_URL: 'https://tasks.staging.tenon.page/login',
  });
  const stagingServer = started.server;
  stagingServer.listen(0, '127.0.0.1');
  await once(stagingServer, 'listening');
  try {
    const stagingBase = `http://127.0.0.1:${stagingServer.address().port}`;
    const res = await fetch(`${stagingBase}/`);
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /<a class="import-link" href="https:\/\/tasks\.staging\.tenon\.page">Get a workspace key →<\/a>/);
    assert.doesNotMatch(html, /<a class="import-link" href="https:\/\/tasks\.tenon\.page">Get a workspace key/);
  } finally {
    stagingServer.closeAllConnections?.();
    await new Promise((resolve) => stagingServer.close(resolve));
  }
});

test('every Import the public crew CTA points to #import', async () => {
  const res = await req('GET', '/');
  const html = res.text;
  const anchors = [...html.matchAll(/<a\b[^>]*>([^<]*)<\/a>/g)]
    .filter((match) => /Import the public crew/.test(match[1]));
  assert.ok(anchors.length >= 2, `expected at least hero/roster CTAs, got ${anchors.length}`);
  for (const match of anchors) {
    assert.match(match[0], /href="#import"/, `CTA should point to #import: ${match[0]}`);
    assert.doesNotMatch(match[0], /w\/public/, `CTA must not point at /w/public: ${match[0]}`);
  }
  assert.doesNotMatch(html, /href="https:\/\/tasks\.tenon\.page\/w\/public"[^>]*>Import the public crew/);
});

test('proof roster shows 14 agents, 6 teams, 13 reporting lines, all roles, and a mobile disclosure', async () => {
  const res = await req('GET', '/');
  const html = res.text;
  assert.match(html, /PROOF/);
  assert.match(html, /<h2 id="proof-title">This is the crew we run Tenon with\.<\/h2>/);
  assert.match(html, /14 agents, 6 teams, 13 reporting lines\. Import it as-is, or start your own\./);
  assert.match(html, /<a class="text-link" href="#import" data-cta="cta_import_crew">Import the public crew →<\/a>/);
  assert.match(html, /<p class="proof-note">Sign in to browse the crew\. Your agent imports it in three steps\.<\/p>/);

  for (const [team, count] of [['Leadership', '1'], ['Product', '2'], ['Engineering', '6'], ['Research', '2'], ['Operations', '2'], ['Quality', '1']]) {
    assert.match(html, new RegExp(`<span class="roster-team">${team}</span><span class="roster-count">${count}</span>`));
  }
  for (const name of ['Jessica', 'Suds', 'Mira', 'Quinn', 'Bob', 'Kit', 'Otto', 'Nimbus', 'Cipher', 'Researcher', 'Writer', 'Marlow', 'Tally', 'Vera']) {
    assert.match(html, new RegExp(`<b>${name}</b>`));
  }
  assert.match(html, /Jessica<\/b> — Chief of Staff/);
  assert.match(html, /Suds<\/b> — PM/);
  assert.match(html, /Mira<\/b> — UI\/UX Designer/);
  assert.match(html, /Quinn<\/b> — Engineering Manager/);
  assert.match(html, /Bob<\/b> — Staff TL \/ Backend Developer/);
  assert.match(html, /Kit<\/b> — Frontend Developer/);
  assert.match(html, /Otto<\/b> — DevOps/);
  assert.match(html, /Nimbus<\/b> — Cloud Architect/);
  assert.match(html, /Cipher<\/b> — Security/);
  assert.match(html, /Researcher<\/b> — Research/);
  assert.match(html, /Writer<\/b> — Drafting/);
  assert.match(html, /Marlow<\/b> — Legal/);
  assert.match(html, /Tally<\/b> — CPA/);
  assert.match(html, /Vera<\/b> — QA/);

  assert.match(html, /<details class="roster-more">/);
  assert.match(html, /<summary>See all 14 roles<\/summary>/);
  assert.match(html, /\.roster-desktop \{ display: none; \}/);
  assert.match(html, /\.roster-mobile \{ display: block; \}/);
  assert.match(html, /\.crew-row\.crew-extra \{ display: none; \}/);
});

test('engines band matches v2 §2.8: label, H2, sub, three official marks, names, descriptors, trademark, no links', async () => {
  const res = await req('GET', '/');
  const html = res.text;
  assert.match(html, /WORKS WITH YOUR AGENT ENGINE/);
  assert.match(html, /<h2 id="engines-title">Bring your own engine\.<\/h2>/);
  assert.match(html, /Tenon is not another agent harness\. Add one MCP server and the engine you already use joins the crew\./);

  const start = html.indexOf('<section class="engines"');
  const band = html.slice(start, html.indexOf('</section>', start));
  assert.match(band, /src="\/assets\/engines\/engine-muse\.svg"/);
  assert.match(band, /src="\/assets\/engines\/engine-openclaw\.svg"/);
  assert.match(band, /src="\/assets\/engines\/engine-antigravity\.svg"/);
  assert.equal((band.match(/class="engine-mark/g) || []).length, 3, 'three engine marks');
  assert.match(band, /<span class="engine-name">Muse<span class="engine-desc">Meta's agent\.<\/span><\/span>/);
  assert.match(band, /<span class="engine-name">OpenClaw<span class="engine-desc">The open-source agent runtime\.<\/span><\/span>/);
  assert.match(band, /<span class="engine-name">Antigravity<span class="engine-desc">Google's agent-first IDE\.<\/span><\/span>/);
  assert.match(band, /Muse, OpenClaw, and Antigravity are trademarks of their respective owners\./);
  assert.doesNotMatch(band, /<a\b/, 'no links in the engines band');
  assert.doesNotMatch(html, /WORKS WITH ANY AGENT/);
  assert.doesNotMatch(html, /No SDK\. No plugin\. No per-agent integration\./);

  assert.match(html, /\.engines \{ background: var\(--paper\); border-top: 1px solid var\(--line-2\); padding: 64px 0 72px; \}/);
  assert.match(html, /\.engines-row \{ display: grid; grid-template-columns: repeat\(3, 1fr\); gap: 40px;/);
  assert.match(html, /\.engine-muse \{ height: 42px; \}/);
  assert.match(html, /\.engine-openclaw \{ height: 36px; \}/);
  assert.match(html, /\.engine-antigravity \{ height: 36px; \}/);
  assert.match(html, /@media \(max-width: 640px\)[\s\S]*?\.engine-desc \{ display: none; \}/);
  assert.match(html, /@media \(max-width: 640px\)[\s\S]*?\.engine-muse \{ height: 37px; \}/);
  assert.match(html, /@media \(max-width: 640px\)[\s\S]*?\.engine-openclaw, \.engine-antigravity \{ height: 32px; \}/);
});

test('next-step block replaces the closing: two ways in, exact copy, and footer v2 §2.10', async () => {
  const res = await req('GET', '/');
  const html = res.text;
  assert.match(html, /<span class="label">NEXT STEP<\/span>/);
  assert.match(html, /<h2 id="next-title">Two ways to put this crew to work\.<\/h2>/);
  assert.match(html, /<p class="sub">Hire the crew behind Tenon, or run it on your own hardware\.<\/p>/);
  assert.match(html, /<ul class="next-cards" role="list">/);
  assert.match(html, /<h3>Hire the crew<\/h3>/);
  assert.match(html, /We run this exact crew for you\. You bring the work; we bring the chief of staff, the specialists, and the queue\./);
  assert.match(html, /<a class="btn btn-primary" href="https:\/\/hire\.tenon\.page" data-cta="cta_hire">Hire the crew<span class="arr" aria-hidden="true">→<\/span><\/a>/);
  assert.match(html, /<h3>Deploy it locally<\/h3>/);
  assert.match(html, /Run the crew on your own hardware, with your models and your data\. Local model or bring your own\./);
  assert.match(html, /<a class="btn btn-secondary" href="https:\/\/boxwith\.tenon\.page\/" data-cta="cta_local">Deploy locally<span class="arr" aria-hidden="true">→<\/span><\/a>/);
  assert.match(html, /<p class="next-alt"><a class="text-link" href="https:\/\/tasks\.tenon\.page\/signup" data-cta="cta_start_free_alt">Or start free<span class="arr" aria-hidden="true">→<\/span><\/a><\/p>/);
  assert.doesNotMatch(html, /id="closing-title"|Your workforce is one import away/);
  // Hero CTAs stay unchanged.
  assert.match(html, /<a class="btn btn-primary" href="https:\/\/tasks\.tenon\.page\/signup" data-cta="cta_start_free">Start free<\/a>/);

  for (const label of ['Tenon', 'Crew', 'Tasks', 'Context', 'Context4', 'Agent docs', 'GitHub', 'Privacy', 'Terms', 'Support']) {
    assert.match(html, new RegExp(`>${label}</a>`), `footer link ${label}`);
  }
  assert.match(html, /<a href="https:\/\/tenon\.page\/agents\.md">Agent docs<\/a>/);
  assert.match(html, /<a href="https:\/\/github\.com\/tenoncrew\/tenon">GitHub<\/a>/);
  assert.match(html, /<a href="\/privacy">Privacy<\/a>/);
  assert.match(html, /<a href="\/terms">Terms<\/a>/);
  assert.match(html, /<a href="\/support">Support<\/a>/);
  assert.match(html, /© 2026 Tenon\. Built by Tenon Crew\./);
  assert.match(html, /Enterprise: <a href="mailto:viacheslav@kovalevskyi\.com">viacheslav@kovalevskyi\.com<\/a>/);
  assert.match(html, /<p>Your own workforce of agents\.<\/p>/);
  assert.match(html, /<span class="footer-trademark">Muse, OpenClaw, and Antigravity are trademarks of their respective owners\.<\/span>/);
});

test('mobile CSS carries the 390px rules, focus rings, and reduced motion', async () => {
  const res = await req('GET', '/');
  const html = res.text;
  assert.match(html, /\.hero h1 \{ font-size: 38px; line-height: 1\.06; \}/);
  assert.match(html, /\.lead \{ font-size: 17px; line-height: 1\.5; \}/);
  assert.match(html, /\.actions \{ flex-direction: column; align-items: stretch; gap: 12px; \}/);
  assert.match(html, /\.btn \{ width: 100%; \}/);
  assert.match(html, /\.micro \{ font-size: 13px; \}/);
  assert.match(html, /\.wrap \{ padding: 0 20px; \}/);
  assert.match(html, /overflow-wrap: anywhere/);
  assert.match(html, /:focus-visible \{ outline: 2px solid var\(--ink\); outline-offset: 2px; \}/);
  assert.match(html, /\.proof-strip :focus-visible, \.next-step :focus-visible \{ outline-color: var\(--amber\); \}/);
  assert.match(html, /\.import \{ padding: 48px 0 64px; \}/);
  assert.match(html, /\.import-grid \{ grid-template-columns: 1fr; gap: 28px; \}/);
  assert.match(html, /\.import-step \{ grid-template-columns: 1fr; gap: 0; \}/);
  assert.match(html, /\.code-block pre \{ font-size: 11\.5px; \}/);
  assert.match(html, /\.engines \{ padding: 48px 0 56px; \}/);
  assert.match(html, /\.engines h2 \{ font-size: 30px; \}/);
  assert.match(html, /\.engines-row \{ gap: 16px; \}/);
  assert.match(html, /\.engine-name \{ font-size: 13px; \}/);
  assert.match(html, /@media \(prefers-reduced-motion: reduce\)/);
  assert.match(html, /font-variant-numeric: tabular-nums|font-weight: 800/);
});

test('/skill.md returns 200 text/markdown and survives HEAD', async () => {
  const res = await req('GET', '/skill.md');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/markdown/);
  assert.match(res.headers.get('cache-control'), /public, max-age=300/);
  assert.match(res.text, /name: tenon/);
  assert.match(res.text, /One queue for everything blocked on your human/);
  assertSecurityHeaders(res, '/skill.md');

  const head = await req('HEAD', '/skill.md');
  assert.equal(head.status, 200);
  assert.match(head.headers.get('content-type'), /text\/markdown/);
  assert.equal(head.text, '');
});

test('/agents.md serves markdown and HTML by Accept', async () => {
  const md = await req('GET', '/agents.md');
  assert.equal(md.status, 200);
  assert.match(md.headers.get('content-type'), /text\/markdown/);
  assert.match(md.headers.get('vary'), /Accept/);
  assert.match(md.text, /Tenon/);

  const html = await req('GET', '/agents.md', { headers: { accept: 'text/html' } });
  assert.equal(html.status, 200);
  assert.match(html.headers.get('content-type'), /text\/html/);
  assert.match(html.headers.get('vary'), /Accept/);
  assert.match(html.text, /<h1>Tenon — agent onboarding \(hosted\)<\/h1>/);
  assert.match(html.text, /<title>Agent docs — Tenon<\/title>/);

  const head = await req('HEAD', '/agents.md');
  assert.equal(head.status, 200);
  assert.match(head.headers.get('content-type'), /text\/markdown/);
});

test('legal pages render HTML and markdown', async () => {
  for (const path of ['/privacy', '/terms', '/support']) {
    const res = await req('GET', path);
    assert.equal(res.status, 200, path);
    assert.match(res.headers.get('content-type'), /text\/html/, path);
    assert.match(res.text, /<h1/, path);
    assertSecurityHeaders(res, path);
  }
  const privacyMd = await req('GET', '/privacy.md');
  assert.equal(privacyMd.status, 200);
  assert.match(privacyMd.headers.get('content-type'), /text\/markdown/);
  assert.match(privacyMd.text, /# Privacy Policy/);
});

test('/signup and /login 301 to the tasks host and preserve query params', async () => {
  const signup = await req('GET', '/signup');
  assert.equal(signup.status, 301);
  assert.equal(signup.location, 'https://tasks.tenon.page/signup');

  const signupQuery = await req('GET', '/signup?redirect_to=%2Fw%2Fpublic');
  assert.equal(signupQuery.status, 301);
  assert.equal(signupQuery.location, 'https://tasks.tenon.page/signup?redirect_to=%2Fw%2Fpublic');

  const login = await req('GET', '/login');
  assert.equal(login.status, 301);
  assert.equal(login.location, 'https://tasks.tenon.page/login');
});

test('/auth/* 302s to the tasks host with path and query preserved, no-store, and no ACAO', async () => {
  for (const [path, expected] of [
    ['/auth', 'https://tasks.tenon.page/auth'],
    ['/auth/spaces', 'https://tasks.tenon.page/auth/spaces'],
    ['/auth/google/start?redirect_to=%2F&entry=signup', 'https://tasks.tenon.page/auth/google/start?redirect_to=%2F&entry=signup'],
    ['/auth/google/callback?code=abc&state=xyz', 'https://tasks.tenon.page/auth/google/callback?code=abc&state=xyz'],
    ['/auth/service-token?workspace=wf_default', 'https://tasks.tenon.page/auth/service-token?workspace=wf_default'],
    ['/auth/unknown', 'https://tasks.tenon.page/auth/unknown'],
  ]) {
    const res = await req('GET', path);
    assert.equal(res.status, 302, path);
    assert.equal(res.location, expected, path);
    assert.equal(res.headers.get('cache-control'), 'no-store', path);
    assert.equal(res.headers.get('access-control-allow-origin'), null, path);
    assertSecurityHeaders(res, path);
  }

  const head = await req('HEAD', '/auth/spaces');
  assert.equal(head.status, 302);
  assert.equal(head.location, 'https://tasks.tenon.page/auth/spaces');

  const post = await req('POST', '/auth/google/start');
  assert.equal(post.status, 302);
  assert.equal(post.location, 'https://tasks.tenon.page/auth/google/start');
});

test('/w/* and /api/* 301 for GET/HEAD and 308 for non-GET, preserving path, query, and method', async () => {
  for (const [path, expected] of [
    ['/w', 'https://tasks.tenon.page/w'],
    ['/w/public', 'https://tasks.tenon.page/w/public'],
    ['/w/public/?tab=roles', 'https://tasks.tenon.page/w/public/?tab=roles'],
    ['/api', 'https://tasks.tenon.page/api'],
    ['/api/health?x=1', 'https://tasks.tenon.page/api/health?x=1'],
  ]) {
    const res = await req('GET', path);
    assert.equal(res.status, 301, path);
    assert.equal(res.location, expected, path);
    assert.equal(res.headers.get('cache-control'), 'no-store', path);
  }

  const head = await req('HEAD', '/w/public');
  assert.equal(head.status, 301);
  assert.equal(head.location, 'https://tasks.tenon.page/w/public');

  for (const [method, path, expected] of [
    ['POST', '/w/public', 'https://tasks.tenon.page/w/public'],
    ['POST', '/api/tasks?x=1', 'https://tasks.tenon.page/api/tasks?x=1'],
    ['PATCH', '/api/tasks/42', 'https://tasks.tenon.page/api/tasks/42'],
    ['PUT', '/w/public/brief', 'https://tasks.tenon.page/w/public/brief'],
    ['DELETE', '/api/tasks/42', 'https://tasks.tenon.page/api/tasks/42'],
  ]) {
    const res = await req(method, path);
    assert.equal(res.status, 308, `${method} ${path} should preserve the method`);
    assert.equal(res.location, expected, `${method} ${path}`);
    assert.equal(res.headers.get('cache-control'), 'no-store', `${method} ${path}`);
    assert.equal(res.headers.get('access-control-allow-origin'), null, `${method} ${path}`);
  }
});

test('www.tenon.page redirects to the apex using parsed path/query and rejects host injection', async () => {
  const res = await rawRequestPath('/privacy?x=1', { headers: { host: 'www.tenon.page' } });
  assert.equal(res.status, 301);
  assert.equal(res.headers.location, 'https://tenon.page/privacy?x=1');

  const absolute = await rawRequestPath('https://evil.com/', { headers: { host: 'www.tenon.page' } });
  assert.equal(absolute.status, 301);
  assert.equal(absolute.headers.location, 'https://tenon.page/');

  const protocolRelative = await rawRequestPath('//evil.com/', { headers: { host: 'www.tenon.page' } });
  assert.equal(protocolRelative.status, 301);
  assert.equal(protocolRelative.headers.location, 'https://tenon.page/');

  const post = await rawRequestPath('/privacy', { method: 'POST', headers: { host: 'www.tenon.page' } });
  assert.equal(post.status, 308);
  assert.equal(post.headers.location, 'https://tenon.page/privacy');
});

test('assets, robots, sitemap, and 404 work', async () => {
  const og = await fetch(`${base}/og.png`);
  assert.equal(og.status, 200);
  assert.equal(og.headers.get('content-type'), 'image/png');
  const bytes = Buffer.from(await og.arrayBuffer());
  assert.equal(bytes.slice(1, 4).toString('ascii'), 'PNG');
  assert.equal(bytes.readUInt32BE(16), 1200);
  assert.equal(bytes.readUInt32BE(20), 630);

  for (const [path, type] of [
    ['/logo.svg', /image\/svg\+xml/],
    ['/favicon.svg', /image\/svg\+xml/],
    ['/favicon.ico', /image\/x-icon/],
    ['/apple-touch-icon.png', /image\/png/],
    ['/assets/engines/engine-muse.svg', /image\/svg\+xml/],
    ['/assets/engines/engine-openclaw.svg', /image\/svg\+xml/],
    ['/assets/engines/engine-antigravity.svg', /image\/svg\+xml/],
  ]) {
    const res = await req('GET', path);
    assert.equal(res.status, 200, path);
    assert.match(res.headers.get('content-type'), type, path);
    if (path.endsWith('.svg')) assert.match(res.text, /<svg\b/, path);
  }

  for (const path of [
    '/assets/engines/engine-muse.svg',
    '/assets/engines/engine-openclaw.svg',
    '/assets/engines/engine-antigravity.svg',
  ]) {
    const res = await req('GET', path);
    assert.doesNotMatch(res.text, /<animate\b|<animateTransform\b|<script\b/, `${path}: no SMIL/script`);
  }

  const js = await req('GET', '/assets/landing.js');
  assert.equal(js.status, 200);
  assert.match(js.headers.get('content-type'), /javascript/);
  assert.match(js.text, /data-cta/);
  assert.match(js.text, /data-copy/);
  assert.match(js.text, /clipboard/);
  // Consent moved to the shared /assets/consent.js (one source for tenon.page + hire).
  assert.doesNotMatch(js.text, /tenon-consent-banner/, 'landing.js no longer inits the banner');
  const consent = await req('GET', '/assets/consent.js');
  assert.equal(consent.status, 200);
  assert.match(consent.headers.get('content-type'), /javascript/);
  assert.match(consent.text, /tenon_consent/);
  assert.match(consent.text, /tenon-consent-banner/);

  const robots = await req('GET', '/robots.txt');
  assert.equal(robots.status, 200);
  assert.match(robots.text, /Disallow: \/auth\//);
  assert.match(robots.text, /Sitemap: https:\/\/tenon\.page\/sitemap\.xml/);

  const sitemap = await req('GET', '/sitemap.xml');
  assert.equal(sitemap.status, 200);
  assert.match(sitemap.headers.get('content-type'), /application\/xml/);
  assert.match(sitemap.text, /<loc>https:\/\/tenon\.page\/<\/loc>/);
  assert.match(sitemap.text, /<loc>https:\/\/tenon\.page\/skill\.md<\/loc>/);

  const missing = await req('GET', '/nope');
  assert.equal(missing.status, 404);
  assert.match(missing.text, /Back to Tenon/);
});

test('no response emits access-control-allow-origin or set-cookie', async () => {
  const paths = [
    '/', '/health', '/skill.md', '/agents.md', '/privacy', '/terms', '/support',
    '/signup', '/login', '/w/public', '/api/health', '/auth', '/auth/spaces',
    '/og.png', '/assets/landing.js', '/robots.txt', '/sitemap.xml', '/nope',
  ];
  for (const path of paths) {
    const res = await req('GET', path);
    assert.equal(res.headers.get('access-control-allow-origin'), null, `${path}: no ACAO`);
    assert.equal(res.setCookies.length, 0, `${path}: no Set-Cookie`);
  }
});

test('buildConfig defaults, fallback flags, and apex self-loop guard', () => {
  const cfg = buildConfig({});
  assert.equal(cfg.siteUrl, 'https://tenon.page');
  assert.equal(cfg.signupUrl, 'https://tasks.tenon.page/signup');
  assert.equal(cfg.signinUrl, 'https://tasks.tenon.page/login');
  assert.equal(cfg.importCrewUrl, '#import');
  assert.equal(cfg.importCrewLabel, 'Import the public crew');
  assert.equal(cfg.importCrewOneClick, true);
  assert.equal(cfg.mcpImportAvailable, true);
  assert.equal(cfg.importAvailable, true);
  assert.equal(cfg.publicCrewAvailable, true);
  assert.equal(cfg.stats.agents, '—');
  assert.equal(cfg.stats.teams, '—');
  assert.equal(cfg.stats.reportingLines, '—');
  assert.equal(buildConfig({ IMPORT_CREW_LABEL: 'Custom label' }).importCrewLabel, 'Custom label');
  assert.equal(cfg.gtmId, null);
  assert.equal(cfg.gaId, null);

  const noClick = buildConfig({ IMPORT_CREW_ONE_CLICK: '0' });
  assert.equal(noClick.importCrewOneClick, false);
  assert.equal(noClick.importAvailable, false);
  assert.equal(noClick.importCrewLabel, 'See the public crew');
  assert.equal(noClick.importCrewUrl, 'https://tasks.tenon.page/w/public');
  const noMcp = buildConfig({ MCP_IMPORT_AVAILABLE: '0' });
  assert.equal(noMcp.mcpImportAvailable, false);
  assert.equal(noMcp.importAvailable, false);
  assert.equal(noMcp.importCrewLabel, 'See the public crew');
  assert.equal(noMcp.importCrewUrl, 'https://tasks.tenon.page/w/public');
  const noCrew = buildConfig({ PUBLIC_CREW_AVAILABLE: 'false' });
  assert.equal(noCrew.publicCrewAvailable, false);
  const forcedLabel = buildConfig({
    IMPORT_CREW_ONE_CLICK: '0',
    IMPORT_CREW_LABEL: 'Import the public crew',
  });
  assert.equal(forcedLabel.importAvailable, false);
  assert.equal(forcedLabel.importCrewLabel, 'See the public crew');

  for (const [key, value, extra] of [
    ['SIGNUP_URL', 'https://tenon.page/signup', {}],
    ['SIGNIN_URL', 'https://tenon.page/login', {}],
    ['TASKS_URL', 'https://tenon.page', {
      SIGNUP_URL: 'https://tasks.tenon.page/signup',
      SIGNIN_URL: 'https://tasks.tenon.page/login',
    }],
  ]) {
    assert.throws(
      () => buildConfig({ SITE_URL: 'https://tenon.page', ...extra, [key]: value }),
      new RegExp(`${key} points at the apex host`),
      `${key} self-loop is rejected`,
    );
  }
  assert.throws(
    () => buildConfig({ SITE_URL: 'https://tenon.page', SIGNUP_URL: 'https://www.tenon.page/signup' }),
    /SIGNUP_URL points at the apex host/,
    'www apex host is rejected too',
  );
  assert.doesNotThrow(() => buildConfig({ SITE_URL: 'https://tenon.page', TASKS_URL: 'https://tasks.tenon.page' }));
});

test('fallback flags (IMPORT_CREW_ONE_CLICK=0 or MCP_IMPORT_AVAILABLE=0) switch secondary CTAs to See the public crew at /w/public', async () => {
  for (const flag of [{ IMPORT_CREW_ONE_CLICK: '0' }, { MCP_IMPORT_AVAILABLE: '0' }]) {
    const started = createLandingServer({
      ...TEST_ENV,
      ...flag,
      IMPORT_CREW_LABEL: undefined,
    });
    const fallbackServer = started.server;
    fallbackServer.listen(0, '127.0.0.1');
    await once(fallbackServer, 'listening');
    try {
      const fallbackBase = `http://127.0.0.1:${fallbackServer.address().port}`;
      const res = await fetch(`${fallbackBase}/`);
      assert.equal(res.status, 200);
      const html = await res.text();
      assert.match(html, /The public crew is live\./);
      assert.match(html, /<div class="proof-stat"><strong>13<\/strong><span>reporting lines<\/span><\/div>/);
      assert.match(html, /<a class="btn btn-secondary" href="https:\/\/tasks\.tenon\.page\/w\/public" data-cta="cta_import_crew">See the public crew<\/a>/);
      assert.match(html, /<a class="text-link" href="https:\/\/tasks\.tenon\.page\/w\/public" data-cta="cta_import_crew">See the public crew →<\/a>/);
      assert.doesNotMatch(html, /Import the public crew<\/a>/);
      assert.doesNotMatch(html, /id="import"/);
      assert.doesNotMatch(html, /Importable in three steps\./);
      assert.match(html, /<br>Sign in to browse the crew\.<\/p>/);
      assert.match(html, /proof-stats-fallback/);
    } finally {
      fallbackServer.closeAllConnections?.();
      await new Promise((resolve) => fallbackServer.close(resolve));
    }
  }
});

test('fallback mode ignores IMPORT_CREW_LABEL and always says See the public crew at /w/public', async () => {
  const started = createLandingServer({
    ...TEST_ENV,
    IMPORT_CREW_ONE_CLICK: '0',
    IMPORT_CREW_LABEL: 'Import the public crew',
  });
  const fallbackServer = started.server;
  fallbackServer.listen(0, '127.0.0.1');
  await once(fallbackServer, 'listening');
  try {
    const fallbackBase = `http://127.0.0.1:${fallbackServer.address().port}`;
    const res = await fetch(`${fallbackBase}/`);
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /<a class="btn btn-secondary" href="https:\/\/tasks\.tenon\.page\/w\/public" data-cta="cta_import_crew">See the public crew<\/a>/);
    assert.doesNotMatch(html, /Import the public crew<\/a>/);
  } finally {
    fallbackServer.closeAllConnections?.();
    await new Promise((resolve) => fallbackServer.close(resolve));
  }
});

test('public-crew ship gate drops the proof strip/roster and points secondary CTAs at the skill', async () => {
  const started = createLandingServer({
    ...TEST_ENV,
    PUBLIC_CREW_AVAILABLE: '0',
  });
  const gateServer = started.server;
  gateServer.listen(0, '127.0.0.1');
  await once(gateServer, 'listening');
  try {
    const gateBase = `http://127.0.0.1:${gateServer.address().port}`;
    const res = await fetch(`${gateBase}/`);
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.doesNotMatch(html, /class="proof-strip"/);
    assert.doesNotMatch(html, /id="proof"/);
    assert.doesNotMatch(html, /This is the crew we run Tenon with\./);
    assert.match(html, /<a class="btn btn-secondary" href="https:\/\/tenon\.page\/skill\.md">Read the skill<\/a>/);
    assert.doesNotMatch(html, /Sign in to browse the crew/);
  } finally {
    gateServer.closeAllConnections?.();
    await new Promise((resolve) => gateServer.close(resolve));
  }
});

test('analytics is optional and the CTA events are wired when GA is configured', async () => {
  const started = createLandingServer({
    ...TEST_ENV,
    TENON_GA_ID: 'G-TEST1234',
    TENON_GTM_ID: '',
  });
  const gaServer = started.server;
  gaServer.listen(0, '127.0.0.1');
  await once(gaServer, 'listening');
  try {
    const gaBase = `http://127.0.0.1:${gaServer.address().port}`;
    const res = await fetch(`${gaBase}/`);
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /googletagmanager\.com\/gtag\/js\?id=G-TEST1234/);
    assert.match(html, /id="tenon-consent-banner"/);
    assert.match(html, /data-consent="granted"/);
    const csp = res.headers.get('content-security-policy') || '';
    assert.match(csp, /script-src 'self' 'sha256-[^']+' https:\/\/www\.googletagmanager\.com/);
    const connectSrc = (csp.match(/(?:^|; )connect-src ([^;]+)/) || [])[1] || '';
    assert.ok(connectSrc.includes("'self'"), 'landing connect-src keeps self');
    assert.ok(connectSrc.includes('https://www.googletagmanager.com'), 'landing connect-src allows GTM');
    assert.ok(connectSrc.includes('https://*.google-analytics.com'), 'landing connect-src allows GA');
    assert.ok(connectSrc.includes('https://*.analytics.google.com'), 'landing connect-src allows GA analytics');
  } finally {
    gaServer.closeAllConnections?.();
    await new Promise((resolve) => gaServer.close(resolve));
  }
});

// Public flow page (Flows showcase spec §3): https://tenon.page/public/flows/{id}
// is rendered by the tasks-host handler; landing forwards GET/HEAD there and
// relays status, HTML and the cache header. POST is 405 at the edge.
test('/public/flows/:id forwards to the tasks host and relays 200/404/405, plus the shell asset', async () => {
  const fake = http.createServer((req, res) => {
    if (req.url === '/public/flows/flw_pub') {
      const body = '<!doctype html><html><head><title>Public flow — Tenon</title></head><body><h1>Public flow</h1><a data-import-cta>Import flow</a></body></html>';
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'public, max-age=60' });
      res.end(body);
      return;
    }
    if (req.url === '/assets/tenon-ui.js') {
      res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'public, max-age=300' });
      res.end('(function(){/* tenon ui */})();');
      return;
    }
    if (req.url === '/assets/flows-public.js') {
      res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'public, max-age=300' });
      res.end('(function(){/* flows public dialog */})();');
      return;
    }
    res.writeHead(404, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end('<!doctype html><h1>Not found</h1>');
  });
  fake.listen(0, '127.0.0.1');
  await once(fake, 'listening');
  const started = createLandingServer({ ...TEST_ENV, TASKS_URL: `http://127.0.0.1:${fake.address().port}` });
  started.server.listen(0, '127.0.0.1');
  await once(started.server, 'listening');
  const b = `http://127.0.0.1:${started.server.address().port}`;
  try {
    const ok = await fetch(`${b}/public/flows/flw_pub`);
    assert.equal(ok.status, 200);
    assert.match(ok.headers.get('content-type') || '', /text\/html/);
    assert.equal(ok.headers.get('cache-control'), 'public, max-age=60');
    const html = await ok.text();
    assert.match(html, /Public flow/);
    assert.doesNotMatch(html, /data-save|data-run|>Save<|Ask agent to run/);

    const head = await fetch(`${b}/public/flows/flw_pub`, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(await head.text(), '');

    const missing = await fetch(`${b}/public/flows/flw_private`);
    assert.equal(missing.status, 404);

    const post = await fetch(`${b}/public/flows/flw_pub`, { method: 'POST' });
    assert.equal(post.status, 405);
    assert.equal(post.headers.get('allow'), 'GET, HEAD');

    const asset = await fetch(`${b}/assets/tenon-ui.js`);
    assert.equal(asset.status, 200);
    assert.match(asset.headers.get('content-type') || '', /javascript/);
    assert.equal(asset.headers.get('cache-control'), 'public, max-age=300');

    const dialogScript = await fetch(`${b}/assets/flows-public.js`);
    assert.equal(dialogScript.status, 200);
    assert.match(dialogScript.headers.get('content-type') || '', /javascript/);
    assert.match(await dialogScript.text(), /flows public dialog/);

    // Existing landing routes are unaffected by the forward.
    const home = await fetch(`${b}/`);
    assert.equal(home.status, 200);
    const deeper = await fetch(`${b}/public/flows/flw_pub/extra`);
    assert.equal(deeper.status, 404);
  } finally {
    started.server.closeAllConnections?.();
    await new Promise((resolve) => started.server.close(resolve));
    fake.closeAllConnections?.();
    await new Promise((resolve) => fake.close(resolve));
  }
});

// The Import dialog on the public page posts to /public/flows/:id/import on
// tenon.page. Landing forwards it to the tasks host with the session cookie,
// CSRF and Idempotency-Key headers and the same body (and passes the cookie on
// the page GET so the signed-in variant, with the dialog, renders).
test('/public/flows/:id/import forwards POST (cookie, CSRF, Idempotency-Key, body, origin) and GET is 405', async () => {
  const seen = [];
  const fake = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      seen.push({ method: req.method, url: req.url, headers: req.headers, body });
      if (req.method === 'POST' && req.url === '/public/flows/flw_pub/import') {
        res.writeHead(201, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        res.end(JSON.stringify({ ok: true, flow_id: 'flw_copy1', flow_url: '/w/jess/flows/flw_copy1?flash=imported' }));
        return;
      }
      if (req.method === 'GET' && req.url === '/public/flows/flw_pub') {
        const signedIn = typeof req.headers.cookie === 'string' && req.headers.cookie.includes('__Secure-tenon_session=');
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'public, max-age=60' });
        res.end(signedIn ? '<html><body><div data-import-dialog data-import-url="/public/flows/flw_pub/import"></div></body></html>' : '<html><body>signed out</body></html>');
        return;
      }
      res.writeHead(404, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end('not found');
    });
  });
  fake.listen(0, '127.0.0.1');
  await once(fake, 'listening');
  const tasksUrl = `http://127.0.0.1:${fake.address().port}`;
  const started = createLandingServer({ ...TEST_ENV, TASKS_URL: tasksUrl });
  started.server.listen(0, '127.0.0.1');
  await once(started.server, 'listening');
  const b = `http://127.0.0.1:${started.server.address().port}`;
  try {
    const page = await fetch(`${b}/public/flows/flw_pub`, { headers: { cookie: '__Secure-tenon_session=abc' } });
    assert.equal(page.status, 200);
    assert.match(await page.text(), /data-import-dialog/);
    const pageReq = seen.find((r) => r.method === 'GET' && r.url === '/public/flows/flw_pub');
    assert.equal(pageReq.headers.cookie, '__Secure-tenon_session=abc');

    const payload = JSON.stringify({ workspace_id: 'ws_jess', goal_id: 'goal_1' });
    const imp = await fetch(`${b}/public/flows/flw_pub/import`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: '__Secure-tenon_session=abc',
        'x-csrf-token': 'csrf_123',
        'idempotency-key': 'idem_456',
        origin: b,
      },
      body: payload,
    });
    assert.equal(imp.status, 201);
    assert.deepEqual(await imp.json(), { ok: true, flow_id: 'flw_copy1', flow_url: '/w/jess/flows/flw_copy1?flash=imported' });
    const fwd = seen.find((r) => r.method === 'POST' && r.url === '/public/flows/flw_pub/import');
    assert.equal(fwd.headers.cookie, '__Secure-tenon_session=abc');
    assert.equal(fwd.headers['x-csrf-token'], 'csrf_123');
    assert.equal(fwd.headers['idempotency-key'], 'idem_456');
    assert.equal(fwd.headers['content-type'], 'application/json');
    assert.equal(fwd.headers.origin, tasksUrl);
    assert.equal(fwd.body, payload);

    const getImport = await fetch(`${b}/public/flows/flw_pub/import`);
    assert.equal(getImport.status, 405);
    assert.equal(getImport.headers.get('allow'), 'POST');

    // Cross-origin (or origin-less) POSTs are refused before the Origin rewrite.
    const before = seen.length;
    const crossSite = await fetch(`${b}/public/flows/flw_pub/import`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: '__Secure-tenon_session=abc',
        'x-csrf-token': 'csrf_123',
        'idempotency-key': 'idem_789',
        origin: 'https://evil.example',
      },
      body: payload,
    });
    assert.equal(crossSite.status, 403);
    const noOrigin = await fetch(`${b}/public/flows/flw_pub/import`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: '__Secure-tenon_session=abc',
        'x-csrf-token': 'csrf_123',
        'idempotency-key': 'idem_790',
      },
      body: payload,
    });
    assert.equal(noOrigin.status, 403);
    assert.equal(seen.length, before, 'no upstream request for cross-origin or origin-less POST');
  } finally {
    started.server.closeAllConnections?.();
    await new Promise((resolve) => started.server.close(resolve));
    fake.closeAllConnections?.();
    await new Promise((resolve) => fake.close(resolve));
  }
});
