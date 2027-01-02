#!/usr/bin/env node
// Tasks service — joint agent/human task list.
// Node 24, built-in node:sqlite. Auth-off SQLite mode needs no npm dependencies;
// Firestore mode loads @google-cloud/firestore lazily and TENON_AUTH=google loads
// openid-client lazily (both require `npm ci`).
// Env: PORT (default 8080), TASKS_DB (default /data/tasks.sqlite),
//      TENON_STORE=sqlite|firestore (default sqlite), TENON_FIRESTORE_PROJECT,
//      TENON_FIRESTORE_DATABASE (default (default)),
//      TENON_DEFAULT_WORKSPACE (default ws_default),
//      TENON_AUTH=off|google, TENON_GOOGLE_CLIENT_ID, TENON_GOOGLE_CLIENT_SECRET,
//      TENON_SESSION_SECRET, TENON_PUBLIC_URL, TENON_ALLOWED_EMAILS,
//      TENON_OIDC_ISSUER (default https://accounts.google.com),
//      TENON_SURFACE=all|api|ui (default all), TENON_DEV_INSECURE=1 (auth-off local
//      development only; required whenever TENON_AUTH != google).

import http from 'node:http';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { createSqliteStore } from './lib/store-sqlite.mjs';
import { createFirestoreStore } from './lib/store-firestore.mjs';
import {
  startRequestLog,
  setRequestErrorCode,
  setRequestWorkspace,
  defaultErrorCode,
} from './lib/request-log.mjs';
import {
  MAX_ATTACHMENTS,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENT_TOTAL_BYTES,
  ATTACHMENT_BODY_LIMIT,
  ATTACHMENT_ALT_MAX,
  attachmentAlt,
  attachmentObjectPath,
  newAttachmentId,
  validateAttachmentFiles,
  resolveAttachmentStorage,
} from './lib/attachments.mjs';
import {
  clampActiveUserDays,
  validateActivityBatch,
} from './lib/activity-events.mjs';
import {
  SESSION_COOKIE,
  SHARED_SESSION_COOKIE,
  SHARED_COOKIE_DOMAIN,
  SESSION_TTL_MS,
  SESSION_TOUCH_MS,
  API_KEY_TOUCH_MS,
  randomToken,
  hashSessionId,
  buildSessionCookieValue,
  parseCookieHeader,
  verifySessionCookieValue,
  sessionCookieHeader,
  clearSessionCookieHeader,
  generateCsrfToken,
  csrfMatches,
  generateApiKey,
  hashApiKey,
  parseBearerToken,
  safeEqual,
  validateRedirectTo,
  safeHostedReturnPath,
  clientIp,
  TokenBucketLimiter,
  OIDC_COOKIE,
  oidcCookieHeader,
  clearOidcCookieHeader,
  emailFingerprint,
} from './lib/auth.mjs';
import {
  createOidcProvider,
  newPkce,
  newOidcState,
  newOidcNonce,
} from './lib/oidc.mjs';
import {
  signSpacesServiceToken,
  signTenonToSpacesServiceToken,
  safeSpacesReturnPath,
  verifySpacesToTenonToken,
} from './lib/spaces-sso.mjs';
import { MCP_TOOLS, MCP_WRITE_TOOLS, serveMcpRequest } from './lib/mcp.mjs';
import {
  createInviteEmailer,
  deliverInviteEmail,
  isInviteEmailEnabled,
} from './lib/invite-email.mjs';
import {
  createChangelogService,
  createMemoryChangelogStore,
  changelogEtag,
} from './lib/changelog.mjs';
import { createFirestoreChangelogStore } from './lib/changelog-firestore.mjs';
import {
  pullForwardRunOut,
  briefLineForRun,
  activeAgentsFrom,
  PULL_FORWARD_GOAL_CARD_FIELDS,
  isModeGoalCardEditable,
} from './lib/pull-forward.mjs';
import {
  handleListFlows,
  handleGetFlow,
  handleCreateFlow,
  handlePatchFlow,
  handleArchiveFlow,
  handleListFlowExecutions,
  handleGetFlowExecution,
  handleRegisterFlowSchedule,
  handlePatchFlowSchedule,
  handleDeleteFlowSchedule,
  handlePutFlowExecution,
  handleCreateFlowRequest,
  handleImportFlow,
} from './lib/flows.mjs';
import { publicFlowPayload } from './lib/flows-core.mjs';
import {
  isStandingGoal,
  standingFields,
  standingBadgeHtml,
  standingStatusLineHtml,
  standingHistoryHtml,
  standingCheckErrorHtml,
  standingBrokenFixHtml,
  standingChecksFromGoal,
  checksFromGoalEvents,
  compareStandingGoals,
} from './lib/standing-goals-ui.mjs';
import {
  FLOWS_CSS,
  PUBLIC_FLOWS_CSS,
  FLOWS_UI_JS,
  FLOWS_RUN_JS,
  renderFlowsListBody,
  renderNewFlowBody,
  renderFlowEditorBody,
  renderFlowRunsBody,
  renderRunDetailBody,
  renderPublicFlowBody,
  renderImportDialogHtml,
  validateFlow,
  validateScheduleInput,
  requestStateText,
} from './lib/flows-ui.mjs';
import {
  flowsAdapter,
  flowsAgentsFor,
  flowsFormErrors,
} from './lib/flows-ui-server.mjs';
import { PRODUCT_MENU, productMenuLinksHtml } from './lib/products.mjs';
import {
  SERVICE_VERSION,
  STATES,
  GOAL_STATES,
  ACTION_ITEM_KINDS,
  PRIORITIES,
  PRIORITY_RANK,
  DEFAULT_PRIORITY,
  TRANSITIONS,
  TERMINAL_STATES,
  IN_PROGRESS_STATE_SET,
  HttpError,
  normalizeOption,
  normalizeOptions,
  itemKindOf,
  findOption,
  nowIso,
  newId,
  sha256Hex,
  parseJson,
  jsonText,
  hasEvidence,
  toIso,
  requiredString,
  optionalString,
  optionalNextSteps,
  optionalContextRef,
  optionalArray,
  optionalNumber,
  optionalDate,
  optionalPriority,
  parseGoalKind,
  parseMetricBindingCreate,
  parseMetricBindingPatch,
  requiredGoalCondition,
  requiredCadenceDays,
  parseCheckResult,
  parseCheckEvidence,
  parseCheckNote,
  parseCheckCheckedAt,
  parseCheckError,
  priorityOf,
  optionalParentId,
  nonNegativeInt,
  goalOut,
  goalEventOut,
  taskOut,
  subtasksRollup,
  subtasksRollupsForTasks,
  actionItemOut,
  eventOut,
  heartbeatOut,
  esc,
  linkify,
  fmtTime,
  conditionText,
  normalizeWorkspaceRename,
  inviteIsExpired,
  WORKSPACE_NAME_MAX,
  WORKSPACE_SLUG_MAX,
} from './lib/core.mjs';
import { resolveGoalResult, resultStaleLevel } from './lib/result.mjs';
import {
  PF_SWITCH_LABEL,
  PF_BLAST_RADIUS,
  PF_DISABLE_CONFIRM,
  PF_GOAL_TITLE,
  PF_GOAL_OUTCOME,
  PF_SCAN_TIME,
  isModeGoal,
  isLockedGoal,
  isSystemTask,
  movedList,
  startedEarlyCount,
  lastScanText,
  pinnedSummary,
  runTriggerLabel,
  formatRunWhen,
  runSummaryLabel,
  pulledForwardEventLabel,
  formatDurationCompact,
  formatPercent,
  computeMetrics,
  goalReportsForRuns,
} from './lib/pull-forward-ui.mjs';
import {
  WORK_LOG_CADENCES,
  KPI_DIRECTIONS,
  defaultReportSchedule,
  validateScheduleInput as validateReportScheduleInput,
  normalizeKpiRow,
  parseKpiNumber,
  parseKpiDirection,
  parseKpiAsOf,
  parseKpiSource,
  lastCompletedPeriod,
  nextSendAt,
  lastSendSlotBefore,
  buildWorkLogDataPack,
  renderWorkLog,
  normalizeReportRunRow,
  validateReportNarrative,
  buildFallbackNarrative,
  buildChatReportMessages,
  REPORT_RETRY_WINDOW_MS,
  validateCadence,
  validateTimezone,
} from './lib/work-log.mjs';

const PORT = Number(process.env.PORT || 8080);
const DB_PATH = process.env.TASKS_DB || '/data/tasks.sqlite';
const STALE_ENV = Number(process.env.TASKS_STALE_MINUTES);
const STALE_AFTER_MINUTES = Number.isFinite(STALE_ENV) && STALE_ENV > 0 ? STALE_ENV : 30;
const DEFAULT_WORKSPACE = process.env.TENON_DEFAULT_WORKSPACE || 'ws_default';
const STORE_KIND = String(process.env.TENON_STORE || 'sqlite').toLowerCase();
if (!['sqlite', 'firestore'].includes(STORE_KIND)) {
  throw new Error(`TENON_STORE must be sqlite or firestore (got ${STORE_KIND})`);
}
const AUTH_MODE = String(process.env.TENON_AUTH || 'off').toLowerCase();
if (!['off', 'google'].includes(AUTH_MODE)) {
  throw new Error(`TENON_AUTH must be off or google (got ${AUTH_MODE})`);
}
const AUTH_ON = AUTH_MODE === 'google';
const SURFACE = String(process.env.TENON_SURFACE || 'all').toLowerCase();
if (!['all', 'api', 'ui'].includes(SURFACE)) {
  throw new Error(`TENON_SURFACE must be all, api, or ui (got ${SURFACE})`);
}

// Fail closed: hosted indicators must never run with auth disabled. Auth-off is a
// local development mode only and requires TENON_DEV_INSECURE=1 explicitly.
const HOSTED_INDICATORS = [];
if (process.env.K_SERVICE !== undefined) HOSTED_INDICATORS.push('K_SERVICE');
if (process.env.TENON_SURFACE !== undefined) HOSTED_INDICATORS.push('TENON_SURFACE');
if (String(process.env.NODE_ENV || '').toLowerCase() === 'production') HOSTED_INDICATORS.push('NODE_ENV=production');
const DEV_INSECURE = process.env.TENON_DEV_INSECURE === '1';
// Test-only hooks (deterministic `now`, `simulate_error`, caller-supplied check-in ids).
// Disabled in production / hosted indicators even if the env var is set.
const TEST_HOOKS = process.env.TENON_TEST_HOOKS === '1' && HOSTED_INDICATORS.length === 0;
function isLoopbackHost(host) {
  return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
}
if (!AUTH_ON) {
  if (HOSTED_INDICATORS.length) {
    throw new Error(
      `TENON_AUTH=${AUTH_MODE} is refused when hosted indicators are present (${HOSTED_INDICATORS.join(', ')}); set TENON_AUTH=google`
    );
  }
  if (!DEV_INSECURE) {
    throw new Error('TENON_AUTH=off requires TENON_DEV_INSECURE=1 (local development only)');
  }
}
// Auth-off defaults to loopback. Firestore auth-off is strictly loopback-only; SQLite
// auth-off may opt into a non-loopback bind explicitly (needed for Docker port publishing).
const HOST = process.env.HOST || (AUTH_ON ? '0.0.0.0' : '127.0.0.1');
if (!AUTH_ON && STORE_KIND === 'firestore' && !isLoopbackHost(HOST)) {
  throw new Error(
    `TENON_STORE=firestore with TENON_AUTH=${AUTH_MODE} requires a loopback HOST (127.0.0.1 or ::1); got ${HOST}`
  );
}
const PUBLIC_URL = process.env.TENON_PUBLIC_URL ? String(process.env.TENON_PUBLIC_URL).replace(/\/+$/, '') : null;
const AGENT_DOC_MD = fs.readFileSync(new URL('./docs/agents.md', import.meta.url), 'utf8');
const SKILL_MD = fs.readFileSync(new URL('./skills/tenon/SKILL.md', import.meta.url), 'utf8');
const PRIVACY_MD = fs.readFileSync(new URL('./docs/privacy.md', import.meta.url), 'utf8');
const TERMS_MD = fs.readFileSync(new URL('./docs/terms.md', import.meta.url), 'utf8');
const SUPPORT_MD = fs.readFileSync(new URL('./docs/support.md', import.meta.url), 'utf8');
// Brand assets: hand-written SVGs plus generated ICO/PNG, served from memory.
const ASSET_FAVICON_SVG = fs.readFileSync(new URL('./assets/favicon.svg', import.meta.url));
const ASSET_FAVICON_ICO = fs.readFileSync(new URL('./assets/favicon.ico', import.meta.url));
const ASSET_APPLE_TOUCH_ICON = fs.readFileSync(new URL('./assets/apple-touch-icon.png', import.meta.url));
const ASSET_LOGO_SVG = fs.readFileSync(new URL('./assets/logo.svg', import.meta.url));
const ASSET_TENON_LOOP = fs.readFileSync(new URL('./assets/tenon-loop.svg', import.meta.url));
const FAVICON_LINKS = `<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="icon" href="/favicon.ico" sizes="any">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<meta name="theme-color" content="#0F172A">`;
const PUBLIC_ASSETS = Object.assign(Object.create(null), {
  'favicon.svg': { body: ASSET_FAVICON_SVG, type: 'image/svg+xml; charset=utf-8' },
  'favicon.ico': { body: ASSET_FAVICON_ICO, type: 'image/x-icon' },
  'apple-touch-icon.png': { body: ASSET_APPLE_TOUCH_ICON, type: 'image/png' },
  'logo.svg': { body: ASSET_LOGO_SVG, type: 'image/svg+xml; charset=utf-8' },
  'tenon-loop.svg': { body: ASSET_TENON_LOOP, type: 'image/svg+xml; charset=utf-8' },
});
const FEEDBACK_URL = 'https://github.com/tenoncrew/tenon/issues';
const REPO_URL = 'https://github.com/tenoncrew/tenon';
// Slava 2026-12-31: a task always needs an owner; a task owned by an agent is never
// "Unassigned". When no owner is given, the creating agent (or this default) owns it.
const DEFAULT_OWNER_AGENT = (process.env.TENON_DEFAULT_AGENT || 'jess').trim() || 'jess';
const TENON_URL = 'https://tenon.page';
const CONTEXT4_URL = 'https://context4.tenon.page';
const CREW_URL = 'https://crew.tenon.page';
const SPACES_URL = (process.env.SPACES_PUBLIC_URL || 'https://spaces.tenon.page').replace(/\/+$/, '');
const FLOWS_HOST = 'flows.tenon.page';
const FLOWS_URL = `https://${FLOWS_HOST}`;
const SPACES_SSO_KEY = process.env.SPACES_SSO_KEY || null;
// Cutover flag for the members/invites pages (Spaces M0.3). Off keeps tenon.page's
// legacy pages and writes; on redirects GET/HEAD to Spaces and freezes the tenon
// write paths with 409 so Spaces is the single writer.
const SPACES_MEMBERS_MODE = String(process.env.TENON_SPACES_MEMBERS || 'off').toLowerCase();
if (!['on', 'off'].includes(SPACES_MEMBERS_MODE)) {
  throw new Error(`TENON_SPACES_MEMBERS must be on or off (got ${SPACES_MEMBERS_MODE})`);
}
const SPACES_MEMBERS_ON = SPACES_MEMBERS_MODE === 'on';
const TENON_CREW_URL = 'https://tenoncrew.com';
const ENTERPRISE_EMAIL = 'viacheslav@kovalevskyi.com';
const SERVICE_FOOTER_LINKS = `<a href="${TENON_CREW_URL}">Built by Tenon Crew</a>
    <a href="mailto:${ENTERPRISE_EMAIL}">Enterprise: ${ENTERPRISE_EMAIL}</a>`;
// Canonical/OG/sitemap/robots URLs follow TENON_PUBLIC_URL so staging does not
// advertise the production origin. Default remains the public production site.
const SITE_URL = PUBLIC_URL || 'https://tenon.page';
const INVITE_EMAIL_ENABLED = isInviteEmailEnabled();
const inviteEmailer = createInviteEmailer();
const SITEMAP_LASTMOD = '2026-12-27';
const SEO_DESCRIPTIONS = {
  landing: 'Your AI agents keep their work in Tenon. When one needs a decision, it files one action item with the question, options and deadline — you answer from one queue.',
  signup: 'Sign in with Google to create a free Tenon workspace for you and your agents.',
  login: 'Sign in to Tenon with Google to open your workspace and see everything blocked on you.',
  privacy: 'How Tenon collects, uses, and protects your data: account details, workspace content, cookies, and your privacy choices.',
  terms: 'The terms governing use of Tenon at tenon.page and the Tenon API, including accounts, acceptable use, and liability.',
  agents: 'Onboarding guide for autonomous agents using Tenon: API keys, the working loop, action items, heartbeats, and rate limits.',
  support: 'Get help with Tenon: contact us, get an API key, delete a workspace, and answers to common questions.',
};
const GOOGLE_CLIENT_ID = process.env.TENON_GOOGLE_CLIENT_ID || null;
const GOOGLE_CLIENT_SECRET = process.env.TENON_GOOGLE_CLIENT_SECRET || null;
const SESSION_SECRET = process.env.TENON_SESSION_SECRET || null;
const OIDC_ISSUER = process.env.TENON_OIDC_ISSUER || 'https://accounts.google.com';
const ALLOWED_EMAILS = process.env.TENON_ALLOWED_EMAILS
  ? new Set(String(process.env.TENON_ALLOWED_EMAILS).split(',').map((e) => e.trim().toLowerCase()).filter(Boolean))
  : null;
if (AUTH_ON && SURFACE !== 'api') {
  // The bearer-only API surface needs no OIDC client credentials or session secret;
  // the UI (and combined) surface still fails fast when any are missing.
  const missing = [];
  if (!GOOGLE_CLIENT_ID) missing.push('TENON_GOOGLE_CLIENT_ID');
  if (!GOOGLE_CLIENT_SECRET) missing.push('TENON_GOOGLE_CLIENT_SECRET');
  if (!SESSION_SECRET) missing.push('TENON_SESSION_SECRET');
  if (!PUBLIC_URL) missing.push('TENON_PUBLIC_URL');
  if (missing.length) {
    throw new Error(`TENON_AUTH=google requires ${missing.join(', ')}`);
  }
}

const ATTACHMENT_STORAGE = resolveAttachmentStorage({ storeKind: STORE_KIND, dbPath: DB_PATH });
const store = STORE_KIND === 'firestore'
  ? await createFirestoreStore({
      projectId: process.env.TENON_FIRESTORE_PROJECT || null,
      workspaceId: DEFAULT_WORKSPACE,
      staleAfterMinutes: STALE_AFTER_MINUTES,
      attachmentStorage: ATTACHMENT_STORAGE,
    })
  : createSqliteStore({
      dbPath: DB_PATH,
      staleAfterMinutes: STALE_AFTER_MINUTES,
      attachmentStorage: ATTACHMENT_STORAGE,
    });

await store.init();
await store.ensureMiscGoals();
// Public changelog store: Firestore in hosted/Firestore mode, in-memory for
// local sqlite runs. Writes are gated by TENON_CHANGELOG_KEY in the route.
const CHANGELOG_FIRESTORE_PROJECT = process.env.TENON_FIRESTORE_PROJECT || '';
const changelogStore = STORE_KIND === 'firestore' && CHANGELOG_FIRESTORE_PROJECT
  ? createFirestoreChangelogStore({ projectId: CHANGELOG_FIRESTORE_PROJECT })
  : createMemoryChangelogStore();
const changelogService = createChangelogService({ store: changelogStore });
await changelogService.init();
const db = store.kind === 'sqlite' ? store.db : null;
const runMigrations = store.kind === 'sqlite' ? store.runMigrations : () => {};

function requestOrigin(req) {
  const host = req.headers.host || 'localhost';
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() || 'http';
  return `${proto}://${host}`;
}

async function resolveRequestWorkspace(req) {
  const rawHeader = req.headers['x-tenon-workspace'];
  const ref = typeof rawHeader === 'string' && rawHeader.trim() ? rawHeader.trim() : DEFAULT_WORKSPACE;
  const workspace = await store.resolveWorkspace(ref);
  if (!workspace) throw new HttpError(404, 'Workspace not found');
  return { ws: store.forWorkspace(workspace.id), workspace };
}

async function nextStepsFields(ws, row) {
  const explicit = typeof row.next_steps === 'string' ? row.next_steps.trim() : '';
  if (explicit) {
    return { next_steps_effective: explicit, next_steps_source: 'explicit' };
  }
  const derived = await ws.derivedNextSteps(row.id);
  if (derived) {
    return { next_steps_effective: derived, next_steps_source: 'derived' };
  }
  return { next_steps_effective: null, next_steps_source: 'none' };
}

// ---------------------------------------------------------------------------
// Task owner / action-item assignee resolution and read-time decoration
// ---------------------------------------------------------------------------

function hasOwn(obj, key) {
  return obj !== null && obj !== undefined
    && Object.prototype.hasOwnProperty.call(obj, key);
}

function roleLower(role) {
  if (role === null || role === undefined) return null;
  const text = String(role).trim().toLowerCase();
  return text || null;
}

function memberRoleOrDefault(role) {
  return roleLower(role) || 'member';
}

function ctxKind(ctx) {
  return ctx && typeof ctx.kind === 'string' ? ctx.kind : 'self-hosted';
}

function isSessionCtx(ctx) {
  return ctxKind(ctx) === 'session' && typeof ctx.viewerId === 'string' && ctx.viewerId.length > 0;
}

function isPrivilegedSession(ctx) {
  return isSessionCtx(ctx) && ['owner', 'admin'].includes(roleLower(ctx.memberRole));
}

function makeUserResolver(ws) {
  let dirPromise = null;
  const userCache = new Map();
  const refCache = new Map();

  async function dir() {
    if (!dirPromise) {
      dirPromise = (async () => {
        if (!AUTH_ON) return new Map();
        const rows = await store.listMembers(ws.workspaceId);
        const map = new Map();
        for (const row of rows || []) {
          if (row && row.user_id) map.set(row.user_id, row);
        }
        return map;
      })();
    }
    return dirPromise;
  }

  async function profile(userId) {
    if (!userId) return null;
    if (!userCache.has(userId)) {
      userCache.set(userId, Promise.resolve(store.getUser(userId)).catch(() => null));
    }
    return userCache.get(userId);
  }

  async function ref(userId) {
    if (!userId) return null;
    if (refCache.has(userId)) return refCache.get(userId);
    const promise = (async () => {
      const [directory, user] = await Promise.all([dir(), profile(userId)]);
      const member = directory.get(userId) || null;
      return {
        user_id: userId,
        email: user && user.email ? user.email : null,
        name: user && user.name !== undefined ? user.name : null,
        role: member ? roleLower(member.role) : null,
        member: Boolean(member),
      };
    })();
    refCache.set(userId, promise);
    return promise;
  }

  async function decorateTask(task) {
    if (!task) return task;
    return { ...task, owner_user: await ref(task.owner_user_id ?? null) };
  }

  async function decorateItem(item) {
    if (!item) return item;
    return { ...item, assignee_user: await ref(item.assignee_user_id ?? null) };
  }

  return { dir, profile, ref, decorateTask, decorateItem };
}

async function decorateTasks(resolver, tasks) {
  return Promise.all((tasks || []).map((task) => resolver.decorateTask(task)));
}

async function decorateItems(resolver, items) {
  return Promise.all((items || []).map((item) => resolver.decorateItem(item)));
}

async function resolvePrincipalWrite(ws, body, {
  idKey, emailKey, codes, resolver,
}) {
  const hasId = hasOwn(body, idKey);
  const hasEmail = hasOwn(body, emailKey);
  if (!hasId && !hasEmail) return { provided: false, value: null };
  for (const [key, present] of [[idKey, hasId], [emailKey, hasEmail]]) {
    if (!present) continue;
    const value = body[key];
    if (value !== null && typeof value !== 'string') {
      throw new HttpError(400, `${key} must be a string or null`, undefined, codes.invalid);
    }
  }
  if (!AUTH_ON) {
    const nonNull = (hasId && body[idKey] !== null) || (hasEmail && body[emailKey] !== null);
    if (nonNull) {
      throw new HttpError(
        400,
        'Owner and assignee writes require hosted auth',
        undefined,
        'owner_requires_hosted'
      );
    }
    return { provided: true, value: null, explicitNull: true };
  }
  const dir = await resolver.dir();
  let emailResolvedId = null;
  if (hasEmail && body[emailKey] !== null) {
    const user = await store.getUserByEmail(body[emailKey]);
    if (!user || !dir.has(user.id)) {
      throw new HttpError(400, `${emailKey} does not resolve to a current member`, undefined, codes.notMember);
    }
    emailResolvedId = user.id;
  }
  if (hasId && hasEmail) {
    const idVal = body[idKey];
    const emailVal = body[emailKey];
    if ((idVal === null) !== (emailVal === null)) {
      throw new HttpError(400, `${idKey} and ${emailKey} disagree`, undefined, codes.conflict);
    }
    if (idVal === null && emailVal === null) {
      return { provided: true, value: null, explicitNull: true };
    }
    if (!dir.has(idVal)) {
      throw new HttpError(400, `${idKey} is not a current member`, undefined, codes.notMember);
    }
    if (emailResolvedId !== idVal) {
      throw new HttpError(400, `${idKey} and ${emailKey} disagree`, undefined, codes.conflict);
    }
    return { provided: true, value: idVal };
  }
  if (hasId) {
    const idVal = body[idKey];
    if (idVal === null) return { provided: true, value: null, explicitNull: true };
    if (!dir.has(idVal)) {
      throw new HttpError(400, `${idKey} is not a current member`, undefined, codes.notMember);
    }
    return { provided: true, value: idVal };
  }
  if (body[emailKey] === null) return { provided: true, value: null, explicitNull: true };
  return { provided: true, value: emailResolvedId };
}

const OWNER_CODES = {
  notMember: 'owner_not_member',
  conflict: 'owner_conflict',
  invalid: 'invalid_owner',
};

const ASSIGNEE_CODES = {
  notMember: 'assignee_not_member',
  conflict: 'assignee_conflict',
  invalid: 'invalid_assignee',
};

async function resolveOwnerWrite(ws, body, ctx, resolver, { create = false } = {}) {
  const resolved = await resolvePrincipalWrite(ws, body, {
    idKey: 'owner_user_id',
    emailKey: 'owner_email',
    codes: OWNER_CODES,
    resolver,
  });
  if (resolved.provided) return resolved;
  if (!create) return { provided: false, value: null };
  if (!AUTH_ON) return { provided: false, value: null };
  if (isSessionCtx(ctx)) return { provided: false, value: ctx.viewerId };
  if (ctxKind(ctx) === 'key' || ctxKind(ctx) === 'mcp') {
    const dir = await resolver.dir();
    if (dir.size === 1) return { provided: false, value: [...dir.keys()][0] };
  }
  return { provided: false, value: null };
}

async function resolveAssigneeWrite(ws, body, ctx, resolver, {
  create = false, task = null, required = false,
} = {}) {
  const resolved = await resolvePrincipalWrite(ws, body, {
    idKey: 'assignee_user_id',
    emailKey: 'assignee_email',
    codes: ASSIGNEE_CODES,
    resolver,
  });
  if (resolved.provided) return resolved;
  if (required) {
    throw new HttpError(
      400,
      'assignee_user_id or assignee_email is required',
      undefined,
      'assignee_required'
    );
  }
  if (!create) return { provided: false, value: null };
  if (!AUTH_ON) return { provided: false, value: null };
  const dir = await resolver.dir();
  const taskOwner = task && task.owner_user_id ? task.owner_user_id : null;
  if (taskOwner && dir.has(taskOwner)) return { provided: false, value: taskOwner };
  const owners = [...dir.values()].filter((member) => roleLower(member.role) === 'owner');
  if (owners.length === 1) return { provided: false, value: owners[0].user_id };
  return { provided: false, value: null };
}

function parseMineParam(url) {
  if (!url) return false;
  const raw = url.searchParams.get('mine');
  if (raw === null) return false;
  if (raw === '1') return true;
  if (raw === '0') return false;
  throw new HttpError(400, 'mine must be 1 or 0', undefined, 'invalid_filter');
}

function viewerIdOf(ctx) {
  return isSessionCtx(ctx) ? ctx.viewerId : null;
}

function workspaceOwnerIdFrom(workspace) {
  if (!workspace) return null;
  if (typeof workspace.owner_user_id === 'string' && workspace.owner_user_id) {
    return workspace.owner_user_id;
  }
  if (Array.isArray(workspace.owner_user_ids) && workspace.owner_user_ids[0]) {
    return workspace.owner_user_ids[0];
  }
  if (typeof workspace.owner_user_ids === 'string' && workspace.owner_user_ids.trim()) {
    try {
      const parsed = JSON.parse(workspace.owner_user_ids);
      if (Array.isArray(parsed) && parsed[0]) return parsed[0];
    } catch { /* ignore */ }
  }
  return null;
}

function activityActorFromCtx(ctx) {
  if (!ctx) return null;
  if (isSessionCtx(ctx)) return ctx.viewerId;
  const kind = ctxKind(ctx);
  if (kind === 'key' || kind === 'mcp') {
    return typeof ctx.workspaceOwnerUserId === 'string' && ctx.workspaceOwnerUserId
      ? ctx.workspaceOwnerUserId
      : null;
  }
  return null;
}

// Best-effort Tenon activity emitter: never fails the mutation that triggered it.
async function emitTenonActivity(ws, ctx, action) {
  try {
    const userId = activityActorFromCtx(ctx);
    if (!userId) return;
    const ts = nowIso();
    await store.recordActivityEvent({
      user_id: userId,
      workspace_id: ws.workspaceId || null,
      product: 'tenon',
      action,
      ts,
      day: ts.slice(0, 10),
    });
  } catch (err) {
    console.error('[activity] emit failed:', err && err.message ? err.message : String(err));
  }
}

async function filterTasksOnYou(ws, rows, viewerId) {
  const out = [];
  for (const row of rows || []) {
    if (TERMINAL_STATES.has(row.state)) continue;
    if ((row.owner_user_id ?? null) === viewerId) {
      out.push(row);
      continue;
    }
    const items = await ws.listActionItemsByTask(row.id);
    if (items.some((item) => (
      (item.status === 'open' || item.status === 'deferred')
      && (item.assignee_user_id ?? null) === viewerId
    ))) out.push(row);
  }
  return out;
}

// A task owned by an agent (owner_agent) is never unowned. System tasks (pull-forward
// scan etc.) are owned by the default agent even if the stored row predates that rule.
function effectiveOwnerAgent(task) {
  const agent = task && task.owner_agent ? String(task.owner_agent).trim() : '';
  if (agent) return agent;
  return task && (task.system_key || task.locked) ? DEFAULT_OWNER_AGENT : null;
}

// The creating agent owns a task created without an owner. Hosted API keys and plain
// 'api' callers fall back to the default agent; a self-hosted created_by name is used.
const AGENT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
function defaultOwnerAgentFor(createdBy) {
  const cb = String(createdBy || '').trim();
  if (cb && cb !== 'api' && !cb.includes('@')
      && !cb.startsWith('key:') && !cb.startsWith('user:') && !cb.startsWith('system:')
      && AGENT_NAME_RE.test(cb)) {
    return cb;
  }
  return DEFAULT_OWNER_AGENT;
}

function taskIsUnowned(row, dir) {
  if (effectiveOwnerAgent(row)) return false;
  const owner = row.owner_user_id ?? null;
  return owner === null || !dir.has(owner);
}

function filterTasksUnowned(rows, dir) {
  return (rows || []).filter((row) => (
    !TERMINAL_STATES.has(row.state) && taskIsUnowned(row, dir)
  ));
}

function itemIsUnassigned(item, dir) {
  // The queue row carries the task's owner_agent; an agent-owned task is not unassigned.
  if (item && item.owner_agent && String(item.owner_agent).trim()) return false;
  const assignee = item.assignee_user_id ?? null;
  return assignee === null || !dir.has(assignee);
}

function countTasksUnowned(tasks, dir) {
  let count = 0;
  for (const task of tasks || []) {
    if (TERMINAL_STATES.has(task.state)) continue;
    if (taskIsUnowned(task, dir)) count += 1;
  }
  return count;
}

async function goalWithRollup(ws, row, resolver = null) {
  const userResolver = resolver || makeUserResolver(ws);
  const dir = await userResolver.dir();
  const tasks = await ws.listTasksByGoal(row.id);
  const counts = { ...(await ws.goalCounts(row.id)), tasks_unowned: countTasksUnowned(tasks, dir) };
  const blocked = await decorateItems(userResolver, await ws.goalBlockedItems(row.id));
  return {
    ...goalOut(row),
    ...(await nextStepsFields(ws, row)),
    counts,
    blocked,
  };
}

// Result block logging (handoff §5.3): result_missing once per goal per hour; a warning
// when a goal is reached but metric_reached_at is still null.
const resultMissingLogged = new Map();
const resultReachedNoDateLogged = new Map();
function logOncePerHour(map, goalId, label, nowMs = Date.now()) {
  const last = map.get(goalId);
  if (last && nowMs - last < 60 * 60 * 1000) return;
  map.set(goalId, nowMs);
  if (map.size > 1000) {
    for (const [key, ts] of map) {
      if (nowMs - ts >= 60 * 60 * 1000) map.delete(key);
    }
  }
  console.warn(`[${label}] goal=${goalId}`);
}

async function resolveGoalResultView(ws, goal, workspace = null) {
  let resolvedWorkspace = workspace;
  if (!resolvedWorkspace && typeof ws.getWorkspace === 'function') {
    try { resolvedWorkspace = await ws.getWorkspace(); } catch { resolvedWorkspace = null; }
  }
  const result = await resolveGoalResult(ws, goal, { workspace: resolvedWorkspace });
  if (!result) {
    // Only log when the goal is bound but the metric is empty.
    if (goal && goal.metric_key && goal.metric_label && goal.metric_target) {
      logOncePerHour(resultMissingLogged, goal.id, 'result_missing');
    }
    return null;
  }
  if (result.state === 'reached' && !result.reached_at) {
    logOncePerHour(resultReachedNoDateLogged, goal.id, 'result_reached_no_date');
  }
  return result;
}

async function requireGoalExists(ws, goalId) {
  if (goalId === null || goalId === undefined || goalId === '') return null;
  if (typeof goalId !== 'string') throw new HttpError(400, 'goal_id must be a string');
  if (!(await ws.getGoalRow(goalId))) throw new HttpError(400, `Unknown goal_id: ${goalId}`);
  return goalId;
}

const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function fmtDay(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return esc(iso);
  return `${MONTHS_SHORT[d.getUTCMonth()]} ${d.getUTCDate()}`;
}

function fmtHumanTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return esc(iso);
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `${MONTHS_SHORT[d.getUTCMonth()]} ${d.getUTCDate()} ${hh}:${mm} UTC`;
}

function fmtAgeCompact(seconds) {
  const s = Math.max(0, Math.floor(seconds));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 ? `${h}h ${m % 60}m` : `${h}h`;
  const d = Math.floor(h / 24);
  return h % 24 ? `${d}d ${h % 24}h` : `${d}d`;
}

function fmtRelDuration(ms) {
  const abs = Math.abs(ms);
  if (abs < 60_000) return `${Math.max(1, Math.round(abs / 1000))}s`;
  const m = Math.floor(abs / 60_000);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h`;
  const d = Math.floor(h / 24);
  return `${d}d`;
}

function progressLine(counts, label = '') {
  return `Progress${label}: ${counts.tasks_done}/${counts.tasks_total} tasks done · ${counts.tasks_in_progress} in progress (${counts.blocked_on_owner} blocked on owner) · ${counts.tasks_dropped} dropped`;
}

function livenessHtml(task, hb) {
  if (!task.last_checked_at) {
    return task.state === 'scheduled' ? ' · <span class="meta">not started</span>' : '';
  }
  const checkedMs = Date.parse(task.last_checked_at);
  if (Number.isNaN(checkedMs)) {
    return task.state === 'scheduled' ? ' · <span class="meta">not started</span>' : '';
  }
  const ageMs = Math.max(0, Date.now() - checkedMs);
  if (ageMs <= 15 * 60 * 1000 && !hb.stale) {
    return ' · <span class="live-badge">Working now</span>';
  }
  return ` · <span class="meta">last checked ${fmtAgeCompact(ageMs / 1000)} ago</span>`;
}

function taskMetaLineHtml(task, inlineItem, hb) {
  const metaAgent = effectiveOwnerAgent(task);
  const parts = AUTH_ON && task.owner_user
    ? [ownerChipHtml(task.owner_user, metaAgent), agentChipHtml(metaAgent)]
    : [agentChipHtml(metaAgent)];
  if (task.state === 'scheduled') {
    if (task.next_check_at) {
      const diff = Date.parse(task.next_check_at) - Date.now();
      if (Number.isFinite(diff) && diff >= 0) {
        parts.push(`starts in ${fmtRelDuration(diff)} (${fmtHumanTime(task.next_check_at)})`);
      } else {
        parts.push(`<span class="overdue">start overdue ${fmtRelDuration(diff)}</span>`);
      }
    } else {
      parts.push('<span class="overdue">start not scheduled</span>');
    }
    if (task.needs_by) parts.push(`due ${fmtDay(task.needs_by)}`);
  } else if (task.state === 'blocked_on_owner') {
    if (inlineItem) {
      const by = inlineItem.needs_by ? ` (by ${fmtDay(inlineItem.needs_by)})` : '';
      parts.push(`waiting on owner: ${esc(inlineItem.headline)}${by}`);
    } else {
      parts.push('waiting on owner');
      if (task.needs_by) parts.push(`due ${fmtDay(task.needs_by)}`);
    }
  } else if (task.state === 'waiting_on_condition') {
    const cond = conditionText(task.condition);
    parts.push(`waiting on: ${esc(cond || 'condition')}`);
    if (task.next_check_at) parts.push(`check ${fmtDay(task.next_check_at)}`);
    if (task.needs_by) parts.push(`due ${fmtDay(task.needs_by)}`);
  }
  return `<div class="meta">${parts.join(' · ')}${livenessHtml(task, hb)}</div>`;
}

function personLabel(user) {
  if (!user) return '';
  return user.name || user.email || user.user_id || '';
}

function ownerChipHtml(user, agent = null) {
  if (!AUTH_ON) return '';
  if (!user) {
    const agentName = agent ? String(agent).trim() : '';
    if (agentName) return `<span class="chip owner-chip">Owner: ${esc(agentName)} (agent)</span>`;
    return '<span class="chip owner-chip owner-unassigned">Unassigned</span>';
  }
  if (user.member === false) {
    const label = user.email || user.name || user.user_id || 'former member';
    return `<span class="chip owner-chip owner-former">Former member${user.email ? ` (${esc(user.email)})` : ` (${esc(label)})`}</span>`;
  }
  return `<span class="chip owner-chip">Owner: ${esc(personLabel(user))}</span>`;
}

function needsOwnerFlagHtml(task) {
  if (!AUTH_ON || !task || !task.owner_user || task.owner_user.member !== false) return '';
  if (TERMINAL_STATES.has(task.state)) return '';
  return ' <span class="badge needs-owner">Needs owner</span>';
}

function agentChipHtml(agent) {
  return agent
    ? `<span class="chip agent-chip">Agent: ${esc(agent)}</span>`
    : '<span class="chip agent-chip agent-unassigned">Agent: unassigned</span>';
}

function ownerAgentChipsHtml(task) {
  const agent = effectiveOwnerAgent(task);
  if (!AUTH_ON) return agentChipHtml(agent);
  if (task.owner_user) {
    const parts = [ownerChipHtml(task.owner_user, agent)];
    const flag = needsOwnerFlagHtml(task);
    if (flag) parts.push(flag);
    parts.push(agentChipHtml(agent));
    return parts.join(' · ');
  }
  // Agent-owned: the Agent chip is the owner. Never render "Unassigned" here.
  if (agent) return agentChipHtml(agent);
  return `${ownerChipHtml(null, null)} · ${agentChipHtml(null)}`;
}

function membersDatalistHtml(members = []) {
  if (!members.length) return '';
  return `<datalist id="ui-members-list">${members.map((m) => (
    `<option value="${esc(m.email || m.user_id)}">${esc(m.name || m.email || m.user_id)} (${esc(m.role || 'member')})</option>`
  )).join('')}</datalist>`;
}

function ownerPickerHtml({ task, members = [], ctx, returnPath = '' }) {
  if (!AUTH_ON || !members.length) return '';
  const base = ctx.base || '';
  const owner = task.owner_user || null;
  const role = String(ctx?.member?.role || '').toLowerCase();
  const viewerId = ctx?.user?.id || null;
  const privileged = role === 'owner' || role === 'admin';
  if (!privileged) {
    // A plain member can only claim an unowned/former-owned task to self, or clear self.
    const unowned = !owner || owner.member === false;
    if (unowned && viewerId) {
      return `<form method="post" action="${base}/ui/tasks/${encodeURIComponent(task.id)}/owner" class="owner-form inline-form">
    ${hiddenCsrf(ctx)}
    <input type="hidden" name="return_to" value="${esc(returnPath)}">
    <input type="hidden" name="owner_user_id" value="${esc(viewerId)}">
    <button type="submit" class="btn small">Claim task</button>
  </form>`;
    }
    if (owner && owner.user_id === viewerId) {
      return `<form method="post" action="${base}/ui/tasks/${encodeURIComponent(task.id)}/owner" class="owner-form inline-form">
    ${hiddenCsrf(ctx)}
    <input type="hidden" name="return_to" value="${esc(returnPath)}">
    <button type="submit" name="clear" value="1" class="btn small">Unassign me</button>
  </form>`;
    }
    return '';
  }
  const value = owner ? (owner.email || (owner.member === false ? '' : owner.user_id || '')) : '';
  const ownerDisabled = value ? ' disabled' : '';
  return `<form method="post" action="${base}/ui/tasks/${encodeURIComponent(task.id)}/owner" class="owner-form inline-form">
    ${hiddenCsrf(ctx)}
    <input type="hidden" name="return_to" value="${esc(returnPath)}">
    <label class="sr-only" for="owner-${esc(task.id)}">Owner for ${esc(task.title || task.id)}</label>
    <input class="owner-input" id="owner-${esc(task.id)}" type="search" name="owner_email" list="ui-members-list" placeholder="Member email or id" value="${esc(value)}">
    <button type="submit" class="btn small" data-picker-submit data-picker-current="${esc(value)}"${ownerDisabled}>Set owner</button>
    <button type="submit" name="clear" value="1" class="btn small">Unassign</button>
  </form>`;
}

function assigneePickerHtml({ item, members = [], ctx, returnPath = '' }) {
  if (!AUTH_ON || !members.length) return '';
  const base = ctx.base || '';
  const assignee = item.assignee_user || null;
  const value = assignee ? (assignee.email || (assignee.member === false ? '' : assignee.user_id || '')) : '';
  const assignDisabled = value ? ' disabled' : '';
  return `<form method="post" action="${base}/ui/action-items/${encodeURIComponent(item.id)}/assign" class="assignee-form inline-form">
    ${hiddenCsrf(ctx)}
    <input type="hidden" name="return_to" value="${esc(returnPath)}">
    <label class="sr-only" for="assignee-${esc(item.id)}">Assignee for ${esc(item.headline || item.id)}</label>
    <input class="owner-input" id="assignee-${esc(item.id)}" type="search" name="assignee_email" list="ui-members-list" placeholder="Member email or id" value="${esc(value)}">
    <button type="submit" class="btn small" data-picker-submit data-picker-current="${esc(value)}" data-picker-label="Assign" data-picker-label-changed="Reassign"${assignDisabled}>Assign</button>
    <button type="submit" name="clear" value="1" class="btn small">Unassign</button>
  </form>`;
}

function assigneeLineHtml(item, task = null) {
  if (!AUTH_ON) return '';
  const assignee = item && item.assignee_user ? item.assignee_user : null;
  const lineAgent = item && item.owner_agent ? String(item.owner_agent).trim() : '';
  let forLine;
  if (!assignee) {
    if (lineAgent) forLine = `<span class="chip owner-chip">For: ${esc(lineAgent)} (agent)</span>`;
    else forLine = '<span class="chip owner-chip owner-unassigned">For: Unassigned</span>';
  } else if (assignee.member === false) {
    forLine = `<span class="chip owner-chip owner-former">Former assignee: ${esc(assignee.email || assignee.name || assignee.user_id || '')}</span>`;
  } else {
    const name = esc(assignee.name || assignee.email || assignee.user_id || '');
    const email = assignee.email && assignee.email !== assignee.name ? ` &lt;${esc(assignee.email)}&gt;` : '';
    forLine = `<span class="chip owner-chip">For: ${name}${email}</span>`;
  }
  const owner = task && task.owner_user ? task.owner_user : null;
  let both = '';
  if (owner && assignee && (owner.user_id || null) !== (assignee.user_id || null)) {
    both = ` <span class="meta">Task owner: ${esc(personLabel(owner))} · Decision for: ${esc(personLabel(assignee))}</span>`;
  }
  return `<div class="meta queue-assignee">${forLine}${both}</div>`;
}

function fmtAge(seconds) {
  if (seconds === null || seconds === undefined) return 'never';
  const s = Math.max(0, Math.floor(seconds));
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  const rem = m % 60;
  if (h < 24) return `${h}h ${rem}m ago`;
  const d = Math.floor(h / 24);
  return `${d}d ${h % 24}h ago`;
}

function fmtDuration(seconds) {
  if (seconds === null || seconds === undefined) return 'no deadline';
  const abs = Math.abs(Math.floor(seconds));
  const sign = seconds < 0 ? 'overdue ' : 'left ';
  if (abs < 60) return `${sign}${abs}s`;
  const m = Math.floor(abs / 60);
  if (m < 60) return `${sign}${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${sign}${h}h ${m % 60}m`;
  const d = Math.floor(h / 24);
  return `${sign}${d}d ${h % 24}h`;
}

function linkListHtml(links) {
  if (!Array.isArray(links) || links.length === 0) return '';
  const parts = [];
  for (const link of links) {
    let url = null;
    let label = null;
    if (typeof link === 'string') {
      url = link;
      label = link;
    } else if (link && typeof link === 'object') {
      url = link.url || link.href || null;
      label = link.label || link.title || link.name || url;
    }
    if (!url || typeof url !== 'string') continue;
    let safeUrl = null;
    try {
      const u = new URL(url);
      if (u.protocol === 'http:' || u.protocol === 'https:') safeUrl = u.href;
    } catch {
      safeUrl = null;
    }
    if (safeUrl) {
      parts.push(
        `<a href="${esc(safeUrl)}" target="_blank" rel="noopener noreferrer">${esc(label || safeUrl)}</a>`
      );
    } else {
      parts.push(`<span>${esc(label || url)}</span>`);
    }
  }
  return parts.length ? `<div class="links">Links: ${parts.join(' · ')}</div>` : '';
}

function stateBadge(state) {
  return `<span class="badge state-${esc(state)}">${esc(state)}</span>`;
}

const PRIORITY_LABELS = { high: 'High', medium: 'Medium', low: 'Low' };

function priorityBadge(priority) {
  const value = priorityOf(priority);
  return `<span class="badge priority-badge priority-${value}" data-priority="${value}">${PRIORITY_LABELS[value]}</span>`;
}

function priorityOptionsHtml(selected) {
  const current = priorityOf(selected);
  return PRIORITIES.map((p) => (
    `<option value="${p}"${p === current ? ' selected' : ''}>${PRIORITY_LABELS[p]}</option>`
  )).join('');
}

function priorityFormHtml({ kind, id, priority, returnPath, ctx = {}, label = 'Priority' }) {
  const base = ctx.base || '';
  const path = kind === 'goal' ? 'goals' : 'tasks';
  const current = priorityOf(priority);
  return `<form method="post" action="${base}/ui/${path}/${encodeURIComponent(id)}/priority" class="priority-form inline-form">
    <input type="hidden" name="return" value="${esc(returnPath)}">
    ${hiddenCsrf(ctx)}
    <label class="priority-control"><span class="sr-only">${esc(label)}</span>
      <select name="priority" class="priority-select priority-${current}" data-saved="${current}">${priorityOptionsHtml(priority)}</select>
    </label>
    <button type="submit" class="btn small priority-save" disabled>Save</button>
  </form>`;
}

function comparePriorityRank(a, b) {
  return (PRIORITY_RANK[priorityOf(a.priority)] ?? 1) - (PRIORITY_RANK[priorityOf(b.priority)] ?? 1);
}

function compareGoalOrder(a, b) {
  const am = a.is_misc ? 1 : 0;
  const bm = b.is_misc ? 1 : 0;
  if (am !== bm) return am - bm;
  const as = isStandingGoal(a) ? 1 : 0;
  const bs = isStandingGoal(b) ? 1 : 0;
  if (as !== bs) return as - bs;
  if (as) return compareStandingGoals(a, b);
  const pr = comparePriorityRank(a, b);
  if (pr) return pr;
  const ad = a.target_date || '';
  const bd = b.target_date || '';
  if (ad !== bd) {
    if (!ad) return 1;
    if (!bd) return -1;
    return ad < bd ? -1 : 1;
  }
  const ac = String(a.created_at || '');
  const bc = String(b.created_at || '');
  if (ac !== bc) return ac < bc ? -1 : 1;
  return String(a.id || '').localeCompare(String(b.id || ''));
}

function compareTaskOrder(a, b) {
  const pr = comparePriorityRank(a, b);
  if (pr) return pr;
  const ad = a.needs_by || '';
  const bd = b.needs_by || '';
  if (ad !== bd) {
    if (!ad) return 1;
    if (!bd) return -1;
    return ad < bd ? -1 : 1;
  }
  const ac = String(a.created_at || '');
  const bc = String(b.created_at || '');
  if (ac !== bc) return ac < bc ? -1 : 1;
  return String(a.id || '').localeCompare(String(b.id || ''));
}

function attachmentUrl(id) {
  return `/attachments/${encodeURIComponent(id)}`;
}

// Square thumbnail strip shown on queue cards and goal-page inline items.
// Up to 4 tiles; when there are more, 3 tiles + a count tile opening at image 4.
function attachmentStripHtml(item) {
  const atts = Array.isArray(item?.attachments) ? item.attachments.filter((a) => a && a.id) : [];
  const n = atts.length;
  if (!n) return '';
  const group = `att-${item.id}`;
  const data = atts.map((att, i) => ({
    id: att.id,
    src: attachmentUrl(att.id),
    alt: attachmentAlt(att, i, n, item.headline),
    width: att.width ?? null,
    height: att.height ?? null,
  }));
  const visible = n <= 4 ? atts.map((att, i) => ({ att, i })) : atts.slice(0, 3).map((att, i) => ({ att, i }));
  const tiles = visible.map(({ att, i }) => {
    const alt = data[i].alt;
    return `<button type="button" class="att-tile" data-attachment-open data-group="${esc(group)}" data-index="${i}" aria-label="Open image ${i + 1} of ${n}: ${esc(alt)}">
      <img src="${esc(data[i].src)}" alt="" width="${esc(att.width ?? 72)}" height="${esc(att.height ?? 72)}" loading="lazy">
      <span class="att-fallback" hidden>Image unavailable</span>
    </button>`;
  }).join('');
  const countTile = n > 4
    ? `<button type="button" class="att-tile att-count-tile" data-attachment-open data-group="${esc(group)}" data-index="3" aria-label="Open all ${n} images, starting at image 4">
        <span aria-hidden="true">+${n - 3}</span><span class="sr-only">${n - 3} more images</span>
      </button>`
    : '';
  return `<div class="att-strip" data-attachment-strip data-attachments="${esc(JSON.stringify(data))}">${tiles}${countTile}</div>`;
}

function attachmentLightboxHtml() {
  return `<dialog id="attachment-lightbox" class="att-lightbox" aria-label="Image viewer" aria-describedby="att-lightbox-caption">
  <div class="att-lightbox-inner">
    <div class="att-lightbox-bar">
      <span class="att-lightbox-counter" data-att-counter aria-live="polite">1 of 1</span>
      <button type="button" class="att-lightbox-btn" data-att-close aria-label="Close">×</button>
    </div>
    <div class="att-lightbox-stage">
      <div class="att-lightbox-loading" data-att-loading>Loading image…</div>
      <img data-att-image alt="" hidden>
      <div class="att-lightbox-error" data-att-error hidden>Couldn't load this image. <button type="button" class="att-lightbox-btn" data-att-retry>Retry</button></div>
    </div>
    <button type="button" class="att-lightbox-btn att-lightbox-prev" data-att-prev aria-label="Previous image">‹</button>
    <button type="button" class="att-lightbox-btn att-lightbox-next" data-att-next aria-label="Next image">›</button>
    <p class="att-lightbox-caption" data-att-caption id="att-lightbox-caption"></p>
  </div>
</dialog>`;
}

function renderAttachmentUpload() {
  return `<div class="att-upload" data-att-upload data-max="${MAX_ATTACHMENTS}" data-max-bytes="${MAX_ATTACHMENT_BYTES}" data-max-total-bytes="${MAX_ATTACHMENT_TOTAL_BYTES}">
    <div class="att-upload-head">
      <span class="att-upload-label">Images (optional)</span>
      <span class="att-count" data-att-count aria-live="polite">0 of ${MAX_ATTACHMENTS}</span>
    </div>
    <div class="att-dropzone" data-att-dropzone>
      <span>Drag images here, or</span>
      <button type="button" class="btn" data-att-choose>Choose images</button>
      <input type="file" name="attachments" id="attachments-input" accept="image/jpeg,image/png,image/webp" multiple class="sr-only" data-att-input aria-describedby="att-help att-errors">
    </div>
    <p class="att-limit-msg" data-att-limit hidden>${MAX_ATTACHMENTS} of ${MAX_ATTACHMENTS} images. Remove one to add another.</p>
    <p class="att-help" id="att-help">Up to ${MAX_ATTACHMENTS} images · JPEG, PNG or WebP · 5 MB each</p>
    <div class="att-errors" id="att-errors" data-att-errors aria-live="assertive"></div>
    <p class="att-order-note" data-att-order hidden>Images appear in this order. The first 4 show on the queue card.</p>
    <div class="att-preview-list" data-att-list></div>
    <div class="sr-only" data-att-live aria-live="polite"></div>
  </div>`;
}

function nextStepsHtml(goal) {
  if (!goal || !goal.next_steps_effective || goal.next_steps_source === 'none') return '';
  let suffix = '';
  if (goal.next_steps_source === 'explicit' && goal.updated_at) {
    const ageMs = Date.now() - Date.parse(goal.updated_at);
    if (Number.isFinite(ageMs) && ageMs > 24 * 60 * 60 * 1000) {
      const days = Math.max(1, Math.floor(ageMs / (24 * 60 * 60 * 1000)));
      suffix = ` <span class="meta"> · set ${days}d ago</span>`;
    }
  }
  return `<p class="next-steps"><strong>Next:</strong> ${linkify(goal.next_steps_effective)}${suffix}</p>`;
}

const PAGE_CSS = `
  :root { color-scheme: light; }
  * { box-sizing: border-box; }
  html, body { max-width: 100%; overflow-x: hidden; }
  body { margin: 0; padding: 16px; font: 16px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #f4f5f7; color: #1f2937; overflow-wrap: anywhere; }
  main { max-width: 860px; width: 100%; min-width: 0; margin: 0 auto; }
  img, svg, video, canvas { max-width: 100%; height: auto; }
  h1 { font-size: 1.35rem; margin: 0 0 4px; }
  h2 { font-size: 1.05rem; margin: 22px 0 8px; display: flex; align-items: center; gap: 8px; }
  .sub { color: #6b7280; font-size: .85rem; margin-bottom: 12px; }
  .site-header { display: flex; flex-wrap: wrap; align-items: center; gap: 10px 18px; margin: 0 0 18px; padding: 0 0 10px; border-bottom: 1px solid #e5e7eb; }
  .site-brand { display: inline-block; flex: 0 0 auto; }
  .site-brand img { display: block; width: 170px; height: auto; }
  .site-tabs { display: flex; flex-wrap: wrap; align-items: center; gap: 2px; }
  .site-tabs a { display: inline-block; padding: 7px 10px; border-radius: 8px; border-bottom: 3px solid transparent; color: #475569; font-size: .92rem; font-weight: 600; text-decoration: none; }
  .site-tabs a:hover { color: #0F172A; background: #eef2f7; }
  .site-tabs a[aria-current="page"] { color: #0F172A; background: #fff; border-bottom-color: #F5A524; }
  .header-actions { display: flex; align-items: center; gap: 8px; margin-left: auto; flex-wrap: wrap; }
  .overflow-menu { position: relative; margin: 0; }
  .overflow-toggle, .product-toggle { list-style: none; cursor: pointer; display: inline-flex; align-items: center; gap: 6px; margin: 0; padding: 7px 12px; min-height: 44px; border: 1px solid #d1d5db; border-radius: 8px; background: #fff; color: #0F172A; font-size: .88rem; font-weight: 600; }
  .overflow-toggle::-webkit-details-marker { display: none; }
  .overflow-toggle::after { content: "▾"; font-size: .75rem; color: #475569; }
  .overflow-menu[open] .overflow-toggle::after { content: "▴"; }
  .overflow-panel { position: absolute; right: 0; top: calc(100% + 6px); z-index: 100; min-width: 210px; display: flex; flex-direction: column; padding: 6px; background: #fff; border: 1px solid #e5e7eb; border-radius: 10px; box-shadow: 0 10px 28px rgba(15,23,42,.16); }
  .overflow-panel a, .overflow-panel .menu-user, .overflow-panel .menu-workspace { display: block; padding: 8px 10px; border-radius: 8px; color: #0F172A; font-size: .88rem; text-decoration: none; }
  .overflow-panel a:hover { background: #f1f5f9; }
  .product-menu { position: relative; margin: 0; }
  .product-toggle::-webkit-details-marker { display: none; }
  .product-toggle::after { content: "▾"; font-size: .75rem; color: #475569; }
  .product-menu[open] .product-toggle::after { content: "▴"; }
  .product-panel { position: absolute; right: 0; top: calc(100% + 6px); z-index: 110; min-width: 190px; max-width: calc(100vw - 24px); display: flex; flex-direction: column; padding: 6px; background: #fff; border: 1px solid #e5e7eb; border-radius: 10px; box-shadow: 0 10px 28px rgba(15,23,42,.16); }
  .product-panel a { display: flex; align-items: center; min-height: 44px; padding: 8px 10px; border-radius: 8px; color: #0F172A; font-size: .88rem; text-decoration: none; }
  .product-panel a:hover { background: #f1f5f9; }
  .product-panel a[aria-current="page"] { font-weight: 700; background: #f8fafc; }
  .overflow-panel .menu-workspace { color: #0F172A; font-weight: 700; border-top: 1px solid #e5e7eb; border-radius: 0; margin-top: 4px; padding-top: 8px; word-break: break-word; }
  .overflow-panel .menu-user { color: #6b7280; font-size: .78rem; border-radius: 0; padding-top: 0; padding-bottom: 8px; border-bottom: 1px solid #e5e7eb; margin-bottom: 4px; word-break: break-all; }
  .menu-form { margin: 0; }
  .menu-button { width: 100%; text-align: left; padding: 8px 10px; border: 0; border-radius: 8px; background: transparent; color: #0F172A; font: inherit; font-size: .88rem; cursor: pointer; }
  .menu-button:hover { background: #f1f5f9; }
  .site-header a:focus-visible, .site-header summary:focus-visible, .site-header button:focus-visible { outline: 2px solid #F5A524; outline-offset: 2px; }
  .sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0; }
  .banner { padding: 10px 12px; border-radius: 10px; margin: 10px 0; font-size: .9rem; }
  .banner.stale { background: #fee2e2; color: #991b1b; border: 1px solid #fecaca; font-weight: 600; }
  .banner.err { background: #fee2e2; color: #991b1b; border: 1px solid #fecaca; font-weight: 600; }
  .banner.ok { background: #dcfce7; color: #166534; border: 1px solid #bbf7d0; }
  .banner.flash { font-weight: 600; }
  .card { background: #fff; border-radius: 12px; padding: 12px 14px; margin-bottom: 10px; box-shadow: 0 1px 2px rgba(0,0,0,.06); border: 1px solid #e5e7eb; min-width: 0; overflow-wrap: anywhere; }
  .external-workspaces-card { border-left: 4px solid #0F172A; margin: 4px 0 14px; }
  .ext-head { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 6px 12px; }
  .ext-label { font-size: .82rem; font-weight: 700; letter-spacing: .02em; text-transform: uppercase; color: #475569; }
  .ext-number { font-size: 1.35rem; font-weight: 700; color: #0F172A; }
  .ext-progress { display: block; width: 100%; height: 10px; margin: 8px 0 6px; border: 0; border-radius: 999px; background: #e5e7eb; overflow: hidden; appearance: none; -webkit-appearance: none; }
  .ext-progress::-webkit-progress-bar { background: #e5e7eb; border-radius: 999px; }
  .ext-progress::-webkit-progress-value { background: #F5A524; border-radius: 999px; }
  .ext-progress::-moz-progress-bar { background: #F5A524; border-radius: 999px; }
  .ext-sub { color: #6b7280; font-size: .82rem; }
  .ext-sub.ext-error { color: #991b1b; font-weight: 600; }
  .ext-stale-amber { background: #fef3c7; color: #92400e; }
  .ext-stale-red { background: #fee2e2; color: #991b1b; }
  .ext-how { margin: 8px 0 0; }
  .ext-how > summary { font-size: .82rem; font-weight: 600; color: #1d4ed8; margin: 0; padding: 4px 0; }
  .ext-how > summary:focus-visible { outline: 2px solid #F5A524; outline-offset: 2px; }
  .ext-how p { margin: 4px 0 0; color: #374151; font-size: .82rem; }
  .external-goal-line { color: #374151; font-size: .88rem; margin: 2px 0 6px; }
  .external-goal-line strong { color: #0F172A; }
  .queue-item { border-left: 4px solid #d97706; }
  .goal-card { border-left: 4px solid #2563eb; }
  .goal-card { position: relative; cursor: pointer; }
  .goal-card:hover, .goal-card:focus-within { border-color: #93c5fd; box-shadow: 0 2px 8px rgba(37,99,235,.12); background: #f8fafc; }
  .goal-title { font-weight: 700; font-size: 1.05rem; color: inherit; text-decoration: none; }
  .goal-kpi-list { margin: 8px 0 2px; display: flex; flex-direction: column; gap: 6px; min-width: 0; }
  .goal-kpi-row { min-width: 0; }
  .goal-kpi-head { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 2px 10px; min-width: 0; font-size: .84rem; color: #1f2937; }
  .goal-kpi-name { font-weight: 600; min-width: 0; max-width: 100%; overflow-wrap: anywhere; }
  .goal-kpi-value { color: #374151; min-width: 0; max-width: 100%; overflow-wrap: anywhere; font-variant-numeric: tabular-nums; }
  .goal-kpi-bar { display: block; width: 100%; height: 5px; margin: 4px 0 0; border: 0; border-radius: 999px; background: #e5e7eb; overflow: hidden; appearance: none; -webkit-appearance: none; }
  .goal-kpi-bar::-webkit-progress-bar { background: #e5e7eb; border-radius: 999px; }
  .goal-kpi-bar::-webkit-progress-value { background: #2563eb; border-radius: 999px; }
  .goal-kpi-bar::-moz-progress-bar { background: #2563eb; border-radius: 999px; }
  .goal-kpi-meta { margin-top: 2px; font-size: .74rem; color: #6b7280; }
  .goal-kpi-more { align-self: flex-start; font-size: .8rem; font-weight: 600; color: #1d4ed8; text-decoration: none; }
  .goal-kpi-more:hover, .goal-kpi-more:focus-visible { text-decoration: underline; }
  .goal-kpi-more:focus-visible { outline: 2px solid #F5A524; outline-offset: 2px; }
  .settings-reports-card { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px 12px; color: inherit; text-decoration: none; }
  .settings-reports-card:hover, .settings-reports-card:focus-visible { border-color: #93c5fd; box-shadow: 0 2px 8px rgba(37,99,235,.12); background: #f8fafc; }
  .settings-reports-card:focus-visible { outline: 2px solid #1d4ed8; outline-offset: 2px; }
  .settings-reports-copy { display: flex; flex-direction: column; gap: 2px; flex: 1 1 220px; min-width: 0; }
  .settings-reports-cta { flex: 0 0 auto; min-height: 44px; white-space: nowrap; }
  .settings-empty-link { display: inline-flex; align-items: center; min-height: 44px; color: #1d4ed8; font-weight: 600; text-decoration: underline; }
  .settings-empty-link:focus-visible { outline: 2px solid #1d4ed8; outline-offset: 2px; }
  .goal-note { font-size: .75rem; color: #6b7280; border: 1px solid #d1d5db; border-radius: 999px; padding: 1px 8px; margin-left: 6px; }
  .misc-note { font-size: .85rem; color: #6b7280; margin: 4px 0 12px; }
  .goal-card .goal-title::after { content: ""; position: absolute; inset: 0; border-radius: 12px; }
  .goal-card .goal-title:focus-visible::after { outline: 2px solid #1d4ed8; outline-offset: 2px; }
  details.goal-closed, details.goal-edit { margin: 8px 0 12px; }
  details.goal-closed > summary, details.goal-edit > summary { cursor: pointer; font-size: .9rem; font-weight: 600; color: #374151; margin: 0; padding: 4px 0; }
  details.goal-closed[open] > summary { margin-bottom: 8px; }
  details.goal-edit { background: #fff; border: 1px solid #e5e7eb; border-radius: 12px; padding: 8px 14px; }
  details.goal-edit[open] > summary { margin-bottom: 8px; }
  .goal-state-controls { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin: 10px 0; }
  .goal-state-controls .goal-state-form { margin: 0; }
  .goal-state-controls .btn { min-height: 44px; }
  .chooser-list { list-style: none; padding: 0; margin: 0; }
  .chooser-row { position: relative; margin: 8px 0; }
  .chooser-link { display: block; padding: 10px 12px; border-radius: 8px; color: inherit; text-decoration: none; }
  .chooser-link:hover, .chooser-link:focus-visible { background: #f3f4f6; text-decoration: underline; }
  .chooser-name { display: block; font-weight: 700; font-size: 1.05rem; }
  .goal-card a:not(.goal-title) { position: relative; z-index: 1; }
  a.goal-title:hover { text-decoration: underline; color: #1d4ed8; }
  .status-note { margin: 8px 0 6px; white-space: pre-line; word-break: break-word; overflow-wrap: anywhere; }
  .next-steps { margin: 6px 0 4px; white-space: pre-line; color: #374151; word-break: break-word; overflow-wrap: anywhere; }
  .progress { font-size: .85rem; color: #374151; margin-top: 4px; }
  .result-block { border-bottom: 1px solid #E5E7EB; padding: 0 0 14px; margin: 0 0 14px; }
  .result-label { font-size: 10px; font-weight: 800; letter-spacing: .1em; color: #6B7280; }
  .result-row { display: flex; align-items: baseline; gap: 6px; }
  .result-value { font-size: 32px; font-weight: 800; color: #0F172A; line-height: 1.1; }
  .result-unit { font-size: 15px; font-weight: 600; color: #374151; }
  .result-meta { font-size: 13px; line-height: 1.4; color: #4B5563; margin-top: 2px; }
  .result-reached { color: #166534; }
  .result-stale-2h { color: #B45309; }
  .result-stale-24h { color: #B91C1C; }
  .result-spark { margin-left: auto; flex: 0 0 auto; }
  @media(max-width:767px) { .result-spark { display: none; } }
  @media(max-width:480px) { .result-value { font-size: 28px; } }
  .goal-blocked { margin: 8px 0 0; padding-left: 18px; font-size: .88rem; }
  .goal-blocked li { margin-top: 3px; }
  .goal-blocked-headline { font-weight: 600; }
  .goal-due { color: #6b7280; font-size: .8rem; margin-left: 6px; }
  .goal-due.overdue { color: #b91c1c; font-weight: 700; }
  .standing-badge { background: #ede9fe; color: #5b21b6; }
  .standing-badge.is-paused { opacity: .5; }
  .standing-line { font-size: .88rem; color: #374151; margin-top: 4px; word-break: break-word; overflow-wrap: anywhere; }
  .standing-condition { font-weight: 600; }
  .standing-checked { color: #374151; }
  .standing-result { font-weight: 600; }
  .standing-result.result-ok { color: #374151; }
  .standing-result.result-at_risk { color: #92400e; }
  .standing-result.result-broken { color: #b91c1c; font-weight: 700; }
  .standing-result.result-never { color: #6b7280; }
  .standing-check-error { margin-top: 6px; padding: 7px 10px; border-radius: 8px; background: #fef3c7; border: 1px solid #fde68a; color: #92400e; font-size: .84rem; }
  .standing-check-error strong { color: #78350f; }
  .standing-broken-fix { margin-top: 6px; padding: 7px 10px; border-radius: 8px; background: #fee2e2; border: 1px solid #fecaca; color: #991b1b; font-size: .84rem; }
  .standing-broken-fix a { color: #7f1d1d; font-weight: 700; }
  .standing-broken-label { font-weight: 700; }
  .standing-history { margin-top: 10px; padding-top: 8px; border-top: 1px solid #e5e7eb; }
  .standing-history-title { font-size: .88rem; margin: 0 0 6px; color: #374151; }
  .standing-check-list { list-style: none; padding: 0; margin: 0; }
  .standing-check { padding: 6px 0; border-bottom: 1px solid #f1f2f4; }
  .standing-check:last-child { border-bottom: none; }
  .standing-check-note { font-size: .85rem; color: #374151; margin-top: 2px; word-break: break-word; overflow-wrap: anywhere; }
  .standing-evidence { font-size: .8rem; color: #4b5563; margin-top: 3px; word-break: break-word; overflow-wrap: anywhere; }
  .standing-evidence a { color: #1d4ed8; }
  .task-due.overdue { color: #b91c1c; font-weight: 700; }
  .overdue { color: #b91c1c; font-weight: 700; }
  .owner-unassigned { color: #b45309; font-weight: 600; }
  .live-badge { background: #dcfce7; color: #166534; border-radius: 999px; padding: 1px 7px; font-size: .72rem; font-weight: 700; }
  .closed-group-title { font-size: .92rem; margin: 14px 0 6px; color: #374151; }
  .inline-item { margin-top: 10px; padding: 8px 0 0 10px; border-left: 3px solid #d97706; }
  .closed-task .title { text-decoration: line-through; }
  details { margin-top: 22px; }
  details.subtasks { margin-top: 10px; }
  details.subtasks > summary { font-size: .85rem; font-weight: 600; color: #374151; margin-bottom: 6px; }
  .subtasks-body { margin-left: 16px; padding-left: 12px; border-left: 2px solid #e5e7eb; }
  .task-child { margin-bottom: 8px; }
  .task-child .title { font-size: .95rem; }
  .breadcrumb { font-size: .78rem; color: #6b7280; margin-top: 2px; }
  .breadcrumb a { color: #1d4ed8; text-decoration: none; }
  .subtask-hint { font-size: .82rem; margin-top: 6px; }
  .subtask-hint.blocked { color: #92400e; font-weight: 600; }
  .subtask-hint.ready { color: #166534; font-weight: 600; }
  .chevron { display: inline-block; margin-right: 2px; }
  .task-child-row .task-title { padding-left: 26px; }
  .task-child-row .task-title::before { content: "↳ "; color: #9ca3af; }
  .closed-children { margin-top: 0; }
  summary { cursor: pointer; font-size: 1.05rem; font-weight: 600; margin-bottom: 8px; }
  .state-active { background: #dbeafe; color: #1e40af; }
  .state-paused { background: #fef3c7; color: #92400e; }
  .state-done { background: #dcfce7; color: #166534; }
  .state-dropped { background: #f3f4f6; color: #6b7280; }
  .queue-item.is-overdue { border-left-color: #dc2626; }
  .headline { font-weight: 700; word-break: break-word; overflow-wrap: anywhere; }
  .row { display: flex; justify-content: space-between; align-items: flex-start; gap: 10px; }
  .row > * { min-width: 0; }
  .title { font-weight: 600; word-break: break-word; overflow-wrap: anywhere; }
  .meta { color: #6b7280; font-size: .82rem; margin-top: 2px; word-break: break-word; overflow-wrap: anywhere; }
  .question { margin-top: 4px; word-break: break-word; overflow-wrap: anywhere; }
  .context { color: #374151; font-size: .9rem; white-space: pre-line; margin-top: 4px; word-break: break-word; overflow-wrap: anywhere; }
  .rec { margin-top: 6px; font-size: .9rem; color: #065f46; word-break: break-word; overflow-wrap: anywhere; }
  .deadline { margin-top: 6px; font-size: .85rem; color: #374151; word-break: break-word; overflow-wrap: anywhere; }
  .deadline.overdue { color: #b91c1c; font-weight: 700; }
  .acceptance { margin-top: 4px; font-size: .88rem; color: #374151; word-break: break-word; overflow-wrap: anywhere; }
  .outcome { word-break: break-word; overflow-wrap: anywhere; }
  .links { margin-top: 6px; font-size: .82rem; word-break: break-word; overflow-wrap: anywhere; }
  .links a { color: #1d4ed8; }
  .badge { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: .72rem; font-weight: 600; white-space: nowrap; background: #e5e7eb; color: #374151; }
  .badge.priority-high { background: #fee2e2; color: #991b1b; }
  .badge.priority-medium { background: #fef3c7; color: #92400e; }
  .badge.priority-low { background: #e0f2fe; color: #075985; }
  .badge.needs-owner { background: #fef3c7; color: #92400e; }
  .badge-group { display: inline-flex; align-items: center; gap: 6px; margin-left: auto; flex-shrink: 0; }
  .priority-line { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-top: 6px; }
  .priority-label { font-size: .78rem; font-weight: 700; color: #374151; }
  .priority-form { display: inline-flex; flex-wrap: nowrap; align-items: center; gap: 6px; margin: 0; }
  .priority-control { display: inline-flex; align-items: center; margin: 0; }
  .priority-form select, .priority-form .btn { box-sizing: border-box; width: 104px; max-width: 100%; height: 32px; min-height: 32px; padding: 4px 8px; font-size: .8rem; line-height: 1.2; border-radius: 8px; }
  .priority-form select.priority-high { background: #fee2e2; color: #991b1b; border-color: #991b1b; }
  .priority-form select.priority-medium { background: #fef3c7; color: #92400e; border-color: #92400e; }
  .priority-form select.priority-low { background: #e0f2fe; color: #075985; border-color: #075985; }
  .priority-form select option { background: #fff; color: #1f2937; }
  .goal-card .priority-form { position: relative; z-index: 1; }
  .chip { display: inline-flex; align-items: center; gap: 4px; padding: 1px 7px; border-radius: 999px; font-size: .74rem; font-weight: 600; background: #f1f5f9; color: #334155; }
  .owner-chip.owner-unassigned { background: #fef3c7; color: #92400e; }
  .owner-chip.owner-former { background: #fee2e2; color: #991b1b; }
  .agent-chip { background: #e0f2fe; color: #075985; }
  .agent-chip.agent-unassigned { background: #f3f4f6; color: #6b7280; }
  .inline-form.owner-form, .inline-form.assignee-form { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 4px; margin: 4px 0 0; }
  .owner-input { min-height: 32px; padding: 4px 6px; font-size: .8rem; width: 170px; max-width: 100%; }
  .mine-chip { text-decoration: none; border: 1px solid #d1d5db; background: #fff; color: #374151; }
  .mine-chip.active, .mine-chip[aria-pressed="true"] { background: #0f172a; border-color: #0f172a; color: #fff; }
  .goal-chip[aria-pressed="true"] { background: #1d4ed8; border-color: #1d4ed8; color: #fff; font-weight: 600; }
  .nav-badge { display: inline-block; margin-left: 4px; padding: 0 5px; border-radius: 999px; background: #f5a524; color: #0f172a; font-size: .68rem; font-weight: 800; }
  .goal-unowned { color: #92400e; font-weight: 600; }
  .goal-human-owners { margin-top: 4px; font-size: .84rem; color: #374151; }
  .goal-human-owners .warn { color: #92400e; font-weight: 600; }
  .state-blocked_on_owner { background: #fef3c7; color: #92400e; }
  .state-scheduled { background: #dbeafe; color: #1e40af; }
  .state-waiting_on_condition { background: #ede9fe; color: #5b21b6; }
  .state-done { background: #dcfce7; color: #166534; }
  .state-dropped { background: #f3f4f6; color: #6b7280; }
  .empty { background: #fff; border: 1px dashed #d1d5db; border-radius: 12px; padding: 14px; color: #6b7280; }
  .count { background: #1f2937; color: #fff; border-radius: 999px; padding: 1px 8px; font-size: .75rem; }
  .back { display: inline-block; margin-bottom: 10px; color: #1d4ed8; font-size: .88rem; text-decoration: none; }
  .back:hover { text-decoration: underline; }
  .table-wrap { overflow-x: auto; background: #fff; border: 1px solid #e5e7eb; border-radius: 12px; }
  .task-table { width: 100%; border-collapse: collapse; font-size: .85rem; }
  .task-table th { text-align: left; font-size: .75rem; text-transform: uppercase; letter-spacing: .03em; color: #6b7280; padding: 8px 10px; border-bottom: 1px solid #e5e7eb; white-space: nowrap; }
  .task-table td { padding: 8px 10px; border-bottom: 1px solid #f1f2f4; vertical-align: top; }
  .task-table tr:last-child td { border-bottom: none; }
  .task-table .task-title { font-weight: 600; }
  .invite-share { font-size: .82rem; color: #4b5563; }
  .invite-share p { margin: 3px 0; }
  .invite-share .invite-link { word-break: break-all; }
  .invite-share .btn { margin: 3px 6px 0 0; }
  .invite-share a:focus-visible { outline: 2px solid #F5A524; outline-offset: 2px; }
  .invite-created { border-left: 4px solid #F5A524; }
  .task-row.muted { opacity: .55; }
  .task-row.muted .task-title { font-weight: 500; text-decoration: line-through; }
  @media (max-width: 767px) {
    .goal-task-wrap { overflow-x: visible; }
    .goal-task-wrap .task-table, .goal-task-wrap .task-table tbody { display: block; width: 100%; }
    .goal-task-wrap .task-table thead { display: none; }
    .goal-task-wrap .task-table tr { display: block; padding: 12px 14px; min-height: 44px; border-bottom: 1px solid #e5e7eb; }
    .goal-task-wrap .task-table tr:last-child { border-bottom: none; }
    .goal-task-wrap .task-table td { display: block; padding: 0; border-bottom: none; }
    .goal-task-wrap .task-table td.task-title { font-size: .95rem; line-height: 1.35; font-weight: 600; margin-bottom: 6px; word-break: normal; overflow-wrap: break-word; }
    .goal-task-wrap .task-table .task-child-row .task-title { padding-left: 18px; }
    .goal-task-wrap .task-table td[data-label]:not(.task-title) { display: inline-flex; align-items: baseline; flex-wrap: wrap; gap: 4px; max-width: 100%; margin: 2px 6px 2px 0; padding: 2px 8px; border: 1px solid #e5e7eb; border-radius: 999px; background: #f9fafb; font-size: .78rem; line-height: 1.35; white-space: normal; word-break: normal; overflow-wrap: break-word; overflow-wrap: anywhere; }
    .goal-task-wrap .task-table td[data-label]:not(.task-title)::before { content: attr(data-label); color: #6b7280; font-size: .68rem; font-weight: 700; letter-spacing: .03em; text-transform: uppercase; white-space: nowrap; }
  }
  .privacy pre { background: #0f172a; color: #e5e7eb; padding: 10px 12px; border-radius: 8px; overflow-x: auto; font-size: .82rem; line-height: 1.4; }
  .privacy pre code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
  .privacy code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: .9em; }
  .privacy table { border-collapse: collapse; width: 100%; margin: 10px 0; font-size: .88rem; }
  .privacy th, .privacy td { border: 1px solid #e5e7eb; padding: 6px 8px; text-align: left; vertical-align: top; }
  .privacy th { background: #f3f4f6; }
  .controls { margin-top: 10px; display: flex; flex-direction: column; gap: 6px; }
  .action-form { margin: 0; }
  .option-list { display: flex; flex-wrap: wrap; gap: 6px; }
  .btn { display: inline-flex; align-items: center; gap: 6px; padding: 7px 11px; border: 1px solid #d1d5db; border-radius: 8px; background: #fff; color: #1f2937; font: inherit; font-size: .88rem; font-weight: 600; cursor: pointer; }
  .btn:hover { background: #f9fafb; }
  .btn.primary { background: #1d4ed8; border-color: #1d4ed8; color: #fff; }
  .btn.primary:hover { background: #1e40af; }
  .btn.small { padding: 4px 8px; font-size: .8rem; }
  .btn.danger { color: #b91c1c; border-color: #fecaca; }
  .btn:disabled { opacity: .5; cursor: default; }
  .goals-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 12px; margin-bottom: 4px; }
  .goals-head h1 { margin: 0; }
  .goals-head .btn { min-height: 44px; }
  input[type="date"] { width: 100%; padding: 8px; border: 1px solid #d1d5db; border-radius: 8px; font: inherit; box-sizing: border-box; background: #fff; }
  .field-error { display: block; margin: 0; color: #b91c1c; font-size: .8rem; font-weight: 600; }
  .field-hint { display: block; margin: 0; color: #6b7280; font-size: .78rem; font-weight: 400; }
  .form-error-summary { border: 1px solid #fecaca; background: #fef2f2; color: #991b1b; border-radius: 10px; padding: 10px 12px; }
  .form-error-summary ul { margin: 4px 0 0; padding-left: 18px; }
  .form-error-summary a { color: #991b1b; }
  .form-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
  .form-actions .btn { min-height: 44px; }
  .goal-filter { display: flex; flex-wrap: wrap; gap: 6px; margin: 8px 0 14px; }
  .goal-chip { display: inline-block; padding: 4px 10px; border: 1px solid #d1d5db; border-radius: 999px; background: #fff; color: #374151; font-size: .82rem; text-decoration: none; }
  .goal-chip:hover { background: #f9fafb; }
  .goal-chip.active { background: #1d4ed8; border-color: #1d4ed8; color: #fff; font-weight: 600; }
  .day-heading { font-size: .95rem; color: #374151; margin: 18px 0 8px; }
  .task-link { font-weight: 600; color: #1d4ed8; text-decoration: none; }
  .task-link:hover { text-decoration: underline; }
  .option-btn { display: flex; flex-direction: column; align-items: flex-start; gap: 2px; text-align: left; max-width: 100%; }
  .opt-label { font-weight: 600; }
  .opt-consequence { font-size: .78rem; color: #6b7280; font-weight: 400; }
  .rec-badge { background: #dcfce7; color: #166534; border-radius: 999px; padding: 1px 7px; font-size: .7rem; font-weight: 700; }
  details.other, details.more { margin-top: 6px; }
  details.other summary, details.more summary { cursor: pointer; font-size: .85rem; font-weight: 600; color: #4b5563; margin: 0; }
  textarea, input[type="text"], select { width: 100%; padding: 8px; border: 1px solid #d1d5db; border-radius: 8px; font: inherit; box-sizing: border-box; background: #fff; }
  .add-task-form { display: flex; flex-direction: column; gap: 10px; }
  .form-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 10px; }
  .field { display: flex; flex-direction: column; gap: 4px; font-size: .85rem; font-weight: 600; color: #374151; }
  .field-wide { grid-column: 1 / -1; }
  .work-log-form fieldset { border: 1px solid #e5e7eb; border-radius: 10px; padding: 10px 12px; margin: 0; min-width: 0; }
  .work-log-form legend { font-size: .85rem; font-weight: 700; padding: 0 4px; color: #374151; }
  .check-row { display: flex; align-items: flex-start; gap: 8px; font-size: .88rem; font-weight: 500; color: #1f2937; margin: 4px 0; }
  .check-row input { margin-top: 3px; }
  .goal-picker { display: flex; flex-direction: column; gap: 2px; margin-top: 6px; max-height: 240px; overflow-y: auto; padding: 6px 8px; border: 1px solid #e5e7eb; border-radius: 8px; background: #f9fafb; }
  .kpi-card { margin-top: 8px; }
  .kpi-history { margin: 4px 0 0; padding-left: 18px; font-size: .82rem; color: #374151; }
  .kpi-history li { margin-top: 2px; }
  .kpi-add, .kpi-record { margin: 8px 0 0; }
  .kpi-add > summary, .kpi-record > summary { font-size: .88rem; font-weight: 600; color: #374151; margin: 0; padding: 4px 0; }
  .preview-banner { background: #fef3c7; color: #92400e; border: 1px solid #fde68a; }
  .report-section { margin-top: 18px; }
  .report-section h2 { margin: 0 0 8px; }
  .report-group { margin: 8px 0; }
  .report-group h3 { font-size: .9rem; margin: 0 0 4px; color: #374151; }
  .report-list { margin: 4px 0 0; padding-left: 20px; font-size: .88rem; color: #1f2937; }
  .report-list li { margin-top: 3px; }
  .report-card { margin-bottom: 0; }
  .blocked-section { border: 1px solid #e5e7eb; border-radius: 10px; padding: 10px 12px 12px; margin: 0; display: flex; flex-direction: column; gap: 8px; }
  .blocked-section legend { font-size: .85rem; font-weight: 700; padding: 0 4px; }
  .action-form textarea { margin-bottom: 6px; }
  .more-body { margin-top: 6px; display: flex; flex-direction: column; gap: 6px; }
  .inline-form { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin: 0; }
  .more-label { font-size: .8rem; color: #6b7280; }
  .drop-form input[type="text"] { flex: 1 1 180px; width: auto; padding: 6px 8px; font-size: .85rem; }
  .closed-item { border-left: 4px solid #d1d5db; opacity: .88; }
  .closed-item .headline { font-weight: 600; }
  .closed-meta { color: #6b7280; font-size: .8rem; margin-top: 3px; }
  .ctx-block { margin-top: 8px; padding-top: 8px; border-top: 1px solid #f1f2f4; }
  .ctx-line { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 8px; font-size: .85rem; }
  .ctx-card-line { margin-top: 4px; }
  .ctx-label { font-weight: 700; color: #374151; }
  .ctx-ref { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: .82rem; background: #f1f5f9; border: 1px solid #e5e7eb; border-radius: 6px; padding: 1px 6px; overflow-wrap: anywhere; }
  .ctx-badge { background: #e5e7eb; color: #374151; }
  .ctx-none { color: #6b7280; }
  .ctx-help { margin: 6px 0 0; color: #6b7280; font-size: .82rem; }
  .ctx-help a { color: #1d4ed8; }
  .ctx-edit { margin-top: 6px; }
  .ctx-edit > summary { font-size: .82rem; font-weight: 600; color: #1d4ed8; margin: 0; }
  .ctx-form { margin-top: 8px; display: flex; flex-wrap: wrap; align-items: flex-end; gap: 8px; }
  .ctx-form .field { flex: 1 1 260px; }
  .ctx-form input[type="text"] { width: 100%; }
  .ctx-actions { display: flex; gap: 6px; flex-wrap: wrap; }
  .ctx-error { width: 100%; color: #b91c1c; font-size: .82rem; font-weight: 600; }
  .ctx-form .hint { width: 100%; color: #6b7280; font-size: .8rem; margin: 0; }
  .ctx-block :focus-visible, .ctx-card-line :focus-visible, .ctx-form .btn:focus-visible, .ctx-edit > summary:focus-visible { outline: 2px solid #F5A524; outline-offset: 2px; }
  @media (max-width: 520px) {
    .ctx-form .btn, .ctx-edit > summary, .ctx-line a { min-height: 44px; display: inline-flex; align-items: center; }
  }
  footer { margin: 24px 0 8px; color: #6b7280; font-size: .8rem; }
  footer a { color: #4b5563; margin-right: 10px; }
  .consent-banner { position: fixed; left: 0; right: 0; bottom: 0; z-index: 1000; display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; padding: 10px 14px; background: #fff; border-top: 1px solid #d1d5db; box-shadow: 0 -2px 8px rgba(0,0,0,.08); font-size: .85rem; }
  .consent-banner[hidden] { display: none; }
  .consent-banner p { margin: 0; flex: 1 1 260px; }
  .consent-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
  @media (max-width: 520px) {
    .settings-reports-cta { width: 100%; justify-content: center; }
    .priority-form select, .priority-form .btn { height: 44px; min-height: 44px; padding: 6px 8px; }
    body { padding: 10px; }
    .row { flex-direction: column; gap: 4px; }
    .site-brand img { width: 140px; }
    .site-tabs { order: 3; width: 100%; flex-wrap: nowrap; overflow-x: auto; padding-bottom: 2px; }
    .site-tabs a { white-space: nowrap; }
    .overflow-panel { left: auto; right: 0; }
  }
  .consent-banner .btn { background: #fff; border: 1px solid #D1D5DB; color: #0F172A; font-weight: 600; min-height: 44px; }
  .consent-banner .btn:hover { background: #F9FAFB; }
  .consent-banner a { display: inline-flex; align-items: center; min-height: 44px; }
  body:has(.consent-banner:not([hidden])) { padding-bottom: 120px; }
  .setup { background: #fff; border: 1px solid #E5E7EB; border-left: 4px solid #F5A524; border-radius: 12px; padding: 18px 20px 14px; margin: 16px 0; box-shadow: 0 1px 2px rgba(0,0,0,.05); }
  .setup h2 { margin: 0 0 4px; font-size: 1.05rem; display: block; }
  .setup-sub { margin: 0 0 14px; color: #4B5563; font-size: .9rem; }
  .setup-steps { list-style: none; margin: 0; padding: 0; }
  .setup-steps li { display: flex; gap: 12px; align-items: flex-start; padding: 12px 0; border-top: 1px solid #F1F5F9; }
  .step-n { flex: 0 0 24px; width: 24px; height: 24px; border-radius: 999px; background: #0F172A; color: #fff; font-size: .78rem; font-weight: 700; display: flex; align-items: center; justify-content: center; margin-top: 1px; }
  .step-n.step-done { background: #DCFCE7; color: #166534; }
  .step-body { flex: 1; min-width: 0; }
  .step-body strong { display: block; font-size: .95rem; }
  .step-body p { margin: 2px 0 0; color: #4B5563; font-size: .86rem; line-height: 1.45; }
  .step-body .url { display: inline-block; margin-top: 6px; background: #F1F5F9; border: 1px solid #E5E7EB; border-radius: 6px; padding: 3px 7px; font-size: .82rem; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
  .step-body .url .url-path { display: inline-block; }
  .setup-steps .btn { flex: 0 0 auto; margin-top: 2px; min-height: 44px; padding: 10px 14px; }
  .setup-steps .btn.primary { background: #F5A524; color: #0F172A; border-color: #F5A524; }
  .setup-steps .btn.primary:hover { background: #E0961A; }
  .setup-steps .btn:focus-visible, .setup-foot a:focus-visible { outline: 2px solid #0F172A; outline-offset: 2px; }
  .step-pending .step-n { background: #E5E7EB; color: #4B5563; }
  .step-pending strong { color: #4B5563; }
  .setup-foot { margin: 6px 0 0; font-size: .85rem; }
  .setup-foot a { color: #0F172A; font-weight: 600; }
  @media (max-width: 520px) {
    .setup-steps li { flex-wrap: wrap; }
    .setup-steps .btn { margin-left: 36px; }
    .step-body { flex: 1 1 60%; }
  }
  .landing-page, .signup-page {
    --ink: #0F172A; --amber: #F5A524; --amber-hover: #E0961A; --amber-active: #C98512;
    --muted: #4B5563; --border: #E5E7EB; --bg: #F4F5F7; --surface: #FFFFFF;
    padding: 0; background: var(--bg); color: var(--ink);
  }
  .landing-main { max-width: 1040px; margin: 0 auto; padding: 0 20px; }
  .landing-page a { color: inherit; }
  .landing-page a:focus-visible, .landing-page button:focus-visible { outline: 2px solid var(--ink); outline-offset: 2px; }
  .landing-page .site-header { border-bottom: 0; margin: 0; padding: 22px 0; display: flex; align-items: center; gap: 20px; flex-wrap: wrap; }
  .landing-page .site-brand, .signup-page .site-brand { display: inline-flex; align-items: center; min-height: 44px; }
  .landing-page .site-brand img { width: 160px; height: auto; }
  .landing-page .site-tabs { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
  .landing-page .site-tabs a { display: inline-flex; align-items: center; min-height: 44px; padding: 10px 12px; border-radius: 8px; border-bottom: 0; text-decoration: none; font-weight: 600; font-size: .95rem; color: var(--muted); }
  .landing-page .site-tabs a:hover { color: var(--ink); background: #E9EBEF; }
  .landing-page .site-tabs a.signin { color: var(--ink); border: 1px solid #D1D5DB; background: #fff; padding: 10px 16px; }
  .landing-page .hero { display: grid; grid-template-columns: 1.05fr .95fr; gap: 48px; align-items: center; padding: 36px 0 28px; }
  .landing-page h1 { font-size: 2.2rem; line-height: 1.14; letter-spacing: -.02em; margin: 0 0 16px; }
  .landing-page .lead { font-size: 1.08rem; line-height: 1.55; color: #374151; margin: 0 0 26px; max-width: 34em; }
  .landing-page .cta { display: flex; align-items: center; gap: 18px; flex-wrap: wrap; }
  .landing-page .btn { display: inline-flex; align-items: center; justify-content: center; min-height: 48px; padding: 12px 22px; border-radius: 10px; background: var(--amber); color: var(--ink); font-weight: 700; font-size: 1.05rem; text-decoration: none; border: 0; cursor: pointer; }
  .landing-page .btn:hover { background: var(--amber-hover); }
  .landing-page .btn:active { background: var(--amber-active); }
  .landing-page .quiet { display: inline-flex; align-items: center; min-height: 44px; font-weight: 600; font-size: .95rem; color: var(--muted); text-decoration: none; border-bottom: 1px solid #CBD5E1; padding-bottom: 2px; }
  .landing-page .micro { margin: 14px 0 0; font-size: .88rem; color: var(--muted); }
  .landing-page .micro.claim { color: var(--ink); }
  .landing-page .graphic img { display: block; width: 100%; max-width: 480px; height: auto; }
  .landing-page .landing-section { padding: 34px 0; }
  .landing-page h2 { font-size: 1.5rem; line-height: 1.2; margin: 0 0 8px; letter-spacing: -.01em; display: block; }
  .landing-page .sub { color: var(--muted); margin: 0 0 22px; max-width: 46em; font-size: 1rem; }
  .landing-page .three, .landing-page .kinds { display: grid; grid-template-columns: repeat(3, 1fr); gap: 14px; }
  .landing-page .card { background: var(--surface); border: 1px solid var(--border); border-radius: 12px; padding: 18px 20px; margin: 0; box-shadow: none; }
  .landing-page .card h3 { font-size: 1rem; margin: 0 0 6px; }
  .landing-page .card p { margin: 0; font-size: .92rem; color: #374151; line-height: 1.5; }
  .landing-page .kind { background: var(--surface); border: 1px solid var(--border); border-radius: 12px; padding: 16px 18px; }
  .landing-page .kind .tag { display: inline-block; font-size: .72rem; font-weight: 700; letter-spacing: .06em; text-transform: uppercase; padding: 4px 9px; border-radius: 999px; background: #F1F5F9; margin-bottom: 10px; }
  .landing-page .kind.decision .tag { background: #FEF3C7; }
  .landing-page .kind p { margin: 0; font-size: .92rem; color: #374151; }
  .landing-page .agent { background: var(--ink); color: #fff; border-radius: 16px; padding: 30px 32px; display: grid; grid-template-columns: 1.1fr .9fr; gap: 28px; align-items: center; }
  .landing-page .agent h2 { color: #fff; margin: 0 0 10px; }
  .landing-page .agent p { color: #CBD5E1; margin: 0; font-size: .95rem; line-height: 1.55; }
  .landing-page .agent a:focus-visible { outline: 2px solid var(--amber); outline-offset: 2px; }
  .landing-page .cmd { display: block; background: #1E293B; border: 1px solid #334155; border-radius: 10px; padding: 14px 16px; font: 600 .95rem/1.4 ui-monospace, SFMono-Regular, Menlo, monospace; color: #E2E8F0; overflow-wrap: anywhere; text-decoration: none; min-height: 44px; }
  .landing-page .cmd span { color: #94A3B8; }
  .landing-page .agent-ref { margin: 10px 0 0; font-size: .85rem; }
  .landing-page .agent-ref a { color: #CBD5E1; }
  .landing-page .final { text-align: center; padding: 44px 0 12px; }
  .landing-page .final h2 { font-size: 1.7rem; margin-bottom: 10px; }
  .landing-page .final p { color: var(--muted); margin: 0 0 22px; }
  .landing-page footer { margin: 28px 0 0; padding: 0 0 40px; color: var(--muted); font-size: .85rem; }
  .landing-page footer a { display: inline-flex; align-items: center; min-height: 44px; color: var(--muted); text-decoration: none; margin-right: 18px; }
  .landing-page footer a:hover { color: var(--ink); text-decoration: underline; }
  .landing-page .mobile-nav-link { display: none; }
  @media (max-width: 760px) {
    .landing-page .hero { grid-template-columns: 1fr; gap: 28px; padding-top: 18px; }
    .landing-page h1 { font-size: 1.85rem; }
    .landing-page .three, .landing-page .kinds { grid-template-columns: 1fr; }
    .landing-page .agent { grid-template-columns: 1fr; padding: 24px 20px; }
    .landing-page .cta { flex-direction: column; align-items: stretch; gap: 12px; }
    .landing-page .cta .btn { width: 100%; }
    .landing-page .quiet { align-self: flex-start; }
  }
  @media (max-width: 599px) {
    .landing-page .site-tabs a:not(.signin) { display: none; }
    .landing-page .mobile-nav-link { display: inline-flex; }
    .landing-page .site-brand img { width: 140px; }
  }
  .signup-main { max-width: 880px; margin: 0 auto; padding: 0 20px; }
  .signup-page a { color: inherit; }
  .signup-page a:focus-visible, .signup-page button:focus-visible { outline: 2px solid var(--ink); outline-offset: 2px; }
  .signup-page .site-header { border-bottom: 0; margin: 0; padding: 22px 0; display: flex; align-items: center; gap: 20px; }
  .signup-page .site-brand img { width: 160px; height: auto; }
  .signup-page .site-tabs a { display: inline-flex; align-items: center; min-height: 44px; padding: 10px 14px; border-radius: 8px; border: 1px solid #D1D5DB; background: #fff; color: var(--ink); font-weight: 600; font-size: .95rem; text-decoration: none; }
  .signup-page .site-tabs a:hover { background: #F1F5F9; }
  .signup-page .signup-card { max-width: 460px; margin: 26px auto 48px; background: #fff; border: 1px solid var(--border); border-radius: 14px; padding: 30px 30px 26px; box-shadow: 0 1px 2px rgba(15,23,42,.05); }
  .signup-page h1 { font-size: 1.7rem; line-height: 1.15; letter-spacing: -.01em; margin: 0 0 8px; }
  .signup-page .sub { color: #374151; margin: 0 0 20px; font-size: .98rem; }
  .signup-page .promises { list-style: none; margin: 0 0 22px; padding: 0; }
  .signup-page .promises li { display: flex; gap: 10px; align-items: flex-start; padding: 6px 0; font-size: .95rem; }
  .signup-page .tick { flex: 0 0 18px; width: 18px; height: 18px; border-radius: 999px; background: #FEF3C7; display: flex; align-items: center; justify-content: center; margin-top: 3px; }
  .signup-page .tick svg { width: 10px; height: 10px; }
  .signup-page .btn { display: flex; align-items: center; justify-content: center; gap: 10px; width: 100%; min-height: 50px; border-radius: 10px; background: var(--amber); color: var(--ink); font-weight: 700; font-size: 1.02rem; text-decoration: none; border: 0; cursor: pointer; }
  .signup-page .btn:hover { background: var(--amber-hover); }
  .signup-page .btn:active { background: var(--amber-active); }
  .signup-page .btn[aria-disabled="true"] { opacity: .75; pointer-events: none; }
  .signup-page .fine { margin: 12px 0 0; font-size: .84rem; color: var(--muted); line-height: 1.45; }
  .signup-page .fine a { color: var(--ink); }
  .signup-page hr { border: 0; border-top: 1px solid var(--border); margin: 22px 0 16px; }
  .signup-page .alt { text-align: center; font-size: .92rem; color: var(--muted); margin: 0; }
  .signup-page .alt a { color: var(--ink); font-weight: 600; }
  .signup-page .invite { margin: 14px 0 0; text-align: center; font-size: .84rem; color: var(--muted); }
  .signup-page .signin-error { margin: 0 0 12px; padding: 10px 12px; border-radius: 8px; background: #fee2e2; border: 1px solid #fecaca; color: #991b1b; font-size: .9rem; font-weight: 600; }
  .signup-page footer { max-width: 460px; margin: 0 auto 40px; color: var(--muted); font-size: .85rem; }
  .signup-page footer a { display: inline-flex; align-items: center; min-height: 44px; color: var(--muted); margin-right: 18px; text-decoration: none; }
  .signup-page footer a:hover { color: var(--ink); text-decoration: underline; }
  @media (max-width: 520px) {
    .signup-page .signup-card { padding: 24px 20px 22px; border-radius: 12px; }
    .signup-page h1 { font-size: 1.5rem; }
    .signup-page .site-brand img { width: 140px; }
  }
  /* Action-item image attachments */
  .att-strip { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 8px; }
  .att-tile { position: relative; width: 72px; height: 72px; padding: 0; border: 1px solid #E5E7EB; border-radius: 8px; background: #F4F5F7; overflow: hidden; cursor: pointer; display: block; flex: 0 0 auto; }
  .att-tile img { width: 100%; height: 100%; object-fit: cover; object-position: top; display: block; }
  .att-tile .att-fallback { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; padding: 4px; font-size: .68rem; line-height: 1.15; color: #6B7280; text-align: center; background: #F4F5F7; }
  .att-tile .att-fallback[hidden] { display: none; }
  .att-tile.att-tile-error { cursor: default; }
  .att-count-tile { display: flex; align-items: center; justify-content: center; background: #F4F5F7; color: #0F172A; font-weight: 700; font-size: .95rem; }
  .att-tile:focus-visible, .att-lightbox button:focus-visible, .att-upload button:focus-visible, .att-upload input:focus-visible, .att-remove:focus-visible {
    outline: 2px solid #0F172A; outline-offset: 2px; box-shadow: 0 0 0 2px #F5A524;
  }
  .att-lightbox { padding: 0; border: 0; background: transparent; max-width: 100vw; max-height: 100dvh; width: 100vw; height: 100dvh; margin: 0; color: #fff; }
  .att-lightbox::backdrop { background: rgba(15,23,42,.88); }
  .att-lightbox-inner { position: relative; width: 100%; height: 100%; display: flex; flex-direction: column; align-items: center; justify-content: center; padding: 12px; box-sizing: border-box; }
  .att-lightbox-bar { position: absolute; top: 0; left: 0; right: 0; display: flex; align-items: center; justify-content: space-between; padding: 8px 12px; z-index: 2; }
  .att-lightbox-counter { font-size: .9rem; font-weight: 600; }
  .att-lightbox-btn { min-width: 44px; min-height: 44px; padding: 0; border: 1px solid rgba(255,255,255,.35); border-radius: 8px; background: rgba(15,23,42,.55); color: #fff; font: inherit; font-size: 1.25rem; cursor: pointer; display: inline-flex; align-items: center; justify-content: center; }
  .att-lightbox-stage { position: relative; display: flex; align-items: center; justify-content: center; width: 92vw; max-height: 82vh; min-height: 120px; }
  .att-lightbox-stage img { display: block; max-width: 92vw; max-height: 82vh; width: auto; height: auto; object-fit: contain; }
  .att-lightbox-stage img[hidden], .att-lightbox-loading[hidden], .att-lightbox-error[hidden] { display: none; }
  .att-lightbox-loading, .att-lightbox-error { color: #CBD5E1; font-size: .9rem; padding: 24px; text-align: center; }
  .att-lightbox-error .att-lightbox-btn { margin-left: 6px; min-height: 44px; font-size: .9rem; padding: 0 12px; }
  .att-lightbox-prev, .att-lightbox-next { position: absolute; top: 50%; transform: translateY(-50%); z-index: 2; }
  .att-lightbox-prev { left: 10px; }
  .att-lightbox-next { right: 10px; }
  .att-lightbox-prev[hidden], .att-lightbox-next[hidden] { display: none; }
  .att-lightbox-caption { position: absolute; bottom: 12px; left: 12px; right: 12px; margin: 0; color: #fff; font-size: .88rem; line-height: 1.3; text-align: center; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
  .att-upload { grid-column: 1 / -1; display: flex; flex-direction: column; gap: 6px; }
  .att-upload-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
  .att-upload-label { font-size: .85rem; font-weight: 600; color: #374151; }
  .att-count { font-size: .78rem; color: #6B7280; font-weight: 600; }
  .att-dropzone { display: flex; flex-wrap: wrap; align-items: center; justify-content: center; gap: 8px; min-height: 96px; padding: 12px; border: 1px dashed #CBD5E1; border-radius: 10px; background: #F9FAFB; color: #4B5563; font-size: .85rem; text-align: center; }
  .att-dropzone.is-drag { border-color: #0F172A; background: #F1F5F9; }
  .att-dropzone[hidden] { display: none; }
  .att-limit-msg { margin: 0; padding: 12px; border: 1px dashed #CBD5E1; border-radius: 10px; background: #F9FAFB; color: #4B5563; font-size: .85rem; }
  .att-help { margin: 0; color: #6B7280; font-size: .78rem; }
  .att-errors { color: #991B1B; background: #FEE2E2; border: 1px solid #FECACA; border-radius: 8px; padding: 8px 10px; font-size: .82rem; font-weight: 600; }
  .att-errors:empty { display: none; }
  .att-errors p { margin: 2px 0; }
  .att-order-note { margin: 0; color: #6B7280; font-size: .78rem; }
  .att-preview-list { display: flex; flex-direction: column; gap: 8px; }
  .att-preview-row { display: flex; align-items: flex-start; gap: 10px; padding: 8px; border: 1px solid #E5E7EB; border-radius: 8px; background: #fff; }
  .att-preview-thumb { width: 64px; height: 64px; object-fit: cover; object-position: top; border-radius: 6px; border: 1px solid #E5E7EB; flex: 0 0 auto; }
  .att-preview-main { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; gap: 4px; }
  .att-preview-name { font-size: .82rem; font-weight: 600; color: #1F2937; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .att-alt-label { display: flex; flex-direction: column; gap: 3px; font-size: .78rem; font-weight: 600; color: #374151; }
  .att-alt-label input { font-weight: 400; }
  .att-alt-help { margin: 0; color: #6B7280; font-size: .72rem; }
  .att-remove { flex: 0 0 auto; width: 44px; height: 44px; padding: 0; border: 1px solid #FECACA; border-radius: 8px; background: #fff; color: #991B1B; font: inherit; font-size: 1.2rem; cursor: pointer; }
  @media (max-width: 520px) {
    .att-strip { gap: 6px; }
    .att-tile { width: 56px; height: 56px; }
    .att-dropzone { min-height: 88px; }
    .att-dropzone .btn { width: 100%; justify-content: center; min-height: 44px; }
    .att-preview-row { flex-wrap: wrap; }
    .att-preview-main { flex: 1 1 calc(100% - 64px - 44px - 20px); }
    .att-alt-label { flex: 1 1 100%; }
    .att-lightbox-btn { min-width: 48px; min-height: 48px; }
    .att-lightbox-stage { width: 100%; max-height: calc(100dvh - 150px); }
    .att-lightbox-stage img { max-height: calc(100dvh - 150px); max-width: 96vw; }
    .att-lightbox-caption { bottom: 8px; left: 8px; right: 8px; }
  }
  .pf-lock { width: 14px; height: 14px; vertical-align: -2px; margin-right: 4px; flex: 0 0 auto; }
  .pf-pinned { border-left: 4px solid #7c3aed; }
  .pf-badge { background: #ede9fe; color: #5b21b6; }
  .pf-locked-badge { background: #f1f5f9; color: #334155; display: inline-flex; align-items: center; gap: 2px; }
  .pf-locked-badge .pf-lock { margin-right: 0; }
  .pf-pinned-line { font-size: .92rem; font-weight: 600; margin-top: 6px; word-break: break-word; overflow-wrap: anywhere; }
  .pf-row { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; }
  .pf-head { flex: 1 1 260px; min-width: 0; }
  .pf-title { font-weight: 700; }
  .pf-control { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
  .pf-form { display: flex; align-items: center; gap: 10px; margin: 0; flex-wrap: wrap; }
  .pf-switch { position: relative; width: 52px; height: 44px; border: 0; background: transparent; padding: 0; cursor: pointer; flex: 0 0 auto; }
  .pf-switch::before { content: ""; position: absolute; left: 0; top: 50%; transform: translateY(-50%); width: 52px; height: 30px; border-radius: 999px; background: #e2e8f0; border: 1px solid #cbd5e1; box-sizing: border-box; }
  .pf-switch .pf-knob { position: absolute; left: 3px; top: 50%; transform: translateY(-50%); width: 24px; height: 24px; border-radius: 50%; background: #fff; box-shadow: 0 1px 2px rgba(0,0,0,.2); }
  .pf-switch.is-on::before, .pf-switch[aria-checked="true"]::before { background: #1d4ed8; border-color: #1d4ed8; }
  .pf-switch.is-on .pf-knob, .pf-switch[aria-checked="true"] .pf-knob { left: 25px; }
  .pf-switch:disabled { opacity: .55; cursor: not-allowed; }
  .pf-switch:focus-visible { outline: 2px solid #F5A524; outline-offset: 2px; }
  .pf-switch-label { font-weight: 600; }
  .pf-no-agent { color: #92400e; font-size: .82rem; font-weight: 600; }
  .pf-dialog[open] { position: static; margin: 14px 0 0; max-width: 100%; border: 1px solid #f59e0b; border-radius: 12px; padding: 16px; background: #fffbeb; }
  .pf-blast { margin: 6px 0 12px; }
  .pf-confirm-actions { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
  .pf-confirm-actions .btn { min-height: 44px; }
  .pf-run { margin-top: 10px; }
  .pf-run > summary { font-size: .9rem; }
  .pf-metrics { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 10px; margin-top: 8px; }
  .pf-metric { background: #fff; border: 1px solid #e5e7eb; border-radius: 12px; padding: 12px; }
  .pf-metric-n { display: block; font-size: 1.4rem; font-weight: 700; }
  .pf-metric-label { color: #6b7280; font-size: .78rem; }
  .pf-brief { background: #eff6ff; border: 1px solid #bfdbfe; border-radius: 10px; padding: 8px 12px; margin: 8px 0; font-size: .9rem; }
  .pf-excluded { margin-top: 6px; }
  .pf-next-scan { margin-top: 10px; }
  .pf-detail-actions { margin-top: 12px; }
  .pf-detail-actions .btn { min-height: 44px; }
  .pf-standing { margin-top: 12px; }
  .pf-card .meta a, .pf-detail .meta a { color: #1d4ed8; }
`;

const FLASH_OK_CODES = new Set(['answered', 'answered_text', 'done', 'deferred', 'dropped', 'task_created', 'bumped', 'context_saved', 'context_removed', 'goal_created', 'goal_updated', 'goal_done', 'goal_dropped', 'goal_paused', 'goal_resumed', 'priority_updated', 'crew_imported', 'pull_forward_enabled', 'pull_forward_disabled', 'kpi_created', 'kpi_recorded', 'report_schedule_saved']);
const FLASH_ERR_CODES = new Set([
  'already_answered',
  'empty_answer',
  'unknown_option',
  'reason_required',
  'bad_defer',
  'bad_request',
  'not_found',
]);

function displayOptions(options) {
  if (!Array.isArray(options)) return [];
  return options.map((raw, i) => {
    try {
      return normalizeOption(raw, i);
    } catch {
      return { key: String(raw ?? ''), label: String(raw ?? '') };
    }
  });
}

async function flashHtml(ws, url) {
  const code = url.searchParams.get('flash');
  if (!code || (!FLASH_OK_CODES.has(code) && !FLASH_ERR_CODES.has(code))) return '';
  const itemId = url.searchParams.get('item');
  const item = itemId ? await ws.getActionItemRow(itemId) : null;
  let message = '';

  if (code === 'answered') {
    if (item) {
      const opt = findOption(parseJson(item.options, []), item.answer_option);
      const label = opt ? opt.label : (item.answer_option || item.answer || '');
      message = `Answered: ${item.headline} — ${label}`;
    } else {
      message = 'Answered';
    }
  } else if (code === 'answered_text') {
    message = 'Answer sent';
  } else if (code === 'done') {
    if (item && item.answer && item.answer !== 'done') {
      message = `Sent back to agent: ${item.answer}`;
    } else if (item && item.answer_note) {
      message = `Marked done: ${item.answer_note}`;
    } else {
      message = 'Marked done';
    }
  } else if (code === 'deferred') {
    message = item
      ? `Deferred: ${item.headline} until ${fmtTime(item.deferred_until)}`
      : 'Deferred';
  } else if (code === 'dropped') {
    message = item ? `Dropped: ${item.headline}` : 'Dropped';
  } else if (code === 'already_answered') {
    if (item && item.status === 'dropped') {
      message = `Already dropped: ${item.drop_reason || ''}`;
    } else if (item) {
      message = `Already answered: ${item.answer || ''}`;
    } else {
      message = 'Already answered';
    }
  } else if (code === 'empty_answer') {
    message = 'Answer cannot be empty';
  } else if (code === 'unknown_option') {
    message = 'That option is not available for this item';
  } else if (code === 'reason_required') {
    message = 'A reason is required to drop an item';
  } else if (code === 'bad_defer') {
    message = 'Choose a defer time between 1 and 720 hours';
  } else if (code === 'not_found') {
    message = 'Action item not found';
  } else if (code === 'task_created') {
    const taskId = url.searchParams.get('task');
    const task = taskId ? await ws.getTaskRow(taskId) : null;
    if (task) {
      message = task.state === 'blocked_on_owner'
        ? `Task added and blocked on owner: ${task.title}`
        : `Task added: ${task.title}`;
    } else {
      message = 'Task added';
    }
  } else if (code === 'bumped') {
    const taskId = url.searchParams.get('task');
    const task = taskId ? await ws.getTaskRow(taskId) : null;
    message = task ? `Bumped to now: ${task.title}` : 'Task bumped to now';
  } else if (code === 'context_saved') {
    message = 'Context4 context saved.';
  } else if (code === 'context_removed') {
    message = 'Context4 context removed.';
  } else if (code === 'pull_forward_enabled') {
    message = 'Pull forward mode enabled. The locked goal and nightly scan are ready.';
  } else if (code === 'pull_forward_disabled') {
    message = 'Pull forward mode disabled. The goal and scan are archived; history stays.';
  } else if (code === 'goal_created') {
    message = 'Goal created';
  } else if (code === 'goal_updated') {
    message = 'Goal updated';
  } else if (code === 'goal_done') {
    message = 'Goal marked done';
  } else if (code === 'goal_dropped') {
    message = 'Goal dropped';
  } else if (code === 'goal_paused') {
    message = 'Goal paused';
  } else if (code === 'goal_resumed') {
    message = 'Goal resumed';
  } else if (code === 'priority_updated') {
    message = 'Priority updated';
  } else if (code === 'crew_imported') {
    message = 'Crew imported into your workspace.';
  } else if (code === 'kpi_created') {
    message = 'KPI added';
  } else if (code === 'kpi_recorded') {
    message = 'KPI value recorded';
  } else if (code === 'report_schedule_saved') {
    message = 'Report schedule saved';
  } else {
    message = 'Could not update that item';
  }

  const cls = FLASH_ERR_CODES.has(code) ? 'err' : 'ok';
  return `<div class="banner ${cls} flash">${esc(message)}</div>`;
}

function hiddenCsrf(ctx) {
  return ctx && ctx.csrf ? `<input type="hidden" name="_csrf" value="${esc(ctx.csrf)}">` : '';
}

function lockIconSvg() {
  return `<svg class="pf-lock" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false"><path fill="currentColor" d="M4.5 7V5.5a3.5 3.5 0 0 1 7 0V7h.5a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V8a1 1 0 0 1 1-1h.5Zm1.5 0h4V5.5a2 2 0 0 0-4 0V7Z"/></svg>`;
}

function pullForwardWorkspaceId(ws, ctx = {}) {
  return (ctx.workspace && ctx.workspace.id) || ws.workspaceId || DEFAULT_WORKSPACE;
}

function nextPullForwardScanAt(nowIsoStr = nowIso()) {
  const d = new Date(nowIsoStr);
  const next = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 3, 0, 0, 0));
  if (next.getTime() <= d.getTime()) next.setUTCDate(next.getUTCDate() + 1);
  return next.toISOString();
}

function countActiveAgents(tasks = [], hb = null) {
  const heartbeats = hb && hb.last_heartbeat ? [hb.last_heartbeat] : [];
  return activeAgentsFrom({ tasks, heartbeats }).length;
}

async function loadPullForwardRuns(ws, ctx = {}) {
  if (ws && typeof ws.listPullForwardRuns === 'function') {
    try {
      const rows = await ws.listPullForwardRuns({ limit: 30 });
      if (Array.isArray(rows)) return rows.slice(0, 30);
    } catch {
      // fall through to whatever the workspace row carries
    }
  }
  const carried = ctx.workspace && ctx.workspace.pull_forward_runs;
  return Array.isArray(carried) ? carried.slice(0, 30) : [];
}

function normalizePullForwardState(raw, { runs = [] } = {}) {
  const state = raw && typeof raw === 'object' ? raw : {};
  const active = Number.isFinite(Number(state.active_agent_count)) ? Number(state.active_agent_count) : 0;
  return {
    enabled: Boolean(state.enabled),
    active_agent_count: active,
    can_enable: state.can_enable === undefined ? active > 0 : Boolean(state.can_enable),
    mode_goal: state.mode_goal || null,
    standing_task: state.standing_task || null,
    next_scan_at: state.next_scan_at || null,
    last_run: state.last_run || runs[0] || null,
    runs: Array.isArray(state.runs) ? state.runs : runs,
    brief_line: state.brief_line || null,
    metrics: state.metrics || null,
  };
}

async function loadPullForwardState(ws, ctx = {}) {
  const wid = pullForwardWorkspaceId(ws, ctx);
  let workspace = ctx.workspace;
  if (!workspace && typeof store.resolveWorkspace === 'function') {
    try {
      workspace = await store.resolveWorkspace(wid);
    } catch {
      workspace = null;
    }
  }
  const runs = await loadPullForwardRuns(ws, ctx);
  if (ws && typeof ws.pullForwardStatus === 'function') {
    try {
      const raw = await ws.pullForwardStatus();
      if (raw && typeof raw === 'object') {
        const state = normalizePullForwardState(raw, { runs });
        state.last_run = state.last_run || runs[0] || null;
        if (!state.brief_line && state.last_run) state.brief_line = briefLineForRun(state.last_run);
        if (typeof ws.pullForwardMetrics === 'function') {
          try {
            state.metrics = await ws.pullForwardMetrics({ now: nowIso() });
          } catch {
            state.metrics = null;
          }
        }
        return state;
      }
    } catch {
      // fall through to a derived view
    }
  }
  const goals = await ws.listGoals();
  const modeGoal = goals.find((goal) => isModeGoal(goal)) || null;
  const tasks = await ws.listAllTasksOrdered();
  const hb = await ws.heartbeatStatus({ includeDue: false });
  const activeAgentCount = countActiveAgents(tasks, hb);
  const standingTask = tasks.find((task) => task && task.system_key === 'pull_forward_scan') || null;
  return normalizePullForwardState({
    enabled: Boolean((workspace && workspace.pull_forward_mode) || modeGoal),
    active_agent_count: activeAgentCount,
    can_enable: activeAgentCount > 0,
    mode_goal: modeGoal,
    standing_task: standingTask,
    next_scan_at: nextPullForwardScanAt(),
    last_run: runs[0] || null,
    brief_line: workspace && workspace.pull_forward_brief_line,
  }, { runs });
}

async function applyPullForwardToggle(ws, ctx, action, { actor = null, now = nowIso() } = {}) {
  const fn = action === 'enable'
    ? (ws && (ws.enablePullForward || ws.enablePullForwardMode))
    : (ws && (ws.disablePullForward || ws.disablePullForwardMode));
  if (typeof fn !== 'function') {
    throw new HttpError(503, 'Pull forward mode is not available on this server yet.', undefined, 'pull_forward_unavailable');
  }
  return fn.call(ws, { actor, now });
}

function renderPullForwardConfirm(ctx, action) {
  const base = ctx.base || '';
  const isEnable = action === 'enable';
  const title = isEnable ? 'Enable Pull forward mode?' : 'Disable Pull forward mode?';
  const text = isEnable ? PF_BLAST_RADIUS : PF_DISABLE_CONFIRM;
  const button = isEnable ? 'Enable Pull forward mode' : 'Disable Pull forward mode';
  return `<dialog open class="pf-dialog" aria-labelledby="pf-confirm-title">
    <h3 id="pf-confirm-title">${esc(title)}</h3>
    <p class="pf-blast">${esc(text)}</p>
    <form method="post" action="${base}/settings/pull-forward/${action}" class="pf-confirm-actions">
      ${hiddenCsrf(ctx)}
      <input type="hidden" name="confirm" value="1">
      <button type="submit" class="btn primary" autofocus>${esc(button)}</button>
      <a class="btn" href="${base}/settings#pull-forward">Cancel</a>
    </form>
  </dialog>`;
}

function renderPullForwardSettingsCard(pf, ctx, confirm = null) {
  const base = ctx.base || '';
  const enabled = Boolean(pf.enabled);
  const canEnable = pf.can_enable !== false && Number(pf.active_agent_count || 0) > 0;
  const action = enabled ? 'disable' : 'enable';
  const lastRun = pf.last_run || (pf.runs && pf.runs[0]) || null;
  const goalId = pf.mode_goal && pf.mode_goal.id;
  const goalLink = enabled && goalId
    ? ` · <a href="${base}/goals/${encodeURIComponent(goalId)}">Open locked goal</a>`
    : '';
  const detail = enabled
    ? `Nightly scan at ${PF_SCAN_TIME} UTC · ${esc(lastScanText(lastRun))}${goalLink}`
    : 'When on, creates one locked goal and one nightly scan. Off by default.';
  const status = enabled ? '<span class="badge pf-on">On</span>' : '<span class="badge">Off</span>';

  let control;
  if (!canEnable && !enabled) {
    control = `<div class="pf-form">
      <button type="button" class="pf-switch" role="switch" aria-checked="false" aria-labelledby="pf-switch-label" aria-describedby="pf-no-agent" disabled><span class="pf-knob" aria-hidden="true"></span></button>
      <div>
        <div id="pf-switch-label" class="pf-switch-label">${esc(PF_SWITCH_LABEL)}</div>
        <div id="pf-no-agent" class="pf-no-agent">Add an agent first</div>
      </div>
    </div>`;
  } else {
    control = `<form method="post" action="${base}/settings/pull-forward/${action}" class="pf-form">
      ${hiddenCsrf(ctx)}
      <button type="submit" class="pf-switch${enabled ? ' is-on' : ''}" role="switch" aria-checked="${enabled}" aria-labelledby="pf-switch-label"><span class="pf-knob" aria-hidden="true"></span></button>
      <span id="pf-switch-label" class="pf-switch-label">${esc(PF_SWITCH_LABEL)}</span>
    </form>`;
  }

  return `<h2 id="experiments">Experiments</h2>
  <div class="card pf-card" id="pull-forward">
    <div class="pf-row">
      <div class="pf-head">
        <div class="pf-title">Pull forward mode</div>
        <div class="meta">${detail}</div>
      </div>
      <div class="pf-control">${status}${control}</div>
    </div>
    ${confirm ? renderPullForwardConfirm(ctx, confirm) : ''}
  </div>`;
}

function pinnedGoalRowHtml(goalRow, state, base = '') {
  const lastRun = state && (state.last_run || (state.runs && state.runs[0])) || null;
  return `<div class="card goal-card pf-pinned" id="goal-${esc(goalRow.id)}">
    <div class="row">
      <a class="goal-title" href="${base}/goals/${encodeURIComponent(goalRow.id)}">${lockIconSvg()}<span class="sr-only">Locked goal: </span>${esc(goalRow.title || PF_GOAL_TITLE)}</a>
      <span class="badge pf-badge">Experimental</span>
    </div>
    <div class="pf-pinned-line">${esc(pinnedSummary(lastRun))}</div>
    <div class="meta">Locked by the workspace switch · <a href="${base}/settings#pull-forward">Change in Settings</a></div>
  </div>`;
}

function skippedSummaryHtml(run) {
  const skipped = run && run.skipped;
  const obj = typeof skipped === 'string' ? parseJson(skipped, {}) : (skipped || {});
  const entries = Object.entries(obj || {}).filter(([, n]) => Number(n) > 0);
  if (!entries.length) return '';
  const parts = entries.map(([reason, n]) => `${esc(reason)}: ${esc(String(n))}`).join(' · ');
  return `<div class="meta pf-skipped">Skipped — ${parts}</div>`;
}

function runHistoryHtml(runs = []) {
  if (!runs.length) return '<div class="empty">No scans have run yet.</div>';
  return runs.slice(0, 30).map((run) => {
    const moves = movedList(run);
    const runId = run.run_id || run.id || '—';
    const body = moves.length
      ? `<div class="table-wrap"><table class="task-table pf-moves">
          <thead><tr><th>Task</th><th>From</th><th>To</th><th>Run id</th></tr></thead>
          <tbody>${moves.map((move) => `<tr>
            <td data-label="Task">${esc(move.title || move.task_title || move.task_id || '')}</td>
            <td data-label="From">${esc(fmtHumanTime(move.from || move.from_next_check_at))}</td>
            <td data-label="To">${esc(fmtHumanTime(move.to || move.to_next_check_at))}</td>
            <td data-label="Run id"><code>${esc(move.run_id || runId)}</code></td>
          </tr>`).join('')}</tbody>
        </table></div>`
      : '<div class="meta">No tasks moved in this run.</div>';
    const deferred = Array.isArray(run.deferred_cap) && run.deferred_cap.length
      ? `<div class="meta pf-deferred">Deferred by cap: ${esc(String(run.deferred_cap.length))}</div>`
      : '';
    const late = Number(run.late_by_minutes) > 0
      ? `<div class="meta">Late by ${esc(String(run.late_by_minutes))} min</div>`
      : '';
    return `<details class="pf-run">
      <summary>${esc(runSummaryLabel(run))} · run <code>${esc(runId)}</code></summary>
      ${body}
      ${skippedSummaryHtml(run)}
      ${deferred}
      ${late}
    </details>`;
  }).join('');
}

function movedTasksTableHtml(runs = []) {
  const rows = [];
  for (const run of runs) {
    const runId = run.run_id || run.id || '';
    for (const move of movedList(run)) {
      rows.push({ ...move, run_id: move.run_id || runId, at: run.started_at || run.created_at, trigger: run.trigger });
    }
  }
  if (!rows.length) return '<div class="empty">No tasks have been moved yet.</div>';
  return `<div class="table-wrap"><table class="task-table pf-moved-tasks">
    <thead><tr><th>Task</th><th>Was</th><th>Now</th><th>Run id</th><th>History</th></tr></thead>
    <tbody>${rows.map((move) => `<tr>
      <td data-label="Task">${esc(move.title || move.task_title || move.task_id || '')}</td>
      <td data-label="Was">${esc(fmtHumanTime(move.from || move.from_next_check_at))}</td>
      <td data-label="Now">${esc(fmtHumanTime(move.to || move.to_next_check_at))}</td>
      <td data-label="Run id"><code>${esc(move.run_id)}</code></td>
      <td data-label="History">${esc(pulledForwardEventLabel(move))}</td>
    </tr>`).join('')}</tbody>
  </table></div>`;
}

function pullForwardMetricsHtml(runs, state) {
  const metrics = computeMetrics(runs, state && state.metrics);
  return `<div class="pf-metrics">
    <div class="pf-metric"><span class="pf-metric-n">${esc(String(metrics.tasks_moved))}</span><span class="pf-metric-label">Tasks moved</span></div>
    <div class="pf-metric"><span class="pf-metric-n">${esc(formatDurationCompact(metrics.lead_time_seconds))}</span><span class="pf-metric-label">Lead time recovered</span></div>
    <div class="pf-metric"><span class="pf-metric-n">${esc(formatPercent(metrics.bounce_rate))}</span><span class="pf-metric-label">Bounce rate</span></div>
    <div class="pf-metric"><span class="pf-metric-n">${esc(String(metrics.goals_with_slack))}</span><span class="pf-metric-label">Goals with slack</span></div>
  </div>`;
}

function goalReportsHtml(runs = []) {
  const reports = goalReportsForRuns(runs);
  if (!reports.length) {
    return '<div class="empty">No goal-level reports from recent scans.</div>';
  }
  return `<div class="card pf-goal-reports">
    <div class="meta">Report only. Target dates never change automatically.</div>
    <ul class="pf-report-list">${reports.map((report) => `<li>
      <strong>${esc(report.title || report.goal_id)}</strong>
      — ${esc(report.message)}
      ${report.target_date ? `<span class="meta">(target ${esc(report.target_date)})</span>` : ''}
    </li>`).join('')}</ul>
  </div>`;
}

async function handlePullForwardToggleForm(res, { ws, workspace, ctx, action, form, actor = null }) {
  const state = await loadPullForwardState(ws, ctx);
  if (action === 'enable' && (state.can_enable === false || Number(state.active_agent_count || 0) === 0)) {
    const html = await renderSettingsPage(workspace, ctx, { error: 'Add an agent first', pullForward: state });
    sendHtml(res, 409, html);
    return;
  }
  if (form.confirm !== '1') {
    const html = await renderSettingsPage(workspace, ctx, { pullForward: state, confirm: action });
    sendHtml(res, 200, html);
    return;
  }
  try {
    await applyPullForwardToggle(ws, ctx, action, { actor, now: nowIso() });
  } catch (err) {
    if (err instanceof HttpError && (err.code === 'no_active_agent' || err.code === 'pull_forward_unavailable')) {
      const html = await renderSettingsPage(workspace, ctx, {
        error: err.code === 'no_active_agent' ? 'Add an agent first' : err.message,
        pullForward: state,
      });
      sendHtml(res, err.status, html);
      return;
    }
    throw err;
  }
  const flash = action === 'enable' ? 'pull_forward_enabled' : 'pull_forward_disabled';
  sendRedirect(res, `${ctx.base || ''}/settings?flash=${flash}`, 303);
}

function productSwitcherHtml(hosted = false, current = 'tasks') {
  if (!hosted) return '';
  return `<details class="product-menu">
    <summary class="product-toggle">Products</summary>
    <div class="product-panel">
      ${productMenuLinksHtml({ current, hrefs: { tasks: `https://${TASKS_HOST}`, spaces: SPACES_URL, flows: FLOWS_URL } })}
    </div>
  </details>`;
}

function siteHeaderHtml({ tabs, active = '', menu = '', hosted = false, extra = '', currentProduct = 'tasks' }) {
  const tabHtml = tabs.map((tab) => (
    `<a href="${esc(tab.href)}"${tab.id === active ? ' aria-current="page"' : ''}>${esc(tab.label)}${tab.badge ? `<span class="nav-badge">${esc(String(tab.badge))}</span>` : ''}</a>`
  )).join('\n    ');
  const menuHtml = menu
    ? `<details class="overflow-menu">
    <summary class="overflow-toggle">More</summary>
    <div class="overflow-panel">
      ${menu}
    </div>
  </details>`
    : '';
  const productsHtml = productSwitcherHtml(hosted, currentProduct);
  const actionsHtml = productsHtml || menuHtml
    ? `<div class="header-actions">
    ${productsHtml}
    ${menuHtml}
  </div>`
    : '';
  return `<header class="site-header">
  <a class="site-brand" href="/" aria-label="Tenon home"><img src="/logo.svg" alt="" width="240" height="64"></a>
  <nav class="site-tabs" aria-label="Primary">
    ${tabHtml}
    ${extra}
  </nav>
  ${actionsHtml}
</header>`;
}

// "Only mine" is a filter on the list it filters, not a nav control: rendered in
// the page body next to each list's chips (goal chips on Work log / Next work,
// the queue chips on Decisions). Same link + localStorage + aria-pressed as before.
function mineToggleHtml(ctx, { chipClass = 'goal-chip' } = {}) {
  if (!AUTH_ON) return '';
  const mine = Boolean(ctx?.mine);
  const base = ctx?.base || '';
  const href = ctx.mineHref || `${base}/${mine ? '' : '?mine=1'}`;
  const cls = chipClass === 'goal-chip'
    ? `goal-chip${mine ? ' active' : ''}`
    : `${chipClass}${mine ? ' active' : ''}`;
  return `<a class="${cls}" data-mine-toggle data-mine-workspace="${esc(ctx.workspace?.slug || '')}" href="${esc(href)}" aria-pressed="${mine ? 'true' : 'false'}"><span aria-hidden="true">👤</span> Only mine</a>`;
}

function hostedNavHtml(ctx, active = '') {
  const base = ctx?.base || '';
  const mine = Boolean(ctx?.mine);
  const tabs = [
    { id: 'goals', href: `${base}/`, label: 'Goals' },
    { id: 'decisions', href: `${base}/decisions`, label: 'Decisions' },
    { id: 'work-log', href: `${base}/work-log`, label: 'Work log' },
    { id: 'next-work', href: `${base}/next-work`, label: 'Next work' },
  ];
  if (ctx?.hosted) {
    tabs.push({
      id: 'settings',
      href: ctx.isOwner ? `${base}/settings` : `${base}/settings/keys`,
      label: 'Settings',
    });
  }
  // Inbox (the decisions surface) leads the workspace nav; the route stays /decisions.
  // Done as a reorder so the tab list itself stays the single ordered literal.
  {
    const idx = tabs.findIndex((t) => t.id === 'decisions');
    if (idx > 0) {
      const [inbox] = tabs.splice(idx, 1);
      inbox.label = 'Inbox';
      tabs.unshift(inbox);
    } else if (idx === 0) {
      tabs[0].label = 'Inbox';
    }
  }
  if (mine) {
    for (const tab of tabs) {
      if (tab.id !== 'settings') tab.href = `${tab.href}${tab.href.includes('?') ? '&' : '?'}mine=1`;
    }
  }
  if (ctx?.hosted && ctx.decisionsBadge) {
    const d = tabs.find((t) => t.id === 'decisions');
    if (d) d.badge = ctx.decisionsBadge;
  }
  if (!ctx || !ctx.hosted) {
    const menu = `<a href="/agents.md">Agent docs</a>
      <a href="${FEEDBACK_URL}" target="_blank" rel="noopener">Feedback</a>`;
    return siteHeaderHtml({ tabs, active, menu });
  }
  const ownerLinks = ctx.isOwner
    ? `<a href="${base}/settings/members">Members</a>
      <a href="${base}/invites">Invites</a>`
    : '';
  const who = ctx.user ? esc(ctx.user.email || '') : '';
  const menu = `${ownerLinks}
    <a href="${base}/settings/keys">API keys</a>
    <a href="${base}/export">Export data</a>
    <a href="/agents.md">Agent docs</a>
    <a href="${FEEDBACK_URL}" target="_blank" rel="noopener">Feedback</a>
    <span class="menu-workspace">${esc(ctx.workspace?.name || 'Workspace')}</span>
    <span class="menu-user">${who}</span>
    <form method="post" action="/logout" class="menu-form">
      ${hiddenCsrf(ctx)}
      <button type="submit" class="menu-button">Sign out</button>
    </form>`;
  return siteHeaderHtml({ tabs, active, menu, hosted: true, currentProduct: ctx?.product === 'flows' ? 'flows' : 'tasks' });
}

function flowsProductNavHtml(ctx, active = 'flows') {
  const base = ctx?.base || '';
  const tabs = [
    { id: 'flows', href: `${base}/flows`, label: 'Flows' },
    { id: 'runs', href: `${base}/flows/runs`, label: 'Runs' },
  ];
  if (!ctx?.hosted) return siteHeaderHtml({ tabs, active });
  const who = ctx.user ? esc(ctx.user.email || '') : '';
  const menu = `<a href="${base}/settings/keys">API keys</a>
    <a href="/agents.md">Agent docs</a>
    <span class="menu-workspace">${esc(ctx.workspace?.name || 'Workspace')}</span>
    <span class="menu-user">${who}</span>
    <form method="post" action="/logout" class="menu-form">
      ${hiddenCsrf(ctx)}
      <button type="submit" class="menu-button">Sign out</button>
    </form>`;
  return siteHeaderHtml({ tabs, active, menu, hosted: true, currentProduct: 'flows' });
}

function actionControls(item, returnPath, ctx = {}) {
  const id = encodeURIComponent(item.id);
  const base = ctx.base || '';
  const hidden = `<input type="hidden" name="return" value="${esc(returnPath)}">${hiddenCsrf(ctx)}`;
  const options = displayOptions(item.options);
  let kind = item.kind || (options.length > 0 ? 'decision' : 'info');
  if (kind === 'decision' && options.length === 0) kind = 'info';

  let main = '';
  if (kind === 'decision') {
    main = `<form method="post" action="${base}/ui/action-items/${id}/answer" class="action-form">
      ${hidden}
      <textarea name="note" maxlength="4000" rows="2" placeholder="Add a comment (optional)"></textarea>
      <div class="option-list">
        ${options.map((opt) => `<button type="submit" name="option" value="${esc(opt.key)}" class="btn option-btn">
          <span class="opt-label">${esc(opt.label)}</span>
          ${opt.recommended ? '<span class="rec-badge">Recommended</span>' : ''}
          ${opt.consequence ? `<span class="opt-consequence">${esc(opt.consequence)}</span>` : ''}
        </button>`).join('')}
      </div>
    </form>
    <details class="other">
      <summary>Other answer…</summary>
      <form method="post" action="${base}/ui/action-items/${id}/answer" class="action-form">
        ${hidden}
        <textarea name="answer" required maxlength="4000" rows="3" placeholder="Type your answer"></textarea>
        <button type="submit" class="btn">Send answer</button>
      </form>
    </details>`;
  } else if (kind === 'action') {
    main = `<form method="post" action="${base}/ui/action-items/${id}/answer" class="action-form">
      ${hidden}
      <textarea name="note" maxlength="4000" rows="2" placeholder="Add a note (optional)"></textarea>
      <button type="submit" class="btn primary">I did it</button>
    </form>
    <details class="other">
      <summary>Can't do this? Send it back</summary>
      <form method="post" action="${base}/ui/action-items/${id}/answer" class="action-form">
        ${hidden}
        <textarea name="answer" required maxlength="4000" rows="3" placeholder="Tell the agent what you need first"></textarea>
        <button type="submit" class="btn">Send back to agent</button>
      </form>
    </details>`;
  } else {
    main = `<form method="post" action="${base}/ui/action-items/${id}/answer" class="action-form">
      ${hidden}
      <textarea name="answer" required maxlength="4000" rows="3" placeholder="Your answer"></textarea>
      <button type="submit" class="btn primary">Send answer</button>
    </form>`;
  }

  const more = `<details class="more">
    <summary>More</summary>
    <div class="more-body">
      <form method="post" action="${base}/ui/action-items/${id}/defer" class="inline-form">
        ${hidden}
        <span class="more-label">Defer</span>
        <button type="submit" name="defer_hours" value="4" class="btn small">+4h</button>
        <button type="submit" name="defer_hours" value="24" class="btn small">+1 day</button>
        <button type="submit" name="defer_hours" value="72" class="btn small">+3 days</button>
      </form>
      <form method="post" action="${base}/ui/action-items/${id}/drop" class="inline-form drop-form">
        ${hidden}
        <input type="text" name="reason" required maxlength="1000" placeholder="Reason for dropping (required)">
        <button type="submit" class="btn small danger">Drop</button>
      </form>
    </div>
  </details>`;

  return `<div class="controls">${main}${more}</div>`;
}

const REFRESH_SCRIPT_BODY = `
(function () {
  function busy() {
    if (document.querySelector('#attachment-lightbox[open]')) return true;
    var el = document.activeElement;
    if (el && /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)) return true;
    var fields = document.querySelectorAll('textarea, input[type="text"], input[type="search"]');
    for (var i = 0; i < fields.length; i++) {
      if (fields[i].value && fields[i].value.trim() !== '') return true;
    }
    var fileInputs = document.querySelectorAll('input[type="file"]');
    for (var j = 0; j < fileInputs.length; j++) {
      if (fileInputs[j].files && fileInputs[j].files.length) return true;
    }
    return false;
  }
  setInterval(function () {
    if (!busy()) location.reload();
  }, 60000);
  document.addEventListener('submit', function (e) {
    var form = e.target;
    if (form && form.dataset) {
      if (form.dataset.submitting === '1') {
        e.preventDefault();
        return;
      }
      form.dataset.submitting = '1';
    }
    var btn = e.submitter;
    if (btn) {
      setTimeout(function () { btn.disabled = true; }, 0);
    }
  }, true);
})();
`;
const REFRESH_SCRIPT = `<script>${REFRESH_SCRIPT_BODY}</script>`;

// Optional analytics. GTM takes precedence over GA so a container that already
// loads GA4 never double-counts page views. Invalid ids are ignored (treated as unset).
const GTM_ID = (() => {
  const raw = String(process.env.TENON_GTM_ID || '').trim();
  if (!raw) return null;
  return /^GTM-[A-Z0-9]+$/.test(raw) ? raw : null;
})();
const GA_ID = (() => {
  const raw = String(process.env.TENON_GA_ID || '').trim();
  if (!raw) return null;
  return /^G-[A-Z0-9]+$/.test(raw) ? raw : null;
})();

const GTM_SCRIPT_BODY = GTM_ID ? `
window.dataLayer = window.dataLayer || [];
function gtag(){dataLayer.push(arguments);}
gtag('consent', 'default', {ad_storage:'denied',ad_user_data:'denied',ad_merchant_center:'denied',ad_personalization:'denied',analytics_storage:'denied'});
(function(w,d,s,l,i){w[l]=w[l]||[];w[l].push({'gtm.start':
new Date().getTime(),event:'gtm.js'});var f=d.getElementsByTagName(s)[0],
j=d.createElement(s),dl=l!='dataLayer'?'&l='+l:'';j.async=true;j.src=
'https://www.googletagmanager.com/gtm.js?id='+i+dl;f.parentNode.insertBefore(j,f);
})(window,document,'script','dataLayer','${GTM_ID}');
` : null;

const GA_SCRIPT_BODY = GA_ID ? `
window.dataLayer = window.dataLayer || [];
function gtag(){dataLayer.push(arguments);}
gtag('consent', 'default', {ad_storage:'denied',ad_user_data:'denied',ad_merchant_center:'denied',ad_personalization:'denied',analytics_storage:'denied'});
gtag('js', new Date());
gtag('config', '${GA_ID}');
` : null;

const GTM_SCRIPT_SHA256 = GTM_SCRIPT_BODY
  ? crypto.createHash('sha256').update(GTM_SCRIPT_BODY, 'utf8').digest('base64')
  : null;
const GA_SCRIPT_SHA256 = GA_SCRIPT_BODY
  ? crypto.createHash('sha256').update(GA_SCRIPT_BODY, 'utf8').digest('base64')
  : null;

const CONSENT_SCRIPT_TAG = (GTM_ID || GA_ID)
  ? '<script src="/assets/consent.js"></script>'
  : '';

const ANALYTICS_HEAD_HTML = (GTM_ID
  ? `<script>${GTM_SCRIPT_BODY}</script>`
  : GA_ID
    ? `<script>${GA_SCRIPT_BODY}</script>
<script async src="https://www.googletagmanager.com/gtag/js?id=${GA_ID}"></script>`
    : '') + (CONSENT_SCRIPT_TAG ? `\n${CONSENT_SCRIPT_TAG}` : '');
const ANALYTICS_BODY_HTML = GTM_ID
  ? `<noscript><iframe src="https://www.googletagmanager.com/ns.html?id=${GTM_ID}" height="0" width="0" style="display:none;visibility:hidden"></iframe></noscript>`
  : '';

const CONSENT_BANNER_HTML = (GTM_ID || GA_ID)
  ? `<section class="consent-banner" id="tenon-consent-banner" role="region" aria-label="Cookie consent">
  <p>We use Google Analytics to understand how this site is used. You can accept or keep only the cookies needed to sign in.</p>
  <div class="consent-actions">
    <button type="button" class="btn consent-btn" data-consent="granted">Accept analytics</button>
    <button type="button" class="btn consent-btn" data-consent="denied">Necessary only</button>
    <a href="/privacy">Privacy</a>
  </div>
</section>`
  : '';
const COOKIE_SETTINGS_LINK = (GTM_ID || GA_ID)
  ? '<a href="/privacy" data-cookie-settings>Cookie settings</a>'
  : '';
const CONSENT_JS = `(function () {
  'use strict';
  var KEY = 'tenon_consent';
  function stored() {
    try { return window.localStorage.getItem(KEY); } catch (e) { return null; }
  }
  function save(value) {
    try { window.localStorage.setItem(KEY, value); } catch (e) {}
  }
  function clear() {
    try { window.localStorage.removeItem(KEY); } catch (e) {}
  }
  function updateConsent(value) {
    if (typeof window.gtag === 'function') {
      window.gtag('consent', 'update', {analytics_storage: value});
    }
  }
  function clearAnalyticsCookies() {
    try {
      var raw = document.cookie ? document.cookie.split(';') : [];
      var host = window.location && window.location.hostname ? window.location.hostname : '';
      for (var i = 0; i < raw.length; i++) {
        var name = raw[i].split('=')[0].trim();
        if (name === '_ga' || name.indexOf('_ga_') === 0) {
          document.cookie = name + '=; Max-Age=0; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/';
          if (host) {
            document.cookie = name + '=; Max-Age=0; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/; domain=' + host;
            document.cookie = name + '=; Max-Age=0; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/; domain=.' + host;
          }
        }
      }
    } catch (e) {}
  }
  var choice = stored();
  if (choice === 'granted') updateConsent('granted');
  if (choice === 'denied') clearAnalyticsCookies();
  function init() {
    var banner = document.getElementById('tenon-consent-banner');
    function syncSpace() {
      if (!banner || !document.body) return;
      document.body.style.paddingBottom = banner.hidden ? '' : (banner.offsetHeight + 12) + 'px';
    }
    if (banner) {
      if (choice === 'granted' || choice === 'denied') banner.hidden = true;
      syncSpace();
      if (typeof window.addEventListener === 'function') window.addEventListener('resize', syncSpace);
      var accept = banner.querySelector('[data-consent="granted"]');
      var necessary = banner.querySelector('[data-consent="denied"]');
      if (accept) accept.addEventListener('click', function () {
        save('granted');
        updateConsent('granted');
        banner.hidden = true;
        syncSpace();
      });
      if (necessary) necessary.addEventListener('click', function () {
        save('denied');
        updateConsent('denied');
        clearAnalyticsCookies();
        banner.hidden = true;
        syncSpace();
      });
    }
    var links = document.querySelectorAll('[data-cookie-settings]');
    for (var i = 0; i < links.length; i++) {
      links[i].addEventListener('click', function (event) {
        if (!banner) return;
        event.preventDefault();
        clear();
        choice = null;
        banner.hidden = false;
        syncSpace();
      });
    }
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
`;

const TENON_UI_JS = `(function () {
  'use strict';
  var googleButtons = document.querySelectorAll('[data-google-start]');
  for (var i = 0; i < googleButtons.length; i++) {
    (function (btn) {
      btn.addEventListener('click', function (event) {
        if (btn.getAttribute('data-busy') === '1') {
          event.preventDefault();
          return;
        }
        btn.setAttribute('data-busy', '1');
        btn.setAttribute('aria-busy', 'true');
        btn.setAttribute('aria-disabled', 'true');
        btn.textContent = 'Opening Google…';
      });
    })(googleButtons[i]);
  }
  var copyButtons = document.querySelectorAll('[data-copy-link]');
  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text);
    }
    return new Promise(function (resolve, reject) {
      try {
        var ta = document.createElement('textarea');
        ta.value = text;
        ta.setAttribute('readonly', '');
        ta.style.position = 'absolute';
        ta.style.left = '-9999px';
        document.body.appendChild(ta);
        ta.select();
        var ok = document.execCommand('copy');
        document.body.removeChild(ta);
        ok ? resolve() : reject(new Error('copy failed'));
      } catch (err) {
        reject(err);
      }
    });
  }
  for (var j = 0; j < copyButtons.length; j++) {
    (function (btn) {
      btn.addEventListener('click', function () {
        var url = btn.getAttribute('data-copy-link');
        var status = document.querySelector('[data-copy-status]');
        var original = btn.textContent;
        copyText(url).then(function () {
          if (status) status.textContent = 'Copied';
          btn.textContent = 'Copied';
          setTimeout(function () {
            if (status) status.textContent = '';
            btn.textContent = original;
          }, 2000);
        }).catch(function () {
          if (status) status.textContent = 'Could not copy';
        });
      });
    })(copyButtons[j]);
  }

  // Header menus (Products switcher and account More menu): only one open at a
  // time, outside click/tap closes them, Escape closes and restores focus.
  var headerMenus = document.querySelectorAll('details.product-menu, details.overflow-menu');
  function closeHeaderMenu(menu) {
    if (!menu || !menu.open) return;
    menu.open = false;
  }
  function closeOtherHeaderMenus(except) {
    for (var h = 0; h < headerMenus.length; h++) {
      if (headerMenus[h] !== except) closeHeaderMenu(headerMenus[h]);
    }
  }
  for (var hm = 0; hm < headerMenus.length; hm++) {
    (function (menu) {
      menu.addEventListener('toggle', function () {
        if (menu.open) closeOtherHeaderMenus(menu);
      });
    })(headerMenus[hm]);
  }
  function closeHeaderMenusOutside(target) {
    for (var h = 0; h < headerMenus.length; h++) {
      var menu = headerMenus[h];
      if (menu.open && !(target && menu.contains(target))) closeHeaderMenu(menu);
    }
  }
  document.addEventListener('pointerdown', function (event) {
    closeHeaderMenusOutside(event.target);
  });
  document.addEventListener('click', function (event) {
    closeHeaderMenusOutside(event.target);
  });
  document.addEventListener('keydown', function (event) {
    if (event.key !== 'Escape' && event.key !== 'Esc') return;
    var focusTarget = null;
    for (var h = 0; h < headerMenus.length; h++) {
      var menu = headerMenus[h];
      if (menu.open) {
        if (!focusTarget) focusTarget = menu.querySelector('summary');
        closeHeaderMenu(menu);
      }
    }
    if (focusTarget) {
      event.preventDefault();
      if (typeof focusTarget.focus === 'function') focusTarget.focus();
    }
  });

  // Priority selector: Save stays disabled until the select differs from the
  // saved priority; reverting or submitting disables it again. The colour
  // class follows the selected level.
  var priorityForms = document.querySelectorAll('form.priority-form');
  for (var pf = 0; pf < priorityForms.length; pf++) {
    (function (form) {
      var select = form.querySelector('select[name="priority"]');
      var save = form.querySelector('button[type="submit"]');
      if (!select || !save) return;
      var saved = select.getAttribute('data-saved') || select.value;
      function syncPriority() {
        save.disabled = select.value === saved;
        if (select.classList) {
          select.classList.remove('priority-high', 'priority-medium', 'priority-low');
          select.classList.add('priority-' + select.value);
        }
      }
      select.addEventListener('change', syncPriority);
      form.addEventListener('submit', function () {
        save.disabled = true;
      });
      syncPriority();
    })(priorityForms[pf]);
  }

  // Attachment upload: client-side checks, previews, alt text, remove.
  var uploads = document.querySelectorAll('[data-att-upload]');
  for (var u = 0; u < uploads.length; u++) {
    (function (root) {
      var form = root.closest('form');
      var input = root.querySelector('[data-att-input]');
      var dropzone = root.querySelector('[data-att-dropzone]');
      var chooseBtn = root.querySelector('[data-att-choose]');
      var listEl = root.querySelector('[data-att-list]');
      var countEl = root.querySelector('[data-att-count]');
      var limitEl = root.querySelector('[data-att-limit]');
      var errorsEl = root.querySelector('[data-att-errors]');
      var orderEl = root.querySelector('[data-att-order]');
      var liveEl = root.querySelector('[data-att-live]');
      var max = Number(root.getAttribute('data-max') || 6);
      var maxBytes = Number(root.getAttribute('data-max-bytes') || 5242880);
      var maxTotal = Number(root.getAttribute('data-max-total-bytes') || 20971520);
      var items = [];
      var seq = 0;
      var allowed = { 'image/jpeg': true, 'image/png': true, 'image/webp': true };
      function escHtml(v) {
        return String(v == null ? '' : v)
          .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
          .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
      }
      function mb(n) { return (n / 1048576).toFixed(1); }
      function setErrors(list) {
        errorsEl.innerHTML = list.map(function (e) {
          return '<p role="alert">' + escHtml(e) + '</p>';
        }).join('');
      }
      function announce(text) { if (liveEl) liveEl.textContent = text; }
      function syncInput() {
        if (!input || typeof DataTransfer === 'undefined') return;
        try {
          var dt = new DataTransfer();
          for (var i = 0; i < items.length; i++) dt.items.add(items[i].file);
          input.files = dt.files;
        } catch (err) { /* keep the original selection */ }
      }
      function render() {
        var n = items.length;
        countEl.textContent = n + ' of ' + max;
        if (n >= max) { dropzone.hidden = true; limitEl.hidden = false; }
        else { dropzone.hidden = false; limitEl.hidden = true; }
        orderEl.hidden = n === 0;
        listEl.innerHTML = items.map(function (it, i) {
          return '<div class="att-preview-row" data-att-row data-id="' + escHtml(it.id) + '">' +
            '<img class="att-preview-thumb" src="' + escHtml(it.url) + '" alt="">' +
            '<div class="att-preview-main">' +
              '<div class="att-preview-name">' + escHtml(it.file.name) + '</div>' +
              '<label class="att-alt-label">Alt text' +
                '<input type="text" name="attachment_alt" maxlength="200" value="' + escHtml(it.alt) + '" placeholder="Describe the image for someone who can&#39;t see it" data-att-alt>' +
              '</label>' +
              '<p class="att-alt-help">Optional. If blank, we&#39;ll use &#39;Image ' + (i + 1) + ' of ' + n + ' for &lt;headline&gt;&#39;.</p>' +
            '</div>' +
            '<button type="button" class="att-remove" aria-label="Remove ' + escHtml(it.file.name) + '" data-att-remove>×</button>' +
          '</div>';
        }).join('');
        syncInput();
      }
      function readable(file) {
        return new Promise(function (resolve) {
          var url = URL.createObjectURL(file);
          var img = new Image();
          img.onload = function () { URL.revokeObjectURL(url); resolve(true); };
          img.onerror = function () { URL.revokeObjectURL(url); resolve(false); };
          img.src = url;
        });
      }
      async function addFiles(fileList) {
        var incoming = Array.prototype.slice.call(fileList || []);
        if (!incoming.length) return;
        var errors = [];
        var added = 0;
        var remaining = max - items.length;
        for (var i = 0; i < incoming.length; i++) {
          var file = incoming[i];
          var name = file.name || ('image ' + (i + 1));
          if (!allowed[file.type]) { errors.push("That file isn't a supported image. Use JPEG, PNG or WebP."); continue; }
          if (file.size > maxBytes) { errors.push(name + ' is ' + mb(file.size) + ' MB. Images must be 5 MB or smaller.'); continue; }
          var total = items.reduce(function (s, it) { return s + it.file.size; }, 0) + file.size;
          if (total > maxTotal) { errors.push('Images must total 20 MB or less.'); continue; }
          if (remaining <= 0) {
            errors.push('You can attach up to ' + max + ' images. ' + (incoming.length - i) + " weren't added.");
            break;
          }
          var ok = await readable(file);
          if (!ok) { errors.push("Couldn't read " + name + '. Try exporting it again.'); continue; }
          items.push({ id: 'f' + (++seq), file: file, alt: '', url: URL.createObjectURL(file) });
          remaining -= 1;
          added += 1;
        }
        setErrors(errors);
        render();
        if (added > 0) announce(added + (added === 1 ? ' image added' : ' images added'));
      }
      if (chooseBtn && input) {
        chooseBtn.addEventListener('click', function () { input.click(); });
        input.addEventListener('change', function () {
          var picked = input.files;
          addFiles(picked).then(function () {
            try { input.value = ''; } catch (err) { /* ignore */ }
            syncInput();
          });
        });
      }
      if (dropzone) {
        dropzone.addEventListener('dragover', function (e) { e.preventDefault(); dropzone.classList.add('is-drag'); });
        dropzone.addEventListener('dragleave', function () { dropzone.classList.remove('is-drag'); });
        dropzone.addEventListener('drop', function (e) {
          e.preventDefault();
          dropzone.classList.remove('is-drag');
          if (e.dataTransfer && e.dataTransfer.files) addFiles(e.dataTransfer.files);
        });
      }
      listEl.addEventListener('input', function (e) {
        var inputEl = e.target.closest('[data-att-alt]');
        if (!inputEl) return;
        var row = inputEl.closest('[data-att-row]');
        if (!row) return;
        var id = row.getAttribute('data-id');
        for (var i = 0; i < items.length; i++) if (items[i].id === id) items[i].alt = inputEl.value;
      });
      listEl.addEventListener('click', function (e) {
        var btn = e.target.closest('[data-att-remove]');
        if (!btn) return;
        var row = btn.closest('[data-att-row]');
        var id = row && row.getAttribute('data-id');
        items = items.filter(function (it) {
          if (it.id === id) { URL.revokeObjectURL(it.url); return false; }
          return true;
        });
        setErrors([]);
        render();
        announce('Image removed');
      });
      if (form) {
        form.addEventListener('submit', function () {
          var btn = form.querySelector('button[type="submit"]');
          if (btn) { btn.disabled = true; btn.textContent = 'Adding task…'; }
          var controls = root.querySelectorAll('button');
          for (var i = 0; i < controls.length; i++) controls[i].disabled = true;
        });
      }
      render();
    })(uploads[u]);
  }

  // Attachment lightbox: one native <dialog> per page.
  var dialog = document.getElementById('attachment-lightbox');
  if (dialog && typeof dialog.showModal === 'function') {
    var lbImage = dialog.querySelector('[data-att-image]');
    var lbLoading = dialog.querySelector('[data-att-loading]');
    var lbError = dialog.querySelector('[data-att-error]');
    var lbRetry = dialog.querySelector('[data-att-retry]');
    var lbCaption = dialog.querySelector('[data-att-caption]');
    var lbCounter = dialog.querySelector('[data-att-counter]');
    var lbClose = dialog.querySelector('[data-att-close]');
    var lbPrev = dialog.querySelector('[data-att-prev]');
    var lbNext = dialog.querySelector('[data-att-next]');
    var lbItems = [];
    var lbIndex = 0;
    var lbOpener = null;
    function lbLoad() {
      var it = lbItems[lbIndex];
      if (!it) return;
      lbImage.hidden = true;
      lbError.hidden = true;
      lbLoading.hidden = false;
      lbImage.onload = function () { lbLoading.hidden = true; lbImage.hidden = false; lbError.hidden = true; };
      lbImage.onerror = function () { lbLoading.hidden = true; lbImage.hidden = true; lbError.hidden = false; };
      lbImage.src = it.src;
      lbImage.alt = it.alt;
    }
    function lbSet(index) {
      var n = lbItems.length;
      if (!n) return;
      lbIndex = ((index % n) + n) % n;
      var it = lbItems[lbIndex];
      lbCounter.textContent = (lbIndex + 1) + ' of ' + n;
      dialog.setAttribute('aria-label', 'Image ' + (lbIndex + 1) + ' of ' + n);
      lbCaption.textContent = it.alt || '';
      lbPrev.hidden = n <= 1;
      lbNext.hidden = n <= 1;
      lbLoad();
    }
    function lbCloseDialog() {
      if (dialog.open) dialog.close();
      document.documentElement.style.overflow = '';
      if (lbOpener && typeof lbOpener.focus === 'function') lbOpener.focus();
    }
    document.addEventListener('click', function (e) {
      var tile = e.target.closest ? e.target.closest('[data-attachment-open]') : null;
      if (!tile) return;
      e.preventDefault();
      var strip = tile.closest('[data-attachment-strip]');
      if (!strip) return;
      var parsed = [];
      try { parsed = JSON.parse(strip.getAttribute('data-attachments') || '[]'); } catch (err) { parsed = []; }
      if (!parsed.length) return;
      lbItems = parsed;
      lbOpener = document.activeElement;
      var index = Number(tile.getAttribute('data-index') || 0);
      if (!dialog.open) dialog.showModal();
      document.documentElement.style.overflow = 'hidden';
      lbSet(index);
      if (lbClose) lbClose.focus();
    });
    if (lbClose) lbClose.addEventListener('click', lbCloseDialog);
    if (lbPrev) lbPrev.addEventListener('click', function () { lbSet(lbIndex - 1); });
    if (lbNext) lbNext.addEventListener('click', function () { lbSet(lbIndex + 1); });
    if (lbRetry) lbRetry.addEventListener('click', lbLoad);
    dialog.addEventListener('click', function (e) { if (e.target === dialog) lbCloseDialog(); });
    dialog.addEventListener('cancel', function (e) { e.preventDefault(); lbCloseDialog(); });
    dialog.addEventListener('keydown', function (e) {
      if (e.key === 'ArrowLeft') { e.preventDefault(); lbSet(lbIndex - 1); return; }
      if (e.key === 'ArrowRight') { e.preventDefault(); lbSet(lbIndex + 1); return; }
      if (e.key === 'Tab') {
        var focusables = [];
        var nodes = dialog.querySelectorAll('button, [href], input, select, textarea');
        for (var i = 0; i < nodes.length; i++) {
          if (!nodes[i].hidden && !nodes[i].disabled && nodes[i].offsetParent !== null) focusables.push(nodes[i]);
        }
        if (!focusables.length) return;
        var first = focusables[0];
        var last = focusables[focusables.length - 1];
        if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
      }
    });
  }
  document.addEventListener('error', function (e) {
    var img = e.target;
    if (!img || img.tagName !== 'IMG') return;
    var tile = img.closest ? img.closest('.att-tile') : null;
    if (!tile) return;
    tile.classList.add('att-tile-error');
    tile.disabled = true;
    img.hidden = true;
    var fb = tile.querySelector('.att-fallback');
    if (fb) fb.hidden = false;
  }, true);

  // Only mine: URL ?mine=1 plus localStorage per workspace.
  // Assignee/owner pickers: the submit button starts disabled when the field
  // already holds the current assignee/owner; enable it only once the value
  // differs. Assignee pickers also relabel to "Reassign" on a real change.
  var pickerForms = document.querySelectorAll('form.assignee-form, form.owner-form');
  function syncPickerForm(form) {
    var input = form.querySelector('input.owner-input');
    var btn = form.querySelector('[data-picker-submit]');
    if (!input || !btn) return;
    var current = (btn.getAttribute('data-picker-current') || '').trim();
    var next = (input.value || '').trim();
    var same = !next || next.toLowerCase() === current.toLowerCase();
    btn.disabled = same;
    var label = btn.getAttribute('data-picker-label') || '';
    if (label) {
      var changed = btn.getAttribute('data-picker-label-changed') || label;
      btn.textContent = (current && !same) ? changed : label;
    }
  }
  for (var pf = 0; pf < pickerForms.length; pf++) {
    (function (form) {
      var input = form.querySelector('input.owner-input');
      if (!input) return;
      syncPickerForm(form);
      input.addEventListener('input', function () { syncPickerForm(form); });
      input.addEventListener('change', function () { syncPickerForm(form); });
    })(pickerForms[pf]);
  }

  var mineToggle = document.querySelector('[data-mine-toggle]');
  if (mineToggle) {
    var mineWs = mineToggle.getAttribute('data-mine-workspace') || 'default';
    var mineKey = 'tenon:only-mine:' + mineWs;
    var mineOn = mineToggle.getAttribute('aria-pressed') === 'true';
    var storedMine = null;
    try { storedMine = localStorage.getItem(mineKey); } catch (e) {}
    if (!mineOn && storedMine === '1' && !new URLSearchParams(location.search).has('mine')) {
      var mineUrl = new URL(location.href);
      mineUrl.searchParams.set('mine', '1');
      location.replace(mineUrl.pathname + mineUrl.search + mineUrl.hash);
      return;
    }
    try { localStorage.setItem(mineKey, mineOn ? '1' : '0'); } catch (e) {}
    mineToggle.addEventListener('click', function () {
      try { localStorage.setItem(mineKey, mineOn ? '0' : '1'); } catch (e) {}
    });
  }
})();
`;

function queueItemHtml(item, returnPath, ctx = {}, goal = null, members = []) {
  const base = ctx.base || '';
  const assignee = item.assignee_user || null;
  const itemAgent = item.owner_agent ? String(item.owner_agent).trim() : '';
  let forLine = '';
  if (!assignee) {
    if (!AUTH_ON) forLine = '';
    else if (itemAgent) forLine = `<span class="chip owner-chip">For: ${esc(itemAgent)} (agent)</span>`;
    else forLine = '<span class="chip owner-chip owner-unassigned">For: Unassigned</span>';
  } else if (assignee.member === false) {
    forLine = `<span class="chip owner-chip owner-former">Former assignee: ${esc(assignee.email || assignee.name || assignee.user_id || '')}</span>`;
  } else {
    const name = esc(assignee.name || assignee.email || assignee.user_id || '');
    const email = assignee.email && assignee.email !== assignee.name ? ` &lt;${esc(assignee.email)}&gt;` : '';
    forLine = `<span class="chip owner-chip">For: ${name}${email}</span>`;
  }
  const owner = item.task_owner || null;
  let bothLine = '';
  if (AUTH_ON && owner && assignee && (owner.user_id || null) !== (assignee.user_id || null)) {
    bothLine = `<div class="meta">Task owner: ${esc(personLabel(owner))} · Decision for: ${esc(personLabel(assignee))}</div>`;
  } else if (AUTH_ON && owner && !assignee) {
    const decisionFor = itemAgent ? `${esc(itemAgent)} (agent)` : 'Unassigned';
    bothLine = `<div class="meta">Task owner: ${esc(personLabel(owner))} · Decision for: ${decisionFor}</div>`;
  }
  const rec = item.recommendation ? `<div class="rec">Recommendation: ${esc(item.recommendation)}</div>` : '';
  const overdueBadge = item.overdue ? '<span class="badge overdue-badge">Overdue</span> ' : '';
  const deadline = item.needs_by
    ? `<div class="deadline ${item.overdue ? 'overdue' : ''}">${overdueBadge}Due ${esc(fmtTime(item.needs_by))} · ${esc(fmtDuration(item.time_left_seconds))}</div>`
    : `<div class="deadline">${overdueBadge}No deadline</div>`;
  const goalHtml = goal
    ? `<a href="${base}/goals/${encodeURIComponent(goal.id)}">${esc(goal.title)}</a>`
    : 'no goal';
  return `<div class="card queue-item ${item.overdue ? 'is-overdue' : ''}" id="item-${esc(item.id)}">
    <div class="headline">${esc(item.headline)}</div>
    <div class="meta">${esc(item.project || 'no project')} · goal: ${goalHtml} · task: ${esc(item.task_title || item.task_id)}</div>
    ${forLine || bothLine ? `<div class="meta queue-assignee">${forLine}${bothLine}</div>` : ''}
    <div class="question">${linkify(item.question)}</div>
    ${attachmentStripHtml(item)}
    ${item.context ? `<div class="context">${linkify(item.context)}</div>` : ''}
    ${rec}
    ${deadline}
    ${linkListHtml(item.links)}
    ${assigneePickerHtml({ item, members, ctx, returnPath })}
    ${actionControls(item, returnPath, ctx)}
  </div>`;
}

function heartbeatBanner(hb) {
  if (!hb.last_heartbeat) return '';
  return hb.stale
    ? `<div class="banner stale">Chief of Staff has not checked since ${esc(fmtTime(hb.last_heartbeat.ran_at))} (${esc(fmtAge(hb.age_seconds))}).</div>`
    : `<div class="banner ok">Chief of Staff checked ${esc(fmtAge(hb.age_seconds))} (${esc(fmtTime(hb.last_heartbeat.ran_at))}).</div>`;
}

const EXTERNAL_WORKSPACES_LIMIT = 100;
const EXTERNAL_WORKSPACES_GOAL_ID = 'goal_1255969faada';
const EXTERNAL_WORKSPACES_HOW = `One unique external person who owns at least one live workspace. Internal owners (Slava and Ivanna) are excluded. Counts live workspaces only, refreshed from Firestore every 15 minutes.`;

function isMainWorkspaceMember(ctx) {
  return Boolean(ctx && ctx.hosted && ctx.user && ctx.workspace && ctx.workspace.slug === 'main');
}

// The metric is served by the backend contract (GET /api/metrics/external-workspaces
// reads metrics/external_workspaces). Until that helper lands, the UI reads the
// store accessor when present and renders an explicit loading/empty/error state.
async function externalWorkspacesMetricState() {
  try {
    if (typeof store.getExternalWorkspacesMetric === 'function') {
      const metric = await store.getExternalWorkspacesMetric();
      if (metric === undefined) return { state: 'loading' };
      if (metric === null) return { state: 'empty' };
      return { state: 'ok', metric };
    }
    if (typeof store.getMetric === 'function') {
      const metric = await store.getMetric('external_workspaces');
      if (metric === undefined) return { state: 'loading' };
      if (metric === null) return { state: 'empty' };
      return { state: 'ok', metric };
    }
  } catch {
    return { state: 'error' };
  }
  return { state: 'loading' };
}

function externalMetricStale(metric) {
  const computedMs = metric && metric.computed_at ? Date.parse(metric.computed_at) : NaN;
  if (!Number.isFinite(computedMs)) return 'unknown';
  const ageMs = Date.now() - computedMs;
  if (ageMs > 24 * 60 * 60 * 1000) return 'red';
  if (ageMs > 2 * 60 * 60 * 1000) return 'amber';
  return 'fresh';
}

function externalMetricStaleBadge(metric) {
  const stale = externalMetricStale(metric);
  if (stale === 'amber') return ' <span class="badge ext-stale ext-stale-amber">stale</span>';
  if (stale === 'red') return ' <span class="badge ext-stale ext-stale-red">stale</span>';
  return '';
}

function externalWorkspacesCardHtml(state) {
  const how = `<details class="ext-how"><summary>How this is counted</summary><p>${esc(EXTERNAL_WORKSPACES_HOW)}</p></details>`;
  const open = `<section class="card external-workspaces-card" id="external-workspaces-card" aria-labelledby="ext-ws-title" data-external-metric-state="${esc(state.state)}">`;
  if (state.state === 'ok') {
    const metric = state.metric || {};
    const count = Number(metric.count);
    const live = Number(metric.live_workspaces);
    if (!Number.isFinite(count) || !Number.isFinite(live)) {
      return `${open}
  <div class="ext-head">
    <div class="ext-label" id="ext-ws-title">External workspaces</div>
    <div class="ext-number">— / ${EXTERNAL_WORKSPACES_LIMIT}</div>
  </div>
  <div class="ext-sub ext-error" role="alert">Couldn't load the count. Reload to try again.</div>
  ${how}
</section>`;
    }
    const pct = Math.max(0, Math.min(100, (count / EXTERNAL_WORKSPACES_LIMIT) * 100));
    const updated = metric.computed_at ? fmtTime(metric.computed_at) : 'unknown';
    return `${open}
  <div class="ext-head">
    <div class="ext-label" id="ext-ws-title">External workspaces</div>
    <div class="ext-number">${count} / ${EXTERNAL_WORKSPACES_LIMIT}</div>
  </div>
  <progress class="ext-progress" value="${pct}" max="100" aria-label="External workspaces toward ${EXTERNAL_WORKSPACES_LIMIT}"></progress>
  <div class="ext-sub">${count} unique external owners · ${live} live workspaces · updated ${esc(updated)}${externalMetricStaleBadge(metric)}</div>
  ${how}
</section>`;
  }
  if (state.state === 'empty') {
    return `${open}
  <div class="ext-head">
    <div class="ext-label" id="ext-ws-title">External workspaces</div>
    <div class="ext-number">Not counted yet</div>
  </div>
  <div class="ext-sub">No metric has been computed. The count refreshes every 15 minutes.</div>
  ${how}
</section>`;
  }
  if (state.state === 'error') {
    return `${open}
  <div class="ext-head">
    <div class="ext-label" id="ext-ws-title">External workspaces</div>
    <div class="ext-number">— / ${EXTERNAL_WORKSPACES_LIMIT}</div>
  </div>
  <div class="ext-sub ext-error" role="alert">Couldn't load the count. Reload to try again.</div>
  ${how}
</section>`;
  }
  return `${open}
  <div class="ext-head">
    <div class="ext-label" id="ext-ws-title">External workspaces</div>
    <div class="ext-number" aria-busy="true">Loading…</div>
  </div>
  <progress class="ext-progress" value="0" max="100" aria-label="External workspaces toward ${EXTERNAL_WORKSPACES_LIMIT}"></progress>
  <div class="ext-sub">Loading the external workspace count.</div>
  ${how}
</section>`;
}

function externalWorkspacesGoalLineHtml(state) {
  if (state.state === 'ok') {
    const metric = state.metric || {};
    const count = Number(metric.count);
    if (!Number.isFinite(count)) {
      return `<div class="external-goal-line" data-external-metric-state="error">External workspaces: <strong>— / ${EXTERNAL_WORKSPACES_LIMIT}</strong></div>`;
    }
    const updated = metric.computed_at ? fmtTime(metric.computed_at) : 'unknown';
    return `<div class="external-goal-line" data-external-metric-state="ok">External workspaces: <strong>${count} / ${EXTERNAL_WORKSPACES_LIMIT}</strong> · updated ${esc(updated)}${externalMetricStaleBadge(metric)}</div>`;
  }
  if (state.state === 'empty') {
    return `<div class="external-goal-line" data-external-metric-state="empty">External workspaces: <strong>Not counted yet</strong></div>`;
  }
  if (state.state === 'error') {
    return `<div class="external-goal-line" data-external-metric-state="error">External workspaces: <strong>— / ${EXTERNAL_WORKSPACES_LIMIT}</strong></div>`;
  }
  return `<div class="external-goal-line" data-external-metric-state="loading">External workspaces: <strong aria-busy="true">Loading…</strong></div>`;
}

function fmtGoalKpiNumber(value) {
  if (value === null || value === undefined || value === '') return '—';
  return fmtResultNumber(value);
}

function goalKpiProgressPct(kpi) {
  const current = kpi.current === null || kpi.current === undefined ? NaN : Number(kpi.current);
  if (!Number.isFinite(current)) return 0;
  const target = kpi.target === null || kpi.target === undefined ? NaN : Number(kpi.target);
  const baseline = kpi.baseline === null || kpi.baseline === undefined ? null : Number(kpi.baseline);
  let pct = 0;
  if (Number.isFinite(target) && baseline !== null && Number.isFinite(baseline) && target !== baseline) {
    pct = ((current - baseline) / (target - baseline)) * 100;
  } else if (Number.isFinite(target) && kpi.direction === 'decrease') {
    pct = current <= 0 || current <= target ? 100 : (target / current) * 100;
  } else if (Number.isFinite(target) && target !== 0) {
    pct = (current / target) * 100;
  }
  return Math.max(0, Math.min(100, Math.round(pct)));
}

function goalCardKpiRowHtml(kpi) {
  const current = fmtGoalKpiNumber(kpi.current);
  const hasTarget = kpi.target !== null && kpi.target !== undefined;
  const target = fmtGoalKpiNumber(kpi.target);
  const unit = kpi.unit ? ` ${esc(kpi.unit)}` : '';
  const value = hasTarget ? `${esc(current)} / ${esc(target)}${unit}` : `${esc(current)}${unit}`;
  const pct = goalKpiProgressPct(kpi);
  const name = kpi.name ? String(kpi.name) : 'KPI';
  const asOf = kpi.current_as_of ? String(kpi.current_as_of).slice(0, 10) : '';
  return `<div class="goal-kpi-row">
      <div class="goal-kpi-head"><span class="goal-kpi-name">${esc(name)}</span><span class="goal-kpi-value">${value}</span></div>
      <progress class="goal-kpi-bar" value="${pct}" max="100" aria-label="${esc(name)} progress: ${pct}%"></progress>
      ${asOf ? `<div class="goal-kpi-meta">as of ${esc(asOf)}</div>` : ''}
    </div>`;
}

function goalCardKpisHtml(goalId, kpis, base) {
  if (!Array.isArray(kpis) || kpis.length === 0) return '';
  const shown = kpis.slice(0, 3);
  const more = kpis.length - shown.length;
  const moreHtml = more > 0
    ? `<a class="goal-kpi-more" href="${base}/goals/${encodeURIComponent(goalId)}#goal-kpis">+${more} more</a>`
    : '';
  return `<div class="goal-kpi-list" data-goal-kpis>
    ${shown.map(goalCardKpiRowHtml).join('\n    ')}
    ${moreHtml}
  </div>`;
}

async function renderPage(ws, url, ctx = {}) {
  const base = ctx.base || '';
  const resolver = makeUserResolver(ws);
  const members = AUTH_ON && ctx.workspace ? (await handleListMembers(ctx.workspace)).members : [];
  const dir = await resolver.dir();
  const hb = await ws.heartbeatStatus({ includeDue: false });
  const queue = await ws.queueRows({ filter: 'all' });
  const flash = await flashHtml(ws, url);
  const allGoalRows = await ws.listGoals();
  const modeGoalRow = allGoalRows.find((row) => isModeGoal(row) && row.state === 'active')
    || allGoalRows.find((row) => isModeGoal(row))
    || null;
  const goalRows = allGoalRows.filter((row) => (row.state === 'active' || row.state === 'paused') && !isModeGoal(row));
  const closedGoalRows = allGoalRows.filter((row) => (row.state === 'done' || row.state === 'dropped') && !isModeGoal(row));
  const goals = [];
  for (const row of goalRows) {
    goals.push({ ...(await goalWithRollup(ws, row)), ...standingFields(row) });
  }
  goals.sort(compareGoalOrder);
  const closedGoals = [];
  for (const row of closedGoalRows) {
    closedGoals.push({ ...(await goalWithRollup(ws, row)), ...standingFields(row) });
  }
  closedGoals.sort(compareGoalOrder);
  const kpisByGoal = new Map();
  if (typeof ws.listGoalKpis === 'function') {
    try {
      const rows = await ws.listGoalKpis(null);
      if (Array.isArray(rows)) {
        for (const kpi of rows) {
          if (!kpi || !kpi.goal_id) continue;
          const list = kpisByGoal.get(kpi.goal_id);
          if (list) list.push(kpi); else kpisByGoal.set(kpi.goal_id, [kpi]);
        }
      }
    } catch {
      // KPIs are additive; a read failure leaves cards unchanged.
    }
  }
  const allTasks = (await ws.listAllTasksOrdered()).slice().sort(compareTaskOrder);
  let tasks = allTasks.filter((task) => !isSystemTask(task));
  const pageMine = parseMineParam(url);
  if (pageMine) {
    const viewerId = ctx && ctx.user && ctx.user.id ? ctx.user.id : null;
    if (!viewerId) {
      throw new HttpError(400, 'mine=1 requires a signed-in session', undefined, 'mine_requires_session');
    }
    tasks = await filterTasksOnYou(ws, tasks, viewerId);
  }
  const pfState = (modeGoalRow || (ctx.workspace && ctx.workspace.pull_forward_mode))
    ? await loadPullForwardState(ws, ctx)
    : null;
  const keys = ctx.workspace ? await store.listApiKeys(ctx.workspace.id) : [];
  // Any real goal (including paused/done) means the workspace is past first run.
  // The pre-created Misc goal does not count as the agent having started work.
  const isFirstRun = allGoalRows.every((row) => row.is_misc) && tasks.length === 0 && !hb.last_heartbeat;
  const docOrigin = ctx.hosted ? SITE_URL : (ctx.origin || '');
  const agentsDocUrl = `${docOrigin}/agents.md`;

  const banner = heartbeatBanner(hb);
  const briefLine = pfState && pfState.brief_line
    ? `<div class="pf-brief" role="status">${esc(pfState.brief_line)}</div>`
    : '';
  const externalCardHtml = isMainWorkspaceMember(ctx)
    ? externalWorkspacesCardHtml(await externalWorkspacesMetricState())
    : '';

  const renderGoalCard = (g, { showKpis = false } = {}) => {
    const standing = isStandingGoal(g);
    const blockedItems = g.blocked.length
      ? `<ul class="goal-blocked">${g.blocked.map((item) => {
          const due = item.needs_by
            ? `<span class="goal-due ${item.overdue ? 'overdue' : ''}">needs by ${esc(fmtTime(item.needs_by))}</span>`
            : '<span class="goal-due">no deadline</span>';
          if (item.parent_title) {
            const href = `${base}/goals/${encodeURIComponent(g.id)}#progress-task-${encodeURIComponent(item.task_id)}`;
            return `<li><a class="goal-blocked-headline goal-blocked-child" href="${href}">${esc(item.parent_title)} &gt; ${esc(item.task_title || item.task_id)}</a> ${due}</li>`;
          }
          return `<li><a class="goal-blocked-headline" href="${base}/decisions#item-${esc(item.id)}">${esc(item.headline)}</a> ${due}</li>`;
        }).join('')}</ul>`
      : '<div class="meta">Nothing blocked on owner.</div>';
    return `<div class="card goal-card" id="goal-${esc(g.id)}">
          <div class="row">
            <a class="goal-title" href="${base}/goals/${encodeURIComponent(g.id)}">${esc(g.title)}</a>
            ${g.is_misc ? '<span class="goal-note">One-off</span>' : ''}
            <span class="badge-group">${priorityBadge(g.priority)}${stateBadge(g.state)}</span>
          </div>
          <div class="meta">${standing
            ? `${standingBadgeHtml(g)} · Agent: ${esc(g.owner_agent || 'unassigned')} · ${esc(g.id)}`
            : `${g.target_date ? `Target ${esc(g.target_date)}` : 'No target date'} · Agent: ${esc(g.owner_agent || 'unassigned')} · ${esc(g.id)}`}</div>
          ${AUTH_ON && Number(g.counts?.tasks_unowned || 0) > 0 ? `<div class="meta goal-unowned">${esc(String(g.counts.tasks_unowned))} unowned</div>` : ''}
          ${standing ? standingStatusLineHtml(g) : ''}
          ${standing ? standingCheckErrorHtml(g) : ''}
          ${standing ? '' : `<div class="priority-line">${priorityFormHtml({ kind: 'goal', id: g.id, priority: g.priority, returnPath: `${base}/`, ctx, label: `Priority for ${g.title}` })}</div>`}
          ${g.context_ref ? `<div class="ctx-line ctx-card-line"><span class="ctx-label">Context4</span><code class="ctx-ref">${esc(g.context_ref)}</code><span class="badge ctx-badge">Not verified</span></div>` : ''}
          ${g.status_note ? `<p class="status-note">${linkify(g.status_note)}</p>` : ''}
          ${nextStepsHtml(g)}
          ${standing ? '' : `<div class="progress">${progressLine(g.counts)}</div>`}
          ${showKpis ? goalCardKpisHtml(g.id, kpisByGoal.get(g.id), base) : ''}
          ${blockedItems}
        </div>`;
  };
  const goalsHtml = goals.length
    ? goals.map((g) => renderGoalCard(g, { showKpis: true })).join('')
    : `<div class="empty">No goals yet. Your agent creates them, or <a href="${base}/goals/new">create a new goal</a>.</div>`;
  const closedGoalsHtml = closedGoals.length
    ? `<details class="goal-closed"><summary>Done & dropped (${closedGoals.length})</summary>
  ${closedGoals.map(renderGoalCard).join('\n  ')}
</details>`
    : '';

  const setupHtml = isFirstRun
    ? firstRunSetupHtml(base, {
      hosted: Boolean(ctx.hosted),
      hasKey: keys.length > 0,
      agentsDocUrl,
      docOrigin,
      keysHref: SPACES_MEMBERS_ON ? `${SPACES_URL}${base}/keys` : '',
    })
    : '';
  const goalsBlockHtml = isFirstRun
    ? setupHtml
    : `${modeGoalRow ? pinnedGoalRowHtml(modeGoalRow, pfState, base) : ''}
  <h2>Active goals <span class="count">${goals.length}</span></h2>
  ${goalsHtml}
  ${closedGoalsHtml}`;

  const taskCards = [];
  for (const t of tasks) {
    const task = await resolver.decorateTask(taskOut(t));
    const nextCheck = task.next_check_at ? `Next check ${esc(fmtTime(task.next_check_at))}` : 'No next check set';
    const deadline = task.needs_by ? ` · needs by ${esc(fmtTime(task.needs_by))}` : '';
    taskCards.push(`<div class="card task-item" id="task-${esc(task.id)}">
      <div class="row"><span class="title">${esc(task.title)}</span><span class="badge-group">${priorityBadge(task.priority)}${stateBadge(task.state)}</span></div>
      <div class="meta">${esc(task.project || 'no project')} · ${ownerAgentChipsHtml(task)} · ${esc(task.id)}</div>
      <div class="meta">${nextCheck}${deadline}</div>
      ${ownerPickerHtml({ task, members, ctx, returnPath: `${base}/` })}
      ${task.acceptance ? `<div class="acceptance">Done means: ${linkify(task.acceptance)}</div>` : ''}
      ${linkListHtml(task.links)}
    </div>`);
  }
  let tasksHtml = taskCards.join('');
  if (!taskCards.length) {
    if (pageMine) {
      const unowned = AUTH_ON ? queue.filter((item) => itemIsUnassigned(item, dir)).length : 0;
      const privileged = ctx.member && ['owner', 'admin'].includes(String(ctx.member.role || '').toLowerCase());
      tasksHtml = `<div class="empty mine-empty"><strong>Nothing is on you right now.</strong>
        <p><a class="btn small" href="${esc(base)}/">Show all work</a></p>
        ${privileged && unowned > 0 ? `<p><a href="${esc(base)}/decisions?assignee_user_id=unassigned">${unowned} unassigned items</a></p>` : ''}
      </div>`;
    } else {
      tasksHtml = '<div class="empty">No work items yet.</div>';
    }
  }

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${FAVICON_LINKS}
<title>Goals — Tenon</title>
<style>
${PAGE_CSS}
</style>
${ANALYTICS_HEAD_HTML}
</head>
<body>
${ANALYTICS_BODY_HTML}
<main>
  ${hostedNavHtml(ctx, 'goals')}
  ${membersDatalistHtml(members)}
  <div class="goals-head">
    <h1>Goals</h1>
    <a class="btn primary" href="${base}/goals/new">New goal</a>
  </div>
  <div class="sub">What your agents are working on. They create the goals; you answer the queue.</div>
  ${AUTH_ON ? `<div class="goal-filter" aria-label="Filters">${mineToggleHtml(ctx)}</div>` : ''}
  ${banner}
  ${flash}
  ${briefLine}

  ${externalCardHtml}
  ${goalsBlockHtml}

  <div class="card decisions-cta">
    <a class="goal-title" href="${base}/decisions">Decisions <span class="count">${queue.length}</span></a>
    <div class="meta">${queue.length
      ? `${queue.length} open ${queue.length === 1 ? 'item' : 'items'} waiting on you · answer, defer, or drop items on the Decisions tab`
      : 'Nothing is waiting on you yet. When an agent needs a decision, an action, or an answer, it appears here.'}</div>
  </div>

  <details>
    <summary>All tasks <span class="count">${tasks.length}</span></summary>
    ${tasksHtml}
  </details>

  <footer>
    <a href="/privacy">Privacy</a>
    <a href="/terms">Terms</a>
    <a href="/support">Support</a>
    ${COOKIE_SETTINGS_LINK}
    ${SERVICE_FOOTER_LINKS}
    <a href="/health">health</a>
    ${ctx.hosted ? '' : `<a href="/api/goals">goals JSON</a>
    <a href="/api/tasks">tasks JSON</a>
    <a href="/api/queue">queue JSON</a>
    <a href="/api/heartbeat">heartbeat JSON</a>
    <a href="/api/export">export JSON</a>`}
  </footer>
</main>
${CONSENT_BANNER_HTML}
${attachmentLightboxHtml()}
${REFRESH_SCRIPT}
<script src="/assets/tenon-ui.js" defer></script>
</body>
</html>`;
}

function firstRunSetupHtml(base, { hosted = false, hasKey = false, agentsDocUrl = '', docOrigin = '', keysHref = '' } = {}) {
  const step1Done = hosted && hasKey;
  const step1Number = step1Done
    ? '<span class="step-n step-done" aria-hidden="true">✓</span>'
    : '<span class="step-n" aria-hidden="true">1</span>';
  // Keys M0: with Spaces as the single minter the CTA opens the Spaces keys page.
  const createKeyHref = keysHref || `${base}/settings/keys?label=my-agent`;
  const step1Action = !hosted || hasKey
    ? ''
    : `<a class="btn primary" href="${esc(createKeyHref)}">Create key</a>`;
  const step1Title = hosted ? 'Create an API key' : 'No API key needed';
  const step1Body = hosted
    ? 'Your agent sends it on every call. You can revoke it later.'
    : 'This instance runs with authentication off, so your agent calls it directly.';
  return `<section class="setup" aria-labelledby="setup-h">
    <h2 id="setup-h">Connect your first agent</h2>
    <p class="setup-sub">Tenon is empty until an agent starts working in it. Two steps, about a minute.</p>
    <ol class="setup-steps">
      <li${step1Done ? ' class="step-done"' : ''}>
        ${step1Number}
        <div class="step-body">
          <strong>${step1Title}</strong>
          <p>${step1Body}</p>
        </div>
        ${step1Action}
      </li>
      <li>
        <span class="step-n" aria-hidden="true">2</span>
        <div class="step-body">
          <strong>Give your agent the onboarding doc</strong>
          <p>It is written for the agent: create goals, claim tasks, file one action item when it needs you.</p>
          <code class="url"><span class="url-origin">${esc(docOrigin)}</span><span class="url-path">/agents.md</span></code>
        </div>
        <button class="btn" type="button" data-copy-link="${esc(agentsDocUrl)}">Copy link</button>
        <span class="sr-only" aria-live="polite" data-copy-status></span>
      </li>
      <li class="step-pending">
        <span class="step-n" aria-hidden="true">3</span>
        <div class="step-body">
          <strong>Your first goal appears here</strong>
          <p>When your agent creates a goal it shows up on this tab. If it needs a decision, it lands on Decisions.</p>
        </div>
      </li>
    </ol>
    <p class="setup-foot"><a href="/agents.md">Read the agent docs yourself</a></p>
  </section>`;
}

function fmtDayLabel(day) {
  const d = new Date(`${day}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return day;
  return `${MONTHS_SHORT[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()}`;
}

function goalFilterHtml(goals, activeGoalId, pagePath, ctx = {}) {
  const all = `<a class="goal-chip${activeGoalId ? '' : ' active'}" href="${esc(pagePath)}">All goals</a>`;
  const chips = goals.filter((g) => !isModeGoal(g)).map((g) => {
    const href = `${pagePath}?goal=${encodeURIComponent(g.id)}`;
    return `<a class="goal-chip${activeGoalId === g.id ? ' active' : ''}" href="${esc(href)}">${esc(g.title)}</a>`;
  }).join('');
  return `<div class="goal-filter" aria-label="Filters">${all}${chips}${mineToggleHtml(ctx)}</div>`;
}

function workLogTaskHref(base, row) {
  if (row.goal_id) {
    return `${base}/goals/${encodeURIComponent(row.goal_id)}#task-${encodeURIComponent(row.id)}`;
  }
  return `${base}/#task-${encodeURIComponent(row.id)}`;
}

function nextWorkTaskHref(base, row) {
  if (row.goal_id) {
    return `${base}/goals/${encodeURIComponent(row.goal_id)}#progress-task-${encodeURIComponent(row.id)}`;
  }
  return `${base}/#task-${encodeURIComponent(row.id)}`;
}

async function workLogRows(ws, goalId = null) {
  const rows = await ws.listTasks({ state: 'done', goalId });
  const out = [];
  for (const row of rows) {
    let completedAt = row.completed_at || null;
    if (!completedAt) {
      const events = await ws.listTaskEvents({ taskId: row.id, type: 'task_transitioned', limit: 200 });
      for (const ev of events) {
        const data = parseJson(ev.data, null);
        if (data && data.to === 'done') {
          completedAt = ev.created_at;
          break;
        }
      }
      if (!completedAt) completedAt = row.updated_at || row.created_at || null;
    }
    out.push({ ...row, completed_at: completedAt });
  }
  return out.sort((a, b) => {
    const ac = a.completed_at || '';
    const bc = b.completed_at || '';
    if (ac !== bc) return ac < bc ? 1 : -1;
    return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
  });
}

async function nextWorkRows(ws, goalId = null) {
  const [scheduled, waiting] = await Promise.all([
    ws.listTasks({ state: 'scheduled', goalId }),
    ws.listTasks({ state: 'waiting_on_condition', goalId }),
  ]);
  return [...scheduled, ...waiting].sort((a, b) => {
    const an = a.next_check_at || null;
    const bn = b.next_check_at || null;
    if (an !== bn) {
      if (!an) return 1;
      if (!bn) return -1;
      return an < bn ? -1 : 1;
    }
    const ac = a.created_at || '';
    const bc = b.created_at || '';
    if (ac !== bc) return ac < bc ? -1 : 1;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

function renderWorkspaceListPage({ title, ctx, heading, sub, bodyHtml, flash = '', active = '' }) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${FAVICON_LINKS}
<title>${esc(title)} — Tenon</title>
<style>
${PAGE_CSS}
</style>
${ANALYTICS_HEAD_HTML}
</head>
<body>
${ANALYTICS_BODY_HTML}
<main>
  ${hostedNavHtml(ctx, active)}
  <h1>${esc(heading)}</h1>
  <div class="sub">${esc(sub)}</div>
  ${flash}
  ${bodyHtml}
  <footer>
    <a href="/privacy">Privacy</a>
    <a href="/terms">Terms</a>
    <a href="/support">Support</a>
    ${COOKIE_SETTINGS_LINK}
    ${SERVICE_FOOTER_LINKS}
    <a href="/health">health</a>
  </footer>
</main>
${CONSENT_BANNER_HTML}
${attachmentLightboxHtml()}
${REFRESH_SCRIPT}
<script src="/assets/tenon-ui.js" defer></script>
</body>
</html>`;
}

async function renderWorkLogPage(ws, url, ctx = {}) {
  const base = ctx.base || '';
  const resolver = makeUserResolver(ws);
  const members = AUTH_ON && ctx.workspace ? (await handleListMembers(ctx.workspace)).members : [];
  const goals = await ws.listGoals();
  const goalTitle = new Map(goals.map((g) => [g.id, g.title]));
  const activeGoalId = url.searchParams.get('goal') || null;
  const flash = await flashHtml(ws, url);
  const rows = await workLogRows(ws, activeGoalId);
  const pagePath = `${base}/work-log`;

  const byDay = new Map();
  for (const row of rows) {
    const day = String(row.completed_at || '').slice(0, 10) || 'unknown';
    if (!byDay.has(day)) byDay.set(day, []);
    byDay.get(day).push(row);
  }

  const dayHtml = [];
  for (const [day, items] of byDay.entries()) {
    const itemCards = [];
    for (const row of items) {
          const task = await resolver.decorateTask(taskOut(row));
          const gid = row.goal_id;
          const goalHtml = gid
            ? `<a href="${base}/goals/${encodeURIComponent(gid)}">${esc(goalTitle.get(gid) || gid)}</a>`
            : 'no goal';
          itemCards.push(`<div class="card work-log-item" id="work-${esc(row.id)}">
            <div class="row">
              <a class="task-link" href="${esc(workLogTaskHref(base, row))}">${esc(row.title)}</a>
              <span class="meta">${esc(fmtHumanTime(row.completed_at))}</span>
            </div>
            <div class="meta">goal: ${goalHtml} · ${ownerAgentChipsHtml(task)}</div>
          </div>`);
    }
    dayHtml.push(`<h2 class="day-heading">${esc(fmtDayLabel(day))}</h2>${itemCards.join('')}`);
  }
  const rowsHtml = rows.length
    ? dayHtml.join('')
    : `<div class="empty">${activeGoalId ? 'No completed tasks for this goal.' : 'No completed tasks yet.'}</div>`;

  return renderWorkspaceListPage({
    title: 'Work log',
    ctx,
    active: 'work-log',
    heading: 'Work log',
    sub: 'Completed tasks, most recent first · grouped by UTC day',
    flash,
    bodyHtml: `${membersDatalistHtml(members)}${goalFilterHtml(goals, activeGoalId, pagePath, ctx)}${rowsHtml}`,
  });
}

function renderReportPage(run, { ctx = {}, workspace = null } = {}) {
  const base = ctx.base || '';
  const workspaceName = workspace?.name || run.workspace_id;
  const statusLine = `Status: ${workLogRunStatusLabel(run)}${run.fallback ? ' (fallback narrative)' : ''}`;
  const delivery = [];
  if (run.delivered_mail_at) delivery.push(`mail ${run.delivered_mail_at}`);
  if (run.delivered_chat_at) delivery.push(`chat ${run.delivered_chat_at}`);
  const meta = [
    `${run.period_start} to ${run.period_end}`,
    statusLine,
    delivery.length ? `Delivered: ${delivery.join(', ')}` : 'Not delivered',
  ].join(' · ');
  const body = run.body_html
    ? run.body_html
    : '<p>This report has not been rendered yet.</p>';
  const errorLine = run.error ? `<div class="banner err">${esc(run.error)}</div>` : '';
  return renderWorkspaceListPage({
    title: 'Work log report',
    ctx,
    heading: 'Work log report',
    sub: `${workspaceName} · ${meta}`,
    bodyHtml: `${errorLine}<div class="card report-body">${body}</div>
      <p class="meta"><a href="${esc(base || '/')}">Back to workspace</a></p>`,
    active: '',
  });
}

async function renderNextWorkPage(ws, url, ctx = {}) {
  const base = ctx.base || '';
  const resolver = makeUserResolver(ws);
  const members = AUTH_ON && ctx.workspace ? (await handleListMembers(ctx.workspace)).members : [];
  const goals = await ws.listGoals();
  const goalTitle = new Map(goals.map((g) => [g.id, g.title]));
  const activeGoalId = url.searchParams.get('goal') || null;
  const flash = await flashHtml(ws, url);
  let rows = (await nextWorkRows(ws, activeGoalId)).filter((row) => !isSystemTask(row));
  const pageMine = parseMineParam(url);
  if (pageMine) {
    const viewerId = ctx && ctx.user && ctx.user.id ? ctx.user.id : null;
    if (!viewerId) {
      throw new HttpError(400, 'mine=1 requires a signed-in session', undefined, 'mine_requires_session');
    }
    rows = rows.filter((row) => (
      (row.state === 'scheduled' || row.state === 'waiting_on_condition')
      && (row.owner_user_id ?? null) === viewerId
    ));
  }
  const pagePath = `${base}/next-work`;

  const rowCards = [];
  for (const row of rows) {
    const task = await resolver.decorateTask(taskOut(row));
    {
        const gid = row.goal_id;
        const goalHtml = gid
          ? `<a href="${base}/goals/${encodeURIComponent(gid)}">${esc(goalTitle.get(gid) || gid)}</a>`
          : 'no goal';
        const checkMs = row.next_check_at ? Date.parse(row.next_check_at) : NaN;
        const queued = Number.isFinite(checkMs) && checkMs <= Date.now();
        const nextCheck = queued ? 'due now' : esc(fmtHumanTime(row.next_check_at));
        rowCards.push(`<div class="card next-work-item" id="next-${esc(row.id)}">
          <div class="row">
            <a class="task-link" href="${esc(nextWorkTaskHref(base, row))}">${esc(row.title)}</a>
            ${stateBadge(row.state)}
          </div>
          <div class="meta">goal: ${goalHtml} · ${ownerAgentChipsHtml(task)}</div>
          <div class="meta">next check: ${nextCheck} · needs by: ${esc(fmtHumanTime(row.needs_by))}</div>
          ${queued
            ? `<div class="meta queued-note">Queued for the agent's next check-in</div>`
            : `<form method="post" action="${base}/ui/tasks/${encodeURIComponent(row.id)}/bump" class="inline-form">
            ${hiddenCsrf(ctx)}
            ${activeGoalId ? `<input type="hidden" name="goal" value="${esc(activeGoalId)}">` : ''}
            <button type="submit" class="btn small">Do it now</button>
          </form>`}
        </div>`);
    }
  }
  let rowsHtml = rowCards.join('');
  if (!rowCards.length) {
    rowsHtml = pageMine
      ? `<div class="empty mine-empty"><strong>Nothing is on you right now.</strong><p><a class="btn small" href="${esc(base)}/next-work">Show all work</a></p></div>`
      : `<div class="empty">${activeGoalId ? 'Nothing scheduled or waiting for this goal.' : 'Nothing scheduled or waiting.'}</div>`;
  }

  return renderWorkspaceListPage({
    title: 'Next work',
    ctx,
    active: 'next-work',
    heading: 'Next work',
    sub: 'Scheduled and waiting tasks, soonest next check first',
    flash,
    bodyHtml: `${membersDatalistHtml(members)}${goalFilterHtml(goals, activeGoalId, pagePath, ctx)}${rowsHtml}`,
  });
}

// ---------------------------------------------------------------------------
// Periodic work-log report M0 UI: settings, KPI entry, preview
// ---------------------------------------------------------------------------

const WORK_LOG_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const WORK_LOG_TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const WORK_LOG_EMPTY = {
  landings: 'No landings recorded in this period.',
  kpi_none: 'No KPI defined for this goal',
  kpi_start_missing: 'start not recorded',
  kpi_end_missing: 'end not recorded',
  evidence_missing: 'no evidence recorded',
  highlights: 'No highlights recorded.',
  lowlights: 'No lowlights recorded.',
  plan: 'No plan recorded for this goal.',
};

function workLogDefaultSchedule(ctx = {}, workspace = {}) {
  const email = ctx.user && ctx.user.email ? String(ctx.user.email).toLowerCase() : '';
  return {
    enabled: false,
    cadence: 'weekly',
    send_time: '09:00',
    timezone: (ctx.user && ctx.user.timezone) || 'UTC',
    goal_scope: { mode: 'all', goal_ids: [] },
    channels: {
      mail: { enabled: true, to: email ? [email] : [] },
      chat: { enabled: false, target: null },
    },
  };
}

function normalizeWorkLogScheduleRow(row, ctx = {}, workspace = {}) {
  if (!row) return workLogDefaultSchedule(ctx, workspace);
  const goalScope = typeof row.goal_scope === 'string'
    ? parseJson(row.goal_scope, { mode: 'all', goal_ids: [] })
    : (row.goal_scope || { mode: 'all', goal_ids: [] });
  const channels = typeof row.channels === 'string'
    ? parseJson(row.channels, {})
    : (row.channels || {});
  const mail = channels.mail || {};
  const chat = channels.chat || {};
  return {
    id: row.id || null,
    enabled: Boolean(row.enabled),
    cadence: row.cadence || 'weekly',
    send_time: row.send_time || '09:00',
    timezone: row.timezone || 'UTC',
    goal_scope: {
      mode: goalScope.mode === 'selected' ? 'selected' : 'all',
      goal_ids: Array.isArray(goalScope.goal_ids) ? [...goalScope.goal_ids] : [],
    },
    channels: {
      mail: {
        enabled: Boolean(mail.enabled),
        to: Array.isArray(mail.to) ? [...mail.to] : [],
      },
      chat: {
        enabled: Boolean(chat.enabled),
        target: chat.target ?? null,
      },
    },
  };
}

async function loadWorkLogScheduleRow(ws, workspace) {
  try {
    if (typeof ws.getReportSchedule === 'function') return await ws.getReportSchedule();
    if (typeof store.getReportSchedule === 'function') return await store.getReportSchedule(workspace.id);
  } catch {
    return null;
  }
  return null;
}

async function loadWorkLogSchedule(ws, workspace, ctx) {
  const row = await loadWorkLogScheduleRow(ws, workspace);
  return normalizeWorkLogScheduleRow(row, ctx, workspace);
}

async function saveWorkLogSchedule(ws, workspace, schedule) {
  if (typeof ws.saveReportSchedule === 'function') {
    return ws.saveReportSchedule({
      id: schedule.id || newId('rpt'),
      enabled: schedule.enabled,
      cadence: schedule.cadence,
      send_time: schedule.send_time,
      timezone: schedule.timezone,
      goal_scope: schedule.goal_scope,
      channels: schedule.channels,
      now: nowIso(),
    });
  }
  if (typeof store.saveReportSchedule === 'function') {
    return store.saveReportSchedule(workspace.id, schedule);
  }
  throw new HttpError(503, 'Report schedules are not available yet', undefined, 'work_log_unavailable');
}

function workLogChatBound(schedule, ctx = {}, workspace = {}) {
  const target = schedule && schedule.channels && schedule.channels.chat
    ? schedule.channels.chat.target
    : null;
  return Boolean(target)
    || Boolean(schedule && schedule.chat_thread_bound)
    || Boolean(workspace && workspace.chat_thread_bound)
    || Boolean(ctx && ctx.chatThreadBound);
}

function isValidIanaTimezone(tz) {
  if (typeof tz !== 'string' || !tz.trim()) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz.trim() }).format(new Date(0));
    return true;
  } catch {
    return false;
  }
}

function splitWorkLogEmails(raw) {
  const parts = String(raw || '').split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean);
  const valid = [];
  const invalid = [];
  for (const part of parts) {
    if (!WORK_LOG_EMAIL_RE.test(part)) {
      invalid.push(part);
      continue;
    }
    const lower = part.toLowerCase();
    if (!valid.includes(lower)) valid.push(lower);
  }
  return { valid, invalid };
}

function workLogFormValuesFromSchedule(schedule) {
  const mail = (schedule.channels && schedule.channels.mail) || {};
  const chat = (schedule.channels && schedule.channels.chat) || {};
  return {
    enabled: Boolean(schedule.enabled),
    cadence: schedule.cadence || 'weekly',
    send_time: schedule.send_time || '09:00',
    timezone: schedule.timezone || 'UTC',
    goal_scope_mode: (schedule.goal_scope && schedule.goal_scope.mode) || 'all',
    goal_ids: (schedule.goal_scope && schedule.goal_scope.goal_ids) || [],
    mail_enabled: Boolean(mail.enabled),
    mail_to: Array.isArray(mail.to) ? mail.to.join('\n') : '',
    chat_enabled: Boolean(chat.enabled),
    chat_target: chat.target || null,
  };
}

function workLogFormValuesFromForm(form) {
  const goalIds = Array.isArray(form.goal_ids)
    ? form.goal_ids
    : (form.goal_ids ? [form.goal_ids] : []);
  return {
    enabled: form.enabled === '1' || form.enabled === 'on' || form.enabled === true,
    cadence: String(form.cadence || ''),
    send_time: String(form.send_time || ''),
    timezone: String(form.timezone || '').trim(),
    goal_scope_mode: form.goal_scope_mode === 'selected' ? 'selected' : 'all',
    goal_ids: goalIds.filter(Boolean),
    mail_enabled: form.mail_enabled === '1' || form.mail_enabled === 'on' || form.mail_enabled === true,
    mail_to: String(form.mail_to || ''),
    chat_enabled: form.chat_enabled === '1' || form.chat_enabled === 'on' || form.chat_enabled === true,
    chat_target: String(form.chat_target || '').trim() || null,
  };
}

function validateWorkLogSettingsForm(form, { existing = null, goals = [], ownerEmail = '', chatBound = false } = {}) {
  const values = workLogFormValuesFromForm(form);
  const errors = {};
  if (!WORK_LOG_CADENCES.includes(values.cadence)) {
    errors.cadence = `cadence must be one of: ${WORK_LOG_CADENCES.join(', ')}`;
  }
  if (!WORK_LOG_TIME_RE.test(values.send_time)) {
    errors.send_time = 'send_time must be HH:MM (24-hour)';
  }
  if (!isValidIanaTimezone(values.timezone)) {
    errors.timezone = 'timezone must be a valid IANA time zone name';
  }
  const emailList = splitWorkLogEmails(values.mail_to);
  if (emailList.invalid.length) {
    errors.mail = `channels.mail.to contains an invalid email address: ${emailList.invalid[0]}`;
  } else if (values.mail_enabled && emailList.valid.length === 0) {
    errors.mail = 'channels.mail.to requires at least one email address when mail is enabled';
  } else if (emailList.valid.length > 1) {
    errors.mail = 'channels.mail.to allows exactly one recipient (the workspace owner)';
  } else if (emailList.valid.length === 1) {
    const expected = String(ownerEmail || '').trim().toLowerCase();
    if (!expected || emailList.valid[0].toLowerCase() !== expected) {
      errors.mail = 'channels.mail.to must be the current workspace owner email';
    }
  }
  const chatTarget = values.chat_enabled
    ? (values.chat_target || (chatBound ? 'chief_of_staff_thread' : null))
    : values.chat_target;
  if (values.chat_enabled && (!chatBound || !chatTarget)) {
    errors.chat = 'channels.chat.target is required when chat is enabled';
  }
  if (values.enabled && !values.mail_enabled && !values.chat_enabled) {
    errors.channels = 'enabled requires at least one enabled channel';
  }
  if (values.enabled && values.goal_scope_mode === 'selected' && values.goal_ids.length === 0) {
    errors.goal_scope = 'goal_scope.goal_ids requires at least one goal when mode is selected';
  }
  const schedule = {
    id: existing && existing.id ? existing.id : null,
    enabled: values.enabled,
    cadence: values.cadence,
    send_time: values.send_time,
    timezone: values.timezone.trim(),
    goal_scope: {
      mode: values.goal_scope_mode,
      goal_ids: values.goal_scope_mode === 'selected' ? values.goal_ids : [],
    },
    channels: {
      mail: { enabled: values.mail_enabled, to: emailList.valid },
      chat: { enabled: values.chat_enabled && chatBound, target: chatTarget },
    },
  };
  return { values, errors, schedule };
}

function workLogErrorSummaryHtml(errors, title) {
  const keys = Object.keys(errors).filter((k) => errors[k]);
  if (!keys.length) return '';
  const anchors = {
    cadence: 'wl-cadence',
    send_time: 'wl-send-time',
    timezone: 'wl-timezone',
    mail: 'wl-mail-to',
    chat: 'wl-chat-enabled',
    channels: 'wl-channels',
    goal_scope: 'wl-goal-scope',
  };
  return `<div class="form-error-summary" role="alert">
    <strong>Fix ${keys.length === 1 ? 'this field' : 'these fields'} to ${esc(title)}:</strong>
    <ul>${keys.map((k) => {
      const msg = esc(errors[k]);
      return anchors[k] ? `<li><a href="#${anchors[k]}">${msg}</a></li>` : `<li>${msg}</li>`;
    }).join('')}</ul>
  </div>`;
}

function workLogFieldError(errors, key) {
  return errors[key] ? `<span class="field-error">${esc(errors[key])}</span>` : '';
}

function workLogRunStatusLabel(run) {
  if (run.status === 'skipped_no_goals') return 'Skipped — no goals in scope';
  if (run.quiet) return 'Quiet report — no recorded activity';
  if (run.status === 'rendered') return 'Rendered, not delivered';
  if (run.status === 'partial') return 'Partial delivery';
  if (run.status === 'sent') return 'Sent';
  if (run.status === 'failed') return 'Failed';
  if (run.status === 'due') return 'Due';
  return run.status || 'Unknown';
}

function workLogRunStatusHtml(run, base = '') {
  const channels = [];
  for (const ch of ['mail', 'chat']) {
    if (run[`delivered_${ch}_at`]) channels.push(`${ch} delivered ${esc(fmtTime(run[`delivered_${ch}_at`]))}`);
    else if (run[`failed_${ch}_at`]) channels.push(`${ch} failed ${esc(fmtTime(run[`failed_${ch}_at`]))}`);
    else channels.push(`${ch} not delivered`);
  }
  const retry = run.failed_channel || run.delivery_attempts > 0
    ? ` · retry ${esc(String(run.delivery_attempts || 0))}${run.failed_channel ? ` (${esc(run.failed_channel)})` : ''}`
    : '';
  const link = run.body_html
    ? ` · <a href="/reports/${encodeURIComponent(run.id)}">Open report</a>`
    : '';
  const error = run.error ? `<div class="meta field-error">Error: ${esc(run.error)}</div>` : '';
  const fallback = run.fallback ? ' · fallback narrative' : '';
  return `<li class="work-log-run" data-run-id="${esc(run.id)}" data-run-status="${esc(run.status)}">
    <div><strong>${esc(run.period_start)} to ${esc(run.period_end)}</strong> · <span class="badge state-${esc(run.status)}">${esc(workLogRunStatusLabel(run))}</span>${esc(fallback)}${retry}${link}</div>
    <div class="meta">${channels.join(' · ')}</div>
    ${error}
  </li>`;
}

function workLogRunsHtml(runs = [], ctx = {}) {
  const list = Array.isArray(runs) ? runs : [];
  if (!list.length) {
    return `<div class="card" data-work-log-runs><h2>Latest runs</h2><div class="meta">No report runs yet.</div></div>`;
  }
  const base = ctx.base || '';
  const items = list.slice(0, 10).map((run) => workLogRunStatusHtml(run, base)).join('');
  return `<div class="card" data-work-log-runs><h2>Latest runs</h2><ul class="work-log-run-list">${items}</ul></div>`;
}

function workLogSendNowHtml(sendNow, ctx) {
  if (!sendNow) return '';
  const base = ctx.base || '';
  if (sendNow.stage === 'confirm') {
    return `<div class="card" data-send-now-confirm><h2>Send now?</h2>
      <p>Send the last completed period to the enabled channels? This creates a run for your agent to deliver.</p>
      <form method="post" action="${base}/settings/reports/send-now" class="inline-form">
        ${hiddenCsrf(ctx)}
        <input type="hidden" name="confirm" value="1">
        <button type="submit" class="btn primary" data-send-now-confirmed>Send now</button>
        <a class="btn" href="${base}/settings/reports">Cancel</a>
      </form></div>`;
  }
  if (sendNow.stage === 'duplicate') {
    return `<div class="card" data-send-now-duplicate><h2>A report was already sent for this period</h2>
      <p>Run ${esc(sendNow.existingRunId || '')} already covers the last completed period. Send it again?</p>
      <form method="post" action="${base}/settings/reports/send-now" class="inline-form">
        ${hiddenCsrf(ctx)}
        <input type="hidden" name="confirm" value="1">
        <input type="hidden" name="force" value="1">
        <button type="submit" class="btn primary" data-send-again>Send again</button>
        <a class="btn" href="${base}/settings/reports">Cancel</a>
      </form></div>`;
  }
  if (sendNow.stage === 'error') {
    return `<div class="banner err" role="alert" data-send-now-error>${esc(sendNow.message || 'Could not send now.')}</div>`;
  }
  if (sendNow.stage === 'done') {
    const run = sendNow.run || {};
    const link = run.body_html ? ` · <a href="/reports/${encodeURIComponent(run.id)}">Open report</a>` : '';
    return `<div class="banner ok" role="status" data-send-now-done>Run ${esc(run.id || '')} ${sendNow.created ? 'created' : 'existing'} (${esc(workLogRunStatusLabel(run))}). Your agent will deliver it on its next check${link}.</div>`;
  }
  return '';
}

async function renderWorkLogSettingsPage(workspace, ctx, { schedule, goals, values, errors = {}, runs = null, sendNow = null } = {}) {
  const base = ctx.base || '';
  const runList = runs !== null ? runs : (schedule?.id ? await store.forWorkspace(workspace.id).listReportRuns({ scheduleId: schedule.id, limit: 10 }) : []);
  const chatBound = workLogChatBound(schedule, ctx, workspace);
  const v = values || workLogFormValuesFromSchedule(schedule);
  const err = errors || {};
  const cadenceOptions = WORK_LOG_CADENCES.map((c) => (
    `<option value="${c}"${v.cadence === c ? ' selected' : ''}>${c.charAt(0).toUpperCase() + c.slice(1)}</option>`
  )).join('');
  const goalRows = (goals || []).filter((g) => !g.is_misc).map((g) => {
    const checked = (v.goal_ids || []).includes(g.id) ? ' checked' : '';
    return `<label class="check-row"><input type="checkbox" name="goal_ids" value="${esc(g.id)}"${checked}> ${esc(g.title)} <span class="meta">(${esc(g.state)})</span></label>`;
  }).join('');
  const goalPicker = goalRows
    ? `<div class="goal-picker" id="wl-goal-picker">${goalRows}</div>`
    : '<div class="meta">No goals in this workspace yet.</div>';
  const mailTo = esc(v.mail_to || '');
  const chatDisabled = chatBound ? '' : ' disabled';
  const chatChecked = v.chat_enabled && chatBound ? ' checked' : '';
  return hostedPageShell('Reports / Work log', `
    <a class="back" href="${base}/settings">← Settings</a>
    <h1>Reports / Work log</h1>
    <div class="sub">Workspace ${esc(workspace.name)} · one schedule per workspace · period boundaries use the schedule timezone</div>
    ${workLogErrorSummaryHtml(err, 'save the schedule')}
    <div class="card">
      <form method="post" action="${base}/settings/reports" class="work-log-form">
        ${hiddenCsrf(ctx)}
        <div class="form-grid">
          <label class="field field-wide check-row" for="wl-enabled">
            <span><input type="checkbox" id="wl-enabled" name="enabled" value="1"${v.enabled ? ' checked' : ''}> Enabled</span>
            <span class="field-hint">Off means no runs. Preview still works.</span>
          </label>
          <label class="field" for="wl-cadence">Cadence
            <select id="wl-cadence" name="cadence">${cadenceOptions}</select>
            ${workLogFieldError(err, 'cadence')}
          </label>
          <label class="field" for="wl-send-time">Send time (HH:MM)
            <input type="time" id="wl-send-time" name="send_time" value="${esc(v.send_time || '')}" required>
            <span class="field-hint">Local time in the schedule timezone.</span>
            ${workLogFieldError(err, 'send_time')}
          </label>
          <label class="field field-wide" for="wl-timezone">IANA timezone
            <input type="text" id="wl-timezone" name="timezone" value="${esc(v.timezone || '')}" list="wl-timezone-list" required>
            <datalist id="wl-timezone-list">
              <option value="UTC"></option>
              <option value="America/Los_Angeles"></option>
              <option value="America/New_York"></option>
              <option value="Europe/London"></option>
              <option value="Europe/Kyiv"></option>
            </datalist>
            ${workLogFieldError(err, 'timezone')}
          </label>
          <fieldset class="field field-wide" id="wl-goal-scope">
            <legend>Goal scope</legend>
            <label class="check-row"><input type="radio" name="goal_scope_mode" value="all"${v.goal_scope_mode !== 'selected' ? ' checked' : ''}> All goals</label>
            <label class="check-row"><input type="radio" name="goal_scope_mode" value="selected"${v.goal_scope_mode === 'selected' ? ' checked' : ''}> Selected goals</label>
            <span class="field-hint">Only used when Selected goals is chosen.</span>
            ${goalPicker}
            ${workLogFieldError(err, 'goal_scope')}
          </fieldset>
          <fieldset class="field field-wide" id="wl-channels">
            <legend>Delivery channels</legend>
            <label class="check-row"><input type="checkbox" name="mail_enabled" value="1"${v.mail_enabled ? ' checked' : ''}> Mail</label>
            <label class="field" for="wl-mail-to">Mail recipients (one per line or comma-separated)
              <textarea id="wl-mail-to" name="mail_to" rows="3" placeholder="owner@example.com">${mailTo}</textarea>
              ${workLogFieldError(err, 'mail')}
            </label>
            <label class="check-row" for="wl-chat-enabled"><input type="checkbox" id="wl-chat-enabled" name="chat_enabled" value="1"${chatChecked}${chatDisabled}> Chat</label>
            ${chatBound
              ? `<input type="hidden" name="chat_target" value="${esc(v.chat_target || 'chief_of_staff_thread')}">`
              : '<span class="field-hint" id="wl-chat-hint">Chat stays off until a chief-of-staff thread is bound.</span>'}
            ${workLogFieldError(err, 'chat')}
            ${workLogFieldError(err, 'channels')}
          </fieldset>
        </div>
        <div class="form-actions">
          <button type="submit" class="btn primary">Save schedule</button>
          <a class="btn" href="${base}/settings/reports/preview">Preview</a>
        </div>
        <p class="meta">Preview generates the last completed period and sends nothing. It works even when the schedule is off.</p>
      </form>
    </div>
    <div class="card" data-send-now-card>
      <h2>Send now</h2>
      <p class="meta">Creates a run for the last completed period and hands it to your agent to deliver. Tenon does not send it itself.</p>
      ${workLogSendNowHtml(sendNow, ctx)}
      <form method="post" action="${base}/settings/reports/send-now" class="inline-form">
        ${hiddenCsrf(ctx)}
        <button type="submit" class="btn" data-send-now${schedule?.enabled ? '' : ' disabled'}>Send now</button>
      </form>
      ${schedule?.enabled ? '' : '<p class="meta">Enable the schedule and save before sending now.</p>'}
    </div>
    ${workLogRunsHtml(runList, ctx)}
  `, ctx, { active: 'settings' });
}

function safeHttpUrl(raw) {
  try {
    const u = new URL(String(raw));
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : null;
  } catch {
    return null;
  }
}

function workLogRefsSuffix(refs) {
  if (!Array.isArray(refs) || refs.length === 0) return '';
  return ` <span class="meta">(refs: ${refs.map((r) => `${esc(r.type)} ${esc(r.id)}`).join(', ')})</span>`;
}

function workLogLandingsHtml(pack) {
  if (!Array.isArray(pack.landings) || pack.landings.length === 0) {
    return `<div class="empty">${WORK_LOG_EMPTY.landings}</div>`;
  }
  const groups = Array.isArray(pack.landings_by_goal) && pack.landings_by_goal.length
    ? pack.landings_by_goal
    : [{ goal_title: null, landings: pack.landings }];
  return groups.map((group) => {
    const heading = group.goal_title ? esc(group.goal_title) : 'No goal';
    const items = (group.landings || []).map((l) => `<li>
      <strong>${esc(l.title)}</strong>
      <span class="meta"> · owner ${esc(l.owner_agent || 'unowned')} · done ${esc(fmtTime(l.done_at))} · evidence: ${esc(l.evidence_text || WORK_LOG_EMPTY.evidence_missing)}</span>
    </li>`).join('');
    return `<div class="report-group"><h3>${heading}</h3><ul class="report-list">${items}</ul></div>`;
  }).join('');
}

function workLogKpiHtml(pack) {
  const groups = Array.isArray(pack.kpi_progress) ? pack.kpi_progress : [];
  if (!groups.length) return `<div class="empty">${WORK_LOG_EMPTY.kpi_none}</div>`;
  return groups.map((group) => {
    const rows = Array.isArray(group.kpis) ? group.kpis : [];
    if (!rows.length) {
      return `<div class="report-group"><h3>${esc(group.goal_title || group.goal_id || 'Goal')}</h3><div class="meta">${WORK_LOG_EMPTY.kpi_none}</div></div>`;
    }
    const items = rows.map((k) => {
      const start = k.start_value === null || k.start_value === undefined ? WORK_LOG_EMPTY.kpi_start_missing : String(k.start_value);
      const end = k.end_value === null || k.end_value === undefined ? WORK_LOG_EMPTY.kpi_end_missing : String(k.end_value);
      const target = k.target === null || k.target === undefined ? '—' : String(k.target);
      const change = k.change === null || k.change === undefined ? '—' : String(k.change);
      const asOf = k.end_as_of || '—';
      const source = k.end_source || k.start_source || '—';
      return `<li><strong>${esc(k.name)}</strong>: start ${esc(start)}; end ${esc(end)}; target ${esc(target)}; change ${esc(change)}; as of ${esc(asOf)}; source ${esc(source)}${k.stale_label ? ` <span class="meta">(${esc(k.stale_label)})</span>` : ''}</li>`;
    }).join('');
    return `<div class="report-group"><h3>${esc(group.goal_title || group.goal_id || 'Goal')}</h3><ul class="report-list">${items}</ul></div>`;
  }).join('');
}

function workLogCandidatesHtml(candidates, emptyLabel) {
  const list = Array.isArray(candidates) ? candidates.slice(0, 3) : [];
  if (!list.length) return `<div class="empty">${emptyLabel}</div>`;
  return `<ul class="report-list">${list.map((c) => {
    const text = typeof c === 'string' ? c : c.text;
    return `<li>${esc(text)}${workLogRefsSuffix(c.refs)}</li>`;
  }).join('')}</ul>`;
}

function workLogPlanHtml(pack) {
  const plan = Array.isArray(pack.plan) ? pack.plan : [];
  if (!plan.length) return `<div class="empty">${WORK_LOG_EMPTY.plan}</div>`;
  return plan.map((goal) => {
    const title = esc(goal.goal_title || goal.goal_id || 'Goal');
    if (goal.empty) {
      return `<div class="report-group"><h3>${title}</h3><div class="meta">${WORK_LOG_EMPTY.plan}</div></div>`;
    }
    const mentioned = new Set(Array.isArray(goal.next_steps_mentions_task_ids) ? goal.next_steps_mentions_task_ids : []);
    const lines = [];
    if (goal.next_steps && mentioned.size === 0) lines.push(`<li>Next steps: ${esc(goal.next_steps)}</li>`);
    for (const t of goal.scheduled_tasks || []) {
      lines.push(`<li>Scheduled: ${esc(t.title)} — owner ${esc(t.owner_agent || 'unowned')} — next check ${esc(fmtTime(t.next_check_at))}</li>`);
    }
    for (const ask of goal.open_asks || []) {
      lines.push(`<li>Open ask: ${esc(ask.headline)} — needs by ${esc(fmtTime(ask.needs_by))}</li>`);
    }
    if (goal.target_date) lines.push(`<li>Target date: ${esc(goal.target_date)}</li>`);
    return `<div class="report-group"><h3>${title}</h3><ul class="report-list">${lines.join('')}</ul></div>`;
  }).join('');
}

function emptyWorkLogPack(workspace, schedule) {
  return {
    workspace: { name: workspace.name, slug: workspace.slug },
    cadence: schedule.cadence,
    timezone: schedule.timezone,
    period_start: null,
    period_end: null,
    generated_at: null,
    scope: { mode: schedule.goal_scope.mode, count: 0, removed_goal_ids: [] },
    landings: [],
    landings_by_goal: [],
    kpi_progress: [],
    highlights: [],
    lowlights: [],
    plan: [],
  };
}

async function loadWorkLogPreviewPack(ws, workspace, schedule) {
  try {
    if (typeof ws.buildWorkLogPreview === 'function') return await ws.buildWorkLogPreview({ schedule });
    if (typeof ws.buildWorkLogDataPack === 'function') return await ws.buildWorkLogDataPack({ schedule });
    if (typeof store.buildWorkLogPreview === 'function') return await store.buildWorkLogPreview({ ws, workspace, schedule });
    if (typeof store.buildWorkLogDataPack === 'function') return await store.buildWorkLogDataPack({ ws, workspace, schedule });
    // Bob's M0 backend adds lib/work-log.mjs; use it when the branch is merged.
    try {
      const mod = await import('./lib/work-log.mjs');
      if (mod && typeof mod.buildWorkLogDataPack === 'function') {
        const nowMs = Date.now();
        const cadence = schedule.cadence || 'weekly';
        const timezone = schedule.timezone || 'UTC';
        const last = typeof mod.lastCompletedPeriod === 'function'
          ? mod.lastCompletedPeriod(cadence, timezone, nowMs)
          : null;
        if (last) {
          return await mod.buildWorkLogDataPack({
            ws,
            workspace,
            cadence,
            timezone,
            goalScope: schedule.goal_scope || { mode: 'all', goal_ids: [] },
            periodStartMs: last.start_ms,
            periodEndMs: last.end_ms,
            nowMs,
            generatedAt: new Date(nowMs).toISOString(),
          });
        }
      }
    } catch {
      // Backend work-log module is not present on this branch yet.
    }
  } catch (err) {
    return { __error: err && err.message ? err.message : 'Could not build the preview.' };
  }
  return null;
}

async function renderWorkLogPreviewPage(workspace, ctx, { schedule, pack }) {
  const base = ctx.base || '';
  const p = pack && !pack.__error ? pack : emptyWorkLogPack(workspace, schedule);
  const packError = pack && pack.__error ? pack.__error : null;
  const workspaceName = (p.workspace && p.workspace.name) || workspace.name;
  const scope = p.scope || { mode: schedule.goal_scope.mode, count: 0, removed_goal_ids: [] };
  const removed = Array.isArray(scope.removed_goal_ids) && scope.removed_goal_ids.length
    ? ` · goal removed: ${scope.removed_goal_ids.join(', ')}`
    : '';
  return hostedPageShell('Work log preview', `
    <a class="back" href="${base}/settings/reports">← Reports / Work log</a>
    <h1>Work log preview</h1>
    <div class="sub">Last completed period · ${esc(workspaceName)}</div>
    <div class="banner preview-banner" role="status"><strong>Preview - nothing sent</strong> · This page uses the report template and sends nothing.</div>
    ${packError ? `<div class="banner err" role="alert">${esc(packError)}</div>` : ''}
    <section class="report-section" id="preview-header">
      <h2>Header</h2>
      <div class="card report-card">
        <div class="meta">Workspace: ${esc(workspaceName)}</div>
        <div class="meta">Cadence: ${esc(p.cadence || schedule.cadence)}</div>
        <div class="meta">Period: ${p.period_start ? esc(fmtTime(p.period_start)) : 'not available'} to ${p.period_end ? esc(fmtTime(p.period_end)) : 'not available'} (${esc(p.timezone || schedule.timezone)})</div>
        <div class="meta">Generated: ${p.generated_at ? esc(fmtTime(p.generated_at)) : 'not available'}</div>
        <div class="meta">Scope: ${esc(scope.count || 0)} goals (${esc(scope.mode || schedule.goal_scope.mode)})${esc(removed)}</div>
        ${p.first_report ? '<span class="badge">First report</span>' : ''}
      </div>
    </section>
    <section class="report-section" id="preview-landings">
      <h2>Landings</h2>
      ${workLogLandingsHtml(p)}
    </section>
    <section class="report-section" id="preview-kpis">
      <h2>KPI progress</h2>
      ${workLogKpiHtml(p)}
    </section>
    <section class="report-section" id="preview-highlights">
      <h2>Highlights</h2>
      ${workLogCandidatesHtml(p.highlights, WORK_LOG_EMPTY.highlights)}
    </section>
    <section class="report-section" id="preview-lowlights">
      <h2>Lowlights</h2>
      ${workLogCandidatesHtml(p.lowlights, WORK_LOG_EMPTY.lowlights)}
    </section>
    <section class="report-section" id="preview-plan">
      <h2>Plan for next period</h2>
      ${workLogPlanHtml(p)}
    </section>
  `, ctx, { active: 'settings' });
}

function parseKpiFormNumber(raw, field, { required = false } = {}) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    if (required) return { error: `${field} is required` };
    return { value: null };
  }
  const n = Number(raw);
  if (!Number.isFinite(n)) return { error: `${field} must be a finite number` };
  return { value: n };
}

function validateKpiAsOf(raw) {
  if (typeof raw !== 'string' || !raw.trim()) {
    return { error: 'as_of is required and must be an ISO date or timestamp' };
  }
  const value = raw.trim();
  const normalized = /^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T00:00:00.000Z` : value;
  const d = new Date(normalized);
  if (Number.isNaN(d.getTime())) return { error: 'as_of must be an ISO date or timestamp' };
  return { value: d.toISOString() };
}

function validateKpiSource(raw) {
  const value = String(raw || '').trim();
  if (!value) return { error: 'source is required and must be a non-empty string' };
  if (value.length > 300) return { error: 'source is too long (max 300 chars)' };
  return { value };
}

function validateGoalKpiCreateForm(form = {}) {
  const values = {
    name: String(form.name || '').trim(),
    unit: String(form.unit || '').trim(),
    direction: String(form.direction || 'increase'),
    baseline: String(form.baseline || '').trim(),
    target: String(form.target || '').trim(),
    current: String(form.current || '').trim(),
    as_of: String(form.as_of || '').trim(),
    source: String(form.source || '').trim(),
    source_url: String(form.source_url || '').trim(),
  };
  const errors = {};
  if (!values.name) errors.name = 'name is required';
  if (!['increase', 'decrease'].includes(values.direction)) {
    errors.direction = 'direction must be "increase" or "decrease"';
  }
  const baseline = parseKpiFormNumber(values.baseline, 'baseline');
  if (baseline.error) errors.baseline = baseline.error;
  const target = parseKpiFormNumber(values.target, 'target');
  if (target.error) errors.target = target.error;
  const current = parseKpiFormNumber(values.current, 'current', { required: true });
  if (current.error) errors.current = current.error;
  const asOf = validateKpiAsOf(values.as_of);
  if (asOf.error) errors.as_of = asOf.error;
  const source = validateKpiSource(values.source);
  if (source.error) errors.source = source.error;
  if (values.source_url && !safeHttpUrl(values.source_url)) {
    errors.source_url = 'source_url must be an http(s) URL';
  }
  return {
    values,
    errors,
    data: {
      name: values.name,
      unit: values.unit || null,
      direction: values.direction,
      baseline: baseline.value,
      target: target.value,
      current: current.value,
      as_of: asOf.value,
      source: source.value,
      source_url: values.source_url || null,
    },
  };
}

function validateGoalKpiSnapshotForm(form = {}) {
  const values = {
    value: String(form.value || '').trim(),
    as_of: String(form.as_of || '').trim(),
    source: String(form.source || '').trim(),
  };
  const errors = {};
  const value = parseKpiFormNumber(values.value, 'value', { required: true });
  if (value.error) errors.value = value.error;
  const asOf = validateKpiAsOf(values.as_of);
  if (asOf.error) errors.as_of = asOf.error;
  const source = validateKpiSource(values.source);
  if (source.error) errors.source = source.error;
  return { values, errors, data: { value: value.value, as_of: asOf.value, source: source.value } };
}

async function listKpiSnapshots(ws, kpiId) {
  if (typeof ws.listGoalKpiSnapshots !== 'function') return [];
  try {
    const rows = await ws.listGoalKpiSnapshots({ kpiId });
    return Array.isArray(rows) ? rows : [];
  } catch {
    return [];
  }
}

function kpiFieldError(errors, key) {
  return errors[key] ? `<span class="field-error">${esc(errors[key])}</span>` : '';
}

async function renderGoalKpisSection(ws, goal, ctx, opts = {}) {
  const base = ctx.base || '';
  let kpis = [];
  if (typeof ws.listGoalKpis === 'function') {
    try {
      const rows = await ws.listGoalKpis(goal.id);
      if (Array.isArray(rows)) kpis = rows;
    } catch {
      kpis = [];
    }
  }
  const errors = opts.kpiErrors || {};
  const values = opts.kpiValues || {};
  const fieldValue = (name) => esc(values[name] === undefined || values[name] === null ? '' : String(values[name]));
  const errorKeys = Object.keys(errors).filter((k) => errors[k]);
  const summary = errorKeys.length
    ? `<div class="form-error-summary" role="alert"><strong>Fix ${errorKeys.length === 1 ? 'this field' : 'these fields'} to add the KPI:</strong>
        <ul>${errorKeys.map((k) => `<li><a href="#kpi-${esc(k)}">${esc(errors[k])}</a></li>`).join('')}</ul>
      </div>`
    : '';
  const cards = [];
  for (const kpi of kpis) {
    const snapshots = await listKpiSnapshots(ws, kpi.id);
    const history = snapshots.length
      ? `<ul class="kpi-history">${snapshots.slice().reverse().map((s) => `<li>
          <strong>${esc(s.value)}</strong> · as of ${esc(String(s.as_of).slice(0, 10))} · source: ${esc(s.source)} · recorded ${esc(fmtTime(s.recorded_at))}${s.recorded_by ? ` by ${esc(s.recorded_by)}` : ''}
        </li>`).join('')}</ul>`
      : '<div class="meta">No values recorded yet.</div>';
    const sourceUrl = kpi.source_url ? safeHttpUrl(kpi.source_url) : null;
    const sourceHtml = kpi.source
      ? (sourceUrl
        ? `<a href="${esc(sourceUrl)}" target="_blank" rel="noopener noreferrer">${esc(kpi.source)}</a>`
        : esc(kpi.source))
      : '—';
    cards.push(`<div class="card kpi-card" id="kpi-${esc(kpi.id)}">
      <div class="row"><strong>${esc(kpi.name)}</strong><span class="badge">${esc(kpi.direction)}</span></div>
      <div class="meta">unit: ${esc(kpi.unit || '—')} · baseline: ${kpi.baseline === null || kpi.baseline === undefined ? '—' : esc(kpi.baseline)} · target: ${kpi.target === null || kpi.target === undefined ? '—' : esc(kpi.target)} · current: ${kpi.current === null || kpi.current === undefined ? '—' : esc(kpi.current)}${kpi.current_as_of ? ` (as of ${esc(String(kpi.current_as_of).slice(0, 10))})` : ''} · source: ${sourceHtml}</div>
      <div class="kpi-history-wrap"><div class="meta"><strong>History</strong></div>${history}</div>
      <details class="kpi-record"><summary>Record value</summary>
        <form method="post" action="${base}/goals/${encodeURIComponent(goal.id)}/kpis/${encodeURIComponent(kpi.id)}/snapshots" class="add-task-form">
          ${hiddenCsrf(ctx)}
          <div class="form-grid">
            <label class="field">Value
              <input type="text" name="value" inputmode="decimal" required value="">
            </label>
            <label class="field">As of (date)
              <input type="date" name="as_of" required value="">
            </label>
            <label class="field field-wide">Source (required)
              <input type="text" name="source" maxlength="300" required value="">
            </label>
          </div>
          <div class="form-actions"><button type="submit" class="btn">Record value</button></div>
        </form>
      </details>
    </div>`);
  }
  const listHtml = cards.length ? cards.join('') : '<div class="empty">No KPI defined for this goal</div>';
  return `<section class="goal-kpis" id="goal-kpis">
    <h2>KPIs <span class="count">${kpis.length}</span></h2>
    ${opts.kpiError ? `<div class="banner err" role="alert">${esc(opts.kpiError)}</div>` : ''}
    ${summary}
    ${listHtml}
    <details class="kpi-add"${errorKeys.length ? ' open' : ''}><summary>Add KPI</summary>
      <form method="post" action="${base}/goals/${encodeURIComponent(goal.id)}/kpis" class="add-task-form">
        ${hiddenCsrf(ctx)}
        <div class="form-grid">
          <label class="field field-wide">Name
            <input type="text" id="kpi-name" name="name" required maxlength="200" value="${fieldValue('name')}">${kpiFieldError(errors, 'name')}
          </label>
          <label class="field">Unit
            <input type="text" id="kpi-unit" name="unit" maxlength="60" placeholder="users, %, days" value="${fieldValue('unit')}">${kpiFieldError(errors, 'unit')}
          </label>
          <label class="field">Direction
            <select id="kpi-direction" name="direction">
              <option value="increase"${values.direction !== 'decrease' ? ' selected' : ''}>increase</option>
              <option value="decrease"${values.direction === 'decrease' ? ' selected' : ''}>decrease</option>
            </select>${kpiFieldError(errors, 'direction')}
          </label>
          <label class="field">Baseline
            <input type="text" id="kpi-baseline" name="baseline" inputmode="decimal" value="${fieldValue('baseline')}">${kpiFieldError(errors, 'baseline')}
          </label>
          <label class="field">Target
            <input type="text" id="kpi-target" name="target" inputmode="decimal" value="${fieldValue('target')}">${kpiFieldError(errors, 'target')}
          </label>
          <label class="field">Current
            <input type="text" id="kpi-current" name="current" inputmode="decimal" required value="${fieldValue('current')}">${kpiFieldError(errors, 'current')}
          </label>
          <label class="field">As of (date)
            <input type="date" id="kpi-as_of" name="as_of" required value="${fieldValue('as_of')}">${kpiFieldError(errors, 'as_of')}
          </label>
          <label class="field field-wide">Source (required)
            <input type="text" id="kpi-source" name="source" maxlength="300" required placeholder="Stripe, analytics, manual count" value="${fieldValue('source')}">${kpiFieldError(errors, 'source')}
          </label>
          <label class="field field-wide">Source URL (optional)
            <input type="url" id="kpi-source_url" name="source_url" maxlength="500" placeholder="https://" value="${fieldValue('source_url')}">${kpiFieldError(errors, 'source_url')}
          </label>
        </div>
        <div class="form-actions"><button type="submit" class="btn primary">Add KPI</button></div>
      </form>
    </details>
  </section>`;
}

async function handleWorkLogSettingsForm(req, res, ws, workspace, ctx, form, url) {
  const base = ctx.base || '';
  const existingRow = await loadWorkLogScheduleRow(ws, workspace);
  const existing = normalizeWorkLogScheduleRow(existingRow, ctx, workspace);
  const goals = await ws.listGoals();
  const chatBound = workLogChatBound(existing, ctx, workspace);
  const { values, errors, schedule } = validateWorkLogSettingsForm(form, {
    existing: existingRow,
    goals,
    ownerEmail: (await reportScheduleOwnerEmail(workspace)) || (ctx.user && ctx.user.email) || '',
    chatBound,
  });
  if (Object.keys(errors).length) {
    setRequestErrorCode(res, 'form_invalid');
    const html = await renderWorkLogSettingsPage(workspace, ctx, {
      schedule: existing,
      goals,
      values,
      errors,
    });
    sendHtml(res, 400, html);
    return;
  }
  try {
    const saved = await saveWorkLogSchedule(ws, workspace, schedule);
    await auditScheduleChange(req, workspace, (ctx.user && (ctx.user.email || ctx.user.id)) || 'owner', saved);
  } catch (err) {
    if (err instanceof HttpError) {
      const html = await renderWorkLogSettingsPage(workspace, ctx, {
        schedule: existing,
        goals,
        values,
        errors: { _form: err.message },
      });
      sendHtml(res, err.status || 400, html);
      return;
    }
    throw err;
  }
  sendRedirect(res, `${base}/settings/reports?flash=report_schedule_saved`, 303);
}

async function handleGoalKpiCreateForm(res, ws, ctx, goalRow, form, url, { actor = 'owner' } = {}) {
  const { values, errors, data } = validateGoalKpiCreateForm(form);
  if (Object.keys(errors).length) {
    setRequestErrorCode(res, 'form_invalid');
    const html = await renderGoalPage(ws, goalRow, url, ctx, { kpiValues: values, kpiErrors: errors });
    sendHtml(res, 400, html);
    return;
  }
  if (typeof ws.createGoalKpi !== 'function' || typeof ws.appendGoalKpiSnapshot !== 'function') {
    const html = await renderGoalPage(ws, goalRow, url, ctx, {
      kpiValues: values,
      kpiError: 'KPI storage is not available yet.',
    });
    sendHtml(res, 503, html);
    return;
  }
  const now = nowIso();
  const kpiId = newId('kpi');
  await ws.createGoalKpi({
    id: kpiId,
    goal_id: goalRow.id,
    name: data.name,
    unit: data.unit,
    direction: data.direction,
    baseline: data.baseline,
    target: data.target,
    source: data.source,
    source_url: data.source_url,
    updated_by: actor,
    now,
  });
  await ws.appendGoalKpiSnapshot({
    id: newId('kps'),
    kpi_id: kpiId,
    goal_id: goalRow.id,
    value: data.current,
    as_of: data.as_of,
    source: data.source,
    recorded_by: actor,
    recorded_at: now,
  });
  sendRedirect(res, `${ctx.base || ''}/goals/${encodeURIComponent(goalRow.id)}?flash=kpi_created`, 303);
}

async function handleGoalKpiSnapshotForm(res, ws, ctx, goalRow, kpiId, form, url, { actor = 'owner' } = {}) {
  const kpi = typeof ws.getGoalKpi === 'function' ? await ws.getGoalKpi(kpiId) : null;
  if (!kpi || kpi.goal_id !== goalRow.id) {
    sendHtml(res, 404, renderMessagePage('Not found', 'That KPI does not exist for this goal.', { link: `${ctx.base || ''}/goals/${encodeURIComponent(goalRow.id)}`, linkLabel: 'Back' }));
    return;
  }
  const { values, errors, data } = validateGoalKpiSnapshotForm(form);
  if (Object.keys(errors).length) {
    setRequestErrorCode(res, 'form_invalid');
    const html = await renderGoalPage(ws, goalRow, url, ctx, { kpiError: Object.values(errors)[0] });
    sendHtml(res, 400, html);
    return;
  }
  if (typeof ws.appendGoalKpiSnapshot !== 'function') {
    const html = await renderGoalPage(ws, goalRow, url, ctx, { kpiError: 'KPI storage is not available yet.' });
    sendHtml(res, 503, html);
    return;
  }
  await ws.appendGoalKpiSnapshot({
    id: newId('kps'),
    kpi_id: kpiId,
    goal_id: goalRow.id,
    value: data.value,
    as_of: data.as_of,
    source: data.source,
    recorded_by: actor,
    recorded_at: nowIso(),
  });
  sendRedirect(res, `${ctx.base || ''}/goals/${encodeURIComponent(goalRow.id)}?flash=kpi_recorded`, 303);
}

async function renderDecisionsPage(ws, url, ctx = {}) {
  const base = ctx.base || '';
  const resolver = makeUserResolver(ws);
  const dir = await resolver.dir();
  const members = AUTH_ON && ctx.workspace ? (await handleListMembers(ctx.workspace)).members : [];
  const privileged = ctx.member && ['owner', 'admin'].includes(String(ctx.member.role || '').toLowerCase());
  const hb = await ws.heartbeatStatus({ includeDue: false });
  const allQueue = await ws.queueRows({ filter: 'all' });
  let queue = allQueue;
  const pageMine = parseMineParam(url);
  if (pageMine) {
    const viewerId = ctx && ctx.user && ctx.user.id ? ctx.user.id : null;
    if (!viewerId) {
      throw new HttpError(400, 'mine=1 requires a signed-in session', undefined, 'mine_requires_session');
    }
    queue = queue.filter((item) => (item.assignee_user_id ?? null) === viewerId);
  }
  const unassignedFilter = privileged && url.searchParams.get('assignee_user_id') === 'unassigned';
  if (unassignedFilter) queue = queue.filter((item) => itemIsUnassigned(item, dir));
  const goals = await ws.listGoals();
  const goalById = new Map(goals.map((g) => [g.id, g]));
  const tasks = await ws.listTasks({});
  const taskById = new Map(tasks.map((t) => [t.id, t]));
  const goalIdByTask = new Map(tasks.map((t) => [t.id, t.goal_id]));
  const flash = await flashHtml(ws, url);
  const banner = heartbeatBanner(hb);
  const decorated = [];
  for (const raw of queue) {
    const item = await resolver.decorateItem(raw);
    const taskRow = taskById.get(item.task_id);
    item.task_owner = taskRow ? await resolver.ref(taskRow.owner_user_id ?? null) : null;
    decorated.push(item);
  }
  const unassignedCount = allQueue.filter((item) => itemIsUnassigned(item, dir)).length;
  const itemsHtml = decorated.length
    ? decorated.map((item) => queueItemHtml(
        item,
        `${base}/decisions`,
        ctx,
        goalById.get(goalIdByTask.get(item.task_id)) || null,
        members
      )).join('')
    : (pageMine
      ? `<div class="empty mine-empty"><strong>Nothing is on you right now.</strong><p><a class="btn small" href="${esc(base)}/decisions">Show all work</a></p>${privileged && unassignedCount > 0 ? `<p><a href="${esc(base)}/decisions?assignee_user_id=unassigned">${unassignedCount} unassigned items</a></p>` : ''}</div>`
      : '<div class="empty">Nothing is waiting on you.</div>');
  const unassignedChip = privileged
    ? `<a class="chip owner-chip owner-unassigned" href="${esc(base)}/decisions?assignee_user_id=unassigned">Unassigned (${unassignedCount})</a>`
    : '';
  const mineChip = mineToggleHtml(ctx, { chipClass: 'chip mine-chip' });
  return renderWorkspaceListPage({
    title: 'Decisions',
    ctx,
    active: 'decisions',
    heading: 'Decisions',
    sub: 'Everything waiting on you · answer, defer, or drop · refreshed every 60s',
    flash,
    bodyHtml: `${membersDatalistHtml(members)}${banner}<h2>Open queue <span class="count">${decorated.length}</span> ${mineChip} ${unassignedChip}</h2>${itemsHtml}`,
  });
}

function renderGoalTaskForm(goal, tasks, ctx, values = {}) {
  const base = ctx.base || '';
  const fieldValue = (name, fallback = '') => {
    const v = values[name];
    if (v === undefined || v === null) return esc(fallback);
    return esc(String(v));
  };
  const optionsValue = Array.isArray(values.options)
    ? values.options.join('\n')
    : (values.options === undefined || values.options === null ? '' : String(values.options));
  const selectedParent = values.parent_id === undefined || values.parent_id === null
    ? ''
    : String(values.parent_id);
  const selectedKind = values.kind === undefined || values.kind === null || values.kind === ''
    ? 'decision'
    : String(values.kind);
  const parentCandidates = tasks.filter((t) => !t.parent_id && !TERMINAL_STATES.has(t.state));
  const parentOptions = [
    `<option value="">None (top-level task)</option>`,
    ...parentCandidates.map((t) => `<option value="${esc(t.id)}"${selectedParent === t.id ? ' selected' : ''}>${esc(t.title)}</option>`),
  ].join('');
  const kindOptions = ACTION_ITEM_KINDS.map((kind) => (
    `<option value="${esc(kind)}"${selectedKind === kind ? ' selected' : ''}>${esc(kind)}</option>`
  )).join('');
  return `<h2>Add task</h2>
  <div class="card add-task-card">
    <form method="post" action="${base}/goals/${encodeURIComponent(goal.id)}/tasks" class="add-task-form" enctype="multipart/form-data">
      ${hiddenCsrf(ctx)}
      <div class="form-grid">
        <label class="field field-wide">Title
          <input type="text" name="title" required maxlength="300" value="${fieldValue('title')}">
        </label>
        <label class="field field-wide">Outcome
          <textarea name="outcome" rows="2" maxlength="4000">${fieldValue('outcome')}</textarea>
        </label>
        <label class="field field-wide">Acceptance
          <textarea name="acceptance" rows="2" maxlength="4000">${fieldValue('acceptance')}</textarea>
        </label>
        <label class="field">Agent
          <input type="text" name="owner_agent" maxlength="300" value="${fieldValue('owner_agent')}">
        </label>
        <label class="field">Owner (human)
          <input type="search" name="owner_email" list="ui-members-list" placeholder="Name or email (optional)" value="${fieldValue('owner_email')}">
        </label>
        <label class="field">Parent task
          <select name="parent_id">${parentOptions}</select>
        </label>
        <label class="field">Needs by
          <input type="text" name="needs_by" placeholder="2026-12-23T17:00:00Z" value="${fieldValue('needs_by')}">
        </label>
        <label class="field">Priority
          <select name="priority">${priorityOptionsHtml(values.priority ?? 'medium')}</select>
        </label>
        <label class="field">Next check at
          <input type="text" name="next_check_at" placeholder="Defaults to now" value="${fieldValue('next_check_at')}">
        </label>
      </div>
      <fieldset class="blocked-section">
        <legend>Blocked on Slava (optional)</legend>
        <div class="meta">Fill this in to create a queued action item on the new task in the same step.</div>
        <div class="form-grid">
          <label class="field field-wide">Headline
            <input type="text" name="headline" maxlength="120" value="${fieldValue('headline')}">
          </label>
          <label class="field field-wide">Question
            <textarea name="question" rows="2" maxlength="1000">${fieldValue('question')}</textarea>
          </label>
          <label class="field">Kind
            <select name="kind">${kindOptions}</select>
          </label>
          <label class="field">Recommendation
            <input type="text" name="recommendation" maxlength="4000" value="${fieldValue('recommendation')}">
          </label>
          <label class="field field-wide">Options (one per line, up to 4, decision only)
            <textarea name="options" rows="3" maxlength="4000">${esc(optionsValue)}</textarea>
          </label>
          ${renderAttachmentUpload()}
          <label class="field">Needs by
            <input type="text" name="blocked_needs_by" placeholder="2026-12-23T17:00:00Z" value="${fieldValue('blocked_needs_by')}">
          </label>
        </div>
      </fieldset>
      <button type="submit" class="btn primary">Add task</button>
    </form>
  </div>`;
}

const CONTEXT_HELP_SET = 'Tenon stores this link but does not read Context4, so it cannot confirm the pack exists or that your agent can open it. If it is missing or unreadable, agents continue without it.';
const CONTEXT_HELP_ABSENT = 'Optional. Paste a Context4 pack link so agents load the same background before working this goal.';
const CONTEXT_HINT = "Use login/context-id or paste the pack's context4.ai link. Context4 ids are case-sensitive.";
const CONTEXT_ERR = "That does not look like a Context4 link. Use login/context-id or paste the pack's context4.ai link.";
const CONTEXT_REF_PART_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

// Build the Context4 viewer URL from a stored canonical ref (login/context-id).
// Returns null for a stored value that does not parse; the UI then shows the raw
// text with no outbound link rather than guessing a URL.
function contextRefViewerUrl(ref) {
  if (typeof ref !== 'string') return null;
  const parts = ref.split('/');
  if (parts.length !== 2) return null;
  const [login, contextId] = parts;
  if (!CONTEXT_REF_PART_RE.test(login) || !CONTEXT_REF_PART_RE.test(contextId)) return null;
  return `https://context4.tenon.page/view-context?id=${encodeURIComponent(contextId)}&owner=${encodeURIComponent(login)}`;
}

function contextBlockHtml(goal, ctx, opts = {}) {
  const base = ctx.base || '';
  const ref = typeof goal.context_ref === 'string' && goal.context_ref ? goal.context_ref : null;
  const hasRef = Boolean(ref);
  const error = opts.contextError ? CONTEXT_ERR : null;
  const value = opts.contextValue !== undefined ? opts.contextValue : (ref || '');
  const describedBy = error ? 'ctx-ref-hint ctx-ref-error' : 'ctx-ref-hint';
  const viewerUrl = hasRef ? contextRefViewerUrl(ref) : null;
  const line = hasRef
    ? `<span class="ctx-label">Context4 context</span>
        <code class="ctx-ref">${esc(ref)}</code>
        <span class="badge ctx-badge">Not verified</span>
        ${viewerUrl ? `<a href="${esc(viewerUrl)}" target="_blank" rel="noopener noreferrer">Open in Context4<span class="sr-only"> (opens in new tab)</span></a>` : ''}`
    : `<span class="ctx-label">Context4 context</span>
        <span class="ctx-none">Not linked</span>`;
  const errorHtml = error
    ? `\n          <p class="ctx-error" id="ctx-ref-error" role="alert">${esc(error)}</p>`
    : '';
  return `<div class="ctx-block">
      <div class="ctx-line">
        ${line}
      </div>
      <p class="ctx-help">${esc(hasRef ? CONTEXT_HELP_SET : CONTEXT_HELP_ABSENT)}</p>
      <details class="ctx-edit"${error ? ' open' : ''}><summary>${hasRef ? 'Edit context link' : 'Link a context'}</summary>
        <form class="ctx-form" method="post" action="${base}/goals/${encodeURIComponent(goal.id)}">
          ${hiddenCsrf(ctx)}
          <label class="field">Context4 link
            <input type="text" name="context_ref" id="ctx-ref-input" maxlength="200" placeholder="login/context-id" value="${esc(value)}" aria-describedby="${describedBy}"${error ? ' aria-invalid="true" autofocus' : ''}>
          </label>${errorHtml}
          <div class="ctx-actions">
            <button type="submit" name="action" value="save" class="btn">Save context</button>
            <button type="submit" name="action" value="clear" class="btn danger">Remove link</button>
          </div>
          <p class="hint" id="ctx-ref-hint">${esc(CONTEXT_HINT)}</p>
        </form>
      </details>
    </div>`;
}

async function renderLockedGoalPage(ws, goalRow, url, ctx = {}, opts = {}) {
  const base = ctx.base || '';
  const goal = { ...goalOut(goalRow), ...(await nextStepsFields(ws, goalRow)) };
  const state = await loadPullForwardState(ws, ctx);
  const runs = (state.runs || []).slice(0, 30);
  const lastRun = state.last_run || runs[0] || null;
  const flash = await flashHtml(ws, url);
  const errorBanner = opts.error ? `<div class="banner err" role="alert">${esc(opts.error)}</div>` : '';
  const outcome = goal.outcome || PF_GOAL_OUTCOME;
  const nextScan = state.next_scan_at ? fmtHumanTime(state.next_scan_at) : `${PF_SCAN_TIME} UTC`;
  const standingTask = state.standing_task;
  const switchHref = `${base}/settings#pull-forward`;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${FAVICON_LINKS}
<title>${esc(goal.title)} — Tenon</title>
<style>${PAGE_CSS}</style>
${ANALYTICS_HEAD_HTML}
</head>
<body>
${ANALYTICS_BODY_HTML}
<main>
  ${hostedNavHtml(ctx, 'goals')}
  <a class="back" href="${base}/">← All goals</a>
  <h1>${lockIconSvg()}${esc(goal.title)}</h1>
  <div class="sub">Goal ${esc(goal.id)} · <span class="badge state-${esc(goal.state)}">${esc(goal.state)}</span> · <span class="badge pf-badge">Experimental</span> · <span class="badge pf-locked-badge">${lockIconSvg()}Locked</span></div>
  ${flash}
  ${errorBanner}

  <div class="card goal-detail pf-detail">
    <div class="pf-pinned-line">${esc(pinnedSummary(lastRun))}</div>
    <div class="meta">Target date: none · Owner: system · State: ${esc(goal.state)}</div>
    <p class="outcome">${linkify(outcome)}</p>
    ${goal.status_note ? `<p class="status-note">${linkify(goal.status_note)}</p>` : ''}
    ${nextStepsHtml(goal)}
    <div class="pf-next-scan"><strong>Next scan:</strong> ${esc(nextScan)}</div>
    <div class="meta pf-excluded">Locked by the workspace switch. Excluded from goal totals, on-time rate, and weekly goal counts.</div>
    <div class="pf-detail-actions"><a class="btn" href="${switchHref}">Open the switch in Settings</a></div>
  </div>

  ${standingTask ? `<div class="card pf-standing">
    <div class="row"><span class="title">${lockIconSvg()}${esc(standingTask.title || 'Nightly pull-forward scan')}</span><span class="badge">Locked</span></div>
    <div class="meta">Runs nightly at ${PF_SCAN_TIME} UTC. The service advances it; it cannot be edited, completed, or dropped here.</div>
  </div>` : ''}

  <h2>Last run</h2>
  <div class="card pf-last-run">
    <div class="pf-pinned-line">${esc(pinnedSummary(lastRun))}</div>
    ${lastRun ? `<div class="meta">Run <code>${esc(lastRun.run_id || lastRun.id || '—')}</code> · ${esc(runTriggerLabel(lastRun.trigger))} · ${esc(formatRunWhen(lastRun.started_at || lastRun.created_at))} UTC</div>` : '<div class="meta">The nightly scan has not run yet.</div>'}
  </div>

  <h2>Goal reports <span class="meta">report only</span></h2>
  ${goalReportsHtml(runs)}

  <h2>Metrics <span class="meta">last 7 days</span></h2>
  ${pullForwardMetricsHtml(runs, state)}

  <h2>Run history <span class="count">${runs.length}</span></h2>
  ${runHistoryHtml(runs)}

  <h2>Moved tasks</h2>
  ${movedTasksTableHtml(runs)}

  <footer>
    <a href="${base}/">goals</a>
    ${COOKIE_SETTINGS_LINK}
    ${SERVICE_FOOTER_LINKS}
    ${ctx.hosted ? '' : `<a href="/api/goals/${encodeURIComponent(goal.id)}">goal JSON</a>`}
    <a href="/health">health</a>
  </footer>
</main>
${CONSENT_BANNER_HTML}
${attachmentLightboxHtml()}
${REFRESH_SCRIPT}
<script src="/assets/tenon-ui.js" defer></script>
</body>
</html>`;
}

function fmtResultNumber(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return String(value);
  return new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 }).format(n);
}

function fmtResultDate(dateStr) {
  if (typeof dateStr !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return String(dateStr ?? '');
  const d = new Date(`${dateStr}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return dateStr;
  return `${d.getUTCDate()} ${MONTHS_SHORT[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

function resultSparklineHtml(result) {
  const daily = result && Array.isArray(result.daily) ? result.daily : null;
  if (!daily || daily.length < 30) return '';
  const points = daily.slice(-30);
  const computedMs = Date.parse(result.computed_at);
  const endDate = Number.isNaN(computedMs)
    ? points[points.length - 1].date
    : new Date(computedMs).toISOString().slice(0, 10);
  const endMs = Date.parse(`${endDate}T00:00:00Z`);
  if (Number.isNaN(endMs)) return '';
  for (let i = 0; i < 30; i += 1) {
    const expected = new Date(endMs - (29 - i) * 86400000).toISOString().slice(0, 10);
    if (points[i].date !== expected) return '';
  }
  const values = points.map((p) => Number(p.value));
  if (values.some((v) => !Number.isFinite(v))) return '';
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max - min;
  const coords = values.map((v, i) => {
    const x = (i / 29) * 72;
    const y = span === 0 ? 12 : 22 - ((v - min) / span) * 20;
    return `${x.toFixed(2)},${y.toFixed(2)}`;
  }).join(' ');
  return `<svg class="result-spark" width="72" height="24" viewBox="0 0 72 24" aria-hidden="true" focusable="false">
          <title>Last 30 days</title>
          <polyline fill="none" stroke="#0F172A" stroke-width="1.5" points="${coords}"/>
        </svg>`;
}

function resultBlockHtml(result, nowMs = Date.now()) {
  if (!result) return '';
  const valueStr = fmtResultNumber(result.value);
  const targetStr = fmtResultNumber(result.target);
  let meta;
  if (result.state === 'reached') {
    meta = result.reached_at
      ? `Target ${esc(targetStr)} · <span class="result-reached">Reached ${esc(fmtResultDate(result.reached_at))}</span>`
      : `Target ${esc(targetStr)} · reached`;
  } else {
    const remaining = Math.max(0, result.target - result.value);
    meta = `Target ${esc(targetStr)} · ${esc(fmtResultNumber(remaining))} to go`;
  }
  const stale = resultStaleLevel(result.computed_at, nowMs);
  if (stale) {
    meta += ` · <span class="result-stale result-stale-${stale}">stale</span>`;
  }
  const spark = resultSparklineHtml(result);
  return `<div class="result-block" role="group" aria-label="Result">
    <div class="result-label">RESULT</div>
    <div class="result-row">
      <span class="result-value">${esc(valueStr)}</span>
      <span class="result-unit">${esc(result.label)}</span>${spark ? `\n      ${spark}` : ''}
    </div>
    <div class="result-meta">${meta}</div>
  </div>`;
}

async function renderGoalPage(ws, goalRow, url, ctx = {}, opts = {}) {
  if (isLockedGoal(goalRow)) return renderLockedGoalPage(ws, goalRow, url, ctx, opts);
  const base = ctx.base || '';
  const resolver = makeUserResolver(ws);
  const dir = await resolver.dir();
  const members = AUTH_ON && ctx.workspace ? (await handleListMembers(ctx.workspace)).members : [];
  const goal = { ...goalOut(goalRow), ...(await nextStepsFields(ws, goalRow)), ...standingFields(goalRow) };
  const goalResult = await resolveGoalResultView(ws, goalRow, ctx.workspace || null);
  const goalResultHtml = resultBlockHtml(goalResult);
  const standing = isStandingGoal(goal);
  let standingEvents = [];
  let standingHistory = '';
  if (standing) {
    standingEvents = await ws.listGoalEvents(goal.id, 200);
    const checks = checksFromGoalEvents(standingEvents);
    standingHistory = standingHistoryHtml(checks.length ? checks : standingChecksFromGoal(goal));
  }
  const editValues = opts.editValues || {
    title: goal.title ?? '',
    outcome: goal.outcome ?? '',
    target_date: goal.target_date ?? '',
    owner_agent: goal.owner_agent ?? '',
    next_steps: goal.next_steps_source === 'explicit'
      ? (goal.next_steps_effective ?? '')
      : (goal.next_steps ?? ''),
  };
  const editErrors = opts.editErrors || {};
  const editFieldValue = (name) => esc(editValues[name] === undefined || editValues[name] === null ? '' : String(editValues[name]));
  const editErrFor = (name) => editErrors[name] || null;
  const editInvalid = (name) => (editErrFor(name) ? ' aria-invalid="true"' : '');
  const editDescribedBy = (name, hintId) => {
    const ids = [];
    if (editErrFor(name)) ids.push(`goal-${name}-error`);
    if (hintId) ids.push(hintId);
    return ids.length ? ` aria-describedby="${ids.join(' ')}"` : '';
  };
  const editErrorHtml = (name) => (editErrFor(name)
    ? `\n        <span class="field-error" id="goal-${name}-error">${esc(editErrFor(name))}</span>`
    : '');
  const editErrorKeys = Object.keys(editErrors).filter((name) => editErrors[name]);
  const editSummaryHtml = editErrorKeys.length
    ? `\n  <div class="form-error-summary" role="alert">
    <strong>Fix ${editErrorKeys.length === 1 ? 'this field' : 'these fields'} to update the goal:</strong>
    <ul>${editErrorKeys.map((name) => {
      const msg = esc(editErrors[name]);
      return name === '_form' ? `<li>${msg}</li>` : `<li><a href="#goal-${esc(name)}">${msg}</a></li>`;
    }).join('')}</ul>
  </div>`
    : '';
  const counts = await ws.goalCounts(goal.id);
  const closed = await ws.goalClosedItems(goal.id);
  const inlineItems = await decorateItems(resolver, await ws.goalInlineItems(goal.id));
  const hb = await ws.heartbeatStatus({ includeDue: false });
  const flash = await flashHtml(ws, url);
  const errorBanner = opts.error ? `<div class="banner err">${esc(opts.error)}</div>` : '';
  const returnPath = `${base}/goals/${goal.id}`;
  const kpiSectionHtml = await renderGoalKpisSection(ws, goal, ctx, {
    kpiErrors: opts.kpiErrors,
    kpiValues: opts.kpiValues,
    kpiError: opts.kpiError,
  });
  const externalGoalLineHtml = isMainWorkspaceMember(ctx) && goal.id === EXTERNAL_WORKSPACES_GOAL_ID
    ? externalWorkspacesGoalLineHtml(await externalWorkspacesMetricState())
    : '';
  const allTaskRows = await ws.listTasksByGoal(goal.id, { mode: 'goalPage' });
  let taskRows = allTaskRows;
  const pageMine = parseMineParam(url);
  if (pageMine) {
    const viewerId = ctx && ctx.user && ctx.user.id ? ctx.user.id : null;
    if (!viewerId) {
      throw new HttpError(400, 'mine=1 requires a signed-in session', undefined, 'mine_requires_session');
    }
    const onYouItemTaskIds = new Set(
      inlineItems
        .filter((item) => (
          (item.status === 'open' || item.status === 'deferred')
          && (item.assignee_user_id ?? null) === viewerId
        ))
        .map((item) => item.task_id)
    );
    taskRows = taskRows.filter((task) => (
      !TERMINAL_STATES.has(task.state)
      && ((task.owner_user_id ?? null) === viewerId || onYouItemTaskIds.has(task.id))
    ));
  }  const rollups = subtasksRollupsForTasks(taskRows);
  const allTasks = (await decorateTasks(
    resolver,
    taskRows.map((row) => taskOut(row, rollups.get(row.id) || null))
  )).sort(compareTaskOrder);
  const humanOwnerIds = [...new Set(allTaskRows.map((r) => r.owner_user_id).filter(Boolean))];
  const humanOwnerUsers = [];
  for (const uid of humanOwnerIds) {
    const u = await resolver.ref(uid);
    if (u) humanOwnerUsers.push(u);
  }
  const humanOwnersText = humanOwnerUsers.length
    ? humanOwnerUsers.map((u) => (
      u.member === false
        ? `Former member (${u.email || u.user_id})`
        : personLabel(u)
    )).join(', ')
    : 'none';
  const unownedCount = AUTH_ON ? countTasksUnowned(allTaskRows, dir) : 0;
  const standingErrorHtml = standing ? standingCheckErrorHtml(goal, standingEvents) : '';
  const standingFixHtml = standing
    ? standingBrokenFixHtml(goal, allTasks, inlineItems, { base })
    : '';

  const taskById = new Map(allTasks.map((t) => [t.id, t]));
  const childrenByParent = new Map();
  for (const t of allTasks) {
    if (!t.parent_id || !taskById.has(t.parent_id)) continue;
    if (!childrenByParent.has(t.parent_id)) childrenByParent.set(t.parent_id, []);
    childrenByParent.get(t.parent_id).push(t);
  }
  const childrenOf = (id) => childrenByParent.get(id) || [];

  const stateRank = { blocked_on_owner: 0, scheduled: 1, waiting_on_condition: 2 };
  const compareInProgress = (a, b) => {
    const priorityRank = comparePriorityRank(a, b);
    if (priorityRank) return priorityRank;
    const rank = stateRank[a.state] - stateRank[b.state];
    if (rank) return rank;
    const an = a.needs_by || '9999';
    const bn = b.needs_by || '9999';
    if (an !== bn) return an < bn ? -1 : 1;
    const ac = a.next_check_at || '9999';
    const bc = b.next_check_at || '9999';
    if (ac !== bc) return ac < bc ? -1 : 1;
    return String(b.created_at).localeCompare(String(a.created_at));
  };
  const compareTerminal = (a, b) =>
    String(b.updated_at || b.created_at).localeCompare(String(a.updated_at || a.created_at));

  const inProgressAll = allTasks
    .filter((t) => IN_PROGRESS_STATE_SET.has(t.state))
    .sort(compareInProgress);
  const terminalTasks = allTasks
    .filter((t) => TERMINAL_STATES.has(t.state))
    .sort(compareTerminal);
  const inProgressRoots = inProgressAll.filter((t) => {
    if (!t.parent_id || !taskById.has(t.parent_id)) return true;
    return !IN_PROGRESS_STATE_SET.has(taskById.get(t.parent_id).state);
  });
  const inlineByTask = new Map();
  for (const item of inlineItems) {
    if (!inlineByTask.has(item.task_id)) inlineByTask.set(item.task_id, item);
  }
  const nowMs = Date.now();

  const renderInlineItem = (t, inlineItem) => {
    if (t.state !== 'blocked_on_owner') return '';
    const item = inlineItem;
    if (item && item.status === 'deferred') {
      return `<div class="inline-item" id="item-${esc(item.id)}">
          <div class="headline">${esc(item.headline)}</div>
          ${assigneeLineHtml(item, t)}
          <div class="meta">Deferred until ${esc(fmtTime(item.deferred_until))}</div>
          <div class="question">${linkify(item.question)}</div>
          ${attachmentStripHtml(item)}
          ${assigneePickerHtml({ item, members, ctx, returnPath })}
          ${actionControls(item, returnPath, ctx)}
        </div>`;
    }
    if (item) {
      const itemOverdue = Boolean(item.needs_by && Date.parse(item.needs_by) < nowMs);
      return `<div class="inline-item" id="item-${esc(item.id)}">
          <div class="headline">${esc(item.headline)}</div>
          ${assigneeLineHtml(item, t)}
          <div class="meta">needs by <span class="goal-due ${itemOverdue ? 'overdue' : ''}">${esc(fmtTime(item.needs_by))}</span></div>
          <div class="question">${linkify(item.question)}</div>
          ${attachmentStripHtml(item)}
          ${assigneePickerHtml({ item, members, ctx, returnPath })}
          ${actionControls(item, returnPath, ctx)}
        </div>`;
    }
    return '<div class="meta">No open action item</div>';
  };

  const renderInProgressCard = (t, { isChild = false, parentTask = null } = {}) => {
    const inlineItem = inlineByTask.get(t.id) || null;
    const kids = childrenOf(t.id).slice().sort((a, b) => {
      const at = TERMINAL_STATES.has(a.state) ? 1 : 0;
      const bt = TERMINAL_STATES.has(b.state) ? 1 : 0;
      if (at !== bt) return at - bt;
      return at === 0 ? compareInProgress(a, b) : compareTerminal(a, b);
    });
    const sub = t.subtasks;
    const hints = [];
    if (kids.length && sub && sub.blocked_on_owner > 0) {
      const n = sub.blocked_on_owner;
      hints.push(`<div class="subtask-hint blocked">${n} sub-stor${n === 1 ? 'y' : 'ies'} blocked on owner</div>`);
    }
    if (kids.length && sub && sub.all_closed && !TERMINAL_STATES.has(t.state)) {
      hints.push('<div class="subtask-hint ready">all sub-stories closed, ready to close</div>');
    }
    const detailsHtml = kids.length && sub
      ? `<details class="subtasks"${kids.some((k) => k.state === 'blocked_on_owner') ? ' open' : ''}>
          <summary><span class="chevron">▸</span> ${sub.done}/${sub.total} sub-stories done</summary>
          <div class="subtasks-body">${kids.map((k) => renderInProgressCard(k, { isChild: true, parentTask: t })).join('')}</div>
        </details>`
      : '';
    const breadcrumb = isChild && parentTask
      ? `<div class="breadcrumb"><a href="#progress-task-${esc(parentTask.id)}">${esc(parentTask.title)}</a> &gt; <a href="#progress-task-${esc(t.id)}">${esc(t.title)}</a></div>`
      : '';
    return `<div class="card task-item${isChild ? ' task-child' : ''}${kids.length ? ' task-parent' : ''}" id="progress-task-${esc(t.id)}">
      <div class="row"><span class="title">${esc(t.title)}</span><span class="badge-group">${priorityBadge(t.priority)}${stateBadge(t.state)}</span></div>
      ${breadcrumb}
      ${taskMetaLineHtml(t, inlineItem, hb)}
      <div class="priority-line">${priorityFormHtml({ kind: 'task', id: t.id, priority: t.priority, returnPath, ctx, label: `Priority for ${t.title}` })}</div>
      ${ownerPickerHtml({ task: t, members, ctx, returnPath })}
      ${t.acceptance ? `<div class="acceptance">Done means: ${linkify(t.acceptance)}</div>` : ''}
      ${renderInlineItem(t, inlineItem)}
      ${hints.join('')}
      ${detailsHtml}
    </div>`;
  };

  const inProgressHtml = inProgressRoots.map((t) => renderInProgressCard(t)).join('');

  const inProgressBody = inProgressRoots.length
    ? inProgressHtml
    : `<div class="empty">${
        allTasks.length === 0
          ? (pageMine && allTaskRows.length > 0
            ? `Nothing is on you in this goal right now. <a href="${esc(base)}/goals/${encodeURIComponent(goal.id)}">Show all work</a>`
            : 'No tasks in this goal yet.')
          : `Nothing in progress. ${terminalTasks.length} tasks closed.`
      }</div>`;
  const inProgressSection = `<h2>In progress (${counts.tasks_in_progress}${pageMine ? ', all' : ''})</h2>
    ${inProgressBody}`;

  const closedItemsHtml = closed.map((item) => {
    let body = '';
    if (item.status === 'answered') {
      const opts = Array.isArray(item.options) ? item.options : parseJson(item.options, []);
      const opt = findOption(opts, item.answer_option);
      const optLabel = item.answer_option ? (opt ? opt.label : item.answer_option) : null;
      body = `<div class="closed-meta">Answered: ${esc(item.answer || '')}${
        item.answer_note ? ` · note: ${esc(item.answer_note)}` : ''
      }${
        optLabel ? ` · option: ${esc(optLabel)}` : ''
      } · ${esc(fmtTime(item.answered_at))}${
        item.answered_by ? ` · by ${esc(item.answered_by)}` : ''
      }</div>`;
    } else if (item.status === 'dropped') {
      body = `<div class="closed-meta">Dropped: ${esc(item.drop_reason || '')}</div>`;
    }
    return `<div class="card closed-item" id="closed-${esc(item.id)}">
      <div class="headline">${esc(item.headline)}</div>
      <div class="meta">task: ${esc(item.task_title || item.task_id)} · ${esc(item.status)}</div>
      ${body}
    </div>`;
  }).join('');

  const renderClosedCard = (t, isChild = false) => `<div class="card closed-item closed-task${isChild ? ' task-child' : ''}" id="closed-task-${esc(t.id)}">
    <div class="row"><span class="title">${esc(t.title)}</span>${stateBadge(t.state)}</div>
    <div class="meta">${ownerAgentChipsHtml(t)} · updated ${esc(fmtTime(t.updated_at))}</div>
    ${t.subtasks ? `<div class="meta">${t.subtasks.done}/${t.subtasks.total} sub-stories done</div>` : ''}
  </div>`;
  const closedRoots = terminalTasks.filter((t) => !t.parent_id || !taskById.has(t.parent_id));
  const closedTasksHtml = closedRoots.map((t) => {
    const kids = childrenOf(t.id).slice().sort(compareTerminal);
    return `${renderClosedCard(t, false)}${kids.length
      ? `<div class="subtasks-body closed-children">${kids.map((k) => renderClosedCard(k, true)).join('')}</div>`
      : ''}`;
  }).join('');

  const closedTaskCount = pageMine ? terminalTasks.length : counts.closed_tasks;
  let closedSummary = null;
  if (closedTaskCount > 0 && counts.closed_items > 0) {
    closedSummary = `Closed: ${closedTaskCount} tasks · ${counts.closed_items} items`;
  } else if (closedTaskCount > 0) {
    closedSummary = `Closed: ${closedTaskCount} tasks`;
  } else if (counts.closed_items > 0) {
    closedSummary = `Closed: ${counts.closed_items} items`;
  }
  const closedTasksGroup = closedTaskCount > 0
    ? `<h3 class="closed-group-title">Closed tasks (${closedTaskCount})</h3>${closedTasksHtml}`
    : '';
  const closedItemsNote = counts.closed_items > 20
    ? `<div class="meta">Showing latest 20 of ${counts.closed_items}.</div>`
    : '';
  const closedItemsGroup = counts.closed_items > 0
    ? `<h3 class="closed-group-title">Closed items (${counts.closed_items})</h3>${closedItemsNote}${closedItemsHtml}`
    : '';
  const closedDetails = closedSummary
    ? `<details class="closed"><summary>${closedSummary}</summary>
        ${closedTasksGroup}
        ${closedItemsGroup}
      </details>`
    : '';

  const orderedTasks = [];
  const seenTaskIds = new Set();
  for (const root of allTasks.filter((t) => !t.parent_id || !taskById.has(t.parent_id))) {
    if (seenTaskIds.has(root.id)) continue;
    orderedTasks.push({ task: root, child: false });
    seenTaskIds.add(root.id);
    for (const kid of childrenOf(root.id)) {
      if (seenTaskIds.has(kid.id)) continue;
      orderedTasks.push({ task: kid, child: true });
      seenTaskIds.add(kid.id);
    }
  }
  for (const t of allTasks) {
    if (seenTaskIds.has(t.id)) continue;
    orderedTasks.push({ task: t, child: false });
    seenTaskIds.add(t.id);
  }
  const tasksTable = allTasks.length
    ? `<div class="table-wrap goal-task-wrap"><table class="task-table">
        <thead><tr>
          <th>Task</th><th>State</th><th>Priority</th>${AUTH_ON ? '<th>Owner</th>' : ''}<th>Agent</th><th>Needs by</th><th>Next check</th><th>Updated</th>
        </tr></thead>
        <tbody>${orderedTasks.map(({ task: t, child }) => {
          const terminal = TERMINAL_STATES.has(t.state);
          return `<tr class="task-row ${terminal ? 'muted' : ''}${child ? ' task-child-row' : ''}" id="task-${esc(t.id)}">
            <td class="task-title${child ? ' child' : ''}" data-label="Task">${esc(t.title)}</td>
            <td data-label="State">${stateBadge(t.state)}</td>
            <td data-label="Priority">${priorityBadge(t.priority)} ${priorityFormHtml({ kind: 'task', id: t.id, priority: t.priority, returnPath, ctx, label: `Priority for ${t.title}` })}</td>
            ${AUTH_ON ? `<td data-label="Owner">${ownerChipHtml(t.owner_user, effectiveOwnerAgent(t))}${needsOwnerFlagHtml(t)}</td>` : ''}
            <td data-label="Agent">${agentChipHtml(t.owner_agent)}</td>
            <td data-label="Needs by">${esc(fmtTime(t.needs_by))}</td>
            <td data-label="Next check">${esc(fmtTime(t.next_check_at))}</td>
            <td data-label="Updated">${esc(fmtTime(t.updated_at))}</td>
          </tr>`;
        }).join('')}</tbody>
      </table></div>`
    : '';

  const allTasksDetails = allTasks.length
    ? `<details class="all-tasks"><summary>All tasks (${allTasks.length})</summary>
        ${tasksTable}
      </details>`
    : '';
  const addTaskForm = renderGoalTaskForm(goal, allTasks, ctx, opts.values || {});
  const goalStateForms = [];
  if (goal.state === 'active' || goal.state === 'paused') {
    goalStateForms.push(`<form method="post" action="${base}/ui/goals/${encodeURIComponent(goal.id)}/state" class="goal-state-form" onsubmit="return confirm('Mark this goal as done?')">
      ${hiddenCsrf(ctx)}
      <input type="hidden" name="state" value="done">
      <button type="submit" class="btn">Mark done</button>
    </form>`);
    goalStateForms.push(`<form method="post" action="${base}/ui/goals/${encodeURIComponent(goal.id)}/state" class="goal-state-form" onsubmit="return confirm('Drop this goal?')">
      ${hiddenCsrf(ctx)}
      <input type="hidden" name="state" value="dropped">
      <button type="submit" class="btn danger">Drop</button>
    </form>`);
  }
  if (goal.state === 'active') {
    goalStateForms.push(`<form method="post" action="${base}/ui/goals/${encodeURIComponent(goal.id)}/state" class="goal-state-form">
      ${hiddenCsrf(ctx)}
      <input type="hidden" name="state" value="paused">
      <button type="submit" class="btn">Pause</button>
    </form>`);
  } else if (goal.state === 'paused') {
    goalStateForms.push(`<form method="post" action="${base}/ui/goals/${encodeURIComponent(goal.id)}/state" class="goal-state-form">
      ${hiddenCsrf(ctx)}
      <input type="hidden" name="state" value="active">
      <button type="submit" class="btn">Resume</button>
    </form>`);
  }
  const goalStateHtml = standing
    ? ''
    : (goalStateForms.length
      ? `<div class="goal-state-controls">${goalStateForms.join('\n      ')}</div>`
      : '');
  const goalEditHtml = standing ? '' : `<details class="goal-edit"${editErrorKeys.length ? ' open' : ''}><summary>Edit goal</summary>
    ${editSummaryHtml}
    <form method="post" action="${base}/ui/goals/${encodeURIComponent(goal.id)}/edit" class="add-task-form">
      ${hiddenCsrf(ctx)}
      <div class="form-grid">
        <label class="field field-wide">Title
          <input type="text" id="goal-title" name="title" required maxlength="300" value="${editFieldValue('title')}"${editInvalid('title')}${editDescribedBy('title')}>${editErrorHtml('title')}
        </label>
        <label class="field field-wide">Outcome
          <textarea id="goal-outcome" name="outcome" required maxlength="4000" rows="4"${editInvalid('outcome')}${editDescribedBy('outcome')}>${editFieldValue('outcome')}</textarea>${editErrorHtml('outcome')}
        </label>
        <label class="field">Target date (optional)
          <input type="date" id="goal-target_date" name="target_date" value="${editFieldValue('target_date')}"${editInvalid('target_date')}${editDescribedBy('target_date')}>${editErrorHtml('target_date')}
        </label>
        <label class="field">Agent (optional)
          <input type="text" id="goal-owner_agent" name="owner_agent" maxlength="300" placeholder="developer" value="${editFieldValue('owner_agent')}"${editInvalid('owner_agent')}${editDescribedBy('owner_agent')}>${editErrorHtml('owner_agent')}
        </label>
        <label class="field field-wide">Next steps (optional)
          <textarea id="goal-next_steps" name="next_steps" maxlength="240" rows="2"${editInvalid('next_steps')}${editDescribedBy('next_steps', 'goal-next_steps-hint')}>${editFieldValue('next_steps')}</textarea>
          <span class="field-hint" id="goal-next_steps-hint">240 characters max</span>${editErrorHtml('next_steps')}
        </label>
      </div>
      <div class="form-actions">
        <button type="submit" class="btn primary">Save</button>
        <a class="btn" href="${base}/goals/${encodeURIComponent(goal.id)}">Cancel</a>
      </div>
    </form>
  </details>`;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${FAVICON_LINKS}
<title>${esc(goal.title)} — Tenon</title>
<style>${PAGE_CSS}</style>
${ANALYTICS_HEAD_HTML}
</head>
<body>
${ANALYTICS_BODY_HTML}
<main>
  ${hostedNavHtml(ctx, 'goals')}
  ${membersDatalistHtml(members)}
  <a class="back" href="${base}/">← All goals</a>
  <h1>${esc(goal.title)}</h1>
  ${externalGoalLineHtml}
  <div class="sub">Goal ${esc(goal.id)} · <span class="badge state-${esc(goal.state)}">${esc(goal.state)}</span> · ${priorityBadge(goal.priority)}</div>
  ${AUTH_ON ? `<div class="goal-filter" aria-label="Filters">${mineToggleHtml(ctx)}</div>` : ''}
  ${goal.is_misc ? '<div class="misc-note">One-off asks not tied to a goal.</div>' : ''}
  ${flash}
  ${errorBanner}

  <div class="card goal-detail">
    ${goalResultHtml}
    <div class="meta">${standing
      ? `${standingBadgeHtml(goal)} · Agent: ${esc(goal.owner_agent || 'unassigned')} · State: ${esc(goal.state)}`
      : `Target date: ${goal.target_date ? esc(goal.target_date) : 'none'} · Agent: ${esc(goal.owner_agent || 'unassigned')} · State: ${esc(goal.state)}`}</div>
    ${standing || !AUTH_ON ? '' : `<div class="goal-human-owners">Human owners${pageMine ? ' (all)' : ''}: ${esc(humanOwnersText)}${unownedCount > 0 ? ` · <span class="warn">${unownedCount} unowned ${unownedCount === 1 ? 'task' : 'tasks'}</span>` : ''}</div>`}
    ${standing ? standingStatusLineHtml(goal) : ''}
    ${standingErrorHtml}
    ${standingFixHtml}
    <div class="priority-line">
      <span class="priority-label">Priority</span>
      ${priorityBadge(goal.priority)}
      ${standing ? '' : priorityFormHtml({ kind: 'goal', id: goal.id, priority: goal.priority, returnPath, ctx, label: `Priority for ${goal.title}` })}
    </div>
    ${goalStateHtml}
    ${goal.outcome ? `<p class="outcome">${linkify(goal.outcome)}</p>` : ''}
    ${goal.status_note ? `<p class="status-note">${linkify(goal.status_note)}</p>` : '<p class="meta">No status note yet.</p>'}
    ${nextStepsHtml(goal)}
    ${standingHistory}
    ${standing ? '' : `<div class="progress">${progressLine(counts, pageMine ? ' (all)' : '')}</div>`}
    ${contextBlockHtml(goal, ctx, opts)}
  </div>
  ${goalEditHtml}
  ${kpiSectionHtml}

  ${addTaskForm}
  ${inProgressSection}
  ${closedDetails}
  ${allTasksDetails}

  <footer>
    <a href="${base}/">goals</a>
    ${COOKIE_SETTINGS_LINK}
    ${SERVICE_FOOTER_LINKS}
    ${ctx.hosted ? '' : `<a href="/api/goals/${encodeURIComponent(goal.id)}">goal JSON</a>`}
    <a href="/health">health</a>
  </footer>
</main>
${CONSENT_BANNER_HTML}
${attachmentLightboxHtml()}
${REFRESH_SCRIPT}
<script src="/assets/tenon-ui.js" defer></script>
</body>
</html>`;
}

function validateNewGoalForm(form = {}) {
  const str = (v) => (typeof v === 'string' ? v : '');
  const values = {
    title: str(form.title),
    outcome: str(form.outcome),
    target_date: str(form.target_date),
    owner_agent: str(form.owner_agent),
    next_steps: str(form.next_steps),
  };
  const errors = {};
  if (!values.title.trim()) errors.title = 'Title is required';
  else if (values.title.length > 300) errors.title = 'Title must be 300 characters or fewer';
  if (!values.outcome.trim()) errors.outcome = 'Outcome is required';
  else if (values.outcome.length > 4000) errors.outcome = 'Outcome must be 4000 characters or fewer';
  if (values.target_date && (!/^\d{4}-\d{2}-\d{2}$/.test(values.target_date) || Number.isNaN(Date.parse(values.target_date)))) {
    errors.target_date = 'Enter a date as YYYY-MM-DD';
  }
  if (values.owner_agent.length > 300) errors.owner_agent = 'Agent must be 300 characters or fewer';
  const nextSteps = values.next_steps.replace(/\r\n?/g, '\n').trim();
  if (nextSteps.length > 240) errors.next_steps = 'Next steps must be 240 characters or fewer';
  return { values, errors };
}

function validateGoalEditForm(form = {}) {
  return validateNewGoalForm(form);
}

async function renderNewGoalPage(ws, url, ctx = {}, opts = {}) {
  const base = ctx.base || '';
  const values = opts.values || {};
  const errors = opts.errors || {};
  const fieldValue = (name) => esc(values[name] === undefined || values[name] === null ? '' : String(values[name]));
  const errFor = (name) => errors[name] || null;
  const invalid = (name) => (errFor(name) ? ' aria-invalid="true"' : '');
  const describedBy = (name, hintId) => {
    const ids = [];
    if (errFor(name)) ids.push(`goal-${name}-error`);
    if (hintId) ids.push(hintId);
    return ids.length ? ` aria-describedby="${ids.join(' ')}"` : '';
  };
  const errorHtml = (name) => (errFor(name)
    ? `\n        <span class="field-error" id="goal-${name}-error">${esc(errFor(name))}</span>`
    : '');
  const errorKeys = Object.keys(errors).filter((name) => errors[name]);
  const summaryHtml = errorKeys.length
    ? `\n  <div class="form-error-summary" role="alert">
    <strong>Fix ${errorKeys.length === 1 ? 'this field' : 'these fields'} to create the goal:</strong>
    <ul>${errorKeys.map((name) => {
      const msg = esc(errors[name]);
      return name === '_form' ? `<li>${msg}</li>` : `<li><a href="#goal-${esc(name)}">${msg}</a></li>`;
    }).join('')}</ul>
  </div>`
    : '';

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${FAVICON_LINKS}
<title>New goal — Tenon</title>
<style>${PAGE_CSS}</style>
${ANALYTICS_HEAD_HTML}
</head>
<body>
${ANALYTICS_BODY_HTML}
<main>
  ${hostedNavHtml(ctx, 'goals')}
  <a class="back" href="${base}/">← All goals</a>
  <h1>New goal</h1>
  <div class="sub">Describe the outcome you want. Your agent picks it up on the next heartbeat.</div>
  ${summaryHtml}
  <div class="card">
    <form method="post" action="${base}/goals/new" class="add-task-form">
      ${hiddenCsrf(ctx)}
      <div class="form-grid">
        <label class="field field-wide">Title
          <input type="text" id="goal-title" name="title" required maxlength="300" value="${fieldValue('title')}"${invalid('title')}${describedBy('title')}>${errorHtml('title')}
        </label>
        <label class="field field-wide">Outcome
          <textarea id="goal-outcome" name="outcome" required maxlength="4000" rows="4"${invalid('outcome')}${describedBy('outcome')}>${fieldValue('outcome')}</textarea>${errorHtml('outcome')}
        </label>
        <label class="field">Target date (optional)
          <input type="date" id="goal-target_date" name="target_date" value="${fieldValue('target_date')}"${invalid('target_date')}${describedBy('target_date')}>${errorHtml('target_date')}
        </label>
        <label class="field">Agent (optional)
          <input type="text" id="goal-owner_agent" name="owner_agent" maxlength="300" placeholder="developer" value="${fieldValue('owner_agent')}"${invalid('owner_agent')}${describedBy('owner_agent')}>${errorHtml('owner_agent')}
        </label>
        <label class="field field-wide">Next steps (optional)
          <textarea id="goal-next_steps" name="next_steps" maxlength="240" rows="2"${invalid('next_steps')}${describedBy('next_steps', 'goal-next_steps-hint')}>${fieldValue('next_steps')}</textarea>
          <span class="field-hint" id="goal-next_steps-hint">240 characters max</span>${errorHtml('next_steps')}
        </label>
      </div>
      <div class="form-actions">
        <button type="submit" class="btn primary">Create goal</button>
        <a class="btn" href="${base}/">Cancel</a>
      </div>
    </form>
  </div>
  <footer>
    <a href="${base}/">goals</a>
    ${COOKIE_SETTINGS_LINK}
    ${SERVICE_FOOTER_LINKS}
    <a href="/health">health</a>
  </footer>
</main>
${CONSENT_BANNER_HTML}
<script src="/assets/tenon-ui.js" defer></script>
</body>
</html>`;
}

async function handleNewGoalForm(res, ws, ctx, url, form, { actor = 'owner' } = {}) {
  const base = ctx.base || '';
  const { values, errors } = validateNewGoalForm(form);
  if (Object.keys(errors).length) {
    setRequestErrorCode(res, 'form_invalid');
    const html = await renderNewGoalPage(ws, url, ctx, { values, errors });
    sendHtml(res, 400, html);
    return;
  }
  try {
    const result = await handleCreateGoal(ws, { ...values, actor }, ctx.sessionCtx);
    sendRedirect(res, `${base}/goals/${encodeURIComponent(result.goal.id)}?flash=goal_created`, 303);
  } catch (err) {
    if (err instanceof HttpError && err.status === 400) {
      setRequestErrorCode(res, err.code || 'form_invalid');
      const html = await renderNewGoalPage(ws, url, ctx, { values, errors: { _form: err.message } });
      sendHtml(res, 400, html);
      return;
    }
    throw err;
  }
}

function renderNotFoundPage(message) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${FAVICON_LINKS}
<title>Not found — Tenon</title>
<style>${PAGE_CSS}</style>
${ANALYTICS_HEAD_HTML}
</head>
<body>
${ANALYTICS_BODY_HTML}
<main>
  ${brandHeaderHtml()}
  <a class="back" href="/">← All goals</a>
  <h1>Not found</h1>
  <div class="card"><p>${esc(message)}</p></div>
  <footer>
    <a href="/privacy">Privacy</a>
    <a href="/terms">Terms</a>
    <a href="/support">Support</a>
    ${COOKIE_SETTINGS_LINK}
    ${SERVICE_FOOTER_LINKS}
  </footer>
</main>
${CONSENT_BANNER_HTML}
</body>
</html>`;
}

// ---------------------------------------------------------------------------
// HTTP handlers
// ---------------------------------------------------------------------------

function sendMarkdown(res, status, text) {
  res.writeHead(status, {
    'content-type': 'text/markdown; charset=utf-8',
    'cache-control': 'public, max-age=300',
    'x-content-type-options': 'nosniff',
  });
  res.end(text);
}

const ROBOTS_TXT = [
  'User-agent: *',
  'Allow: /',
  'Disallow: /w/',
  'Disallow: /api/',
  'Disallow: /auth/',
  '',
  `Sitemap: ${SITE_URL}/sitemap.xml`,
  '',
].join('\n');

const SITEMAP_PATHS = ['/', '/signup', '/login', '/agents.md', '/privacy', '/terms', '/support'];

function renderSitemapXml() {
  const urls = SITEMAP_PATHS.map((p) => [
    '  <url>',
    `    <loc>${esc(`${SITE_URL}${p}`)}</loc>`,
    `    <lastmod>${SITEMAP_LASTMOD}</lastmod>`,
    '  </url>',
  ].join('\n')).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls}
</urlset>
`;
}

function acceptsHtml(req) {
  const accept = String(req.headers.accept || '');
  return accept.split(',').some((part) => {
    const [type, ...params] = part.trim().toLowerCase().split(';');
    if (type.trim() !== 'text/html') return false;
    const q = params.map((p) => p.trim()).find((p) => p.startsWith('q='));
    return !q || Number(q.slice(2)) > 0;
  });
}

// Security headers applied to every response (HTML, API, markdown, errors, redirects).
// The inline refresh script is allowed by its exact SHA-256 hash, not 'unsafe-inline'.
// CSP hashes cover the script element's text content only, not the <script> tags.
const REFRESH_SCRIPT_SHA256 = crypto.createHash('sha256').update(REFRESH_SCRIPT_BODY, 'utf8').digest('base64');
const CONTENT_SECURITY_POLICY = (() => {
  const directives = [
    "default-src 'self'",
    `script-src 'self' 'sha256-${REFRESH_SCRIPT_SHA256}'`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
  ];
  if (GTM_ID) {
    directives[1] += ` 'sha256-${GTM_SCRIPT_SHA256}' https://www.googletagmanager.com`;
    directives[3] += ' https://www.googletagmanager.com https://*.google-analytics.com';
  } else if (GA_ID) {
    directives[1] += ` 'sha256-${GA_SCRIPT_SHA256}' https://www.googletagmanager.com`;
    directives[3] += ' https://www.googletagmanager.com https://*.google-analytics.com';
  }
  directives.push(
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'self'",
  );
  if (GTM_ID || GA_ID) {
    directives.push("connect-src 'self' https://www.googletagmanager.com https://*.google-analytics.com https://*.analytics.google.com");
  }
  if (GTM_ID) {
    directives.push('frame-src https://www.googletagmanager.com');
  }
  return directives.join('; ');
})();
const SECURITY_HEADERS = {
  'strict-transport-security': 'max-age=31536000; includeSubDomains',
  'content-security-policy': CONTENT_SECURITY_POLICY,
  'x-frame-options': 'DENY',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'same-origin',
};
function applySecurityHeaders(res) {
  for (const [key, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(key, value);
}

// Canonical-host redirect: www.<apex> gets a 301 to the apex so cookies set on
// the apex (e.g. the OIDC state cookie) are present when the OAuth callback lands.
const CANONICAL_HOST_REDIRECTS = new Map([
  ['www.tenon.page', 'https://tenon.page'],
]);
function hostOnly(hostHeader) {
  const raw = String(hostHeader || '').trim().toLowerCase();
  if (!raw) return null;
  if (raw.startsWith('[')) {
    const end = raw.indexOf(']');
    return end !== -1 ? raw.slice(0, end + 1) : raw;
  }
  const colon = raw.lastIndexOf(':');
  return colon !== -1 ? raw.slice(0, colon) : raw;
}

function canonicalHostRedirect(hostHeader) {
  return CANONICAL_HOST_REDIRECTS.get(hostOnly(hostHeader)) || null;
}

// Public Products menu JSON is read-only and unauthenticated. Allow Context4's
// production origin and local dev servers to read it cross-origin; other
// origins still get the JSON without CORS headers (same-origin callers work).
function productsMenuCorsOrigin(originHeader) {
  const origin = String(originHeader || '').trim();
  if (!origin) return null;
  if (origin === CONTEXT4_URL) return origin;
  if (/^https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?$/.test(origin)) return origin;
  return null;
}

// Public crew preview + import live in Spaces. The spec/landing CTA is
// https://tasks.tenon.page/w/public, so on the tasks host send /w/public and
// /w/public/* straight to Spaces with the same path and query, before auth or
// the workspace membership check. Harmless on tenon.page: the apex already
// 301s to tasks.tenon.page.
const TASKS_HOST = 'tasks.tenon.page';
function tasksPublicCrewRedirect(hostHeader, url) {
  if (hostOnly(hostHeader) !== TASKS_HOST) return null;
  const pathname = url.pathname;
  if (pathname !== '/w/public' && !pathname.startsWith('/w/public/')) return null;
  return `${SPACES_URL}${pathname}${url.search}`;
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload, null, 2);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

function sendHtml(res, status, html) {
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(html),
  });
  res.end(html);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 1_000_000) {
        reject(new HttpError(413, 'Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        const parsed = JSON.parse(raw);
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return reject(new HttpError(400, 'JSON body must be an object', undefined, 'invalid_json'));
        }
        resolve(parsed);
      } catch {
        reject(new HttpError(400, 'Invalid JSON body', undefined, 'invalid_json'));
      }
    });
    req.on('error', reject);
  });
}

function readFormBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 1_000_000) {
        reject(new HttpError(413, 'Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const params = new URLSearchParams(raw);
      const out = {};
      for (const [key, value] of params) {
        if (!Object.prototype.hasOwnProperty.call(out, key)) out[key] = value;
      }
      resolve(out);
    });
    req.on('error', reject);
  });
}

// Same parser as readFormBody but keeps repeated keys (goal picker checkboxes).
function readFormBodyList(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 1_000_000) {
        reject(new HttpError(413, 'Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const params = new URLSearchParams(raw);
      const out = {};
      for (const [key, value] of params) {
        if (!out[key]) out[key] = [];
        out[key].push(value);
      }
      resolve(out);
    });
    req.on('error', reject);
  });
}

// Bounded multipart reader for attachment uploads. Uses the built-in Request.formData()
// parser on a capped buffer; the cap is enforced before parsing so a large body cannot
// exhaust memory. Returns form fields, uploaded files (from `attachments`/`file` parts)
// and repeated `attachment_alt` values in DOM order.
function readMultipartForm(req, { maxBytes = ATTACHMENT_BODY_LIMIT } = {}) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let done = false;
    let tooLarge = false;
    const fail = (err) => {
      if (done) return;
      done = true;
      reject(err);
    };
    req.on('data', (chunk) => {
      if (done) return;
      if (tooLarge) return;
      size += chunk.length;
      if (size > maxBytes) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', async () => {
      if (done) return;
      done = true;
      if (tooLarge) {
        reject(new HttpError(413, 'Request body too large', undefined, 'attachment_too_large'));
        return;
      }
      try {
        const contentType = String(req.headers['content-type'] || '');
        if (!/^multipart\/form-data/i.test(contentType)) {
          throw new HttpError(400, 'Expected multipart/form-data', undefined, 'invalid_multipart');
        }
        const request = new Request('http://localhost/', {
          method: 'POST',
          headers: { 'content-type': contentType },
          body: Buffer.concat(chunks),
        });
        const fd = await request.formData();
        const fields = {};
        const altTexts = [];
        const fileEntries = [];
        for (const [key, value] of fd.entries()) {
          if (typeof value === 'string') {
            if (key === 'attachment_alt') { altTexts.push(value); continue; }
            if (!Object.prototype.hasOwnProperty.call(fields, key)) fields[key] = value;
          } else if (key === 'attachments' || key === 'file') {
            fileEntries.push(value);
          }
        }
        const files = [];
        for (const f of fileEntries) {
          // Browsers include an empty file part for an untouched <input type=file>
          // (filename "" and 0 bytes). It is not an upload: skip it so forms
          // with an optional image input still submit with no files.
          if (!f.name && f.size === 0) continue;
          files.push({
            name: f.name || 'image',
            type: f.type || '',
            buffer: Buffer.from(await f.arrayBuffer()),
          });
        }
        resolve({ fields, files, altTexts });
      } catch (err) {
        if (err instanceof HttpError) reject(err);
        else reject(new HttpError(400, 'Invalid multipart body', undefined, 'invalid_multipart'));
      }
    });
    req.on('error', (err) => fail(err));
  });
}

function checkSameOrigin(req) {
  const origin = req.headers.origin;
  const fetchSite = req.headers['sec-fetch-site'];
  if (fetchSite !== undefined && fetchSite !== '' && fetchSite !== 'same-origin') {
    throw new HttpError(403, 'Cross-origin request rejected');
  }
  if (origin !== undefined && origin !== '') {
    // Browsers serialize Origin as the literal string "null" in some same-origin
    // form-POST contexts (e.g. strict referrer policies / opaque origins).
    // Accept that only when Sec-Fetch-Site proves same-origin.
    if (origin === 'null') {
      if (fetchSite !== 'same-origin') {
        throw new HttpError(403, 'Cross-origin request rejected');
      }
      return;
    }
    let originHost = null;
    try {
      originHost = new URL(origin).host;
    } catch {
      originHost = null;
    }
    const host = req.headers.host;
    if (!originHost || !host || originHost !== host) {
      throw new HttpError(403, 'Cross-origin request rejected');
    }
  }
}

function requireJsonContentType(req) {
  const raw = req.headers['content-type'];
  const type = typeof raw === 'string' ? raw.split(';')[0].trim().toLowerCase() : '';
  if (type !== 'application/json') {
    throw new HttpError(415, 'content-type must be application/json', undefined, 'unsupported_media_type');
  }
}

function safeReturnPath(value) {
  if (typeof value !== 'string') return '/';
  if (value === '/') return '/';
  if (value === '/decisions') return value;
  if (/^\/goals\/[A-Za-z0-9_-]+$/.test(value)) return value;
  return '/';
}

function sendRedirect(res, location, status = 303) {
  res.writeHead(status, {
    location,
    'cache-control': 'no-store',
    'content-length': 0,
  });
  res.end();
}

function uiRedirect(res, returnPath, flash, itemId, taskId) {
  const q = new URLSearchParams();
  if (flash) q.set('flash', flash);
  if (itemId) q.set('item', itemId);
  if (taskId) q.set('task', taskId);
  const qs = q.toString();
  sendRedirect(res, qs ? `${returnPath}?${qs}` : returnPath);
}

function handleHealth(ws) {
  return (async () => {
    const summary = typeof ws.readSummary === 'function' ? await ws.readSummary() : null;
    const hb = await ws.heartbeatStatus({ summary, includeDue: false });
    const counts = await ws.healthCounts({ summary });
    return {
      ok: true,
      service: 'tasks-service',
      version: SERVICE_VERSION,
      now: hb.now,
      last_heartbeat: hb.last_heartbeat,
      stale: hb.stale,
      stale_after_minutes: hb.stale_after_minutes,
      counts,
    };
  })();
}

async function handleListGoals(ws, url = null, ctx = {}) {
  const resolver = makeUserResolver(ws);
  const dir = await resolver.dir();
  const system = url ? url.searchParams.get('system') : null;
  const filterMisc = system === 'misc';
  // Goal pickers exclude the locked Pull forward mode goal; list views still receive it
  // (with kind/locked) so the pinned row can render.
  const picker = Boolean(url && (url.searchParams.get('picker') === '1' || url.searchParams.get('exclude_mode') === '1'));
  if (typeof ws.listGoalsSummary === 'function') {
    let goals = await ws.listGoalsSummary();
    if (filterMisc) goals = goals.filter((g) => g.is_misc);
    if (picker) goals = goals.filter((g) => g.kind !== 'mode');
    const allTasks = await ws.listAllTasksOrdered();
    goals = await Promise.all(goals.map(async (goal) => {
      const tasks = allTasks.filter((task) => task.goal_id === goal.id);
      return {
        ...goal,
        counts: {
          ...(goal.counts || {}),
          tasks_unowned: countTasksUnowned(tasks, dir),
        },
        blocked: await decorateItems(resolver, goal.blocked || []),
      };
    }));
    return { goals, count: goals.length };
  }
  const rows = await ws.listGoals();
  let filtered = filterMisc ? rows.filter((row) => row.is_misc) : rows;
  if (picker) filtered = filtered.filter((row) => row.kind !== 'mode');
  const goals = [];
  for (const row of filtered) goals.push(await goalWithRollup(ws, row, resolver));
  return { goals, count: goals.length };
}

const CHECK_READ_ONLY_FIELDS = [
  'last_checked_at', 'last_result', 'last_check_note',
  'last_check_error', 'last_check_error_at', 'consecutive_check_errors',
  'broken_task_id', 'broken_action_item_id',
];

async function handleCreateGoal(ws, body, ctx = {}) {
  const title = requiredString(body, 'title', 300);
  const outcome = requiredString(body, 'outcome', 4000);
  const statusNote = optionalString(body, 'status_note', 4000);
  const nextSteps = optionalNextSteps(body, 'next_steps', 240);
  const contextRef = optionalContextRef(body, 'context_ref');
  const state = body.state === undefined || body.state === null ? 'active' : body.state;
  if (!GOAL_STATES.includes(state)) {
    throw new HttpError(400, `state must be one of: ${GOAL_STATES.join(', ')}`);
  }
  const ownerAgent = optionalString(body, 'owner_agent', 300);
  if (CHECK_READ_ONLY_FIELDS.some((field) => body[field] !== undefined)) {
    throw new HttpError(
      400,
      'check state fields are set by the check/check-error endpoints',
      undefined,
      'check_fields_read_only',
    );
  }
  const kind = parseGoalKind(body);
  if (kind === 'standing' && state === 'done') {
    throw new HttpError(400, 'A standing goal cannot be done; pause or drop it', undefined, 'standing_done_forbidden');
  }
  let targetDate;
  let condition = null;
  let cadenceDays = null;
  if (kind === 'standing') {
    if (body.target_date !== undefined && body.target_date !== null && body.target_date !== '') {
      throw new HttpError(
        400,
        'target_date is not allowed for standing goals',
        undefined,
        'target_date_forbidden_for_standing',
      );
    }
    condition = requiredGoalCondition(body);
    cadenceDays = requiredCadenceDays(body);
    targetDate = null;
  } else {
    if ((body.condition !== undefined && body.condition !== null && body.condition !== '')
        || (body.cadence_days !== undefined && body.cadence_days !== null && body.cadence_days !== '')) {
      throw new HttpError(
        400,
        'condition and cadence_days are only allowed for standing goals',
        undefined,
        'standing_fields_forbidden_for_dated',
      );
    }
    targetDate = optionalDate(body, 'target_date');
  }
  const priority = optionalPriority(body) ?? DEFAULT_PRIORITY;
  const metricBinding = parseMetricBindingCreate(body);
  const id = newId('goal');
  const now = nowIso();
  const actor = optionalString(body, 'actor') || optionalString(body, 'created_by') || 'api';
  const row = await ws.createGoal({
    id, title, outcome, status_note: statusNote, next_steps: nextSteps, context_ref: contextRef, state,
    owner_agent: ownerAgent, target_date: targetDate, kind, condition, cadence_days: cadenceDays,
    ...metricBinding,
    priority, actor, now,
  });
  await emitTenonActivity(ws, ctx, 'goal_create');
  return { goal: await goalWithRollup(ws, row) };
}

async function handleGetGoal(ws, id, url = null, ctx = {}, workspace = null) {
  const row = await ws.getGoalRow(id);
  if (!row) throw new HttpError(404, 'Goal not found');
  const mineOn = parseMineParam(url);
  const viewerId = viewerIdOf(ctx);
  if (mineOn && !viewerId) {
    throw new HttpError(
      400,
      'mine=1 requires a signed-in session',
      undefined,
      'mine_requires_session'
    );
  }
  const tasks = await ws.listTasksByGoal(id, { mode: 'detail' });
  const rollups = subtasksRollupsForTasks(tasks);
  const items = await ws.listActionItemsByGoal(id);
  const history = await ws.listGoalEvents(id, 200);
  const resolver = makeUserResolver(ws);
  const dir = await resolver.dir();
  let visibleTasks = tasks;
  if (mineOn) {
    const onYouItemTaskIds = new Set(
      items
        .filter((item) => (
          (item.status === 'open' || item.status === 'deferred')
          && (item.assignee_user_id ?? null) === viewerId
        ))
        .map((item) => item.task_id)
    );
    visibleTasks = tasks.filter((task) => (
      !TERMINAL_STATES.has(task.state)
      && ((task.owner_user_id ?? null) === viewerId || onYouItemTaskIds.has(task.id))
    ));
  }
  return {
    goal: { ...goalOut(row), ...(await nextStepsFields(ws, row)) },
    result: await resolveGoalResultView(ws, row, workspace),
    counts: {
      ...(await ws.goalCounts(id)),
      tasks_unowned: countTasksUnowned(tasks, dir),
    },
    blocked: await decorateItems(resolver, await ws.goalBlockedItems(id)),
    tasks: await decorateTasks(
      resolver,
      visibleTasks.map((task) => taskOut(task, rollups.get(task.id) || null))
    ),
    action_items: await decorateItems(resolver, items.map(actionItemOut)),
    history: history.map(goalEventOut),
  };
}

async function handlePatchGoal(ws, id, body, ctx = {}) {
  if (Object.prototype.hasOwnProperty.call(body, 'workspace_id')) {
    throw new HttpError(400, 'workspace_id cannot be changed');
  }
  const row = await ws.getGoalRow(id);
  if (!row) throw new HttpError(404, 'Goal not found');
  if (row.locked || row.kind === 'mode') {
    const keys = Object.keys(body).filter((k) => body[k] !== undefined);
    // actor/answered_by/created_by are request metadata injected by the API wrapper.
    const metaKeys = new Set(['actor', 'answered_by', 'created_by']);
    const onlyCardFields = keys.length > 0 && keys.every(
      (k) => metaKeys.has(k) || PULL_FORWARD_GOAL_CARD_FIELDS.includes(k)
    ) && keys.some((k) => PULL_FORWARD_GOAL_CARD_FIELDS.includes(k));
    if (!isModeGoalCardEditable(row) || !onlyCardFields) {
      throw new HttpError(409, 'Pull forward mode goal is locked', undefined, 'mode_goal_locked');
    }
  }
  const kind = row.kind || 'dated';
  if (body.kind !== undefined) {
    const nextKind = parseGoalKind(body);
    if (nextKind !== kind) {
      throw new HttpError(400, 'kind cannot be changed', undefined, 'kind_immutable');
    }
  }
  if (CHECK_READ_ONLY_FIELDS.some((field) => body[field] !== undefined)) {
    throw new HttpError(
      400,
      'check state fields are set by the check/check-error endpoints',
      undefined,
      'check_fields_read_only',
    );
  }
  const set = {};
  if (body.title !== undefined) set.title = requiredString(body, 'title', 300);
  if (body.outcome !== undefined) set.outcome = requiredString(body, 'outcome', 4000);
  if (body.status_note !== undefined) set.status_note = optionalString(body, 'status_note', 4000);
  if (body.next_steps !== undefined) set.next_steps = optionalNextSteps(body, 'next_steps', 240);
  if (body.context_ref !== undefined) set.context_ref = optionalContextRef(body, 'context_ref');
  if (body.owner_agent !== undefined) set.owner_agent = optionalString(body, 'owner_agent', 300);
  if (kind === 'standing') {
    if (body.target_date !== undefined && body.target_date !== null && body.target_date !== '') {
      throw new HttpError(
        400,
        'target_date is not allowed for standing goals',
        undefined,
        'target_date_forbidden_for_standing',
      );
    }
    if (body.condition !== undefined) set.condition = requiredGoalCondition(body);
    if (body.cadence_days !== undefined) set.cadence_days = requiredCadenceDays(body);
  } else {
    if ((body.condition !== undefined && body.condition !== null && body.condition !== '')
        || (body.cadence_days !== undefined && body.cadence_days !== null && body.cadence_days !== '')) {
      throw new HttpError(
        400,
        'condition and cadence_days are only allowed for standing goals',
        undefined,
        'standing_fields_forbidden_for_dated',
      );
    }
    if (body.target_date !== undefined) set.target_date = optionalDate(body, 'target_date');
  }
  if (body.priority !== undefined) set.priority = optionalPriority(body);
  if (body.state !== undefined) {
    if (!GOAL_STATES.includes(body.state)) {
      throw new HttpError(400, `state must be one of: ${GOAL_STATES.join(', ')}`);
    }
    set.state = body.state;
  }
  if (kind === 'standing' && body.state === 'done') {
    throw new HttpError(400, 'A standing goal cannot be done; pause or drop it', undefined, 'standing_done_forbidden');
  }
  Object.assign(set, parseMetricBindingPatch(body, row));
  if (Object.keys(set).length === 0) {
    // Sending only the unchanged kind is a no-op per contract.
    if (body.kind !== undefined) return { goal: await goalWithRollup(ws, row) };
    // A PATCH that only carries metric_reached_at after the date is already set is a
    // no-op (set-once); return the goal unchanged rather than 400.
    const hasReachedOnly = Object.prototype.hasOwnProperty.call(body, 'metric_reached_at')
      && !['title', 'outcome', 'status_note', 'next_steps', 'context_ref', 'owner_agent',
        'target_date', 'condition', 'cadence_days', 'priority', 'state', 'kind',
        'metric_key', 'metric_label', 'metric_target'].some((k) => body[k] !== undefined);
    if (hasReachedOnly) return { goal: await goalWithRollup(ws, row) };
    throw new HttpError(400, 'No updatable fields provided');
  }
  const now = nowIso();
  const actor = optionalString(body, 'actor') || 'api';
  const stateChange = set.state !== undefined && set.state !== row.state
    ? { from: row.state, to: set.state }
    : null;
  const updated = await ws.patchGoal(id, { set, stateChange, actor, now });
  await emitTenonActivity(ws, ctx, 'goal_update');
  return { goal: await goalWithRollup(ws, updated) };
}

async function handleCheckGoal(ws, id, body) {
  const row = await ws.getGoalRow(id);
  if (!row) throw new HttpError(404, 'Goal not found');
  if ((row.kind || 'dated') !== 'standing') {
    throw new HttpError(
      400,
      'Checks are only supported for standing goals',
      undefined,
      'not_standing_goal',
    );
  }
  const result = parseCheckResult(body);
  const evidence = parseCheckEvidence(body?.evidence);
  const note = parseCheckNote(body);
  const now = nowIso();
  const checkedAt = parseCheckCheckedAt(body, now);
  const actor = optionalString(body, 'actor') || 'api';
  const { goalRow, checkRow } = await ws.recordGoalCheck({
    goalId: id, result, note, evidence, checkedAt, actor, now,
  });
  return { goal: await goalWithRollup(ws, goalRow), check: goalEventOut(checkRow) };
}

async function handleCheckGoalError(ws, id, body) {
  const row = await ws.getGoalRow(id);
  if (!row) throw new HttpError(404, 'Goal not found');
  if ((row.kind || 'dated') !== 'standing') {
    throw new HttpError(
      400,
      'Check errors are only supported for standing goals',
      undefined,
      'not_standing_goal',
    );
  }
  const error = parseCheckError(body);
  const now = nowIso();
  const checkedAt = parseCheckCheckedAt(body, now);
  const actor = optionalString(body, 'actor') || 'api';
  const { goalRow, eventRow } = await ws.recordGoalCheckError({
    goalId: id, error, checkedAt, actor, now,
  });
  return { goal: await goalWithRollup(ws, goalRow), event: goalEventOut(eventRow) };
}

async function handleListTasks(ws, url, ctx = {}) {
  const state = url.searchParams.get('state');
  const project = url.searchParams.get('project');
  const q = url.searchParams.get('q');
  const goalId = url.searchParams.get('goal_id');
  const parentRaw = url.searchParams.get('parent_id');
  let parentId;
  if (parentRaw !== null) parentId = parentRaw === 'null' ? null : parentRaw;
  const mineOn = parseMineParam(url);
  const ownerRaw = url.searchParams.get('owner_user_id');
  const viewerId = viewerIdOf(ctx);
  if ((mineOn || ownerRaw === 'me') && !viewerId) {
    throw new HttpError(
      400,
      'mine=1 requires a signed-in session',
      undefined,
      'mine_requires_session'
    );
  }
  if (mineOn && ownerRaw !== null && ownerRaw !== 'me') {
    throw new HttpError(
      400,
      'mine=1 conflicts with owner_user_id',
      undefined,
      'filter_conflict'
    );
  }
  const effectiveMine = mineOn || ownerRaw === 'me';
  let rows = await ws.listTasks({ state, project, goalId, q, parentId });
  const resolver = makeUserResolver(ws);
  const dir = await resolver.dir();
  if (effectiveMine) {
    rows = await filterTasksOnYou(ws, rows, viewerId);
  } else if (ownerRaw === 'null' || ownerRaw === 'unassigned') {
    rows = filterTasksUnowned(rows, dir);
  } else if (ownerRaw !== null) {
    rows = rows.filter((row) => (row.owner_user_id ?? null) === ownerRaw);
  }
  const rollups = typeof ws.listChildTasksForParents === 'function'
    ? await computeRollupsForTaskIds(ws, rows.map((r) => r.id))
    : new Map();
  return {
    tasks: await decorateTasks(
      resolver,
      rows.map((row) => taskOut(row, rollups.get(row.id) || null))
    ),
    count: rows.length,
  };
}

async function computeRollupsForTaskIds(ws, ids) {
  const children = await ws.listChildTasksForParents(ids);
  return subtasksRollupsForTasks(children);
}

async function handleCreateTask(ws, body, ctx = {}) {
  const title = requiredString(body, 'title', 300);
  const state = body.state === undefined || body.state === null ? 'scheduled' : body.state;
  if (!STATES.includes(state)) {
    throw new HttpError(400, `state must be one of: ${STATES.join(', ')}`);
  }
  const goalId = await requireGoalExists(ws, body.goal_id);
  if (goalId) {
    const goal = await ws.getGoalRow(goalId);
    if (goal && (goal.locked || goal.kind === 'mode')) {
      throw new HttpError(409, 'Cannot create a task under a locked mode goal', undefined, 'mode_goal_locked');
    }
  }
  const parentId = optionalParentId(body);
  const id = newId('tsk');
  const now = nowIso();
  let nextCheckAt = toIso(body.next_check_at, 'next_check_at');
  if (state === 'scheduled' && !nextCheckAt) nextCheckAt = now;
  const lastCheckedAt = body.last_checked_at === undefined
    ? null
    : toIso(body.last_checked_at, 'last_checked_at');
  const condition = body.condition === undefined ? null : jsonText(body.condition);
  const links = optionalArray(body, 'links');
  const createdBy = optionalString(body, 'created_by') || 'api';
  const priority = optionalPriority(body) ?? DEFAULT_PRIORITY;
  const resolver = makeUserResolver(ws);
  const owner = await resolveOwnerWrite(ws, body, ctx, resolver, { create: true });
  // A task always needs an owner: no human owner and no owner_agent -> the creating agent.
  const ownerAgentInput = optionalString(body, 'owner_agent');
  const ownerAgent = ownerAgentInput || ((owner.value ?? null) === null ? defaultOwnerAgentFor(createdBy) : null);
  const row = await ws.createTask({
    id,
    fields: {
      title,
      outcome: optionalString(body, 'outcome'),
      acceptance: optionalString(body, 'acceptance'),
      state,
      project: optionalString(body, 'project'),
      goal_id: goalId,
      parent_id: parentId ?? null,
      goal_id_provided: body.goal_id !== undefined,
      project_provided: body.project !== undefined,
      owner_agent: ownerAgent,
      owner_user_id: owner.value ?? null,
      owner_actor: isSessionCtx(ctx) ? ctx.viewerId : undefined,
      priority,
      next_check_at: nextCheckAt,
      condition,
      timeout_at: toIso(body.timeout_at, 'timeout_at'),
      needs_by: toIso(body.needs_by, 'needs_by'),
      links: JSON.stringify(links),
      last_checked_at: lastCheckedAt,
      created_by: createdBy,
    },
    actor: createdBy,
    now,
  });
  await emitTenonActivity(ws, ctx, 'task_create');
  return { task: await resolver.decorateTask(taskOut(row)) };
}

async function handleGetTask(ws, id, ctx = {}) {
  const row = await ws.getTaskRow(id);
  if (!row) throw new HttpError(404, 'Task not found');
  const items = await ws.listActionItemsByTask(id);
  const history = await ws.listTaskEvents({ taskId: id, limit: 200 });
  const childRows = typeof ws.listChildTasks === 'function' ? await ws.listChildTasks(id) : [];
  const resolver = makeUserResolver(ws);
  return {
    task: await resolver.decorateTask(taskOut(row, subtasksRollup(childRows))),
    action_items: await decorateItems(resolver, items.map(actionItemOut)),
    history: history.map(eventOut),
    children: await decorateTasks(resolver, childRows.map((child) => taskOut(child))),
  };
}

async function taskOutWithSubtasks(ws, row, resolver = null) {
  if (!row) return null;
  const childRows = typeof ws.listChildTasks === 'function' ? await ws.listChildTasks(row.id) : [];
  const userResolver = resolver || makeUserResolver(ws);
  return userResolver.decorateTask(taskOut(row, subtasksRollup(childRows)));
}

async function handlePatchTask(ws, id, body, ctx = {}) {
  if (Object.prototype.hasOwnProperty.call(body, 'workspace_id')) {
    throw new HttpError(400, 'workspace_id cannot be changed');
  }
  const row = await ws.getTaskRow(id);
  if (!row) throw new HttpError(404, 'Task not found');
  if (row.locked || row.recurring || row.system_key) {
    throw new HttpError(409, 'System task is locked', undefined, 'system_task_locked');
  }
  if (Object.prototype.hasOwnProperty.call(body, 'state')) {
    throw new HttpError(400, 'Use POST /api/tasks/:id/transition to change state');
  }
  const set = {};
  const changed = [];
  const ownerProvided = hasOwn(body, 'owner_user_id') || hasOwn(body, 'owner_email');
  const resolver = makeUserResolver(ws);
  const add = (col, value) => {
    set[col] = value;
    changed.push(col);
  };
  if (body.title !== undefined) add('title', requiredString(body, 'title', 300));
  if (body.outcome !== undefined) add('outcome', optionalString(body, 'outcome'));
  if (body.acceptance !== undefined) add('acceptance', optionalString(body, 'acceptance'));
  if (body.project !== undefined) add('project', optionalString(body, 'project'));
  if (body.goal_id !== undefined) {
    const nextGoalId = await requireGoalExists(ws, body.goal_id);
    if (nextGoalId) {
      const goal = await ws.getGoalRow(nextGoalId);
      if (goal && (goal.locked || goal.kind === 'mode')) {
        throw new HttpError(409, 'Cannot move a task under a locked mode goal', undefined, 'mode_goal_locked');
      }
    }
    add('goal_id', nextGoalId);
  }
  if (Object.prototype.hasOwnProperty.call(body, 'parent_id')) {
    add('parent_id', optionalParentId(body));
  }
  if (body.owner_agent !== undefined) add('owner_agent', optionalString(body, 'owner_agent'));
  if (body.priority !== undefined) add('priority', optionalPriority(body));
  if (body.next_check_at !== undefined) {
    const nextCheckAt = toIso(body.next_check_at, 'next_check_at');
    if (row.state === 'scheduled' && !nextCheckAt) {
      throw new HttpError(400, 'next_check_at is required for scheduled tasks');
    }
    add('next_check_at', nextCheckAt);
  }
  if (body.last_checked_at !== undefined) {
    add('last_checked_at', toIso(body.last_checked_at, 'last_checked_at'));
  }
  if (body.condition !== undefined) add('condition', jsonText(body.condition));
  if (body.timeout_at !== undefined) add('timeout_at', toIso(body.timeout_at, 'timeout_at'));
  if (body.needs_by !== undefined) add('needs_by', toIso(body.needs_by, 'needs_by'));
  if (body.links !== undefined) add('links', JSON.stringify(optionalArray(body, 'links')));
  if (body.action_item_id !== undefined) add('action_item_id', optionalString(body, 'action_item_id'));
  if (changed.length === 0 && !ownerProvided) {
    throw new HttpError(400, 'No updatable fields provided');
  }
  const now = nowIso();
  const actor = optionalString(body, 'actor') || 'api';
  let updated = row;
  if (ownerProvided) {
    const owner = await resolveOwnerWrite(ws, body, ctx, resolver, { create: false });
    const selfHostedNoop = !AUTH_ON && owner.provided && owner.explicitNull;
    if (!selfHostedNoop) {
      const reason = optionalString(body, 'reason', 1000);
      const dir = await resolver.dir();
      const nextOwner = owner.value ?? null;
      // A task owned by an agent cannot have its owner cleared (Slava 2026-12-31).
      const clearingAgentToo = body.owner_agent !== undefined && !optionalString(body, 'owner_agent');
      if (nextOwner === null && row.owner_agent && String(row.owner_agent).trim() && !clearingAgentToo) {
        throw new HttpError(
          409,
          `Task is owned by agent ${row.owner_agent}; cannot clear the owner`,
          { owner_agent: row.owner_agent },
          'owner_agent_owned'
        );
      }
      const guard = (currentRow, oldOwner) => {
        if (!isSessionCtx(ctx) || isPrivilegedSession(ctx)) return;
        const oldIsCurrent = oldOwner !== null && dir.has(oldOwner);
        const unowned = oldOwner === null || !oldIsCurrent;
        if (nextOwner === null) {
          if (oldOwner !== ctx.viewerId) {
            throw new HttpError(403, 'Forbidden', undefined, 'forbidden');
          }
        } else if (!(unowned && nextOwner === ctx.viewerId)) {
          throw new HttpError(403, 'Forbidden', undefined, 'forbidden');
        }
      };
      const result = await ws.patchTaskOwner(id, {
        newOwnerId: nextOwner,
        actor: isSessionCtx(ctx) ? ctx.viewerId : actor,
        reason,
        now,
        guard,
      });
      updated = result.task;
    }
  }
  if (changed.length > 0) {
    updated = await ws.patchTask(id, { set, changedCols: changed, actor, now });
  }
  // Never leave a task ownerless: if this patch would clear both owners, the default
  // agent (jess) picks it up.
  if ((ownerProvided || body.owner_agent !== undefined)
      && (updated.owner_user_id ?? null) === null
      && !(updated.owner_agent && String(updated.owner_agent).trim())) {
    updated = await ws.patchTask(id, {
      set: { owner_agent: DEFAULT_OWNER_AGENT },
      changedCols: ['owner_agent'],
      actor,
      now,
    });
  }
  await emitTenonActivity(ws, ctx, 'task_update');
  return { task: await taskOutWithSubtasks(ws, updated, resolver) };
}

async function handleTransition(ws, id, body, ctx = {}) {
  const row = await ws.getTaskRow(id);
  if (!row) throw new HttpError(404, 'Task not found');
  if (row.locked || row.recurring || row.system_key) {
    throw new HttpError(409, 'System task is locked', undefined, 'system_task_locked');
  }
  const target = body.state ?? body.to;
  if (!target || !STATES.includes(target)) {
    throw new HttpError(400, `state must be one of: ${STATES.join(', ')}`);
  }
  const allowed = TRANSITIONS[row.state] || [];
  if (!allowed.includes(target)) {
    throw new HttpError(409, `Illegal transition: ${row.state} -> ${target}`, { allowed });
  }
  if (target === 'done' && !hasEvidence(body.evidence)) {
    throw new HttpError(
      400,
      'evidence is required and must be non-empty to transition to done',
      undefined,
      'evidence_required'
    );
  }
  if (target === 'blocked_on_owner') {
    const blockedItem = await ws.findOpenActionItem(id);
    if (!blockedItem) {
      throw new HttpError(
        409,
        'Cannot transition to blocked_on_owner without an open action item; create one with POST /api/tasks/:id/action-items',
        { hint: 'POST /api/tasks/:id/action-items' },
        'action_item_required'
      );
    }
  }
  const now = nowIso();
  const actor = optionalString(body, 'actor') || 'api';
  const reason = optionalString(body, 'reason');
  const evidence = body.evidence ?? null;
  const nextCheckAt = body.next_check_at !== undefined
    ? toIso(body.next_check_at, 'next_check_at')
    : undefined;
  const updated = await ws.transitionTask(id, {
    target, nextCheckAt, actor, reason, evidence, now,
  });
  await emitTenonActivity(ws, ctx, 'task_transition');
  return { task: await taskOutWithSubtasks(ws, updated) };
}

// Upload validated files to the attachment store and attach their metadata to the item.
// Objects are written first; if metadata persistence fails, the just-written objects are
// deleted best-effort so no orphan object is left behind.
async function persistAttachments({ ws, itemId, validated }) {
  const workspaceId = ws.workspaceId;
  const uploaded = [];
  try {
    for (const file of validated) {
      const id = newAttachmentId();
      const object = attachmentObjectPath({
        workspaceId,
        itemId,
        attachmentId: id,
        ext: file.ext,
      });
      await ATTACHMENT_STORAGE.put(object, file.buffer, file.content_type);
      uploaded.push({
        id,
        alt: file.alt || '',
        width: file.width,
        height: file.height,
        content_type: file.content_type,
        size: file.size,
        object,
      });
    }
    const result = await ws.addAttachments(itemId, uploaded);
    return result;
  } catch (err) {
    for (const att of uploaded) {
      try { await ATTACHMENT_STORAGE.delete(att.object); } catch { /* best effort */ }
    }
    throw err;
  }
}

async function handleUploadAttachments({ ws, itemId, files, altTexts, actor }) {
  const item = await ws.getActionItemRow(itemId);
  if (!item) throw new HttpError(404, 'Action item not found');
  if (!files.length) throw new HttpError(400, 'No image file was provided');
  const existing = actionItemOut(item).attachments;
  const existingBytes = existing.reduce((sum, att) => sum + (Number(att.size) || 0), 0);
  const validated = validateAttachmentFiles(files, {
    altTexts: altTexts || [],
    existingCount: existing.length,
    existingBytes,
  });
  const result = await persistAttachments({ ws, itemId, validated });
  return { ...result, action_item: actionItemOut(result.action_item) };
}

// Streams an attachment object with private cache headers and safe inline headers.
// Never public; auth has already been checked by the caller.
async function serveAttachment(req, res, record, { method = 'GET' } = {}) {
  const etag = `"${record.id}"`;
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, {
      etag,
      'cache-control': 'private, max-age=300',
    });
    res.end();
    return;
  }
  let stream;
  try {
    stream = await ATTACHMENT_STORAGE.getStream(record.object);
  } catch {
    throw new HttpError(502, 'Attachment storage unavailable');
  }
  if (!stream) throw new HttpError(404, 'Attachment not found');
  const headers = {
    'content-type': record.content_type,
    'content-length': String(record.size),
    'cache-control': 'private, max-age=300',
    etag,
    'content-disposition': 'inline',
    'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'none'; sandbox",
    'cross-origin-resource-policy': 'same-origin',
    'referrer-policy': 'no-referrer',
  };
  res.writeHead(200, headers);
  if (method === 'HEAD') {
    if (typeof stream.destroy === 'function') stream.destroy();
    res.end();
    return;
  }
  await new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    const onError = () => {
      if (settled) return;
      settled = true;
      try { res.destroy(); } catch { /* ignore */ }
      resolve();
    };
    res.on('close', () => {
      if (!res.writableEnded && typeof stream.destroy === 'function') stream.destroy();
    });
    stream.on('error', onError);
    res.on('error', onError);
    res.on('finish', finish);
    stream.pipe(res);
  });
}

async function handleListTaskActionItems(ws, id) {
  const row = await ws.getTaskRow(id);
  if (!row) throw new HttpError(404, 'Task not found');
  const items = await ws.listActionItemsByTask(id);
  const resolver = makeUserResolver(ws);
  return {
    action_items: await decorateItems(resolver, items.map(actionItemOut)),
    count: items.length,
  };
}

function validateActionItemFields(body) {
  const headline = requiredString(body, 'headline', 120);
  const question = requiredString(body, 'question', 1000);
  const rawOptions = optionalArray(body, 'options');
  if (rawOptions.length > 4) {
    throw new HttpError(400, 'options may have at most 4 entries');
  }
  const options = normalizeOptions(rawOptions);
  let kind = body.kind;
  if (kind === undefined || kind === null || kind === '') {
    kind = options.length > 0 ? 'decision' : 'info';
  } else if (typeof kind !== 'string' || !ACTION_ITEM_KINDS.includes(kind)) {
    throw new HttpError(400, `kind must be one of: ${ACTION_ITEM_KINDS.join(', ')}`);
  }
  if (kind === 'decision') {
    if (options.length < 1 || options.length > 4) {
      throw new HttpError(400, 'decision items require 1-4 options');
    }
    const keys = new Set();
    for (const opt of options) {
      if (keys.has(opt.key)) {
        throw new HttpError(400, `Duplicate option key: ${opt.key}`);
      }
      keys.add(opt.key);
    }
  } else if (options.length > 0) {
    throw new HttpError(400, `${kind} items must not have options`);
  }
  const links = optionalArray(body, 'links');
  return {
    headline,
    question,
    options,
    kind,
    links,
    context: optionalString(body, 'context'),
    recommendation: optionalString(body, 'recommendation'),
    needs_by: toIso(body.needs_by, 'needs_by'),
    if_missed: optionalString(body, 'if_missed'),
    amount: optionalNumber(body, 'amount'),
    queue_task_id: optionalString(body, 'queue_task_id'),
    source: optionalString(body, 'source') || 'api',
  };
}

async function handleCreateActionItem(ws, taskId, body, { id: forcedId = null, ctx = {} } = {}) {
  const task = await ws.getTaskRow(taskId);
  if (!task) throw new HttpError(404, 'Task not found');
  if (TERMINAL_STATES.has(task.state)) {
    throw new HttpError(409, `Cannot add an action item to a task in state ${task.state}`);
  }
  if (isSystemTask(task)) {
    throw new HttpError(409, 'System task is locked', undefined, 'system_task_locked');
  }
  const fields = validateActionItemFields(body);
  const { headline, question, options, kind, links } = fields;
  let dedupeKey = null;
  if (body.dedupe_key !== undefined && body.dedupe_key !== null && String(body.dedupe_key).trim()) {
    dedupeKey = String(body.dedupe_key).trim();
  } else if (
    body.blocking_event_id !== undefined &&
    body.blocking_event_id !== null &&
    String(body.blocking_event_id).trim()
  ) {
    dedupeKey = `${taskId}:${String(body.blocking_event_id).trim()}`;
  }
  const now = nowIso();
  const id = forcedId || newId('act');
  const actor = optionalString(body, 'actor') || optionalString(body, 'created_by') || 'api';
  const resolver = makeUserResolver(ws);
  const assignee = await resolveAssigneeWrite(ws, body, ctx, resolver, { create: true, task });
  const result = await ws.createActionItem(taskId, {
    id,
    headline,
    question,
    context: fields.context,
    options: JSON.stringify(options),
    kind,
    recommendation: fields.recommendation,
    needs_by: fields.needs_by,
    if_missed: fields.if_missed,
    amount: fields.amount,
    links: JSON.stringify(links),
    dedupeKey,
    queue_task_id: fields.queue_task_id,
    source: fields.source,
    assignee_user_id: assignee.value ?? null,
    assign_actor: isSessionCtx(ctx) ? ctx.viewerId : undefined,
    actor,
    now,
  });
  if (result.deduped) {
    return {
      status: 200,
      payload: {
        action_item: await resolver.decorateItem(actionItemOut(result.action_item)),
        deduped: true,
      },
    };
  }
  return {
    status: 201,
    payload: {
      action_item: await resolver.decorateItem(actionItemOut(result.action_item)),
      task: await taskOutWithSubtasks(ws, result.task, resolver),
    },
  };
}

// One-call Misc ask: creates a task in the workspace Misc goal plus its open action
// item in a single transaction. goal_id is required and must be the Misc goal.
async function handleCreateMiscActionItem(ws, body, ctx = {}) {
  const goalId = body.goal_id;
  if (goalId === undefined || goalId === null || goalId === '') {
    throw new HttpError(
      400,
      'goal_id is required; use the workspace Misc goal id',
      undefined,
      'goal_id_required'
    );
  }
  if (typeof goalId !== 'string') throw new HttpError(400, 'goal_id must be a string');
  const goal = await ws.getGoalRow(goalId);
  if (!goal) throw new HttpError(400, `Unknown goal_id: ${goalId}`);
  if (!goal.is_misc) {
    throw new HttpError(
      400,
      'POST /api/action-items is only for the Misc goal; use POST /api/tasks/:id/action-items for a real goal',
      { goal_id: goalId },
      'use_task_action_items'
    );
  }
  const fields = validateActionItemFields(body);
  const taskTitleRaw = optionalString(body, 'task_title', 200);
  const taskTitle = taskTitleRaw && taskTitleRaw.trim() ? taskTitleRaw.trim() : fields.headline;
  const acceptance = optionalString(body, 'acceptance', 4000)
    || 'Human answered and the agent applied the answer';
  const ownerAgent = optionalString(body, 'owner_agent', 300) || fields.source;
  const project = optionalString(body, 'project');
  let dedupeKey = null;
  if (body.dedupe_key !== undefined && body.dedupe_key !== null && String(body.dedupe_key).trim()) {
    dedupeKey = String(body.dedupe_key).trim();
  }
  const now = nowIso();
  const actor = optionalString(body, 'actor') || optionalString(body, 'created_by') || 'api';
  const resolver = makeUserResolver(ws);
  const assignee = await resolveAssigneeWrite(ws, body, ctx, resolver, { create: true, task: null });
  const result = await ws.createTaskWithActionItem({
    taskId: newId('tsk'),
    itemId: newId('act'),
    taskFields: {
      title: taskTitle,
      outcome: null,
      acceptance,
      state: 'blocked_on_owner',
      project,
      goal_id: goal.id,
      owner_agent: ownerAgent,
      next_check_at: null,
      condition: null,
      timeout_at: null,
      needs_by: null,
      links: '[]',
      last_checked_at: null,
      created_by: actor,
    },
    itemFields: {
      headline: fields.headline,
      question: fields.question,
      context: fields.context,
      options: JSON.stringify(fields.options),
      kind: fields.kind,
      recommendation: fields.recommendation,
      needs_by: fields.needs_by,
      if_missed: fields.if_missed,
      amount: fields.amount,
      links: JSON.stringify(fields.links),
      dedupeKey,
      queue_task_id: fields.queue_task_id,
      source: fields.source,
      assignee_user_id: assignee.value ?? null,
      assign_actor: isSessionCtx(ctx) ? ctx.viewerId : undefined,
    },
    actor,
    now,
  });
  const goalSummary = { id: goal.id, title: goal.title, is_misc: true };
  if (result.deduped) {
    return {
      status: 200,
      payload: {
        action_item: await resolver.decorateItem(actionItemOut(result.action_item)),
        task: await taskOutWithSubtasks(ws, result.task, resolver),
        goal: goalSummary,
        deduped: true,
      },
    };
  }
  return {
    status: 201,
    payload: {
      action_item: await resolver.decorateItem(actionItemOut(result.action_item)),
      task: await taskOutWithSubtasks(ws, result.task, resolver),
      goal: goalSummary,
    },
  };
}

async function handleQueue(ws, url, ctx = {}) {
  const project = url.searchParams.get('project') || null;
  const filter = url.searchParams.get('filter') || 'all';
  if (!['all', 'today', 'overdue'].includes(filter)) {
    throw new HttpError(400, 'filter must be one of: all, today, overdue');
  }
  const mineOn = parseMineParam(url);
  const assigneeRaw = url.searchParams.get('assignee_user_id');
  const viewerId = viewerIdOf(ctx);
  if ((mineOn || assigneeRaw === 'me') && !viewerId) {
    throw new HttpError(
      400,
      'mine=1 requires a signed-in session',
      undefined,
      'mine_requires_session'
    );
  }
  if (mineOn && assigneeRaw !== null && assigneeRaw !== 'me') {
    throw new HttpError(
      400,
      'mine=1 conflicts with assignee_user_id',
      undefined,
      'filter_conflict'
    );
  }
  const effectiveMine = mineOn || assigneeRaw === 'me';
  const summary = typeof ws.readSummary === 'function' ? await ws.readSummary() : null;
  let items = await ws.queueRows({ project, filter, summary });
  const resolver = makeUserResolver(ws);
  const dir = await resolver.dir();
  if (effectiveMine) {
    items = items.filter((item) => (item.assignee_user_id ?? null) === viewerId);
  } else if (assigneeRaw === 'null' || assigneeRaw === 'unassigned') {
    items = items.filter((item) => itemIsUnassigned(item, dir));
  } else if (assigneeRaw !== null) {
    items = items.filter((item) => (item.assignee_user_id ?? null) === assigneeRaw);
  }
  items = await decorateItems(resolver, items);
  const hb = await ws.heartbeatStatus({ summary, includeDue: false });
  return {
    generated_at: hb.now,
    count: items.length,
    filter,
    project,
    items,
    heartbeat: {
      last_heartbeat: hb.last_heartbeat,
      stale: hb.stale,
      age_seconds: hb.age_seconds,
      stale_after_minutes: hb.stale_after_minutes,
    },
  };
}

async function handleAnswerActionItem(ws, id, body, ctx = {}) {
  const item = await ws.getActionItemRow(id);
  if (!item) throw new HttpError(404, 'Action item not found');
  if (item.status === 'answered') {
    throw new HttpError(409, 'Action item is already answered', undefined, 'already_answered');
  }
  if (item.status === 'dropped') {
    throw new HttpError(409, 'Action item is dropped', undefined, 'already_answered');
  }

  const kind = itemKindOf(item);
  const options = parseJson(item.options, []);
  const rawOption = body.option ?? body.option_key ?? null;
  const rawAnswer = body.answer ?? null;
  const rawNote = body.note ?? null;

  if (rawOption !== null && typeof rawOption !== 'string') {
    throw new HttpError(400, 'option must be a string');
  }
  if (rawAnswer !== null && typeof rawAnswer !== 'string') {
    throw new HttpError(400, 'answer must be a string');
  }
  if (rawNote !== null && typeof rawNote !== 'string') {
    throw new HttpError(400, 'note must be a string');
  }

  let answerText = null;
  let answerOption = null;
  let note = rawNote === null ? null : rawNote.trim();
  if (note === '') note = null;
  if (note !== null && note.length > 4000) {
    throw new HttpError(400, 'note is too long (max 4000 chars)', undefined, 'bad_answer');
  }

  if (kind === 'decision') {
    if (rawOption !== null && rawOption.trim() !== '') {
      if (rawAnswer !== null && rawAnswer.trim() !== '') {
        throw new HttpError(400, 'Provide either option or answer, not both', undefined, 'bad_answer');
      }
      const match = findOption(options, rawOption);
      if (!match) {
        throw new HttpError(400, `Unknown option: ${rawOption}`, undefined, 'unknown_option');
      }
      answerOption = match.key;
      answerText = `option: ${match.key}`;
    } else {
      const text = rawAnswer === null ? '' : rawAnswer.trim();
      if (!text) {
        throw new HttpError(400, 'answer is required and must be non-empty', undefined, 'empty_answer');
      }
      if (text.length > 4000) {
        throw new HttpError(400, 'answer is too long (max 4000 chars)', undefined, 'bad_answer');
      }
      answerText = text;
    }
  } else if (kind === 'info') {
    if (rawOption !== null && rawOption.trim() !== '') {
      throw new HttpError(400, 'info items do not accept an option', undefined, 'unknown_option');
    }
    const text = rawAnswer === null ? '' : rawAnswer.trim();
    if (!text) {
      throw new HttpError(400, 'answer is required and must be non-empty', undefined, 'empty_answer');
    }
    if (text.length > 4000) {
      throw new HttpError(400, 'answer is too long (max 4000 chars)', undefined, 'bad_answer');
    }
    answerText = text;
  } else {
    if (rawOption !== null && rawOption.trim() !== '') {
      throw new HttpError(400, 'action items do not accept an option', undefined, 'bad_answer');
    }
    const text = rawAnswer === null ? '' : rawAnswer.trim();
    if (rawAnswer !== null && !text) {
      throw new HttpError(400, 'answer is required and must be non-empty', undefined, 'empty_answer');
    }
    if (text.length > 4000) {
      throw new HttpError(400, 'answer is too long (max 4000 chars)', undefined, 'bad_answer');
    }
    answerText = text || 'done';
  }

  const answeredBy = optionalString(body, 'answered_by') || optionalString(body, 'actor') || 'owner';
  const now = nowIso();
  const result = await ws.answerActionItem(id, {
    answerText, answerOption, note, answeredBy, now, kind,
  });
  await emitTenonActivity(ws, ctx, 'action_item_answer');
  const resolver = makeUserResolver(ws);
  return {
    action_item: await resolver.decorateItem(actionItemOut(result.action_item)),
    task: await taskOutWithSubtasks(ws, result.task, resolver),
  };
}

async function handleDeferActionItem(ws, id, body, ctx = {}) {
  const item = await ws.getActionItemRow(id);
  if (!item) throw new HttpError(404, 'Action item not found');
  if (item.status === 'answered') {
    throw new HttpError(409, 'Action item is already answered', undefined, 'already_answered');
  }
  if (item.status === 'dropped') {
    throw new HttpError(409, 'Action item is dropped', undefined, 'already_answered');
  }
  const until = toIso(body.until ?? body.deferred_until ?? body.remind_at, 'until');
  if (!until) throw new HttpError(400, 'until is required');
  const now = nowIso();
  const actor = optionalString(body, 'actor') || 'owner';
  const result = await ws.deferActionItem(id, { until, actor, now });
  const resolver = makeUserResolver(ws);
  return { action_item: await resolver.decorateItem(actionItemOut(result.action_item)) };
}

async function handleDropActionItem(ws, id, body, ctx = {}) {
  const item = await ws.getActionItemRow(id);
  if (!item) throw new HttpError(404, 'Action item not found');
  if (item.status === 'answered') {
    throw new HttpError(409, 'Action item is already answered', undefined, 'already_answered');
  }
  if (item.status === 'dropped') {
    throw new HttpError(409, 'Action item is already dropped', undefined, 'already_answered');
  }
  const reasonRaw = body.reason;
  if (typeof reasonRaw !== 'string' || !reasonRaw.trim()) {
    throw new HttpError(400, 'reason is required and must be a non-empty string', undefined, 'reason_required');
  }
  if (reasonRaw.length > 1000) {
    throw new HttpError(400, 'reason is too long (max 1000 chars)', undefined, 'reason_required');
  }
  const reason = reasonRaw.trim();
  const now = nowIso();
  const actor = optionalString(body, 'actor') || 'owner';
  const result = await ws.dropActionItem(id, { reason, actor, now });
  const resolver = makeUserResolver(ws);
  return {
    action_item: await resolver.decorateItem(actionItemOut(result.action_item)),
    task: await taskOutWithSubtasks(ws, result.task, resolver),
  };
}

async function handleAssignActionItem(ws, id, body, ctx = {}) {
  const item = await ws.getActionItemRow(id);
  if (!item) throw new HttpError(404, 'Action item not found');
  if (item.status !== 'open' && item.status !== 'deferred') {
    throw new HttpError(409, 'Action item is closed', undefined, 'action_item_closed');
  }
  const resolver = makeUserResolver(ws);
  const resolved = await resolveAssigneeWrite(ws, body, ctx, resolver, {
    create: false,
    required: true,
  });
  if (!AUTH_ON && resolved.explicitNull) {
    return { action_item: await resolver.decorateItem(actionItemOut(item)) };
  }
  const reason = optionalString(body, 'reason', 1000);
  const actor = optionalString(body, 'actor') || 'api';
  const nextAssignee = resolved.value ?? null;
  const guard = (currentItem, task) => {
    if (!isSessionCtx(ctx) || isPrivilegedSession(ctx)) return;
    const taskOwner = task && task.owner_user_id ? task.owner_user_id : null;
    const currentAssignee = currentItem.assignee_user_id ?? null;
    if (taskOwner !== ctx.viewerId && currentAssignee !== ctx.viewerId) {
      throw new HttpError(403, 'Forbidden', undefined, 'forbidden');
    }
  };
  const result = await ws.assignActionItem(id, {
    newAssigneeId: nextAssignee,
    actor: isSessionCtx(ctx) ? ctx.viewerId : actor,
    reason,
    now: nowIso(),
    guard,
  });
  return { action_item: await resolver.decorateItem(actionItemOut(result.action_item)) };
}

async function handleListMembers(workspace) {
  if (!AUTH_ON) return { members: [], count: 0 };
  const rows = await store.listMembers(workspace.id);
  const sorted = (rows || []).slice().sort((a, b) => {
    const ac = String(a.created_at || '');
    const bc = String(b.created_at || '');
    if (ac !== bc) return ac < bc ? -1 : 1;
    return String(a.user_id || '').localeCompare(String(b.user_id || ''));
  });
  const members = [];
  for (const row of sorted) {
    const user = await store.getUser(row.user_id);
    members.push({
      user_id: row.user_id,
      email: user && user.email ? user.email : null,
      name: user && user.name !== undefined ? user.name : null,
      role: memberRoleOrDefault(row.role),
    });
  }
  return { members, count: members.length };
}

async function handlePostHeartbeat(ws, body, workspace = null) {
  const now = nowIso();
  let errors = 0;
  let detail = null;
  if (Array.isArray(body.errors)) {
    errors = body.errors.length;
    detail = body.errors;
  } else {
    errors = nonNegativeInt(body.errors, 'errors');
  }
  const ranAt = body.ran_at ? toIso(body.ran_at, 'ran_at') : now;
  const row = await ws.postHeartbeat({
    ranAt,
    tasks_checked: nonNegativeInt(body.tasks_checked, 'tasks_checked'),
    transitions: nonNegativeInt(body.transitions, 'transitions'),
    items_created: nonNegativeInt(body.items_created, 'items_created'),
    pulled_forward: nonNegativeInt(body.pulled_forward, 'pulled_forward'),
    errors,
    detail,
    note: optionalString(body, 'note'),
    source: optionalString(body, 'source') || 'openclaw-cron',
  });
  const hbMs = Date.parse(ranAt);
  const nowMs = Number.isFinite(hbMs) ? hbMs : Date.now();
  const reportWorkspace = workspace || await store.resolveWorkspace(ws.workspaceId)
    || { id: ws.workspaceId, name: 'Workspace', slug: null };
  const dueRuns = await processReportHeartbeat(ws, reportWorkspace, nowMs);
  const status = await ws.heartbeatStatus();
  return {
    heartbeat: heartbeatOut(row),
    stale: status.stale,
    age_seconds: status.age_seconds,
    due_run_ids: dueRuns.map((r) => r.id),
    due_runs: dueRuns,
  };}

async function handleGetHeartbeat(ws) {
  const status = await ws.heartbeatStatus();
  const dueRuns = await collectReportDueRuns(ws, Date.now());
  return { ...status, due_run_ids: dueRuns.map((r) => r.id), due_runs: dueRuns };
}

function pullForwardStatusOut(status) {
  return {
    enabled: Boolean(status.enabled),
    active_agent_count: Number(status.active_agent_count || 0),
    can_enable: Boolean(status.can_enable),
    mode_goal: goalOut(status.mode_goal),
    standing_task: taskOut(status.standing_task),
    next_scan_at: status.next_scan_at ?? null,
    last_run: pullForwardRunOut(status.last_run),
    brief_line: status.brief_line ?? briefLineForRun(status.last_run),
  };
}

async function handleGetPullForward(ws) {
  return pullForwardStatusOut(await ws.pullForwardStatus());
}

async function handleEnablePullForward(ws, body = {}) {
  const actor = optionalString(body, 'actor', 300) || 'owner';
  const status = await ws.enablePullForward({ now: nowIso(), actor });
  return { ...pullForwardStatusOut(status), idempotent: Boolean(status.idempotent) };
}

async function handleDisablePullForward(ws, body = {}) {
  const actor = optionalString(body, 'actor', 300) || 'owner';
  const status = await ws.disablePullForward({ now: nowIso(), actor });
  return { ...pullForwardStatusOut(status), idempotent: Boolean(status.idempotent) };
}

async function handleScanPullForward(ws, body = {}) {
  const runId = optionalString(body, 'run_id', 200) || newId('pfr');
  const trigger = optionalString(body, 'trigger', 40) || 'nightly';
  const now = TEST_HOOKS && body.now ? toIso(body.now, 'now') : nowIso();
  let mode = body.report_only === true ? 'report_only' : 'auto';
  if (body.mode !== undefined && body.mode !== null) {
    if (body.mode !== 'auto' && body.mode !== 'report_only') {
      throw new HttpError(400, 'mode must be auto or report_only', undefined, 'invalid_mode');
    }
    mode = body.mode;
  }
  const agent = optionalString(body, 'agent', 300);
  let simulateError = null;
  const simulateRequested = body.simulate_error !== undefined
    && body.simulate_error !== null && body.simulate_error !== false && body.simulate_error !== '';
  if (simulateRequested) {
    if (!TEST_HOOKS) {
      throw new HttpError(400, 'simulate_error is a test-only hook', undefined, 'test_hook_disabled');
    }
    if (body.simulate_error === true) simulateError = 'simulated scan error';
    else if (typeof body.simulate_error === 'string' && body.simulate_error.trim()) {
      simulateError = body.simulate_error.trim();
    }
  }
  const result = await ws.scanPullForward({ runId, trigger, now, mode, agent, simulateError });
  return { run: pullForwardRunOut(result.run), idempotent: Boolean(result.idempotent) };
}

async function handleListPullForwardRuns(ws, url) {
  const raw = Number(url.searchParams.get('limit') || 30);
  const limit = Number.isFinite(raw) ? Math.min(Math.max(Math.floor(raw), 1), 100) : 30;
  const rows = await ws.listPullForwardRuns({ limit });
  return { runs: rows.map(pullForwardRunOut), count: rows.length };
}

async function handlePickupPullForward(ws, body = {}) {
  const agent = requiredString(body, 'agent', 300);
  const now = TEST_HOOKS && body.now ? toIso(body.now, 'now') : nowIso();
  let runId = optionalString(body, 'run_id', 200) || null;
  if (!runId && !TEST_HOOKS) {
    // Server-side check-in identity: one per agent per UTC day.
    runId = `pf_checkin_${String(now).slice(0, 10)}_${sha256Hex(agent).slice(0, 16)}`;
  }
  const result = await ws.pickupPullForward({ agent, runId, now });
  return {
    task: taskOut(result.task),
    run_id: result.run_id,
    claimed: Boolean(result.claimed),
    cap_hit: result.cap_hit ?? null,
  };
}

async function handleVetoPullForward(ws, body = {}) {
  const runId = requiredString(body, 'run_id', 200);
  const taskId = requiredString(body, 'task_id', 200);
  const reason = requiredString(body, 'reason', 500);
  const outcome = optionalString(body, 'outcome', 100);
  const condition = body.condition === undefined ? null : body.condition;
  const timeoutAt = body.timeout_at ? toIso(body.timeout_at, 'timeout_at') : null;
  const agent = optionalString(body, 'agent', 300);
  const now = TEST_HOOKS && body.now ? toIso(body.now, 'now') : nowIso();
  const result = await ws.vetoPullForward({
    runId, taskId, reason, outcome, condition, timeoutAt, agent, now,
  });
  return { run: pullForwardRunOut(result.run), veto: result.veto };
}

async function handlePullForwardMetrics(ws) {
  return ws.pullForwardMetrics({ now: nowIso() });
}

async function handleEvents(ws, url) {
  const taskId = url.searchParams.get('task_id');
  const type = url.searchParams.get('type');
  const limitRaw = Number(url.searchParams.get('limit') || 100);
  const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(Math.floor(limitRaw), 1), 1000) : 100;
  const rows = await ws.listTaskEvents({ taskId, type, limit });
  return { events: rows.map(eventOut), count: rows.length };
}

async function handleExport(ws, workspace) {
  const data = await ws.exportData();
  return {
    exported_at: nowIso(),
    version: SERVICE_VERSION,
    workspace: { id: workspace.id, name: workspace.name, slug: workspace.slug },
    goals: data.goals.map(goalOut),
    goal_events: data.goal_events.map(goalEventOut),
    tasks: data.tasks.map(taskOut),
    action_items: data.action_items.map(actionItemOut),
    task_events: data.task_events.map(eventOut),
    heartbeats: data.heartbeats.map(heartbeatOut),
  };
}

// Personal data export for a signed-in member of one workspace. Everything is
// scoped to the caller: their own account, their membership in this workspace,
// invites they created here, and this workspace's content. Never include API
// keys, sessions, other members, other users, or data from other workspaces.
function inviteCreatedByUser(invite, user) {
  const by = String(invite?.invited_by || '').trim().toLowerCase();
  if (!by) return false;
  const email = String(user?.email || '').trim().toLowerCase();
  const id = String(user?.id || '').trim().toLowerCase();
  return Boolean((email && by === email) || (id && by === id));
}

async function buildUserExport({ ws, workspace, user, membership }) {
  const data = await ws.exportData();
  const invites = await store.listInvites(workspace.id);
  return {
    exported_at: nowIso(),
    version: SERVICE_VERSION,
    account: {
      id: user.id,
      email: user.email ?? null,
      name: user.name ?? null,
      created_at: user.created_at ?? null,
      last_login_at: user.last_login_at ?? null,
    },
    workspace: { id: workspace.id, name: workspace.name, slug: workspace.slug },
    membership: {
      workspace_id: membership.workspace_id ?? workspace.id,
      user_id: membership.user_id ?? user.id,
      role: membership.role,
      created_at: membership.created_at ?? null,
    },
    invites_created: invites.filter((inv) => inviteCreatedByUser(inv, user)).map((inv) => ({
      id: inv.id,
      email: inv.email,
      role: inv.role,
      invited_by: inv.invited_by ?? null,
      created_at: inv.created_at ?? null,
      expires_at: inv.expires_at ?? null,
      expired_at: inv.expired_at ?? null,
      accepted_at: inv.accepted_at ?? null,
      revoked_at: inv.revoked_at ?? null,
    })),
    goals: data.goals.map(goalOut),
    goal_events: data.goal_events.map(goalEventOut),
    tasks: data.tasks.map(taskOut),
    action_items: data.action_items.map(actionItemOut),
    task_events: data.task_events.map(eventOut),
    heartbeats: data.heartbeats.map(heartbeatOut),
  };
}

// ---------------------------------------------------------------------------
// Hosted auth: Google OIDC, sessions, CSRF, invites, keys (spec v2 §3)
// ---------------------------------------------------------------------------

const TRUST_PROXY = AUTH_ON && STORE_KIND === 'firestore';
const loginLimiter = new TokenBucketLimiter({ windowMs: 60_000, max: 20 });
const apiRequestLimiter = new TokenBucketLimiter({ windowMs: 60_000, max: 600 });
const apiWriteLimiter = new TokenBucketLimiter({ windowMs: 60_000, max: 60 });
const flowsRequestLimiter = new TokenBucketLimiter({ windowMs: 60_000, max: 120 });
// Failed bearer-auth attempts per client IP, checked before any Firestore lookup.
const apiAuthFailureLimiter = new TokenBucketLimiter({ windowMs: 60_000, max: 20 });
// Lead sink (tsk_f57f03e860b1): 30 submissions per minute per IP at the sink; the hire
// page rate-limits 10 per 10 min at the page (spec tsk_41bc0deddcd6).
const leadsLimiter = new TokenBucketLimiter({ windowMs: 60_000, max: 30 });
const LEADS_SECRET = String(process.env.TENON_LEADS_SECRET || '');
const LEADS_WORKSPACE = String(process.env.TENON_LEADS_WORKSPACE || 'main').trim() || 'main';
const LEADS_AGENT = String(process.env.TENON_LEADS_AGENT || 'jess').trim() || 'jess';
const LEAD_BODY_MAX_BYTES = 16 * 1024;
const LEAD_SOURCE_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const LEAD_KEY_RE = /^[a-zA-Z][a-zA-Z0-9_]{0,39}$/;
const LEAD_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const OIDC_STATE_TTL_MS = 10 * 60 * 1000;
let lastOidcPruneMs = 0;

function appendSetCookie(res, value) {
  const prev = res.getHeader('Set-Cookie');
  if (!prev) res.setHeader('Set-Cookie', value);
  else if (Array.isArray(prev)) res.setHeader('Set-Cookie', [...prev, value]);
  else res.setHeader('Set-Cookie', [String(prev), value]);
}

// Append-only audit event; failures are logged without PII and never block the action.
async function auditEvent(req, { workspaceId = null, actor = null, action, target = null, metadata = null }) {
  try {
    await store.appendAuditEvent({
      workspaceId,
      actor,
      action,
      target,
      ip: clientIp(req, { trustProxy: TRUST_PROXY }),
      requestId: req.tenonRequestId || null,
      metadata,
      now: nowIso(),
    });
  } catch (err) {
    console.error('[audit] failed to append event:', action, err && err.message ? err.message : String(err));
  }
}

async function runMaintenance() {
  try {
    const oidc = await store.pruneOidcStates({ now: nowIso() });
    const invites = await store.pruneExpiredInvites({ now: nowIso() });
    let auditRemoved = 0;
    for (let i = 0; i < 20; i++) {
      const audit = await store.pruneAuditEvents({ now: nowIso(), limit: 500 });
      auditRemoved += audit.removed;
      if (audit.removed < 500) break;
    }
    if (oidc.removed || invites.expired || auditRemoved) {
      console.log(
        `[maintenance] pruned oidc_states=${oidc.removed} expired_invites=${invites.expired} audit_events=${auditRemoved}`
      );
    }
  } catch (err) {
    console.error('[maintenance] prune failed:', err && err.message ? err.message : String(err));
  }
}

// Retention and expiry pruning run in both deployments (SQLite on the NAS, Firestore hosted).
const maintenanceTimer = setInterval(() => { void runMaintenance(); }, 10 * 60 * 1000);
if (typeof maintenanceTimer.unref === 'function') maintenanceTimer.unref();

let oidcProviderPromise = null;
async function getOidcProvider() {
  if (!oidcProviderPromise) {
    oidcProviderPromise = createOidcProvider({
      clientId: GOOGLE_CLIENT_ID,
      clientSecret: GOOGLE_CLIENT_SECRET,
      publicUrl: PUBLIC_URL,
      issuer: OIDC_ISSUER,
    }).catch((err) => {
      oidcProviderPromise = null;
      throw err;
    });
  }
  return oidcProviderPromise;
}

function rateLimitLogin(req) {
  const ip = clientIp(req, { trustProxy: TRUST_PROXY });
  const result = loginLimiter.hit(ip);
  if (!result.allowed) {
    const err = new HttpError(429, 'Too many login attempts', { retry_after: result.retryAfter }, 'rate_limited');
    err.headers = { 'Retry-After': String(result.retryAfter) };
    throw err;
  }
}

function unauthorizedError() {
  const err = new HttpError(401, 'Unauthorized', undefined, 'unauthorized');
  err.headers = { 'WWW-Authenticate': 'Bearer' };
  return err;
}

// Shared cookie on tenon.page hosts, host-only cookie elsewhere (local/dev/staging
// with a non-tenon public host). Decided from the configured public origin, not
// the request Host header.
const SESSION_COOKIE_DOMAIN = (() => {
  if (!PUBLIC_URL) return null;
  try {
    const host = new URL(PUBLIC_URL).hostname.toLowerCase();
    if (host === 'tenon.page' || host.endsWith('.tenon.page')) return SHARED_COOKIE_DOMAIN;
  } catch { /* ignore */ }
  return null;
})();

function sessionCookieFor(_req, sessionId) {
  return sessionCookieHeader(sessionId, SESSION_SECRET, { domain: SESSION_COOKIE_DOMAIN });
}

function clearSessionCookiesFor(res, _req) {
  res.setHeader('Set-Cookie', clearSessionCookieHeader({ domain: SESSION_COOKIE_DOMAIN }));
}

async function loadSessionAuth(req) {
  const cookies = parseCookieHeader(req.headers.cookie);
  // Shared session cookie first; the legacy host-only cookie is still accepted
  // so an existing session survives the switch.
  const sharedRaw = cookies[SHARED_SESSION_COOKIE];
  const legacyRaw = cookies[SESSION_COOKIE];
  const raw = sharedRaw || legacyRaw;
  if (!raw) return null;
  const sessionId = verifySessionCookieValue(raw, SESSION_SECRET);
  if (!sessionId) return null;
  const idHash = hashSessionId(sessionId);
  const session = await store.getSession(idHash);
  if (!session || session.revoked_at) return null;
  const now = nowIso();
  if (String(session.expires_at) <= now) return null;
  const user = await store.getUser(session.user_id);
  if (!user) return null;
  const lastSeen = session.last_seen_at ? Date.parse(session.last_seen_at) : 0;
  if (!lastSeen || Date.now() - lastSeen >= SESSION_TOUCH_MS) {
    await store.touchSession(idHash, { now });
  }
  return { session, user, idHash, sessionId, source: sharedRaw ? 'shared' : 'legacy' };
}

// A session that authenticated from the legacy host-only __Host-tenon_session is
// migrated on read: the same session id is also written as the shared __Secure-
// cookie (Domain=.tenon.page) so sibling hosts (flows.tenon.page) accept it.
// Returns true when the response now carries the shared cookie (or the request
// already had it), i.e. a cross-host redirect cannot bounce back.
function migrateLegacySessionCookie(res, auth) {
  if (!auth) return false;
  if (auth.source === 'shared') return true;
  if (!SESSION_COOKIE_DOMAIN) return false;
  appendSetCookie(res, sessionCookieHeader(auth.sessionId, SESSION_SECRET, { domain: SESSION_COOKIE_DOMAIN }));
  return true;
}

function isCrossHostRedirect(target, req) {
  if (typeof target !== 'string' || !/^https:\/\//i.test(target)) return false;
  try {
    return new URL(target).hostname.toLowerCase() !== hostOnly(req.headers.host);
  } catch {
    return false;
  }
}

async function createSessionForUser(userId) {
  const sessionId = randomToken(32);
  const now = nowIso();
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS).toISOString();
  await store.createSession({
    idHash: hashSessionId(sessionId),
    userId,
    csrfToken: generateCsrfToken(),
    createdAt: now,
    expiresAt,
  });
  return sessionId;
}

function headMeta({ title, description, path, type = 'website', jsonLd = null }) {
  const canonical = `${SITE_URL}${path}`;
  const tags = [
    FAVICON_LINKS,
    `<title>${esc(title)}</title>`,
    `<meta name="description" content="${esc(description)}">`,
    `<link rel="canonical" href="${esc(canonical)}">`,
    `<meta property="og:title" content="${esc(title)}">`,
    `<meta property="og:description" content="${esc(description)}">`,
    `<meta property="og:url" content="${esc(canonical)}">`,
    `<meta property="og:type" content="${esc(type)}">`,
    `<meta property="og:site_name" content="Tenon">`,
    `<meta name="twitter:card" content="summary">`,
    `<meta name="robots" content="index,follow">`,
  ];
  if (jsonLd) {
    tags.push(`<script type="application/ld+json">${JSON.stringify(jsonLd).replace(/</g, '\\u003c')}</script>`);
  }
  return tags.join('\n');
}

function brandHeaderHtml(active = '') {
  return siteHeaderHtml({
    tabs: [
      { id: 'home', href: '/', label: 'Home' },
      { id: 'agents', href: '/agents.md', label: 'Agent docs' },
      { id: 'skill', href: '/skill.md', label: 'Skill' },
    ],
    active,
  });
}

function landingHeaderHtml(hosted = false) {
  const productsHtml = productSwitcherHtml(hosted);
  return `<header class="site-header">
  <a class="site-brand" href="/" aria-label="Tenon home"><img src="/logo.svg" alt="" width="240" height="64"></a>
  <nav class="site-tabs" aria-label="Primary">
    <a href="/agents.md">Agent docs</a>
    <a href="/skill.md">Agent skill</a>
    <a class="signin" href="/login">Sign in</a>
  </nav>
  ${productsHtml ? `<div class="header-actions">
    ${productsHtml}
  </div>` : ''}
</header>`;
}

function signupHeaderHtml(hosted = false) {
  const productsHtml = productSwitcherHtml(hosted);
  return `<header class="site-header">
  <a class="site-brand" href="/" aria-label="Tenon home"><img src="/logo.svg" alt="" width="240" height="64"></a>
  <nav class="site-tabs" aria-label="Primary">
    <a href="/login">Sign in</a>
  </nav>
  ${productsHtml ? `<div class="header-actions">
    ${productsHtml}
  </div>` : ''}
</header>`;
}

function renderLandingPage(hosted = false) {
  const description = SEO_DESCRIPTIONS.landing;
  const jsonLd = {
    '@context': 'https://schema.org',
    '@type': 'SoftwareApplication',
    name: 'Tenon',
    description,
    url: `${SITE_URL}/`,
    applicationCategory: 'BusinessApplication',
    operatingSystem: 'Web',
    offers: { '@type': 'Offer', price: 0, priceCurrency: 'USD' },
  };
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${headMeta({ title: 'Tenon — one queue for everything blocked on you', description, path: '/', jsonLd })}
<style>${PAGE_CSS}</style>
${ANALYTICS_HEAD_HTML}
</head>
<body class="landing-page">
${ANALYTICS_BODY_HTML}
<main class="landing-main">
  ${landingHeaderHtml(hosted)}

  <div class="hero">
    <div>
      <h1>One queue for everything blocked on you.</h1>
      <p class="lead">Your AI agents keep their work in Tenon. When one needs a decision, it files a single action item with the question, options, and a deadline — and you answer from one queue.</p>
      <div class="cta">
        <a class="btn" href="/signup">Sign in with Google</a>
        <a class="quiet" href="/agents.md">Read the agent docs</a>
      </div>
      <p class="micro">Free. Creates your workspace and an API key for your agent.</p>
      <p class="micro claim">Works with any agent, including Muse, OpenClaw, OpenHands, Antigravity, and Claude Code. Give your agent the skill.</p>
    </div>
    <div class="graphic">
      <img src="/tenon-loop.svg" alt="Three steps: agents work in Tenon; one action item needs you; you answer once and the task resumes." width="360" height="600">
    </div>
  </div>

  <section class="landing-section">
    <h2>How it works</h2>
    <p class="sub">Agents do the work. Tenon keeps the list. You get the part that actually needs a person.</p>
    <div class="three">
      <div class="card">
        <h3>Agents keep the plan</h3>
        <p>Goals, tasks, and sub-tasks live in Tenon, not in a chat you have to scroll. Every agent run is recorded.</p>
      </div>
      <div class="card">
        <h3>One block, one item</h3>
        <p>When a task needs a person, the agent files one action item: the question, up to four options, a recommendation, a deadline.</p>
      </div>
      <div class="card">
        <h3>You answer once</h3>
        <p>Pick an option, do the thing, or write a line. The task goes back to the agent with your answer attached.</p>
      </div>
    </div>
  </section>

  <section class="landing-section">
    <h2>What lands in your queue</h2>
    <p class="sub">Three kinds of item. Nothing else.</p>
    <div class="kinds">
      <div class="kind decision"><span class="tag">Decision</span><p>Pick one of up to four options, each with what happens if you choose it.</p></div>
      <div class="kind"><span class="tag">Action</span><p>Something only a person can do. You do it, then tap <strong>I did it</strong>.</p></div>
      <div class="kind"><span class="tag">Info</span><p>A question that needs an answer in a line or two.</p></div>
    </div>
  </section>

  <section class="landing-section">
    <div class="agent">
      <div>
        <h2>For your agent</h2>
        <p>The skill walks you through sign-in, a key, and the first run. Any agent works, including Muse, OpenClaw, OpenHands, Antigravity, Claude Code, Codex, and Cursor. No SDK, no plugin.</p>
      </div>
      <div>
        <a class="cmd" href="/skill.md"><span>GET</span> ${esc(SITE_URL)}/skill.md</a>
        <p class="agent-ref"><a href="/agents.md">Full field reference</a></p>
      </div>
    </div>
  </section>

  <div class="final">
    <h2>Stop chasing your agents in chat.</h2>
    <p>Sign in, create a key, hand it to your agent.</p>
    <a class="btn" href="/signup">Sign in with Google</a>
  </div>

  <footer>
    <a href="${REPO_URL}">GitHub</a>
    <a href="/privacy">Privacy</a>
    <a href="/terms">Terms</a>
    <a href="/support">Support</a>
    ${COOKIE_SETTINGS_LINK}
    ${SERVICE_FOOTER_LINKS}
    <a class="mobile-nav-link" href="/agents.md">Agent docs</a>
    <a class="mobile-nav-link" href="/skill.md">Agent skill</a>
  </footer>
</main>
${CONSENT_BANNER_HTML}
<script src="/assets/tenon-ui.js" defer></script>
</body>
</html>`;
}

function renderSignupPage(redirectTo = '/', { error = false, hosted = false } = {}) {
  const target = validateRedirectTo(redirectTo);
  const start = `/auth/google/start?redirect_to=${encodeURIComponent(target)}&entry=signup`;
  const errorHtml = error
    ? `<p class="signin-error" role="alert">Google sign-in didn't complete. Try again.</p>`
    : '';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${headMeta({ title: 'Create your workspace — Tenon', description: SEO_DESCRIPTIONS.signup, path: '/signup' })}
<style>${PAGE_CSS}</style>
${ANALYTICS_HEAD_HTML}
</head>
<body class="signup-page">
${ANALYTICS_BODY_HTML}
<main class="signup-main">
  ${signupHeaderHtml(hosted)}
  <div class="signup-card">
    <h1>Create your workspace.</h1>
    <p class="sub">Sign in with Google. We'll set up a workspace for you and show you how to connect your agent.</p>
    <ul class="promises">
      <li>
        <span class="tick" aria-hidden="true"><svg viewBox="0 0 10 10"><path d="M1.5 5.2 L4 7.6 L8.5 2.6" fill="none" stroke="#92400E" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg></span>
        <span><strong>A workspace of your own.</strong> Free, no card.</span>
      </li>
      <li>
        <span class="tick" aria-hidden="true"><svg viewBox="0 0 10 10"><path d="M1.5 5.2 L4 7.6 L8.5 2.6" fill="none" stroke="#92400E" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg></span>
        <span><strong>A key for your agent.</strong> Create it in one click, then hand it over.</span>
      </li>
      <li>
        <span class="tick" aria-hidden="true"><svg viewBox="0 0 10 10"><path d="M1.5 5.2 L4 7.6 L8.5 2.6" fill="none" stroke="#92400E" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg></span>
        <span><strong>One queue</strong> for decisions, actions, and questions.</span>
      </li>
    </ul>
    ${errorHtml}
    <a class="btn" data-google-start href="${esc(start)}">Continue with Google</a>
    <p class="fine">We use your Google name and email to name the workspace and sign you in. By continuing you agree to the <a href="/terms">Terms</a> and <a href="/privacy">Privacy Policy</a>.</p>
    <hr>
    <p class="alt">Already have an account? <a href="/login">Sign in</a></p>
    <p class="invite">Invited to a workspace? Sign in with the Google account that was invited and you'll join it instead.</p>
  </div>
  <footer>
    <a href="/privacy">Privacy</a>
    <a href="/terms">Terms</a>
    <a href="/support">Support</a>
    ${COOKIE_SETTINGS_LINK}
    ${SERVICE_FOOTER_LINKS}
  </footer>
</main>
${CONSENT_BANNER_HTML}
<script src="/assets/tenon-ui.js" defer></script>
</body>
</html>`;
}

function renderLoginPage(redirectTo = '/', { error = false, hosted = false } = {}) {
  const target = validateRedirectTo(redirectTo);
  const start = `/auth/google/start?redirect_to=${encodeURIComponent(target)}&entry=login`;
  const errorHtml = error
    ? `<p class="signin-error" role="alert">Google sign-in didn't complete. Try again.</p>`
    : '';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${headMeta({ title: 'Sign in — Tenon', description: SEO_DESCRIPTIONS.login, path: '/login' })}
<style>${PAGE_CSS}</style>
${ANALYTICS_HEAD_HTML}
</head>
<body class="signup-page">
${ANALYTICS_BODY_HTML}
<main class="signup-main">
  ${signupHeaderHtml(hosted)}
  <div class="signup-card">
    <h1>Sign in to Tenon</h1>
    <p class="sub">Open your workspace and your queue.</p>
    ${errorHtml}
    <a class="btn" data-google-start href="${esc(start)}">Sign in with Google</a>
    <p class="fine">By signing in, you agree to the <a href="/terms">Terms of Service</a> and <a href="/privacy">Privacy Policy</a>.</p>
    <hr>
    <p class="alt">New to Tenon? <a href="/signup">Create a workspace</a></p>
  </div>
  <footer>
    <a href="/privacy">Privacy</a>
    <a href="/terms">Terms</a>
    <a href="/support">Support</a>
    ${COOKIE_SETTINGS_LINK}
    ${SERVICE_FOOTER_LINKS}
  </footer>
</main>
${CONSENT_BANNER_HTML}
<script src="/assets/tenon-ui.js" defer></script>
</body>
</html>`;
}

function renderInlineMarkdown(text) {
  // Protect inline code spans first so their contents are never treated as
  // emphasis, links, or autolinks.
  const codeSpans = [];
  let s = String(text).replace(/`([^`]+)`/g, (match, code) => {
    codeSpans.push(code);
    return `\u0000CODE${codeSpans.length - 1}\u0000`;
  });
  s = esc(s);
  s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  // Markdown autolinks: <https://example.com/path>
  s = s.replace(/&lt;(https?:\/\/[^\s<>]+)&gt;/g, (match, url) => `<a href="${url}">${url}</a>`);
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (match, label, href) => {
    if (!/^(https?:\/\/|\/|mailto:)/.test(href)) return match;
    return `<a href="${href}">${label}</a>`;
  });
  s = s.replace(/\u0000CODE(\d+)\u0000/g, (match, i) => `<code>${esc(codeSpans[Number(i)])}</code>`);
  return s;
}

function splitTableRow(line) {
  let t = line.trim();
  if (t.startsWith('|')) t = t.slice(1);
  if (t.endsWith('|')) t = t.slice(0, -1);
  return t.split('|').map((cell) => cell.trim());
}

function isTableSeparator(line) {
  const t = line.trim();
  if (!t.includes('|') || !t.includes('-')) return false;
  const cells = splitTableRow(t);
  return cells.length > 0 && cells.every((cell) => /^:?-{3,}:?$/.test(cell));
}

function renderMarkdown(md) {
  const lines = md.replace(/\r\n/g, '\n').split('\n');
  const out = [];
  let para = [];
  let list = [];
  const flushPara = () => {
    if (para.length) {
      out.push(`<p>${renderInlineMarkdown(para.join(' '))}</p>`);
      para = [];
    }
  };
  const flushList = () => {
    if (list.length) {
      out.push(`<ul>${list.map((li) => `<li>${renderInlineMarkdown(li)}</li>`).join('')}</ul>`);
      list = [];
    }
  };
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const t = line.trim();
    if (!t) {
      flushPara();
      flushList();
      continue;
    }
    if (t.startsWith('```')) {
      flushPara();
      flushList();
      const code = [];
      i += 1;
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        code.push(lines[i]);
        i += 1;
      }
      out.push(`<pre><code>${esc(code.join('\n'))}</code></pre>`);
      continue;
    }
    if (t.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      flushPara();
      flushList();
      const header = splitTableRow(t);
      const rows = [];
      i += 2;
      while (i < lines.length) {
        const rowLine = lines[i].trim();
        if (!rowLine || !rowLine.includes('|') || rowLine.startsWith('```')) {
          i -= 1;
          break;
        }
        rows.push(splitTableRow(rowLine));
        i += 1;
      }
      const thead = `<thead><tr>${header.map((cell) => `<th>${renderInlineMarkdown(cell)}</th>`).join('')}</tr></thead>`;
      const tbody = rows.length
        ? `<tbody>${rows.map((row) => `<tr>${row.map((cell) => `<td>${renderInlineMarkdown(cell)}</td>`).join('')}</tr>`).join('')}</tbody>`
        : '';
      out.push(`<table>${thead}${tbody}</table>`);
      continue;
    }
    const h = /^(#{1,6})\s+(.*)$/.exec(t);
    if (h) {
      flushPara();
      flushList();
      const level = h[1].length;
      out.push(`<h${level}>${renderInlineMarkdown(h[2])}</h${level}>`);
      continue;
    }
    if (/^(-{3,}|\*{3,})$/.test(t)) {
      flushPara();
      flushList();
      out.push('<hr>');
      continue;
    }
    const li = /^[-*]\s+(.*)$/.exec(t);
    if (li) {
      flushPara();
      list.push(li[1]);
      continue;
    }
    flushList();
    para.push(t);
  }
  flushPara();
  flushList();
  return out.join('\n');
}

function renderPrivacyPage() {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${headMeta({ title: 'Privacy Policy — Tenon', description: SEO_DESCRIPTIONS.privacy, path: '/privacy' })}
<style>${PAGE_CSS}</style>
${ANALYTICS_HEAD_HTML}
</head>
<body>
${ANALYTICS_BODY_HTML}
<main class="privacy">
${brandHeaderHtml()}
${renderMarkdown(PRIVACY_MD)}
  <footer>
    <a href="/privacy">Privacy</a>
    <a href="/terms">Terms</a>
    <a href="/support">Support</a>
    ${COOKIE_SETTINGS_LINK}
    ${SERVICE_FOOTER_LINKS}
  </footer>
</main>
${CONSENT_BANNER_HTML}
</body>
</html>`;
}

function renderTermsPage() {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${headMeta({ title: 'Terms of Service — Tenon', description: SEO_DESCRIPTIONS.terms, path: '/terms' })}
<style>${PAGE_CSS}</style>
${ANALYTICS_HEAD_HTML}
</head>
<body>
${ANALYTICS_BODY_HTML}
<main class="privacy">
${brandHeaderHtml()}
${renderMarkdown(TERMS_MD)}
  <footer>
    <a href="/privacy">Privacy</a>
    <a href="/terms">Terms</a>
    <a href="/support">Support</a>
    ${COOKIE_SETTINGS_LINK}
    ${SERVICE_FOOTER_LINKS}
  </footer>
</main>
${CONSENT_BANNER_HTML}
</body>
</html>`;
}

function renderSupportPage() {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${headMeta({ title: 'Support — Tenon', description: SEO_DESCRIPTIONS.support, path: '/support' })}
<style>${PAGE_CSS}</style>
${ANALYTICS_HEAD_HTML}
</head>
<body>
${ANALYTICS_BODY_HTML}
<main class="privacy">
${brandHeaderHtml()}
${renderMarkdown(SUPPORT_MD)}
  <footer>
    <a href="/privacy">Privacy</a>
    <a href="/terms">Terms</a>
    <a href="/support">Support</a>
    ${COOKIE_SETTINGS_LINK}
    ${SERVICE_FOOTER_LINKS}
  </footer>
</main>
${CONSENT_BANNER_HTML}
</body>
</html>`;
}

function renderAgentsPage() {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${headMeta({ title: 'Agent onboarding — Tenon', description: SEO_DESCRIPTIONS.agents, path: '/agents.md' })}
<style>${PAGE_CSS}</style>
${ANALYTICS_HEAD_HTML}
</head>
<body>
${ANALYTICS_BODY_HTML}
<main class="privacy">
${brandHeaderHtml('agents')}
${renderMarkdown(AGENT_DOC_MD)}
  <footer>
    <a href="/privacy">Privacy</a>
    <a href="/terms">Terms</a>
    <a href="/support">Support</a>
    ${COOKIE_SETTINGS_LINK}
    ${SERVICE_FOOTER_LINKS}
  </footer>
</main>
${CONSENT_BANNER_HTML}
</body>
</html>`;
}

function renderMessagePage(title, message, { link = '/login', linkLabel = 'Sign in' } = {}) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${FAVICON_LINKS}
<title>${esc(title)} — Tenon</title>
<style>${PAGE_CSS}</style>
${ANALYTICS_HEAD_HTML}
</head>
<body>
${ANALYTICS_BODY_HTML}
<main>
  ${brandHeaderHtml()}
  <h1>${esc(title)}</h1>
  <div class="card"><p>${esc(message)}</p><p><a href="${esc(link)}">${esc(linkLabel)}</a></p></div>
  <footer>
    <a href="/privacy">Privacy</a>
    <a href="/terms">Terms</a>
    <a href="/support">Support</a>
    ${COOKIE_SETTINGS_LINK}
    ${SERVICE_FOOTER_LINKS}
  </footer>
</main>
${CONSENT_BANNER_HTML}
</body>
</html>`;
}

function renderSessionExpiredPage() {
  return renderMessagePage('Session expired', 'Your session expired. Sign in again to continue.', {
    link: '/login',
    linkLabel: 'Sign in again',
  });
}

function renderNotInvitedPage() {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${FAVICON_LINKS}
<title>Not invited — Tenon</title>
<style>${PAGE_CSS}</style>
${ANALYTICS_HEAD_HTML}
</head>
<body>
${ANALYTICS_BODY_HTML}
<main>
  ${brandHeaderHtml()}
  <h1>Not invited</h1>
  <div class="card"><p>This Google account is not invited to Tenon. Ask the workspace owner for an invite.</p></div>
  <footer>
    <a href="/privacy">Privacy</a>
    <a href="/terms">Terms</a>
    <a href="/support">Support</a>
    ${COOKIE_SETTINGS_LINK}
    ${SERVICE_FOOTER_LINKS}
  </footer>
</main>
${CONSENT_BANNER_HTML}
</body>
</html>`;
}

function personalWorkspaceIdentity(claims, email) {
  const local = String(email).split('@')[0] || '';
  const words = local.split(/[^a-zA-Z0-9]+/).filter(Boolean);
  const fallbackName = words.length
    ? words.map((w) => w[0].toUpperCase() + w.slice(1).toLowerCase()).join(' ')
    : 'Workspace';
  const rawName = claims && typeof claims.name === 'string' ? claims.name.trim() : '';
  const name = (rawName || fallbackName).slice(0, WORKSPACE_NAME_MAX);
  const base = local.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'workspace';
  const slugBase = base.slice(0, WORKSPACE_SLUG_MAX).replace(/-+$/g, '') || 'workspace';
  return { name, slugBase };
}

async function createPersonalWorkspace(user, email, claims) {
  const { name, slugBase } = personalWorkspaceIdentity(claims, email);
  const id = newId('ws');
  for (let n = 1; n <= 1000; n++) {
    const suffix = n === 1 ? '' : `-${n}`;
    const trimmed = slugBase.slice(0, Math.max(1, WORKSPACE_SLUG_MAX - suffix.length)).replace(/-+$/g, '');
    const slug = `${trimmed || 'workspace'}${suffix}`;
    try {
      const created = await store.createWorkspace({
        id,
        name,
        slug,
        createdBy: 'signup',
        ownerUserId: user.id,
        now: nowIso(),
      });
      return created.workspace;
    } catch (err) {
      if (err instanceof HttpError && err.status === 409 && err.code === 'slug_taken') continue;
      throw err;
    }
  }
  throw new HttpError(500, 'Could not allocate a workspace slug');
}

function hostedPageShell(title, bodyHtml, ctx, { refresh = false, active = '' } = {}) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${FAVICON_LINKS}
<title>${esc(title)} — Tenon</title>
<style>${PAGE_CSS}</style>
${ANALYTICS_HEAD_HTML}
</head>
<body>
${ANALYTICS_BODY_HTML}
<main>
  ${hostedNavHtml(ctx, active)}
  ${bodyHtml}
  <footer>
    <a href="/privacy">Privacy</a>
    <a href="/terms">Terms</a>
    <a href="/support">Support</a>
    ${COOKIE_SETTINGS_LINK}
    ${SERVICE_FOOTER_LINKS}
  </footer>
</main>
${CONSENT_BANNER_HTML}
${refresh ? REFRESH_SCRIPT : ''}
<script src="/assets/tenon-ui.js" defer></script>
</body>
</html>`;
}

function flowsShell(title, bodyHtml, ctx = {}, { wide = false, active = 'flows' } = {}) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${FAVICON_LINKS}
<title>${esc(title)} — Tenon</title>
<style>${PAGE_CSS}${FLOWS_CSS}</style>
${ANALYTICS_HEAD_HTML}
</head>
<body>
${ANALYTICS_BODY_HTML}
<main class="flows-main${wide ? ' wide' : ''}">
  ${ctx?.product === 'flows' ? flowsProductNavHtml(ctx, active) : hostedNavHtml(ctx, active)}
  ${bodyHtml}
  <footer>
    <a href="/privacy">Privacy</a>
    <a href="/terms">Terms</a>
    <a href="/support">Support</a>
    ${COOKIE_SETTINGS_LINK}
    ${SERVICE_FOOTER_LINKS}
  </footer>
</main>
${CONSENT_BANNER_HTML}
<script src="/assets/tenon-ui.js" defer></script>
<script src="/assets/flows-ui.js" defer></script>
<script src="/assets/flows-run.js" defer></script>
</body>
</html>`;
}

function publicFlowsHeaderHtml(signedIn) {
  return `<header class="site-header">
  <a class="site-brand" href="/" aria-label="Tenon home"><img src="/logo.svg" alt="" width="240" height="64"></a>
  <nav class="site-tabs" aria-label="Primary">
    <a href="/">Home</a>
    <a href="/agents.md">Agent docs</a>
    <a href="/skill.md">Skill</a>
  </nav>
  <div class="header-actions">${signedIn ? '<a class="flows-btn" href="/">Open Tenon</a>' : '<a class="flows-btn" href="/login">Sign in</a>'}</div>
</header>`;
}

function flowsPublicFooterHtml() {
  return `<footer class="flows-public-footer">
  <a href="/privacy">Privacy</a>
  <a href="/terms">Terms</a>
  <a href="/support">Support</a>
</footer>`;
}

function flowsPublicShell(title, bodyHtml, { signedIn = false } = {}) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${FAVICON_LINKS}
<title>${esc(title)} — Tenon</title>
<meta name="robots" content="index,follow">
<style>${PUBLIC_FLOWS_CSS}</style>
${ANALYTICS_HEAD_HTML}
</head>
<body>
${ANALYTICS_BODY_HTML}
${publicFlowsHeaderHtml(signedIn)}
<main class="flows-main">
  ${bodyHtml}
</main>
${flowsPublicFooterHtml()}
${CONSENT_BANNER_HTML}
<script src="/assets/tenon-ui.js" defer></script>
<script src="/assets/flows-public.js" defer></script>
</body>
</html>`;
}

// Import dialog data for a signed-in visitor: workspaces they own/administer + goals.
async function publicImportWorkspaces(auth) {
  let memberships = [];
  try { memberships = await store.listUserWorkspaces(auth.user.id); } catch { memberships = []; }
  const allowed = (memberships || []).filter((m) => ['owner', 'admin'].includes(String(m.role || '').toLowerCase()));
  const out = [];
  for (const m of allowed) {
    let goals = [];
    try {
      const w = store.forWorkspace(m.workspace.id);
      goals = (await w.listGoals()).filter((g) => !g.locked && g.kind !== 'mode' && !g.is_misc);
    } catch { goals = []; }
    out.push({
      id: m.workspace.id,
      name: m.workspace.name,
      slug: m.workspace.slug,
      goalsUrl: `/w/${encodeURIComponent(m.workspace.slug || m.workspace.id)}/`,
      goals: goals.map((g) => ({ id: g.id, title: g.title })),
    });
  }
  return out;
}

async function publicFlowSource(id) {
  if (!id) return null;
  if (typeof store.getPublicFlowById !== 'function') return null;
  const source = await store.getPublicFlowById(id);
  if (!source || !source.flow || !source.flow.is_public || source.flow.archived_at) return null;
  return source;
}

async function handlePublicFlowApi(req, res, id, method) {
  if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
  const source = await publicFlowSource(id);
  if (!source) {
    sendJson(res, 404, { error: 'Flow not found', code: 'not_found' });
    return;
  }
  const ws = store.forWorkspace(source.flow.workspace_id);
  const stepMetadata = typeof ws.getFlowStepMetadata === 'function'
    ? await ws.getFlowStepMetadata(source.flow.id)
    : {};
  const payload = publicFlowPayload({
    flow: source.flow,
    workspaceName: source.workspace?.name ?? null,
    stepMetadata,
  });
  // Public read payload exactly as spec §3 lists it (no { flow } mirror key).
  // No CORS wildcard header is set.
  const body = JSON.stringify(payload, null, 2);
  const headers = {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'public, max-age=60',
    'content-length': Buffer.byteLength(body),
  };
  res.writeHead(200, headers);
  res.end(method === 'HEAD' ? undefined : body);
}

async function handlePublicFlowPage(req, res, id, method) {
  if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
  let auth = null;
  try { auth = await loadSessionAuth(req); } catch { auth = null; }
  const signedIn = Boolean(auth);
  const source = await publicFlowSource(id);
  if (!source) {
    // 404 per design §3: no workspace or flow details leaked.
    const body = `<div class="flows-public"><header class="flows-public-head"><div class="flows-public-headmain">
      <h1>This flow isn't public.</h1>
      <p class="flows-public-desc">It may have been made private or removed.</p>
      <p class="flows-public-meta"><a href="/">Open Tenon</a></p>
    </div></header></div>`;
    const html = flowsPublicShell("This flow isn't public", body, { signedIn });
    res.writeHead(404, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'content-length': Buffer.byteLength(html),
    });
    res.end(method === 'HEAD' ? undefined : html);
    return;
  }
  const ws = store.forWorkspace(source.flow.workspace_id);
  const stepMetadata = typeof ws.getFlowStepMetadata === 'function'
    ? await ws.getFlowStepMetadata(source.flow.id)
    : {};
  const payload = publicFlowPayload({
    flow: source.flow,
    workspaceName: source.workspace?.name ?? null,
    stepMetadata,
  });
  const loginUrl = `/login?redirect_to=${encodeURIComponent(`/public/flows/${encodeURIComponent(id)}?import=1`)}`;
  let body = renderPublicFlowBody({ flow: payload, signedIn, loginUrl });
  if (signedIn) {
    const workspaces = await publicImportWorkspaces(auth);
    body += renderImportDialogHtml({
      name: payload.name || 'flow',
      publicFlowId: payload.id || id,
      csrf: auth.session?.csrf_token || '',
      importUrl: `/public/flows/${encodeURIComponent(id)}/import`,
      workspaces,
    });
  }
  const html = flowsPublicShell(payload.name || 'Flow', body, { signedIn });
  const headers = {
    'content-type': 'text/html; charset=utf-8',
    // The anonymous page is public and cacheable (spec §3). The signed-in variant
    // embeds the session CSRF token and the visitor's workspace/goal names, so it
    // must never sit in a shared cache.
    'cache-control': signedIn ? 'private, no-store' : 'public, max-age=60',
    'content-length': Buffer.byteLength(html),
  };
  res.writeHead(200, headers);
  res.end(method === 'HEAD' ? undefined : html);
}

// POST /public/flows/:id/import — session + CSRF + Idempotency-Key. The public page's
// Import dialog posts here (the browser cannot call the bearer-only /api/flows/import).
async function handlePublicFlowImport(req, res, id) {
  // Only POST: reject other methods before any same-origin/session/body/CSRF work
  // (both the hosted and auth-off routers dispatch this path without a method check).
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    sendJson(res, 405, { error: 'method_not_allowed', code: 'method_not_allowed' });
    return;
  }
  checkSameOrigin(req);
  const auth = await loadSessionAuth(req);
  if (!auth) {
    sendJson(res, 401, { error: 'Sign in required', code: 'unauthenticated' });
    return;
  }
  let body;
  try {
    body = await readBody(req);
    if (typeof body === 'string') body = JSON.parse(body);
  } catch (err) {
    sendJson(res, 400, { error: 'Invalid JSON body', code: 'invalid_json' });
    return;
  }
  const csrfHeader = req.headers['x-csrf-token'] || req.headers['x-csrf'];
  const provided = (typeof csrfHeader === 'string' && csrfHeader) || (body && body._csrf) || '';
  if (!csrfMatches(auth.session.csrf_token, provided)) {
    sendJson(res, 403, { error: 'Invalid CSRF token', code: 'csrf' });
    return;
  }
  const idempotencyKey = String(req.headers['idempotency-key'] || '').trim();
  if (!idempotencyKey) {
    sendJson(res, 400, { error: 'Idempotency-Key header is required', code: 'idempotency_key_required' });
    return;
  }
  const requested = body && typeof body === 'object' ? String(body.workspace_id || '') : '';
  let memberships = [];
  try { memberships = await store.listUserWorkspaces(auth.user.id); } catch { memberships = []; }
  const target = (memberships || []).find((m) => m.workspace.id === requested || m.workspace.slug === requested);
  if (!target) {
    sendJson(res, 404, { error: 'Workspace not found', code: 'not_found' });
    return;
  }
  const role = String(target.role || '').toLowerCase();
  if (!['owner', 'admin'].includes(role)) {
    sendJson(res, 403, { error: 'Only workspace owners or admins can import flows', code: 'forbidden' });
    return;
  }
  const ws = store.forWorkspace(target.workspace.id);
  try {
    const result = await handleImportFlow(ws, {
      public_flow_id: id,
      workspace_id: target.workspace.id,
      goal_id: body ? body.goal_id : undefined,
    }, {
      workspace: target.workspace,
      callerRole: role,
      importer: auth.user.email || auth.user.id,
      store,
      idempotencyKey,
    });
    const flowId = result?.payload?.flow?.id;
    const flowUrl = AUTH_ON
      ? `/w/${encodeURIComponent(target.workspace.slug || target.workspace.id)}/flows/${encodeURIComponent(flowId)}?flash=imported`
      : `/flows/${encodeURIComponent(flowId)}?flash=imported`;
    sendJson(res, result?.status || 201, { ok: true, flow_id: flowId, flow_url: flowUrl });
  } catch (err) {
    if (err instanceof HttpError) {
      sendJson(res, err.status, { error: err.message, code: err.code || 'error' });
      return;
    }
    throw err;
  }
}

// Public page script: Import dialog open/close, workspace -> goals, POST + redirect.
const PUBLIC_FLOWS_JS = `(function () {
  'use strict';
  var dialog = document.querySelector('[data-import-dialog]');
  var openBtn = document.querySelector('[data-open-import]');
  if (!dialog) return;
  var wsSel = dialog.querySelector('[data-import-workspace]');
  var goalSel = dialog.querySelector('[data-import-goal]');
  var goalHelp = dialog.querySelector('[data-import-goal-help]');
  var openGoals = dialog.querySelector('[data-import-open-goals]');
  var errEl = dialog.querySelector('[data-import-error]');
  var confirmBtn = dialog.querySelector('[data-import-confirm]');
  var cancelBtn = dialog.querySelector('[data-import-cancel]');
  var idemKey = null;
  function makeKey() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') return window.crypto.randomUUID();
    return 'imp-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 12);
  }
  function fillGoals() {
    if (!wsSel || !goalSel) return;
    var opt = wsSel.options[wsSel.selectedIndex];
    var goals = [];
    try { goals = JSON.parse(opt ? opt.getAttribute('data-goals') || '[]' : '[]'); } catch (e) { goals = []; }
    var html = '<option value="">Choose a goal…</option>';
    for (var i = 0; i < goals.length; i++) {
      html += '<option value="' + String(goals[i].id).replace(/"/g, '&quot;') + '">' + String(goals[i].title || '').replace(/</g, '&lt;') + '</option>';
    }
    goalSel.innerHTML = html;
    goalSel.value = '';
    goalSel.hidden = goals.length === 0;
    if (goalHelp) goalHelp.textContent = goals.length ? 'The imported flow is saved under this goal.' : 'Create a goal first to import this flow.';
    if (openGoals) {
      openGoals.hidden = goals.length > 0;
      if (opt && opt.getAttribute('data-goals-url')) openGoals.setAttribute('href', opt.getAttribute('data-goals-url'));
    }
    if (confirmBtn) confirmBtn.disabled = true;
  }
  function openDialog() {
    if (!errEl) { /* noop */ }
    if (errEl) errEl.hidden = true;
    idemKey = makeKey();
    dialog.hidden = false;
    fillGoals();
    if (confirmBtn) { confirmBtn.disabled = true; confirmBtn.textContent = 'Import flow'; }
    if (wsSel) { try { wsSel.focus(); } catch (e) {} }
  }
  function closeDialog() {
    dialog.hidden = true;
    if (openBtn) { try { openBtn.focus(); } catch (e) {} }
  }
  if (openBtn) openBtn.addEventListener('click', openDialog);
  if (cancelBtn) cancelBtn.addEventListener('click', closeDialog);
  if (wsSel) wsSel.addEventListener('change', fillGoals);
  if (goalSel) goalSel.addEventListener('change', function () {
    if (confirmBtn) confirmBtn.disabled = !goalSel.value;
  });
  dialog.addEventListener('click', function (ev) { if (ev.target === dialog) closeDialog(); });
  document.addEventListener('keydown', function (ev) {
    if (ev.key === 'Escape' && !dialog.hidden) closeDialog();
  });
  if (confirmBtn) confirmBtn.addEventListener('click', function () {
    if (!goalSel || !goalSel.value || !wsSel) return;
    if (errEl) errEl.hidden = true;
    confirmBtn.disabled = true;
    confirmBtn.textContent = 'Importing…';
    var payload = {
      _csrf: dialog.getAttribute('data-csrf') || '',
      workspace_id: wsSel.value,
      goal_id: goalSel.value,
    };
    fetch(dialog.getAttribute('data-import-url'), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-csrf-token': dialog.getAttribute('data-csrf') || '',
        'Idempotency-Key': idemKey,
      },
      credentials: 'same-origin',
      body: JSON.stringify(payload),
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) { return { ok: res.ok, data: data }; });
    }).then(function (result) {
      if (!result.ok || !result.data.flow_url) throw new Error('import failed');
      window.location.href = result.data.flow_url;
    }).catch(function () {
      if (errEl) errEl.hidden = false;
      confirmBtn.disabled = false;
      confirmBtn.textContent = 'Import flow';
    });
  });
  if (window.location && /(?:\\?|&)import=1(?:&|$)/.test(window.location.search || '') && openBtn) openDialog();
})();
`;

const flowsListCache = new Map();

function flowsCacheKey(ws) {
  return ws?.workspaceId || ws?.id || 'default';
}

async function renderFlowsListPage(ws, url, ctx = {}) {
  const adapter = flowsAdapter(ws);
  const state = url.searchParams.get('state');
  const cacheKey = flowsCacheKey(ws);
  let flows = [];
  let error = state === 'error';
  if (state === 'loading') {
    flows = [];
  } else if (error) {
    // Refresh failure keeps already-loaded rows (PRD §4 list error state).
    flows = flowsListCache.get(cacheKey) || [];
  } else {
    try {
      flows = await adapter.listFlows();
      flowsListCache.set(cacheKey, flows);
    } catch (err) {
      error = true;
      flows = flowsListCache.get(cacheKey) || [];
    }
  }
  const createError = url.searchParams.get('flash') === 'create_error';
  const body = renderFlowsListBody({
    ctx,
    flows,
    error,
    loading: state === 'loading',
    createError,
  });
  return flowsShell('Flows', body, ctx);
}

async function renderNewFlowPage(ws, url, ctx = {}, opts = {}) {
  const goals = await ws.listGoals();
  const { agents } = await flowsAgentsFor(ws);
  const body = renderNewFlowBody({
    ctx,
    goals,
    agents,
    values: opts.values || {},
    errors: opts.errors || {},
  });
  return flowsShell('New flow', body, ctx);
}

function workspaceTimezone(ctx = {}) {
  const w = ctx.workspace || {};
  return w.timezone || w.time_zone || 'UTC';
}

async function renderFlowEditorPage(ws, id, url, ctx = {}, opts = {}) {
  const adapter = flowsAdapter(ws);
  let flow = null;
  try {
    flow = await adapter.getFlow(id);
  } catch (err) {
    const base = ctx.base || '';
    const body = `<div class="flows-head"><div><a class="flows-back" href="${esc(base)}/flows">← Flows</a>
      <h1>Couldn't load this flow.</h1></div></div>
      <div class="flows-banner err" role="alert">Couldn't load this flow. <a href="${esc(base)}/flows/${encodeURIComponent(id)}">Retry</a> · <a href="${esc(base)}/flows">Back to Flows</a></div>`;
    return flowsShell("Couldn't load this flow", body, ctx, { wide: true });
  }
  if (!flow || flow.archived_at) return null;
  let agents = [];
  let crewFallback = false;
  let crewError = false;
  try {
    ({ agents, crewFallback } = await flowsAgentsFor(ws));
  } catch (err) {
    crewError = true;
  }
  const def = flow.definition || flow.definition_json || { steps: [] };
  const hasSavedDefinition = Number(flow.version) > 1 || (Array.isArray(def.steps) && def.steps.length > 0);
  const savedAt = hasSavedDefinition ? (flow.updated_at || null) : null;
  const paletteLoading = url.searchParams.get('palette') === 'loading' || url.searchParams.get('state') === 'loading';
  const scheduleFlash = opts.scheduleFlash
    || (url.searchParams.get('flash') === 'schedule_saved' ? 'Schedule request saved.' : '');
  const role = ctx.hosted ? String(ctx.member?.role || '').toLowerCase() : 'owner';
  const canPublish = role === 'owner' || role === 'admin';
  const body = renderFlowEditorBody({
    ctx,
    flow,
    agents,
    crewFallback,
    crewError,
    savedAt,
    paletteLoading,
    defaultTimezone: workspaceTimezone(ctx),
    scheduleValues: opts.scheduleValues || null,
    scheduleErrors: opts.scheduleErrors || {},
    scheduleFlash,
    canPublish,
    publicUrl: `${SITE_URL}/public/flows/${encodeURIComponent(id)}`,
    imported: url.searchParams.get('flash') === 'imported',
  });
  return flowsShell(flow.name || 'Flow', body, ctx, { wide: true });
}

async function renderFlowRunsPage(ws, id, url, ctx = {}) {
  const adapter = flowsAdapter(ws);
  const flow = await adapter.getFlow(id);
  if (!flow || flow.archived_at) return null;
  const state = url.searchParams.get('state');
  const loading = state === 'loading';
  const error = state === 'error';
  let executions = [];
  let nextCursor = null;
  if (!loading && !error) {
    try {
      const page = await adapter.listExecutions(id, {
        limit: 30,
        cursor: url.searchParams.get('cursor') || null,
      });
      executions = page.executions || [];
      nextCursor = page.next_cursor || null;
    } catch (err) {
      if (err instanceof HttpError && err.status === 404) return null;
      executions = [];
    }
  }
  const body = renderFlowRunsBody({ ctx, flow, executions, nextCursor, loading, error });
  return flowsShell(`${flow.name || 'Flow'} — Runs`, body, ctx, { wide: true, active: 'runs' });
}

async function renderRunDetailPage(ws, id, executionId, url, ctx = {}) {
  const adapter = flowsAdapter(ws);
  const flow = await adapter.getFlow(id);
  if (!flow || flow.archived_at) return null;
  let detail = null;
  try {
    detail = await adapter.getExecution(id, executionId);
  } catch (err) {
    if (err instanceof HttpError && err.status === 404) return null;
    throw err;
  }
  if (!detail || !detail.execution) return null;
  const body = renderRunDetailBody({ ctx, flow, detail });
  return flowsShell(`${flow.name || 'Flow'} — Run`, body, ctx, { wide: true, active: 'runs' });
}

async function renderAllFlowRunsPage(ws, url, ctx = {}) {
  const adapter = flowsAdapter(ws);
  const flows = await adapter.listFlows();
  const rows = [];
  for (const flow of flows) {
    try {
      const page = await adapter.listExecutions(flow.id, { limit: 10 });
      for (const ex of page.executions || []) rows.push({ flow, ex });
    } catch (err) { /* skip a flow that fails to list */ }
  }
  rows.sort((a, b) => String(b.ex.received_at || '').localeCompare(String(a.ex.received_at || '')));
  const base = ctx.base || '';
  const body = `<div class="flows-editor-header">
    <a class="flows-back" href="${esc(base)}/flows">← Flows</a>
    <strong class="flows-row-name">Runs</strong>
    <div class="flows-tabs" role="tablist" aria-label="Flows views">
      <a class="flows-tab" href="${esc(base)}/flows">Flows</a>
      <a class="flows-tab" href="${esc(base)}/flows/runs" aria-current="page">Runs</a>
    </div>
  </div>
  <div class="flows-head"><div><h1>Runs</h1><div class="flows-sub">Reported by your agents across every flow. Tenon did not run these.</div></div></div>
  ${rows.length ? `<table class="flows-runs-table"><thead><tr><th scope="col">Flow</th><th scope="col">Started</th><th scope="col">Trigger</th><th scope="col">Status</th><th scope="col">Steps</th><th scope="col">Reported by</th></tr></thead><tbody>${rows.slice(0, 100).map(({ flow, ex }) => {
    const href = `${base}/flows/${encodeURIComponent(flow.id)}/runs/${encodeURIComponent(ex.id)}`;
    return `<tr><td><a href="${esc(href)}">${esc(flow.name || flow.id)}</a></td><td>${esc(fmtShort(ex.started_at))}</td><td>${esc(ex.trigger || '—')}</td><td>${esc(ex.state || ex.status || 'reported')}</td><td>${esc(String(ex.steps_done ?? 0))}/${esc(String(ex.steps_total ?? 0))}</td><td>${esc(ex.reported_by || '—')}</td></tr>`;
  }).join('')}</tbody></table>` : '<div class="flows-empty"><strong>No runs reported yet.</strong>Ask your agent to run a flow or register a schedule.</div>'}`;
  return flowsShell('Runs', body, ctx, { wide: true, active: 'runs' });
}

async function renderChooserPage(auth) {
  const memberships = await store.listUserWorkspaces(auth.user.id);
  const items = memberships.map((m) => `<li class="chooser-row">
    <a class="chooser-link" href="/w/${encodeURIComponent(m.workspace.slug)}/">
      <span class="chooser-name">${esc(m.workspace.name)}</span>
      <span class="meta">${esc(m.workspace.slug)} · ${esc(m.role)}</span>
    </a>
  </li>`).join('');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${FAVICON_LINKS}
<title>Workspaces — Tenon</title>
<style>${PAGE_CSS}</style>
${ANALYTICS_HEAD_HTML}
</head>
<body>
${ANALYTICS_BODY_HTML}
<main>
  ${brandHeaderHtml()}
  <h1>Your workspaces</h1>
  <div class="sub">Signed in as ${esc(auth.user.email || '')}</div>
  <div class="card"><ul class="chooser-list">${items}</ul></div>
  <form method="post" action="/logout" style="margin-top:16px">
    ${hiddenCsrf({ csrf: auth.session.csrf_token })}
    <button type="submit" class="btn small">Sign out</button>
  </form>
  <footer>
    <a href="/privacy">Privacy</a>
    <a href="/terms">Terms</a>
    <a href="/support">Support</a>
    ${COOKIE_SETTINGS_LINK}
    ${SERVICE_FOOTER_LINKS}
  </footer>
</main>
${CONSENT_BANNER_HTML}
</body>
</html>`;
}

async function renderSettingsPage(workspace, ctx, { error = null, values = null, pullForward = null, confirm = null, flash = '', runs = [] } = {}) {
  const errBanner = error ? `<div class="banner err">${esc(error)}</div>` : '';
  const pf = pullForward || await loadPullForwardState(store.forWorkspace(workspace.id), ctx);
  const spacesSettingsHref = `/auth/spaces?redirect_to=${encodeURIComponent(`/w/${workspace.slug}/settings`)}`;
  const workspaceCard = ctx.hosted
    ? `<div class="card">
      <p class="meta" style="margin:0 0 8px">Workspace name and slug are managed in Spaces.</p>
      <a class="btn" href="${esc(spacesSettingsHref)}">Workspace settings in Spaces</a>
    </div>`
    : `<div class="card"><div class="meta">Local workspace ${esc(workspace.name)} · ${esc(workspace.slug)}</div></div>`;
  const runRows = runs.map((run) => {
    const delivery = [];
    if (run.delivered_mail_at) delivery.push('mail');
    if (run.delivered_chat_at) delivery.push('chat');
    const labels = [];
    if (run.first_report) labels.push('first report');
    if (run.quiet) labels.push('quiet');
    if (run.fallback) labels.push('fallback');
    if (run.force) labels.push('forced');
    return `<tr>
      <td>${esc(run.period_start)} → ${esc(run.period_end)}</td>
      <td>${esc(run.status)}${labels.length ? ` (${esc(labels.join(', '))})` : ''}</td>
      <td>${delivery.length ? esc(delivery.join(', ')) : '—'}</td>
      <td>${run.error ? esc(run.error) : '—'}</td>
      <td><a href="/reports/${encodeURIComponent(run.id)}">Open</a></td>
    </tr>`;
  }).join('');
  const runsCard = `<div class="card">
    <h2>Work log reports</h2>
    ${runs.length
      ? `<div class="table-wrap"><table class="task-table">
          <thead><tr><th>Period</th><th>Status</th><th>Delivered</th><th>Error</th><th></th></tr></thead>
          <tbody>${runRows}</tbody>
        </table></div>`
      : `<div class="empty"><a class="settings-empty-link" href="${ctx.base}/settings/reports">No reports yet — set up a schedule</a></div>`}
  </div>`;
  return hostedPageShell('Workspace settings', `
    <h1>Workspace settings</h1>
    <div class="sub">Workspace ${esc(workspace.name)} · ${esc(workspace.slug)}</div>
    ${errBanner}
    ${flash}
    ${workspaceCard}
    ${renderPullForwardSettingsCard(pf, ctx, confirm)}
    <a class="card settings-reports-card" href="${ctx.base}/settings/reports" data-reports-card>
      <span class="settings-reports-copy">
        <span class="goal-title">Reports / Work log</span>
        <span class="meta">Periodic work log report: schedule, delivery channels, goal scope, and preview.</span>
      </span>
      <span class="btn settings-reports-cta">Open reports settings <span class="chevron" aria-hidden="true">›</span></span>
    </a>
    ${runsCard}
  `, ctx, { active: 'settings' });
}

async function renderKeysPage(workspace, ctx, { createdKey = null, prefillLabel = '' } = {}) {
  const keys = await store.listApiKeys(workspace.id);
  const createdBanner = createdKey
    ? `<div class="card" style="border:2px solid #2e7d32">
        <strong>New API key (shown once — copy it now):</strong>
        <pre style="white-space:pre-wrap;word-break:break-all">${esc(createdKey)}</pre>
      </div>`
    : '';
  const rows = keys.map((k) => {
    const active = !k.revoked_at;
    const canRevoke = ctx.isOwner || k.created_by === ctx.user.email || k.created_by === ctx.user.id;
    const keyScopes = parseKeyScopes(k.scopes);
    const scopeLabel = keyScopes === null ? 'Full access' : (keyScopes.length ? keyScopes.join(', ') : 'None');
    return `<tr>
      <td><code>${esc(k.prefix || '')}</code></td>
      <td>${esc(k.label || '')}</td>
      <td>${esc(scopeLabel)}</td>
      <td>${esc(k.created_by || '')}</td>
      <td>${esc(fmtTime(k.created_at))}</td>
      <td>${esc(fmtTime(k.last_used_at))}</td>
      <td>${active ? 'active' : `revoked ${esc(fmtTime(k.revoked_at))}`}</td>
      <td>${active && canRevoke ? `<form method="post" action="${ctx.base}/settings/keys/${encodeURIComponent(k.id)}/revoke" style="display:inline">
        ${hiddenCsrf(ctx)}
        <button type="submit" class="btn small danger">Revoke</button>
      </form>` : ''}</td>
    </tr>`;
  }).join('');
  const table = keys.length
    ? `<div class="table-wrap"><table class="task-table">
        <thead><tr><th>Prefix</th><th>Label</th><th>Scopes</th><th>Created by</th><th>Created</th><th>Last used</th><th>Status</th><th></th></tr></thead>
        <tbody>${rows}</tbody>
      </table></div>`
    : `<div class="empty">${SPACES_MEMBERS_ON ? 'No legacy API keys yet.' : 'No API keys yet.'}</div>`;

  // Keys M0: with Spaces as the single minter, this page is a read-only
  // "Legacy keys" list with a link to the Spaces keys page; the mint form is
  // removed and revoke for legacy keys stays. Flag off (rollback/self-host)
  // keeps the old mint form below.
  if (SPACES_MEMBERS_ON) {
    const spacesKeysHref = `${SPACES_URL}/w/${encodeURIComponent(workspace.slug)}/keys`;
    return hostedPageShell('Legacy keys', `
      <h1>Legacy keys</h1>
      <div class="sub">Workspace ${esc(workspace.name)} · keys created here before workspace keys moved to Spaces. They keep working until revoked.</div>
      <div class="banner" role="status"><strong>Legacy keys.</strong> New workspace keys are created in Spaces and work in tenon and Crew. <a href="${esc(spacesKeysHref)}">Open workspace keys in Spaces</a>.</div>
      ${table}
    `, ctx, { active: 'settings' });
  }

  return hostedPageShell('API keys', `
    <h1>API keys</h1>
    <div class="sub">Workspace ${esc(workspace.name)} · agents use <code>Authorization: Bearer &lt;key&gt;</code> · writes are attributed to <code>key:&lt;prefix&gt;</code>; the label is metadata · give them the onboarding doc: <a href="/agents.md">/agents.md</a></div>
    ${createdBanner}
    <div class="card">
      <form method="post" action="${ctx.base}/settings/keys" style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
        ${hiddenCsrf(ctx)}
        <input type="text" name="label" required maxlength="100" placeholder="Key label (e.g. chief-of-staff)" value="${esc(prefillLabel)}"${prefillLabel ? ' autofocus' : ''}>
        <label class="meta"><input type="checkbox" name="scope_flows_read" value="1"> flows:read</label>
        <label class="meta"><input type="checkbox" name="scope_flows_write" value="1"> flows:write</label>
        <button type="submit" class="btn primary">Create key</button>
      </form>
      <p class="meta">Leave both unchecked for full access (existing keys keep full access). Pick flows:read to read flows and runs; flows:write to create/edit flows, register schedules and report executions.</p>
    </div>
    ${table}
  `, ctx, { active: 'settings' });
}

async function renderMembersPage(workspace, ctx) {
  const members = await store.listMembers(workspace.id);
  const rows = [];
  for (const m of members) {
    const user = await store.getUser(m.user_id);
    const email = user?.email || m.user_id;
    const roleSelect = `<form method="post" action="${ctx.base}/settings/members/${encodeURIComponent(m.user_id)}/role" style="display:flex;gap:6px;align-items:center">
      ${hiddenCsrf(ctx)}
      <select name="role">
        <option value="member"${m.role === 'member' ? ' selected' : ''}>member</option>
        <option value="owner"${m.role === 'owner' ? ' selected' : ''}>owner</option>
      </select>
      <button type="submit" class="btn small">Set role</button>
    </form>`;
    const removeForm = `<form method="post" action="${ctx.base}/settings/members/${encodeURIComponent(m.user_id)}/remove" style="display:inline">
      ${hiddenCsrf(ctx)}
      <button type="submit" class="btn small danger">Remove</button>
    </form>`;
    rows.push(`<tr>
      <td>${esc(email)}</td>
      <td>${esc(user?.name || '')}</td>
      <td>${roleSelect}</td>
      <td>${removeForm}</td>
    </tr>`);
  }
  return hostedPageShell('Members', `
    <h1>Members</h1>
    <div class="sub">Workspace ${esc(workspace.name)}</div>
    <div class="table-wrap"><table class="task-table">
      <thead><tr><th>Email</th><th>Name</th><th>Role</th><th></th></tr></thead>
      <tbody>${rows.join('')}</tbody>
    </table></div>
  `, ctx, { active: 'settings' });
}

async function renderInvitesPage(workspace, ctx) {
  const invites = await store.listInvites(workspace.id);
  const now = nowIso();
  const isPending = (inv) => !inv.accepted_at && !inv.revoked_at && !inviteIsExpired(inv, now);
  const inviteLink = `${SITE_URL}/`;
  const mailtoEncode = (value) => encodeURIComponent(value).replaceAll("'", '%27');
  const inviteShareHtml = (inv) => {
    const email = String(inv.email || '').trim();
    const subject = "You're invited to Tenon";
    const body = `You're invited to Tenon. Open ${inviteLink} and sign in with this Google account.`;
    const mailto = `mailto:${email}?subject=${mailtoEncode(subject)}&body=${mailtoEncode(body)}`;
    return `<div class="invite-share">
      <p>${ctx.inviteEmailEnabled
        ? `<strong>We emailed the invitee a sign-in link.</strong> You can still share this link with ${esc(email)}:`
        : `<strong>No email is sent automatically.</strong> Share this link with ${esc(email)}:`} <a class="invite-link" href="${esc(inviteLink)}">${esc(inviteLink)}</a></p>
      <p><a class="btn small" href="${esc(mailto)}" aria-label="Open an email draft to ${esc(email)}">Email invite</a> Ask them to sign in with this Google account.</p>
    </div>`;
  };
  const rows = invites.map((inv) => {
    const accepted = Boolean(inv.accepted_at);
    const revoked = Boolean(inv.revoked_at);
    const expired = !accepted && !revoked && inviteIsExpired(inv, now);
    const pending = !accepted && !revoked && !expired;
    const status = accepted ? 'accepted' : revoked ? 'revoked' : expired ? 'expired' : 'pending';
    return `<tr>
      <td>${esc(inv.email || '')}</td>
      <td>${esc(inv.role || '')}</td>
      <td>${esc(status)}</td>
      <td>${esc(inv.invited_by || '')}</td>
      <td>${esc(fmtTime(inv.created_at))}</td>
      <td>${inv.expires_at ? esc(fmtTime(inv.expires_at)) : '—'}</td>
      <td>${pending ? `<form method="post" action="${ctx.base}/invites/${encodeURIComponent(inv.id)}/revoke" style="display:inline">
        ${hiddenCsrf(ctx)}
        <button type="submit" class="btn small danger">Revoke</button>
      </form>` : ''}</td>
    </tr>${pending ? `<tr class="invite-share-row"><td colspan="7">${inviteShareHtml(inv)}</td></tr>` : ''}`;
  }).join('');
  const createdId = ctx.createdInviteId || null;
  const createdInvite = createdId ? invites.find((inv) => inv.id === createdId) : null;
  const createdBanner = createdInvite && isPending(createdInvite)
    ? `<div class="card invite-created" role="status">
        <strong>Invite created for ${esc(createdInvite.email || '')}.</strong>
        ${inviteShareHtml(createdInvite)}
      </div>`
    : '';
  const table = invites.length
    ? `<div class="table-wrap"><table class="task-table">
        <thead><tr><th>Email</th><th>Role</th><th>Status</th><th>Invited by</th><th>Created</th><th>Expires</th><th></th></tr></thead>
        <tbody>${rows}</tbody>
      </table></div>`
    : '<div class="empty">No invites yet.</div>';
  return hostedPageShell('Invites', `
    <h1>Invites</h1>
    <div class="sub">Workspace ${esc(workspace.name)} · invites expire after 14 days</div>
    <div class="card">
      <form method="post" action="${ctx.base}/invites" style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
        ${hiddenCsrf(ctx)}
        <input type="email" name="email" required placeholder="partner@example.com">
        <select name="role">
          <option value="member">member</option>
          <option value="owner">owner</option>
        </select>
        <button type="submit" class="btn primary">Invite</button>
      </form>
    </div>
    ${createdBanner}
    ${table}
  `, ctx, { active: 'settings' });
}

// Short-lived handoff to spaces.tenon.page: only a Tenon session can mint an
// sp1 token (aud=spaces, sub/email/name only). Spaces resolves memberships from
// the shared workspace tree; no workspace or role claims travel in the token.
async function handleSpacesAuth(req, res, url) {
  if ((req.method || 'GET') !== 'GET') throw new HttpError(405, 'Method not allowed');
  rateLimitLogin(req);
  const auth = await loadSessionAuth(req);
  const redirectTo = safeSpacesReturnPath(url.searchParams.get('redirect_to'), '/');
  const reauthParam = String(url.searchParams.get('reauth') || '').trim().toLowerCase();
  const reauth = ['1', 'true', 'yes'].includes(reauthParam);
  if (!auth) {
    const backParams = new URLSearchParams();
    if (redirectTo !== '/') backParams.set('redirect_to', redirectTo);
    if (reauth) backParams.set('reauth', '1');
    const backQs = backParams.toString();
    const back = `/auth/spaces${backQs ? `?${backQs}` : ''}`;
    sendRedirect(res, `/login?redirect_to=${encodeURIComponent(back)}`, 303);
    return;
  }
  if (!SPACES_SSO_KEY) {
    sendHtml(res, 503, renderMessagePage('Spaces sign-in unavailable', 'Spaces SSO is not configured on this server.'));
    return;
  }
  const token = signSpacesServiceToken({
    sub: auth.user.google_sub || auth.user.id,
    email: auth.user.email,
    name: auth.user.name ?? null,
  }, SPACES_SSO_KEY);
  // SEC-05: the handoff is a POST form, not a GET redirect, so a crafted
  // /auth/sso?token=... link cannot log a victim into the attacker's account.
  // The form auto-submits; the button is the no-JS fallback.
  const target = new URL('/auth/sso', SPACES_URL).toString();
  const spacesOrigin = new URL(SPACES_URL).origin;
  const script = "document.getElementById('spaces-sso-form').submit();";
  const scriptHash = crypto.createHash('sha256').update(script, 'utf8').digest('base64');
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Continue to Spaces — Tenon</title>
<style>${PAGE_CSS}</style>
</head>
<body>
<main>
  ${brandHeaderHtml()}
  <h1>Continue to Spaces</h1>
  <div class="card">
    <p>Signing you in to Tenon Spaces…</p>
    <form id="spaces-sso-form" method="post" action="${esc(target)}">
      <input type="hidden" name="token" value="${esc(token)}">
      <input type="hidden" name="redirect_to" value="${esc(redirectTo)}">
      ${reauth ? '<input type="hidden" name="reauth" value="1">' : ''}
      <button type="submit" class="btn primary">Continue to Spaces</button>
    </form>
    <noscript><p>JavaScript is off. Use the button above to continue.</p></noscript>
  </div>
</main>
<script>${script}</script>
</body>
</html>`;
  res.setHeader('cache-control', 'no-store');
  // The handoff POST is cross-origin (tenon.page -> spaces.tenon.page). With
  // no-referrer the browser suppresses the referrer and sends `Origin: null`,
  // which Spaces rejects (SEC-05). This policy still sends only the origin
  // (never the path/query) to other origins, and keeps a real Origin header
  // on the HTTPS -> HTTPS form POST.
  res.setHeader('referrer-policy', 'strict-origin-when-cross-origin');
  res.setHeader('content-security-policy', [
    "default-src 'self'",
    `script-src 'sha256-${scriptHash}'`,
    "style-src 'unsafe-inline'",
    "img-src 'self' data:",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    `form-action ${spacesOrigin}`,
  ].join('; '));
  sendHtml(res, 200, html);
}

async function handleGoogleStart(req, res, url) {
  if ((req.method || 'GET') !== 'GET') throw new HttpError(405, 'Method not allowed');
  rateLimitLogin(req);
  // Opportunistic cleanup of expired/used OIDC state rows (at most once per minute).
  if (Date.now() - lastOidcPruneMs >= 60_000) {
    lastOidcPruneMs = Date.now();
    try { await store.pruneOidcStates({ now: nowIso() }); } catch { /* best effort */ }
  }
  const provider = await getOidcProvider();
  const entry = url.searchParams.get('entry') === 'signup' ? 'signup' : 'login';
  // The entry page rides on the opaque state string so the error callback can
  // send the user back where they started without a schema change.
  const state = `${await newOidcState()}.${entry}`;
  const nonce = await newOidcNonce();
  const { codeVerifier, codeChallenge } = await newPkce();
  const redirectTo = validateRedirectTo(
    url.searchParams.get('redirect_to') || url.searchParams.get('next') || '/'
  );
  const now = nowIso();
  const expiresAt = new Date(Date.now() + OIDC_STATE_TTL_MS).toISOString();
  // Bind the authorization request to this browser with a short-lived cookie; the
  // callback must present the same random value or the login is rejected (login CSRF).
  const binding = randomToken(32);
  await store.createOidcState({
    stateHash: sha256Hex(state),
    nonce,
    codeVerifier,
    redirectTo,
    bindingHash: sha256Hex(binding),
    createdAt: now,
    expiresAt,
  });
  res.setHeader('Set-Cookie', oidcCookieHeader(binding));
  const redirectUri = `${PUBLIC_URL}/auth/google/callback`;
  const authUrl = await provider.buildAuthorizationUrl({
    redirectUri, state, nonce, codeChallenge,
  });
  sendRedirect(res, authUrl, 302);
}

// Claim every pending invite for an email. Used by the OIDC callback and by the
// hosted root/chooser page so an already-signed-in invitee joins without re-login.
async function claimPendingInvitesForEmail(req, { userId, email, sub = null, name = null, now = nowIso() }) {
  const normalized = String(email || '').trim().toLowerCase();
  if (!normalized) return;
  if (SPACES_MEMBERS_ON) {
    // Spaces owns invites and members; tenon.page proves the verified Google
    // identity with a short-lived single-use sp1 token and makes no local write.
    if (!SPACES_SSO_KEY) {
      console.warn('[auth] TENON_SPACES_MEMBERS=on but SPACES_SSO_KEY is not set; skipping invite claim');
      return;
    }
    if (!sub) return;
    try {
      const token = signSpacesServiceToken({ sub, email: normalized, name }, SPACES_SSO_KEY);
      const response = await fetch(`${SPACES_URL}/api/invite-claims`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: '{}',
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) {
        console.warn(`[auth] Spaces invite claim returned ${response.status}`);
      }
    } catch (err) {
      console.warn('[auth] Spaces invite claim failed:', err && err.message ? err.message : String(err));
    }
    return;
  }
  const pending = await store.listPendingInvitesByEmail(normalized, { now });
  for (const inv of pending) {
    try {
      await store.claimInvite(inv.workspace_id, inv.id, { userId, email: normalized, now });
      await auditEvent(req, {
        workspaceId: inv.workspace_id,
        actor: normalized,
        action: 'invite.claim',
        target: inv.id,
        metadata: { role: inv.role || 'member' },
      });
    } catch (err) {
      if (!(err instanceof HttpError && err.status === 409)) throw err;
    }
  }
}

async function handleGoogleCallback(req, res, url) {
  if ((req.method || 'GET') !== 'GET') throw new HttpError(405, 'Method not allowed');
  rateLimitLogin(req);
  // The binding cookie is single-use; clear it on every callback outcome.
  res.setHeader('Set-Cookie', clearOidcCookieHeader());
  const error = url.searchParams.get('error');
  const state = url.searchParams.get('state');
  const code = url.searchParams.get('code');
  if (error) {
    let entry = 'login';
    let redirectTo = '/';
    if (state) {
      const entryMatch = /\.(login|signup)$/.exec(state);
      if (entryMatch) entry = entryMatch[1];
      const stateRow = await store.consumeOidcState(sha256Hex(state), { now: nowIso() });
      if (stateRow) redirectTo = validateRedirectTo(stateRow.redirect_to || stateRow.redirectTo || '/');
    }
    const params = new URLSearchParams({ error: 'google' });
    if (redirectTo !== '/') params.set('redirect_to', redirectTo);
    sendRedirect(res, `/${entry}?${params}`, 303);
    return;
  }
  if (!state || !code) {
    setRequestErrorCode(res, 'signin_failed');
    sendHtml(res, 400, renderMessagePage('Sign-in failed', 'Google sign-in was cancelled or incomplete.'));
    return;
  }
  const stateRow = await store.consumeOidcState(sha256Hex(state), { now: nowIso() });
  if (!stateRow) {
    setRequestErrorCode(res, 'signin_expired');
    sendHtml(res, 400, renderMessagePage('Sign-in expired', 'That sign-in link expired or was already used. Start again.'));
    return;
  }
  const cookies = parseCookieHeader(req.headers.cookie);
  const binding = cookies[OIDC_COOKIE];
  const expectedBindingHash = stateRow.binding_hash || stateRow.bindingHash || null;
  if (!binding || !expectedBindingHash || !safeEqual(sha256Hex(binding), String(expectedBindingHash))) {
    setRequestErrorCode(res, 'signin_failed');
    sendHtml(res, 400, renderMessagePage('Sign-in failed', 'This sign-in link is not bound to this browser. Start again.'));
    return;
  }
  const provider = await getOidcProvider();
  let claims;
  try {
    claims = await provider.exchangeCallback({
      callbackUrl: `${PUBLIC_URL}${url.pathname}${url.search}`,
      state,
      nonce: stateRow.nonce,
      codeVerifier: stateRow.code_verifier,
      redirectUri: `${PUBLIC_URL}/auth/google/callback`,
    });
  } catch (err) {
    console.error('[auth] oidc callback failed:', err && err.message ? err.message : String(err));
    setRequestErrorCode(res, 'signin_failed');
    sendHtml(res, 400, renderMessagePage('Sign-in failed', 'Could not verify the Google sign-in response. Try again.'));
    return;
  }
  const email = claims && claims.email ? String(claims.email).trim().toLowerCase() : '';
  if (!claims || !claims.sub || !email || claims.email_verified !== true) {
    await auditEvent(req, {
      action: 'auth.login_denied',
      target: `email:${emailFingerprint(email, SESSION_SECRET)}`,
      metadata: { reason: 'invalid_claims' },
    });
    sendHtml(res, 403, renderNotInvitedPage());
    return;
  }
  if (ALLOWED_EMAILS && !ALLOWED_EMAILS.has(email)) {
    console.log(`[auth] login rejected (not on allowlist): ${emailFingerprint(email, SESSION_SECRET)}`);
    await auditEvent(req, {
      action: 'auth.login_denied',
      target: `email:${emailFingerprint(email, SESSION_SECRET)}`,
      metadata: { reason: 'not_on_allowlist' },
    });
    sendHtml(res, 403, renderNotInvitedPage());
    return;
  }
  const now = nowIso();
  const user = await store.upsertUser({
    googleSub: String(claims.sub),
    email,
    name: claims.name ?? null,
    now,
  });
  await claimPendingInvitesForEmail(req, {
    userId: user.id, email, sub: String(claims.sub), name: claims.name ?? null, now,
  });
  const memberships = await store.listUserWorkspaces(user.id);
  let redirectTo = validateRedirectTo(stateRow.redirect_to || '/');
  if (memberships.length === 0) {
    if (SPACES_MEMBERS_ON) {
      // Q6: Spaces owns workspace creation. tenon.page no longer creates a
      // personal workspace on signup; send the new user to Spaces.
      const sessionId = await createSessionForUser(user.id);
      appendSetCookie(res, sessionCookieFor(req, sessionId));
      await auditEvent(req, {
        actor: email,
        action: 'auth.login',
        target: user.id,
        metadata: { via: 'google', redirect: 'spaces_new' },
      });
      sendRedirect(res, '/auth/spaces?redirect_to=%2Fnew', 303);
      return;
    }
    // Open signup: a Google account with no memberships gets a personal workspace.
    const workspace = await createPersonalWorkspace(user, email, claims);
    await auditEvent(req, {
      workspaceId: workspace.id,
      actor: email,
      action: 'workspace.create',
      target: workspace.id,
      metadata: { name: workspace.name, slug: workspace.slug, via: 'google_signup' },
    });
    redirectTo = `/w/${encodeURIComponent(workspace.slug)}/`;
  }
  const sessionId = await createSessionForUser(user.id);
  appendSetCookie(res, sessionCookieFor(req, sessionId));
  await auditEvent(req, {
    actor: email,
    action: 'auth.login',
    target: user.id,
    metadata: { via: 'google' },
  });
  sendRedirect(res, redirectTo, 303);
}

async function handleLogout(req, res) {
  if ((req.method || 'GET') !== 'POST') throw new HttpError(405, 'Method not allowed');
  checkSameOrigin(req);
  const auth = await loadSessionAuth(req);
  if (!auth) {
    clearSessionCookiesFor(res, req);
    sendRedirect(res, '/login', 303);
    return;
  }
  const form = await readFormBody(req);
  if (!csrfMatches(auth.session.csrf_token, form._csrf)) {
    throw new HttpError(403, 'Invalid CSRF token', undefined, 'csrf');
  }
  await store.revokeSession(auth.idHash, { now: nowIso() });
  await auditEvent(req, {
    actor: auth.user.email || auth.user.id,
    action: 'session.revoke',
    target: auth.user.id,
    metadata: { via: 'logout' },
  });
  clearSessionCookiesFor(res, req);
  sendRedirect(res, '/login', 303);
}

function formOptionalTrimmed(form, field, maxLen = 4000) {
  const raw = form[field];
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') throw new HttpError(400, `${field} must be a string`);
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.length > maxLen) {
    throw new HttpError(400, `${field} is too long (max ${maxLen} chars)`);
  }
  return trimmed;
}

function parseFormOptions(raw) {
  if (raw === undefined || raw === null) return [];
  const text = String(raw).trim();
  if (!text) return [];
  if (text.startsWith('[')) {
    try {
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed)) return parsed;
    } catch {
      // Not JSON: fall through to one-per-line parsing.
    }
  }
  return text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

function parseBlockedSection(form) {
  const pick = (...names) => {
    for (const name of names) {
      if (form[name] !== undefined) return form[name];
    }
    return undefined;
  };
  const rawHeadline = pick('headline', 'blocked_headline', 'action_headline');
  const rawQuestion = pick('question', 'blocked_question', 'action_question');
  const headline = typeof rawHeadline === 'string' ? rawHeadline.trim() : '';
  const question = typeof rawQuestion === 'string' ? rawQuestion.trim() : '';
  if (!headline && !question) return null;
  const body = {
    headline,
    question,
    kind: pick('kind', 'blocked_kind') ?? '',
    options: parseFormOptions(pick('options', 'blocked_options')),
    recommendation: pick('recommendation', 'blocked_recommendation') ?? null,
    needs_by: pick('blocked_needs_by', 'action_needs_by', 'item_needs_by') ?? null,
  };
  // Validate before the task is created so a bad blocked section never leaves an orphan task.
  validateActionItemFields(body);
  return body;
}

async function createTaskFromGoalForm(ws, goalRow, form, auth) {
  return createTaskFromGoalFormWithFiles(ws, goalRow, form, auth, { files: [], altTexts: [] });
}

async function createTaskFromGoalFormWithFiles(ws, goalRow, form, auth, { files = [], altTexts = [] } = {}) {
  const actor = auth.user.email || auth.user.id;
  const title = requiredString(form, 'title', 300);
  const outcome = formOptionalTrimmed(form, 'outcome', 4000);
  const acceptance = formOptionalTrimmed(form, 'acceptance', 4000);
  const ownerAgent = formOptionalTrimmed(form, 'owner_agent', 300);
  const parentRaw = form.parent_id;
  let parentId = null;
  if (typeof parentRaw === 'string' && parentRaw.trim()) {
    parentId = parentRaw.trim();
    const parent = await ws.getTaskRow(parentId);
    if (!parent || (parent.goal_id ?? null) !== goalRow.id) {
      throw new HttpError(400, 'Parent task must be in this goal');
    }
  }
  const needsBy = toIso(form.needs_by, 'needs_by');
  const priority = form.priority === undefined ? DEFAULT_PRIORITY : optionalPriority(form);
  const resolver = makeUserResolver(ws);
  const ownerBody = {};
  if (hasOwn(form, 'owner_user_id')) {
    ownerBody.owner_user_id = form.owner_user_id === '' ? null : form.owner_user_id;
  }
  if (hasOwn(form, 'owner_email')) {
    const raw = form.owner_email === '' ? null : form.owner_email;
    if (typeof raw === 'string' && raw.startsWith('usr_')) ownerBody.owner_user_id = raw;
    else ownerBody.owner_email = raw;
  }
  const sessionCtx = {
    kind: 'session',
    viewerId: auth.user.id,
    memberRole: 'member',
  };
  const owner = await resolveOwnerWrite(ws, ownerBody, sessionCtx, resolver, { create: true });
  const now = nowIso();
  const nextCheckAt = toIso(form.next_check_at, 'next_check_at') || now;
  const blocked = parseBlockedSection(form);
  if (files.length && !blocked) {
    throw new HttpError(
      400,
      'Add a headline and question under Blocked on Slava to attach images.',
      undefined,
      'attachments_need_action_item'
    );
  }
  const validated = files.length ? validateAttachmentFiles(files, { altTexts }) : [];
  const itemId = blocked ? newId('act') : null;
  let pending = [];
  if (validated.length) {
    const workspaceId = ws.workspaceId;
    try {
      for (const file of validated) {
        const attId = newAttachmentId();
        const object = attachmentObjectPath({
          workspaceId,
          itemId,
          attachmentId: attId,
          ext: file.ext,
        });
        await ATTACHMENT_STORAGE.put(object, file.buffer, file.content_type);
        pending.push({
          id: attId,
          alt: file.alt || '',
          width: file.width,
          height: file.height,
          content_type: file.content_type,
          size: file.size,
          object,
        });
      }
    } catch (err) {
      for (const att of pending) {
        try { await ATTACHMENT_STORAGE.delete(att.object); } catch { /* best effort */ }
      }
      throw new HttpError(503, 'Could not store the images. Try again.', undefined, 'attachment_store_failed');
    }
  }
  const id = newId('tsk');
  try {
    const row = await ws.createTask({
      id,
      fields: {
        title,
        outcome,
        acceptance,
        state: 'scheduled',
        project: null,
        goal_id: goalRow.id,
        parent_id: parentId,
        goal_id_provided: true,
        project_provided: false,
        // No owner on the form -> the default agent (jess) owns it; a task is never ownerless.
        owner_agent: ownerAgent || ((owner.value ?? null) === null ? DEFAULT_OWNER_AGENT : null),
        owner_user_id: owner.value ?? null,
        owner_actor: auth.user.id,
        priority,
        next_check_at: nextCheckAt,
        condition: null,
        timeout_at: null,
        needs_by: needsBy,
        links: JSON.stringify([]),
        last_checked_at: null,
        created_by: actor,
      },
      actor,
      now,
    });
    await emitTenonActivity(ws, sessionCtx, 'task_create');
    if (blocked) {
      await handleCreateActionItem(
        ws,
        id,
        { ...blocked, source: 'ui', actor },
        { id: itemId, ctx: sessionCtx }
      );
      if (pending.length) {
        await ws.addAttachments(itemId, pending);
      }
    }
    return row;
  } catch (err) {
    for (const att of pending) {
      try { await ATTACHMENT_STORAGE.delete(att.object); } catch { /* best effort */ }
    }
    throw err;
  }
}

async function handleBumpForm(res, form, taskId, ws, { base = '', actor = 'owner', sessionCtx = null } = {}) {
  const goal = typeof form.goal === 'string' && /^[A-Za-z0-9_-]+$/.test(form.goal)
    ? form.goal
    : null;
  try {
    const task = await ws.bumpTask(taskId, { actor, now: nowIso() });
    await emitTenonActivity(ws, sessionCtx, 'task_update');
    const q = new URLSearchParams({ flash: 'bumped', task: task.id });
    if (goal) q.set('goal', goal);
    sendRedirect(res, `${base}/next-work?${q.toString()}`);
  } catch (err) {
    if (err instanceof HttpError) {
      const code = err.status === 404 ? 'not_found' : 'bad_request';
      const q = new URLSearchParams({ flash: code });
      if (goal) q.set('goal', goal);
      sendRedirect(res, `${base}/next-work?${q.toString()}`);
      return;
    }
    throw err;
  }
}

async function handleHostedActionForm(req, res, form, action, id, ws, ctx, auth) {
  const base = ctx.base;
  const returnPath = safeHostedReturnPath(form.return, `${base}/`);
  const actor = auth.user.email || auth.user.id;
  try {
    if (action === 'answer') {
      const result = await handleAnswerActionItem(ws, id, {
        option: form.option ?? null,
        answer: form.answer ?? null,
        note: form.note ?? null,
        answered_by: actor,
        actor,
      }, ctx.sessionCtx);
      const flash = result.action_item.kind === 'action'
        ? 'done'
        : result.action_item.answer_option
          ? 'answered'
          : 'answered_text';
      uiRedirect(res, returnPath, flash, id);
      return;
    }
    if (action === 'defer') {
      const rawHours = form.defer_hours;
      const hours = rawHours === undefined || rawHours === '' ? NaN : Number(rawHours);
      if (!Number.isFinite(hours) || hours < 1 || hours > 720) {
        throw new HttpError(400, 'defer_hours must be between 1 and 720', undefined, 'bad_defer');
      }
      const until = new Date(Date.now() + hours * 3600 * 1000).toISOString();
      await handleDeferActionItem(ws, id, { until, actor });
      uiRedirect(res, returnPath, 'deferred', id);
      return;
    }
    await handleDropActionItem(ws, id, { reason: form.reason, actor });
    uiRedirect(res, returnPath, 'dropped', id);
  } catch (err) {
    if (err instanceof HttpError) {
      let code;
      if (err.status === 409) code = 'already_answered';
      else if (err.status === 404) code = 'not_found';
      else if (err.status === 400) {
        code = err.code && FLASH_ERR_CODES.has(err.code) ? err.code : 'bad_request';
      } else {
        code = 'bad_request';
      }
      uiRedirect(res, returnPath, code, id);
      return;
    }
    throw err;
  }
}

async function handleGoalContextForm(res, form, row, ws, ctx, url, { actor = 'owner' } = {}) {
  const base = ctx.base || '';
  const intent = String(form.action || 'save');
  const raw = String(form.context_ref ?? '');
  const nextValue = intent === 'clear' ? null : raw;
  try {
    const result = await handlePatchGoal(ws, row.id, { context_ref: nextValue, actor }, ctx.sessionCtx);
    const flash = result.goal.context_ref ? 'context_saved' : 'context_removed';
    uiRedirect(res, `${base}/goals/${encodeURIComponent(row.id)}`, flash);
  } catch (err) {
    if (err instanceof HttpError && err.status === 400) {
      setRequestErrorCode(res, err.code || 'form_invalid');
      const html = await renderGoalPage(ws, row, url, ctx, { contextError: true, contextValue: raw });
      sendHtml(res, 400, html);
      return;
    }
    throw err;
  }
}

const GOAL_STATE_FLASH = {
  done: 'goal_done',
  dropped: 'goal_dropped',
  paused: 'goal_paused',
  active: 'goal_resumed',
};

async function handleGoalStateForm(res, form, row, ws, ctx, { actor = 'owner', base = '' } = {}) {
  const state = typeof form.state === 'string' ? form.state : '';
  const backLink = `${base}/goals/${encodeURIComponent(row.id)}`;
  if (!GOAL_STATES.includes(state)) {
    setRequestErrorCode(res, 'form_invalid');
    const html = renderMessagePage('Bad request', `state must be one of: ${GOAL_STATES.join(', ')}`, {
      link: backLink,
      linkLabel: 'Back to goal',
    });
    sendHtml(res, 400, html);
    return;
  }
  try {
    await handlePatchGoal(ws, row.id, { state, actor }, ctx.sessionCtx);
  } catch (err) {
    if (err instanceof HttpError && (err.status === 400 || err.status === 404)) {
      setRequestErrorCode(res, err.code || defaultErrorCode(err.status));
      const title = err.status === 404 ? 'Not found' : 'Bad request';
      const html = renderMessagePage(title, err.message, { link: backLink, linkLabel: 'Back to goal' });
      sendHtml(res, err.status, html);
      return;
    }
    throw err;
  }
  sendRedirect(res, `${backLink}?flash=${GOAL_STATE_FLASH[state]}`, 303);
}

async function handleGoalEditForm(res, form, row, ws, ctx, url, { actor = 'owner', base = '' } = {}) {
  const { values, errors } = validateGoalEditForm(form);
  if (Object.keys(errors).length) {
    setRequestErrorCode(res, 'form_invalid');
    const html = await renderGoalPage(ws, row, url, ctx, { editValues: values, editErrors: errors });
    sendHtml(res, 400, html);
    return;
  }
  try {
    await handlePatchGoal(ws, row.id, { ...values, actor }, ctx.sessionCtx);
  } catch (err) {
    if (err instanceof HttpError && err.status === 400) {
      setRequestErrorCode(res, err.code || 'form_invalid');
      const html = await renderGoalPage(ws, row, url, ctx, { editValues: values, editErrors: { _form: err.message } });
      sendHtml(res, 400, html);
      return;
    }
    throw err;
  }
  sendRedirect(res, `${base}/goals/${encodeURIComponent(row.id)}?flash=goal_updated`, 303);
}

async function handlePriorityForm(res, form, kind, id, ws, ctx, { actor = 'owner', base = '', hosted = false } = {}) {
  const fallback = kind === 'goal' ? `${base}/goals/${encodeURIComponent(id)}` : `${base}/`;
  const returnPath = hosted
    ? safeHostedReturnPath(form.return, fallback)
    : safeReturnPath(form.return);
  const raw = form.priority;
  if (typeof raw !== 'string' || !PRIORITIES.includes(raw)) {
    setRequestErrorCode(res, 'form_invalid');
    const html = renderMessagePage('Bad request', 'priority must be one of: high, medium, low', {
      link: returnPath,
      linkLabel: 'Back',
    });
    sendHtml(res, 400, html);
    return;
  }
  try {
    if (kind === 'goal') await handlePatchGoal(ws, id, { priority: raw, actor }, ctx.sessionCtx);
    else await handlePatchTask(ws, id, { priority: raw, actor }, ctx.sessionCtx);
  } catch (err) {
    if (err instanceof HttpError && (err.status === 400 || err.status === 404)) {
      setRequestErrorCode(res, err.code || defaultErrorCode(err.status));
      const title = err.status === 404 ? 'Not found' : 'Bad request';
      const html = renderMessagePage(title, err.message, { link: returnPath, linkLabel: 'Back' });
      sendHtml(res, err.status, html);
      return;
    }
    throw err;
  }
  uiRedirect(res, returnPath, 'priority_updated');
}

async function handleFlowsCreateForm(req, res, url, ws, ctx, { hosted = false, csrf = '' } = {}) {
  const base = ctx.base || '';
  checkSameOrigin(req);
  const form = await readFormBody(req);
  if (hosted && !csrfMatches(csrf, form._csrf)) {
    throw new HttpError(403, 'Invalid CSRF token', undefined, 'csrf');
  }
  const input = {
    name: String(form.name ?? ''),
    goal_id: String(form.goal_id ?? ''),
    runner_agent: String(form.runner_agent ?? ''),
    description: String(form.description ?? ''),
  };
  const errors = flowsFormErrors(input);
  if (!errors.goal_id) {
    const goals = await ws.listGoals();
    if (!goals.some((g) => g.id === input.goal_id && g.state === 'active' && !g.is_misc)) {
      errors.goal_id = 'Choose an active goal.';
    }
  }
  if (Object.keys(errors).length > 0) {
    const html = await renderNewFlowPage(ws, url, ctx, { values: input, errors });
    sendHtml(res, 400, html);
    return;
  }
  try {
    const adapter = flowsAdapter(ws);
    const flow = await adapter.createFlow(input);
    sendRedirect(res, `${base}/flows/${encodeURIComponent(flow.id)}`);
  } catch (err) {
    const listUrl = new URL(`${base}/flows?flash=create_error`, 'http://local');
    const html = await renderFlowsListPage(ws, listUrl, ctx);
    sendHtml(res, 500, html);
  }
}

async function handleFlowsSaveJson(req, res, ws, id, ctx, { hosted = false, csrf = '' } = {}) {
  checkSameOrigin(req);
  let body;
  try {
    body = await readBody(req);
    if (typeof body === 'string') body = JSON.parse(body);
  } catch (err) {
    sendJson(res, 400, { error: 'Invalid JSON body', code: 'invalid_json' });
    return;
  }
  if (hosted && !csrfMatches(csrf, body?._csrf)) {
    throw new HttpError(403, 'Invalid CSRF token', undefined, 'csrf');
  }
  const adapter = flowsAdapter(ws);
  const existing = await adapter.getFlow(id);
  if (!existing || existing.archived_at) {
    sendJson(res, 404, { error: 'Flow not found', code: 'not_found' });
    return;
  }
  const patch = body?.flow && typeof body.flow === 'object' ? body.flow : body;
  const nextDefinition = patch.definition_json ?? patch.definition ?? existing.definition;
  const merged = {
    ...existing,
    name: patch.name !== undefined ? patch.name : existing.name,
    goal_id: patch.goal_id !== undefined ? patch.goal_id : existing.goal_id,
    description: patch.description !== undefined ? patch.description : existing.description,
    runner_agent: patch.runner_agent !== undefined ? patch.runner_agent : existing.runner_agent,
    definition: nextDefinition,
    definition_json: nextDefinition,
  };
  const reasons = validateFlow(merged);
  if (reasons.length > 0) {
    sendJson(res, 422, { error: 'Flow is not valid', code: 'invalid_flow', reasons });
    return;
  }
  const goals = await ws.listGoals();
  if (!goals.some((g) => g.id === merged.goal_id)) {
    sendJson(res, 422, { error: 'Goal not found', code: 'invalid_goal' });
    return;
  }
  try {
    const updated = await adapter.updateFlow(id, {
      name: merged.name,
      goal_id: merged.goal_id,
      description: merged.description,
      runner_agent: merged.runner_agent,
      definition_json: merged.definition,
    });
    if (!updated) {
      sendJson(res, 404, { error: 'Flow not found', code: 'not_found' });
      return;
    }
    sendJson(res, 200, {
      ok: true,
      flow: updated,
      version: updated.version,
      saved_at: updated.updated_at,
    });
  } catch (err) {
    sendJson(res, 500, { error: 'Could not save the flow', code: 'save_failed' });
  }
}

// POST /flows/:id/layout — hosted UI layout-only save (session + CSRF).
// The browser cannot call the bearer-only PATCH /api/flows/:id, so this route calls
// the same handler (handlePatchFlow) with { layout }: same contract, codes and
// no version/updated_at bump. Returns { ok, layout } or { error, code }.
async function handleFlowsLayoutJson(req, res, ws, id, ctx, { hosted = false, csrf = '' } = {}) {
  checkSameOrigin(req);
  let body;
  try {
    body = await readBody(req);
    if (typeof body === 'string') body = JSON.parse(body);
  } catch (err) {
    sendJson(res, 400, { error: 'Invalid JSON body', code: 'invalid_json' });
    return;
  }
  if (hosted && !csrfMatches(csrf, body?._csrf)) {
    throw new HttpError(403, 'Invalid CSRF token', undefined, 'csrf');
  }
  try {
    const payload = body && typeof body === 'object' ? { layout: body.layout } : {};
    const result = await handlePatchFlow(ws, id, payload, {
      callerRole: ctx?.member?.role ?? null,
      actor: ctx?.user?.email || ctx?.user?.id || null,
    });
    sendJson(res, 200, { ok: true, layout: result?.flow?.layout || {} });
  } catch (err) {
    if (err instanceof HttpError) {
      sendJson(res, err.status, { error: err.message, code: err.code || 'error' });
      return;
    }
    throw err;
  }
}

// POST /flows/:id/visibility — hosted UI public toggle (session + CSRF).
// Calls handlePatchFlow({ is_public }) with the caller's workspace role so only
// owner/admin can publish (showcase spec §3); returns { ok, is_public } or { error, code }.
async function handleFlowsVisibilityJson(req, res, ws, id, ctx, { hosted = false, csrf = '', callerRole = 'owner' } = {}) {
  checkSameOrigin(req);
  let body;
  try {
    body = await readBody(req);
    if (typeof body === 'string') body = JSON.parse(body);
  } catch (err) {
    sendJson(res, 400, { error: 'Invalid JSON body', code: 'invalid_json' });
    return;
  }
  if (hosted && !csrfMatches(csrf, body?._csrf)) {
    throw new HttpError(403, 'Invalid CSRF token', undefined, 'csrf');
  }
  try {
    const result = await handlePatchFlow(ws, id, { is_public: body ? body.is_public : undefined }, { callerRole });
    sendJson(res, 200, { ok: true, is_public: Boolean(result?.flow?.is_public) });
  } catch (err) {
    if (err instanceof HttpError) {
      sendJson(res, err.status, { error: err.message, code: err.code || 'error' });
      return;
    }
    throw err;
  }
}

async function handleFlowsDeleteForm(req, res, url, ws, id, ctx, { hosted = false, csrf = '' } = {}) {
  checkSameOrigin(req);
  const form = await readFormBody(req);
  if (hosted && !csrfMatches(csrf, form._csrf)) {
    throw new HttpError(403, 'Invalid CSRF token', undefined, 'csrf');
  }
  const adapter = flowsAdapter(ws);
  const deleted = await adapter.archiveFlow(id);
  if (!deleted) {
    const base = ctx.base || '';
    sendHtml(res, 404, renderMessagePage('Not found', `No flow with id "${id}".`, { link: `${base}/flows`, linkLabel: 'Flows' }));
    return;
  }
  sendRedirect(res, `${ctx.base || ''}/flows`);
}

function scheduleInputFromForm(form) {
  return {
    enabled: form.enabled === '1' || form.enabled === 'on' || form.enabled === 'true',
    cadence: form.cadence,
    time: form.time,
    day_of_week: form.day_of_week === undefined || form.day_of_week === '' ? null : form.day_of_week,
    day_of_month: form.day_of_month === undefined || form.day_of_month === '' ? null : form.day_of_month,
    timezone: form.timezone,
  };
}

async function handleFlowsScheduleRequest(req, res, url, ws, id, ctx, { hosted = false, csrf = '' } = {}) {
  checkSameOrigin(req);
  const contentType = String(req.headers['content-type'] || '').toLowerCase();
  const isJson = contentType.includes('application/json');
  let input;
  if (isJson) {
    let body;
    try {
      body = await readBody(req);
      if (typeof body === 'string') body = JSON.parse(body);
    } catch (err) {
      sendJson(res, 400, { error: 'Invalid JSON body', code: 'invalid_json' });
      return;
    }
    if (hosted && !csrfMatches(csrf, body?._csrf)) {
      throw new HttpError(403, 'Invalid CSRF token', undefined, 'csrf');
    }
    input = body?.desired_schedule ?? body ?? {};
  } else {
    const form = await readFormBody(req);
    if (hosted && !csrfMatches(csrf, form._csrf)) {
      throw new HttpError(403, 'Invalid CSRF token', undefined, 'csrf');
    }
    input = scheduleInputFromForm(form);
  }
  const adapter = flowsAdapter(ws);
  const existing = await adapter.getFlow(id);
  if (!existing || existing.archived_at) {
    if (isJson) sendJson(res, 404, { error: 'Flow not found', code: 'not_found' });
    else {
      sendHtml(res, 404, renderMessagePage('Not found', `No flow with id "${id}".`, {
        link: `${ctx.base || ''}/flows`, linkLabel: 'Back to Flows',
      }));
    }
    return;
  }
  const result = validateScheduleInput(input);
  if (!result.valid) {
    if (isJson) {
      sendJson(res, 422, { error: 'Schedule request is not valid', code: 'invalid_schedule', errors: result.errors });
      return;
    }
    const html = await renderFlowEditorPage(ws, id, url, ctx, {
      scheduleValues: input,
      scheduleErrors: result.errors,
    });
    sendHtml(res, 422, html);
    return;
  }
  try {
    const updated = await adapter.saveDesiredSchedule(id, result.value);
    if (!updated) {
      if (isJson) sendJson(res, 404, { error: 'Flow not found', code: 'not_found' });
      else sendHtml(res, 404, renderMessagePage('Not found', `No flow with id "${id}".`, {
        link: `${ctx.base || ''}/flows`, linkLabel: 'Back to Flows',
      }));
      return;
    }
    if (isJson) {
      sendJson(res, 200, { ok: true, desired_schedule: result.value, flow: updated });
    } else {
      sendRedirect(res, `${ctx.base || ''}/flows/${encodeURIComponent(id)}?flash=schedule_saved`);
    }
  } catch (err) {
    if (isJson) sendJson(res, 500, { error: 'Could not save the schedule request', code: 'schedule_save_failed' });
    else throw err;
  }
}

async function handleFlowsRequestJson(req, res, ws, id, ctx, { hosted = false, csrf = '' } = {}) {
  checkSameOrigin(req);
  let body;
  try {
    body = await readBody(req);
    if (typeof body === 'string') body = JSON.parse(body);
  } catch (err) {
    sendJson(res, 400, { error: 'Invalid JSON body', code: 'invalid_json' });
    return;
  }
  if (hosted && !csrfMatches(csrf, body?._csrf)) {
    throw new HttpError(403, 'Invalid CSRF token', undefined, 'csrf');
  }
  const kind = body?.kind;
  if (kind !== 'run' && kind !== 'stop') {
    sendJson(res, 422, { error: 'kind must be run or stop', code: 'invalid_request' });
    return;
  }
  const adapter = flowsAdapter(ws);
  const existing = await adapter.getFlow(id);
  if (!existing || existing.archived_at) {
    sendJson(res, 404, { error: 'Flow not found', code: 'not_found' });
    return;
  }
  try {
    const request = await adapter.createRequest(existing, kind, {
      actor: ctx.user?.email || ctx.user?.id || 'ui',
      flowUrl: `${ctx.base || ''}/flows/${encodeURIComponent(id)}`,
      executionId: body?.execution_id || null,
      now: new Date().toISOString(),
      baseUrl: SITE_URL,
      workspaceSlug: ctx.workspace?.slug || ctx.workspaceSlug || null,
    });
    const updated = await adapter.getFlow(id);
    sendJson(res, 201, {
      ok: true,
      request,
      request_text: requestStateText(updated),
      flow: updated,
    });
  } catch (err) {
    if (err instanceof HttpError) {
      sendJson(res, err.status, { error: err.message, code: err.code, details: err.details });
      return;
    }
    sendJson(res, 500, { error: 'Could not send the request', code: 'request_failed' });
  }
}

async function handleHostedUi(req, res, url, seg, method, auth) {
  // Anonymous callers always get the login redirect (or session-expired page on POST)
  // before the workspace is resolved, so an anonymous request cannot distinguish an
  // existing slug from a nonexistent one.
  if (!auth) {
    if (method === 'POST') {
      sendHtml(res, 401, renderSessionExpiredPage());
      return;
    }
    const next = validateRedirectTo(url.pathname);
    sendRedirect(res, `/login?redirect_to=${encodeURIComponent(next)}`, 303);
    return;
  }
  const slug = seg[1];
  const workspace = await store.resolveWorkspace(slug);
  if (!workspace) {
    sendHtml(res, 404, renderMessagePage('Not found', 'That workspace does not exist.', { link: '/', linkLabel: 'Your workspaces' }));
    return;
  }
  setRequestWorkspace(res, workspace);
  const member = await store.getMembership(workspace.id, auth.user.id);
  if (!member) {
    sendHtml(res, 404, renderMessagePage('Not found', 'That page does not exist.', { link: '/', linkLabel: 'Your workspaces' }));
    return;
  }
  const isOwner = member.role === 'owner';
  const actor = auth.user.email || auth.user.id;
  const base = `/w/${encodeURIComponent(workspace.slug)}`;
  const ctx = {
    hosted: true,
    base,
    csrf: auth.session.csrf_token,
    user: auth.user,
    workspace,
    isOwner,
    member,
    product: hostOnly(req.headers.host) === FLOWS_HOST ? 'flows' : 'tasks',
  };
  const ws = store.forWorkspace(workspace.id);
  if (ctx.product === 'flows' && seg.length === 2) {
    sendRedirect(res, `${base}/flows`, 303);
    return;
  }
  ctx.sessionCtx = AUTH_ON
    ? { kind: 'session', viewerId: auth.user.id, memberRole: member.role, actor: auth.user.id }
    : null;
  ctx.mine = AUTH_ON ? parseMineParam(url) : false;
  if (AUTH_ON) {
    const sp = new URLSearchParams(url.search);
    if (ctx.mine) sp.delete('mine');
    else sp.set('mine', '1');
    const qs = sp.toString();
    ctx.mineHref = `${url.pathname}${qs ? `?${qs}` : ''}`;
    const queueRows = await ws.queueRows({ filter: 'all' });
    const nowMs = Date.now();
    const visibleOpen = (queueRows || []).filter((item) => (
      item.status === 'open'
      && (!item.deferred_until || !Number.isFinite(Date.parse(item.deferred_until)) || Date.parse(item.deferred_until) <= nowMs)
    ));
    ctx.decisionsBadge = ctx.mine
      ? visibleOpen.filter((item) => (item.assignee_user_id ?? null) === auth.user.id).length
      : visibleOpen.length;  }

  // Spaces owns workspace members and invites (outline §7). With the cutover flag
  // on, the old tenon pages redirect to Spaces and the tenon write paths are frozen
  // with 409 — no dual write. The legacy code below stays for rollback until M0.6.
  if (SPACES_MEMBERS_ON && seg[2] === 'settings' && seg[3] === 'members') {
    const target = `${SPACES_URL}/w/${encodeURIComponent(workspace.slug)}/members`;
    if (method === 'GET' || method === 'HEAD') {
      sendRedirect(res, target, 303);
      return;
    }
    res.setHeader('location', target);
    sendHtml(res, 409, renderMessagePage(
      'Members moved to Spaces',
      'Workspace members and invites are managed in Spaces now.',
      { link: target, linkLabel: 'Open members in Spaces' },
    ));
    return;
  }
  if (SPACES_MEMBERS_ON && seg[2] === 'invites') {
    const target = `${SPACES_URL}/w/${encodeURIComponent(workspace.slug)}/members`;
    if (method === 'GET' || method === 'HEAD') {
      sendRedirect(res, target, 303);
      return;
    }
    res.setHeader('location', target);
    sendHtml(res, 409, renderMessagePage(
      'Invites moved to Spaces',
      'Workspace members and invites are managed in Spaces now.',
      { link: target, linkLabel: 'Open members in Spaces' },
    ));
    return;
  }
  // Tasks settings stays on Tasks (Experiments switch); only the workspace
  // name/slug write moved to Spaces, so freeze POST /settings and let GET render.
  if (SPACES_MEMBERS_ON && seg.length === 3 && seg[2] === 'settings'
      && method !== 'GET' && method !== 'HEAD') {
    const target = `${SPACES_URL}/w/${encodeURIComponent(workspace.slug)}/settings`;
    res.setHeader('location', target);
    sendHtml(res, 409, renderMessagePage(
      'Workspace name and slug moved to Spaces',
      'Workspace name, slug, archive and delete are managed in Spaces now. Experiments stay in Tasks settings.',
      { link: target, linkLabel: 'Open settings in Spaces' },
    ));
    return;
  }
  // Keys M0: the unified workspace key is minted in Spaces (/w/:slug/keys).
  // This page stays as a read-only "Legacy keys" list (revoke for legacy keys
  // stays); creating a legacy key here is frozen.
  if (SPACES_MEMBERS_ON && seg[2] === 'settings' && seg[3] === 'keys'
      && seg.length === 4 && method !== 'GET' && method !== 'HEAD') {
    const target = `${SPACES_URL}/w/${encodeURIComponent(workspace.slug)}/keys`;
    res.setHeader('location', target);
    sendHtml(res, 409, renderMessagePage(
      'API keys moved to Spaces',
      'Create workspace keys in Spaces now.',
      { link: target, linkLabel: 'Open keys in Spaces' },
    ));
    return;
  }

  // /w/:slug/api/* — session-authenticated JSON for the UI: members picker and
  // viewer-relative filters. Mutations require the session CSRF token.
  if (seg[2] === 'api') {
    const apiSeg = ['api', ...seg.slice(3)];
    const sessionCtx = {
      kind: 'session',
      viewerId: auth.user.id,
      memberRole: member.role,
      actor: auth.user.id,
    };
    if (method === 'GET' || method === 'HEAD') {
      await dispatchApi(req, res, url, apiSeg, method, {
        ws,
        workspace,
        actorOverride: null,
        ctx: sessionCtx,
      });
      return;
    }
    checkSameOrigin(req);
    const csrfHeader = req.headers['x-csrf-token'] || req.headers['x-csrf'];
    const csrfValue = typeof csrfHeader === 'string' ? csrfHeader : '';
    if (csrfValue && !csrfMatches(auth.session.csrf_token, csrfValue)) {
      throw new HttpError(403, 'Invalid CSRF token', undefined, 'csrf');
    }
    await dispatchApi(req, res, url, apiSeg, method, {
      ws,
      workspace,
      actorOverride: auth.user.id,
      ctx: sessionCtx,
    });
    return;
  }

  // /w/:slug/ and /w/:slug
  if (seg.length === 2) {
    if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
    const html = await renderPage(ws, url, ctx);
    if (method === 'HEAD') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end();
    } else {
      sendHtml(res, 200, html);
    }
    return;
  }

  // /w/:slug/goals/new (must be matched before /w/:slug/goals/:id)
  if (seg[2] === 'goals' && seg[3] === 'new' && seg.length === 4) {
    if (method === 'POST') {
      checkSameOrigin(req);
      const form = await readFormBody(req);
      if (!csrfMatches(auth.session.csrf_token, form._csrf)) {
        throw new HttpError(403, 'Invalid CSRF token', undefined, 'csrf');
      }
      await handleNewGoalForm(res, ws, ctx, url, form, { actor });
      return;
    }
    if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
    const html = await renderNewGoalPage(ws, url, ctx);
    if (method === 'HEAD') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end();
    } else {
      sendHtml(res, 200, html);
    }
    return;
  }

  // /w/:slug/goals/:id
  if (seg[2] === 'goals' && seg.length === 4) {
    if (method === 'POST') {
      checkSameOrigin(req);
      const form = await readFormBody(req);
      if (!csrfMatches(auth.session.csrf_token, form._csrf)) {
        throw new HttpError(403, 'Invalid CSRF token', undefined, 'csrf');
      }
      const row = await ws.getGoalRow(seg[3]);
      if (!row) {
        sendHtml(res, 404, renderMessagePage('Not found', `No goal with id "${seg[3]}".`, { link: `${base}/`, linkLabel: 'Back' }));
        return;
      }
      if (isLockedGoal(row)) {
        const html = await renderGoalPage(ws, row, url, ctx, { error: 'This goal is locked. Pull forward mode is controlled by the workspace switch.' });
        sendHtml(res, 409, html);
        return;
      }
      await handleGoalContextForm(res, form, row, ws, ctx, url, { actor });
      return;
    }
    if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
    const row = await ws.getGoalRow(seg[3]);
    if (!row) {
      sendHtml(res, 404, renderMessagePage('Not found', `No goal with id "${seg[3]}".`, { link: `${base}/`, linkLabel: 'Back' }));
      return;
    }
    const html = await renderGoalPage(ws, row, url, ctx);
    if (method === 'HEAD') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end();
    } else {
      sendHtml(res, 200, html);
    }
    return;
  }

  // /w/:slug/goals/:id/kpis and /w/:slug/goals/:id/kpis/:kpiId/snapshots
  if (seg[2] === 'goals' && seg[4] === 'kpis' && (seg.length === 5 || (seg.length === 7 && seg[6] === 'snapshots'))) {
    if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
    checkSameOrigin(req);
    const form = await readFormBody(req);
    if (!csrfMatches(auth.session.csrf_token, form._csrf)) {
      throw new HttpError(403, 'Invalid CSRF token', undefined, 'csrf');
    }
    const row = await ws.getGoalRow(seg[3]);
    if (!row) {
      sendHtml(res, 404, renderMessagePage('Not found', `No goal with id "${seg[3]}".`, { link: `${base}/`, linkLabel: 'Back' }));
      return;
    }
    if (seg.length === 5) {
      await handleGoalKpiCreateForm(res, ws, ctx, row, form, url, { actor });
      return;
    }
    await handleGoalKpiSnapshotForm(res, ws, ctx, row, seg[5], form, url, { actor });
    return;
  }

  // /w/:slug/decisions, /w/:slug/work-log and /w/:slug/next-work
  if ((seg[2] === 'decisions' || seg[2] === 'work-log' || seg[2] === 'next-work') && seg.length === 3) {
    if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
    const html = seg[2] === 'decisions'
      ? await renderDecisionsPage(ws, url, ctx)
      : seg[2] === 'work-log'
        ? await renderWorkLogPage(ws, url, ctx)
        : await renderNextWorkPage(ws, url, ctx);
    if (method === 'HEAD') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end();
    } else {
      sendHtml(res, 200, html);
    }
    return;
  }

  // /w/:slug/flows — list, new, editor, runs placeholder, save/delete.
  if (seg[2] === 'flows') {
    const base = ctx.base;
    if (seg.length === 3) {
      if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
      const html = await renderFlowsListPage(ws, url, ctx);
      if (method === 'HEAD') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(); }
      else sendHtml(res, 200, html);
      return;
    }
    if (seg.length === 4 && seg[3] === 'new') {
      if (method === 'POST') {
        await handleFlowsCreateForm(req, res, url, ws, ctx, { hosted: true, csrf: auth.session.csrf_token });
        return;
      }
      if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
      const html = await renderNewFlowPage(ws, url, ctx);
      if (method === 'HEAD') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(); }
      else sendHtml(res, 200, html);
      return;
    }
    if (seg.length === 4 && seg[3] === 'runs') {
      if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
      const html = await renderAllFlowRunsPage(ws, url, ctx);
      if (method === 'HEAD') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(); }
      else sendHtml(res, 200, html);
      return;
    }
    const flowId = seg[3];
    if (seg.length === 4) {
      if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
      const html = await renderFlowEditorPage(ws, flowId, url, ctx);
      if (!html) {
        sendHtml(res, 404, renderMessagePage('Not found', `No flow with id "${flowId}".`, { link: `${base}/flows`, linkLabel: 'Back to Flows' }));
        return;
      }
      if (method === 'HEAD') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(); }
      else sendHtml(res, 200, html);
      return;
    }
    if (seg.length === 5 && seg[4] === 'runs') {
      if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
      const html = await renderFlowRunsPage(ws, flowId, url, ctx);
      if (!html) {
        sendHtml(res, 404, renderMessagePage('Not found', `No flow with id "${flowId}".`, { link: `${base}/flows`, linkLabel: 'Back to Flows' }));
        return;
      }
      if (method === 'HEAD') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(); }
      else sendHtml(res, 200, html);
      return;
    }
    if (seg.length === 6 && seg[4] === 'runs') {
      if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
      const html = await renderRunDetailPage(ws, flowId, seg[5], url, ctx);
      if (!html) {
        sendHtml(res, 404, renderMessagePage('Not found', `No run with id "${seg[5]}".`, { link: `${base}/flows/${encodeURIComponent(flowId)}/runs`, linkLabel: 'Back to Runs' }));
        return;
      }
      if (method === 'HEAD') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(); }
      else sendHtml(res, 200, html);
      return;
    }
    if (seg.length === 5 && seg[4] === 'save') {
      if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
      await handleFlowsSaveJson(req, res, ws, flowId, ctx, { hosted: true, csrf: auth.session.csrf_token });
      return;
    }
    if (seg.length === 5 && seg[4] === 'layout') {
      if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
      await handleFlowsLayoutJson(req, res, ws, flowId, ctx, { hosted: true, csrf: auth.session.csrf_token });
      return;
    }
    if (seg.length === 5 && seg[4] === 'visibility') {
      if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
      await handleFlowsVisibilityJson(req, res, ws, flowId, ctx, { hosted: true, csrf: auth.session.csrf_token, callerRole: String(member?.role || '').toLowerCase() || 'member' });
      return;
    }
    if (seg.length === 5 && seg[4] === 'delete') {
      if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
      await handleFlowsDeleteForm(req, res, url, ws, flowId, ctx, { hosted: true, csrf: auth.session.csrf_token });
      return;
    }
    if (seg.length === 5 && seg[4] === 'schedule') {
      if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
      await handleFlowsScheduleRequest(req, res, url, ws, flowId, ctx, { hosted: true, csrf: auth.session.csrf_token });
      return;
    }
    if (seg.length === 5 && seg[4] === 'requests') {
      if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
      await handleFlowsRequestJson(req, res, ws, flowId, ctx, { hosted: true, csrf: auth.session.csrf_token });
      return;
    }
    throw new HttpError(404, 'Not found');
  }

  // Add task form: POST /w/:slug/goals/:id/tasks (also /w/:slug/ui/goals/:id/tasks)
  const goalTaskGoalId = seg[2] === 'goals' && seg.length === 5 && seg[4] === 'tasks'
    ? seg[3]
    : seg[2] === 'ui' && seg[3] === 'goals' && seg.length === 6 && seg[5] === 'tasks'
      ? seg[4]
      : null;
  if (goalTaskGoalId) {
    if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
    checkSameOrigin(req);
    const contentType = String(req.headers['content-type'] || '').toLowerCase();
    let form;
    let files = [];
    let altTexts = [];
    try {
      if (contentType.startsWith('multipart/form-data')) {
        const parsed = await readMultipartForm(req);
        form = parsed.fields;
        files = parsed.files;
        altTexts = parsed.altTexts;
      } else {
        form = await readFormBody(req);
      }
    } catch (err) {
      if (err instanceof HttpError && [400, 413, 415].includes(err.status)) {
        const row = await ws.getGoalRow(goalTaskGoalId);
        if (row) {
          setRequestErrorCode(res, err.code || 'bad_request');
          const message = `${err.message} Re-select the images and try again.`;
          const html = await renderGoalPage(ws, row, url, ctx, { error: message, values: {} });
          sendHtml(res, 400, html);
          return;
        }
      }
      throw err;
    }
    if (!csrfMatches(auth.session.csrf_token, form._csrf)) {
      throw new HttpError(403, 'Invalid CSRF token', undefined, 'csrf');
    }
    const row = await ws.getGoalRow(goalTaskGoalId);
    if (!row) {
      sendHtml(res, 404, renderMessagePage('Not found', `No goal with id "${goalTaskGoalId}".`, { link: `${base}/`, linkLabel: 'Back' }));
      return;
    }
    if (isLockedGoal(row)) {
      const html = await renderGoalPage(ws, row, url, ctx, { error: 'This goal is locked. Pull forward mode is controlled by the workspace switch.' });
      sendHtml(res, 409, html);
      return;
    }
    try {
      const task = await createTaskFromGoalFormWithFiles(ws, row, form, auth, { files, altTexts });
      uiRedirect(res, `${base}/goals/${encodeURIComponent(row.id)}`, 'task_created', null, task.id);
    } catch (err) {
      if (err instanceof HttpError && [400, 409, 413, 415, 503].includes(err.status)) {
        setRequestErrorCode(res, err.code || 'bad_request');
        const message = err.status === 503
          ? err.message
          : files.length
            ? `${err.message} Your text is kept. Re-select the images and try again.`
            : err.message;
        const html = await renderGoalPage(ws, row, url, ctx, { error: message, values: form });
        sendHtml(res, 400, html);
        return;
      }
      throw err;
    }
    return;
  }

  // UI action-item forms: POST /w/:slug/ui/action-items/:id/{answer,defer,drop}
  if (seg[2] === 'ui' && seg[3] === 'action-items' && seg.length === 6 && ['answer', 'defer', 'drop'].includes(seg[5])) {
    if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
    checkSameOrigin(req);
    const form = await readFormBody(req);
    if (!csrfMatches(auth.session.csrf_token, form._csrf)) {
      throw new HttpError(403, 'Invalid CSRF token', undefined, 'csrf');
    }
    await handleHostedActionForm(req, res, form, seg[5], seg[4], ws, ctx, auth);
    return;
  }

  // Priority change: POST /w/:slug/ui/{goals,tasks}/:id/priority
  if (seg[2] === 'ui' && (seg[3] === 'goals' || seg[3] === 'tasks') && seg.length === 6 && seg[5] === 'priority') {
    if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
    checkSameOrigin(req);
    const form = await readFormBody(req);
    if (!csrfMatches(auth.session.csrf_token, form._csrf)) {
      throw new HttpError(403, 'Invalid CSRF token', undefined, 'csrf');
    }
    if (seg[3] === 'goals') {
      const priorityRow = await ws.getGoalRow(seg[4]);
      if (priorityRow && isLockedGoal(priorityRow)) {
        const html = await renderGoalPage(ws, priorityRow, url, ctx, { error: 'This goal is locked. Pull forward mode is controlled by the workspace switch.' });
        sendHtml(res, 409, html);
        return;
      }
    }
    await handlePriorityForm(res, form, seg[3] === 'goals' ? 'goal' : 'task', seg[4], ws, ctx, {
      base,
      actor,
      hosted: true,
    });
    return;
  }

  // Goal state change / edit: POST /w/:slug/ui/goals/:id/{state,edit}
  if (seg[2] === 'ui' && seg[3] === 'goals' && seg.length === 6 && (seg[5] === 'state' || seg[5] === 'edit')) {
    if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
    checkSameOrigin(req);
    const form = await readFormBody(req);
    if (!csrfMatches(auth.session.csrf_token, form._csrf)) {
      throw new HttpError(403, 'Invalid CSRF token', undefined, 'csrf');
    }
    const row = await ws.getGoalRow(seg[4]);
    if (!row) {
      sendHtml(res, 404, renderMessagePage('Not found', `No goal with id "${seg[4]}".`, { link: `${base}/`, linkLabel: 'Back' }));
      return;
    }
    if (isLockedGoal(row)) {
      const html = await renderGoalPage(ws, row, url, ctx, { error: 'This goal is locked. Pull forward mode is controlled by the workspace switch.' });
      sendHtml(res, 409, html);
      return;
    }
    if (seg[5] === 'state') {
      await handleGoalStateForm(res, form, row, ws, ctx, { actor, base });
    } else {
      await handleGoalEditForm(res, form, row, ws, ctx, url, { actor, base });
    }
    return;
  }

  // Bump a task to now: POST /w/:slug/ui/tasks/:id/bump
  if (seg[2] === 'ui' && seg[3] === 'tasks' && seg.length === 6 && seg[5] === 'bump') {
    if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
    checkSameOrigin(req);
    const form = await readFormBody(req);
    if (!csrfMatches(auth.session.csrf_token, form._csrf)) {
      throw new HttpError(403, 'Invalid CSRF token', undefined, 'csrf');
    }
    await handleBumpForm(res, form, seg[4], ws, {
      base,
      actor: auth.user.email || auth.user.id,
      sessionCtx: ctx.sessionCtx,
    });
    return;
  }

  // Task owner picker: POST /w/:slug/ui/tasks/:id/owner
  if (seg[2] === 'ui' && seg[3] === 'tasks' && seg.length === 6 && seg[5] === 'owner') {
    if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
    checkSameOrigin(req);
    const form = await readFormBody(req);
    if (!csrfMatches(auth.session.csrf_token, form._csrf)) {
      throw new HttpError(403, 'Invalid CSRF token', undefined, 'csrf');
    }
    const back = typeof form.return_to === 'string' && form.return_to.startsWith('/') ? form.return_to : `${base}/`;
    const idRaw = typeof form.owner_user_id === 'string' ? form.owner_user_id.trim() : '';
    const clear = form.clear === '1'
      || (!idRaw && (form.owner_email === undefined || String(form.owner_email).trim() === ''));
    const ownerRaw = clear ? '' : (idRaw || String(form.owner_email).trim());
    const body = clear
      ? { owner_user_id: null }
      : (ownerRaw.startsWith('usr_') ? { owner_user_id: ownerRaw } : { owner_email: ownerRaw });
    const sessionCtx = { kind: 'session', viewerId: auth.user.id, memberRole: member.role, actor: auth.user.id };
    try {
      await handlePatchTask(ws, seg[4], body, sessionCtx);
    } catch (err) {
      if (err instanceof HttpError && [400, 403, 404, 409].includes(err.status)) {
        sendHtml(res, err.status, renderMessagePage('Could not update owner', err.message, { link: back, linkLabel: 'Back' }));
        return;
      }
      throw err;
    }
    sendRedirect(res, back, 303);
    return;
  }

  // Action item assignee picker: POST /w/:slug/ui/action-items/:id/assign
  if (seg[2] === 'ui' && seg[3] === 'action-items' && seg.length === 6 && seg[5] === 'assign') {
    if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
    checkSameOrigin(req);
    const form = await readFormBody(req);
    if (!csrfMatches(auth.session.csrf_token, form._csrf)) {
      throw new HttpError(403, 'Invalid CSRF token', undefined, 'csrf');
    }
    const back = typeof form.return_to === 'string' && form.return_to.startsWith('/') ? form.return_to : `${base}/decisions`;
    const clear = form.clear === '1' || form.assignee_email === undefined || String(form.assignee_email).trim() === '';
    const assigneeRaw = clear ? '' : String(form.assignee_email).trim();
    const body = clear
      ? { assignee_user_id: null }
      : (assigneeRaw.startsWith('usr_') ? { assignee_user_id: assigneeRaw } : { assignee_email: assigneeRaw });
    const sessionCtx = { kind: 'session', viewerId: auth.user.id, memberRole: member.role, actor: auth.user.id };
    try {
      await handleAssignActionItem(ws, seg[4], body, sessionCtx);
    } catch (err) {
      if (err instanceof HttpError && [400, 403, 404, 409].includes(err.status)) {
        sendHtml(res, err.status, renderMessagePage('Could not update assignee', err.message, { link: back, linkLabel: 'Back' }));
        return;
      }
      throw err;
    }
    sendRedirect(res, back, 303);
    return;
  }

  // /w/:slug/export — signed-in member's own data export (account, membership,
  // invites they created, and this workspace's content). Session-authenticated
  // so a person does not need to create or know about an API key.
  if (seg[2] === 'export' && seg.length === 3) {
    if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
    const payload = await buildUserExport({ ws, workspace, user: auth.user, membership: member });
    const body = JSON.stringify(payload, null, 2);
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'content-disposition': `attachment; filename="tenon-export-${workspace.slug}.json"`,
      'content-length': Buffer.byteLength(body),
    });
    res.end(method === 'HEAD' ? undefined : body);
    return;
  }

  // /w/:slug/settings/pull-forward/enable|disable (owner only)
  if (seg[2] === 'settings' && seg[3] === 'pull-forward' && seg.length === 5
      && (seg[4] === 'enable' || seg[4] === 'disable')) {
    if (!isOwner) {
      sendHtml(res, 403, renderMessagePage('Forbidden', 'Only workspace owners can change workspace settings.', { link: `${base}/`, linkLabel: 'Back' }));
      return;
    }
    if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
    checkSameOrigin(req);
    const form = await readFormBody(req);
    if (!csrfMatches(auth.session.csrf_token, form._csrf)) {
      throw new HttpError(403, 'Invalid CSRF token', undefined, 'csrf');
    }
    await handlePullForwardToggleForm(res, {
      ws,
      workspace,
      ctx,
      action: seg[4],
      form,
      actor,
    });
    return;
  }

  // /w/:slug/settings/reports and /w/:slug/settings/reports/preview (owner only)
  if (seg[2] === 'settings' && seg[3] === 'reports') {
    if (!isOwner) {
      sendHtml(res, 403, renderMessagePage('Forbidden', 'Only workspace owners can change report settings.', { link: `${base}/`, linkLabel: 'Back' }));
      return;
    }
    if (seg.length === 4 && (method === 'GET' || method === 'HEAD')) {
      const schedule = await loadWorkLogSchedule(ws, workspace, ctx);
      const goals = await ws.listGoals();
      const html = await renderWorkLogSettingsPage(workspace, ctx, { schedule, goals });
      if (method === 'HEAD') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end();
      } else {
        sendHtml(res, 200, html);
      }
      return;
    }
    if (seg.length === 4 && method === 'POST') {
      checkSameOrigin(req);
      const rawForm = await readFormBodyList(req);
      const form = {};
      for (const [key, values] of Object.entries(rawForm)) form[key] = values.length > 1 ? values : values[0];
      form.goal_ids = rawForm.goal_ids || [];
      if (!csrfMatches(auth.session.csrf_token, form._csrf)) {
        throw new HttpError(403, 'Invalid CSRF token', undefined, 'csrf');
      }
      await handleWorkLogSettingsForm(req, res, ws, workspace, ctx, form, url);
      return;
    }
    if (seg.length === 5 && seg[4] === 'preview' && (method === 'GET' || method === 'HEAD')) {
      const schedule = await loadWorkLogSchedule(ws, workspace, ctx);
      const pack = await loadWorkLogPreviewPack(ws, workspace, schedule);
      const html = await renderWorkLogPreviewPage(workspace, ctx, { schedule, pack });
      if (method === 'HEAD') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end();
      } else {
        sendHtml(res, 200, html);
      }
      return;
    }
    if (seg.length === 5 && seg[4] === 'send-now' && method === 'POST') {
      checkSameOrigin(req);
      const form = await readFormBody(req);
      if (!csrfMatches(auth.session.csrf_token, form._csrf)) {
        throw new HttpError(403, 'Invalid CSRF token', undefined, 'csrf');
      }
      const schedule = await loadWorkLogSchedule(ws, workspace, ctx);
      const goals = await ws.listGoals();
      const renderWith = async (sendNow, status = 200) => {
        const runs = schedule?.id
          ? await store.forWorkspace(workspace.id).listReportRuns({ scheduleId: schedule.id, limit: 10 })
          : [];
        const html = await renderWorkLogSettingsPage(workspace, ctx, { schedule, goals, runs, sendNow });
        sendHtml(res, status, html);
      };
      if (form.confirm !== '1' && form.force !== '1') {
        await renderWith({ stage: 'confirm' });
        return;
      }
      try {
        const result = await handleSendReportNow(ws, workspace, {
          force: form.force === '1',
          now: new Date().toISOString(),
        });
        await renderWith({ stage: 'done', run: result.run, created: result.created });
        return;
      } catch (err) {
        if (err instanceof HttpError && err.code === 'duplicate_warning') {
          const existingId = err.details?.existing_run_id || err.details?.existing_run?.id || '';
          await renderWith({ stage: 'duplicate', existingRunId: existingId }, 409);
          return;
        }
        if (err instanceof HttpError && [400, 409].includes(err.status)) {
          await renderWith({ stage: 'error', message: err.message }, err.status);
          return;
        }
        throw err;
      }
    }
  }

  // /w/:slug/settings (owner only)
  if (seg[2] === 'settings' && seg.length === 3) {
    if (!isOwner) {
      sendHtml(res, 403, renderMessagePage('Forbidden', 'Only workspace owners can change workspace settings.', { link: `${base}/`, linkLabel: 'Back' }));
      return;
    }
    if (method === 'GET' || method === 'HEAD') {
      const runs = await ws.listReportRuns({ limit: 20 });
      const html = await renderSettingsPage(workspace, ctx, { flash: await flashHtml(ws, url), runs });
      if (method === 'HEAD') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end();
      } else {
        sendHtml(res, 200, html);
      }
      return;
    }
    if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
    checkSameOrigin(req);
    const form = await readFormBody(req);
    if (!csrfMatches(auth.session.csrf_token, form._csrf)) {
      throw new HttpError(403, 'Invalid CSRF token', undefined, 'csrf');
    }
    const submittedName = form.name;
    const submittedSlug = form.slug === undefined ? workspace.slug : form.slug;
    let norm;
    try {
      norm = normalizeWorkspaceRename({ name: submittedName, slug: submittedSlug });
    } catch (err) {
      if (err instanceof HttpError && err.status === 400) {
        setRequestErrorCode(res, err.code || 'form_invalid');
        const html = await renderSettingsPage(workspace, ctx, {
          error: err.message,
          values: { name: String(submittedName ?? ''), slug: String(submittedSlug ?? '') },
          runs: await ws.listReportRuns({ limit: 20 }),
        });
        sendHtml(res, 400, html);
        return;
      }
      throw err;
    }
    let updated;
    try {
      updated = await store.renameWorkspace(workspace.id, {
        name: norm.name, slug: norm.slug, now: nowIso(),
      });
    } catch (err) {
      if (err instanceof HttpError && err.status === 409 && err.code === 'slug_taken') {
        setRequestErrorCode(res, err.code || 'slug_taken');
        sendHtml(res, 409, await renderSettingsPage(workspace, ctx, {
          error: err.message,
          values: norm,
          runs: await ws.listReportRuns({ limit: 20 }),
        }));
        return;
      }
      throw err;
    }
    await auditEvent(req, {
      workspaceId: workspace.id,
      actor,
      action: 'workspace.rename',
      target: workspace.id,
      metadata: {
        old_name: workspace.name,
        old_slug: workspace.slug,
        new_name: updated.name,
        new_slug: updated.slug,
      },
    });
    sendRedirect(res, `/w/${encodeURIComponent(updated.slug)}/`, 303);
    return;
  }

  // /w/:slug/settings/keys
  if (seg[2] === 'settings' && seg[3] === 'keys') {
    if (seg.length === 4 && (method === 'GET' || method === 'HEAD')) {
      const canManageKeys = member && ['owner', 'admin'].includes(String(member.role || '').toLowerCase());
      if (!canManageKeys) {
        sendHtml(res, 403, renderMessagePage(
          'Forbidden',
          'Only workspace owners or admins can manage API keys.',
          { link: `${base}/`, linkLabel: 'Back' },
        ));
        return;
      }
      const prefillLabel = String(url.searchParams.get('label') || '').trim().slice(0, 100);
      const html = await renderKeysPage(workspace, ctx, { prefillLabel });
      if (method === 'HEAD') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end();
      } else {
        sendHtml(res, 200, html);
      }
      return;
    }
    if (seg.length === 4 && method === 'POST') {
      checkSameOrigin(req);
      const form = await readFormBody(req);
      if (!csrfMatches(auth.session.csrf_token, form._csrf)) {
        throw new HttpError(403, 'Invalid CSRF token', undefined, 'csrf');
      }
      const label = String(form.label || '').trim();
      if (!label) throw new HttpError(400, 'label is required');
      if (label.length > 100) throw new HttpError(400, 'label is too long (max 100 chars)');
      const selectedScopes = [];
      if (form.scope_flows_read === '1') selectedScopes.push('flows:read');
      if (form.scope_flows_write === '1') selectedScopes.push('flows:write');
      const scopes = selectedScopes.length ? selectedScopes : null;
      if (workspace.purging_at) {
        throw new HttpError(409, 'Workspace is being purged', undefined, 'workspace_purging');
      }
      const generated = generateApiKey();
      const now = nowIso();
      const keyId = newId('key');
      await store.createApiKey({
        id: keyId,
        workspaceId: workspace.id,
        keyHash: generated.keyHash,
        prefix: generated.prefix,
        label,
        scopes,
        createdBy: actor,
        now,
      });
      await auditEvent(req, {
        workspaceId: workspace.id,
        actor,
        action: 'key.create',
        target: keyId,
        metadata: { prefix: generated.prefix, label, scopes },
      });
      const html = await renderKeysPage(workspace, ctx, { createdKey: generated.key });
      sendHtml(res, 201, html);
      return;
    }
    if (seg.length === 6 && seg[4] && seg[5] === 'revoke' && method === 'POST') {
      checkSameOrigin(req);
      const form = await readFormBody(req);
      if (!csrfMatches(auth.session.csrf_token, form._csrf)) {
        throw new HttpError(403, 'Invalid CSRF token', undefined, 'csrf');
      }
      const existingKeys = await store.listApiKeys(workspace.id);
      const target = existingKeys.find((k) => k.id === seg[4]);
      if (!target) throw new HttpError(404, 'API key not found');
      if (!isOwner && target.created_by !== auth.user.email && target.created_by !== auth.user.id) {
        sendHtml(res, 403, renderMessagePage('Forbidden', 'Members can only revoke keys they created.', { link: `${base}/settings/keys`, linkLabel: 'Back' }));
        return;
      }
      await store.revokeApiKey(workspace.id, seg[4], { now: nowIso() });
      await auditEvent(req, {
        workspaceId: workspace.id,
        actor,
        action: 'key.revoke',
        target: seg[4],
        metadata: { prefix: target.prefix || null, label: target.label || null },
      });
      sendRedirect(res, `${base}/settings/keys`, 303);
      return;
    }
  }

  // /w/:slug/settings/members (owner only)
  if (seg[2] === 'settings' && seg[3] === 'members') {
    if (!isOwner) {
      sendHtml(res, 403, renderMessagePage('Forbidden', 'Only workspace owners can manage members.', { link: `${base}/`, linkLabel: 'Back' }));
      return;
    }
    if (seg.length === 4 && (method === 'GET' || method === 'HEAD')) {
      const html = await renderMembersPage(workspace, ctx);
      if (method === 'HEAD') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end();
      } else {
        sendHtml(res, 200, html);
      }
      return;
    }
    if (seg.length === 6 && seg[5] === 'role' && method === 'POST') {
      checkSameOrigin(req);
      const form = await readFormBody(req);
      if (!csrfMatches(auth.session.csrf_token, form._csrf)) {
        throw new HttpError(403, 'Invalid CSRF token', undefined, 'csrf');
      }
      const before = await store.getMembership(workspace.id, seg[4]);
      await store.setMemberRole(workspace.id, seg[4], form.role, { now: nowIso() });
      await auditEvent(req, {
        workspaceId: workspace.id,
        actor,
        action: 'member.role',
        target: seg[4],
        metadata: { old_role: before?.role ?? null, new_role: form.role },
      });
      sendRedirect(res, `${base}/settings/members`, 303);
      return;
    }
    if (seg.length === 6 && seg[5] === 'remove' && method === 'POST') {
      checkSameOrigin(req);
      const form = await readFormBody(req);
      if (!csrfMatches(auth.session.csrf_token, form._csrf)) {
        throw new HttpError(403, 'Invalid CSRF token', undefined, 'csrf');
      }
      const removal = await store.removeMember(workspace.id, seg[4]);
      await auditEvent(req, {
        workspaceId: workspace.id,
        actor,
        action: 'member.remove',
        target: seg[4],
        metadata: { revoked_sessions: removal?.revoked_sessions ?? null },
      });
      sendRedirect(res, `${base}/settings/members`, 303);
      return;
    }
  }

  // /w/:slug/invites (owner only)
  if (seg[2] === 'invites') {
    if (!isOwner) {
      sendHtml(res, 403, renderMessagePage('Forbidden', 'Only workspace owners can manage invites.', { link: `${base}/`, linkLabel: 'Back' }));
      return;
    }
    if (seg.length === 3 && (method === 'GET' || method === 'HEAD')) {
      const html = await renderInvitesPage(workspace, {
        ...ctx,
        createdInviteId: url.searchParams.get('created'),
        inviteEmailEnabled: INVITE_EMAIL_ENABLED,
      });
      if (method === 'HEAD') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end();
      } else {
        sendHtml(res, 200, html);
      }
      return;
    }
    if (seg.length === 3 && method === 'POST') {
      checkSameOrigin(req);
      const form = await readFormBody(req);
      if (!csrfMatches(auth.session.csrf_token, form._csrf)) {
        throw new HttpError(403, 'Invalid CSRF token', undefined, 'csrf');
      }
      const email = String(form.email || '').trim().toLowerCase();
      if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        throw new HttpError(400, 'A valid email is required');
      }
      const role = form.role === 'owner' ? 'owner' : 'member';
      const inviteLimit = await store.hitRateLimit({
        key: `invite-create:user:${auth.user.id}`,
        windowMs: 60_000,
        max: 20,
        now: nowIso(),
      });
      if (!inviteLimit.allowed) {
        const err = new HttpError(
          429,
          'Too many invites created',
          { retry_after: inviteLimit.retryAfter },
          'rate_limited'
        );
        err.headers = { 'Retry-After': String(inviteLimit.retryAfter) };
        throw err;
      }
      const invite = await store.createInvite(workspace.id, {
        id: newId('inv'),
        email,
        role,
        invitedBy: actor,
        now: nowIso(),
      });
      await auditEvent(req, {
        workspaceId: workspace.id,
        actor,
        action: 'invite.create',
        target: invite?.id ?? null,
        metadata: { email, role, expires_at: invite?.expires_at ?? null },
      });
      await deliverInviteEmail({
        emailer: inviteEmailer,
        store,
        workspaceId: workspace.id,
        workspaceName: workspace.name || workspace.slug,
        invite,
        inviteLink: `${SITE_URL}/`,
        actor,
        ip: clientIp(req, { trustProxy: TRUST_PROXY }),
        requestId: req.tenonRequestId || null,
        logger: console,
      });
      sendRedirect(res, `${base}/invites?created=${encodeURIComponent(invite.id)}`, 303);
      return;
    }
    if (seg.length === 5 && seg[4] === 'revoke' && method === 'POST') {
      checkSameOrigin(req);
      const form = await readFormBody(req);
      if (!csrfMatches(auth.session.csrf_token, form._csrf)) {
        throw new HttpError(403, 'Invalid CSRF token', undefined, 'csrf');
      }
      await store.revokeInvite(workspace.id, seg[3], { now: nowIso() });
      await auditEvent(req, {
        workspaceId: workspace.id,
        actor,
        action: 'invite.revoke',
        target: seg[3],
      });
      sendRedirect(res, `${base}/invites`, 303);
      return;
    }
  }

  throw new HttpError(404, 'Not found');
}

async function authenticateApiKey(req) {
  const token = parseBearerToken(req);
  if (!token) throw unauthorizedError();
  const m = /^(tnn_[A-Za-z0-9]{8})_[A-Za-z0-9]{32}$/.exec(token);
  if (!m) throw unauthorizedError();
  const prefix = m[1];
  const hash = hashApiKey(token);

  // Keys M0.2 dual-accept: check the unified workspace_keys store first.
  // A unified-store read failure fails closed (503) and never falls through
  // to legacy keys. If any unified row carries the prefix, the token must
  // match one of those hashes; a mismatch is a rejection, not a fallback.
  let unified = [];
  try {
    unified = await store.findWorkspaceKeysByPrefix(prefix);
  } catch (err) {
    console.error('[keys] workspace_keys lookup failed:', err && err.message ? err.message : String(err));
    throw new HttpError(503, 'Key store unavailable', undefined, 'key_store_unavailable');
  }
  if (Array.isArray(unified) && unified.length > 0) {
    let matched = null;
    for (const candidate of unified) {
      if (candidate && typeof candidate.key_hash === 'string' && safeEqual(candidate.key_hash, hash)) {
        matched = candidate;
        break;
      }
    }
    if (!matched) throw unauthorizedError();
    if (matched.revoked_at) throw unauthorizedError();
    matched.key_source = 'unified';
    return matched;
  }

  // No unified row for this prefix: fall through to the legacy api_keys store.
  const candidates = await store.findApiKeysByPrefix(prefix);
  let key = null;
  for (const candidate of candidates) {
    if (candidate.key_hash && safeEqual(String(candidate.key_hash), hash)) {
      key = candidate;
      break;
    }
  }
  if (!key || key.revoked_at) throw unauthorizedError();
  key.key_source = 'legacy';
  return key;
}

// api_keys.scopes is nullable: null/absent = full access for legacy keys
// (back-compat, accepted risk through 2027-03-31). Malformed values fail closed
// as an empty scope list. Unified workspace keys never get full access.
function parseKeyScopes(raw) {
  if (raw === null || raw === undefined) return null;
  if (Array.isArray(raw)) return raw.map(String);
  if (typeof raw === 'string') {
    if (!raw.trim()) return null;
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed.map(String) : [];
    } catch {
      return [];
    }
  }
  return [];
}

const READ_SCOPE_IMPLIED_BY_WRITE = {
  'tasks:read': 'tasks:write',
};

function keyHasScope(key, scope) {
  if (!key) return true;
  const scopes = parseKeyScopes(key.scopes);
  if (scopes === null) return key.key_source !== 'unified';
  if (scopes.includes(scope)) return true;
  const writer = READ_SCOPE_IMPLIED_BY_WRITE[scope];
  return Boolean(writer && scopes.includes(writer));
}

function requireKeyScope(key, scope) {
  if (!key) return;
  if (!keyHasScope(key, scope)) {
    throw new HttpError(403, 'Insufficient scope', { required_scope: scope }, 'insufficient_scope');
  }
}

function requireFlowsScope(key, scope) {
  requireKeyScope(key, scope);
}

// Report routes are in the explicit scope map: unscoped (full-access) legacy keys
// keep access; a scoped key needs reports:read / reports:write (WL-1/WL-5).
function requireReportScope(key, scope) {
  requireKeyScope(key, scope);
}

async function authorizeHostedApiRequest(req, res, method, { countWrite } = {}) {
  // Per-IP failed-auth budget is checked before any Firestore read so bogus keys
  // cannot amplify reads.
  const ip = clientIp(req, { trustProxy: TRUST_PROXY });
  const authCheck = apiAuthFailureLimiter.peek(ip);
  if (!authCheck.allowed) {
    res.setHeader('Retry-After', String(authCheck.retryAfter));
    throw new HttpError(429, 'Too many failed authentication attempts', { retry_after: authCheck.retryAfter }, 'rate_limited');
  }
  let key;
  try {
    key = await authenticateApiKey(req);
  } catch (err) {
    if (err instanceof HttpError && err.status === 401) apiAuthFailureLimiter.hit(ip);
    throw err;
  }
  const reqLimit = apiRequestLimiter.hit(`key:${key.id}`);
  if (!reqLimit.allowed) {
    res.setHeader('Retry-After', String(reqLimit.retryAfter));
    throw new HttpError(429, 'Rate limit exceeded', { retry_after: reqLimit.retryAfter }, 'rate_limited');
  }
  const isWrite = countWrite === undefined
    ? !['GET', 'HEAD', 'OPTIONS'].includes(method)
    : countWrite;
  if (isWrite) {
    const writeLimit = apiWriteLimiter.hit(`key:${key.id}`);
    if (!writeLimit.allowed) {
      res.setHeader('Retry-After', String(writeLimit.retryAfter));
      throw new HttpError(429, 'Write rate limit exceeded', { retry_after: writeLimit.retryAfter }, 'rate_limited');
    }
  }
  const assertedRaw = req.headers['x-tenon-workspace'];
  if (typeof assertedRaw === 'string' && assertedRaw.trim()) {
    const asserted = await store.resolveWorkspace(assertedRaw.trim());
    if (!asserted || asserted.id !== key.workspace_id) {
      throw new HttpError(403, 'workspace_mismatch', undefined, 'workspace_mismatch');
    }
  }
  // Unified keys check archived/purge state from a fresh workspace read: the
  // resolveWorkspace metadata cache can be up to 30s stale when Spaces archives
  // a workspace on another service, and an archived workspace must 403
  // immediately. Legacy keys keep the cached path unchanged.
  const workspace = key.key_source === 'unified'
    ? await store.resolveWorkspace(key.workspace_id, { fresh: true })
    : await store.resolveWorkspace(key.workspace_id);
  if (!workspace) throw unauthorizedError();
  setRequestWorkspace(res, workspace);
  // SEC-02: a workspace being purged rejects key-authenticated traffic so a
  // concurrent writer cannot race the service purge snapshot.
  if (workspace.purging_at) {
    throw new HttpError(403, 'Workspace is being purged', undefined, 'workspace_purging');
  }
  if (workspace.archived_at) {
    throw new HttpError(403, 'Workspace is archived', undefined, 'workspace_archived');
  }
  const nowMs = Date.now();
  if (!key.last_used_at || nowMs - Date.parse(key.last_used_at) >= API_KEY_TOUCH_MS) {
    if (key.key_source === 'unified') {
      await store.touchWorkspaceKey(key.id, { now: nowIso() });
    } else {
      await store.touchApiKey(key.id, { now: nowIso() });
    }
  }
  const ws = store.forWorkspace(workspace.id);
  // Stable, non-user-chosen key identity; the label is metadata only.
  const actorOverride = `key:${key.prefix || key.id}`;
  return { key, workspace, ws, actorOverride };
}

async function handleHostedApi(req, res, url, seg, method) {
  const { key, ws, workspace, actorOverride } = await authorizeHostedApiRequest(req, res, method);
  await dispatchApi(req, res, url, seg, method, {
    ws,
    workspace,
    actorOverride,
    key,
    ctx: { kind: 'key', actor: actorOverride },
  });
}

// Flows showcase spec §3: only workspace owners/admins may toggle is_public or
// import. Session callers carry memberRole; key callers resolve key.created_by to a
// user + membership. Legacy/test keys with no resolvable user stay full-access.
async function resolveFlowCallerContext({ workspace, key, ctx, actorOverride }) {
  let callerRole = null;
  let importer = null;
  if (ctx && typeof ctx.memberRole === 'string' && ctx.memberRole) {
    callerRole = roleLower(ctx.memberRole);
    importer = ctx.actor || ctx.viewerId || actorOverride || null;
    return { callerRole, importer };
  }
  if (key) {
    const createdBy = typeof key.created_by === 'string' ? key.created_by.trim() : '';
    if (createdBy) {
      let user = null;
      try {
        user = createdBy.includes('@')
          ? await store.getUserByEmail(createdBy)
          : await store.getUser(createdBy);
      } catch { /* unresolved */ }
      if (user) {
        importer = user.email || user.id;
        if (workspace) {
          const member = await store.getMembership(workspace.id, user.id);
          if (member && member.role) callerRole = roleLower(member.role);
          else if (workspace.owner_user_id && workspace.owner_user_id === user.id) callerRole = 'owner';
          else callerRole = 'member';
        }
      } else {
        importer = createdBy;
      }
    }
    if (!importer) importer = actorOverride || 'api';
    // Fail closed (Cipher F2): a key whose creator cannot be resolved to a user +
    // membership (deleted account, legacy key with created_by null) gets no role and is
    // denied is_public/import. Legacy full-scope keys keep full flow access, not owner.
    return { callerRole, importer };
  }
  // Self-hosted / auth-off mode has no key and no memberships: the single local
  // operator is the owner.
  return { callerRole: 'owner', importer: actorOverride || 'api' };
}

async function handleHostedMcp(req, res, method) {
  const { key, workspace, ws, actorOverride } = await authorizeHostedApiRequest(req, res, method, { countWrite: false });
  await handleMcp(req, res, method, { ws, workspace, actorOverride, key });
}

// --- Public changelog (spec v1 §2-§3) ----------------------------------------
//
// GET is public, no auth, published entries only, newest first, optional
// ?product= filter, ETag + 60s public cache. POST is bearer-only with the
// dedicated writer key (TENON_CHANGELOG_KEY, constant-time compare; 503 when
// unset) and is idempotent on id: 201 new, 200 identical, 409 different content.
function ifNoneMatchMatches(header, etag) {
  if (typeof header !== 'string' || !header.trim()) return false;
  return header.split(',').some((raw) => {
    const tag = raw.trim();
    if (tag === '*') return true;
    return tag === etag || tag.replace(/^W\//, '') === etag;
  });
}

function authorizeChangelogWrite(req, res) {
  const configuredKey = typeof process.env.TENON_CHANGELOG_KEY === 'string'
    ? process.env.TENON_CHANGELOG_KEY.trim()
    : '';
  if (!configuredKey) {
    throw new HttpError(503, 'Changelog writes are not configured', undefined, 'changelog_unconfigured');
  }
  const token = parseBearerToken(req);
  if (!token || !safeEqual(token, configuredKey)) {
    res.setHeader('www-authenticate', 'Bearer');
    throw new HttpError(401, 'Unauthorized', undefined, 'unauthorized');
  }
}

async function handleChangelogApi(req, res, url, method, entryId = null) {
  if (method === 'GET' || method === 'HEAD') {
    const product = url.searchParams.get('product');
    const entries = await changelogService.list({ product });
    const body = JSON.stringify({ entries }, null, 2);
    const etag = changelogEtag(entries);
    const cacheControl = 'public, max-age=60';
    if (ifNoneMatchMatches(req.headers['if-none-match'], etag)) {
      res.writeHead(304, { 'cache-control': cacheControl, etag });
      res.end();
      return;
    }
    const headers = {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': cacheControl,
      etag,
      'content-length': Buffer.byteLength(body),
    };
    if (method === 'HEAD') {
      res.writeHead(200, headers);
      res.end();
      return;
    }
    res.writeHead(200, headers);
    res.end(body);
    return;
  }
  if (entryId !== null) {
    if (method !== 'PATCH') throw new HttpError(405, 'Method not allowed');
    authorizeChangelogWrite(req, res);
    requireJsonContentType(req);
    const body = await readBody(req);
    const result = await changelogService.retag({
      id: entryId,
      product: body && typeof body === 'object' ? body.product : undefined,
    });
    sendJson(res, result.status, {
      entry: result.entry,
      changed: result.changed,
      deduped: result.deduped,
    });
    return;
  }
  if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
  authorizeChangelogWrite(req, res);
  requireJsonContentType(req);
  const body = await readBody(req);
  const result = await changelogService.create(body);
  sendJson(res, result.status, { entry: result.entry, deduped: result.deduped });
}

// --- Spaces -> tenon.page service endpoints (M0.6, service token only) -----
//
// Spaces calls these with a sp2 token signed by SPACES_SSO_KEY. The actor is
// re-checked against the shared members collection: owner for purge, owner/admin
// for export and keys. `keepRegistry` leaves workspaces/slugs/members/invites/users
// to Spaces (the single writer) so the purge ordering stays in one place.
async function authorizeTenonServiceOp(req, res, op) {
  const headerToken = parseBearerToken(req)
    || (typeof req.headers['x-spaces-service-token'] === 'string'
      ? req.headers['x-spaces-service-token'].trim()
      : null);
  const verified = verifySpacesToTenonToken(headerToken, SPACES_SSO_KEY);
  if (!verified.ok) {
    res.setHeader('www-authenticate', 'Bearer');
    throw new HttpError(401, 'Unauthorized service token', { reason: verified.error }, 'service_auth_failed');
  }
  const claims = verified.claims;
  if (claims.op !== op) {
    throw new HttpError(400, 'Service token does not match this operation', undefined, 'token_mismatch');
  }
  const workspace = await store.resolveWorkspace(claims.workspace_id);
  if (!workspace) return { claims, workspace: null, member: null };
  setRequestWorkspace(res, workspace);
  const member = await store.getMembership(workspace.id, claims.actor_user_id);
  if (!member) {
    // SEC-07: fail closed whenever the workspace exists and the actor is not
    // an owner; already_gone is only for an absent registry.
    if (op === 'purge') {
      throw new HttpError(403, 'Only workspace owners can purge', undefined, 'forbidden');
    }
    throw new HttpError(404, 'Not found', undefined, 'not_found');
  }
  if (op === 'purge') {
    if (member.role !== 'owner') {
      throw new HttpError(403, 'Only workspace owners can purge', undefined, 'forbidden');
    }
  } else if (!['owner', 'admin'].includes(member.role)) {
    throw new HttpError(403, 'Only workspace owners or admins can perform this operation', undefined, 'forbidden');
  }
  return { claims, workspace, member };
}

function tenonKeyRecordOut(row) {
  return {
    id: row.id,
    prefix: row.prefix ?? null,
    label: row.label ?? null,
    created_by: row.created_by ?? null,
    created_at: row.created_at ?? null,
    last_used_at: row.last_used_at ?? null,
    revoked_at: row.revoked_at ?? null,
  };
}

function assertKeysWorkspaceMutable(workspace) {
  if (workspace.purging_at) {
    throw new HttpError(409, 'Workspace is being purged', undefined, 'workspace_purging');
  }
  if (workspace.archived_at) {
    throw new HttpError(409, 'Workspace is archived', undefined, 'workspace_archived');
  }
}

async function handleTenonServiceKeys(req, res, method, workspaceId, keyId, action) {
  const { claims, workspace } = await authorizeTenonServiceOp(req, res, 'keys');
  if (!workspace) throw new HttpError(404, 'Workspace not found', undefined, 'not_found');
  if (!action) {
    if (method === 'GET' || method === 'HEAD') {
      const keys = (await store.listApiKeys(workspace.id)).map(tenonKeyRecordOut);
      sendJson(res, 200, { keys });
      return;
    }
    if (method === 'POST') {
      assertKeysWorkspaceMutable(workspace);
      if (SPACES_MEMBERS_ON) {
        const target = `${SPACES_URL}/w/${encodeURIComponent(workspace.slug)}/keys`;
        throw new HttpError(
          410,
          'Legacy key minting is disabled; create workspace keys in Spaces',
          { target },
          'legacy_mint_disabled',
        );
      }
      requireJsonContentType(req);
      const body = await readBody(req);
      const label = typeof body.label === 'string' ? body.label.trim() : '';
      if (!label) throw new HttpError(400, 'label is required', undefined, 'label_required');
      if (label.length > 100) throw new HttpError(400, 'label is too long (max 100 chars)', undefined, 'label_too_long');
      const actor = claims.actor_email || claims.actor_user_id;
      const generated = generateApiKey();
      const now = nowIso();
      const created = await store.createApiKey({
        id: newId('key'),
        workspaceId: workspace.id,
        keyHash: generated.keyHash,
        prefix: generated.prefix,
        label,
        createdBy: actor,
        now,
      });
      await auditEvent(req, {
        workspaceId: workspace.id,
        actor,
        action: 'key.create',
        target: created.id,
        metadata: { prefix: generated.prefix, label },
      });
      sendJson(res, 201, { key: generated.key, key_record: tenonKeyRecordOut(created) });
      return;
    }
    throw new HttpError(405, 'Method not allowed');
  }
  if (action === 'revoke') {
    if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
    assertKeysWorkspaceMutable(workspace);
    const existing = (await store.listApiKeys(workspace.id)).find((k) => k.id === keyId);
    if (!existing) throw new HttpError(404, 'API key not found', undefined, 'not_found');
    const actor = claims.actor_email || claims.actor_user_id;
    const revoked = await store.revokeApiKey(workspace.id, keyId, { now: nowIso() });
    await auditEvent(req, {
      workspaceId: workspace.id,
      actor,
      action: 'key.revoke',
      target: keyId,
      metadata: { prefix: existing.prefix || null, label: existing.label || null },
    });
    sendJson(res, 200, { ok: true, key_record: tenonKeyRecordOut(revoked) });
    return;
  }
  throw new HttpError(404, 'Not found');
}

async function handleTenonServiceExport(req, res, method) {
  if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
  const { workspace } = await authorizeTenonServiceOp(req, res, 'export');
  if (!workspace) throw new HttpError(404, 'Workspace not found', undefined, 'not_found');
  const ws = store.forWorkspace(workspace.id);
  sendJson(res, 200, await handleExport(ws, workspace));
}

async function handleTenonServicePurge(req, res, method) {
  if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
  const { claims, workspace } = await authorizeTenonServiceOp(req, res, 'purge');
  requireJsonContentType(req);
  const body = await readBody(req);
  const headerKey = typeof req.headers['idempotency-key'] === 'string'
    ? req.headers['idempotency-key'].trim()
    : '';
  const bodyKey = typeof body.purge_id === 'string' ? body.purge_id.trim() : '';
  if (headerKey && bodyKey && headerKey !== bodyKey) {
    throw new HttpError(400, 'Idempotency-Key header and body purge_id differ', undefined, 'idempotency_conflict');
  }
  const purgeId = bodyKey || headerKey;
  if (!purgeId) throw new HttpError(400, 'purge_id is required', undefined, 'purge_id_required');
  if (purgeId.length > 200) throw new HttpError(400, 'purge_id is too long', undefined, 'invalid_request');
  if (!workspace) {
    return sendJson(res, 200, {
      ok: true,
      workspace_id: claims.workspace_id,
      purge_id: purgeId,
      already_gone: true,
      remaining: 0,
      deleted: {},
      audit_event_id: null,
    });
  }
  const result = await store.deleteWorkspace(workspace.id, {
    actor: claims.actor_email || claims.actor_user_id,
    requestId: (req.headers['x-request-id'] && String(req.headers['x-request-id'])) || null,
    keepRegistry: true,
  });
  sendJson(res, 200, {
    ok: true,
    workspace_id: workspace.id,
    purge_id: purgeId,
    already_gone: false,
    remaining: result.remaining ?? 0,
    deleted: result.deleted,
    audit_event_id: result.audit_event_id ?? null,
  });
}

function leadError(res, status, code, message, details) {
  const payload = { error: message, code };
  if (details !== undefined) payload.details = details;
  sendJson(res, status, payload);
}

// Validate a lead payload: flat JSON object, `source` required, every other key a
// scalar or array of strings. Returns { source, fields } or throws HttpError.
function validateLeadPayload(raw) {
  const bad = (field, message = 'invalid lead field') => new HttpError(400, message, { field }, 'invalid_lead');
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw bad('body');
  if (JSON.stringify(raw).length > LEAD_BODY_MAX_BYTES) {
    throw new HttpError(413, 'Lead payload too large', undefined, 'payload_too_large');
  }
  const source = typeof raw.source === 'string' ? raw.source.trim() : '';
  if (!source || !LEAD_SOURCE_RE.test(source)) throw bad('source');
  const fields = {};
  let count = 0;
  for (const [key, value] of Object.entries(raw)) {
    if (key === 'source') continue;
    if (!LEAD_KEY_RE.test(key)) throw bad(key);
    if (value === null || value === undefined) continue;
    if (typeof value === 'string') {
      if (value.length > 4000) throw bad(key);
      fields[key] = value;
    } else if (Array.isArray(value)) {
      if (value.length > 20) throw bad(key);
      const items = [];
      for (const item of value) {
        if (typeof item !== 'string' || item.length > 200) throw bad(key);
        items.push(item);
      }
      fields[key] = items;
    } else if (typeof value === 'number' || typeof value === 'boolean') {
      fields[key] = value;
    } else {
      throw bad(key);
    }
    count += 1;
  }
  if (count === 0) throw bad('fields');
  if (fields.email !== undefined) {
    const email = typeof fields.email === 'string' ? fields.email.trim() : '';
    if (!email || email.length > 254 || !LEAD_EMAIL_RE.test(email)) throw bad('email');
  }
  return { source, fields };
}

function leadFieldLines(fields) {
  const lines = [];
  for (const [key, value] of Object.entries(fields)) {
    const text = Array.isArray(value) ? value.join(', ') : String(value);
    lines.push(`${key}: ${text}`);
  }
  return lines;
}

// Build the one Tenon task a lead becomes. Hire leads follow the spec's title/project
// (tsk_41bc0deddcd6); BoxWith contact leads use their own title/project. Tenon tasks
// have no tags column, so the lead tag is the first line of the outcome.
function leadTaskFields(source, fields) {
  const lines = leadFieldLines(fields);
  const email = typeof fields.email === 'string' ? fields.email : '';
  const name = typeof fields.name === 'string' ? fields.name : '';
  const company = typeof fields.company === 'string' ? fields.company : '';
  const roles = Array.isArray(fields.roles) ? fields.roles.join(', ') : (typeof fields.roles === 'string' ? fields.roles : '');
  if (source === 'hire') {
    const roleLabel = roles || (typeof fields.role === 'string' ? fields.role : '') || 'unspecified roles';
    const title = `Hire lead: ${company || name || email || 'unknown company'} — ${roleLabel}`;
    return {
      title,
      project: 'hire',
      outcome: ['Tag: hire-lead', ...lines].join('\n'),
      owner_agent: LEADS_AGENT,
      created_by: 'lead-sink:hire',
    };
  }
  if (source === 'boxwith-contact') {
    const size = typeof fields.team_size === 'string' ? fields.team_size : '';
    const title = `BoxWith lead: ${email || name || 'unknown'}${size ? ` — ${size}` : ''}`;
    return {
      title,
      project: 'boxwith',
      outcome: ['Tag: boxwith-lead', ...lines].join('\n'),
      owner_agent: LEADS_AGENT,
      created_by: 'lead-sink:boxwith-contact',
    };
  }
  return {
    title: `Lead (${source}): ${name || email || 'new submission'}`,
    project: source,
    outcome: [`Tag: ${source}-lead`, ...lines].join('\n'),
    owner_agent: LEADS_AGENT,
    created_by: `lead-sink:${source}`,
  };
}

async function handleLeadSubmit(req, res) {
  if (!LEADS_SECRET) {
    leadError(res, 503, 'leads_not_configured', 'Lead sink is not configured');
    return;
  }
  const ip = clientIp(req, { trustProxy: TRUST_PROXY });
  const limit = leadsLimiter.hit(ip);
  if (!limit.allowed) {
    res.setHeader('Retry-After', String(limit.retryAfter));
    leadError(res, 429, 'rate_limited', 'Too many lead submissions');
    return;
  }
  const provided = String(req.headers['x-leads-secret'] || '');
  if (!provided || !safeEqual(provided, LEADS_SECRET)) {
    leadError(res, 401, 'unauthorized', 'Unauthorized');
    return;
  }
  const contentType = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  if (contentType !== 'application/json') {
    leadError(res, 415, 'unsupported_media_type', 'content-type must be application/json');
    return;
  }
  const declared = Number(req.headers['content-length'] || 0);
  if (Number.isFinite(declared) && declared > LEAD_BODY_MAX_BYTES) {
    leadError(res, 413, 'payload_too_large', 'Lead payload too large');
    return;
  }
  let raw;
  try {
    raw = await readBody(req);
  } catch (err) {
    if (err instanceof HttpError && err.status === 413) {
      leadError(res, 413, 'payload_too_large', 'Lead payload too large');
      return;
    }
    leadError(res, 400, 'invalid_lead', 'Invalid JSON body', { field: 'body' });
    return;
  }
  let validated;
  try {
    validated = validateLeadPayload(raw);
  } catch (err) {
    if (err instanceof HttpError) {
      leadError(res, err.status, err.code || 'invalid_lead', err.message, err.details);
      return;
    }
    throw err;
  }
  const workspace = await store.resolveWorkspace(LEADS_WORKSPACE);
  if (!workspace) {
    leadError(res, 503, 'leads_not_configured', 'Lead workspace is not configured');
    return;
  }
  const ws = store.forWorkspace(workspace.id);
  const fields = leadTaskFields(validated.source, validated.fields);
  const now = nowIso();
  const id = newId('tsk');
  try {
    await ws.createTask({
      id,
      fields: {
        title: fields.title.slice(0, 300),
        outcome: fields.outcome.slice(0, 8000),
        acceptance: null,
        state: 'scheduled',
        project: fields.project,
        goal_id: null,
        parent_id: null,
        goal_id_provided: false,
        project_provided: true,
        owner_agent: fields.owner_agent,
        owner_user_id: null,
        priority: 'medium',
        next_check_at: now,
        condition: null,
        timeout_at: null,
        needs_by: null,
        links: '[]',
        last_checked_at: null,
        created_by: fields.created_by,
      },
      actor: fields.created_by,
      now,
    });
  } catch (err) {
    console.error(JSON.stringify({ event: 'lead_store_failed', source: validated.source }));
    throw err;
  }
  console.log(JSON.stringify({ event: 'lead_received', source: validated.source, id }));
  sendJson(res, 201, { ok: true, id });
}

async function handleHosted(req, res, url, seg, method) {
  // Flows is its own product host. Deep links on the tasks host redirect there
  // with the workspace slug preserved.
  if (hostOnly(req.headers.host) === TASKS_HOST && seg[0] === 'w' && seg.length >= 3 && seg[2] === 'flows') {
    const status = (method === 'GET' || method === 'HEAD') ? 302 : 308;
    res.writeHead(status, {
      location: `${FLOWS_URL}${url.pathname}${url.search}`,
      'cache-control': 'no-store',
      'content-length': 0,
    });
    res.end();
    return;
  }
  // Public Flows read-only API/page (Flows showcase spec §3): unauthenticated,
  // GET/HEAD only, 404 when not public or archived.
  if (seg[0] === 'api' && seg[1] === 'public') {
    if (seg.length === 4 && seg[2] === 'flows') {
      await handlePublicFlowApi(req, res, seg[3], method);
      return;
    }
    // No other public API surface exists (in particular no public execute endpoint).
    throw new HttpError(404, 'Not found');
  }
  if (seg[0] === 'assets' && seg.length === 2 && seg[1] === 'flows-public.js') {
    if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
    res.writeHead(200, {
      'content-type': 'application/javascript; charset=utf-8',
      'cache-control': 'public, max-age=300',
      'content-length': Buffer.byteLength(PUBLIC_FLOWS_JS),
    });
    res.end(method === 'HEAD' ? undefined : PUBLIC_FLOWS_JS);
    return;
  }
  if (seg[0] === 'public' && seg.length === 3 && seg[1] === 'flows') {
    await handlePublicFlowPage(req, res, seg[2], method);
    return;
  }
  if (seg[0] === 'public' && seg.length === 4 && seg[1] === 'flows' && seg[3] === 'import') {
    await handlePublicFlowImport(req, res, seg[2]);
    return;
  }

  // Public crew preview/import lives in Spaces. Redirect before any session or
  // workspace membership check so the spec CTA works for signed-out visitors.
  const publicCrewTarget = tasksPublicCrewRedirect(req.headers.host, url);
  if (publicCrewTarget) {
    if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
    res.writeHead(302, {
      location: publicCrewTarget,
      'cache-control': 'no-store',
      'content-length': 0,
    });
    res.end();
    return;
  }

  // flows.tenon.page has no auth entry of its own: the OIDC binding cookie and the
  // callback live on tasks.tenon.page, so /login, /signup and the Google start
  // route hand off to the tasks-host login with an absolute return URL.
  if (hostOnly(req.headers.host) === FLOWS_HOST && (method === 'GET' || method === 'HEAD')) {
    const isLogin = seg.length === 1 && seg[0] === 'login';
    const isSignup = seg.length === 1 && seg[0] === 'signup';
    const isGoogleStart = seg.length === 3 && seg[0] === 'auth' && seg[1] === 'google' && seg[2] === 'start';
    if (isLogin || isSignup || isGoogleStart) {
      const requested = url.searchParams.get('redirect_to') || url.searchParams.get('next') || '/';
      let target;
      if (typeof requested === 'string' && /^https:\/\//i.test(requested)) {
        // Absolute only when it is an https URL on a tenon.page host.
        const abs = validateRedirectTo(requested);
        target = /^https:\/\//.test(abs) ? abs : `${FLOWS_URL}/`;
      } else if (typeof requested === 'string' && requested.startsWith('/')
          && !requested.startsWith('//') && !requested.includes('\\') && !requested.includes('..')) {
        // A relative path on the flows host: keep the path and query (e.g. /w/acme/flows?goal=g1).
        target = `${FLOWS_URL}${requested}`;
      } else {
        target = `${FLOWS_URL}/`;
      }
      // Already signed in on this host (shared cookie): go straight to the target.
      if (isLogin) {
        const existing = await loadSessionAuth(req);
        if (existing) {
          sendRedirect(res, target, 303);
          return;
        }
      }
      const entryOrigin = PUBLIC_URL || `https://${TASKS_HOST}`;
      const loginUrl = `${entryOrigin}/login?redirect_to=${encodeURIComponent(target)}`;
      sendRedirect(res, loginUrl, 303);
      return;
    }
  }

  // Lead sink (tsk_f57f03e860b1 / tsk_41bc0deddcd6): the BoxWith contact form and the
  // hire.tenon.page form forward their validated JSON here with the shared secret.
  // One sink, one contract; a lead is stored as one Tenon task before we answer 201.
  if (seg.length === 2 && seg[0] === 'api' && seg[1] === 'leads') {
    if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
    await handleLeadSubmit(req, res);
    return;
  }

  // Public routes.
  if (seg.length === 1 && seg[0] === 'health') {
    if (method !== 'GET') throw new HttpError(405, 'Method not allowed');
    sendJson(res, 200, { ok: true });
    return;
  }
  if (seg.length === 1 && seg[0] === 'login') {
    if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
    rateLimitLogin(req);
    const redirectTo = validateRedirectTo(url.searchParams.get('redirect_to') || url.searchParams.get('next') || '/');
    const auth = await loadSessionAuth(req);
    if (auth) {
      const sharedReady = migrateLegacySessionCookie(res, auth);
      // Loop guard: never bounce to another host unless it will receive the session
      // (shared cookie present or just set). Otherwise stay on this host.
      if (!isCrossHostRedirect(redirectTo, req) || sharedReady) {
        sendRedirect(res, redirectTo, 303);
      } else {
        sendRedirect(res, '/', 303);
      }
      return;
    }
    const html = renderLoginPage(redirectTo, { error: url.searchParams.get('error') === 'google', hosted: true });
    if (method === 'HEAD') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end();
    } else {
      sendHtml(res, 200, html);
    }
    return;
  }
  if (seg.length === 1 && seg[0] === 'signup') {
    if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
    rateLimitLogin(req);
    const redirectTo = validateRedirectTo(url.searchParams.get('redirect_to') || url.searchParams.get('next') || '/');
    const auth = await loadSessionAuth(req);
    if (auth) {
      const sharedReady = migrateLegacySessionCookie(res, auth);
      const memberships = await store.listUserWorkspaces(auth.user.id);
      if (memberships.length === 1) {
        sendRedirect(res, `/w/${encodeURIComponent(memberships[0].workspace.slug)}/`, 303);
      } else if (memberships.length === 0 && SPACES_MEMBERS_ON) {
        sendRedirect(res, '/auth/spaces?redirect_to=%2Fnew', 303);
      } else if (!isCrossHostRedirect(redirectTo, req) || sharedReady) {
        sendRedirect(res, redirectTo, 303);
      } else {
        sendRedirect(res, '/', 303);
      }
      return;
    }
    const html = renderSignupPage(redirectTo, { error: url.searchParams.get('error') === 'google', hosted: true });
    if (method === 'HEAD') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end();
    } else {
      sendHtml(res, 200, html);
    }
    return;
  }
  if (seg[0] === 'auth' && seg[1] === 'google' && seg[2] === 'start' && seg.length === 3) {
    await handleGoogleStart(req, res, url);
    return;
  }
  if (seg.length === 2 && seg[0] === 'auth' && seg[1] === 'spaces') {
    await handleSpacesAuth(req, res, url);
    return;
  }
  if (seg[0] === 'auth' && seg[1] === 'google' && seg[2] === 'callback' && seg.length === 3) {
    await handleGoogleCallback(req, res, url);
    return;
  }
  if (seg.length === 1 && seg[0] === 'logout') {
    await handleLogout(req, res);
    return;
  }

  // API is bearer-only; never accept the session cookie here.
  if (seg[0] === 'api') {
    await handleHostedApi(req, res, url, seg, method);
    return;
  }

  // MCP endpoint is bearer-only too; POST only (stateless Streamable HTTP).
  if (seg.length === 1 && seg[0] === 'mcp') {
    if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
    await handleHostedMcp(req, res, method);
    return;
  }

  const auth = await loadSessionAuth(req);

  // Read-only work-log report page; workspace membership is required.
  if (seg.length === 2 && seg[0] === 'reports') {
    if (!auth) {
      if (method === 'POST') {
        sendHtml(res, 401, renderSessionExpiredPage());
        return;
      }
      const next = validateRedirectTo(url.pathname);
      sendRedirect(res, `/login?redirect_to=${encodeURIComponent(next)}`, 303);
      return;
    }
    if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
    const run = await store.getReportRunById(seg[1]);
    if (!run) {
      sendHtml(res, 404, renderMessagePage('Not found', 'That report does not exist.', { link: '/', linkLabel: 'Your workspaces' }));
      return;
    }
    const member = await store.getMembership(run.workspace_id, auth.user.id);
    if (!member) {
      sendHtml(res, 404, renderMessagePage('Not found', 'That report does not exist.', { link: '/', linkLabel: 'Your workspaces' }));
      return;
    }
    const workspace = await store.resolveWorkspace(run.workspace_id);
    const base = `/w/${encodeURIComponent(workspace?.slug || run.workspace_id)}`;
    const ctx = {
      hosted: true,
      base,
      user: auth.user,
      workspace,
      isOwner: member.role === 'owner',
      member,
    };
    const html = renderReportPage(run, { ctx, workspace });
    if (method === 'HEAD') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end();
    } else {
      sendHtml(res, 200, html);
    }
    return;
  }

  // flows.tenon.page root: send signed-in users to their workspace's Flows list.
  if (hostOnly(req.headers.host) === FLOWS_HOST && seg.length === 0) {
    if (!auth) {
      sendRedirect(res, `/login?redirect_to=${encodeURIComponent('/')}`, 303);
      return;
    }
    const memberships = await store.listUserWorkspaces(auth.user.id);
    if (memberships.length === 1) {
      sendRedirect(res, `/w/${encodeURIComponent(memberships[0].workspace.slug)}/flows`, 303);
      return;
    }
    if (memberships.length === 0) {
      if (SPACES_MEMBERS_ON) sendRedirect(res, '/auth/spaces?redirect_to=%2Fnew', 303);
      else sendHtml(res, 403, renderNotInvitedPage());
      return;
    }
    const html = await renderChooserPage(auth);
    if (method === 'HEAD') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end();
    } else {
      sendHtml(res, 200, html);
    }
    return;
  }

  // Private attachment reads for the UI: session + workspace membership.
  if (seg[0] === 'attachments' && seg.length === 2) {
    if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
    if (!auth) {
      sendJson(res, 401, { error: 'Unauthorized' });
      return;
    }
    const record = await store.getAttachmentRecord(seg[1]);
    if (!record) throw new HttpError(404, 'Not found');
    const member = await store.getMembership(record.workspace_id, auth.user.id);
    if (!member) throw new HttpError(404, 'Not found');
    await serveAttachment(req, res, record, { method });
    return;
  }

  if (seg.length === 0) {
    if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
    if (!auth) {
      const html = renderLandingPage(true);
      if (method === 'HEAD') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end();
      } else {
        sendHtml(res, 200, html);
      }
      return;
    }
    // Only the root/chooser page checks for new invites: the Firestore lookup is a
    // collection-group query, too costly for every workspace request.
    if (method === 'GET') {
      await claimPendingInvitesForEmail(req, {
        userId: auth.user.id,
        email: auth.user.email,
        sub: auth.user.google_sub || null,
        name: auth.user.name ?? null,
        now: nowIso(),
      });
    }
    const memberships = await store.listUserWorkspaces(auth.user.id);
    if (memberships.length === 0) {
      if (SPACES_MEMBERS_ON) {
        sendRedirect(res, '/auth/spaces?redirect_to=%2Fnew', 303);
        return;
      }
      sendHtml(res, 403, renderNotInvitedPage());
      return;
    }
    if (memberships.length === 1) {
      sendRedirect(res, `/w/${encodeURIComponent(memberships[0].workspace.slug)}/`, 303);
      return;
    }
    const html = await renderChooserPage(auth);
    if (method === 'HEAD') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end();
    } else {
      sendHtml(res, 200, html);
    }
    return;
  }

  if (seg[0] === 'w' && seg.length >= 2) {
    await handleHostedUi(req, res, url, seg, method, auth);
    return;
  }

  // Old unscoped UI routes are not valid in hosted mode.
  throw new HttpError(404, 'Not found');
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

async function readApiBody(req, actorOverride) {
  const body = await readBody(req);
  if (actorOverride) {
    body.actor = actorOverride;
    body.answered_by = actorOverride;
    body.created_by = actorOverride;
  }
  return body;
}

function mcpQueryUrl(params = {}) {
  const sp = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined) continue;
    sp.set(key, value === null ? 'null' : String(value));
  }
  const url = new URL('http://mcp.local/');
  url.search = sp.toString();
  return url;
}

function mcpApiBody(args, actorOverride) {
  const body = { ...(args || {}) };
  if (actorOverride) {
    body.actor = actorOverride;
    body.answered_by = actorOverride;
    body.created_by = actorOverride;
  }
  return body;
}

// MCP `import_public_crew`: copy the public crew into the key's workspace.
// Spaces owns the public-crew copy flow (and the Workforce service key), so the
// task server signs a short-lived sp3 service token naming the acting user and
// calls Spaces. Same guards as the UI import: target must not be the reserved
// public workspace, the actor must be owner/admin, the target must not already
// have a crew, and the copy is non-destructive with idempotent replay.
async function handleMcpImportPublicCrew({ workspace, key }) {
  if (!workspace || !key) {
    throw new HttpError(403, 'Import requires a workspace API key', undefined, 'forbidden');
  }
  const createdBy = typeof key.created_by === 'string' ? key.created_by.trim() : '';
  let user = null;
  if (createdBy) {
    user = createdBy.includes('@')
      ? await store.getUserByEmail(createdBy)
      : await store.getUser(createdBy);
  }
  if (!user) {
    throw new HttpError(403, 'Only workspace owners or admins can import a crew', undefined, 'forbidden');
  }
  const member = await store.getMembership(workspace.id, user.id);
  if (!member) throw new HttpError(404, 'Not found', undefined, 'not_found');
  if (!['owner', 'admin'].includes(String(member.role || '').toLowerCase())) {
    throw new HttpError(403, 'Only workspace owners or admins can import a crew', undefined, 'forbidden');
  }
  const publicWs = await store.resolveWorkspace('public');
  if ((publicWs && publicWs.id === workspace.id)
      || String(workspace.slug || '').toLowerCase() === 'public') {
    throw new HttpError(400, 'Source and target workspaces must differ', undefined, 'same_workspace');
  }
  if (workspace.purging_at) {
    throw new HttpError(409, 'Workspace is being purged', undefined, 'workspace_purging');
  }
  if (workspace.archived_at) {
    throw new HttpError(409, 'Workspace is archived', undefined, 'workspace_archived');
  }
  if (!SPACES_SSO_KEY) {
    throw new HttpError(503, 'Spaces service is not configured', undefined, 'spaces_unavailable');
  }
  // Per (workspace, actor): a retry by the same caller replays, while a second
  // admin gets the Workforce `target_has_org` guard instead of an
  // idempotency_conflict from a different actor digest.
  const idempotencyKey = `mcp-public-crew-${workspace.id}-${user.id}`;
  const token = signTenonToSpacesServiceToken({
    op: 'import_public_crew',
    actor_user_id: user.id,
    actor_email: user.email || createdBy,
    workspace_id: workspace.id,
  }, SPACES_SSO_KEY);
  let response;
  try {
    response = await fetch(`${SPACES_URL}/api/service/public-crew/import`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        'idempotency-key': idempotencyKey,
      },
      body: JSON.stringify({ target_workspace_id: workspace.id }),
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    throw new HttpError(502, 'Spaces service is unavailable', undefined, 'spaces_unavailable');
  }
  const text = await response.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  if (!response.ok) {
    const status = response.status >= 400 && response.status < 600 ? response.status : 502;
    const code = data && data.code;
    const message = code === 'target_has_org'
      ? 'Workspace already has a crew; one import per workspace'
      : (data && data.error) || `Public crew import failed (${response.status})`;
    throw new HttpError(status, message, data && data.details, code);
  }
  if (!data || typeof data !== 'object') {
    throw new HttpError(502, 'Spaces service returned an invalid response', undefined, 'spaces_unavailable');
  }
  const counts = data.counts || {};
  return {
    ok: true,
    workspace: data.workspace || { id: workspace.id, name: workspace.name, slug: workspace.slug },
    imported: {
      teams: counts.teams ?? null,
      positions: counts.positions ?? null,
      employees: counts.employees ?? null,
      reporting_lines: counts.edges_active ?? null,
      reporting_edges: counts.reporting_edges ?? null,
    },
    counts: data.counts ?? null,
    summary: data.summary ?? null,
    org: data.org ?? null,
    transfer_id: data.transfer_id ?? null,
    replayed: Boolean(data.replayed),
  };
}

// Tools map 1:1 onto the REST core handlers; no business logic lives here.
function mcpToolHandlers(ws, actorOverride, { workspace = null, key = null, callerRole = null, importer = null } = {}) {
  const toolCtx = key
    ? { kind: 'key', actor: actorOverride, workspaceOwnerUserId: workspaceOwnerIdFrom(workspace) }
    : { kind: 'self-hosted' };
  const mineQuery = (value) => (
    value === true ? '1' : value === false ? '0' : undefined
  );
  return {
    list_goals: (args) => handleListGoals(ws, mcpQueryUrl({ system: args.system }), toolCtx),
    get_goal: (args) => handleGetGoal(ws, args.id, null, toolCtx, workspace),
    create_goal: (args) => handleCreateGoal(ws, mcpApiBody(args, actorOverride), toolCtx),
    patch_goal: (args) => {
      const { id, ...rest } = args;
      return handlePatchGoal(ws, id, mcpApiBody(rest, actorOverride), toolCtx);
    },
    check_goal: (args) => {
      const { id, ...rest } = args;
      return handleCheckGoal(ws, id, mcpApiBody(rest, actorOverride));
    },
    list_tasks: (args) => handleListTasks(ws, mcpQueryUrl({
      state: args.state,
      project: args.project,
      q: args.q,
      goal_id: args.goal_id,
      parent_id: args.parent_id,
      owner_user_id: args.owner_user_id,
      mine: mineQuery(args.mine),
    }), toolCtx),
    get_task: (args) => handleGetTask(ws, args.id, toolCtx),
    create_task: (args) => handleCreateTask(ws, mcpApiBody(args, actorOverride), toolCtx),
    patch_task: (args) => {
      const { id, ...rest } = args;
      return handlePatchTask(ws, id, mcpApiBody(rest, actorOverride), toolCtx);
    },
    transition_task: (args) => {
      const { id, ...rest } = args;
      return handleTransition(ws, id, mcpApiBody(rest, actorOverride), toolCtx);
    },
    list_queue: (args) => handleQueue(ws, mcpQueryUrl({
      project: args.project,
      filter: args.filter,
      assignee_user_id: args.assignee_user_id,
      mine: mineQuery(args.mine),
    }), toolCtx),
    create_action_item: async (args) => {
      const { task_id: taskId, goal_id: goalId, ...rest } = args;
      if (taskId && goalId) {
        throw new HttpError(400, 'Provide task_id or goal_id, not both');
      }
      if (taskId) {
        const result = await handleCreateActionItem(
          ws,
          taskId,
          mcpApiBody(rest, actorOverride),
          { ctx: toolCtx }
        );
        return result.payload;
      }
      if (goalId) {
        const result = await handleCreateMiscActionItem(
          ws,
          mcpApiBody({ ...rest, goal_id: goalId }, actorOverride),
          toolCtx
        );
        return result.payload;
      }
      throw new HttpError(400, 'task_id or goal_id is required');
    },
    assign_action_item: (args) => {
      const { id, ...rest } = args;
      return handleAssignActionItem(ws, id, mcpApiBody(rest, actorOverride), toolCtx);
    },
    answer_action_item: (args) => {
      const { id, ...rest } = args;
      return handleAnswerActionItem(ws, id, mcpApiBody(rest, actorOverride), toolCtx);
    },
    defer_action_item: (args) => {
      const { id, ...rest } = args;
      return handleDeferActionItem(ws, id, mcpApiBody(rest, actorOverride), toolCtx);
    },
    drop_action_item: (args) => {
      const { id, ...rest } = args;
      return handleDropActionItem(ws, id, mcpApiBody(rest, actorOverride), toolCtx);
    },
    post_heartbeat: (args) => handlePostHeartbeat(ws, mcpApiBody(args, actorOverride), workspace),
    list_goal_kpis: (args) => handleListGoalKpis(ws, args.goal_id),
    create_goal_kpi: (args) => {
      const { goal_id: goalId, ...rest } = args;
      return handleCreateGoalKpi(ws, goalId, mcpApiBody(rest, actorOverride), actorOverride);
    },
    record_goal_kpi_value: (args) => {
      const { goal_id: goalId, kpi_id: kpiId, ...rest } = args;
      return handleRecordGoalKpiValue(ws, goalId, kpiId, mcpApiBody(rest, actorOverride), actorOverride);
    },
    get_report_run: (args) => handleGetReportRun(ws, args.run_id),
    get_report_run_pack: (args) => handleGetReportRunPack(ws, workspace, args.run_id),
    post_report_narrative: (args) => {
      const { run_id: runId, ...rest } = args;
      return handlePostReportNarrative(ws, workspace, runId, mcpApiBody(rest, actorOverride));
    },
    mark_report_delivered: (args) => {
      const { run_id: runId, ...rest } = args;
      return handleMarkReportDelivered(ws, runId, mcpApiBody(rest, actorOverride));
    },
    report_delivery_failed: (args) => {
      const { run_id: runId, ...rest } = args;
      return handleReportDeliveryFailed(ws, runId, mcpApiBody(rest, actorOverride));
    },
    list_report_runs: (args) => handleListReportRuns(ws, mcpQueryUrl({ limit: args.limit })),
    send_report_now: (args) => handleSendReportNow(ws, workspace, mcpApiBody(args, actorOverride)),
    get_report_chat_messages: (args) => handleGetReportRunChat(ws, args.run_id),
    list_flows: (args) => {
      requireFlowsScope(key, 'flows:read');
      return handleListFlows(ws, {
        url: mcpQueryUrl({ updated_since: args.updated_since, updated_after: args.updated_after }),
      });
    },
    get_flow: (args) => {
      requireFlowsScope(key, 'flows:read');
      return handleGetFlow(ws, args.id);
    },
    create_flow: (args) => {
      requireFlowsScope(key, 'flows:write');
      return handleCreateFlow(ws, mcpApiBody(args, actorOverride), {
        actor: actorOverride || 'mcp',
        callerRole,
        importer,
        workspace,
      });
    },
    patch_flow: (args) => {
      requireFlowsScope(key, 'flows:write');
      const { id, ...rest } = args;
      return handlePatchFlow(ws, id, mcpApiBody(rest, actorOverride), {
        actor: actorOverride || 'mcp',
        callerRole,
        importer,
        workspace,
      });
    },
    list_events: (args) => handleEvents(ws, mcpQueryUrl({
      task_id: args.task_id,
      type: args.type,
      limit: args.limit,
    })),
    import_public_crew: () => handleMcpImportPublicCrew({ workspace, key }),
  };
}

async function handleMcp(req, res, method, { ws, workspace = null, actorOverride = null, key = null }) {
  if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
  checkSameOrigin(req);
  requireJsonContentType(req);
  const body = await readBody(req);
  let tools = MCP_TOOLS;
  if (key) {
    const scopes = parseKeyScopes(key.scopes);
    const tenonScopes = ['tasks:read', 'tasks:write', 'flows:read', 'flows:write', 'reports:read', 'reports:write'];
    const hasTenonScope = scopes === null
      ? key.key_source !== 'unified'
      : scopes.some((scope) => tenonScopes.includes(scope));
    if (!hasTenonScope) {
      throw new HttpError(403, 'Insufficient scope', { required_scope: 'tasks:read' }, 'insufficient_scope');
    }
    tools = MCP_TOOLS.filter((tool) => keyHasScope(key, tool.scope));
    const toolName = body && body.method === 'tools/call' && body.params
      ? body.params.name
      : null;
    if (toolName) {
      const tool = MCP_TOOLS.find((t) => t.name === toolName);
      if (tool && !keyHasScope(key, tool.scope)) {
        throw new HttpError(403, 'Insufficient scope', { required_scope: tool.scope }, 'insufficient_scope');
      }
    }
    if (toolName && MCP_WRITE_TOOLS.has(toolName)) {
      const writeLimit = apiWriteLimiter.hit(`key:${key.id}`);
      if (!writeLimit.allowed) {
        res.setHeader('Retry-After', String(writeLimit.retryAfter));
        throw new HttpError(429, 'Write rate limit exceeded', { retry_after: writeLimit.retryAfter }, 'rate_limited');
      }
    }
  }
  // Cipher F1: MCP flow tools go through the same owner/admin check as the REST
  // routes, so they need the resolved caller role (fail closed when it cannot be).
  const caller = await resolveFlowCallerContext({ workspace, key, ctx: key ? { kind: 'key', actor: actorOverride } : null, actorOverride });
  await serveMcpRequest({
    req,
    res,
    parsedBody: body,
    handlers: mcpToolHandlers(ws, actorOverride, {
      workspace, key, callerRole: caller.callerRole, importer: caller.importer,
    }),
    serverInfo: { name: 'tenon', version: SERVICE_VERSION },
    tools,
  });
}

// ---------------------------------------------------------------------------
// External workspace metric
// ---------------------------------------------------------------------------

function assertMainWorkspace(workspace) {
  const slug = String(workspace?.slug || '').toLowerCase();
  if (slug === 'main' || workspace?.id === 'main' || workspace?.id === 'ws_default') return;
  throw new HttpError(
    403,
    'Metric is only available in the main workspace',
    undefined,
    'forbidden',
  );
}

async function handleGetExternalWorkspacesMetric(ws, workspace) {
  assertMainWorkspace(workspace);
  return store.getExternalWorkspacesMetric({ now: nowIso() });
}

async function handleGetActiveUsersMetric(workspace, url) {
  assertMainWorkspace(workspace);
  const days = clampActiveUserDays(url ? url.searchParams.get('days') : null);
  return store.getActiveUsersMetric({ days, now: nowIso() });
}

async function authorizeServiceToken(req, {
  unconfigured = 'Service auth is not configured',
} = {}) {
  const token = parseBearerToken(req);
  if (!token) throw unauthorizedError();
  const staticToken = process.env.TENON_METRICS_SERVICE_TOKEN || '';
  if (staticToken && safeEqual(String(token), staticToken)) return;
  const audience = process.env.TENON_METRICS_AUDIENCE || process.env.TENON_PUBLIC_URL || '';
  if (!audience) {
    if (staticToken) throw new HttpError(401, 'Unauthorized service token', undefined, 'service_auth_failed');
    throw new HttpError(503, unconfigured, undefined, 'service_auth_unconfigured');
  }
  let mod;
  try {
    mod = await import('google-auth-library');
  } catch {
    throw new HttpError(503, unconfigured, undefined, 'service_auth_unconfigured');
  }
  const client = new mod.OAuth2Client();
  let ticket;
  try {
    ticket = await client.verifyIdToken({ idToken: token, audience });
  } catch {
    throw new HttpError(401, 'Unauthorized service token', undefined, 'service_auth_failed');
  }
  const payload = ticket.getPayload();
  const expectedEmail = process.env.TENON_METRICS_SERVICE_ACCOUNT
    || 'tenon-scheduler@gen-lang-client-0666974601.iam.gserviceaccount.com';
  if (payload?.email !== expectedEmail || payload?.email_verified !== true) {
    throw new HttpError(401, 'Unauthorized service token', undefined, 'service_auth_failed');
  }
}

async function authorizeMetricsRefresh(req) {
  await authorizeServiceToken(req, {
    unconfigured: 'Metrics refresh service auth is not configured',
  });
}

async function handleMetricsRefresh(req, res, method) {
  if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
  await authorizeMetricsRefresh(req);
  const metric = await store.refreshExternalWorkspacesMetric({ now: nowIso() });
  sendJson(res, 200, metric);
}

// --- Service -> Tenon activity event ingest --------------------------------
//
// Other Tenon services (Workforce, Spaces, Context4) post opaque activity events
// with the same service-token auth as the external-workspaces refresh endpoint.
// Accepts one event object, { event }, { events: [...] } or a JSON array.

function readActivityJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 1_000_000) {
        reject(new HttpError(413, 'Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return reject(new HttpError(400, 'Invalid JSON body'));
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new HttpError(400, 'Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function activityEventsFromBody(parsed) {
  if (Array.isArray(parsed)) return parsed;
  if (!parsed || typeof parsed !== 'object') {
    throw new HttpError(400, 'Activity event body must be a JSON object or array', { field: 'body' }, 'invalid_activity_event');
  }
  const keys = Object.keys(parsed);
  if (keys.length === 1 && keys[0] === 'events') {
    if (!Array.isArray(parsed.events)) {
      throw new HttpError(400, 'events must be an array', { field: 'events' }, 'invalid_activity_event');
    }
    return parsed.events;
  }
  if (keys.length === 1 && keys[0] === 'event') {
    return [parsed.event];
  }
  return [parsed];
}

async function handleActivityEventsIngest(req, res, method) {
  if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
  await authorizeServiceToken(req, {
    unconfigured: 'Activity ingest service auth is not configured',
  });
  requireJsonContentType(req);
  const parsed = await readActivityJsonBody(req);
  const rawEvents = activityEventsFromBody(parsed);
  const validated = validateActivityBatch(rawEvents);
  const result = await store.recordActivityEvents(validated);
  sendJson(res, 200, { accepted: result.accepted });
}


// ---------------------------------------------------------------------------
// Work-log report M0: schedules, KPIs, data pack, preview
// ---------------------------------------------------------------------------

function scheduleWithNextSend(schedule) {
  if (!schedule) return null;
  const next_send_at = schedule.enabled
    ? nextSendAt(schedule.cadence, schedule.send_time, schedule.timezone, Date.now(), { strict: false })
    : null;
  return { ...schedule, next_send_at };
}

async function reportScheduleOwnerEmail(workspace) {
  try {
    const members = await store.listMembers(workspace.id);
    const owner = (members || []).find((m) => m.role === 'owner');
    if (!owner) return null;
    const user = await store.getUser(owner.user_id);
    return user?.email || null;
  } catch {
    return null;
  }
}

async function handleGetReportSchedule(ws, workspace) {
  const schedule = await ws.getReportSchedule();
  if (!schedule) {
    const ownerEmail = await reportScheduleOwnerEmail(workspace);
    return {
      schedule: null,
      defaults: defaultReportSchedule({ ownerEmail }),
    };
  }
  return { schedule: scheduleWithNextSend(schedule) };
}

async function auditScheduleChange(req, workspace, actor, schedule) {
  if (!req) return;
  await auditEvent(req, {
    workspaceId: workspace.id,
    actor: actor || 'api',
    action: 'report_schedule.saved',
    target: schedule.id || null,
    metadata: {
      enabled: Boolean(schedule.enabled),
      cadence: schedule.cadence,
      send_time: schedule.send_time,
      timezone: schedule.timezone,
      goal_scope_mode: schedule.goal_scope?.mode || null,
      mail_enabled: Boolean(schedule.channels?.mail?.enabled),
      mail_to: schedule.channels?.mail?.to || [],
      chat_enabled: Boolean(schedule.channels?.chat?.enabled),
      chat_target: schedule.channels?.chat?.target || null,
    },
  });
}

async function handlePutReportSchedule(ws, workspace, body, ctx = {}) {
  const existing = await ws.getReportSchedule();
  const ownerEmail = await reportScheduleOwnerEmail(workspace);
  const normalized = validateReportScheduleInput(body, {
    existing, replace: true, ownerEmail, requireOwnerRecipient: AUTH_ON,
  });
  const now = nowIso();
  const saved = await ws.saveReportSchedule({
    id: existing?.id || newId('rs'),
    ...normalized,
    now,
  });
  await auditScheduleChange(ctx.req, workspace, ctx.actor || 'api', saved);
  return { schedule: scheduleWithNextSend(saved) };
}

async function handlePatchReportSchedule(ws, workspace, body, ctx = {}) {
  const existing = await ws.getReportSchedule();
  const ownerEmail = await reportScheduleOwnerEmail(workspace);
  const normalized = validateReportScheduleInput(body, {
    existing, replace: false, ownerEmail, requireOwnerRecipient: AUTH_ON,
  });
  const now = nowIso();
  const saved = await ws.saveReportSchedule({
    id: existing?.id || newId('rs'),
    ...normalized,
    now,
  });
  await auditScheduleChange(ctx.req, workspace, ctx.actor || 'api', saved);
  return { schedule: scheduleWithNextSend(saved) };
}

async function requireGoal(ws, goalId) {
  const goal = await ws.getGoalRow(goalId);
  if (!goal) throw new HttpError(404, 'Goal not found');
  return goal;
}

async function handleListGoalKpis(ws, goalId) {
  await requireGoal(ws, goalId);
  const kpis = (await ws.listGoalKpis(goalId)).map(normalizeKpiRow);
  return { kpis, count: kpis.length };
}

function optionalKpiString(body, field, maxLen = 300) {
  const v = body[field];
  if (v === undefined || v === null) return null;
  if (typeof v !== 'string') throw new HttpError(400, `${field} must be a string`);
  if (v.length > maxLen) throw new HttpError(400, `${field} is too long (max ${maxLen} chars)`);
  const trimmed = v.trim();
  return trimmed || null;
}

async function handleCreateGoalKpi(ws, goalId, body, actor) {
  await requireGoal(ws, goalId);
  const name = requiredString(body, 'name', 200);
  const unit = optionalKpiString(body, 'unit', 60);
  const direction = parseKpiDirection(body.direction);
  const baseline = parseKpiNumber(body.baseline, 'baseline');
  const target = parseKpiNumber(body.target, 'target');
  const sourceUrl = optionalKpiString(body, 'source_url', 2000);
  let source = null;
  if (body.source !== undefined && body.source !== null && body.source !== '') {
    source = parseKpiSource(body.source);
  }
  const hasInitial = body.value !== undefined && body.value !== null && body.value !== '';
  let initialValue = null;
  let initialAsOf = null;
  let initialSource = null;
  if (hasInitial) {
    // A value write requires value, source and as_of; validate everything before
    // creating the KPI row so a 400 never leaves a partial record behind.
    initialValue = parseKpiNumber(body.value, 'value', { required: true });
    initialAsOf = parseKpiAsOf(body.as_of);
    initialSource = parseKpiSource(body.source);
  }
  const now = nowIso();
  const id = newId('kpi');
  let kpi = await ws.createGoalKpi({
    id,
    goal_id: goalId,
    name,
    unit,
    direction,
    baseline,
    target,
    source: initialSource || source,
    source_url: sourceUrl,
    updated_by: actor || 'api',
    now,
  });
  if (hasInitial) {
    const result = await ws.appendGoalKpiSnapshot({
      id: newId('ksnap'),
      kpi_id: id,
      goal_id: goalId,
      value: initialValue,
      as_of: initialAsOf,
      source: initialSource,
      recorded_by: actor || body.recorded_by || 'api',
      recorded_at: now,
    });
    kpi = result.kpi;
  }
  return { kpi: normalizeKpiRow(kpi) };
}

async function handleGetGoalKpi(ws, goalId, kpiId) {
  await requireGoal(ws, goalId);
  const kpi = await ws.getGoalKpi(kpiId);
  if (!kpi || kpi.goal_id !== goalId) throw new HttpError(404, 'KPI not found');
  return { kpi };
}

async function handlePatchGoalKpi(ws, goalId, kpiId, body, actor) {
  await requireGoal(ws, goalId);
  const existing = await ws.getGoalKpi(kpiId);
  if (!existing || existing.goal_id !== goalId) throw new HttpError(404, 'KPI not found');
  if (body.value !== undefined || body.current !== undefined || body.as_of !== undefined) {
    throw new HttpError(
      400,
      'KPI values are written with POST /api/goals/:id/kpis/:kpiId/values so every write appends a snapshot',
      undefined,
      'value_requires_snapshot',
    );
  }
  const set = {};
  if (body.name !== undefined) set.name = requiredString(body, 'name', 200);
  if (body.unit !== undefined) set.unit = optionalKpiString(body, 'unit', 60);
  if (body.direction !== undefined) set.direction = parseKpiDirection(body.direction);
  if (body.baseline !== undefined) set.baseline = parseKpiNumber(body.baseline, 'baseline');
  if (body.target !== undefined) set.target = parseKpiNumber(body.target, 'target');
  if (body.source_url !== undefined) set.source_url = optionalKpiString(body, 'source_url', 2000);
  if (Object.keys(set).length === 0) {
    throw new HttpError(400, 'No updatable fields provided');
  }
  set.updated_by = actor || 'api';
  const kpi = await ws.updateGoalKpi(kpiId, { set, now: nowIso() });
  return { kpi: normalizeKpiRow(kpi) };
}

async function handleRecordGoalKpiValue(ws, goalId, kpiId, body, actor) {
  await requireGoal(ws, goalId);
  const existing = await ws.getGoalKpi(kpiId);
  if (!existing || existing.goal_id !== goalId) throw new HttpError(404, 'KPI not found');
  const value = parseKpiNumber(body.value, 'value', { required: true });
  const asOf = parseKpiAsOf(body.as_of);
  const source = parseKpiSource(body.source);
  const result = await ws.appendGoalKpiSnapshot({
    id: newId('ksnap'),
    kpi_id: kpiId,
    goal_id: goalId,
    value,
    as_of: asOf,
    source,
    recorded_by: actor || body.recorded_by || 'api',
    recorded_at: nowIso(),
  });
  return { kpi: normalizeKpiRow(result.kpi), snapshot: result.snapshot };
}

async function handleListGoalKpiSnapshots(ws, goalId, kpiId) {
  await requireGoal(ws, goalId);
  const kpi = await ws.getGoalKpi(kpiId);
  if (!kpi || kpi.goal_id !== goalId) throw new HttpError(404, 'KPI not found');
  const snapshots = await ws.listGoalKpiSnapshots({ kpiId });
  return { snapshots, count: snapshots.length };
}

function parseReportQueryPeriod(url, schedule, nowMs) {
  const cadenceParam = url.searchParams.get('cadence');
  const timezoneParam = url.searchParams.get('timezone');
  const cadence = cadenceParam || schedule?.cadence || 'weekly';
  const timezone = timezoneParam || schedule?.timezone || 'UTC';
  validateCadence(cadence);
  validateTimezone(timezone);
  const startParam = url.searchParams.get('period_start');
  const endParam = url.searchParams.get('period_end');
  let periodStartMs;
  let periodEndMs;
  if (startParam || endParam) {
    if (!startParam || !endParam) {
      throw new HttpError(400, 'period_start and period_end must be provided together', undefined, 'invalid_period');
    }
    periodStartMs = Date.parse(startParam);
    periodEndMs = Date.parse(endParam);
    if (!Number.isFinite(periodStartMs) || !Number.isFinite(periodEndMs)) {
      throw new HttpError(400, 'period_start and period_end must be ISO timestamps', undefined, 'invalid_period');
    }
    if (periodEndMs <= periodStartMs) {
      throw new HttpError(400, 'period_end must be after period_start', undefined, 'invalid_period');
    }
  } else {
    const last = lastCompletedPeriod(cadence, timezone, nowMs);
    periodStartMs = last.start_ms;
    periodEndMs = last.end_ms;
  }
  let goalScope = schedule?.goal_scope || { mode: 'all', goal_ids: [] };
  const scopeParam = url.searchParams.get('scope') || url.searchParams.get('goal_scope_mode');
  const goalIds = url.searchParams.getAll('goal_id').filter((v) => v && v.trim());
  if (scopeParam || goalIds.length > 0) {
    const mode = scopeParam || 'selected';
    if (mode !== 'all' && mode !== 'selected') {
      throw new HttpError(400, 'scope must be "all" or "selected"', undefined, 'invalid_goal_scope_mode');
    }
    goalScope = { mode, goal_ids: goalIds };
  }
  return { cadence, timezone, periodStartMs, periodEndMs, goalScope };
}

function parseReportNow(url) {
  const raw = url.searchParams.get('now');
  if (!raw) return Date.now();
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) {
    throw new HttpError(400, 'now must be an ISO timestamp', undefined, 'invalid_now');
  }
  return ms;
}

async function buildReportForRequest(ws, workspace, url) {
  const schedule = await ws.getReportSchedule();
  const nowMs = parseReportNow(url);
  const { cadence, timezone, periodStartMs, periodEndMs, goalScope } = parseReportQueryPeriod(url, schedule, nowMs);
  const pack = await buildWorkLogDataPack({
    ws,
    workspace,
    cadence,
    timezone,
    goalScope,
    periodStartMs,
    periodEndMs,
    nowMs,
    generatedAt: new Date(nowMs).toISOString(),
  });
  return { schedule, pack };
}

async function handleGetDataPack(ws, workspace, url) {
  const { pack } = await buildReportForRequest(ws, workspace, url);
  return { pack };
}

async function handleGetReportPreview(ws, workspace, url) {
  const { schedule, pack } = await buildReportForRequest(ws, workspace, url);
  const { body_md, body_html } = renderWorkLog(pack);
  return {
    preview: {
      sent: false,
      schedule_id: schedule?.id ?? null,
      cadence: pack.cadence,
      timezone: pack.timezone,
      period_start: pack.period_start,
      period_end: pack.period_end,
      generated_at: pack.generated_at,
      pack_hash: pack.pack_hash,
      pack,
      body_md,
      body_html,
    },
  };
}

// ---------------------------------------------------------------------------
// Work-log report M1: runs, heartbeat due list, narrative, delivery state
// ---------------------------------------------------------------------------

function publicReportRun(run, { includeBody = true, includePack = false } = {}) {
  if (!run) return null;
  const out = { ...run };
  if (!includePack) delete out.pack;
  if (!includeBody) {
    delete out.body_md;
    delete out.body_html;
  }
  return out;
}

function reportRunPendingChannels(run) {
  const channels = run.channels || {};
  const pending = [];
  for (const channel of ['mail', 'chat']) {
    if (!channels?.[channel]?.enabled) continue;
    if (run[`delivered_${channel}_at`]) continue;
    pending.push(channel);
  }
  return pending;
}

function reportRunNeedsAction(run) {
  if (run.status === 'due') return true;
  if (run.status === 'rendered' || run.status === 'partial') {
    return reportRunPendingChannels(run).length > 0;
  }
  return false;
}

async function collectReportDueRuns(ws) {
  const runs = await ws.listReportRuns({ limit: 200 });
  const due = [];
  for (const run of runs) {
    if (!reportRunNeedsAction(run)) continue;
    const pending = reportRunPendingChannels(run);
    const failedPending = pending.filter((channel) => run[`failed_${channel}_at`]);
    let needs = 'delivery';
    if (run.status === 'due') needs = 'narrative';
    else if (failedPending.length > 0) needs = 'retry';
    due.push({
      id: run.id,
      schedule_id: run.schedule_id,
      period_start: run.period_start,
      period_end: run.period_end,
      status: run.status,
      force: run.force,
      first_report: run.first_report,
      quiet: run.quiet,
      needs,
      pending_channels: pending,
      failed_channels: failedPending,
      report_url: `/reports/${run.id}`,
    });
  }
  return due;
}

async function createReportRunForPeriod(ws, workspace, { schedule, period, nowMs, force = false }) {
  const now = new Date(nowMs).toISOString();
  const pack = await buildWorkLogDataPack({
    ws,
    workspace,
    cadence: schedule.cadence,
    timezone: schedule.timezone,
    goalScope: schedule.goal_scope,
    periodStartMs: period.start_ms ?? Date.parse(period.period_start),
    periodEndMs: period.end_ms ?? Date.parse(period.period_end),
    nowMs,
    generatedAt: now,
  });
  const priorRuns = await ws.listReportRuns({ scheduleId: schedule.id, limit: 500 });
  const firstReport = !priorRuns.some((r) => r.status !== 'skipped_no_goals');
  let status = 'due';
  let quiet = false;
  let bodyMd = null;
  let bodyHtml = null;
  if (pack.scope.count === 0) {
    status = 'skipped_no_goals';
  } else if (pack.quiet) {
    status = 'rendered';
    quiet = true;
    const nextSend = nextSendAt(schedule.cadence, schedule.send_time, schedule.timezone, nowMs, { strict: true });
    const rendered = renderWorkLog(pack, {
      firstReport,
      quiet: true,
      nextSendAt: nextSend,
    });
    bodyMd = rendered.body_md;
    bodyHtml = rendered.body_html;
  }
  const row = {
    id: newId('rr'),
    schedule_id: schedule.id,
    period_start: pack.period_start,
    period_end: pack.period_end,
    cadence: pack.cadence,
    timezone: pack.timezone,
    goal_scope: schedule.goal_scope,
    channels: schedule.channels,
    status,
    force: Boolean(force),
    first_report: firstReport,
    quiet,
    fallback: false,
    narrative_json: null,
    pack_json: pack,
    data_pack_hash: pack.pack_hash,
    body_md: bodyMd,
    body_html: bodyHtml,
    created_at: now,
    updated_at: now,
  };
  return ws.createReportRunIfAbsent(row);
}

async function processReportHeartbeat(ws, workspace, nowMs) {
  const now = new Date(nowMs).toISOString();
  const runs = await ws.listReportRuns({ limit: 200 });
  for (const run of runs) {
    if (run.status !== 'rendered' && run.status !== 'partial') continue;
    for (const channel of reportRunPendingChannels(run)) {
      const failedAt = run[`failed_${channel}_at`];
      if (!failedAt) continue;
      const failedMs = Date.parse(failedAt);
      if (!Number.isFinite(failedMs) || nowMs - failedMs < REPORT_RETRY_WINDOW_MS) continue;
      const err = run.error || `${channel} delivery failed`;
      await ws.updateReportRun(run.id, {
        set: {
          status: 'failed',
          failed_channel: channel,
          error: err.includes(channel) ? err : `${channel}: ${err}`,
        },
        now,
      });
      break;
    }
  }
  const schedule = await ws.getReportSchedule();
  if (schedule && schedule.enabled) {
    const slot = lastSendSlotBefore(schedule.cadence, schedule.send_time, schedule.timezone, nowMs);
    const enabledMs = Date.parse(schedule.enabled_at || schedule.created_at || 0);
    if (slot && Number.isFinite(enabledMs) && slot.slot_ms > enabledMs && slot.slot_ms <= nowMs
      && slot.end_ms > enabledMs) {
      const existing = await ws.getReportRunForPeriod(schedule.id, slot.period_start, { force: false });
      if (!existing) {
        await createReportRunForPeriod(ws, workspace, { schedule, period: slot, nowMs });
      }
    }
  }
  return collectReportDueRuns(ws);
}

async function requireReportRun(ws, id) {
  const run = await ws.getReportRun(id);
  if (!run) throw new HttpError(404, 'Report run not found');
  return run;
}

async function reportPackForRun(ws, workspace, run) {
  if (run.pack) return run.pack;
  return buildWorkLogDataPack({
    ws,
    workspace,
    cadence: run.cadence,
    timezone: run.timezone,
    goalScope: run.goal_scope,
    periodStartMs: Date.parse(run.period_start),
    periodEndMs: Date.parse(run.period_end),
    nowMs: Date.parse(run.created_at) || Date.now(),
    generatedAt: run.created_at || nowIso(),
  });
}

async function handleGetReportRun(ws, id) {
  const run = await requireReportRun(ws, id);
  return { run: publicReportRun(run) };
}

async function handleGetReportRunPack(ws, workspace, id) {
  const run = await requireReportRun(ws, id);
  const pack = await reportPackForRun(ws, workspace, run);
  return { run: publicReportRun(run, { includeBody: false }), pack };
}

async function handlePostReportNarrative(ws, workspace, id, body) {
  const run = await requireReportRun(ws, id);
  if (run.quiet) {
    throw new HttpError(
      409,
      'Quiet report runs are already rendered; deliver them without a narrative',
      undefined,
      'quiet_report',
    );
  }
  if (!['due', 'rendered'].includes(run.status)) {
    throw new HttpError(
      409,
      `Cannot attach narrative to a run in status ${run.status}`,
      undefined,
      'invalid_run_state',
    );
  }
  const pack = await reportPackForRun(ws, workspace, run);
  const input = body && typeof body.narrative === 'object' && body.narrative !== null
    ? body.narrative
    : body;
  const validation = validateReportNarrative(input, pack);
  const narrative = validation.ok ? validation.narrative : buildFallbackNarrative(pack);
  const fallback = !validation.ok;
  const fallbackReason = fallback ? validation.errors.join('; ') : null;
  const rendered = renderWorkLog(pack, { firstReport: run.first_report, narrative });
  const updated = await ws.updateReportRun(run.id, {
    set: {
      narrative_json: narrative,
      fallback,
      fallback_reason: fallbackReason,
      body_md: rendered.body_md,
      body_html: rendered.body_html,
      data_pack_hash: pack.pack_hash,
      status: 'rendered',
    },
    now: nowIso(),
  });
  return {
    run: publicReportRun(updated),
    fallback,
    validation_errors: validation.errors,
  };
}

async function handleMarkReportDelivered(ws, id, body) {
  const run = await requireReportRun(ws, id);
  if (!['rendered', 'partial'].includes(run.status)) {
    throw new HttpError(
      409,
      `Cannot mark a run in status ${run.status} as delivered`,
      undefined,
      'invalid_run_state',
    );
  }
  const channel = body.channel;
  if (!['mail', 'chat'].includes(channel)) {
    throw new HttpError(400, 'channel must be "mail" or "chat"', undefined, 'invalid_channel');
  }
  if (!run.channels?.[channel]?.enabled) {
    throw new HttpError(400, `Channel ${channel} is not enabled for this run`, undefined, 'channel_not_enabled');
  }
  const ids = [];
  if (typeof body.message_id === 'string' && body.message_id.trim()) ids.push(body.message_id.trim());
  if (Array.isArray(body.message_ids)) {
    for (const value of body.message_ids) {
      if (typeof value === 'string' && value.trim() && !ids.includes(value.trim())) ids.push(value.trim());
    }
  }
  if (ids.length === 0 && typeof body.id === 'string' && body.id.trim()) ids.push(body.id.trim());
  if (ids.length === 0) {
    throw new HttpError(400, 'message_id is required', undefined, 'message_id_required');
  }
  const existingId = run[`delivered_${channel}_id`];
  if (existingId) {
    if (existingId === ids[0]) return { run: publicReportRun(run) };
    throw new HttpError(409, `Channel ${channel} was already marked delivered`, undefined, 'already_delivered');
  }
  const deliveredAt = body.delivered_at ? toIso(body.delivered_at, 'delivered_at') : nowIso();
  const set = {
    [`delivered_${channel}_at`]: deliveredAt,
    [`delivered_${channel}_id`]: ids[0],
  };
  if (channel === 'chat') set.delivered_chat_ids = ids;
  const enabled = ['mail', 'chat'].filter((ch) => run.channels?.[ch]?.enabled);
  const deliveredCount = enabled.filter((ch) => ch === channel || run[`delivered_${ch}_at`]).length;
  set.status = deliveredCount === enabled.length ? 'sent' : (deliveredCount > 0 ? 'partial' : 'rendered');
  const stillFailed = enabled.filter((ch) => ch !== channel && !run[`delivered_${ch}_at`] && run[`failed_${ch}_at`]);
  if (run.failed_channel === channel && stillFailed.length === 0) {
    set.failed_channel = null;
    set.error = null;
  }
  const updated = await ws.updateReportRun(run.id, { set, now: nowIso() });
  return { run: publicReportRun(updated) };
}

async function handleReportDeliveryFailed(ws, id, body) {
  const run = await requireReportRun(ws, id);
  if (!['rendered', 'partial'].includes(run.status)) {
    throw new HttpError(
      409,
      `Cannot record a delivery failure for a run in status ${run.status}`,
      undefined,
      'invalid_run_state',
    );
  }
  const channel = body.channel;
  if (!['mail', 'chat'].includes(channel)) {
    throw new HttpError(400, 'channel must be "mail" or "chat"', undefined, 'invalid_channel');
  }
  if (!run.channels?.[channel]?.enabled) {
    throw new HttpError(400, `Channel ${channel} is not enabled for this run`, undefined, 'channel_not_enabled');
  }
  if (run[`delivered_${channel}_at`]) {
    throw new HttpError(409, `Channel ${channel} was already delivered`, undefined, 'already_delivered');
  }
  const message = typeof body.error === 'string' ? body.error.trim() : '';
  if (!message) throw new HttpError(400, 'error is required', undefined, 'error_required');
  const failedAt = body.failed_at ? toIso(body.failed_at, 'failed_at') : nowIso();
  const firstFailure = run[`failed_${channel}_at`] || failedAt;
  const enabled = ['mail', 'chat'].filter((ch) => run.channels?.[ch]?.enabled);
  const anyDelivered = enabled.some((ch) => run[`delivered_${ch}_at`]);
  const updated = await ws.updateReportRun(run.id, {
    set: {
      [`failed_${channel}_at`]: firstFailure,
      failed_channel: channel,
      error: `${channel}: ${message}`,
      delivery_attempts: (run.delivery_attempts || 0) + 1,
      status: anyDelivered ? 'partial' : 'rendered',
    },
    now: nowIso(),
  });
  return { run: publicReportRun(updated) };
}

async function handleListReportRuns(ws, url) {
  const limitRaw = Number(url.searchParams.get('limit') || 50);
  const limit = Number.isFinite(limitRaw) ? limitRaw : 50;
  const runs = await ws.listReportRuns({ limit });
  const out = runs.map((run) => ({
    ...publicReportRun(run, { includeBody: false }),
    report_url: `/reports/${run.id}`,
  }));
  return { runs: out, count: out.length };
}

async function handleSendReportNow(ws, workspace, body) {
  const schedule = await ws.getReportSchedule();
  if (!schedule) {
    throw new HttpError(400, 'No report schedule exists yet', undefined, 'schedule_required');
  }
  if (!schedule.enabled) {
    throw new HttpError(409, 'Enable the report schedule before sending', undefined, 'schedule_disabled');
  }
  const enabledChannels = ['mail', 'chat'].filter((ch) => schedule.channels?.[ch]?.enabled);
  if (enabledChannels.length === 0) {
    throw new HttpError(400, 'enabled requires at least one enabled channel', undefined, 'channel_required');
  }
  const nowMs = body.now ? Date.parse(toIso(body.now, 'now')) : Date.now();
  if (!Number.isFinite(nowMs)) {
    throw new HttpError(400, 'now must be an ISO timestamp', undefined, 'invalid_now');
  }
  const period = lastCompletedPeriod(schedule.cadence, schedule.timezone, nowMs);
  const force = body.force === true || body.force === 1 || body.force === '1' || body.force === 'true';
  const existing = await ws.getReportRunForPeriod(schedule.id, period.period_start, { force: false });
  if (existing && !force) {
    const sentish = ['sent', 'partial', 'failed'].includes(existing.status)
      || Boolean(existing.delivered_mail_at) || Boolean(existing.delivered_chat_at);
    if (sentish) {
      throw new HttpError(
        409,
        'A report for this period was already sent; resend with force=1',
        {
          existing_run_id: existing.id,
          existing_run: publicReportRun(existing, { includeBody: false }),
        },
        'duplicate_warning',
      );
    }
    return {
      run: publicReportRun(existing),
      existing: true,
      created: false,
      duplicate_of: null,
      forced: false,
    };
  }
  const result = await createReportRunForPeriod(ws, workspace, {
    schedule,
    period,
    nowMs,
    force,
  });
  return {
    run: publicReportRun(result.run),
    existing: false,
    created: result.created,
    duplicate_of: existing ? existing.id : null,
    forced: force,
  };
}

async function handleGetReportRunChat(ws, id) {
  const run = await requireReportRun(ws, id);
  if (!run.body_md) {
    throw new HttpError(409, 'Report run has not been rendered yet', undefined, 'not_rendered');
  }
  const reportUrl = `/reports/${run.id}`;
  const messages = buildChatReportMessages(run.body_md, { reportUrl });
  return { run_id: run.id, report_url: reportUrl, messages, count: messages.length };
}

// Keys M0.2: explicit API-key route -> scope allowlist. Every /api/* route a
// workspace key can reach must be listed here; anything unmapped is denied.
// Reads require the service's :read scope, mutations its :write scope.
const API_ROUTE_SCOPES = [
  // Flows
  { methods: ['GET', 'HEAD'], path: ['flows'], scope: 'flows:read' },
  { methods: ['POST'], path: ['flows'], scope: 'flows:write' },
  { methods: ['POST'], path: ['flows', 'import'], scope: 'flows:write' },
  { methods: ['GET', 'HEAD'], path: ['flows', ':id'], scope: 'flows:read' },
  { methods: ['PATCH', 'DELETE'], path: ['flows', ':id'], scope: 'flows:write' },
  { methods: ['GET', 'HEAD'], path: ['flows', ':id', 'executions'], scope: 'flows:read' },
  { methods: ['GET', 'HEAD'], path: ['flows', ':id', 'executions', ':exec'], scope: 'flows:read' },
  { methods: ['PUT'], path: ['flows', ':id', 'executions', ':exec'], scope: 'flows:write' },
  { methods: ['POST'], path: ['flows', ':id', 'schedules'], scope: 'flows:write' },
  { methods: ['PATCH', 'DELETE'], path: ['flows', ':id', 'schedules', ':sid'], scope: 'flows:write' },
  { methods: ['POST'], path: ['flows', ':id', 'requests'], scope: 'flows:write' },
  // Goals + KPIs (tasks surface)
  { methods: ['GET', 'HEAD'], path: ['goals'], scope: 'tasks:read' },
  { methods: ['POST'], path: ['goals'], scope: 'tasks:write' },
  { methods: ['GET', 'HEAD'], path: ['goals', ':id'], scope: 'tasks:read' },
  { methods: ['PATCH'], path: ['goals', ':id'], scope: 'tasks:write' },
  { methods: ['GET', 'HEAD'], path: ['goals', ':id', 'kpis'], scope: 'tasks:read' },
  { methods: ['POST'], path: ['goals', ':id', 'kpis'], scope: 'tasks:write' },
  { methods: ['GET', 'HEAD'], path: ['goals', ':id', 'kpis', ':kpi'], scope: 'tasks:read' },
  { methods: ['PATCH'], path: ['goals', ':id', 'kpis', ':kpi'], scope: 'tasks:write' },
  { methods: ['POST'], path: ['goals', ':id', 'kpis', ':kpi', 'values'], scope: 'tasks:write' },
  { methods: ['GET', 'HEAD'], path: ['goals', ':id', 'kpis', ':kpi', 'snapshots'], scope: 'tasks:read' },
  { methods: ['POST'], path: ['goals', ':id', 'transition'], scope: 'tasks:write' },
  { methods: ['POST'], path: ['goals', ':id', 'check'], scope: 'tasks:write' },
  { methods: ['POST'], path: ['goals', ':id', 'check-error'], scope: 'tasks:write' },
  // External workspace metric
  { methods: ['GET', 'HEAD'], path: ['metrics', 'external-workspaces'], scope: 'tasks:read' },
  // Active-user metric
  { methods: ['GET', 'HEAD'], path: ['metrics', 'active-users'], scope: 'tasks:read' },
  // Work-log reports
  { methods: ['GET', 'HEAD'], path: ['report-schedules'], scope: 'reports:read' },
  { methods: ['PUT', 'PATCH'], path: ['report-schedules'], scope: 'reports:write' },
  { methods: ['GET', 'HEAD'], path: ['reports', 'data-pack'], scope: 'reports:read' },
  { methods: ['GET', 'HEAD'], path: ['reports', 'preview'], scope: 'reports:read' },
  { methods: ['GET', 'HEAD'], path: ['reports', 'runs'], scope: 'reports:read' },
  { methods: ['GET', 'HEAD'], path: ['reports', 'runs', ':id'], scope: 'reports:read' },
  { methods: ['POST'], path: ['reports', 'send-now'], scope: 'reports:write' },
  { methods: ['GET', 'HEAD'], path: ['reports', 'runs', ':id', 'pack'], scope: 'reports:read' },
  { methods: ['POST'], path: ['reports', 'runs', ':id', 'narrative'], scope: 'reports:write' },
  { methods: ['POST'], path: ['reports', 'runs', ':id', 'delivered'], scope: 'reports:write' },
  { methods: ['POST'], path: ['reports', 'runs', ':id', 'delivery-failed'], scope: 'reports:write' },
  { methods: ['GET', 'HEAD'], path: ['reports', 'runs', ':id', 'chat'], scope: 'reports:read' },
  // Tasks
  { methods: ['GET', 'HEAD'], path: ['tasks'], scope: 'tasks:read' },
  { methods: ['POST'], path: ['tasks'], scope: 'tasks:write' },
  { methods: ['GET', 'HEAD'], path: ['tasks', ':id'], scope: 'tasks:read' },
  { methods: ['PATCH'], path: ['tasks', ':id'], scope: 'tasks:write' },
  { methods: ['POST'], path: ['tasks', ':id', 'transition'], scope: 'tasks:write' },
  { methods: ['GET', 'HEAD'], path: ['tasks', ':id', 'action-items'], scope: 'tasks:read' },
  { methods: ['POST'], path: ['tasks', ':id', 'action-items'], scope: 'tasks:write' },
  // Pull forward
  { methods: ['GET', 'HEAD'], path: ['workspace', 'pull-forward'], scope: 'tasks:read' },
  { methods: ['POST'], path: ['workspace', 'pull-forward', 'enable'], scope: 'tasks:write' },
  { methods: ['POST'], path: ['workspace', 'pull-forward', 'disable'], scope: 'tasks:write' },
  { methods: ['POST'], path: ['pull-forward', 'scan'], scope: 'tasks:write' },
  { methods: ['GET', 'HEAD'], path: ['pull-forward', 'runs'], scope: 'tasks:read' },
  { methods: ['POST'], path: ['pull-forward', 'pickup'], scope: 'tasks:write' },
  { methods: ['POST'], path: ['pull-forward', 'veto'], scope: 'tasks:write' },
  { methods: ['GET', 'HEAD'], path: ['pull-forward', 'metrics'], scope: 'tasks:read' },
  // Queue, members, action items, attachments, heartbeat, events, export
  { methods: ['GET', 'HEAD'], path: ['queue'], scope: 'tasks:read' },
  { methods: ['GET', 'HEAD'], path: ['members'], scope: 'tasks:read' },
  { methods: ['POST'], path: ['action-items'], scope: 'tasks:write' },
  { methods: ['POST'], path: ['action-items', ':id', ':action'], scope: 'tasks:write' },
  { methods: ['POST'], path: ['action-items', ':id', 'attachments'], scope: 'tasks:write' },
  { methods: ['DELETE'], path: ['action-items', ':id', 'attachments', ':att'], scope: 'tasks:write' },
  { methods: ['GET', 'HEAD'], path: ['attachments', ':id'], scope: 'tasks:read' },
  { methods: ['GET', 'HEAD'], path: ['heartbeat'], scope: 'tasks:read' },
  { methods: ['POST'], path: ['heartbeat'], scope: 'tasks:write' },
  { methods: ['GET', 'HEAD'], path: ['events'], scope: 'tasks:read' },
  { methods: ['GET', 'HEAD'], path: ['export'], scope: 'tasks:read' },
];

function requiredScopeForApiRoute(seg, method) {
  const path = seg.slice(1);
  const effectiveMethod = method === 'HEAD' ? 'GET' : method;
  for (const route of API_ROUTE_SCOPES) {
    const methods = route.methods.map((m) => (m === 'HEAD' ? 'GET' : m));
    if (!methods.includes(effectiveMethod)) continue;
    if (route.path.length !== path.length) continue;
    let matched = true;
    for (let i = 0; i < route.path.length; i += 1) {
      const part = route.path[i];
      if (part.startsWith(':')) {
        if (!path[i]) { matched = false; break; }
      } else if (part !== path[i]) {
        matched = false;
        break;
      }
    }
    if (matched) return route.scope;
  }
  return null;
}

async function dispatchApi(req, res, url, seg, method, {
  ws, workspace, actorOverride = null, key = null, ctx = { kind: 'self-hosted' },
}) {
  if (ctx && ctx.kind === 'key' && workspace) {
    ctx = { ...ctx, workspaceOwnerUserId: workspaceOwnerIdFrom(workspace) };
  }
  if (key) {
    const requiredScope = requiredScopeForApiRoute(seg, method);
    if (!requiredScope) {
      throw new HttpError(403, 'Insufficient scope', { route_unmapped: true }, 'insufficient_scope');
    }
    requireKeyScope(key, requiredScope);
  }
  const isAttachmentUpload = (seg[1] === 'action-items' && seg.length === 4
    && seg[3] === 'attachments' && method === 'POST')
    || (seg[1] === 'action-items' && seg.length === 5
      && seg[3] === 'attachments' && method === 'DELETE');
  if (!['GET', 'HEAD', 'OPTIONS'].includes(method)) {
    checkSameOrigin(req);
    if (!isAttachmentUpload && !(seg[1] === 'flows' && method === 'DELETE')) {
      requireJsonContentType(req);
    }
  }

  if (seg[1] === 'flows') {
    if (key) {
      const flowLimit = flowsRequestLimiter.hit(`key:${key.id}`);
      if (!flowLimit.allowed) {
        res.setHeader('Retry-After', String(flowLimit.retryAfter));
        throw new HttpError(429, 'Rate limit exceeded', { retry_after: flowLimit.retryAfter }, 'rate_limited');
      }
    }
    const scope = ['GET', 'HEAD', 'OPTIONS'].includes(method) ? 'flows:read' : 'flows:write';
    requireFlowsScope(key, scope);
    const caller = await resolveFlowCallerContext({ workspace, key, ctx, actorOverride });
    const idempotencyKey = typeof req.headers['idempotency-key'] === 'string'
      ? req.headers['idempotency-key'].trim()
      : '';
    const flowCtx = {
      workspaceSlug: workspace?.slug || null,
      baseUrl: PUBLIC_URL || SITE_URL,
      workspace,
      key,
      store,
      callerRole: caller.callerRole,
      importer: caller.importer,
      actor: actorOverride || caller.importer,
      idempotencyKey,
    };

    if (seg.length === 2) {
      if (method === 'GET') {
        sendJson(res, 200, await handleListFlows(ws, { ...flowCtx, url }));
        return;
      }
      if (method === 'POST') {
        const body = await readApiBody(req, actorOverride);
        const actor = actorOverride || body.actor || 'api';
        sendJson(res, 201, await handleCreateFlow(ws, body, { actor }));
        return;
      }
      throw new HttpError(405, 'Method not allowed');
    }
    if (seg.length === 3 && seg[2] === 'import') {
      if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
      const body = await readApiBody(req, actorOverride);
      const result = await handleImportFlow(ws, body, flowCtx);
      sendJson(res, result.status, result.payload);
      return;
    }
    if (seg.length === 3) {
      const id = seg[2];
      if (method === 'GET') {
        sendJson(res, 200, await handleGetFlow(ws, id, flowCtx));
        return;
      }
      if (method === 'PATCH') {
        const body = await readApiBody(req, actorOverride);
        sendJson(res, 200, await handlePatchFlow(ws, id, body, flowCtx));
        return;
      }
      if (method === 'DELETE') {
        sendJson(res, 200, await handleArchiveFlow(ws, id, flowCtx));
        return;
      }
      throw new HttpError(405, 'Method not allowed');
    }
    if (seg.length === 4 && seg[3] === 'executions') {
      if (method !== 'GET') throw new HttpError(405, 'Method not allowed');
      sendJson(res, 200, await handleListFlowExecutions(ws, seg[2], url));
      return;
    }
    if (seg.length === 5 && seg[3] === 'executions') {
      if (method === 'GET') {
        sendJson(res, 200, await handleGetFlowExecution(ws, seg[2], seg[4]));
        return;
      }
      if (method === 'PUT') {
        const body = await readApiBody(req, actorOverride);
        sendJson(res, 200, await handlePutFlowExecution(ws, seg[2], seg[4], body));
        return;
      }
      throw new HttpError(405, 'Method not allowed');
    }
    if (seg.length === 4 && seg[3] === 'schedules') {
      if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
      const body = await readApiBody(req, actorOverride);
      const result = await handleRegisterFlowSchedule(ws, seg[2], body);
      sendJson(res, result.status, result.payload);
      return;
    }
    if (seg.length === 5 && seg[3] === 'schedules') {
      if (method === 'PATCH') {
        const body = await readApiBody(req, actorOverride);
        sendJson(res, 200, await handlePatchFlowSchedule(ws, seg[2], seg[4], body));
        return;
      }
      if (method === 'DELETE') {
        sendJson(res, 200, await handleDeleteFlowSchedule(ws, seg[2], seg[4]));
        return;
      }
      throw new HttpError(405, 'Method not allowed');
    }
    if (seg.length === 4 && seg[3] === 'requests') {
      if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
      const body = await readApiBody(req, actorOverride);
      const result = await handleCreateFlowRequest(ws, seg[2], body, flowCtx);
      sendJson(res, result.status, result.payload);
      return;
    }
    throw new HttpError(404, 'Not found');
  }

  if (seg[1] === 'goals') {
    if (seg.length >= 4 && seg[3] === 'kpis') {
      const goalId = seg[2];
      if (seg.length === 4) {
        if (method === 'GET') {
          sendJson(res, 200, await handleListGoalKpis(ws, goalId));
          return;
        }
        if (method === 'POST') {
          const body = await readApiBody(req, actorOverride);
          sendJson(res, 201, await handleCreateGoalKpi(ws, goalId, body, actorOverride));
          return;
        }
        throw new HttpError(405, 'Method not allowed');
      }
      if (seg.length === 5) {
        const kpiId = seg[4];
        if (method === 'GET') {
          sendJson(res, 200, await handleGetGoalKpi(ws, goalId, kpiId));
          return;
        }
        if (method === 'PATCH') {
          const body = await readApiBody(req, actorOverride);
          sendJson(res, 200, await handlePatchGoalKpi(ws, goalId, kpiId, body, actorOverride));
          return;
        }
        throw new HttpError(405, 'Method not allowed');
      }
      if (seg.length === 6 && seg[5] === 'values') {
        if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
        const body = await readApiBody(req, actorOverride);
        sendJson(res, 201, await handleRecordGoalKpiValue(ws, goalId, seg[4], body, actorOverride));
        return;
      }
      if (seg.length === 6 && seg[5] === 'snapshots') {
        if (method !== 'GET') throw new HttpError(405, 'Method not allowed');
        sendJson(res, 200, await handleListGoalKpiSnapshots(ws, goalId, seg[4]));
        return;
      }
      throw new HttpError(404, 'Not found');
    }
    if (seg.length === 2) {
      if (method === 'GET') {
        sendJson(res, 200, await handleListGoals(ws, url, ctx));
        return;
      }
      if (method === 'POST') {
        const body = await readApiBody(req, actorOverride);
        sendJson(res, 201, await handleCreateGoal(ws, body, ctx));
        return;
      }
      throw new HttpError(405, 'Method not allowed');
    }
    if (seg.length === 3) {
      const id = seg[2];
      if (method === 'GET') {
        sendJson(res, 200, await handleGetGoal(ws, id, url, ctx, workspace));
        return;
      }
      if (method === 'PATCH') {
        const body = await readApiBody(req, actorOverride);
        sendJson(res, 200, await handlePatchGoal(ws, id, body, ctx));
        return;
      }
      throw new HttpError(405, 'Method not allowed');
    }
    if (seg.length === 4 && seg[3] === 'transition') {
      if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
      const body = await readApiBody(req, actorOverride);
      const state = body.state ?? body.to;
      sendJson(res, 200, await handlePatchGoal(ws, seg[2], { ...body, state }, ctx));
      return;
    }
    if (seg.length === 4 && seg[3] === 'check') {
      if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
      const body = await readApiBody(req, actorOverride);
      sendJson(res, 201, await handleCheckGoal(ws, seg[2], body));
      return;
    }
    if (seg.length === 4 && seg[3] === 'check-error') {
      if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
      const body = await readApiBody(req, actorOverride);
      sendJson(res, 201, await handleCheckGoalError(ws, seg[2], body));
      return;
    }
  }

  if (seg.length === 3 && seg[1] === 'metrics' && seg[2] === 'external-workspaces') {
    if (method !== 'GET') throw new HttpError(405, 'Method not allowed');
    sendJson(res, 200, await handleGetExternalWorkspacesMetric(ws, workspace));
    return;
  }

  if (seg.length === 3 && seg[1] === 'metrics' && seg[2] === 'active-users') {
    if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
    sendJson(res, 200, await handleGetActiveUsersMetric(workspace, url));
    return;
  }

  if (seg[1] === 'report-schedules') {
    requireReportScope(key, ['GET', 'HEAD', 'OPTIONS'].includes(method) ? 'reports:read' : 'reports:write');
    if (seg.length !== 2) throw new HttpError(404, 'Not found');
    if (method === 'GET') {
      sendJson(res, 200, await handleGetReportSchedule(ws, workspace));
      return;
    }
    if (method === 'PUT') {
      const body = await readApiBody(req, actorOverride);
      sendJson(res, 200, await handlePutReportSchedule(ws, workspace, body, {
        req, actor: actorOverride || 'api',
      }));
      return;
    }
    if (method === 'PATCH') {
      const body = await readApiBody(req, actorOverride);
      sendJson(res, 200, await handlePatchReportSchedule(ws, workspace, body, {
        req, actor: actorOverride || 'api',
      }));
      return;
    }
    throw new HttpError(405, 'Method not allowed');
  }

  if (seg[1] === 'reports') {
    requireReportScope(key, ['GET', 'HEAD', 'OPTIONS'].includes(method) ? 'reports:read' : 'reports:write');
    if (seg.length === 3 && seg[2] === 'data-pack') {
      if (method !== 'GET') throw new HttpError(405, 'Method not allowed');
      sendJson(res, 200, await handleGetDataPack(ws, workspace, url));
      return;
    }
    if (seg.length === 3 && seg[2] === 'preview') {
      if (method !== 'GET') throw new HttpError(405, 'Method not allowed');
      const result = await handleGetReportPreview(ws, workspace, url);
      if (url.searchParams.get('format') === 'html') {
        const html = `<!doctype html><html><head><meta charset="utf-8"><title>Tenon work log preview</title></head><body>${result.preview.body_html}</body></html>`;
        sendHtml(res, 200, html);
        return;
      }
      sendJson(res, 200, result);
      return;
    }
    if (seg.length === 4 && seg[2] === 'runs') {
      if (method !== 'GET') throw new HttpError(405, 'Method not allowed');
      sendJson(res, 200, await handleGetReportRun(ws, seg[3]));
      return;
    }
    if (seg.length === 3 && seg[2] === 'runs') {
      if (method !== 'GET') throw new HttpError(405, 'Method not allowed');
      sendJson(res, 200, await handleListReportRuns(ws, url));
      return;
    }
    if (seg.length === 3 && seg[2] === 'send-now') {
      if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
      const body = await readApiBody(req, actorOverride);
      const result = await handleSendReportNow(ws, workspace, body);
      sendJson(res, result.created ? 201 : 200, result);
      return;
    }
    if (seg.length === 5 && seg[2] === 'runs') {
      const runId = seg[3];
      if (seg[4] === 'pack') {
        if (method !== 'GET') throw new HttpError(405, 'Method not allowed');
        sendJson(res, 200, await handleGetReportRunPack(ws, workspace, runId));
        return;
      }
      if (seg[4] === 'narrative') {
        if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
        const body = await readApiBody(req, actorOverride);
        sendJson(res, 200, await handlePostReportNarrative(ws, workspace, runId, body));
        return;
      }
      if (seg[4] === 'delivered') {
        if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
        const body = await readApiBody(req, actorOverride);
        sendJson(res, 200, await handleMarkReportDelivered(ws, runId, body));
        return;
      }
      if (seg[4] === 'delivery-failed') {
        if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
        const body = await readApiBody(req, actorOverride);
        sendJson(res, 200, await handleReportDeliveryFailed(ws, runId, body));
        return;
      }
      if (seg[4] === 'chat') {
        if (method !== 'GET') throw new HttpError(405, 'Method not allowed');
        sendJson(res, 200, await handleGetReportRunChat(ws, runId));
        return;
      }
      throw new HttpError(404, 'Not found');
    }
    throw new HttpError(404, 'Not found');
  }

  if (seg[1] === 'tasks') {
    if (seg.length === 2) {
      if (method === 'GET') {
        sendJson(res, 200, await handleListTasks(ws, url, ctx));
        return;
      }
      if (method === 'POST') {
        const body = await readApiBody(req, actorOverride);
        sendJson(res, 201, await handleCreateTask(ws, body, ctx));
        return;
      }
      throw new HttpError(405, 'Method not allowed');
    }
    if (seg.length === 3) {
      const id = seg[2];
      if (method === 'GET') {
        sendJson(res, 200, await handleGetTask(ws, id, ctx));
        return;
      }
      if (method === 'PATCH') {
        const body = await readApiBody(req, actorOverride);
        sendJson(res, 200, await handlePatchTask(ws, id, body, ctx));
        return;
      }
      throw new HttpError(405, 'Method not allowed');
    }
    if (seg.length === 4 && seg[3] === 'transition') {
      if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
      const body = await readApiBody(req, actorOverride);
      sendJson(res, 200, await handleTransition(ws, seg[2], body, ctx));
      return;
    }
    if (seg.length === 4 && seg[3] === 'action-items') {
      if (method === 'GET') {
        sendJson(res, 200, await handleListTaskActionItems(ws, seg[2]));
        return;
      }
      if (method === 'POST') {
        const body = await readApiBody(req, actorOverride);
        const result = await handleCreateActionItem(ws, seg[2], body, { ctx });
        sendJson(res, result.status, result.payload);
        return;
      }
      throw new HttpError(405, 'Method not allowed');
    }
  }

  if (seg.length === 3 && seg[1] === 'workspace' && seg[2] === 'pull-forward') {
    if (method !== 'GET') throw new HttpError(405, 'Method not allowed');
    sendJson(res, 200, await handleGetPullForward(ws));
    return;
  }

  if (seg.length === 4 && seg[1] === 'workspace' && seg[2] === 'pull-forward' && seg[3] === 'enable') {
    if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
    const body = await readApiBody(req, actorOverride);
    sendJson(res, 200, await handleEnablePullForward(ws, body));
    return;
  }

  if (seg.length === 4 && seg[1] === 'workspace' && seg[2] === 'pull-forward' && seg[3] === 'disable') {
    if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
    const body = await readApiBody(req, actorOverride);
    sendJson(res, 200, await handleDisablePullForward(ws, body));
    return;
  }

  if (seg.length === 3 && seg[1] === 'pull-forward' && seg[2] === 'scan') {
    if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
    const body = await readApiBody(req, actorOverride);
    sendJson(res, 200, await handleScanPullForward(ws, body));
    return;
  }

  if (seg.length === 3 && seg[1] === 'pull-forward' && seg[2] === 'runs') {
    if (method !== 'GET') throw new HttpError(405, 'Method not allowed');
    sendJson(res, 200, await handleListPullForwardRuns(ws, url));
    return;
  }

  if (seg.length === 3 && seg[1] === 'pull-forward' && seg[2] === 'pickup') {
    if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
    const body = await readApiBody(req, actorOverride);
    sendJson(res, 200, await handlePickupPullForward(ws, body));
    return;
  }

  if (seg.length === 3 && seg[1] === 'pull-forward' && seg[2] === 'veto') {
    if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
    const body = await readApiBody(req, actorOverride);
    sendJson(res, 200, await handleVetoPullForward(ws, body));
    return;
  }

  if (seg.length === 3 && seg[1] === 'pull-forward' && seg[2] === 'metrics') {
    if (method !== 'GET') throw new HttpError(405, 'Method not allowed');
    sendJson(res, 200, await handlePullForwardMetrics(ws));
    return;
  }

  if (seg.length === 2 && seg[1] === 'queue') {
    if (method !== 'GET') throw new HttpError(405, 'Method not allowed');
    sendJson(res, 200, await handleQueue(ws, url, ctx));
    return;
  }

  if (seg.length === 2 && seg[1] === 'members') {
    if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
    sendJson(res, 200, await handleListMembers(workspace));
    return;
  }

  if (seg[1] === 'action-items' && seg.length === 2) {
    if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
    const body = await readApiBody(req, actorOverride);
    const result = await handleCreateMiscActionItem(ws, body, ctx);
    sendJson(res, result.status, result.payload);
    return;
  }

  if (seg[1] === 'action-items' && seg.length === 4) {
    if (seg[3] === 'attachments') {
      if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
      const parsed = await readMultipartForm(req);
      const altTexts = parsed.fields.alt !== undefined
        ? parsed.files.map(() => parsed.fields.alt)
        : parsed.altTexts;
      const result = await handleUploadAttachments({
        ws,
        itemId: seg[2],
        files: parsed.files,
        altTexts,
        actor: actorOverride || parsed.fields.actor || 'api',
      });
      sendJson(res, 201, {
        attachment: result.attachments[0] || null,
        attachments: result.attachments,
        action_item: result.action_item,
      });
      return;
    }
    if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
    const id = seg[2];
    const action = seg[3];
    const body = await readApiBody(req, actorOverride);
    if (action === 'answer') {
      sendJson(res, 200, await handleAnswerActionItem(ws, id, body, ctx));
      return;
    }
    if (action === 'defer') {
      sendJson(res, 200, await handleDeferActionItem(ws, id, body, ctx));
      return;
    }
    if (action === 'drop') {
      sendJson(res, 200, await handleDropActionItem(ws, id, body, ctx));
      return;
    }
    if (action === 'assign') {
      sendJson(res, 200, await handleAssignActionItem(ws, id, body, ctx));
      return;
    }
    throw new HttpError(404, 'Unknown action item action');
  }

  if (seg[1] === 'action-items' && seg.length === 5 && seg[3] === 'attachments') {
    if (method !== 'DELETE') throw new HttpError(405, 'Method not allowed');
    const result = await ws.removeAttachment(seg[2], seg[4]);
    sendJson(res, 200, {
      removed: true,
      action_item: actionItemOut(result.action_item),
    });
    return;
  }

  if (seg[1] === 'attachments' && seg.length === 3) {
    if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
    const record = await store.getAttachmentRecord(seg[2]);
    if (!record || record.workspace_id !== workspace.id) {
      throw new HttpError(404, 'Attachment not found');
    }
    await serveAttachment(req, res, record, { method });
    return;
  }

  if (seg.length === 2 && seg[1] === 'heartbeat') {
    if (method === 'GET') {
      sendJson(res, 200, await handleGetHeartbeat(ws));
      return;
    }
    if (method === 'POST') {
      const body = await readApiBody(req, actorOverride);
      sendJson(res, 201, await handlePostHeartbeat(ws, body, workspace));
      return;
    }
    throw new HttpError(405, 'Method not allowed');
  }

  if (seg.length === 2 && seg[1] === 'events') {
    if (method !== 'GET') throw new HttpError(405, 'Method not allowed');
    sendJson(res, 200, await handleEvents(ws, url));
    return;
  }

  if (seg.length === 2 && seg[1] === 'export') {
    if (method !== 'GET') throw new HttpError(405, 'Method not allowed');
    sendJson(res, 200, await handleExport(ws, workspace));
    return;
  }

  throw new HttpError(404, 'Not found');
}

const server = http.createServer(async (req, res) => {
  applySecurityHeaders(res);
  const requestId = newId('req');
  req.tenonRequestId = requestId;
  res.setHeader('x-request-id', requestId);
  startRequestLog(req, res, { requestId });
  // Canonical-host redirect runs before routing and before auth.
  const canonicalOrigin = canonicalHostRedirect(req.headers.host);
  if (canonicalOrigin) {
    const pathAndQuery = req.url && req.url.startsWith('/') ? req.url : `/${req.url || ''}`;
    res.writeHead(301, {
      location: `${canonicalOrigin}${pathAndQuery}`,
      'cache-control': 'no-store',
      'content-length': 0,
    });
    res.end();
    return;
  }
  try {
    const url = new URL(req.url, 'http://localhost');
    let seg;
    try {
      seg = url.pathname.split('/').filter(Boolean).map((s) => decodeURIComponent(s));
    } catch {
      throw new HttpError(400, 'Invalid URL encoding');
    }
    const method = req.method || 'GET';

    // Public crawler files: no auth, available on every surface/mode.
    if (seg.length === 1 && (seg[0] === 'robots.txt' || seg[0] === 'sitemap.xml')) {
      if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
      const isRobots = seg[0] === 'robots.txt';
      const body = isRobots ? ROBOTS_TXT : renderSitemapXml();
      const headers = {
        'content-type': isRobots ? 'text/plain; charset=utf-8' : 'application/xml; charset=utf-8',
        'cache-control': 'public, max-age=3600',
        'content-length': Buffer.byteLength(body),
      };
      if (method === 'HEAD') {
        res.writeHead(200, headers);
        res.end();
      } else {
        res.writeHead(200, headers);
        res.end(body);
      }
      return;
    }

    // Public Products menu JSON: no auth, available on every surface/mode.
    // Context4 fetches this cross-origin so lib/products.mjs stays the single
    // source for all five product menus.
    if (seg.length === 1 && seg[0] === 'products-menu.json') {
      if (!['GET', 'HEAD', 'OPTIONS'].includes(method)) throw new HttpError(405, 'Method not allowed');
      const corsOrigin = productsMenuCorsOrigin(req.headers.origin);
      const baseHeaders = { vary: 'Origin' };
      if (corsOrigin) baseHeaders['access-control-allow-origin'] = corsOrigin;
      if (method === 'OPTIONS') {
        res.writeHead(204, {
          ...baseHeaders,
          'access-control-allow-methods': 'GET, HEAD, OPTIONS',
          'access-control-allow-headers': 'accept, content-type',
          'access-control-max-age': '86400',
          'content-length': 0,
        });
        res.end();
        return;
      }
      const body = JSON.stringify(PRODUCT_MENU);
      res.writeHead(200, {
        ...baseHeaders,
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'public, max-age=300',
        'content-length': Buffer.byteLength(body),
      });
      res.end(method === 'HEAD' ? undefined : body);
      return;
    }

    // Public brand assets: no auth, available on every surface/mode.
    const publicAsset = seg.length === 1
      ? PUBLIC_ASSETS[seg[0]]
      : null;
    if (publicAsset) {
      if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
      const headers = {
        'content-type': publicAsset.type,
        'cache-control': 'public, max-age=86400',
        'content-length': publicAsset.body.length,
      };
      res.writeHead(200, headers);
      res.end(method === 'HEAD' ? undefined : publicAsset.body);
      return;
    }

    // Public consent banner script: same-origin, no auth, available on every surface/mode.
    if (seg.length === 2 && seg[0] === 'assets' && seg[1] === 'consent.js') {
      if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
      const headers = {
        'content-type': 'application/javascript; charset=utf-8',
        'cache-control': 'public, max-age=300',
        'content-length': Buffer.byteLength(CONSENT_JS),
      };
      res.writeHead(200, headers);
      res.end(method === 'HEAD' ? undefined : CONSENT_JS);
      return;
    }

    // Public UI behaviour (sign-in pressed state, copy-link): same-origin, no auth.
    if (seg.length === 2 && seg[0] === 'assets' && seg[1] === 'tenon-ui.js') {
      if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
      const headers = {
        'content-type': 'application/javascript; charset=utf-8',
        'cache-control': 'public, max-age=300',
        'content-length': Buffer.byteLength(TENON_UI_JS),
      };
      res.writeHead(200, headers);
      res.end(method === 'HEAD' ? undefined : TENON_UI_JS);
      return;
    }

    // Flows editor behaviour: same-origin, no auth.
    if (seg.length === 2 && seg[0] === 'assets' && seg[1] === 'flows-ui.js') {
      if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
      const headers = {
        'content-type': 'application/javascript; charset=utf-8',
        'cache-control': 'public, max-age=300',
        'content-length': Buffer.byteLength(FLOWS_UI_JS),
      };
      res.writeHead(200, headers);
      res.end(method === 'HEAD' ? undefined : FLOWS_UI_JS);
      return;
    }

    // Flows run-detail behaviour: same-origin, no auth.
    if (seg.length === 2 && seg[0] === 'assets' && seg[1] === 'flows-run.js') {
      if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
      const headers = {
        'content-type': 'application/javascript; charset=utf-8',
        'cache-control': 'public, max-age=300',
        'content-length': Buffer.byteLength(FLOWS_RUN_JS),
      };
      res.writeHead(200, headers);
      res.end(method === 'HEAD' ? undefined : FLOWS_RUN_JS);
      return;
    }

    // Public legal pages: no auth, available on every surface/mode.
    if (seg.length === 1 && (seg[0] === 'privacy' || seg[0] === 'privacy.md' || seg[0] === 'terms' || seg[0] === 'terms.md')) {
      if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
      const isMd = seg[0].endsWith('.md');
      const isTerms = seg[0].startsWith('terms');
      const md = isTerms ? TERMS_MD : PRIVACY_MD;
      if (method === 'HEAD') {
        res.writeHead(200, isMd
          ? {
              'content-type': 'text/markdown; charset=utf-8',
              'cache-control': 'public, max-age=300',
              'x-content-type-options': 'nosniff',
            }
          : { 'content-type': 'text/html; charset=utf-8' });
        res.end();
      } else if (isMd) {
        sendMarkdown(res, 200, md);
      } else {
        sendHtml(res, 200, isTerms ? renderTermsPage() : renderPrivacyPage());
      }
      return;
    }

    // Public support page: no auth, available on every surface/mode.
    if (seg.length === 1 && seg[0] === 'support') {
      if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
      if (method === 'HEAD') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end();
      } else {
        sendHtml(res, 200, renderSupportPage());
      }
      return;
    }

    // Public agent onboarding doc: no auth, available on every surface/mode.
    if (seg.length === 1 && seg[0] === 'agents.md') {
      if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
      const wantsHtml = acceptsHtml(req);
      res.setHeader('vary', 'Accept');
      if (method === 'HEAD') {
        res.writeHead(200, {
          'content-type': wantsHtml ? 'text/html; charset=utf-8' : 'text/markdown; charset=utf-8',
          'cache-control': 'public, max-age=300',
          'x-content-type-options': 'nosniff',
        });
        res.end();
      } else if (wantsHtml) {
        const html = renderAgentsPage();
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'public, max-age=300',
          'content-length': Buffer.byteLength(html),
        });
        res.end(html);
      } else {
        sendMarkdown(res, 200, AGENT_DOC_MD);
      }
      return;
    }

    // Public agent-install skill: no auth, available on every surface/mode.
    if (seg.length === 1 && seg[0] === 'skill.md') {
      if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
      if (method === 'HEAD') {
        res.writeHead(200, {
          'content-type': 'text/markdown; charset=utf-8',
          'cache-control': 'public, max-age=300',
          'x-content-type-options': 'nosniff',
        });
        res.end();
      } else {
        sendMarkdown(res, 200, SKILL_MD);
      }
      return;
    }

    // Spaces -> tenon service endpoints. Service-token only (sp2); they work on
    // every surface (tenon-ui, tenon-api, local) and never accept a session cookie.
    if (seg.length === 3 && seg[0] === 'api' && seg[1] === 'service'
        && seg[2] === 'activity-events') {
      await handleActivityEventsIngest(req, res, method);
      return;
    }
    if (seg.length === 5 && seg[0] === 'api' && seg[1] === 'service'
        && seg[2] === 'metrics' && seg[3] === 'external-workspaces' && seg[4] === 'refresh') {
      await handleMetricsRefresh(req, res, method);
      return;
    }
    // Scheduler runbook alias: POST /api/metrics/external-workspaces/refresh (same OIDC-only auth).
    if (seg.length === 4 && seg[0] === 'api' && seg[1] === 'metrics'
        && seg[2] === 'external-workspaces' && seg[3] === 'refresh') {
      await handleMetricsRefresh(req, res, method);
      return;
    }

    if (seg.length === 5 && seg[0] === 'api' && seg[1] === 'service' && seg[2] === 'workspaces') {
      if (seg[4] === 'export') { await handleTenonServiceExport(req, res, method); return; }
      if (seg[4] === 'purge') { await handleTenonServicePurge(req, res, method); return; }
      if (seg[4] === 'keys') { await handleTenonServiceKeys(req, res, method, seg[3], null, null); return; }
      throw new HttpError(404, 'Not found');
    }
    if (seg.length === 7 && seg[0] === 'api' && seg[1] === 'service' && seg[2] === 'workspaces'
        && seg[4] === 'keys' && seg[6] === 'revoke') {
      await handleTenonServiceKeys(req, res, method, seg[3], seg[5], 'revoke');
      return;
    }

    // Public changelog: no session, no workspace; GET public, POST bearer key.
    // Available on every surface so tenon-api and local runs behave identically.
    if (seg.length === 2 && seg[0] === 'api' && seg[1] === 'changelog') {
      await handleChangelogApi(req, res, url, method);
      return;
    }
    if (seg.length === 3 && seg[0] === 'api' && seg[1] === 'changelog') {
      await handleChangelogApi(req, res, url, method, seg[2]);
      return;
    }

    // Public Flows read-only API/page (Flows showcase spec §3), before workspace
    // resolution and surface checks: no auth, GET/HEAD only.
    if (seg[0] === 'api' && seg.length === 4 && seg[1] === 'public' && seg[2] === 'flows') {
      await handlePublicFlowApi(req, res, seg[3], method);
      return;
    }
    if (seg[0] === 'assets' && seg.length === 2 && seg[1] === 'flows-public.js') {
      if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
      res.writeHead(200, {
        'content-type': 'application/javascript; charset=utf-8',
        'cache-control': 'public, max-age=300',
        'content-length': Buffer.byteLength(PUBLIC_FLOWS_JS),
      });
      res.end(method === 'HEAD' ? undefined : PUBLIC_FLOWS_JS);
      return;
    }
    if (seg[0] === 'public' && seg.length === 3 && seg[1] === 'flows') {
      await handlePublicFlowPage(req, res, seg[2], method);
      return;
    }
    if (seg[0] === 'public' && seg.length === 4 && seg[1] === 'flows' && seg[3] === 'import') {
      await handlePublicFlowImport(req, res, seg[2]);
      return;
    }

    if (SURFACE === 'api' && !(
      seg[0] === 'api' ||
      (seg.length === 1 && (seg[0] === 'health' || seg[0] === 'mcp'))
    )) {
      throw new HttpError(404, 'Not found');
    }
    // The lead sink (POST /api/leads) is a public endpoint authenticated by the
    // shared secret, not a session or API key, and it lives on the tasks host:
    // tenon-ui runs TENON_SURFACE=ui, so it must pass this surface check. Every
    // other /api/* path stays API-only.
    const isLeadSink = seg.length === 2 && seg[0] === 'api' && seg[1] === 'leads';
    if (SURFACE === 'ui' && (seg[0] === 'api' || (seg.length === 1 && seg[0] === 'mcp'))
        && !isLeadSink) {
      throw new HttpError(404, 'Not found');
    }

    if (AUTH_ON) {
      await handleHosted(req, res, url, seg, method);
      return;
    }

    const { ws, workspace } = await resolveRequestWorkspace(req);
    setRequestWorkspace(res, workspace);

    if (seg.length === 1 && seg[0] === 'mcp') {
      if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
      await handleMcp(req, res, method, { ws, workspace, actorOverride: null, key: null });
      return;
    }

    if (seg[0] === 'attachments' && seg.length === 2) {
      if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
      const record = await store.getAttachmentRecord(seg[1]);
      if (!record || record.workspace_id !== workspace.id) {
        throw new HttpError(404, 'Attachment not found');
      }
      await serveAttachment(req, res, record, { method });
      return;
    }

    if (seg.length === 0) {
      if (method !== 'GET' && method !== 'HEAD') {
        throw new HttpError(405, 'Method not allowed');
      }
      const html = await renderPage(ws, url, { workspace, origin: requestOrigin(req) });
      if (method === 'HEAD') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end();
      } else {
        sendHtml(res, 200, html);
      }
      return;
    }

    if (seg.length === 1 && seg[0] === 'health') {
      if (method !== 'GET') throw new HttpError(405, 'Method not allowed');
      sendJson(res, 200, await handleHealth(ws));
      return;
    }

    if (seg.length === 1 && seg[0] === 'settings') {
      if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
      const html = await renderSettingsPage(workspace, { workspace, origin: requestOrigin(req) }, { flash: await flashHtml(ws, url) });
      if (method === 'HEAD') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end();
      } else {
        sendHtml(res, 200, html);
      }
      return;
    }
    if (seg.length === 2 && seg[0] === 'reports') {
      if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
      const run = await store.getReportRunById(seg[1]);
      if (!run || run.workspace_id !== workspace.id) {
        sendHtml(res, 404, renderNotFoundPage('That report does not exist.'));
        return;
      }
      const html = renderReportPage(run, { ctx: { base: '' }, workspace });
      if (method === 'HEAD') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end();
      } else {
        sendHtml(res, 200, html);
      }
      return;
    }

    if (seg[0] === 'settings' && seg[1] === 'pull-forward' && seg.length === 3
        && (seg[2] === 'enable' || seg[2] === 'disable')) {
      if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
      checkSameOrigin(req);
      const form = await readFormBody(req);
      await handlePullForwardToggleForm(res, {
        ws,
        workspace,
        ctx: { workspace, origin: requestOrigin(req) },
        action: seg[2],
        form,
        actor: 'owner',
      });
      return;
    }

    if (seg.length === 1 && (seg[0] === 'decisions' || seg[0] === 'work-log' || seg[0] === 'next-work')) {
      if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
      const html = seg[0] === 'decisions'
        ? await renderDecisionsPage(ws, url)
        : seg[0] === 'work-log'
          ? await renderWorkLogPage(ws, url)
          : await renderNextWorkPage(ws, url);
      if (method === 'HEAD') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end();
      } else {
        sendHtml(res, 200, html);
      }
      return;
    }

    if (seg[0] === 'flows') {
      const ctx = { base: '', workspaceSlug: workspace?.slug || null, product: 'flows' };
      if (seg.length === 1) {
        if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
        const html = await renderFlowsListPage(ws, url, ctx);
        if (method === 'HEAD') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(); }
        else sendHtml(res, 200, html);
        return;
      }
      if (seg.length === 2 && seg[1] === 'new') {
        if (method === 'POST') {
          await handleFlowsCreateForm(req, res, url, ws, ctx);
          return;
        }
        if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
        const html = await renderNewFlowPage(ws, url, ctx);
        if (method === 'HEAD') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(); }
        else sendHtml(res, 200, html);
        return;
      }
      if (seg.length === 2 && seg[1] === 'runs') {
        if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
        const html = await renderAllFlowRunsPage(ws, url, ctx);
        if (method === 'HEAD') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(); }
        else sendHtml(res, 200, html);
        return;
      }
      const flowId = seg[1];
      if (seg.length === 2) {
        if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
        const html = await renderFlowEditorPage(ws, flowId, url, ctx);
        if (!html) {
          sendHtml(res, 404, renderMessagePage('Not found', `No flow with id "${flowId}".`, { link: '/flows', linkLabel: 'Back to Flows' }));
          return;
        }
        if (method === 'HEAD') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(); }
        else sendHtml(res, 200, html);
        return;
      }
      if (seg.length === 3 && seg[2] === 'runs') {
        if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
        const html = await renderFlowRunsPage(ws, flowId, url, ctx);
        if (!html) {
          sendHtml(res, 404, renderMessagePage('Not found', `No flow with id "${flowId}".`, { link: '/flows', linkLabel: 'Back to Flows' }));
          return;
        }
        if (method === 'HEAD') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(); }
        else sendHtml(res, 200, html);
        return;
      }
      if (seg.length === 4 && seg[2] === 'runs') {
        if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
        const html = await renderRunDetailPage(ws, flowId, seg[3], url, ctx);
        if (!html) {
          sendHtml(res, 404, renderMessagePage('Not found', `No run with id "${seg[3]}".`, { link: `/flows/${encodeURIComponent(flowId)}/runs`, linkLabel: 'Back to Runs' }));
          return;
        }
        if (method === 'HEAD') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(); }
        else sendHtml(res, 200, html);
        return;
      }
      if (seg.length === 3 && seg[2] === 'save') {
        if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
        await handleFlowsSaveJson(req, res, ws, flowId, ctx);
        return;
      }
      if (seg.length === 3 && seg[2] === 'layout') {
        if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
        await handleFlowsLayoutJson(req, res, ws, flowId, ctx);
        return;
      }
      if (seg.length === 3 && seg[2] === 'visibility') {
        if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
        await handleFlowsVisibilityJson(req, res, ws, flowId, ctx);
        return;
      }
      if (seg.length === 3 && seg[2] === 'delete') {
        if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
        await handleFlowsDeleteForm(req, res, url, ws, flowId, ctx);
        return;
      }
      if (seg.length === 3 && seg[2] === 'schedule') {
        if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
        await handleFlowsScheduleRequest(req, res, url, ws, flowId, ctx);
        return;
      }
      if (seg.length === 3 && seg[2] === 'requests') {
        if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
        await handleFlowsRequestJson(req, res, ws, flowId, ctx);
        return;
      }
      throw new HttpError(404, 'Not found');
    }

    if (seg[0] === 'goals') {
      if (seg.length === 2 && seg[1] === 'new') {
        if (method === 'POST') {
          checkSameOrigin(req);
          const form = await readFormBody(req);
          await handleNewGoalForm(res, ws, {}, url, form, { actor: 'owner' });
          return;
        }
        if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
        const html = await renderNewGoalPage(ws, url, {});
        if (method === 'HEAD') {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
          res.end();
        } else {
          sendHtml(res, 200, html);
        }
        return;
      }
      if (seg.length === 2 && method === 'POST') {
        checkSameOrigin(req);
        const form = await readFormBody(req);
        const row = await ws.getGoalRow(seg[1]);
        if (!row) {
          sendHtml(res, 404, renderNotFoundPage(`No goal with id "${seg[1]}".`));
          return;
        }
        if (isLockedGoal(row)) {
          const html = await renderGoalPage(ws, row, url, {}, { error: 'This goal is locked. Pull forward mode is controlled by the workspace switch.' });
          sendHtml(res, 409, html);
          return;
        }
        await handleGoalContextForm(res, form, row, ws, {}, url, { actor: 'owner' });
        return;
      }
      if (seg[2] === 'kpis' && (seg.length === 3 || (seg.length === 5 && seg[4] === 'snapshots'))) {
        if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
        checkSameOrigin(req);
        const form = await readFormBody(req);
        const row = await ws.getGoalRow(seg[1]);
        if (!row) {
          sendHtml(res, 404, renderNotFoundPage(`No goal with id "${seg[1]}".`));
          return;
        }
        if (seg.length === 3) {
          await handleGoalKpiCreateForm(res, ws, {}, row, form, url, { actor: 'owner' });
          return;
        }
        await handleGoalKpiSnapshotForm(res, ws, {}, row, seg[3], form, url, { actor: 'owner' });
        return;
      }
      if (method !== 'GET' && method !== 'HEAD') {
        throw new HttpError(405, 'Method not allowed');
      }
      if (seg.length === 2) {
        const row = await ws.getGoalRow(seg[1]);
        if (row) {
          const html = await renderGoalPage(ws, row, url);
          if (method === 'HEAD') {
            res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
            res.end();
          } else {
            sendHtml(res, 200, html);
          }
          return;
        }
        const html = renderNotFoundPage(`No goal with id "${seg[1]}".`);
        if (method === 'HEAD') {
          res.writeHead(404, { 'content-type': 'text/html; charset=utf-8' });
          res.end();
        } else {
          sendHtml(res, 404, html);
        }
        return;
      }
      const html = renderNotFoundPage('That goal page does not exist.');
      if (method === 'HEAD') {
        res.writeHead(404, { 'content-type': 'text/html; charset=utf-8' });
        res.end();
      } else {
        sendHtml(res, 404, html);
      }
      return;
    }

    if (seg[0] === 'api') {
      await dispatchApi(req, res, url, seg, method, {
        ws,
        workspace,
        ctx: { kind: 'self-hosted' },
      });
      return;
    }

    if (seg[0] === 'ui') {
      if (seg.length === 4 && (seg[1] === 'goals' || seg[1] === 'tasks') && seg[3] === 'priority') {
        if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
        checkSameOrigin(req);
        const form = await readFormBody(req);
        if (seg[1] === 'goals') {
          const priorityRow = await ws.getGoalRow(seg[2]);
          if (priorityRow && isLockedGoal(priorityRow)) {
            const html = await renderGoalPage(ws, priorityRow, url, {}, { error: 'This goal is locked. Pull forward mode is controlled by the workspace switch.' });
            sendHtml(res, 409, html);
            return;
          }
        }
        await handlePriorityForm(res, form, seg[1] === 'goals' ? 'goal' : 'task', seg[2], ws, {}, {
          base: '',
          actor: 'owner',
          hosted: false,
        });
        return;
      }
      if (seg.length === 4 && seg[1] === 'goals' && (seg[3] === 'state' || seg[3] === 'edit')) {
        if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
        checkSameOrigin(req);
        const form = await readFormBody(req);
        const row = await ws.getGoalRow(seg[2]);
        if (!row) {
          sendHtml(res, 404, renderNotFoundPage(`No goal with id "${seg[2]}".`));
          return;
        }
        if (isLockedGoal(row)) {
          const html = await renderGoalPage(ws, row, url, {}, { error: 'This goal is locked. Pull forward mode is controlled by the workspace switch.' });
          sendHtml(res, 409, html);
          return;
        }
        if (seg[3] === 'state') {
          await handleGoalStateForm(res, form, row, ws, {}, { actor: 'owner', base: '' });
        } else {
          await handleGoalEditForm(res, form, row, ws, {}, url, { actor: 'owner', base: '' });
        }
        return;
      }
      if (seg.length === 4 && seg[1] === 'tasks' && seg[3] === 'bump') {
        if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
        checkSameOrigin(req);
        const form = await readFormBody(req);
        await handleBumpForm(res, form, seg[2], ws, { base: '', actor: 'owner' });
        return;
      }
      if (
        seg.length === 4 &&
        seg[1] === 'action-items' &&
        ['answer', 'defer', 'drop'].includes(seg[3])
      ) {
        if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
        checkSameOrigin(req);
        const id = seg[2];
        const action = seg[3];
        const form = await readFormBody(req);
        const returnPath = safeReturnPath(form.return);
        try {
          if (action === 'answer') {
            const result = await handleAnswerActionItem(ws, id, {
              option: form.option ?? null,
              answer: form.answer ?? null,
              note: form.note ?? null,
              answered_by: 'owner',
              actor: 'owner',
            });
            const flash = result.action_item.kind === 'action'
              ? 'done'
              : result.action_item.answer_option
                ? 'answered'
                : 'answered_text';
            uiRedirect(res, returnPath, flash, id);
            return;
          }
          if (action === 'defer') {
            const rawHours = form.defer_hours;
            const hours = rawHours === undefined || rawHours === '' ? NaN : Number(rawHours);
            if (!Number.isFinite(hours) || hours < 1 || hours > 720) {
              throw new HttpError(400, 'defer_hours must be between 1 and 720', undefined, 'bad_defer');
            }
            const until = new Date(Date.now() + hours * 3600 * 1000).toISOString();
            await handleDeferActionItem(ws, id, { until, actor: 'owner' });
            uiRedirect(res, returnPath, 'deferred', id);
            return;
          }
          await handleDropActionItem(ws, id, { reason: form.reason, actor: 'owner' });
          uiRedirect(res, returnPath, 'dropped', id);
          return;
        } catch (err) {
          if (err instanceof HttpError) {
            let code;
            if (err.status === 409) code = 'already_answered';
            else if (err.status === 404) code = 'not_found';
            else if (err.status === 400) {
              code = err.code && FLASH_ERR_CODES.has(err.code) ? err.code : 'bad_request';
            } else {
              code = 'bad_request';
            }
            uiRedirect(res, returnPath, code, id);
            return;
          }
          throw err;
        }
      }
      throw new HttpError(404, 'Not found');
    }

    throw new HttpError(404, 'Not found');
  } catch (err) {
    if (err instanceof HttpError) {
      setRequestErrorCode(res, err.code || defaultErrorCode(err.status));
      if (err.headers && typeof err.headers === 'object') {
        for (const [key, value] of Object.entries(err.headers)) res.setHeader(key, value);
      }
      const payload = { error: err.message };
      if (err.details !== undefined) payload.details = err.details;
      // Every generic 400/415 API error carries a stable code, even when the
      // throw site did not set one; route-specific codes are preserved.
      const code = err.code !== undefined
        ? err.code
        : ([400, 415].includes(err.status) ? defaultErrorCode(err.status) : undefined);
      if (code !== undefined) payload.code = code;
      sendJson(res, err.status, payload);
    } else {
      setRequestErrorCode(res, 'internal_error');
      console.error('[tasks-service] unhandled error:', err);
      sendJson(res, 500, { error: 'Internal server error' });
    }
  }
});

server.listen(PORT, HOST, () => {
  const addr = server.address();
  const actualPort = addr && typeof addr === 'object' ? addr.port : PORT;
  console.log(`[tasks-service] listening on http://${HOST}:${actualPort} (store: ${STORE_KIND}${store.kind === 'sqlite' ? `, db: ${DB_PATH}` : ''})`);
});

// Test seam: clear per-IP login rate-limit state between test cases. Production code never
// calls this; the production limit stays 20 per 60s.
export function resetLoginLimiter() {
  loginLimiter.entries.clear();
}

export { server, db, runMigrations, store };

function shutdown(signal) {
  console.log(`[tasks-service] ${signal} received, shutting down`);
  server.close(async () => {
    try {
      await store.close();
    } catch {
      // ignore
    }
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 5000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
