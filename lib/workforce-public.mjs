// Tenon Workforce — public org sharing (Monday MVP).
// Pure functions: slug validation, allowlist serializer, redaction, fail-closed
// denylist scan, and the stateless public MCP JSON-RPC handler. No HTTP or store here.

import { HttpError, nowIso } from './core.mjs';
import { WORKFORCE_VERSION, MAX_INSTRUCTIONS_CHARS } from './workforce-core.mjs';

export const PUBLIC_ORG_FORMAT = 'tenon-workforce-public-org';
export const PUBLIC_ORG_FORMAT_VERSION = 1;
export const PUBLIC_SLUG_RE = /^[a-z0-9][a-z0-9-]{1,62}$/;
export const PUBLIC_SLUG_RESERVED = new Set(['api', 'mcp', 'public', 'health', 'default']);

// Fail-closed denylist scanned as literal, case-insensitive substrings over the
// serialized public payload. Extended to the full sanitization bar (Cipher F5/F7):
// operator identity, private projects/companies, internal service names and
// hosts, internal tooling, GCP ids and the internal model namespace.
export const PUBLIC_DENYLIST = [
  '@',
  '/home/node',
  '192.168',
  'sk-',
  'ghp_',
  'xoxb-',
  'tnn_',
  'wfe_',
  // operator identity / personal life
  'slava',
  'viacheslav',
  'kovalevskyi',
  'ivanna',
  'wife',
  'family',
  'jesskovalevskyi',
  // private projects / employers / brokers
  'context4',
  'contextual-llm',
  'b0noi',
  'alphabet',
  'alpaca',
  'robinhood',
  // internal service names, hosts and the model namespace
  'tenon-api',
  'tenon-ui',
  'tenon-spaces',
  'tenon-landing',
  'tenoncrew',
  '.run.app',
  'tenon.page',
  'spark-cluster',
  // GCP project ids
  'gen-lang-client-',
  'tenon-518418',
  // internal tooling
  'gcloud',
  'gogcli',
  'github-private',
  '1password',
  'keyring',
];

// Public crew showcase (the designated workspace at slug "public") publishes the
// crew's real prompts. The bar is the same for personal data, secrets, private
// hosts and tokens, but Tenon's public product name/URL and the placeholder
// email `user@example.com` are intentional. Never use this list for a
// user-published public org: that path keeps PUBLIC_DENYLIST above.
export const PUBLIC_CREW_DENYLIST = [
  '/home/node',
  '.openclaw',
  '.keyring',
  'sk-',
  'ghp_',
  'gho_',
  'xoxb-',
  'tnn_',
  'wfe_',
  'AIza',
  // operator identity / personal life
  'slava',
  'viacheslav',
  'kovalevskyi',
  'ivanna',
  'wife',
  'family',
  'jesskovalevskyi',
  'facebook',
  'personal life',
  'interview',
  // private projects / employers / brokers
  'context4',
  'contextual-llm',
  'b0noi',
  'alphabet',
  'alpaca',
  'robinhood',
  'boxwith',
  // private hosts and internal-only names
  '.run.app',
  'tenon-api-',
  'tenon-ui-',
  'tenon-spaces-',
  'tenon-landing-',
  'tenoncrew',
  'spark-cluster',
  // GCP project ids
  'gen-lang-client-',
  'tenon-518418',
  // internal tooling / secret-store references
  'gogcli',
  'github-private',
  '1password',
  'keyring',
  'GOG_KEYRING_PASSWORD',
  'tenon-google-client-secret',
  'tenon-session-secret',
  'TENON_GOOGLE_CLIENT_SECRET',
  'TENON_SESSION_SECRET',
  'TENON_GOOGLE_CLIENT_ID',
  'secret manager',
  // secret shapes
  'private_key',
  'authorization: bearer',
  'ya29.',
  'BEGIN PRIVATE KEY',
];

export function validatePublicSlug(value) {
  if (typeof value !== 'string') throw new HttpError(400, 'slug is required and must be a string');
  const slug = value.trim();
  if (!PUBLIC_SLUG_RE.test(slug)) {
    throw new HttpError(400, 'slug must match ^[a-z0-9][a-z0-9-]{1,62}$');
  }
  if (PUBLIC_SLUG_RESERVED.has(slug)) {
    throw new HttpError(400, `slug "${slug}" is reserved`);
  }
  return slug;
}

