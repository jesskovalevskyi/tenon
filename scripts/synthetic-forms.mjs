#!/usr/bin/env node
// Post-deploy form synthetic for Tenon.
//
// Submits the critical browser forms against a running instance and fails on
// any 4xx/5xx, including a final redirect that lands on an error page:
//
//   (a) Add task text-only: POST the multipart form exactly as Chrome sends it,
//       including the empty `attachments` file part (filename "", 0 bytes), on a
//       real goal; assert 303 to the goal and the task exists.
//   (b) Answer an action item: create a smoke task + action item through the
//       add-task form, submit the answer form with CSRF; assert 303 and the
//       answer is recorded on the goal page.
//   (c) One-click public-crew import: submit the import form (via the Spaces
//       SSO handoff); assert 303 to the new workspace and that it exists.
//
// Default transport is a real headless Chrome driven over CDP (no npm deps),
// so the browser builds the multipart body. If Chrome is unavailable, the
// script falls back to an HTTP transport that reproduces the browser form body
// (including the empty file part). Use --http / --browser to force a mode.
//
// Credentials:
//   TENON_SESSION_COOKIE       __Host-tenon_session=... (or raw value)
//   TENON_CSRF_TOKEN           optional; scraped from the page when absent
//   TENON_CHROME_PROFILE       optional signed-in Chrome profile directory
//   TENON_API_KEY / TENON_API_URL  optional; used to clean up smoke tasks
//   TENON_SPACES_SESSION_COOKIE optional Spaces cookie for --http (SSO otherwise)
//
// Usage:
//   TENON_SESSION_COOKIE=... node scripts/synthetic-forms.mjs \
//     --base https://tasks.tenon.page --workspace smoke
//   node scripts/synthetic-forms.mjs --base ... --workspace smoke --dry-run
//
// Exit codes: 0 pass / dry-run, 1 form failure, 2 configuration error.

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import {
  existsSync, mkdtempSync, readdirSync, readFileSync, rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const DEFAULT_BASE = 'https://tasks.tenon.page';
const DEFAULT_SPACES = 'https://spaces.tenon.page';

// Every synthetic request identifies itself so the error digest can filter
// probe rows explicitly instead of guessing from UA, IP or workspace.
const PROBE_HEADER = 'x-tenon-probe';
const PROBE_LABELS = {
  preflight: 'smoke-preflight',
  addTask: 'smoke-add-task',
  answerActionItem: 'smoke-answer-action-item',
  publicCrewImport: 'smoke-public-crew-import',
  cleanup: 'smoke-cleanup',
};

const VALUE_FLAGS = new Set([
  'base', 'workspace', 'goal', 'profile', 'chrome', 'spaces', 'apiUrl', 'apiKey',
]);
const BOOLEAN_FLAGS = new Set([
  'dryRun', 'http', 'browser', 'json', 'keep', 'help', 'allowNonsmoke',
]);

export function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (!a.startsWith('--')) throw new Error(`unexpected argument: ${a}`);
    const eq = a.indexOf('=');
    const rawKey = eq === -1 ? a.slice(2) : a.slice(2, eq);
    const key = rawKey.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    const inline = eq === -1 ? undefined : a.slice(eq + 1);
    if (BOOLEAN_FLAGS.has(key)) {
      if (inline !== undefined) throw new Error(`--${rawKey} does not take a value`);
      out[key] = true;
    } else if (VALUE_FLAGS.has(key)) {
      const v = inline === undefined ? argv[++i] : inline;
      if (v === undefined || v === '') throw new Error(`--${rawKey} needs a value`);
      out[key] = v;
    } else {
      throw new Error(`unknown option: --${rawKey}`);
    }
  }
  return out;
}

// --- pass/fail logic (pure; covered by tests) ------------------------------

export function isHttpErrorStatus(status) {
  return !Number.isFinite(Number(status)) || Number(status) <= 0 || Number(status) >= 400;
}

export function pathOf(url) {
  try {
    const u = new URL(url);
    return `${u.pathname}${u.search}`;
  } catch {
    return String(url || '');
  }
}

export function responseFailure(resp, detail = '') {
  const status = Number(resp && resp.status);
  if (!isHttpErrorStatus(status)) return null;
  return {
    method: String((resp && resp.method) || 'GET').toUpperCase(),
    path: pathOf(resp && resp.url),
    status: Number.isFinite(status) ? status : 0,
    requestId: String((resp && resp.requestId) || ''),
    detail,
  };
}

export function firstFailure(responses, detail = '') {
  for (const resp of responses || []) {
    const failure = responseFailure(resp, detail);
    if (failure) return failure;
  }
  return null;
}

export function formatFailure(failure) {
  const f = failure || {};
  const requestId = f.requestId ? ` request-id=${f.requestId}` : '';
  const detail = f.detail ? ` — ${f.detail}` : '';
  return `${f.method || 'GET'} ${f.path || '/'} -> ${f.status ?? 0}${requestId}${detail}`;
}

export class SyntheticFailure extends Error {
  constructor(failure) {
    super(formatFailure(failure));
    this.name = 'SyntheticFailure';
    this.failure = failure;
  }
}

export function fail(resp, detail) {
  throw new SyntheticFailure({
    method: String((resp && resp.method) || 'GET').toUpperCase(),
    path: pathOf(resp && resp.url),
    status: Number(resp && resp.status) || 0,
    requestId: String((resp && resp.requestId) || ''),
    detail,
  });
}

export function headerValue(resp, name) {
  const headers = resp && resp.headers;
  if (!headers) return '';
  if (typeof headers.get === 'function') return headers.get(name) || '';
  const key = Object.keys(headers).find((k) => k.toLowerCase() === String(name).toLowerCase());
  return key ? String(headers[key]) : '';
}

export function locationOf(resp) {
  return headerValue(resp, 'location') || (resp && resp.location) || '';
}

export function assertExchangeStatus(resp, expected, detail = '') {
  if (!resp) throw new SyntheticFailure({ method: 'POST', path: '', status: 0, requestId: '', detail: detail || 'no response' });
  if (isHttpErrorStatus(resp.status)) fail(resp, detail);
  if (expected !== undefined && Number(resp.status) !== Number(expected)) {
    fail(resp, detail || `expected ${expected}, got ${resp.status}`);
  }
}

export function assertChain(chain, detail = '') {
  const failure = firstFailure(chain, detail);
  if (failure) throw new SyntheticFailure(failure);
}

export function assertFinalPage(result, detail = '') {
  const resp = result && result.final;
  if (resp && isHttpErrorStatus(resp.status)) fail(resp, detail);
  if (!resp) {
    const exchange = result && result.exchange;
    fail(exchange, detail || 'no final page response');
  }
}

export function parseLocationQuery(resp) {
  const loc = locationOf(resp);
  if (!loc) return { loc: '', url: null, query: new URLSearchParams() };
  let url = null;
  try { url = new URL(loc, (resp && resp.url) || 'http://localhost/'); } catch { url = null; }
  return { loc, url, query: url ? url.searchParams : new URLSearchParams() };
}

