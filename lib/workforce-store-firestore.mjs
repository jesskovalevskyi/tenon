// Firestore storage for Tenon Workforce M0.
//
// Shares Tenon's workspace identity collections (workspaces/{wid}, slugs/{slug},
// workspaces/{wid}/members/{uid}, users/{uid}, user_emails/{email}) so crew.tenon.page
// uses the same workspace id. Workforce data lives under workspaces/{wid}/...:
//   teams, positions, employees, reporting_edges, contracts, employee_events, sync_changes
// Singletons: workspaces/{wid}/state/workforce_org and state/workforce_summary
// (state/summary belongs to the task service; never overwrite it from Workforce).
// Workforce sessions use wf_sessions/wf_oidc_states so host-only cookies are isolated.

import { HttpError, nowIso, sha256Hex } from './core.mjs';
import {
  DEFAULT_WORKFORCE_WORKSPACE_ID,
  DEFAULT_WORKFORCE_WORKSPACE_SLUG,
  MEMBER_ROLE_SET,
} from './workforce-core.mjs';
import { createWorkforceRepo } from './workforce-repo.mjs';

const COLLECTIONS = {
  teams: 'teams',
  positions: 'positions',
  employees: 'employees',
  reporting_edges: 'reporting_edges',
  contracts: 'contracts',
  employee_events: 'employee_events',
  sync_changes: 'sync_changes',
};

function normalizeUndefined(value) {
  if (value === undefined) return null;
  if (Array.isArray(value)) return value.map(normalizeUndefined);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = normalizeUndefined(v);
    return out;
  }
  return value;
}

let clientFactoryOverride = null;
export function setWorkforceFirestoreClientFactory(fn) {
  clientFactoryOverride = fn;
}

export function resolveWorkforceFirestoreDatabaseId(env = process.env) {
  const value = typeof env?.WORKFORCE_FIRESTORE_DATABASE === 'string'
    ? env.WORKFORCE_FIRESTORE_DATABASE.trim()
    : '';
  return value || '(default)';
}

async function loadClient({ projectId, databaseId }) {
  if (clientFactoryOverride) return clientFactoryOverride({ projectId, databaseId });
  const mod = await import('@google-cloud/firestore');
  const Firestore = mod.Firestore || mod.default;
  return new Firestore({ projectId, databaseId });
}