export function publicOrgUrl(slug, publicUrl = null) {
  const base = publicUrl ? String(publicUrl).replace(/\/+$/, '') : '';
  return `${base}/public/orgs/${encodeURIComponent(slug)}`;
}

function byString(field, idField = 'id') {
  return (a, b) => String(a[field] ?? '').localeCompare(String(b[field] ?? ''))
    || String(a[idField] ?? '').localeCompare(String(b[idField] ?? ''));
}

// Allowlist-only public envelope. Any field not named here never leaves the server.
export function buildPublicOrg({
  slug,
  org = {},
  teams = [],
  positions = [],
  employees = [],
  edges = [],
  now = nowIso(),
}) {
  const orgOut = {
    name: org?.name ?? null,
    timezone: org?.timezone ?? null,
    currency: org?.currency ?? null,
  };

  const teamOuts = teams.map((t) => ({
    id: t.id,
    name: t.name ?? null,
    slug: t.slug ?? null,
    parent_team_id: t.parent_team_id ?? null,
    lead_employee_id: t.lead_employee_id ?? null,
    charter: t.charter ?? null,
  })).sort(byString('name'));

  const positionOuts = positions.map((p) => ({
    id: p.id,
    team_id: p.team_id ?? null,
    title: p.title ?? null,
    role_key: p.role_key ?? null,
    reports_to_position_id: p.reports_to_position_id ?? null,
    status: p.status ?? 'open',
  })).sort(byString('title'));

  const employeeOuts = employees.map((e) => {
    const instructions = e.instructions ?? null;
    if (instructions !== null) {
      if (typeof instructions !== 'string') {
        throw new HttpError(400, `Employee ${e.id} instructions must be a string`);
      }
      if (instructions.length > MAX_INSTRUCTIONS_CHARS) {
        throw new HttpError(400, `Employee ${e.id} instructions is too long (max ${MAX_INSTRUCTIONS_CHARS} chars)`);
      }
    }
    return {
      id: e.id,
      display_name: e.display_name ?? null,
      title: e.title ?? null,
      role_key: e.role_key ?? null,
      agent_handle: e.agent_handle ?? null,
      team_id: e.team_id ?? null,
      position_id: e.position_id ?? null,
      reports_to_employee_id: e.reports_to_employee_id ?? null,
      program: e.program ?? null,
      model: e.model ?? null,
      tools: Array.isArray(e.tools) ? e.tools.filter((t) => typeof t === 'string') : [],
      instructions,
    };
  }).sort(byString('display_name'));

  const edgeOuts = edges
    .filter((e) => !e.effective_to || String(e.effective_to) > String(now))
    .map((e) => ({
      employee_id: e.employee_id,
      manager_employee_id: e.manager_employee_id,
      kind: e.kind ?? 'line',
    }))
    .sort((a, b) => String(a.employee_id ?? '').localeCompare(String(b.employee_id ?? ''))
      || String(a.manager_employee_id ?? '').localeCompare(String(b.manager_employee_id ?? '')));

  return {
    format: PUBLIC_ORG_FORMAT,
    format_version: PUBLIC_ORG_FORMAT_VERSION,
    slug,
    name: orgOut.name,
    generated_at: now,
    org: orgOut,
    teams: teamOuts,
    positions: positionOuts,
    employees: employeeOuts,
    reporting_edges: edgeOuts,
  };
}

// --- Redaction --------------------------------------------------------------
// Applied to prompt text and all public string fields before upload and again on
// public read. Replaces known secret-bearing shapes with stable placeholders.