export function extractTaskIdFromLocation(resp) {
  const { query } = parseLocationQuery(resp);
  return query.get('task') || '';
}

export function extractSlugFromLocation(resp) {
  const { url } = parseLocationQuery(resp);
  if (!url) return '';
  const m = /^\/w\/([^/]+)\/?$/.exec(url.pathname);
  return m ? decodeURIComponent(m[1]) : '';
}

// --- HTML / form helpers ---------------------------------------------------

export function decodeHtmlEntities(s) {
  return String(s || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/g, "'");
}

function parseTagAttrs(tag) {
  const attrs = {};
  const re = /([A-Za-z_:][-A-Za-z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g;
  let m;
  while ((m = re.exec(tag))) {
    attrs[m[1].toLowerCase()] = decodeHtmlEntities(m[2] ?? m[3] ?? m[4] ?? '');
  }
  return attrs;
}

export function extractHiddenInput(html, name) {
  const re = /<input\b[^>]*>/gi;
  let m;
  while ((m = re.exec(String(html || '')))) {
    const attrs = parseTagAttrs(m[0]);
    if (attrs.name === name) return attrs.value || '';
  }
  return '';
}

export function extractCsrf(html) {
  return extractHiddenInput(html, '_csrf');
}

export function extractFormAction(html, formId) {
  const re = /<form\b[^>]*>/gi;
  let m;
  while ((m = re.exec(String(html || '')))) {
    const attrs = parseTagAttrs(m[0]);
    if (attrs.id === formId) return attrs.action || '';
  }
  return '';
}

export function parseAutoSubmitForm(html) {
  const source = String(html || '');
  const formMatch = /<form\b[^>]*\bid=["']spaces-sso-form["'][^>]*>[\s\S]*?<\/form>/i.exec(source);
  if (!formMatch) return null;
  const openTag = /^<form\b[^>]*>/i.exec(formMatch[0])?.[0] || '';
  const attrs = parseTagAttrs(openTag);
  const fields = {};
  const inputRe = /<input\b[^>]*>/gi;
  let m;
  while ((m = inputRe.exec(formMatch[0]))) {
    const a = parseTagAttrs(m[0]);
    if (a.name) fields[a.name] = a.value || '';
  }
  return { id: 'spaces-sso-form', action: attrs.action || '', method: (attrs.method || 'post').toUpperCase(), fields };
}

export function findActionItemIdByHeadline(html, headline) {
  const source = String(html || '');
  const re = /<div\b[^>]*\bclass=["'][^"']*\binline-item\b[^"']*["'][^>]*\bid=["']item-(act_[^"']+)["'][^>]*>/gi;
  let m;
  while ((m = re.exec(source))) {
    const chunk = source.slice(m.index, m.index + 8000);
    if (chunk.includes(headline)) return m[1];
  }
  // id may precede class
  const re2 = /<div\b[^>]*\bid=["']item-(act_[^"']+)["'][^>]*\bclass=["'][^"']*\binline-item\b[^"']*["'][^>]*>/gi;
  while ((m = re2.exec(source))) {
    const chunk = source.slice(m.index, m.index + 8000);
    if (chunk.includes(headline)) return m[1];
  }
  return '';
}

export function taskExistsInHtml(html, taskId) {
  const source = String(html || '');
  return source.includes(`id="progress-task-${taskId}"`)
    || source.includes(`id="task-${taskId}"`)
    || source.includes(`id="closed-task-${taskId}"`);
}

export function answerRecordedInHtml(html, actionItemId, answer) {
  const source = String(html || '');
  return source.includes(`id="closed-${actionItemId}"`) && source.includes(`Answered: ${answer}`);
}

// --- browser-faithful multipart body --------------------------------------

export function addTaskFormFields({
  csrf = '', title, outcome = '', acceptance = '', owner_agent = '', parent_id = '',
  needs_by = '', priority = 'medium', next_check_at = '', headline = '', question = '',
  kind = 'decision', recommendation = '', options = '', blocked_needs_by = '',
} = {}) {
  const fields = {};
  if (csrf) fields._csrf = csrf;
  fields.title = title || '';
  fields.outcome = outcome;
  fields.acceptance = acceptance;
  fields.owner_agent = owner_agent;
  fields.parent_id = parent_id;
  fields.needs_by = needs_by;
  fields.priority = priority;
  fields.next_check_at = next_check_at;
  fields.headline = headline;
  fields.question = question;
  fields.kind = kind;
  fields.recommendation = recommendation;
  fields.options = options;
  fields.blocked_needs_by = blocked_needs_by;
  return fields;
}

export function buildMultipartBody(fields, { boundary, emptyFileField = 'attachments' } = {}) {
  const b = boundary || `----TenonSynthetic${crypto.randomBytes(8).toString('hex')}`;
  const chunks = [];
  for (const [name, value] of Object.entries(fields || {})) {
    chunks.push(Buffer.from(
      `--${b}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
      'utf8',
    ));
  }
  if (emptyFileField) {
    // Exactly what Chrome sends for an untouched <input type="file">.
    chunks.push(Buffer.from(
      `--${b}\r\nContent-Disposition: form-data; name="${emptyFileField}"; filename=""\r\nContent-Type: application/octet-stream\r\n\r\n\r\n`,
      'utf8',
    ));
  }
  chunks.push(Buffer.from(`--${b}--\r\n`, 'utf8'));
  return {
    body: Buffer.concat(chunks),
    contentType: `multipart/form-data; boundary=${b}`,
    boundary: b,
  };
}

export function hasEmptyFilePart(body, field = 'attachments') {
  const text = Buffer.isBuffer(body) ? body.toString('utf8') : String(body || '');
  const needle = `Content-Disposition: form-data; name="${field}"; filename=""`;
  const i = text.indexOf(needle);
  if (i === -1) return false;
  const rest = text.slice(i + needle.length);
  const blank = rest.indexOf('\r\n\r\n');
  if (blank === -1) return false;
  const afterHeaders = rest.slice(blank + 4);
  return afterHeaders.startsWith('\r\n--');
}

export function parseCookieEnv(raw, defaultName) {
  if (!raw) return null;
  const first = String(raw).split(';')[0].trim();
  if (!first) return null;
  const eq = first.indexOf('=');
  if (eq === -1) return { name: defaultName, value: first };
  return { name: first.slice(0, eq).trim(), value: first.slice(eq + 1).trim() };
}

function formatCookieHeader(jar) {
  return Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// --- HTTP transport --------------------------------------------------------

export class HttpSession {
  constructor({ base, cookie, spacesCookie, csrf, spacesUrl, log, probe = 'smoke' }) {
    this.base = base.replace(/\/+$/, '');
    this.baseUrl = new URL(this.base);
    this.spacesUrl = (spacesUrl || DEFAULT_SPACES).replace(/\/+$/, '');
    this.csrf = csrf || '';
    this.log = log || (() => {});
    this.probe = probe || 'smoke';
    this.jarByOrigin = new Map();
    this.responses = [];
    if (cookie) {
      const c = parseCookieEnv(cookie, '__Host-tenon_session');
      if (c) this.addCookie(this.baseUrl.origin, { [c.name]: c.value });
    }
    if (spacesCookie) {
      const c = parseCookieEnv(spacesCookie, '__Host-spaces_session');
      if (c) this.addCookie(new URL(this.spacesUrl).origin, { [c.name]: c.value });
    }
  }

  addCookie(origin, cookies) {
    const jar = this.jarByOrigin.get(origin) || {};
    Object.assign(jar, cookies);
    this.jarByOrigin.set(origin, jar);
  }

  setProbe(label) {
    if (label) this.probe = label;
  }

  cookieHeaderFor(url) {
    const origin = new URL(url).origin;
    const jar = this.jarByOrigin.get(origin);
    return jar ? formatCookieHeader(jar) : '';
  }

  captureSetCookies(url, res) {
    const origin = new URL(url).origin;
    const list = typeof res.headers.getSetCookie === 'function'
      ? res.headers.getSetCookie()
      : [res.headers.get('set-cookie')].filter(Boolean);
    for (const raw of list) {
      const [pair] = String(raw).split(';');
      const eq = pair.indexOf('=');
      if (eq === -1) continue;
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      const jar = this.jarByOrigin.get(origin) || {};
      if (value === '') delete jar[name];
      else jar[name] = value;
      this.jarByOrigin.set(origin, jar);
    }
  }

  normalizeResponse(method, url, res, text) {
    const headers = {};
    for (const [k, v] of res.headers.entries()) headers[k.toLowerCase()] = v;
    return {
      method: String(method).toUpperCase(),
      url,
      path: pathOf(url),
      status: res.status,
      headers,
      location: res.headers.get('location') || '',
      requestId: res.headers.get('x-request-id') || '',
      text,
    };
  }

  async fetchManual(method, url, { headers = {}, body, record = true } = {}) {
    const h = { ...headers };
    const hasProbe = Object.keys(h).some((k) => k.toLowerCase() === PROBE_HEADER);
    if (this.probe && !hasProbe) h[PROBE_HEADER] = this.probe;
    const cookie = this.cookieHeaderFor(url);
    if (cookie) h.cookie = cookie;
    const res = await fetch(url, { method, headers: h, body, redirect: 'manual' });
    const text = method === 'HEAD' ? '' : await res.text();
    this.captureSetCookies(url, res);
    const resp = this.normalizeResponse(method, url, res, text);
    if (record) this.responses.push(resp);
    return resp;
  }

  async follow(chain, current, method, headers, body, max = 15) {
    let url = current;
    let m = method;
    let h = headers;
    let b = body;
    for (let i = 0; i < max; i += 1) {
      const resp = await this.fetchManual(m, url, { headers: h, body: b });
      chain.push(resp);
      if (resp.status >= 300 && resp.status < 400 && resp.location) {
        url = new URL(resp.location, url).toString();
        m = 'GET';
        h = {};
        b = undefined;
        continue;
      }
      if (resp.status >= 400) return resp;
      const auto = parseAutoSubmitForm(resp.text);
      if (auto) {
        url = new URL(auto.action, url).toString();
        m = auto.method || 'POST';
        b = new URLSearchParams(auto.fields).toString();
        h = {
          'content-type': 'application/x-www-form-urlencoded',
          origin: new URL(resp.url).origin,
          referer: resp.url,
        };
        continue;
      }
      return resp;
    }
    return chain[chain.length - 1];
  }

  async navigate(url, { max = 15 } = {}) {
    const chain = [];
    const final = await this.follow(chain, url, 'GET', {}, undefined, max);
    return { chain, final, html: final.text, url: final.url };
  }

  async submitForm({ pageUrl, action, fields, multipart = false, emptyFileField = 'attachments' }) {
    const resolved = new URL(action, pageUrl).toString();
    let body;
    let contentType;
    if (multipart) {
      const built = buildMultipartBody(fields, { emptyFileField });
      body = built.body;
      contentType = built.contentType;
    } else {
      body = new URLSearchParams(fields).toString();
      contentType = 'application/x-www-form-urlencoded';
    }
    const headers = {
      'content-type': contentType,
      origin: new URL(pageUrl).origin,
      referer: pageUrl,
      'sec-fetch-site': 'same-origin',
    };
    const chain = [];
    const exchange = await this.fetchManual('POST', resolved, { headers, body });
    chain.push(exchange);
    let final = exchange;
    if (exchange.status >= 300 && exchange.status < 400 && exchange.location) {
      final = await this.follow(chain, new URL(exchange.location, resolved).toString(), 'GET', {}, undefined);
    }
    return { exchange, chain, final, html: final.text, url: final.url };
  }

  async preflight({ workspace, goal }) {
    const workspaceUrl = `${this.base}/w/${encodeURIComponent(workspace)}`;
    const nav = await this.navigate(workspaceUrl);
    assertChain(nav.chain, 'preflight workspace page');
    const finalPath = new URL(nav.url).pathname;
    if (finalPath === '/login' || (nav.html.includes('Sign in with Google') && !nav.html.includes(`/w/${workspace}`))) {
      fail(nav.final, 'session is not signed in');
    }
    let goalId = goal || '';
    if (!goalId) {
      const m = /\/w\/[^"'<>]+\/goals\/(goal_[A-Za-z0-9_]+)/.exec(nav.html);
      if (m) goalId = m[1];
    }
    if (!goalId) {
      fail(nav.final, 'no goal link found on the workspace page; pass --goal');
    }
    return {
      workspaceUrl,
      goalId,
      goalUrl: `${this.base}/w/${encodeURIComponent(workspace)}/goals/${encodeURIComponent(goalId)}`,
    };
  }

  async getGoalPage(workspace, goalId) {
    const goalUrl = `${this.base}/w/${encodeURIComponent(workspace)}/goals/${encodeURIComponent(goalId)}`;
    const nav = await this.navigate(goalUrl);
    assertChain(nav.chain, 'goal page');
    if (nav.final.status >= 400) fail(nav.final, 'goal page');
    return { ...nav, goalUrl };
  }

  async addTaskTextOnly({ workspace, goalId, title }) {
    const page = await this.getGoalPage(workspace, goalId);
    const csrf = extractCsrf(page.html) || this.csrf;
    const fields = addTaskFormFields({ csrf, title });
    const result = await this.submitForm({
      pageUrl: page.url,
      action: `${this.base}/w/${encodeURIComponent(workspace)}/goals/${encodeURIComponent(goalId)}/tasks`,
      fields,
      multipart: true,
    });
    return result;
  }

  async createSmokeActionItem({ workspace, goalId, title, headline, question }) {
    const page = await this.getGoalPage(workspace, goalId);
    const csrf = extractCsrf(page.html) || this.csrf;
    const fields = addTaskFormFields({
      csrf, title, headline, question, kind: 'info',
    });
    const result = await this.submitForm({
      pageUrl: page.url,
      action: `${this.base}/w/${encodeURIComponent(workspace)}/goals/${encodeURIComponent(goalId)}/tasks`,
      fields,
      multipart: true,
    });
    const taskId = extractTaskIdFromLocation(result.exchange);
    const actionItemId = findActionItemIdByHeadline(result.html, headline);
    return { ...result, taskId, actionItemId };
  }

  async answerActionItem({ workspace, goalId, actionItemId, answer }) {
    const page = await this.getGoalPage(workspace, goalId);
    const csrf = extractCsrf(page.html) || this.csrf;
    const fields = { _csrf: csrf, answer, return: `/w/${encodeURIComponent(workspace)}/goals/${encodeURIComponent(goalId)}` };
    const result = await this.submitForm({
      pageUrl: page.url,
      action: `${this.base}/w/${encodeURIComponent(workspace)}/ui/action-items/${encodeURIComponent(actionItemId)}/answer`,
      fields,
    });
    return result;
  }

  async importPublicCrew({ name }) {
    const nav = await this.navigate(`${this.base}/w/public`);
    assertChain(nav.chain, 'public crew page');
    if (nav.final.status >= 400) fail(nav.final, 'public crew page');
    const spacesOrigin = new URL(nav.url).origin;
    if (!nav.html.includes('public-crew-import-form')) {
      fail(nav.final, 'public crew import form not found');
    }
    const csrf = extractCsrf(nav.html) || this.csrf;
    const idempotencyKey = extractHiddenInput(nav.html, '_idempotency_key');
    const action = extractFormAction(nav.html, 'public-crew-import-form')
      || `${spacesOrigin}/w/public/import`;
    const fields = {
      _csrf: csrf,
      _idempotency_key: idempotencyKey,
      target_workspace_id: '',
      name,
    };
    const result = await this.submitForm({ pageUrl: nav.url, action, fields });
    return { ...result, spacesOrigin };
  }

  async archiveWorkspace({ slug, spacesOrigin }) {
    const settingsUrl = `${spacesOrigin}/w/${encodeURIComponent(slug)}/settings`;
    const nav = await this.navigate(settingsUrl);
    assertChain(nav.chain, 'workspace settings page');
    if (nav.final.status >= 400) fail(nav.final, 'workspace settings page');
    const csrf = extractCsrf(nav.html) || this.csrf;
    return this.submitForm({
      pageUrl: nav.url,
      action: `${spacesOrigin}/w/${encodeURIComponent(slug)}/archive`,
      fields: { _csrf: csrf, confirm_slug: slug },
    });
  }

  async close() {}
}

// --- headless Chrome / CDP transport --------------------------------------

function findChrome() {
  const candidates = [
    process.env.TENON_CHROME_PATH,
    process.env.CHROME_PATH,
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    '/home/node/.cache/ms-playwright/chromium-1260/chrome-linux64/chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);
  for (const c of candidates) if (existsSync(c)) return c;
  try {
    const base = '/home/node/.cache/ms-playwright';
    for (const dir of readdirSync(base)) {
      if (!dir.startsWith('chromium-')) continue;
      const p = path.join(base, dir, 'chrome-linux64', 'chrome');
      if (existsSync(p)) return p;
    }
  } catch { /* ignore */ }
  return '';
}

export class BrowserSession {
  constructor({ base, workspace, cookie, spacesCookie, csrf, profile, chromePath, log, probe = 'smoke' }) {
    this.base = base.replace(/\/+$/, '');
    this.baseUrl = new URL(this.base);
    this.workspace = workspace;
    this.cookie = cookie;
    this.spacesCookie = spacesCookie;
    this.csrf = csrf || '';
    this.profile = profile || '';
    this.chromePath = chromePath;
    this.log = log || (() => {});
    this.probe = probe || 'smoke';
    this.requests = new Map();
    this.responses = [];
    this.extraHeaders = new Map();
    this.proc = null;
    this.ws = null;
    this.seq = 0;
    this.pending = new Map();
    this.tempProfile = '';
    this.origins = new Set([this.baseUrl.origin]);
  }

  async start() {
    const profile = this.profile || (this.tempProfile = mkdtempSync(path.join(tmpdir(), 'tenon-synthetic-')));
    if (this.profile && !existsSync(this.profile)) {
      throw new Error(`Chrome profile not found: ${this.profile}`);
    }
    const env = { ...process.env };
    const libDirs = [
      '/tmp/libs/root/usr/lib/x86_64-linux-gnu',
      '/tmp/chromelibs/usr/lib/x86_64-linux-gnu',
      '/tmp/chlibs/usr/lib/x86_64-linux-gnu',
    ].filter((d) => existsSync(d));
    if (libDirs.length) {
      env.LD_LIBRARY_PATH = [...libDirs, env.LD_LIBRARY_PATH || ''].filter(Boolean).join(':');
    }
    const args = [
      '--headless=new',
      '--no-sandbox',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--remote-debugging-port=0',
      `--user-data-dir=${profile}`,
      'about:blank',
    ];
    this.proc = spawn(this.chromePath, args, { stdio: 'ignore', env });
    const portFile = path.join(profile, 'DevToolsActivePort');
    let port = 0;
    for (let i = 0; i < 150; i += 1) {
      try {
        const lines = readFileSync(portFile, 'utf8').trim().split(/\r?\n/);
        port = Number(lines[0]);
        if (port) break;
      } catch { /* not ready */ }
      if (this.proc.exitCode !== null) throw new Error(`Chrome exited early (code ${this.proc.exitCode})`);
      await sleep(100);
    }
    if (!port) throw new Error('Chrome did not open a DevTools port');
    let target = null;
    for (let i = 0; i < 100; i += 1) {
      try {
        const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
        target = list.find((t) => t.type === 'page');
        if (target) break;
      } catch { /* not ready */ }
      await sleep(100);
    }
    if (!target) throw new Error('Chrome page target not found');
    await this.connect(target.webSocketDebuggerUrl);
    await this.send('Page.enable');
    await this.send('Network.enable');
    await this.send('Runtime.enable');
    await this.applyProbe();
    if (this.cookie) {
      const c = parseCookieEnv(this.cookie, '__Host-tenon_session');
      if (c) {
        const secure = this.base.startsWith('https:');
        const res = await this.send('Network.setCookie', {
          name: c.name,
          value: c.value,
          url: this.base + '/',
          path: '/',
          httpOnly: true,
          secure,
          sameSite: 'Lax',
        });
        if (res && res.success === false) throw new Error('Chrome rejected the session cookie');
      }
    }
    if (this.spacesCookie) {
      const c = parseCookieEnv(this.spacesCookie, '__Host-spaces_session');
      if (c) {
        await this.send('Network.setCookie', {
          name: c.name,
          value: c.value,
          url: DEFAULT_SPACES + '/',
          path: '/',
          httpOnly: true,
          secure: true,
          sameSite: 'Lax',
        }).catch(() => {});
      }
    }
  }

  async applyProbe() {
    if (!this.ws) return;
    await this.send('Network.setExtraHTTPHeaders', {
      headers: { 'X-Tenon-Probe': this.probe },
    });
  }

  async setProbe(label) {
    if (label) this.probe = label;
    await this.applyProbe();
  }

  async connect(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      this.ws.onopen = resolve;
      this.ws.onerror = () => reject(new Error('CDP websocket failed'));
    });
    this.ws.onmessage = (event) => {
      const msg = JSON.parse(event.data);
      if (msg.id) {
        const p = this.pending.get(msg.id);
        if (p) {
          this.pending.delete(msg.id);
          if (msg.error) p.reject(new Error(JSON.stringify(msg.error)));
          else p.resolve(msg.result);
        }
        return;
      }
      this.onEvent(msg);
    };
  }

  send(method, params = {}) {
    const id = ++this.seq;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`CDP timeout: ${method}`));
        }
      }, 30000);
    });
  }

  onEvent(msg) {
    const { method, params } = msg;
    if (method === 'Network.requestWillBeSent') {
      const prev = this.requests.get(params.requestId);
      if (params.redirectResponse) {
        const rr = params.redirectResponse;
        this.recordResponse({
          requestId: params.requestId,
          method: (prev && prev.method) || 'GET',
          url: rr.url,
          status: rr.status,
          headers: rr.headers,
          type: (prev && prev.type) || 'Document',
        });
      }
      this.requests.set(params.requestId, {
        method: params.request.method,
        url: params.request.url,
        type: params.type || '',
      });
    } else if (method === 'Network.responseReceived') {
      const req = this.requests.get(params.requestId) || {};
      this.recordResponse({
        requestId: params.requestId,
        method: req.method || 'GET',
        url: params.response.url || req.url,
        status: params.response.status,
        headers: params.response.headers,
        type: params.type || req.type || '',
      });
    } else if (method === 'Network.responseReceivedExtraInfo') {
      this.extraHeaders.set(params.requestId, params.headers || {});
    }
  }

  recordResponse({ requestId, method, url, status, headers, type }) {
    const lower = {};
    for (const [k, v] of Object.entries(headers || {})) lower[k.toLowerCase()] = v;
    const extra = this.extraHeaders.get(requestId) || {};
    const requestIdHeader = lower['x-request-id'] || extra['x-request-id'] || '';
    try { this.origins.add(new URL(url).origin); } catch { /* ignore */ }
    this.responses.push({
      requestId,
      method: String(method || 'GET').toUpperCase(),
      url,
      path: pathOf(url),
      status: Number(status) || 0,
      headers: lower,
      location: lower.location || '',
      requestIdHeader,
      type,
    });
  }

  relevant(responses) {
    return responses.filter((r) => {
      if (!r || !r.url) return false;
      let origin = '';
      try { origin = new URL(r.url).origin; } catch { return false; }
      if (!this.origins.has(origin)) return false;
      const type = String(r.type || '');
      if (r.method === 'POST') return true;
      return type === 'Document' || type === 'XHR' || type === 'Fetch';
    }).map((r) => ({ ...r, requestId: r.requestIdHeader || r.requestId || '' }));
  }

  async evaluate(expression) {
    const r = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (r && r.exceptionDetails) {
      throw new Error(r.exceptionDetails.text || 'Runtime.evaluate failed');
    }
    return r && r.result ? r.result.value : undefined;
  }

  async waitUntil(expression, timeout = 30000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      try {
        if (await this.evaluate(expression)) return true;
      } catch { /* navigation in progress */ }
      await sleep(120);
    }
    return false;
  }

  async navigate(url, { waitExpr = 'true', timeout = 30000 } = {}) {
    const mark = this.responses.length;
    await this.send('Page.navigate', { url });
    const cond = `(() => { try { return location.href !== 'about:blank' && document.readyState === 'complete' && (${waitExpr}); } catch (e) { return false; } })()`;
    await this.waitUntil(cond, timeout);
    await sleep(200);
    const finalUrl = await this.evaluate('location.href');
    const html = await this.evaluate('document.documentElement.outerHTML');
    const chain = this.relevant(this.responses.slice(mark));
    const final = [...chain].reverse().find((r) => r.type === 'Document' && r.url === finalUrl)
      || [...chain].reverse().find((r) => r.type === 'Document')
      || chain[chain.length - 1]
      || { method: 'GET', url, status: 0, headers: {}, requestId: '' };
    return { chain, final, html, url: finalUrl };
  }

  async submitForm({ pageUrl, formSelector, values, submitSelector, expectPostPath, finalExpr, timeout = 20000 }) {
    const mark = this.responses.length;
    const payload = JSON.stringify(values || {});
    const filled = await this.evaluate(`(() => {
      const form = document.querySelector(${JSON.stringify(formSelector)});
      if (!form) return { ok: false, error: 'form not found' };
      const values = ${payload};
      if (${JSON.stringify(Boolean(this.csrf))} && !form.querySelector('[name="_csrf"]')) {
        const hidden = document.createElement('input');
        hidden.type = 'hidden';
        hidden.name = '_csrf';
        hidden.value = ${JSON.stringify(this.csrf)};
        form.appendChild(hidden);
      }
      for (const [name, value] of Object.entries(values)) {
        const el = form.querySelector('[name="' + name.replace(/"/g, '\\\\"') + '"]');
        if (!el) return { ok: false, error: 'field not found: ' + name };
        if (el.tagName === 'SELECT') {
          el.value = String(value);
          if (el.value !== String(value)) return { ok: false, error: 'option not found: ' + name };
          el.dispatchEvent(new Event('change', { bubbles: true }));
        } else {
          el.value = String(value);
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
        }
      }
      const btn = form.querySelector(${JSON.stringify(submitSelector || 'button[type="submit"], button:not([type])')});
      if (!btn) return { ok: false, error: 'submit button not found' };
      btn.click();
      return { ok: true };
    })()`);
    if (!filled || !filled.ok) {
      throw new SyntheticFailure({
        method: 'POST', path: expectPostPath || '', status: 0, requestId: '',
        detail: `could not fill/submit form: ${(filled && filled.error) || 'unknown error'}`,
      });
    }
    const deadline = Date.now() + timeout;
    let post = null;
    while (Date.now() < deadline) {
      const chain = this.relevant(this.responses.slice(mark));
      post = chain.find((r) => r.method === 'POST' && r.path.split('?')[0].includes(expectPostPath));
      if (post) break;
      await sleep(100);
    }
    if (!post) {
      const chain = this.relevant(this.responses.slice(mark));
      const last = chain[chain.length - 1];
      throw new SyntheticFailure({
        method: 'POST', path: expectPostPath || '', status: 0,
        requestId: (last && last.requestId) || '',
        detail: 'form submission produced no response',
      });
    }
    if (!isHttpErrorStatus(post.status)) {
      const cond = `(() => { try { return document.readyState === 'complete' && (${finalExpr || 'true'}); } catch (e) { return false; } })()`;
      while (Date.now() < deadline) {
        const chain = this.relevant(this.responses.slice(mark));
        const postIndex = chain.findIndex((r) => r.requestId === post.requestId && r.method === 'POST');
        const after = postIndex === -1 ? [] : chain.slice(postIndex + 1);
        if (after.some((r) => r.type === 'Document' && isHttpErrorStatus(r.status))) break;
        try {
          if (await this.evaluate(cond)) break;
        } catch { /* navigating */ }
        await sleep(150);
      }
    }
    await sleep(250);
    const chain = this.relevant(this.responses.slice(mark));
    const finalUrl = await this.evaluate('location.href').catch(() => pageUrl);
    const html = await this.evaluate('document.documentElement.outerHTML').catch(() => '');
    const final = [...chain].reverse().find((r) => r.type === 'Document')
      || chain[chain.length - 1]
      || post;
    return { exchange: post, chain, final, html, url: finalUrl };
  }

  async preflight({ workspace, goal }) {
    const workspaceUrl = `${this.base}/w/${encodeURIComponent(workspace)}`;
    const nav = await this.navigate(workspaceUrl, { waitExpr: 'true' });
    assertChain(nav.chain, 'preflight workspace page');
    const pathName = new URL(nav.url).pathname;
    if (pathName === '/login' || (nav.html.includes('Sign in with Google') && !nav.html.includes(`/w/${workspace}`))) {
      fail(nav.final, 'session is not signed in');
    }
    let goalId = goal || '';
    if (!goalId) {
      const m = /\/w\/[^"'<>]+\/goals\/(goal_[A-Za-z0-9_]+)/.exec(nav.html);
      if (m) goalId = m[1];
    }
    if (!goalId) fail(nav.final, 'no goal link found on the workspace page; pass --goal');
    return {
      workspaceUrl,
      goalId,
      goalUrl: `${this.base}/w/${encodeURIComponent(workspace)}/goals/${encodeURIComponent(goalId)}`,
    };
  }

  async getGoalPage(workspace, goalId) {
    const goalUrl = `${this.base}/w/${encodeURIComponent(workspace)}/goals/${encodeURIComponent(goalId)}`;
    const nav = await this.navigate(goalUrl, {
      waitExpr: "!!document.querySelector('form.add-task-form') || document.body.innerText.includes('Not found')",
      timeout: 20000,
    });
    assertChain(nav.chain, 'goal page');
    if (nav.final.status >= 400) fail(nav.final, 'goal page');
    return { ...nav, goalUrl };
  }

  async addTaskTextOnly({ workspace, goalId, title }) {
    const page = await this.getGoalPage(workspace, goalId);
    return this.submitForm({
      pageUrl: page.url,
      formSelector: 'form.add-task-form[action$="/tasks"]',
      values: { title },
      submitSelector: 'button[type="submit"]',
      expectPostPath: `/goals/${goalId}/tasks`,
      finalExpr: "location.search.includes('flash=task_created')",
    });
  }

  async createSmokeActionItem({ workspace, goalId, title, headline, question }) {
    const page = await this.getGoalPage(workspace, goalId);
    const result = await this.submitForm({
      pageUrl: page.url,
      formSelector: 'form.add-task-form[action$="/tasks"]',
      values: { title, headline, question, kind: 'info' },
      submitSelector: 'button[type="submit"]',
      expectPostPath: `/goals/${goalId}/tasks`,
      finalExpr: "location.search.includes('flash=task_created')",
    });
    const taskId = extractTaskIdFromLocation(result.exchange);
    const actionItemId = findActionItemIdByHeadline(result.html, headline);
    return { ...result, taskId, actionItemId };
  }

  async answerActionItem({ workspace, goalId, actionItemId, answer }) {
    const page = await this.getGoalPage(workspace, goalId);
    return this.submitForm({
      pageUrl: page.url,
      formSelector: `#item-${actionItemId} form.action-form`,
      values: { answer },
      submitSelector: 'button[type="submit"]',
      expectPostPath: `/ui/action-items/${actionItemId}/answer`,
      finalExpr: "location.search.includes('flash=answered_text') || !!document.querySelector('#closed-" + actionItemId + "')",
    });
  }

  async importPublicCrew({ name }) {
    const nav = await this.navigate(`${this.base}/w/public`, {
      waitExpr: "!!document.getElementById('public-crew-import-form') || document.body.innerText.includes('Public crew unavailable') || location.pathname === '/login'",
      timeout: 30000,
    });
    assertChain(nav.chain, 'public crew page');
    if (nav.final.status >= 400) fail(nav.final, 'public crew page');
    const spacesOrigin = new URL(nav.url).origin;
    if (!nav.html.includes('public-crew-import-form')) {
      fail(nav.final, 'public crew import form not found');
    }
    const result = await this.submitForm({
      pageUrl: nav.url,
      formSelector: '#public-crew-import-form',
      values: { target_workspace_id: '', name },
      submitSelector: 'button[type="submit"]',
      expectPostPath: '/w/public/import',
      finalExpr: "location.search.includes('flash=crew_imported') || document.body.innerText.includes('Crew imported')",
      timeout: 30000,
    });
    return { ...result, spacesOrigin };
  }

  async archiveWorkspace({ slug, spacesOrigin }) {
    const nav = await this.navigate(`${spacesOrigin}/w/${encodeURIComponent(slug)}/settings`, {
      waitExpr: "!!document.getElementById('archive-workspace-form')",
      timeout: 20000,
    });
    assertChain(nav.chain, 'workspace settings page');
    if (nav.final.status >= 400) fail(nav.final, 'workspace settings page');
    return this.submitForm({
      pageUrl: nav.url,
      formSelector: '#archive-workspace-form',
      values: { confirm_slug: slug },
      submitSelector: 'button[type="submit"]',
      expectPostPath: `/w/${slug}/archive`,
      finalExpr: "location.search.includes('flash=archived')",
    });
  }

  async close() {
    try { if (this.ws) this.ws.close(); } catch { /* ignore */ }
    try { if (this.proc && this.proc.exitCode === null) this.proc.kill('SIGKILL'); } catch { /* ignore */ }
    if (this.tempProfile) {
      try { rmSync(this.tempProfile, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }
}

// --- case orchestration ----------------------------------------------------

function requireRedirect(result, { status = 303, pathname, query, detail }) {
  assertExchangeStatus(result.exchange, status, detail);
  const { loc, url, query: q } = parseLocationQuery(result.exchange);
  if (!loc || !url) fail(result.exchange, detail || 'redirect had no Location');
  if (pathname && url.pathname !== pathname) {
    fail(result.exchange, `${detail || 'redirect'}: expected path ${pathname}, got ${url.pathname}`);
  }
  for (const [k, v] of Object.entries(query || {})) {
    if (q.get(k) !== v) {
      fail(result.exchange, `${detail || 'redirect'}: expected ${k}=${v}, got ${q.get(k) || '(missing)'}`);
    }
  }
  assertChain(result.chain, detail);
  assertFinalPage(result, detail);
  return { url, query: q };
}

async function cleanupTasks({ taskIds, apiUrl, apiKey, log }) {
  if (!taskIds.length) return;
  if (!apiUrl || !apiKey) {
    log(`WARN cleanup: TENON_API_KEY/TENON_API_URL not set; smoke tasks left: ${taskIds.join(', ')}`);
    return;
  }
  for (const id of taskIds) {
    try {
      const res = await fetch(`${apiUrl.replace(/\/+$/, '')}/api/tasks/${encodeURIComponent(id)}/transition`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${apiKey}`,
          'content-type': 'application/json',
          [PROBE_HEADER]: PROBE_LABELS.cleanup,
        },
        body: JSON.stringify({
          state: 'dropped',
          reason: 'synthetic-forms cleanup',
          actor: 'synthetic-forms',
        }),
      });
      if (res.ok) {
        log(`cleanup: dropped task ${id}`);
      } else if (res.status === 409) {
        log(`cleanup: task ${id} already terminal (${res.status})`);
      } else {
        log(`WARN cleanup: task ${id} transition -> ${res.status}`);
      }
    } catch (err) {
      log(`WARN cleanup: task ${id} failed: ${err.message}`);
    }
  }
}

export async function runSynthetic({
  session, workspace, goal, dryRun = false, keep = false,
  apiUrl = '', apiKey = '', log = () => {},
}) {
  await session.setProbe?.(PROBE_LABELS.preflight);
  const pre = await session.preflight({ workspace, goal });
  if (dryRun) {
    log(`DRY RUN base=${session.base} workspace=${workspace} goal=${pre.goalId}`);
    log('Would submit:');
    log(`  (a) POST /w/${workspace}/goals/${pre.goalId}/tasks — multipart with empty attachments file part`);
    log(`  (b) POST /w/${workspace}/goals/${pre.goalId}/tasks (blocked item) + POST /w/${workspace}/ui/action-items/<id>/answer`);
    log('  (c) GET /w/public -> POST /w/public/import — create workspace');
    log('No form was submitted.');
    return { ok: true, dryRun: true, goalId: pre.goalId, cases: [] };
  }

  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
  const cases = [];
  const taskIds = [];
  let importedSlug = '';
  let spacesOrigin = '';

  // (a) text-only add task
  try {
    await session.setProbe?.(PROBE_LABELS.addTask);
    const title = `synthetic add-task ${stamp}`;
    const result = await session.addTaskTextOnly({ workspace, goalId: pre.goalId, title });
    const immediateTaskId = Number(result.exchange && result.exchange.status) === 303
      ? extractTaskIdFromLocation(result.exchange)
      : '';
    if (immediateTaskId && !taskIds.includes(immediateTaskId)) taskIds.push(immediateTaskId);
    const { query } = requireRedirect(result, {
      status: 303,
      pathname: `/w/${workspace}/goals/${pre.goalId}`,
      query: { flash: 'task_created' },
      detail: 'case a add-task text-only',
    });
    const taskId = query.get('task') || '';
    if (!taskId) fail(result.exchange, 'case a: redirect did not include a task id');
    if (!taskExistsInHtml(result.html, taskId)) {
      fail(result.exchange, `case a: task ${taskId} not rendered on the goal page`);
    }
    if (!taskIds.includes(taskId)) taskIds.push(taskId);
    cases.push({ name: 'a add-task text-only', ok: true, taskId, status: result.exchange.status });
    log(`PASS a add-task text-only: 303 -> ${result.url} (task ${taskId})`);
  } catch (err) {
    const failure = err instanceof SyntheticFailure ? err.failure : { method: 'POST', path: '', status: 0, requestId: '', detail: err.message };
    cases.push({ name: 'a add-task text-only', ok: false, failure });
    log(`FAIL a add-task text-only: ${formatFailure(failure)}`);
  }

  // (b) smoke action item + answer
  try {
    await session.setProbe?.(PROBE_LABELS.answerActionItem);
    const title = `synthetic action-item ${stamp}`;
    const headline = `Synthetic answer smoke ${stamp}`;
    const question = 'Synthetic smoke question — safe to answer.';
    const answer = `Synthetic answer ${stamp}`;
    const created = await session.createSmokeActionItem({
      workspace, goalId: pre.goalId, title, headline, question,
    });
    const immediateTaskId = Number(created.exchange && created.exchange.status) === 303
      ? extractTaskIdFromLocation(created.exchange)
      : '';
    const earlyTaskId = immediateTaskId || created.taskId || '';
    if (earlyTaskId && !taskIds.includes(earlyTaskId)) taskIds.push(earlyTaskId);
    const createdRedirect = requireRedirect(created, {
      status: 303,
      pathname: `/w/${workspace}/goals/${pre.goalId}`,
      query: { flash: 'task_created' },
      detail: 'case b create smoke action item',
    });
    const taskId = createdRedirect.query.get('task') || created.taskId || '';
    if (taskId && !taskIds.includes(taskId)) taskIds.push(taskId);
    if (!taskId) fail(created.exchange, 'case b: no task id returned');
    if (!taskExistsInHtml(created.html, taskId)) {
      fail(created.exchange, `case b: task ${taskId} not rendered on the goal page`);
    }
    if (!created.actionItemId) {
      fail(created.exchange, 'case b: smoke action item not found on the goal page');
    }
    const answered = await session.answerActionItem({
      workspace, goalId: pre.goalId, actionItemId: created.actionItemId, answer,
    });
    requireRedirect(answered, {
      status: 303,
      pathname: `/w/${workspace}/goals/${pre.goalId}`,
      query: { flash: 'answered_text', item: created.actionItemId },
      detail: 'case b answer action item',
    });
    if (!answerRecordedInHtml(answered.html, created.actionItemId, answer)) {
      fail(answered.exchange, `case b: answer for ${created.actionItemId} not recorded on the goal page`);
    }
    cases.push({
      name: 'b answer action item', ok: true,
      taskId, actionItemId: created.actionItemId, status: answered.exchange.status,
    });
    log(`PASS b answer action item: 303 -> ${answered.url} (item ${created.actionItemId})`);
  } catch (err) {
    const failure = err instanceof SyntheticFailure ? err.failure : { method: 'POST', path: '', status: 0, requestId: '', detail: err.message };
    cases.push({ name: 'b answer action item', ok: false, failure });
    log(`FAIL b answer action item: ${formatFailure(failure)}`);
  }

  // (c) one-click public-crew import
  try {
    await session.setProbe?.(PROBE_LABELS.publicCrewImport);
    const name = `Synthetic crew ${stamp}`;
    const result = await session.importPublicCrew({ name });
    spacesOrigin = result.spacesOrigin || '';
    if (Number(result.exchange && result.exchange.status) === 303) {
      importedSlug = extractSlugFromLocation(result.exchange) || importedSlug;
    }
    const { url } = requireRedirect(result, {
      status: 303,
      query: { flash: 'crew_imported' },
      detail: 'case c import public crew',
    });
    const slug = extractSlugFromLocation(result.exchange);
    if (!slug) fail(result.exchange, 'case c: redirect did not include a workspace slug');
    importedSlug = slug;
    if (!/^\/w\/[^/]+\/?$/.test(url.pathname)) {
      fail(result.exchange, `case c: unexpected redirect path ${url.pathname}`);
    }
    if (result.final.status >= 400) fail(result.final, 'case c: workspace page');
    if (!result.html.includes('Crew imported')) {
      fail(result.exchange, 'case c: workspace page did not show the import confirmation');
    }
    cases.push({ name: 'c public-crew import', ok: true, slug, status: result.exchange.status });
    log(`PASS c public-crew import: 303 -> ${result.url} (workspace ${slug})`);
  } catch (err) {
    const failure = err instanceof SyntheticFailure ? err.failure : { method: 'POST', path: '', status: 0, requestId: '', detail: err.message };
    cases.push({ name: 'c public-crew import', ok: false, failure });
    log(`FAIL c public-crew import: ${formatFailure(failure)}`);
  }

  // Cleanup smoke objects (best effort; warnings do not hide the form verdict).
  if (!keep) {
    if (importedSlug && spacesOrigin) {
      try {
        await session.setProbe?.(PROBE_LABELS.cleanup);
        const archived = await session.archiveWorkspace({ slug: importedSlug, spacesOrigin });
        assertExchangeStatus(archived.exchange, 303, 'cleanup archive workspace');
        assertChain(archived.chain, 'cleanup archive workspace');
        log(`cleanup: archived workspace ${importedSlug}`);
      } catch (err) {
        log(`WARN cleanup: could not archive workspace ${importedSlug}: ${err.message}`);
      }
    }
    await cleanupTasks({ taskIds, apiUrl, apiKey, log });
  } else if (taskIds.length) {
    log(`cleanup skipped (--keep); smoke tasks: ${taskIds.join(', ')}`);
  }

  const failed = cases.filter((c) => !c.ok);
  return { ok: failed.length === 0, goalId: pre.goalId, cases, taskIds, importedSlug };
}

// --- CLI -------------------------------------------------------------------

function usage() {
  return `Usage: node scripts/synthetic-forms.mjs [options]

  --base <url>        Tasks base URL (default ${DEFAULT_BASE}, env TENON_BASE_URL)
  --workspace <slug>  Dedicated smoke workspace (required; env
                      TENON_SYNTHETIC_WORKSPACE, fallback TENON_WORKSPACE).
                      Refuses main/jess unless --allow-nonsmoke is passed.
  --goal <id>         Goal id to use (default: first goal link on the workspace page)
  --allow-nonsmoke    Permit running in main or jess (not recommended)
  --dry-run           Print the plan after read-only preflight; submit nothing
  --http              Force the HTTP transport (browser-faithful multipart body)
  --browser           Require the headless Chrome/CDP transport
  --profile <dir>     Signed-in Chrome profile directory (default: none)
  --chrome <path>     Chrome/Chromium binary (default: auto-detect)
  --spaces <url>      Spaces base URL for the import case (default ${DEFAULT_SPACES})
  --api-url <url>     Tenon API base for smoke-task cleanup (env TENON_API_URL)
  --api-key <key>     Tenon API key for smoke-task cleanup (env TENON_API_KEY)
  --keep              Keep smoke objects instead of cleaning them up
  --json              Print the result as JSON
  --help              Show this help

Env: TENON_SESSION_COOKIE, TENON_CSRF_TOKEN, TENON_CHROME_PROFILE,
     TENON_SYNTHETIC_WORKSPACE, TENON_WORKSPACE, TENON_API_KEY, TENON_API_URL,
     TENON_SPACES_SESSION_COOKIE`;
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (err) {
    console.error(`synthetic-forms: ${err.message}`);
    return 2;
  }
  if (args.help) {
    console.log(usage());
    return 0;
  }
  const base = (args.base || env.TENON_BASE_URL || DEFAULT_BASE).replace(/\/+$/, '');
  const workspace = args.workspace || env.TENON_SYNTHETIC_WORKSPACE || env.TENON_WORKSPACE || '';
  if (!workspace) {
    console.error('synthetic-forms: --workspace (or TENON_SYNTHETIC_WORKSPACE) is required; '
      + 'pass a dedicated smoke workspace slug (e.g. --workspace smoke)');
    return 2;
  }
  if (!args.allowNonsmoke && (workspace === 'main' || workspace === 'jess')) {
    console.error(`synthetic-forms: refusing to run in workspace "${workspace}"; `
      + 'use a dedicated smoke workspace, or pass --allow-nonsmoke to override');
    return 2;
  }
  const spacesUrl = (args.spaces || env.TENON_SPACES_URL || DEFAULT_SPACES).replace(/\/+$/, '');
  const cookie = env.TENON_SESSION_COOKIE || '';
  const spacesCookie = env.TENON_SPACES_SESSION_COOKIE || '';
  const csrf = env.TENON_CSRF_TOKEN || '';
  const profile = args.profile || env.TENON_CHROME_PROFILE || '';
  const apiUrl = args.apiUrl || env.TENON_API_URL || '';
  const apiKey = args.apiKey || env.TENON_API_KEY || '';
  const log = args.json ? () => {} : (line) => console.log(line);

  if (args.dryRun && !cookie && !profile) {
    console.log(`DRY RUN base=${base} workspace=${workspace}`);
    console.log('No session configured (TENON_SESSION_COOKIE or --profile); real run needs one.');
    console.log('Would submit: (a) add-task text-only, (b) answer action item, (c) public-crew import.');
    return 0;
  }
  if (!cookie && !profile) {
    console.error('synthetic-forms: TENON_SESSION_COOKIE (or --profile) is required');
    return 2;
  }

  let mode = args.http ? 'http' : 'browser';
  let chromePath = args.chrome || env.TENON_CHROME_PATH || '';
  if (mode === 'browser' && !chromePath) chromePath = findChrome();
  if (mode === 'browser' && !chromePath) {
    if (args.browser) {
      console.error('synthetic-forms: no Chrome/Chromium found; set CHROME_PATH or drop --browser');
      return 2;
    }
    console.error('synthetic-forms: no Chrome found; falling back to HTTP transport (browser-faithful multipart)');
    mode = 'http';
  }

  let session;
  if (mode === 'browser') {
    session = new BrowserSession({
      base, workspace, cookie, spacesCookie, csrf,
      profile, chromePath, log,
    });
  } else {
    session = new HttpSession({
      base, cookie, spacesCookie, csrf, spacesUrl, log,
    });
  }

  try {
    if (mode === 'browser') await session.start();
    const result = await runSynthetic({
      session, workspace, goal: args.goal || '', dryRun: Boolean(args.dryRun),
      keep: Boolean(args.keep), apiUrl, apiKey, log,
    });
    if (args.json) {
      console.log(JSON.stringify({ ...result, mode }, null, 2));
    }
    return result.ok ? 0 : 1;
  } catch (err) {
    if (err instanceof SyntheticFailure) {
      console.error(`FAIL ${formatFailure(err.failure)}`);
      return 1;
    }
    console.error(`synthetic-forms: ${err.message}`);
    return 2;
  } finally {
    try { await session.close(); } catch { /* ignore */ }
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  main().then((code) => { process.exitCode = code; });
}
