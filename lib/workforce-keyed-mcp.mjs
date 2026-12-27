// Tenon Workforce keyed MCP (Monday slice): workspace key metadata helpers,
// scope validation, cursor encoding and MCP tool metadata. Pure functions only.

import { HttpError } from './core.mjs';
import { sha256Hex } from './core.mjs';

export const WORKFORCE_KEY_SCOPES = ['workforce:read', 'workforce:sync'];
export const WORKFORCE_KEY_SCOPE_SET = new Set(WORKFORCE_KEY_SCOPES);
export const WORKFORCE_DEFAULT_SCOPES = ['workforce:read'];
export const WORKFORCE_READ_TOOLS = ['whoami', 'get_org_snapshot', 'get_change_feed', 'get_sync_status'];
export const WORKFORCE_SYNC_TOOLS = ['submit_sync_report', 'report_usage'];
export const WORKFORCE_KEY_RE = /^(tnn_[A-Za-z0-9]{8})_[A-Za-z0-9]{32}$/;

export const KEYED_MCP_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26'];
export const KEYED_MCP_DEFAULT_PROTOCOL = '2025-06-18';

export const WORKFORCE_MCP_TOOLS = [
  {
    name: 'whoami',
    description: 'Return the workspace key identity: prefix, label, scopes and workspace.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: true },
    annotations: { readOnlyHint: true },
    scope: 'workforce:read',
  },
  {
    name: 'get_org_snapshot',
    description: 'Return the workspace org snapshot: org, teams, positions, employees (including instructions), reporting edges, contracts, cursor and version.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace_id: { type: 'string', description: 'Workspace id or slug. Required for OAuth tokens; defaults to the key workspace.' },
      },
      additionalProperties: true,
    },
    annotations: { readOnlyHint: true },
    scope: 'workforce:read',
  },
  {
    name: 'get_change_feed',
    description: 'Return sync changes after an opaque cursor. limit max 200.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace_id: { type: 'string', description: 'Workspace id or slug. Required for OAuth tokens; defaults to the key workspace.' },
        cursor: { type: 'string', description: 'Opaque cursor from a previous snapshot or change feed.' },
        limit: { type: 'integer', minimum: 1, maximum: 200 },
      },
      additionalProperties: true,
    },
    annotations: { readOnlyHint: true },
    scope: 'workforce:read',
  },
  {
    name: 'get_sync_status',
    description: 'Return sync status: last sync time, stale flag, pending changes, drift list, unconfirmed terminations and version.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace_id: { type: 'string', description: 'Workspace id or slug. Required for OAuth tokens; defaults to the key workspace.' },
      },
      additionalProperties: true,
    },
    annotations: { readOnlyHint: true },
    scope: 'workforce:read',
  },
  {
    name: 'submit_sync_report',
    description: 'Report runtime facts, acknowledge change ids and upsert discovered agents. Idempotent by report_id and change_id. Structure fields are rejected.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace_id: { type: 'string' },
        report_id: { type: 'string', description: 'Idempotency key for this report.' },
        ack_change_ids: { type: 'array', items: { type: 'string' } },
        employees: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              employee_id: { type: 'string' },
              agent_handle: { type: 'string' },
              reported_state: { type: 'string' },
              last_heartbeat_at: { type: 'string' },
              key_count: { type: 'integer' },
              keys_revoked: { type: 'integer' },
              cost_monthly_usd: { type: 'number' },
              offboard_checklist: { type: 'object' },
              notes: { type: 'string' },
            },
            additionalProperties: true,
          },
        },
        discovered_agents: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              display_name: { type: 'string' },
              agent_handle: { type: 'string' },
              program: { type: 'string' },
              model: { type: 'string' },
              tools: { type: 'array', items: { type: 'string' } },
              source: { type: 'string' },
            },
            additionalProperties: true,
          },
        },
        reported_at: { type: 'string' },
      },
      additionalProperties: true,
    },
    annotations: { readOnlyHint: false },
    scope: 'workforce:sync',
  },
  {
    name: 'report_usage',
    description: 'Record period cost and token usage for an employee. Idempotent per employee and period.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace_id: { type: 'string' },
        employee_id: { type: 'string' },
        period_start: { type: 'string' },
        period_end: { type: 'string' },
        cost_usd: { type: 'number' },
        tokens: {
          type: 'object',
          properties: { input: { type: 'number' }, output: { type: 'number' } },
        },
        source: { type: 'string' },
        note: { type: 'string' },
      },
      additionalProperties: true,
    },
    annotations: { readOnlyHint: false },
    scope: 'workforce:sync',
  },
];

