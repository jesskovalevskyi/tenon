#!/usr/bin/env node
// Changelog writer for deploys that do not go through scripts/release.mjs.
//
//   node scripts/changelog.mjs add --product spaces --headline "..." --bullet "..." [--bullet "..."]
//   node scripts/changelog.mjs retag --id YYYY-MM-DD-<sha> --product flows
//   node scripts/changelog.mjs backfill [--dry-run]
//
// Both commands POST to the public Tenon API (TENON_API_BASE, default
// https://api.tenon.page) with the dedicated writer key from
// TENON_CHANGELOG_KEY. Validation is the server's schema (lib/changelog.mjs);
// add validates locally first for a fast, readable error.
//
// backfill carries the 28 approved entries from spec v1 §4 (2026-12-22 ->
// 2026-12-29) with published:true. Re-running it is safe: the API is
// idempotent on id (201 new, 200 identical content, 409 different content).

import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { CHANGELOG_PRODUCTS, validateChangelogEntry } from '../lib/changelog.mjs';

export const BACKFILL_ENTRIES = [
  {
    id: '2026-12-22-937a6b0',
    date: '2026-12-22',
    product: 'tasks',
    headline: 'Anyone can sign up with a Google account',
    bullets: [
      'Sign in with any Google account and get a personal workspace automatically.',
      'No invite is needed to start using Tenon.',
    ],
    link: null,
    sha: '937a6b0',
    published: true,
  },
  {
    id: '2026-12-22-dd74425',
    date: '2026-12-22',
    product: 'landing',
    headline: 'New public landing page and SEO metadata',
    bullets: [
      'Visit tenon.page to see what Tenon does and sign in.',
      'Pages now share proper titles, link previews and a sitemap.',
    ],
    link: null,
    sha: 'dd74425',
    published: true,
  },
  {
    id: '2026-12-22-c153205',
    date: '2026-12-22',
    product: 'landing',
    headline: 'Privacy and terms pages published',
    bullets: [
      'Read the privacy policy at tenon.page/privacy and the terms at tenon.page/terms.',
    ],
    link: null,
    sha: 'c153205',
    published: true,
  },
  {
    id: '2026-12-23-1a00f08',
    date: '2026-12-23',
    product: 'tasks',
    headline: 'Export your workspace data',
    bullets: [
      'Download a JSON export of your workspace from the Export link in the header.',
      'Exports are available to signed-in workspace members only.',
    ],
    link: null,
    sha: '1a00f08',
    published: true,
  },
  {
    id: '2026-12-23-74e50f4',
    date: '2026-12-23',
    product: 'tasks',
    headline: 'New header and tab layout',
    bullets: [
      'A redesigned header and tabs put goals, tasks, work log and next work within reach.',
    ],
    link: null,
    sha: '74e50f4',
    published: true,
  },
  {
    id: '2026-12-23-80692c7',
    date: '2026-12-23',
    product: 'landing',
    headline: 'Cookie consent and analytics',
    bullets: [
      'Choose which cookies you allow from the consent banner on every page.',
      'Your choice is remembered and analytics only runs when you allow it.',
    ],
    link: null,
    sha: '80692c7',
    published: true,
  },
  {
    id: '2026-12-24-42f0b2e',
    date: '2026-12-24',
    product: 'landing',
    headline: 'Signup page and connect-your-agent first run',
    bullets: [
      'Create a workspace from the new signup page.',
      'A first-run guide shows you how to connect your agent.',
    ],
    link: null,
    sha: '42f0b2e',
    published: true,
  },
  {
    id: '2026-12-24-9b08022',
    date: '2026-12-24',
    product: 'tasks',
    headline: 'Comment on "I did it" answers',
    bullets: [
      'Add an optional comment when you answer "I did it" so the owner sees what you did.',
    ],
    link: null,
    sha: '9b08022',
    published: true,
  },
  {
    id: '2026-12-24-c5e0027',
    date: '2026-12-24',
    product: 'tasks',
    headline: 'Create an action item in one call',
    bullets: [
      'Create an action item with a single POST to /api/action-items.',
      'Action items without a goal land in a Misc goal instead of getting lost.',
    ],
    link: null,
    sha: 'c5e0027',
    published: true,
  },
  {
    id: '2026-12-24-a9a8712',
    date: '2026-12-24',
    product: 'context',
    headline: 'Edit context from MCP with consent',
    bullets: [
      'Agents can now edit your context through MCP after you approve the change.',
      'A consent screen appears before anything is written.',
    ],
    link: null,
    sha: 'a9a8712',
    published: true,
  },
  {
    id: '2026-12-24-4762021',
    date: '2026-12-24',
    product: 'crew',
    headline: 'Tenon Crew landing page and interest form',
    bullets: [
      'Visit the Tenon Crew landing page to see the crew product.',
      'Use the interest form to tell us you want early access.',
    ],
    link: null,
    sha: '4762021',
    published: true,
  },
  {
    id: '2026-12-25-162b47f',
    date: '2026-12-25',
    product: 'tasks',
    headline: 'Reply and send back action items',
    bullets: [
      'Reply to an action item and send it back with your answer instead of only marking it done.',
    ],
    link: null,
    sha: '162b47f',
    published: true,
  },
  {
    id: '2026-12-25-fbaf801',
    date: '2026-12-25',
    product: 'tasks',
    headline: 'Image attachments on action items',
    bullets: [
      'Attach images to action items and see previews inline.',
      'Each action item accepts up to 20 MB of images.',
    ],
    link: null,
    sha: 'fbaf801',
    published: true,
  },
  {
    id: '2026-12-25-e944a27',
    date: '2026-12-25',
    product: 'tasks',
    headline: 'Mobile overflow fix and clickable URLs',
    bullets: [
      'Cards no longer overflow on narrow screens.',
      'Links in task and action-item text are now clickable.',
    ],
    link: null,
    sha: 'e944a27',
    published: true,
  },
  {
    id: '2026-12-26-04e8e17',
    date: '2026-12-26',
    product: 'tasks',
    headline: 'Invite sharing and auto-claim',
    bullets: [
      'Share an invite link with a teammate so they can join your workspace.',
      'Pending invites are claimed automatically when you sign in.',
    ],
    link: null,
    sha: '04e8e17',
    published: true,
  },
  {
    id: '2026-12-27-4f29f20',
    date: '2026-12-27',
    product: 'tasks',
    headline: 'MCP endpoint at `/mcp`',
    bullets: [
      'Connect an agent to Tenon through the MCP endpoint at /mcp.',
      'The endpoint uses the same API keys and workspace scoping as the rest of the API.',
    ],
    link: null,
    sha: '4f29f20',
    published: true,
  },
  {
    id: '2026-12-27-a00274b',
    date: '2026-12-27',
    product: 'crew',
    headline: 'Workforce M1: MCP, lifecycle, sync reports, webhooks',
    bullets: [
      'Connect an agent to Tenon Crew over OAuth 2.1 MCP.',
      'See a sync report and receive webhooks when crew data changes.',
    ],
    link: null,
    sha: 'a00274b',
    published: true,
  },
  {
    id: '2026-12-27-a801164',
    date: '2026-12-27',
    product: 'crew',
    headline: 'Workspace keys and audit',
    bullets: [
      'Create and revoke workspace keys for Crew from the Keys page.',
      'Key use is recorded in the workspace audit log.',
    ],
    link: null,
    sha: 'a801164',
    published: true,
  },
  {
    id: '2026-12-27-f180199',
    date: '2026-12-27',
    product: 'crew',
    headline: 'Public org sharing and public MCP',
    bullets: [
      'Publish an org so anyone can view its teams and roles without signing in.',
      'Agents can read public orgs through the unauthenticated public MCP endpoint.',
    ],
    link: null,
    sha: 'f180199',
    published: true,
  },
  {
    id: '2026-12-27-717bad9',
    date: '2026-12-27',
    product: 'landing',
    headline: '`www` redirects to apex',
    bullets: [
      'Visiting www.tenon.page now redirects to tenon.page, so there is one canonical address.',
    ],
    link: null,
    sha: '717bad9',
    published: true,
  },
  {
    id: '2026-12-28-0769939',
    date: '2026-12-28',
    product: 'tasks',
    headline: 'Priorities on goals and tasks',
    bullets: [
      'Set high, medium or low priority on goals and tasks.',
      'Lists sort by priority first, then by due date.',
    ],
    link: null,
    sha: '0769939',
    published: true,
  },
  {
    id: '2026-12-28-94ed009',
    date: '2026-12-28',
    product: 'spaces',
    headline: 'Spaces M0 and new goal form',
    bullets: [
      'Create a goal from the new goal form with outcome, owner and target date.',
      'Spaces is now available alongside Tasks.',
    ],
    link: null,
    sha: '94ed009',
    published: true,
  },
  {
    id: '2026-12-28-e3606b0',
    date: '2026-12-28',
    product: 'crew',
    headline: 'Org graph',
    bullets: [
      'See your crew as an org chart with teams, roles and reporting lines.',
      'The graph adapts to desktop and mobile screens.',
    ],
    link: null,
    sha: 'e3606b0',
    published: true,
  },
  {
    id: '2026-12-29-079ab04',
    date: '2026-12-29',
    product: 'spaces',
    headline: 'Spaces M0.6: export, purge, reauth, key freeze',
    bullets: [
      'Export or purge a Space from the workspace settings.',
      'Reauthenticate before sensitive actions and freeze keys during a purge.',
    ],
    link: null,
    sha: '079ab04',
    published: true,
  },
  {
    id: '2026-12-29-b7476c9',
    date: '2026-12-29',
    product: 'crew',
    headline: 'Public crew: preview and one-click import',
    bullets: [
      'Preview the public Tenon Crew and import it into your workspace in one click.',
      'Imported crew arrives as teams, roles and agents you can edit.',
    ],
    link: null,
    sha: 'b7476c9',
    published: true,
  },
  {
    id: '2026-12-29-d83aede',
    date: '2026-12-29',
    product: 'tasks',
    headline: 'Goal state controls and edit form',
    bullets: [
      'Mark a goal done, dropped, paused or resumed from the goal page.',
      'Edit title, outcome, target date, owner and next steps in place.',
    ],
    link: null,
    sha: 'd83aede',
    published: true,
  },
  {
    id: '2026-12-29-2c081a8',
    date: '2026-12-29',
    product: 'landing',
    headline: 'New landing page (v2) and apex cutover',
    bullets: [
      'A new tenon.page landing page explains Tasks, Crew and how to import the public crew.',
      'tenon.page now serves the landing page directly at the apex.',
    ],
    link: null,
    sha: '2c081a8',
    published: true,
  },
  {
    id: '2026-12-29-eb2c82c',
    date: '2026-12-29',
    product: 'tasks',
    headline: 'Task queue moves to `tasks.tenon.page`',
    bullets: [
      'Your task queue now lives at tasks.tenon.page.',
      'Existing links and sign-in keep working through the new address.',
    ],
    link: null,
    sha: 'eb2c82c',
    published: true,
  },
];