export function createFirestoreWorkforceStore({
  client = null,
  projectId = null,
  databaseId = resolveWorkforceFirestoreDatabaseId(),
  now = nowIso,
} = {}) {
  let db = client;
  let paths;
  let col;
  let refFor;

  function setup() {
    if (!db) return;
    paths = {
      workspace: (wid) => `workspaces/${wid}`,
      slug: (slug) => `slugs/${slug}`,
      member: (wid, uid) => `workspaces/${wid}/members/${uid}`,
      user: (uid) => `users/${uid}`,
      userEmail: (email) => `user_emails/${email}`,
      session: (idHash) => `wf_sessions/${idHash}`,
      oidcState: (stateHash) => `wf_oidc_states/${stateHash}`,
      org: (wid) => `workspaces/${wid}/state/workforce_org`,
      summary: (wid) => `workspaces/${wid}/state/workforce_summary`,
    };
    refFor = (path) => {
      const parts = path.split('/');
      const id = parts.pop();
      return db.collection(parts.join('/')).doc(id);
    };
    col = {
      teams: (wid) => db.collection(`workspaces/${wid}/teams`),
      positions: (wid) => db.collection(`workspaces/${wid}/positions`),
      employees: (wid) => db.collection(`workspaces/${wid}/employees`),
      reportingEdges: (wid) => db.collection(`workspaces/${wid}/reporting_edges`),
      contracts: (wid) => db.collection(`workspaces/${wid}/contracts`),
      employeeEvents: (wid) => db.collection(`workspaces/${wid}/employee_events`),
      syncChanges: (wid) => db.collection(`workspaces/${wid}/sync_changes`),
      members: (wid) => db.collection(`workspaces/${wid}/members`),
      sessions: () => db.collection('wf_sessions'),
      oidcStates: () => db.collection('wf_oidc_states'),
    };
  }

  async function init() {
    if (!db) {
      db = await loadClient({ projectId, databaseId });
    }
    setup();
    // No schema creation in Firestore; collections are implicit. Verify the client works.
    await db.collection('workspaces').limit(1).get();
  }

  async function readDoc(tx, path) {
    const ref = refFor(path);
    const snap = tx ? await tx.get(ref) : await ref.get();
    if (!snap.exists) return null;
    return { id: snap.id, data: snap.data() };
  }

  async function queryDocs(tx, query) {
    const snap = tx ? await tx.get(query) : await query.get();
    return snap.docs.map((d) => ({ id: d.id, data: d.data(), ref: d.ref }));
  }

  function collectionRef(wid, name) {
    switch (name) {
      case 'teams': return col.teams(wid);
      case 'positions': return col.positions(wid);
      case 'employees': return col.employees(wid);
      case 'reporting_edges': return col.reportingEdges(wid);
      case 'contracts': return col.contracts(wid);
      case 'employee_events': return col.employeeEvents(wid);
      case 'sync_changes': return col.syncChanges(wid);
      default: throw new Error(`Unknown collection: ${name}`);
    }
  }

  function makeAdapter(wid) {
    function list(collection) {
      return queryDocs(null, collectionRef(wid, collection)).then((docs) => docs.map((d) => ({ id: d.id, ...d.data })));
    }
    function get(collection, id) {
      return readDoc(null, `workspaces/${wid}/${collection}/${id}`).then((raw) => (raw ? { id: raw.id, ...raw.data } : null));
    }
    function put(collection, id, row) {
      return refFor(`workspaces/${wid}/${collection}/${id}`).set(normalizeUndefined(row));
    }
    function remove(collection, id) {
      return refFor(`workspaces/${wid}/${collection}/${id}`).delete();
    }
    function getSingleton(name) {
      if (name === 'org') {
        return readDoc(null, paths.org(wid)).then((raw) => (raw ? { ...raw.data } : null));
      }
      if (name === 'summary') {
        return readDoc(null, paths.summary(wid)).then((raw) => (raw ? { ...raw.data } : null));
      }
      throw new Error(`Unknown singleton: ${name}`);
    }
    function setSingleton(name, value) {
      if (name === 'org') return refFor(paths.org(wid)).set(normalizeUndefined(value));
      if (name === 'summary') return refFor(paths.summary(wid)).set(normalizeUndefined(value));
      throw new Error(`Unknown singleton: ${name}`);
    }
    async function replaceAll(data) {
      for (const collection of Object.keys(COLLECTIONS)) {
        const docs = await queryDocs(null, collectionRef(wid, collection));
        if (docs.length) {
          const batch = db.batch();
          for (const d of docs) batch.delete(d.ref);
          await batch.commit();
        }
      }
      await setSingleton('org', data.org);
      for (const collection of Object.keys(COLLECTIONS)) {
        const rows = data[collection] || [];
        for (let i = 0; i < rows.length; i += 400) {
          const batch = db.batch();
          for (const row of rows.slice(i, i + 400)) {
            batch.set(refFor(`workspaces/${wid}/${collection}/${row.id}`), normalizeUndefined(row));
          }
          await batch.commit();
        }
      }
    }
    return { kind: 'firestore', list, get, put, remove, getSingleton, setSingleton, replaceAll };
  }

  async function resolveWorkspace(ref) {
    if (!ref) return null;
    const slugRaw = await readDoc(null, paths.slug(ref));
    let wid = null;
    if (slugRaw && slugRaw.data.workspace_id) wid = slugRaw.data.workspace_id;
    else wid = ref;
    const raw = await readDoc(null, paths.workspace(wid));
    if (!raw) return null;
    return { id: raw.id, ...raw.data };
  }

  async function ensureDefaultWorkspace() {
    const existing = await resolveWorkspace(DEFAULT_WORKFORCE_WORKSPACE_ID);
    if (existing) return existing;
    const res = await createWorkspace({
      id: DEFAULT_WORKFORCE_WORKSPACE_ID,
      name: 'Default',
      slug: DEFAULT_WORKFORCE_WORKSPACE_SLUG,
      createdBy: 'system',
    });
    return res.workspace;
  }

  async function createWorkspace({ id, name, slug, createdBy = 'cli', ownerUserId = null, now = nowIso() }) {
    const result = await db.runTransaction(async (tx) => {
      const slugRaw = await readDoc(tx, paths.slug(slug));
      if (slugRaw) throw new HttpError(409, `Workspace slug already exists: ${slug}`, undefined, 'slug_taken');
      const existing = await readDoc(tx, paths.workspace(id));
      if (existing) throw new HttpError(409, `Workspace already exists: ${id}`, undefined, 'workspace_exists');
      let ownerUser = null;
      if (ownerUserId) {
        ownerUser = await readDoc(tx, paths.user(ownerUserId));
      }
      tx.set(refFor(paths.workspace(id)), { name, slug, created_by: createdBy, created_at: now });
      tx.set(refFor(paths.slug(slug)), { workspace_id: id, created_at: now });
      if (ownerUserId) {
        tx.set(refFor(paths.member(id, ownerUserId)), {
          role: 'owner', created_at: now, user_id: ownerUserId, workspace_id: id,
        });
        if (ownerUser) {
          const ids = Array.isArray(ownerUser.data.workspace_ids) ? ownerUser.data.workspace_ids : [];
          if (!ids.includes(id)) tx.update(refFor(paths.user(ownerUserId)), { workspace_ids: [...ids, id] });
        }
      }
      return { workspace: { id, name, slug, created_by: createdBy, created_at: now } };
    });
    return result;
  }

  async function getUser(userId) {
    const raw = await readDoc(null, paths.user(userId));
    return raw ? { id: raw.id, ...raw.data } : null;
  }

  async function getUserByGoogleSub(googleSub) {
    const id = `usr_${sha256Hex(String(googleSub)).slice(0, 12)}`;
    return getUser(id);
  }

  async function getUserByEmail(email) {
    const normalized = String(email || '').trim().toLowerCase();
    if (!normalized) return null;
    const lock = await readDoc(null, paths.userEmail(normalized));
    if (!lock || !lock.data.user_id) return null;
    return getUser(lock.data.user_id);
  }

  async function upsertUser({ googleSub, email, name = null, now = nowIso() }) {
    if (!googleSub) throw new HttpError(400, 'google_sub is required');
    const normalized = String(email || '').trim().toLowerCase();
    if (!normalized) throw new HttpError(400, 'email is required');
    const id = `usr_${sha256Hex(String(googleSub)).slice(0, 12)}`;
    const result = await db.runTransaction(async (tx) => {
      const existing = await readDoc(tx, paths.user(id));
      const emailLock = await readDoc(tx, paths.userEmail(normalized));
      if (emailLock && emailLock.data.user_id && emailLock.data.user_id !== id) {
        throw new HttpError(409, 'Email already belongs to another user', undefined, 'email_taken');
      }
      const oldEmail = existing?.data?.email ? String(existing.data.email).toLowerCase() : null;
      const oldLock = oldEmail && oldEmail !== normalized ? await readDoc(tx, paths.userEmail(oldEmail)) : null;
      let row;
      if (existing) {
        row = {
          ...existing.data,
          google_sub: String(googleSub),
          email: normalized,
          name: name ?? existing.data.name ?? null,
          last_login_at: now,
        };
        tx.set(refFor(paths.user(id)), normalizeUndefined(row));
      } else {
        row = {
          google_sub: String(googleSub),
          email: normalized,
          name: name ?? null,
          created_at: now,
          last_login_at: now,
          workspace_ids: [],
        };
        tx.set(refFor(paths.user(id)), normalizeUndefined(row));
      }
      tx.set(refFor(paths.userEmail(normalized)), { user_id: id, email: normalized, created_at: now });
      if (oldLock && oldLock.data.user_id === id) tx.delete(refFor(paths.userEmail(oldEmail)));
      return { id, ...row };
    });
    return result;
  }

  async function getMembership(workspaceId, userId) {
    const raw = await readDoc(null, paths.member(workspaceId, userId));
    if (!raw) return null;
    return { workspace_id: workspaceId, user_id: userId, ...raw.data };
  }

  async function addMember(workspaceId, userId, role, now = nowIso()) {
    if (!MEMBER_ROLE_SET.has(role)) throw new HttpError(400, `Invalid member role: ${role}`);
    return db.runTransaction(async (tx) => {
      const existing = await readDoc(tx, paths.member(workspaceId, userId));
      if (existing) return { workspace_id: workspaceId, user_id: userId, ...existing.data };
      const userRaw = await readDoc(tx, paths.user(userId));
      const row = { role, created_at: now, user_id: userId, workspace_id: workspaceId };
      tx.set(refFor(paths.member(workspaceId, userId)), row);
      if (userRaw) {
        const ids = Array.isArray(userRaw.data.workspace_ids) ? userRaw.data.workspace_ids : [];
        if (!ids.includes(workspaceId)) tx.update(refFor(paths.user(userId)), { workspace_ids: [...ids, workspaceId] });
      }
      return row;
    });
  }

  async function listUserWorkspaces(userId) {
    const userRaw = await readDoc(null, paths.user(userId));
    if (!userRaw) return [];
    let ids = Array.isArray(userRaw.data.workspace_ids) ? [...userRaw.data.workspace_ids] : [];
    // Reconcile memberships created directly by another service in the shared workspace tree.
    try {
      const members = await queryDocs(null, db.collectionGroup('members').where('user_id', '==', userId));
      const missing = [];
      for (const d of members) {
        let wid = d.data && d.data.workspace_id;
        if (!wid && d.ref && d.ref.parent && d.ref.parent.parent) wid = d.ref.parent.parent.id;
        if (wid && !ids.includes(wid) && !missing.includes(wid)) missing.push(wid);
      }
      if (missing.length) {
        ids = [...ids, ...missing];
        await refFor(paths.user(userId)).update({ workspace_ids: ids });
      }
    } catch {
      // Collection-group index may not be deployed yet; the denormalized index is enough.
    }
    const out = [];
    for (const wid of ids) {
      const [memberRaw, wsRaw] = await Promise.all([
        readDoc(null, paths.member(wid, userId)),
        readDoc(null, paths.workspace(wid)),
      ]);
      if (!memberRaw || !wsRaw) continue;
      out.push({
        workspace_id: wid,
        role: memberRaw.data.role,
        created_at: memberRaw.data.created_at ?? null,
        workspace: { id: wsRaw.id, ...wsRaw.data },
      });
    }
    out.sort((a, b) => String(a.workspace.name || '').localeCompare(String(b.workspace.name || '')));
    return out;
  }

  async function createSession({ idHash, userId, csrfToken, createdAt, expiresAt }) {
    const row = {
      user_id: userId,
      csrf_token: csrfToken,
      created_at: createdAt,
      expires_at: expiresAt,
      revoked_at: null,
      last_seen_at: null,
    };
    await refFor(paths.session(idHash)).set(row);
    return { id_hash: idHash, ...row };
  }

  async function getSession(idHash) {
    const raw = await readDoc(null, paths.session(idHash));
    return raw ? { id_hash: idHash, ...raw.data } : null;
  }

  async function revokeSession(idHash, { now = nowIso() } = {}) {
    const raw = await readDoc(null, paths.session(idHash));
    if (!raw) return null;
    await refFor(paths.session(idHash)).update({ revoked_at: now });
    return { id_hash: idHash, ...raw.data, revoked_at: now };
  }

  async function touchSession(idHash, { now = nowIso() } = {}) {
    const raw = await readDoc(null, paths.session(idHash));
    if (!raw) return;
    await refFor(paths.session(idHash)).update({ last_seen_at: now });
  }

  async function createOidcState({ stateHash, nonce, codeVerifier, redirectTo, bindingHash = null, createdAt, expiresAt }) {
    const row = {
      nonce,
      code_verifier: codeVerifier,
      binding_hash: bindingHash,
      redirect_to: redirectTo ?? '/',
      created_at: createdAt,
      expires_at: expiresAt,
      used_at: null,
    };
    await refFor(paths.oidcState(stateHash)).set(row);
    return { state_hash: stateHash, ...row };
  }

  async function consumeOidcState(stateHash, { now = nowIso() } = {}) {
    return db.runTransaction(async (tx) => {
      const raw = await readDoc(tx, paths.oidcState(stateHash));
      if (!raw) return null;
      if (raw.data.used_at) return null;
      if (String(raw.data.expires_at) <= now) return null;
      tx.delete(refFor(paths.oidcState(stateHash)));
      return { state_hash: stateHash, ...raw.data };
    });
  }

  async function pruneOidcStates({ now = nowIso(), limit = 200 } = {}) {
    const docs = await queryDocs(null, col.oidcStates().where('expires_at', '<=', now).limit(limit));
    if (!docs.length) return { removed: 0 };
    const batch = db.batch();
    for (const d of docs) batch.delete(d.ref);
    await batch.commit();
    return { removed: docs.length };
  }

  function forWorkspace(workspaceId = DEFAULT_WORKFORCE_WORKSPACE_ID) {
    return createWorkforceRepo(makeAdapter(workspaceId), { workspaceId });
  }

  return {
    kind: 'firestore',
    init,
    close: async () => {},
    resolveWorkspace,
    ensureDefaultWorkspace,
    createWorkspace,
    getUser,
    getUserByGoogleSub,
    getUserByEmail,
    upsertUser,
    getMembership,
    addMember,
    listUserWorkspaces,
    createSession,
    getSession,
    revokeSession,
    touchSession,
    createOidcState,
    consumeOidcState,
    pruneOidcStates,
    forWorkspace,
  };
}