export function normalizeKeyLabel(label) {
  if (typeof label !== 'string') throw new HttpError(400, 'label is required and must be a string');
  const trimmed = label.trim();
  if (!trimmed) throw new HttpError(400, 'label is required and must be a non-empty string');
  if (trimmed.length > 100) throw new HttpError(400, 'label is too long (max 100 chars)');
  return trimmed;
}

export function normalizeKeyScopes(scopes) {
  let input;
  if (scopes === undefined || scopes === null) input = [...WORKFORCE_DEFAULT_SCOPES];
  else if (!Array.isArray(scopes)) throw new HttpError(400, 'scopes must be an array of strings');
  else input = scopes;
  if (input.length === 0) input = [...WORKFORCE_DEFAULT_SCOPES];
  const out = [];
  for (const scope of input) {
    if (typeof scope !== 'string' || !scope.trim()) {
      throw new HttpError(400, 'scopes must contain non-empty strings');
    }
    const normalized = scope.trim();
    if (!WORKFORCE_KEY_SCOPE_SET.has(normalized)) {
      throw new HttpError(400, `Unsupported scope: ${normalized}`, undefined, 'unsupported_scope');
    }
    if (!out.includes(normalized)) out.push(normalized);
  }
  // workforce:sync is only meaningful together with workforce:read.
  if (out.includes('workforce:sync') && !out.includes('workforce:read')) out.unshift('workforce:read');
  // Canonical order: read, sync.
  return WORKFORCE_KEY_SCOPES.filter((s) => out.includes(s));
}

export function normalizeStoredScopes(scopes) {
  if (Array.isArray(scopes)) return scopes.filter((s) => typeof s === 'string');
  if (typeof scopes === 'string') {
    try {
      const parsed = JSON.parse(scopes);
      return Array.isArray(parsed) ? parsed.filter((s) => typeof s === 'string') : [];
    } catch {
      return [];
    }
  }
  return [];
}

export function apiKeyMetaOut(row) {
  if (!row) return null;
  return {
    id: row.id,
    prefix: row.prefix,
    label: row.label ?? null,
    scopes: normalizeStoredScopes(row.scopes),
    created_by: row.created_by ?? null,
    created_at: row.created_at ?? null,
    last_used_at: row.last_used_at ?? null,
    revoked_at: row.revoked_at ?? null,
  };
}

export function apiKeyCreateOut(row) {
  if (!row) return null;
  return {
    id: row.id,
    prefix: row.prefix,
    label: row.label ?? null,
    scopes: normalizeStoredScopes(row.scopes),
    created_by: row.created_by ?? null,
    created_at: row.created_at ?? null,
  };
}

export function keyHasScope(key, scope) {
  return normalizeStoredScopes(key?.scopes).includes(scope);
}

export function allowedToolsForKey(key) {
  const scopes = normalizeStoredScopes(key?.scopes);
  return WORKFORCE_MCP_TOOLS.filter((tool) => scopes.includes(tool.scope));
}

export function encodeCursor(version) {
  const v = Number.isFinite(Number(version)) ? Math.max(0, Math.trunc(Number(version))) : 0;
  return `cur_${Buffer.from(JSON.stringify({ v }), 'utf8').toString('base64url')}`;
}

export function decodeCursor(cursor) {
  if (cursor === undefined || cursor === null || cursor === '') return 0;
  if (typeof cursor !== 'string') throw new HttpError(400, 'Invalid cursor', undefined, 'invalid_cursor');
  if (!cursor.startsWith('cur_')) throw new HttpError(400, 'Invalid cursor', undefined, 'invalid_cursor');
  try {
    const parsed = JSON.parse(Buffer.from(cursor.slice(4), 'base64url').toString('utf8'));
    const v = Number(parsed?.v);
    if (!Number.isFinite(v) || v < 0) throw new Error('bad version');
    return Math.trunc(v);
  } catch {
    throw new HttpError(400, 'Invalid cursor', undefined, 'invalid_cursor');
  }
}

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = canonicalize(value[key]);
    return out;
  }
  return value;
}

export function argsDigest(args) {
  const text = JSON.stringify(canonicalize(args ?? {}));
  return sha256Hex(text);
}

export function negotiateProtocolVersion(requested) {
  if (typeof requested === 'string' && KEYED_MCP_PROTOCOL_VERSIONS.includes(requested)) return requested;
  return KEYED_MCP_DEFAULT_PROTOCOL;
}