const VALUE_FLAGS = new Set([
  'product', 'headline', 'bullet', 'link', 'sha', 'date', 'id',
  'api-base', 'timeout-ms', 'key',
]);
const BOOLEAN_FLAGS = new Set(['draft', 'dry-run', 'json', 'help']);

export function parseCliArgs(argv) {
  const command = argv[0];
  const out = { command, bullets: [] };
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) throw new Error(`unexpected argument: ${a}`);
    const eq = a.indexOf('=');
    const rawKey = eq === -1 ? a.slice(2) : a.slice(2, eq);
    const inline = eq === -1 ? undefined : a.slice(eq + 1);
    if (rawKey === 'bullet') {
      const v = inline === undefined ? argv[++i] : inline;
      if (v === undefined || v === '') throw new Error('--bullet needs a value');
      out.bullets.push(v);
      continue;
    }
    if (BOOLEAN_FLAGS.has(rawKey)) {
      if (inline !== undefined) throw new Error(`--${rawKey} does not take a value`);
      out[rawKey.replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = true;
    } else if (VALUE_FLAGS.has(rawKey)) {
      const v = inline === undefined ? argv[++i] : inline;
      if (v === undefined || v === '') throw new Error(`--${rawKey} needs a value`);
      out[rawKey.replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = v;
    } else {
      throw new Error(`unknown option: --${rawKey}`);
    }
  }
  return out;
}