export function redactText(input, options = {}) {
  if (typeof input !== 'string') return input;
  let text = input;
  const keepPlaceholderEmail = options.keepPlaceholderEmail === true;
  const placeholderEmail = '\u0000USER_EMAIL_PLACEHOLDER\u0000';
  if (keepPlaceholderEmail) {
    text = text.replace(/user@example\.com/gi, placeholderEmail);
  }

  // Emails (including service-account addresses) and bare email prefixes.
  text = text.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9._%+-]*/g, '[redacted-email]');
  // Any remaining @ (e.g. social handles) so the denylist stays clean.
  text = text.replace(/@/g, '[redacted-at]');

  // Local OpenClaw paths.
  text = text.replace(/\/home\/node[^\s`"')\]]*/g, '[openclaw-path]');

  // Private IPv4 ranges.
  text = text.replace(
    /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})\b/g,
    '[private-ip]'
  );

  // Token prefixes (only token-shaped runs; plain words like "task-id" are not tokens).
  text = text.replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, '[redacted-token]');
  text = text.replace(/\bghp_[A-Za-z0-9]{8,}\b/g, '[redacted-token]');
  text = text.replace(/\bxoxb-[A-Za-z0-9-]{8,}\b/g, '[redacted-token]');
  text = text.replace(/\btnn_[A-Za-z0-9_-]{8,}\b/g, '[redacted-token]');
  text = text.replace(/\bwfe_[A-Za-z0-9_-]{8,}\b/g, '[redacted-token]');

  // GCP project ids and 12-digit project numbers.
  text = text.replace(/gen-lang-client-\d+/g, '[redacted-project]');
  text = text.replace(/\b\d{12}\b/g, '[redacted-project]');

  // Account/repo names that contain the personal surname.
  text = text.replace(/jesskovalevskyi/gi, '[redacted-account]');
  text = text.replace(/kovalevskyi/gi, '[redacted-name]');

  // Benign prose compounds that contain the literal token prefix "sk-". The
  // denylist is fail-closed on literal "sk-", so normalize these two shapes.
  text = text.replace(/task-id/gi, 'task_id');
  text = text.replace(/risk-based/gi, 'risk based');

  if (keepPlaceholderEmail) {
    text = text.replaceAll(placeholderEmail, 'user@example.com');
  }

  return text;
}

// Structural keys keep their exact value so redaction never corrupts an id, slug or
// reference. Everything else is treated as human-readable text and redacted.
const STRUCTURAL_KEYS = new Set([
  'format', 'format_version', 'slug', 'generated_at', 'exported_at',
  'id', 'team_id', 'position_id', 'employee_id', 'manager_employee_id',
  'reports_to_position_id', 'reports_to_employee_id', 'lead_employee_id',
  'parent_team_id', 'role_key', 'agent_handle', 'kind', 'timezone', 'currency',
  'state', 'desired_state', 'reported_state', 'sync_state', 'status',
  'created_at', 'updated_at', 'hired_at', 'activated_at', 'paused_at',
  'terminated_at', 'effective_from', 'effective_to', 'last_synced_at',
]);

export function redactRecord(value, key = null, options = {}) {
  if (typeof value === 'string') return STRUCTURAL_KEYS.has(key) ? value : redactText(value, options);
  if (Array.isArray(value)) return value.map((child) => redactRecord(child, key, options));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [childKey, child] of Object.entries(value)) out[childKey] = redactRecord(child, childKey, options);
    return out;
  }
  return value;
}

export function redactDeep(value) {
  if (typeof value === 'string') return redactText(value);
  if (Array.isArray(value)) return value.map(redactDeep);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, child] of Object.entries(value)) out[key] = redactDeep(child);
    return out;
  }
  return value;
}

export function findDenylistHits(value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? '');
  const haystack = text.toLowerCase();
  const hits = [];
  for (const term of PUBLIC_DENYLIST) {
    if (haystack.includes(term.toLowerCase())) hits.push(term);
  }
  return hits;
}

export function assertPublicPayloadClean(value) {
  const hits = findDenylistHits(value);
  if (hits.length > 0) {
    const err = new Error(`Public payload matches the denylist: ${hits.join(', ')}`);
    err.code = 'public_denylist_hit';
    err.hits = hits;
    throw err;
  }
  return value;
}

export function findPublicCrewHits(value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? '');
  const haystack = text.toLowerCase();
  const hits = [];
  for (const term of PUBLIC_CREW_DENYLIST) {
    if (haystack.includes(term.toLowerCase())) hits.push(term);
  }
  for (const match of text.matchAll(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g)) {
    if (match[0].toLowerCase() !== 'user@example.com') hits.push(`email:${match[0]}`);
  }
  for (const match of text.matchAll(/@[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*/g)) {
    if (match[0].toLowerCase() !== '@example.com') hits.push(`handle:${match[0]}`);
  }
  if (/\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})\b/.test(text)) {
    hits.push('private-ip');
  }
  if (/\b\d{12}\b/.test(text)) hits.push('12-digit-number');
  if (/\b(?:sk-|ghp_|gho_|xoxb-|tnn_|wfe_|AIza)[A-Za-z0-9_-]{6,}\b/.test(text)) hits.push('token-shape');
  if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(text)) hits.push('private-key');
  if (/\b(?:password|passwd|secret|api[_-]?key|access[_-]?token)\s*[:=]\s*\S{6,}/i.test(text)) {
    hits.push('credential-assignment');
  }
  if (/bearer\s+[A-Za-z0-9._-]{12,}/i.test(text)) hits.push('bearer-token');
  return hits;
}

export function assertPublicCrewPayloadClean(value) {
  const hits = findPublicCrewHits(value);
  if (hits.length > 0) {
    const err = new Error(`Public crew payload matches the denylist: ${hits.join(', ')}`);
    err.code = 'public_crew_denylist_hit';
    err.hits = hits;
    throw err;
  }
  return value;
}

// --- Public MCP (stateless Streamable HTTP JSON-RPC) ------------------------

export const PUBLIC_MCP_TOOLS = [
  {
    name: 'list_public_orgs',
    description: 'List published public Tenon Workforce orgs. Read-only, no authentication.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'get_public_org',
    description: 'Get a published public Tenon Workforce org by slug, including each agent instructions.',
    inputSchema: {
      type: 'object',
      properties: {
        slug: { type: 'string', description: 'Public org slug' },
      },
      required: ['slug'],
      additionalProperties: false,
    },
  },
];

function rpcResult(id, result) {
  return { jsonrpc: '2.0', id, result };
}

function rpcError(id, code, message, data = undefined) {
  const error = { code, message };
  if (data !== undefined) error.data = data;
  return { jsonrpc: '2.0', id: id ?? null, error };
}

function toolTextResult(value, { isError = false } = {}) {
  return {
    content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }],
    ...(isError ? { isError: true } : {}),
  };
}

// Returns a JSON-RPC response object, or null for notifications (HTTP 202).
export async function processPublicMcp(message, { listPublicOrgs, getPublicOrg } = {}) {
  if (!message || typeof message !== 'object' || Array.isArray(message)) {
    return rpcError(null, -32600, 'Invalid Request');
  }
  const { id, method, params } = message;
  const isNotification = !Object.prototype.hasOwnProperty.call(message, 'id');
  if (typeof method !== 'string' || !method) {
    return isNotification ? null : rpcError(id, -32600, 'Invalid Request');
  }

  if (method === 'notifications/initialized' || method.startsWith('notifications/')) {
    return null;
  }

  if (method === 'initialize') {
    const protocolVersion = typeof params?.protocolVersion === 'string' && params.protocolVersion
      ? params.protocolVersion
      : '2025-03-26';
    return rpcResult(id, {
      protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: 'tenon-workforce-public', version: WORKFORCE_VERSION },
    });
  }

  if (method === 'ping') {
    return rpcResult(id, {});
  }

  if (method === 'tools/list') {
    return rpcResult(id, { tools: PUBLIC_MCP_TOOLS });
  }

  if (method === 'tools/call') {
    const name = params?.name;
    const args = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {};
    if (name === 'list_public_orgs') {
      const result = await listPublicOrgs();
      return rpcResult(id, toolTextResult(result));
    }
    if (name === 'get_public_org') {
      const slug = typeof args.slug === 'string' ? args.slug.trim() : '';
      if (!slug) return rpcError(id, -32602, 'Invalid params: slug is required');
      const envelope = await getPublicOrg(slug);
      if (!envelope) return rpcResult(id, toolTextResult('Public org not found', { isError: true }));
      return rpcResult(id, toolTextResult(envelope));
    }
    return rpcError(id, -32602, `Unknown tool: ${String(name ?? '')}`);
  }

  if (isNotification) return null;
  return rpcError(id, -32601, `Method not found: ${method}`);
}