function gitShortSha(cwd = process.cwd()) {
  try {
    return execFileSync('git', ['rev-parse', '--short=7', 'HEAD'], { cwd, encoding: 'utf8' }).trim();
  } catch {
    return '';
  }
}

export function buildAddEntry(opts, { cwd = process.cwd(), today = new Date().toISOString().slice(0, 10) } = {}) {
  const date = opts.date || today;
  const sha = opts.sha || gitShortSha(cwd);
  const id = opts.id || (sha ? `${date}-${sha}` : '');
  return {
    id,
    date,
    product: opts.product || '',
    headline: opts.headline || '',
    bullets: opts.bullets || [],
    link: opts.link || null,
    sha: sha || null,
    published: opts.draft ? false : true,
  };
}

export async function postEntry({ apiBase, key, entry, timeoutMs = 10000, fetchImpl = globalThis.fetch }) {
  const base = String(apiBase || '').replace(/\/+$/, '');
  if (!base) return { ok: false, error: 'no API base configured' };
  if (!key) return { ok: false, error: 'TENON_CHANGELOG_KEY is not set' };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`${base}/api/changelog`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify(entry),
      signal: controller.signal,
    });
    const text = await res.text();
    let body = null;
    try { body = JSON.parse(text); } catch { /* non-JSON error body */ }
    return {
      ok: res.status === 201 || res.status === 200,
      status: res.status,
      deduped: res.status === 200,
      body,
      error: res.status === 201 || res.status === 200
        ? null
        : (body && body.error ? body.error : text.slice(0, 200)),
    };
  } catch (err) {
    const aborted = Boolean(err && (err.name === 'AbortError' || controller.signal.aborted));
    return {
      ok: false,
      status: 0,
      error: aborted ? `timed out after ${timeoutMs}ms` : (err && err.message ? err.message : String(err)),
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function postRetag({ apiBase, key, id, product, timeoutMs = 10000, fetchImpl = globalThis.fetch }) {
  const base = String(apiBase || '').replace(/\/+$/, '');
  if (!base) return { ok: false, error: 'no API base configured' };
  if (!key) return { ok: false, error: 'TENON_CHANGELOG_KEY is not set' };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`${base}/api/changelog/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify({ product }),
      signal: controller.signal,
    });
    const text = await res.text();
    let body = null;
    try { body = JSON.parse(text); } catch { /* non-JSON error body */ }
    return {
      ok: res.status === 200,
      status: res.status,
      changed: Boolean(body && body.changed),
      deduped: Boolean(body && body.deduped),
      body,
      error: res.status === 200
        ? null
        : (body && body.error ? body.error : text.slice(0, 200)),
    };
  } catch (err) {
    const aborted = Boolean(err && (err.name === 'AbortError' || controller.signal.aborted));
    return {
      ok: false,
      status: 0,
      error: aborted ? `timed out after ${timeoutMs}ms` : (err && err.message ? err.message : String(err)),
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function runCli(argv, deps = {}) {
  const env = deps.env || process.env;
  const log = deps.log || console.log;
  const error = deps.error || console.error;
  const fetchImpl = deps.fetchImpl || globalThis.fetch;
  const apiBase = deps.apiBase || env.TENON_API_BASE || 'https://api.tenon.page';
  const key = deps.key || env.TENON_CHANGELOG_KEY || '';
  const timeoutMs = deps.timeoutMs || 10000;

  let opts;
  try {
    opts = parseCliArgs(argv);
  } catch (err) {
    error(`error: ${err.message}`);
    return 1;
  }
  if (opts.help || !opts.command) {
    log('usage: node scripts/changelog.mjs add --product <tasks|flows|crew|spaces|context|landing> --headline "..." --bullet "..." [--bullet "..."] [--link URL] [--sha SHA] [--date YYYY-MM-DD] [--draft]');
    log('       node scripts/changelog.mjs retag --id YYYY-MM-DD-<sha> --product <tasks|flows|crew|spaces|context|landing>');
    log('       node scripts/changelog.mjs backfill [--dry-run]');
    return opts.help ? 0 : 1;
  }

  if (opts.command === 'add') {
    const entry = buildAddEntry(opts, { cwd: deps.cwd || process.cwd(), today: deps.today });
    const check = validateChangelogEntry(entry);
    if (!check.ok) {
      error(`invalid entry: ${check.errors.join('; ')}`);
      return 1;
    }
    if (opts.dryRun) {
      log(JSON.stringify(check.entry, null, 2));
      return 0;
    }
    const result = await postEntry({ apiBase, key, entry: check.entry, timeoutMs, fetchImpl });
    if (!result.ok) {
      error(`changelog add failed (${result.status || 'network'}): ${result.error}`);
      return 1;
    }
    log(`changelog ${result.deduped ? 'already present' : 'created'}: ${entry.id} (HTTP ${result.status})`);
    return 0;
  }

  if (opts.command === 'retag') {
    if (!opts.id || !opts.product) {
      error('error: retag needs --id and --product');
      return 1;
    }
    if (!CHANGELOG_PRODUCTS.includes(opts.product)) {
      error(`invalid product: ${opts.product} (allowed: ${CHANGELOG_PRODUCTS.join(', ')})`);
      return 1;
    }
    if (opts.dryRun) {
      log(JSON.stringify({ id: opts.id, product: opts.product }, null, 2));
      return 0;
    }
    const result = await postRetag({
      apiBase, key, id: opts.id, product: opts.product, timeoutMs, fetchImpl,
    });
    if (!result.ok) {
      error(`changelog retag failed (${result.status || 'network'}): ${result.error}`);
      return 1;
    }
    log(`changelog ${result.changed ? 'retagged' : 'already ' + opts.product}: ${opts.id} (HTTP ${result.status})`);
    return 0;
  }

  if (opts.command === 'backfill') {
    if (opts.dryRun) {
      log(JSON.stringify(BACKFILL_ENTRIES, null, 2));
      return 0;
    }
    let created = 0;
    let deduped = 0;
    let failed = 0;
    for (const entry of BACKFILL_ENTRIES) {
      const result = await postEntry({ apiBase, key, entry, timeoutMs, fetchImpl });
      if (result.ok) {
        if (result.deduped) deduped += 1; else created += 1;
        log(`${result.deduped ? 'ok (exists)' : 'created'}: ${entry.id}`);
      } else {
        failed += 1;
        error(`FAILED ${entry.id} (${result.status || 'network'}): ${result.error}`);
      }
    }
    log(`backfill: ${created} created, ${deduped} already present, ${failed} failed (of ${BACKFILL_ENTRIES.length})`);
    return failed === 0 ? 0 : 1;
  }

  error(`error: unknown command "${opts.command}" (use add, retag or backfill)`);
  return 1;
}

const invokedDirectly = process.argv[1]
  && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (invokedDirectly) {
  runCli(process.argv.slice(2)).then((code) => process.exit(code)).catch((err) => {
    console.error(`error: ${err.message}`);
    process.exit(1);
  });
}
