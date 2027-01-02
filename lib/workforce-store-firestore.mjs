// Firestore storage for Tenon Workforce M0.
//
// Shares Tenon's workspace identity collections (workspaces/{wid}, slugs/{slug},
// workspaces/{wid}/members/{uid}, users/{uid}, user_emails/{email}) so crew.tenon.page
// uses the same workspace id. Workforce data lives under workspaces/{wid}/...:
//   teams, positions, employees, reporting_edges, contracts, employee_events, sync_changes
// Singletons: workspaces/{wid}/state/workforce_org and state/workforce_summary
// (state/summary belongs to the task service; never overwrite it from Workforce).
// Workforce sessions use wf_sessions/wf_oidc_states so host-only cookies are isolated.

import { HttpError, nowIso, newId, sha256Hex } from './core.mjs';
import {
  DEFAULT_WORKFORCE_WORKSPACE_ID,
  DEFAULT_WORKFORCE_WORKSPACE_SLUG,
  MEMBER_ROLE_SET,
  orgOut,
  assertWorkforceWorkspaceSlugAllowed,
} from './workforce-core.mjs';
import { createWorkforceRepo } from './workforce-repo.mjs';
import { validatePublicSlug } from './workforce-public.mjs';
import {
  assertCrewMoveQuiesced,
  buildCrewMoveAuditRow,
  buildCrewMoveFailureAuditRow,
  buildCrewCopyAuditRow,
  buildCrewCopySummary,
  computeCrewMoveStayedStats,
  hasOrgData,
  planCrewMove,
  planCrewCopy,
  runCrewMoveTestHook,
} from './workforce-transfer.mjs';

const COLLECTIONS = {
  teams: 'teams',
  positions: 'positions',
  employees: 'employees',
  reporting_edges: 'reporting_edges',
  contracts: 'contracts',
  employee_events: 'employee_events',
  sync_changes: 'sync_changes',
  usage: 'usage',
  sync_reports: 'sync_reports',
};

function normalizeUndefined(value) {
  if (value === undefined) return null;
  if (Array.isArray(value)) return value.map(normalizeUndefined);
  if (value instanceof Date) return value;
  if (value && typeof value === 'object') {
    if (typeof value.toDate === 'function') return value;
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
  let TimestampCtor = null;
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
      sync: (wid) => `workspaces/${wid}/state/workforce_sync`,
      moveLock: (wid) => `workspaces/${wid}/state/workforce_move_lock`,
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
      usage: (wid) => db.collection(`workspaces/${wid}/usage`),
      syncReports: (wid) => db.collection(`workspaces/${wid}/sync_reports`),
      members: (wid) => db.collection(`workspaces/${wid}/members`),
      sessions: () => db.collection('wf_sessions'),
      oidcStates: () => db.collection('wf_oidc_states'),
      publicOrgs: () => db.collection('public_orgs'),
      apiKeys: () => db.collection('workforce_api_keys'),
      workspaceKeys: () => db.collection('workspace_keys'),
      audit: (wid) => db.collection(`workspaces/${wid}/audit`),
      oauthClients: () => db.collection('workforce_oauth_clients'),
      oauthCodes: () => db.collection('workforce_oauth_codes'),
      oauthTokens: () => db.collection('workforce_oauth_tokens'),
      rateLimits: () => db.collection('workforce_rate_limits'),
      webhooks: () => db.collection('workforce_webhooks'),
      webhookDeliveries: () => db.collection('workforce_webhook_deliveries'),
    };
  }

  async function init() {
    if (!db) {
      db = await loadClient({ projectId, databaseId });
    }
    setup();
    TimestampCtor = db.Timestamp || db.constructor?.Timestamp || null;
    if (!TimestampCtor) {
      try {
        const mod = await import('@google-cloud/firestore');
        TimestampCtor = mod.Timestamp || null;
      } catch {
        TimestampCtor = null;
      }
    }
    // No schema creation in Firestore; collections are implicit. Verify the client works.
    await db.collection('workspaces').limit(1).get();
  }

  // Firestore TTL policies only act on native Timestamp values, never strings.
  function fsTimestamp(date) {
    return TimestampCtor && typeof TimestampCtor.fromDate === 'function'
      ? TimestampCtor.fromDate(date)
      : date;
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

  // --- Crew move lock (SEC-01, threat model F5) ------------------------------
  // A short-lived lock document written before the transfer transaction and cleared
  // after it commits or rolls back. Every Workforce mutation reads this document
  // inside its own transaction, so Firestore's read-version conflict detection makes
  // a concurrent insert retry and observe the lock (409 move_in_progress) instead of
  // committing a phantom row into a workspace that is being emptied.
  const MOVE_LOCK_TTL_MS = 15 * 60 * 1000;

  function moveLockActive(raw, at = nowIso()) {
    if (!raw) return false;
    const expires = raw.expires_at ? Date.parse(raw.expires_at) : 0;
    const nowMs = Date.parse(at);
    return Number.isFinite(expires) && Number.isFinite(nowMs) && expires > nowMs;
  }

  function moveInProgressError(workspaceId) {
    return new HttpError(
      409,
      'Workspace move is in progress; writes are paused',
      { workspace_id: workspaceId },
      'move_in_progress',
    );
  }

  async function getMoveLock(workspaceId, { now: at = nowIso() } = {}) {
    const raw = await readDoc(null, paths.moveLock(workspaceId));
    if (!raw || !moveLockActive(raw.data, at)) return null;
    return { ...raw.data };
  }

  async function acquireMoveLock({
    workspaceId, actor = null, now: at = nowIso(), ttlMs = MOVE_LOCK_TTL_MS,
  }) {
    const lockId = newId('mvl');
    const expiresAt = new Date(Date.parse(at) + ttlMs).toISOString();
    await db.runTransaction(async (tx) => {
      const raw = await readDoc(tx, paths.moveLock(workspaceId));
      if (raw && moveLockActive(raw.data, at)) throw moveInProgressError(workspaceId);
      tx.set(refFor(paths.moveLock(workspaceId)), normalizeUndefined({
        lock_id: lockId,
        workspace_id: workspaceId,
        actor: actor ?? null,
        created_at: at,
        expires_at: expiresAt,
      }));
    });
    return { lock_id: lockId, workspace_id: workspaceId, created_at: at, expires_at: expiresAt };
  }

  async function releaseMoveLock({ workspaceId, lockId = null, now: at = nowIso() } = {}) {
    await db.runTransaction(async (tx) => {
      const raw = await readDoc(tx, paths.moveLock(workspaceId));
      if (!raw) return;
      if (lockId && raw.data?.lock_id !== lockId) return;
      tx.delete(refFor(paths.moveLock(workspaceId)));
    });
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
      case 'usage': return col.usage(wid);
      case 'sync_reports': return col.syncReports(wid);
      default: throw new Error(`Unknown collection: ${name}`);
    }
  }

  function makeAdapter(wid) {
    const TERMINAL_STATES = new Set(['terminated', 'archived']);
    const claimsCollection = () => db.collection(`workspaces/${wid}/workforce_unique`);
    const claimRef = (kind, value) => claimsCollection().doc(`${kind}:${encodeURIComponent(String(value))}`);

    async function txRead(tx, ref) {
      const snap = await tx.get(ref);
      return snap.exists ? { id: snap.id, data: snap.data() } : null;
    }

    async function assertWritable() {
      const raw = await readDoc(null, paths.moveLock(wid));
      if (raw && moveLockActive(raw.data)) throw moveInProgressError(wid);
    }

    async function assertTxUnlocked(tx) {
      const raw = await txRead(tx, refFor(paths.moveLock(wid)));
      if (raw && moveLockActive(raw.data)) throw moveInProgressError(wid);
    }

    function list(collection) {
      return queryDocs(null, collectionRef(wid, collection)).then((docs) => docs.map((d) => ({ id: d.id, ...d.data })));
    }
    function get(collection, id) {
      return readDoc(null, `workspaces/${wid}/${collection}/${id}`).then((raw) => (raw ? { id: raw.id, ...raw.data } : null));
    }

    async function putTeam(id, row) {
      return db.runTransaction(async (tx) => {
        await assertTxUnlocked(tx);
        const teamRef = refFor(`workspaces/${wid}/teams/${id}`);
        const existing = await txRead(tx, teamRef);
        const existingData = existing ? existing.data : null;
        const oldSlug = existingData?.slug ?? null;
        const newSlug = row.slug ?? null;
        const newClaimRef = newSlug ? claimRef('team_slug', newSlug) : null;
        const oldClaimRef = oldSlug && oldSlug !== newSlug ? claimRef('team_slug', oldSlug) : null;
        const newClaim = newClaimRef ? await txRead(tx, newClaimRef) : null;
        const oldClaim = oldClaimRef ? await txRead(tx, oldClaimRef) : null;
        if (newClaim && newClaim.data?.team_id && newClaim.data.team_id !== id) {
          throw new HttpError(409, `Team slug already exists: ${newSlug}`, undefined, 'slug_taken');
        }
        if (newSlug) {
          const snap = await tx.get(col.teams(wid).where('slug', '==', newSlug));
          for (const d of snap.docs) {
            if (d.id !== id) {
              throw new HttpError(409, `Team slug already exists: ${newSlug}`, undefined, 'slug_taken');
            }
          }
        }
        tx.set(teamRef, normalizeUndefined(row));
        if (newClaimRef) tx.set(newClaimRef, { kind: 'team_slug', value: newSlug, team_id: id });
        if (oldClaimRef && (!oldClaim || oldClaim.data?.team_id === id)) tx.delete(oldClaimRef);
      });
    }

    async function putEmployee(id, row) {
      return db.runTransaction(async (tx) => {
        await assertTxUnlocked(tx);
        const employeeRef = refFor(`workspaces/${wid}/employees/${id}`);
        const existing = await txRead(tx, employeeRef);
        const existingData = existing ? existing.data : null;
        const oldHandle = existingData?.agent_handle ?? null;
        const oldPos = existingData && existingData.position_id && !TERMINAL_STATES.has(existingData.state ?? 'draft')
          ? existingData.position_id
          : null;
        const newHandle = row.agent_handle ?? null;
        const newPos = row.position_id && !TERMINAL_STATES.has(row.state ?? 'draft') ? row.position_id : null;
        const newHandleRef = newHandle ? claimRef('agent_handle', newHandle) : null;
        const newPosRef = newPos ? claimRef('position_occupant', newPos) : null;
        const oldHandleRef = oldHandle && oldHandle !== newHandle ? claimRef('agent_handle', oldHandle) : null;
        const oldPosRef = oldPos && oldPos !== newPos ? claimRef('position_occupant', oldPos) : null;
        const newHandleClaim = newHandleRef ? await txRead(tx, newHandleRef) : null;
        const newPosClaim = newPosRef ? await txRead(tx, newPosRef) : null;
        const oldHandleClaim = oldHandleRef ? await txRead(tx, oldHandleRef) : null;
        const oldPosClaim = oldPosRef ? await txRead(tx, oldPosRef) : null;
        if (newHandleClaim && newHandleClaim.data?.employee_id && newHandleClaim.data.employee_id !== id) {
          throw new HttpError(409, `agent_handle already in use: ${newHandle}`, undefined, 'agent_handle_taken');
        }
        if (newPosClaim && newPosClaim.data?.employee_id && newPosClaim.data.employee_id !== id) {
          throw new HttpError(409, 'Position already has an employee');
        }
        if (newHandle) {
          const snap = await tx.get(col.employees(wid).where('agent_handle', '==', newHandle));
          for (const d of snap.docs) {
            if (d.id !== id) {
              throw new HttpError(409, `agent_handle already in use: ${newHandle}`, undefined, 'agent_handle_taken');
            }
          }
        }
        if (newPos) {
          const snap = await tx.get(col.employees(wid).where('position_id', '==', newPos));
          for (const d of snap.docs) {
            if (d.id !== id && !TERMINAL_STATES.has(d.data().state ?? 'draft')) {
              throw new HttpError(409, 'Position already has an employee');
            }
          }
        }
        tx.set(employeeRef, normalizeUndefined(row));
        if (newHandleRef) tx.set(newHandleRef, { kind: 'agent_handle', value: newHandle, employee_id: id });
        if (newPosRef) tx.set(newPosRef, { kind: 'position_occupant', value: newPos, employee_id: id });
        if (oldHandleRef && (!oldHandleClaim || oldHandleClaim.data?.employee_id === id)) tx.delete(oldHandleRef);
        if (oldPosRef && (!oldPosClaim || oldPosClaim.data?.employee_id === id)) tx.delete(oldPosRef);
      });
    }

    function put(collection, id, row) {
      if (collection === 'teams') return putTeam(id, row);
      if (collection === 'employees') return putEmployee(id, row);
      return db.runTransaction(async (tx) => {
        await assertTxUnlocked(tx);
        tx.set(refFor(`workspaces/${wid}/${collection}/${id}`), normalizeUndefined(row));
      });
    }

    function remove(collection, id) {
      if (collection === 'teams') {
        return db.runTransaction(async (tx) => {
          await assertTxUnlocked(tx);
          const teamRef = refFor(`workspaces/${wid}/teams/${id}`);
          const existing = await txRead(tx, teamRef);
          if (!existing) return;
          const slug = existing.data?.slug ?? null;
          const slugRef = slug ? claimRef('team_slug', slug) : null;
          const slugClaim = slugRef ? await txRead(tx, slugRef) : null;
          tx.delete(teamRef);
          if (slugRef && (!slugClaim || slugClaim.data?.team_id === id)) tx.delete(slugRef);
        });
      }
      if (collection === 'employees') {
        return db.runTransaction(async (tx) => {
          await assertTxUnlocked(tx);
          const employeeRef = refFor(`workspaces/${wid}/employees/${id}`);
          const existing = await txRead(tx, employeeRef);
          if (!existing) return;
          const handle = existing.data?.agent_handle ?? null;
          const pos = existing.data?.position_id && !TERMINAL_STATES.has(existing.data?.state ?? 'draft')
            ? existing.data.position_id
            : null;
          const handleRef = handle ? claimRef('agent_handle', handle) : null;
          const posRef = pos ? claimRef('position_occupant', pos) : null;
          const handleClaim = handleRef ? await txRead(tx, handleRef) : null;
          const posClaim = posRef ? await txRead(tx, posRef) : null;
          tx.delete(employeeRef);
          if (handleRef && (!handleClaim || handleClaim.data?.employee_id === id)) tx.delete(handleRef);
          if (posRef && (!posClaim || posClaim.data?.employee_id === id)) tx.delete(posRef);
        });
      }
      return db.runTransaction(async (tx) => {
        await assertTxUnlocked(tx);
        tx.delete(refFor(`workspaces/${wid}/${collection}/${id}`));
      });
    }

    function getSingleton(name) {
      if (name === 'org') {
        return readDoc(null, paths.org(wid)).then((raw) => (raw ? { ...raw.data } : null));
      }
      if (name === 'summary') {
        return readDoc(null, paths.summary(wid)).then((raw) => (raw ? { ...raw.data } : null));
      }
      if (name === 'sync') {
        return readDoc(null, paths.sync(wid)).then((raw) => (raw ? { ...raw.data } : null));
      }
      throw new Error(`Unknown singleton: ${name}`);
    }
    function setSingleton(name, value) {
      if (name === 'org') return refFor(paths.org(wid)).set(normalizeUndefined(value));
      if (name === 'summary') return refFor(paths.summary(wid)).set(normalizeUndefined(value));
      if (name === 'sync') return refFor(paths.sync(wid)).set(normalizeUndefined(value));
      throw new Error(`Unknown singleton: ${name}`);
    }
    async function replaceAll(data) {
      await assertWritable();
      const collectionsToClear = [...Object.keys(COLLECTIONS), 'workforce_unique'];
      for (const name of collectionsToClear) {
        const ref = name === 'workforce_unique'
          ? db.collection(`workspaces/${wid}/workforce_unique`)
          : collectionRef(wid, name);
        const docs = await queryDocs(null, ref);
        if (docs.length) {
          const batch = db.batch();
          for (const d of docs) batch.delete(d.ref);
          await batch.commit();
        }
      }
      await setSingleton('org', data.org);
      for (const collection of Object.keys(COLLECTIONS)) {
        const rows = data[collection] || [];
        for (const row of rows) await put(collection, row.id, row);
      }
    }
    return { kind: 'firestore', list, get, put, remove, getSingleton, setSingleton, replaceAll, assertWritable };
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

  // An orphan slug doc points at a workspace that no longer exists. Re-point the
  // slug to the default workspace id and create that workspace, instead of
  // crashing startup on slug_taken.
  async function repairOrphanDefaultSlug() {
    const slugRaw = await readDoc(null, paths.slug(DEFAULT_WORKFORCE_WORKSPACE_SLUG));
    if (!slugRaw) return null;
    const targetId = slugRaw.data.workspace_id;
    if (targetId) {
      const target = await readDoc(null, paths.workspace(targetId));
      if (target) return { id: target.id, ...target.data };
    }
    const now = nowIso();
    await db.runTransaction(async (tx) => {
      const existing = await readDoc(tx, paths.workspace(DEFAULT_WORKFORCE_WORKSPACE_ID));
      if (existing) return;
      tx.set(refFor(paths.workspace(DEFAULT_WORKFORCE_WORKSPACE_ID)), {
        name: 'Default',
        slug: DEFAULT_WORKFORCE_WORKSPACE_SLUG,
        created_by: 'system',
        created_at: now,
      });
      tx.set(refFor(paths.slug(DEFAULT_WORKFORCE_WORKSPACE_SLUG)), {
        workspace_id: DEFAULT_WORKFORCE_WORKSPACE_ID,
        created_at: now,
      });
    });
    console.warn(
      `[workforce] repaired orphan default slug "${DEFAULT_WORKFORCE_WORKSPACE_SLUG}" `
      + `(pointed at missing ${targetId || 'unknown'}) -> ${DEFAULT_WORKFORCE_WORKSPACE_ID}`
    );
    return resolveWorkspace(DEFAULT_WORKFORCE_WORKSPACE_ID);
  }

  async function ensureDefaultWorkspace() {
    const existing = await resolveWorkspace(DEFAULT_WORKFORCE_WORKSPACE_ID);
    if (existing) return existing;
    // wf_default can be missing while slugs/default still points at a live
    // workspace (e.g. ws_default). Resolve the slug before creating so startup
    // never fails with slug_taken.
    const bySlug = await resolveWorkspace(DEFAULT_WORKFORCE_WORKSPACE_SLUG);
    if (bySlug) return bySlug;
    try {
      const res = await createWorkspace({
        id: DEFAULT_WORKFORCE_WORKSPACE_ID,
        name: 'Default',
        slug: DEFAULT_WORKFORCE_WORKSPACE_SLUG,
        createdBy: 'system',
        allowReservedSlug: true,
      });
      return res.workspace;
    } catch (err) {
      if (!(err instanceof HttpError) || err.status !== 409) throw err;
      // Concurrent creator or orphan slug: re-resolve, repair if orphan, never crash.
      const raced = await resolveWorkspace(DEFAULT_WORKFORCE_WORKSPACE_ID)
        || await resolveWorkspace(DEFAULT_WORKFORCE_WORKSPACE_SLUG);
      if (raced) return raced;
      if (err.code === 'slug_taken') {
        const repaired = await repairOrphanDefaultSlug();
        if (repaired) return repaired;
      }
      throw err;
    }
  }

  async function createWorkspace({
    id, name, slug, createdBy = 'cli', ownerUserId = null, now = nowIso(), allowReservedSlug = false,
  }) {
    assertWorkforceWorkspaceSlugAllowed(slug, { allowReservedSlug });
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
    const value = String(googleSub);
    const id = `usr_${sha256Hex(value).slice(0, 12)}`;
    const direct = await getUser(id);
    if (direct && direct.google_sub === value) return direct;
    const snap = await db.collection('users').where('google_sub', '==', value).limit(1).get();
    if (snap.empty) return direct && direct.google_sub === undefined ? direct : null;
    const d = snap.docs[0];
    return { id: d.id, ...d.data() };
  }

  async function getUserBySsoSub(ssoSub) {
    const value = String(ssoSub);
    const snap = await db.collection('users').where('sso_sub', '==', value).limit(1).get();
    if (snap.empty) return null;
    const d = snap.docs[0];
    return { id: d.id, ...d.data() };
  }

  async function getUserByEmail(email) {
    const normalized = String(email || '').trim().toLowerCase();
    if (!normalized) return null;
    const lock = await readDoc(null, paths.userEmail(normalized));
    if (!lock || !lock.data.user_id) return null;
    return getUser(lock.data.user_id);
  }

  async function upsertUser({ googleSub = null, ssoSub = null, email, name = null, now = nowIso() }) {
    const gsub = googleSub ? String(googleSub) : null;
    const ssub = ssoSub ? String(ssoSub) : null;
    if (!gsub && !ssub) throw new HttpError(400, 'google_sub or sso_sub is required');
    const normalized = String(email || '').trim().toLowerCase();
    if (!normalized) throw new HttpError(400, 'email is required');
    return db.runTransaction(async (tx) => {
      async function findUserByField(field, value) {
        const snap = await tx.get(db.collection('users').where(field, '==', value).limit(1));
        if (snap.empty) return null;
        const d = snap.docs[0];
        return { id: d.id, data: d.data() };
      }
      let existing = null;
      if (gsub) existing = await findUserByField('google_sub', gsub);
      if (!existing && ssub) existing = await findUserByField('sso_sub', ssub);
      const emailLock = await readDoc(tx, paths.userEmail(normalized));
      const emailOwnerId = emailLock?.data?.user_id ?? null;
      let emailOwner = null;
      if (emailOwnerId) emailOwner = await readDoc(tx, paths.user(emailOwnerId));
      const candidateId = gsub
        ? `usr_${sha256Hex(gsub).slice(0, 12)}`
        : `usr_${sha256Hex(`sso:${ssub}`).slice(0, 12)}`;
      if (!existing) {
        const candidate = await readDoc(tx, paths.user(candidateId));
        if (candidate) existing = { id: candidate.id, data: candidate.data };
      }
      let targetId = null;
      let targetData = null;
      if (existing) {
        targetId = existing.id;
        targetData = existing.data;
        if (emailOwnerId && emailOwnerId !== targetId) {
          throw new HttpError(409, 'Email already belongs to another user', undefined, 'email_taken');
        }
        if (gsub && targetData.google_sub && targetData.google_sub !== gsub) {
          throw new HttpError(409, 'Email already belongs to another user', undefined, 'email_taken');
        }
        if (ssub && targetData.sso_sub && targetData.sso_sub !== ssub) {
          throw new HttpError(409, 'SSO subject already belongs to another user', undefined, 'sso_taken');
        }
      } else if (emailOwner) {
        targetId = emailOwner.id;
        targetData = emailOwner.data;
        if (gsub && targetData.google_sub && targetData.google_sub !== gsub) {
          throw new HttpError(409, 'Email already belongs to another user', undefined, 'email_taken');
        }
        if (ssub && targetData.sso_sub && targetData.sso_sub !== ssub) {
          throw new HttpError(409, 'SSO subject already belongs to another user', undefined, 'sso_taken');
        }
      }
      const oldEmail = targetData?.email ? String(targetData.email).toLowerCase() : null;
      const oldLock = targetId && oldEmail && oldEmail !== normalized
        ? await readDoc(tx, paths.userEmail(oldEmail))
        : null;
      let row;
      if (targetId) {
        row = {
          ...targetData,
          google_sub: targetData.google_sub ?? gsub ?? null,
          sso_sub: targetData.sso_sub ?? ssub ?? null,
          email: normalized,
          name: name ?? targetData.name ?? null,
          last_login_at: now,
        };
        tx.set(refFor(paths.user(targetId)), normalizeUndefined(row));
      } else {
        targetId = candidateId;
        row = {
          google_sub: gsub ?? null,
          sso_sub: ssub ?? null,
          email: normalized,
          name: name ?? null,
          created_at: now,
          last_login_at: now,
          workspace_ids: [],
        };
        tx.set(refFor(paths.user(targetId)), normalizeUndefined(row));
      }
      tx.set(refFor(paths.userEmail(normalized)), { user_id: targetId, email: normalized, created_at: now });
      if (oldLock && oldLock.data.user_id === targetId) tx.delete(refFor(paths.userEmail(oldEmail)));
      return { id: targetId, ...row };
    });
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

  function publicOrgRow(raw) {
    if (!raw || !raw.data || raw.data.published !== true) return null;
    return { ...raw.data, slug: raw.id };
  }

  async function getPublication(workspaceId) {
    const snap = await col.publicOrgs().where('workspace_id', '==', workspaceId).limit(1).get();
    const doc = snap.docs.find((d) => d.data()?.published === true);
    return doc ? publicOrgRow({ id: doc.id, data: doc.data() }) : null;
  }

  async function getPublicOrgBySlug(slug) {
    const raw = await readDoc(null, `public_orgs/${slug}`);
    return publicOrgRow(raw);
  }

  async function listPublicOrgs() {
    const snap = await col.publicOrgs().where('published', '==', true).get();
    return snap.docs
      .map((d) => ({ ...d.data(), slug: d.id }))
      .sort((a, b) => String(a.name ?? '').localeCompare(String(b.name ?? ''))
        || String(a.slug ?? '').localeCompare(String(b.slug ?? '')));
  }

  async function publishPublicOrg({ slug: rawSlug, workspaceId, name, actor = null, now = nowIso() }) {
    const slug = validatePublicSlug(rawSlug);
    return db.runTransaction(async (tx) => {
      const slugRef = col.publicOrgs().doc(slug);
      const existingSnap = await tx.get(slugRef);
      if (existingSnap.exists && existingSnap.data()?.workspace_id !== workspaceId) {
        throw new HttpError(409, `Public slug already taken: ${slug}`, undefined, 'slug_taken');
      }
      const mine = await tx.get(col.publicOrgs().where('workspace_id', '==', workspaceId));
      for (const d of mine.docs) {
        if (d.id !== slug) tx.delete(d.ref);
      }
      const row = {
        slug,
        workspace_id: workspaceId,
        name,
        published: true,
        published_by: actor,
        published_at: now,
        updated_at: now,
      };
      tx.set(slugRef, normalizeUndefined(row));
      return row;
    });
  }

  async function unpublishPublicOrg(workspaceId) {
    const snap = await col.publicOrgs().where('workspace_id', '==', workspaceId).get();
    if (snap.docs.length) {
      const batch = db.batch();
      for (const d of snap.docs) batch.delete(d.ref);
      await batch.commit();
    }
    return { ok: true };
  }

  // --- Workspace API keys / audit (keyed MCP) --------------------------------

  function apiKeyFromDoc(doc) {
    if (!doc) return null;
    return { id: doc.id, ...doc.data };
  }

  async function createApiKey({
    id, workspaceId, keyHash, prefix, label, scopes = ['workforce:read'], createdBy = null, now = nowIso(),
  }) {
    const row = {
      workspace_id: workspaceId,
      key_hash: keyHash,
      prefix,
      label,
      scopes: Array.isArray(scopes) ? scopes : ['workforce:read'],
      created_by: createdBy,
      created_at: now,
      last_used_at: null,
      revoked_at: null,
    };
    await col.apiKeys().doc(id).set(normalizeUndefined(row));
    return { id, ...row };
  }

  async function findApiKeysByPrefix(prefix) {
    const docs = await queryDocs(null, col.apiKeys().where('prefix', '==', prefix));
    return docs.map((d) => apiKeyFromDoc(d));
  }

  async function listApiKeys(workspaceId) {
    const docs = await queryDocs(null, col.apiKeys().where('workspace_id', '==', workspaceId).orderBy('created_at', 'desc'));
    return docs.map((d) => apiKeyFromDoc(d));
  }

  async function revokeApiKey(workspaceId, keyId, { now = nowIso() } = {}) {
    const raw = await readDoc(null, `workforce_api_keys/${keyId}`);
    if (!raw || raw.data?.workspace_id !== workspaceId) throw new HttpError(404, 'API key not found');
    if (!raw.data.revoked_at) {
      await refFor(`workforce_api_keys/${keyId}`).update({ revoked_at: now });
      return { id: keyId, ...raw.data, revoked_at: now };
    }
    return { id: keyId, ...raw.data };
  }

  async function touchApiKey(keyId, { now = nowIso() } = {}) {
    const raw = await readDoc(null, `workforce_api_keys/${keyId}`);
    if (!raw) return null;
    await refFor(`workforce_api_keys/${keyId}`).update({ last_used_at: now });
    return { id: keyId, ...raw.data, last_used_at: now };
  }

  // Keys M0.2: unified workspace_keys read path (Spaces is the only writer).
  function workspaceKeyFromDoc(doc) {
    if (!doc) return null;
    const data = doc.data || {};
    return {
      id: doc.id,
      ...data,
      scopes: Array.isArray(data.scopes) ? data.scopes.filter((s) => typeof s === 'string') : [],
    };
  }

  async function findWorkspaceKeysByPrefix(prefix) {
    const docs = await queryDocs(null, col.workspaceKeys().where('prefix', '==', prefix));
    return docs.map(workspaceKeyFromDoc);
  }

  async function touchWorkspaceKey(keyId, { now = nowIso() } = {}) {
    const raw = await readDoc(null, `workspace_keys/${keyId}`);
    if (!raw) return null;
    await refFor(`workspace_keys/${keyId}`).update({ last_used_at: now });
    return workspaceKeyFromDoc({ id: keyId, data: raw.data });
  }

  async function createAuditEvent({
    id, workspaceId, actor = null, action, target = null, tool = null, outcome = null,
    ip = null, requestId = null, argsDigest = null, clientId = null, clientName = null,
    metadata = null, now = nowIso(),
  }) {
    const row = {
      workspace_id: workspaceId,
      actor,
      action,
      target,
      tool,
      outcome,
      ip,
      request_id: requestId,
      args_digest: argsDigest,
      client_id: clientId,
      client_name: clientName,
      metadata,
      created_at: now,
    };
    await col.audit(workspaceId).doc(id).set(normalizeUndefined(row));
    return { id, ...row };
  }

  async function listAuditEvents(workspaceId, { limit = 100 } = {}) {
    const docs = await queryDocs(null, col.audit(workspaceId).orderBy('created_at', 'desc').limit(limit));
    return docs.map((d) => ({ id: d.id, ...d.data }));
  }

  // --- OAuth clients / codes / tokens (authenticated MCP) ---------------------

  function ttlDate(expiresAt) {
    if (expiresAt && typeof expiresAt.toDate === 'function') return expiresAt.toDate();
    const d = expiresAt instanceof Date ? expiresAt : new Date(expiresAt);
    return Number.isFinite(d.getTime()) ? d : new Date(Date.now() + 60_000);
  }

  function oauthDocOut(doc) {
    if (!doc) return null;
    return doc.data ?? doc;
  }

  async function saveOauthClient({ clientId, data, expiresAt, now = nowIso() }) {
    await col.oauthClients().doc(clientId).set(normalizeUndefined({
      data,
      created_at: now,
      expiresAt: ttlDate(expiresAt),
    }));
    return { client_id: clientId, ...data };
  }

  async function getOauthClient(clientId, { now = nowIso() } = {}) {
    const raw = await readDoc(null, `workforce_oauth_clients/${clientId}`);
    if (!raw) return null;
    const data = raw.data || {};
    if (data.expiresAt && ttlDate(data.expiresAt).getTime() <= Date.parse(now)) return null;
    return { client_id: clientId, ...(data.data || {}) };
  }

  async function saveOauthCode({ codeHash, data, expiresAt, now = nowIso() }) {
    await col.oauthCodes().doc(codeHash).set(normalizeUndefined({
      data,
      created_at: now,
      expiresAt: ttlDate(expiresAt),
    }));
  }

  async function getOauthCode(codeHash, { now = nowIso() } = {}) {
    const raw = await readDoc(null, `workforce_oauth_codes/${codeHash}`);
    if (!raw) return null;
    const data = raw.data || {};
    if (data.expiresAt && ttlDate(data.expiresAt).getTime() <= Date.parse(now)) return null;
    return data.data || null;
  }

  async function deleteOauthCode(codeHash) {
    await col.oauthCodes().doc(codeHash).delete();
  }

  async function saveOauthToken({ tokenHash, data, expiresAt, now = nowIso() }) {
    await col.oauthTokens().doc(tokenHash).set(normalizeUndefined({
      data,
      created_at: now,
      updated_at: now,
      expiresAt: ttlDate(expiresAt),
    }));
  }

  async function getOauthToken(tokenHash, { now = nowIso() } = {}) {
    const raw = await readDoc(null, `workforce_oauth_tokens/${tokenHash}`);
    if (!raw) return null;
    const data = raw.data || {};
    if (data.expiresAt && ttlDate(data.expiresAt).getTime() <= Date.parse(now)) return null;
    return data.data || null;
  }

  async function deleteOauthToken(tokenHash) {
    await col.oauthTokens().doc(tokenHash).delete();
  }

  // Atomically consume a one-time authorization code; only the winner gets it.
  async function consumeOauthCode(codeHash, { now = nowIso() } = {}) {
    const ref = col.oauthCodes().doc(codeHash);
    return db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) return null;
      const d = snap.data() || {};
      if (d.expiresAt && ttlDate(d.expiresAt).getTime() <= Date.parse(now)) return null;
      tx.delete(ref);
      return d.data || null;
    });
  }

  // Atomically consume a refresh token, replacing it with a tombstone so a
  // replay can be detected and the session family revoked.
  async function consumeOauthRefreshToken(tokenHash, { now = nowIso() } = {}) {
    const ref = col.oauthTokens().doc(tokenHash);
    return db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) return { status: 'missing', data: null };
      const d = snap.data() || {};
      if (d.expiresAt && ttlDate(d.expiresAt).getTime() <= Date.parse(now)) {
        return { status: 'missing', data: null };
      }
      const data = d.data || null;
      if (data && data.kind === 'refresh') {
        const tombstone = {
          kind: 'consumed_refresh',
          client_id: data.client_id ?? null,
          session_id: data.session_id ?? null,
          consumed_at: now,
        };
        tx.set(ref, normalizeUndefined({
          data: tombstone,
          created_at: d.created_at || now,
          updated_at: now,
          expiresAt: d.expiresAt || null,
        }));
        return { status: 'ok', data };
      }
      if (data && data.kind === 'consumed_refresh') return { status: 'reused', data };
      return { status: 'missing', data: null };
    });
  }

  async function deleteOauthTokensBySession(sessionId) {
    if (!sessionId) return 0;
    let removed = 0;
    const docs = await queryDocs(null, col.oauthTokens().where('data.session_id', '==', sessionId));
    for (const doc of docs) {
      await col.oauthTokens().doc(doc.id).delete();
      removed += 1;
    }
    return removed;
  }

  // --- Shared fixed-window rate limits ---------------------------------------

  async function hitRateLimit({ key, windowMs, max, now = nowIso() }) {
    const nowMs = Date.parse(now);
    const ref = col.rateLimits().doc(sha256Hex(key));
    return db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const d = snap.exists ? (snap.data() || {}) : null;
      let windowStart = d ? Number(d.window_start) : nowMs;
      let count = d ? Number(d.count || 0) : 0;
      if (!d || nowMs - windowStart >= windowMs) {
        windowStart = nowMs;
        count = 0;
      }
      if (count >= max) {
        return {
          allowed: false,
          retryAfter: Math.max(1, Math.ceil((windowStart + windowMs - nowMs) / 1000)),
          count,
        };
      }
      count += 1;
      tx.set(ref, normalizeUndefined({
        key_hash: sha256Hex(key),
        window_start: windowStart,
        count,
        expiresAt: fsTimestamp(new Date(windowStart + windowMs * 2)),
      }));
      return { allowed: true, retryAfter: 0, count };
    });
  }

  async function peekRateLimit({ key, windowMs, max, now = nowIso() }) {
    const nowMs = Date.parse(now);
    const raw = await readDoc(null, `workforce_rate_limits/${sha256Hex(key)}`);
    const d = raw?.data || null;
    if (!d) return { allowed: true, retryAfter: 0, count: 0 };
    const windowStart = Number(d.window_start);
    if (nowMs - windowStart >= windowMs) return { allowed: true, retryAfter: 0, count: 0 };
    const count = Number(d.count || 0);
    if (count >= max) {
      return {
        allowed: false,
        retryAfter: Math.max(1, Math.ceil((windowStart + windowMs - nowMs) / 1000)),
        count,
      };
    }
    return { allowed: true, retryAfter: 0, count };
  }

  // Firestore TTL is declared in firestore.indexes.json for expiresAt; this
  // opportunistic sweep also removes expired rows before the TTL runs.
  async function pruneRateLimits({ now = nowIso(), limit = 500 } = {}) {
    const cutoff = new Date(now);
    if (Number.isNaN(cutoff.getTime())) {
      throw new Error(`Invalid rate-limit prune cutoff: ${now}`);
    }
    const docs = await queryDocs(null, col.rateLimits().where('expiresAt', '<', fsTimestamp(cutoff)).limit(limit));
    for (const d of docs) await col.rateLimits().doc(d.id).delete();
    return docs.length;
  }

  // --- M0.6: workspace purge (Spaces service call) -------------------------

  function zeroCounts() {
    return {
      org: 0, teams: 0, positions: 0, employees: 0, reporting_edges: 0, contracts: 0,
      employee_events: 0, sync_changes: 0, usage: 0, sync_reports: 0, summary: 0, sync: 0,
      move_lock: 0, transfers: 0, unique: 0, api_keys: 0, oauth_tokens: 0, public_orgs: 0,
      webhooks: 0, webhook_deliveries: 0, audit: 0, shared_agents_unlisted: 0,
    };
  }

  async function deleteDocsBatched(docs) {
    for (let i = 0; i < docs.length; i += 400) {
      const batch = db.batch();
      for (const d of docs.slice(i, i + 400)) batch.delete(d.ref);
      await batch.commit();
    }
  }

  async function purgeWorkspace(workspaceId, {
    purgeId, actor = null, actorEmail = null, requestId = null, now: at = now(), dryRun = false,
  } = {}) {
    if (!purgeId) throw new HttpError(400, 'purge_id is required', undefined, 'invalid_request');
    const auditRef = db.collection('workforce_purge_audit').doc(purgeId);
    const auditSnap = await auditRef.get();
    const existingAudit = auditSnap.exists ? (auditSnap.data() || {}) : null;
    if (existingAudit && existingAudit.workspace_id && existingAudit.workspace_id !== workspaceId) {
      // SEC-01: purge ids are scoped to one workspace. Reusing a recorded id
      // for a different workspace is a conflict, never a silent no-op.
      throw new HttpError(
        409,
        'purge_id is already used for another workspace',
        { purge_id: purgeId, workspace_id: workspaceId },
        'purge_id_conflict',
      );
    }

    const counts = zeroCounts();
    const docsToDelete = [];
    const collect = async (query, key) => {
      const docs = await queryDocs(null, query);
      counts[key] = docs.length;
      docsToDelete.push(...docs);
      return docs;
    };
    const collections = [
      ['teams', 'teams'], ['positions', 'positions'], ['employees', 'employees'],
      ['reporting_edges', 'reporting_edges'], ['contracts', 'contracts'],
      ['employee_events', 'employee_events'], ['sync_changes', 'sync_changes'],
      ['usage', 'usage'], ['sync_reports', 'sync_reports'],
      ['workforce_transfers', 'transfers'],
    ];
    for (const [name, key] of collections) {
      await collect(db.collection(`workspaces/${workspaceId}/${name}`), key);
    }
    await collect(col.publicOrgs().where('workspace_id', '==', workspaceId), 'public_orgs');
    // SEC-02: API keys are revoked/deleted before any other tenant data.
    const apiKeyDocs = await queryDocs(null, col.apiKeys().where('workspace_id', '==', workspaceId));
    counts.api_keys = apiKeyDocs.length;
    await collect(col.webhooks().where('workspace_id', '==', workspaceId), 'webhooks');
    await collect(col.webhookDeliveries().where('workspace_id', '==', workspaceId), 'webhook_deliveries');
    await collect(col.audit(workspaceId), 'audit');
    await collect(db.collection(`workspaces/${workspaceId}/workforce_unique`), 'unique');

    const singletons = [
      ['org', paths.org(workspaceId)],
      ['summary', paths.summary(workspaceId)],
      ['sync', paths.sync(workspaceId)],
      ['move_lock', paths.moveLock(workspaceId)],
    ];
    for (const [key, path] of singletons) {
      const raw = await readDoc(null, path);
      if (raw) {
        counts[key] = 1;
        docsToDelete.push({ ref: refFor(path) });
      }
    }

    // Shared agents owned by this workspace are unlisted, never deleted.
    const sharedDocs = await queryDocs(null, db.collection('shared_agents').where('owner_workspace_id', '==', workspaceId));
    counts.shared_agents_unlisted = sharedDocs.length;

    // Workforce OAuth tokens belong to member sessions; revoke those for members.
    const memberDocs = await queryDocs(null, col.members(workspaceId));
    const memberIds = memberDocs.map((d) => d.id);
    const sessionIds = new Set();
    for (const uid of memberIds) {
      const sessions = await queryDocs(null, col.sessions().where('user_id', '==', uid));
      for (const session of sessions) sessionIds.add(session.id);
    }
    const oauthTokenDocsForMembers = async () => {
      const out = [];
      if (!sessionIds.size) return out;
      const allTokens = await queryDocs(null, col.oauthTokens());
      for (const t of allTokens) {
        const data = t.data && t.data.data ? t.data.data : t.data;
        if (data && sessionIds.has(data.session_id)) out.push(t);
      }
      return out;
    };
    const tokenDocs = await oauthTokenDocsForMembers();
    counts.oauth_tokens = tokenDocs.length;
    docsToDelete.push(...tokenDocs);

    const remaining = Object.entries(counts)
      .filter(([key]) => key !== 'shared_agents_unlisted')
      .reduce((sum, [, value]) => sum + Number(value || 0), 0);
    const alreadyGone = remaining === 0;

    // SEC-01: already_gone is only valid when a re-query confirms zero docs
    // remain for this workspace and the audit row belongs to it.
    if (existingAudit && alreadyGone) {
      return {
        ok: true,
        workspace_id: workspaceId,
        purge_id: purgeId,
        already_gone: true,
        remaining: 0,
        deleted: zeroCounts(),
        shared_agents_unlisted: 0,
        audit: {
          id: purgeId,
          workspace_id: existingAudit.workspace_id ?? workspaceId,
          actor: existingAudit.actor ?? null,
          actor_email: existingAudit.actor_email ?? null,
          created_at: existingAudit.created_at ?? null,
        },
      };
    }

    if (dryRun) {
      return {
        ok: true, workspace_id: workspaceId, purge_id: purgeId, already_gone: alreadyGone,
        remaining: alreadyGone ? 0 : 1, deleted: counts,
        shared_agents_unlisted: sharedDocs.length, audit: null, dry_run: true,
      };
    }

    await deleteDocsBatched(apiKeyDocs);
    await deleteDocsBatched(docsToDelete);
    for (const d of sharedDocs) {
      await d.ref.set(normalizeUndefined({
        listed: false,
        unlisted_at: at,
        unlisted_by_purge_id: purgeId,
      }), { merge: true });
    }
    const audit = {
      purge_id: purgeId,
      workspace_id: workspaceId,
      actor,
      actor_email: actorEmail,
      request_id: requestId,
      already_gone: alreadyGone,
      counts: normalizeUndefined(counts),
      created_at: at,
    };
    await auditRef.set(audit);
    // SEC-02: post-delete recount; return the true remaining count.
    let remainingAfter = 0;
    for (const [name] of collections) {
      remainingAfter += (await queryDocs(null, db.collection(`workspaces/${workspaceId}/${name}`))).length;
    }
    remainingAfter += (await queryDocs(null, col.publicOrgs().where('workspace_id', '==', workspaceId))).length;
    remainingAfter += (await queryDocs(null, col.apiKeys().where('workspace_id', '==', workspaceId))).length;
    remainingAfter += (await queryDocs(null, col.webhooks().where('workspace_id', '==', workspaceId))).length;
    remainingAfter += (await queryDocs(null, col.webhookDeliveries().where('workspace_id', '==', workspaceId))).length;
    remainingAfter += (await queryDocs(null, col.audit(workspaceId))).length;
    remainingAfter += (await queryDocs(null, db.collection(`workspaces/${workspaceId}/workforce_unique`))).length;
    for (const [, path] of singletons) {
      if (await readDoc(null, path)) remainingAfter += 1;
    }
    remainingAfter += (await oauthTokenDocsForMembers()).length;
    return {
      ok: true,
      workspace_id: workspaceId,
      purge_id: purgeId,
      already_gone: alreadyGone,
      remaining: remainingAfter,
      deleted: counts,
      shared_agents_unlisted: sharedDocs.length,
      audit: {
        id: purgeId, workspace_id: workspaceId, actor, actor_email: actorEmail, created_at: at,
      },
    };
  }

  async function listWorkspaceIds() {
    const docs = await queryDocs(null, db.collection('workspaces').limit(1000));
    return docs.map((d) => d.id);
  }

  // --- Webhooks --------------------------------------------------------------

  function webhookOut(doc) {
    if (!doc) return null;
    return {
      id: doc.id,
      workspace_id: doc.workspace_id,
      url: doc.url,
      events: Array.isArray(doc.events) ? doc.events : ['*'],
      description: doc.description ?? null,
      active: Boolean(doc.active),
      created_by: doc.created_by ?? null,
      created_at: doc.created_at ?? null,
      updated_at: doc.updated_at ?? doc.created_at ?? null,
    };
  }

  async function createWebhook({ id, workspaceId, url, events = ['*'], description = null, active = true, createdBy = null, now = nowIso() }) {
    const row = {
      workspace_id: workspaceId,
      url,
      events: Array.isArray(events) ? events : ['*'],
      description,
      active: Boolean(active),
      created_by: createdBy,
      created_at: now,
      updated_at: now,
    };
    await col.webhooks().doc(id).set(normalizeUndefined(row));
    return { id, ...row };
  }

  async function listWebhooks(workspaceId) {
    const docs = await queryDocs(null, col.webhooks().where('workspace_id', '==', workspaceId));
    return docs.map((d) => webhookOut({ id: d.id, ...d.data }))
      .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')) || String(b.id).localeCompare(String(a.id)));
  }

  async function getWebhook(workspaceId, id) {
    const raw = await readDoc(null, `workforce_webhooks/${id}`);
    if (!raw || raw.data?.workspace_id !== workspaceId) return null;
    return webhookOut({ id: raw.id, ...raw.data });
  }

  async function deleteWebhook(workspaceId, id) {
    const raw = await readDoc(null, `workforce_webhooks/${id}`);
    if (!raw || raw.data?.workspace_id !== workspaceId) return { deleted: false, id };
    await col.webhooks().doc(id).delete();
    return { deleted: true, id };
  }

  function deliveryOut(doc) {
    if (!doc) return null;
    return {
      id: doc.id,
      workspace_id: doc.workspace_id,
      webhook_id: doc.webhook_id,
      event_id: doc.event_id,
      event_type: doc.event_type,
      payload: doc.payload ?? {},
      status: doc.status ?? 'pending',
      attempts: Number(doc.attempts || 0),
      next_attempt_at: doc.next_attempt_at ?? null,
      last_status: doc.last_status ?? null,
      last_error: doc.last_error ?? null,
      created_at: doc.created_at ?? null,
      delivered_at: doc.delivered_at ?? null,
    };
  }

  async function createWebhookDelivery({
    id, workspaceId, webhookId, eventId, eventType, payload, status = 'pending',
    nextAttemptAt = null, now = nowIso(),
  }) {
    const row = {
      workspace_id: workspaceId,
      webhook_id: webhookId,
      event_id: eventId,
      event_type: eventType,
      payload,
      status,
      attempts: 0,
      next_attempt_at: nextAttemptAt,
      last_status: null,
      last_error: null,
      created_at: now,
      delivered_at: null,
    };
    await col.webhookDeliveries().doc(id).set(normalizeUndefined(row));
    return { id, ...row };
  }

  async function updateWebhookDelivery(id, patch = {}) {
    const raw = await readDoc(null, `workforce_webhook_deliveries/${id}`);
    if (!raw) return null;
    const next = { ...raw.data, ...patch };
    await col.webhookDeliveries().doc(id).set(normalizeUndefined(next));
    return { id, ...next };
  }

  async function listDueWebhookDeliveries({ now = nowIso(), limit = 50, perWorkspaceLimit = 10 } = {}) {
    const docs = await queryDocs(null, col.webhookDeliveries().where('status', 'in', ['pending', 'retry']));
    const due = docs.map((d) => deliveryOut({ id: d.id, ...d.data }))
      .filter((d) => !d.next_attempt_at || d.next_attempt_at <= now);
    // Group per workspace, sort each group, then round-robin so the global
    // limit cannot be filled by one tenant's backlog.
    const byWorkspace = new Map();
    for (const d of due) {
      const list = byWorkspace.get(d.workspace_id) || [];
      list.push(d);
      byWorkspace.set(d.workspace_id, list);
    }
    const perWorkspace = Math.max(1, Number(perWorkspaceLimit) || 1);
    const queues = [...byWorkspace.values()];
    for (const queue of queues) {
      queue.sort((a, b) => String(a.next_attempt_at || '').localeCompare(String(b.next_attempt_at || ''))
        || String(a.created_at || '').localeCompare(String(b.created_at || '')));
    }
    const out = [];
    for (let idx = 0; idx < perWorkspace && out.length < limit; idx += 1) {
      for (const queue of queues) {
        if (queue[idx] && out.length < limit) out.push(queue[idx]);
      }
    }
    return out;
  }

  async function listWebhookDeliveries(workspaceId, { webhookId = null, limit = 100 } = {}) {
    let query = col.webhookDeliveries().where('workspace_id', '==', workspaceId);
    if (webhookId) query = query.where('webhook_id', '==', webhookId);
    const docs = await queryDocs(null, query);
    return docs.map((d) => deliveryOut({ id: d.id, ...d.data }))
      .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')))
      .slice(0, limit);
  }

  async function countPendingWebhookDeliveries(workspaceId) {
    const docs = await queryDocs(null, col.webhookDeliveries()
      .where('workspace_id', '==', workspaceId)
      .where('status', 'in', ['pending', 'retry']));
    return docs.length;
  }

  // --- Task link by agent_handle ---------------------------------------------

  async function listTasksByOwner(workspaceId, agentHandle) {
    if (!agentHandle) return { tasks: [], action_items: [] };
    try {
      const tasksCol = db.collection(`workspaces/${workspaceId}/tasks`);
      const taskDocs = await queryDocs(null, tasksCol.where('owner_agent', '==', agentHandle).limit(200));
      const tasks = taskDocs.map((d) => ({ id: d.id, ...d.data }))
        .sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')));
      const taskIds = new Set(tasks.map((t) => t.id));
      const itemsCol = db.collection(`workspaces/${workspaceId}/action_items`);
      const itemDocs = await queryDocs(null, itemsCol.limit(500));
      const actionItems = itemDocs.map((d) => ({ id: d.id, ...d.data }))
        .filter((a) => taskIds.has(a.task_id))
        .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')))
        .slice(0, 200);
      return { tasks, action_items: actionItems };
    } catch {
      return { tasks: [], action_items: [] };
    }
  }

  // Raw org read for crew copy. Never calls getOrg(), so a workspace with no org stays
  // empty (and is not given a default org by a dry-run or a failed target check).
  async function readOrgDataFrom(tx, workspaceId) {
    const [orgRaw, teams, positions, employees, edges, contracts, events, changes, summaryRaw] = await Promise.all([
      readDoc(tx, paths.org(workspaceId)),
      queryDocs(tx, col.teams(workspaceId)),
      queryDocs(tx, col.positions(workspaceId)),
      queryDocs(tx, col.employees(workspaceId)),
      queryDocs(tx, col.reportingEdges(workspaceId)),
      queryDocs(tx, col.contracts(workspaceId)),
      queryDocs(tx, col.employeeEvents(workspaceId)),
      queryDocs(tx, col.syncChanges(workspaceId)),
      readDoc(tx, paths.summary(workspaceId)),
    ]);
    return {
      org: orgRaw ? { ...orgRaw.data } : null,
      teams: teams.map((d) => ({ id: d.id, ...d.data })),
      positions: positions.map((d) => ({ id: d.id, ...d.data })),
      employees: employees.map((d) => ({ id: d.id, ...d.data })),
      reporting_edges: edges.map((d) => ({ id: d.id, ...d.data })),
      contracts: contracts.map((d) => ({ id: d.id, ...d.data })),
      employee_events: events.map((d) => ({ id: d.id, ...d.data })),
      sync_changes: changes.map((d) => ({ id: d.id, ...d.data })),
      summary: summaryRaw ? { ...summaryRaw.data } : null,
    };
  }

  async function readOrgData(workspaceId) {
    return readOrgDataFrom(null, workspaceId);
  }

  // Tasks, goals, action items and shared agents stay in A on a move. Read them with
  // the given transaction so the atomic move has all reads before any writes.
  async function readMoveTaskStatsFrom(tx, workspaceId, movedEmployees) {
    try {
      const [taskDocs, goalDocs, itemDocs, sharedDocs] = await Promise.all([
        queryDocs(tx, db.collection(`workspaces/${workspaceId}/tasks`)),
        queryDocs(tx, db.collection(`workspaces/${workspaceId}/goals`)),
        queryDocs(tx, db.collection(`workspaces/${workspaceId}/action_items`)),
        queryDocs(tx, db.collection('shared_agents').where('owner_workspace_id', '==', workspaceId)),
      ]);
      return computeCrewMoveStayedStats({
        tasks: taskDocs.map((d) => ({ id: d.id, ...d.data })),
        goals: goalDocs.map((d) => ({ id: d.id, ...d.data })),
        actionItems: itemDocs.map((d) => ({ id: d.id, ...d.data })),
        sharedAgents: sharedDocs.map((d) => ({ id: d.id, ...d.data })),
        movedEmployees,
      });
    } catch {
      return computeCrewMoveStayedStats({ movedEmployees });
    }
  }

  async function previewCrewMove({
    fromWorkspaceId,
    toWorkspaceId,
    actor = null,
    now: at = nowIso(),
  }) {
    const target = await readOrgDataFrom(null, toWorkspaceId);
    if (hasOrgData(target)) {
      throw new HttpError(409, 'Target workspace already has a Workforce org', undefined, 'target_has_org');
    }
    const source = await readOrgDataFrom(null, fromWorkspaceId);
    if (!source.org) {
      throw new HttpError(404, 'Source workspace has no Workforce org', undefined, 'source_no_org');
    }
    const plan = planCrewMove({
      source,
      fromWorkspaceId,
      toWorkspaceId,
      actor,
      now: at,
    });
    const stats = await readMoveTaskStatsFrom(null, fromWorkspaceId, plan.employees);
    return { plan, ...stats };
  }

  // Re-read the actor's membership/role and both archived flags inside the transfer
  // transaction (SEC-01). The service token names the actor; it never grants a role.
  async function assertMoveActorInTx(tx, { fromWorkspaceId, toWorkspaceId, actorUserId }) {
    const fromWs = await readDoc(tx, `workspaces/${fromWorkspaceId}`);
    const toWs = await readDoc(tx, `workspaces/${toWorkspaceId}`);
    if (!fromWs || !toWs) throw new HttpError(404, 'Workspace not found', undefined, 'not_found');
    if (fromWs.data?.archived_at || toWs.data?.archived_at) {
      throw new HttpError(409, 'Workspace is archived', undefined, 'workspace_archived');
    }
    if (!actorUserId) return;
    const fromMember = await readDoc(tx, `workspaces/${fromWorkspaceId}/members/${actorUserId}`);
    const toMember = await readDoc(tx, `workspaces/${toWorkspaceId}/members/${actorUserId}`);
    if (!fromMember || !toMember) throw new HttpError(404, 'Not found', undefined, 'not_found');
    const isAdmin = (m) => ['owner', 'admin'].includes(String(m?.data?.role || '').toLowerCase());
    if (!isAdmin(fromMember) || !isAdmin(toMember)) {
      throw new HttpError(403, 'Caller must be owner or admin in both workspaces', undefined, 'forbidden');
    }
  }

  // Crew move in one Firestore transaction: source read, target emptiness + source
  // quiesce checks, import into B with the same ids, verify, delete A's Workforce
  // docs, both audit rows and the idempotency record commit together. Any failure
  // (including the test hook after import) rolls B back and leaves A intact.
  // A move lock on A is held from before the transaction until it commits/rolls back
  // so concurrent Workforce writes reject 409 move_in_progress (SEC-01).
  async function moveCrewAtomic({
    fromWorkspaceId,
    toWorkspaceId,
    actor = null,
    actorUserId = null,
    actorEmail = null,
    idempotencyKeyHash,
    digest,
    ip = null,
    requestId = null,
    now: at = nowIso(),
  }) {
    const transferRef = db.collection(`workspaces/${toWorkspaceId}/workforce_transfers`).doc(idempotencyKeyHash);
    const lock = await acquireMoveLock({
      workspaceId: fromWorkspaceId,
      actor: actorEmail || actorUserId || actor,
      now: at,
    });
    try {
      return await db.runTransaction(async (tx) => {
        await assertMoveActorInTx(tx, { fromWorkspaceId, toWorkspaceId, actorUserId });
        const existing = await readDoc(tx, `workspaces/${toWorkspaceId}/workforce_transfers/${idempotencyKeyHash}`);
        if (existing) {
          if (existing.data?.digest !== digest) {
            throw new HttpError(409, 'Idempotency key was used with a different request', undefined, 'idempotency_conflict');
          }
          return { ...(existing.data?.result || {}), replayed: true };
        }

        const target = await readOrgDataFrom(tx, toWorkspaceId);
        if (hasOrgData(target)) {
          throw new HttpError(409, 'Target workspace already has a Workforce org', undefined, 'target_has_org');
        }
        const targetClaims = await queryDocs(tx, db.collection(`workspaces/${toWorkspaceId}/workforce_unique`));
        if (targetClaims.length > 0) {
          throw new HttpError(409, 'Target workspace already has a Workforce org', undefined, 'target_has_org');
        }
        const source = await readOrgDataFrom(tx, fromWorkspaceId);
        if (!source.org) {
          throw new HttpError(404, 'Source workspace has no Workforce org', undefined, 'source_no_org');
        }
        const plan = planCrewMove({
          source,
          fromWorkspaceId,
          toWorkspaceId,
          actor,
          now: at,
        });
        assertCrewMoveQuiesced(plan.blockers);
        const stats = await readMoveTaskStatsFrom(tx, fromWorkspaceId, plan.employees);
        const sourceClaims = await queryDocs(tx, db.collection(`workspaces/${fromWorkspaceId}/workforce_unique`));

        // All reads are done; now write B, then delete A.
        tx.set(refFor(paths.org(toWorkspaceId)), normalizeUndefined(plan.org));
        for (const row of plan.teams) {
          tx.set(refFor(`workspaces/${toWorkspaceId}/teams/${row.id}`), normalizeUndefined(row));
          if (row.slug) {
            tx.set(
              db.collection(`workspaces/${toWorkspaceId}/workforce_unique`).doc(`team_slug:${encodeURIComponent(row.slug)}`),
              { kind: 'team_slug', value: row.slug, team_id: row.id },
            );
          }
        }
        for (const row of plan.positions) {
          tx.set(refFor(`workspaces/${toWorkspaceId}/positions/${row.id}`), normalizeUndefined(row));
        }
        const TERMINAL_STATES = new Set(['terminated', 'archived']);
        for (const row of plan.employees) {
          tx.set(refFor(`workspaces/${toWorkspaceId}/employees/${row.id}`), normalizeUndefined(row));
          if (row.position_id && !TERMINAL_STATES.has(row.state ?? 'draft')) {
            tx.set(
              db.collection(`workspaces/${toWorkspaceId}/workforce_unique`).doc(`position_occupant:${encodeURIComponent(row.position_id)}`),
              { kind: 'position_occupant', value: row.position_id, employee_id: row.id },
            );
          }
        }
        for (const row of plan.reporting_edges) {
          tx.set(refFor(`workspaces/${toWorkspaceId}/reporting_edges/${row.id}`), normalizeUndefined(row));
        }
        for (const row of plan.contracts) {
          tx.set(refFor(`workspaces/${toWorkspaceId}/contracts/${row.id}`), normalizeUndefined(row));
        }
        for (const row of plan.employee_events) {
          tx.set(refFor(`workspaces/${toWorkspaceId}/employee_events/${row.id}`), normalizeUndefined(row));
        }
        for (const row of plan.sync_changes) {
          tx.set(refFor(`workspaces/${toWorkspaceId}/sync_changes/${row.id}`), normalizeUndefined(row));
        }
        tx.set(refFor(paths.summary(toWorkspaceId)), normalizeUndefined(plan.summary));

        // Failure injection point for tests: after import, before deleting A.
        await runCrewMoveTestHook('after_import', {
          fromWorkspaceId,
          toWorkspaceId,
          counts: plan.counts,
        });

        tx.delete(refFor(paths.org(fromWorkspaceId)));
        tx.delete(refFor(paths.summary(fromWorkspaceId)));
        for (const collection of [
          'teams', 'positions', 'employees', 'reporting_edges', 'contracts',
          'employee_events', 'sync_changes',
        ]) {
          for (const row of source[collection] || []) {
            tx.delete(refFor(`workspaces/${fromWorkspaceId}/${collection}/${row.id}`));
          }
        }
        for (const claim of sourceClaims) {
          tx.delete(claim.ref);
        }

        const transferId = newId('xfer');
        const auditSourceId = newId('aud');
        const auditTargetId = newId('aud');
        const metadata = {
          transfer_id: transferId,
          from_workspace_id: fromWorkspaceId,
          to_workspace_id: toWorkspaceId,
          mode: 'move',
          counts: plan.counts,
          stayed: stats.stayed,
          dangling_task_refs: stats.dangling_task_refs,
          idempotency_key_hash: idempotencyKeyHash,
        };
        const auditActor = actorEmail || actorUserId || actor || null;
        tx.set(
          col.audit(fromWorkspaceId).doc(auditSourceId),
          normalizeUndefined(buildCrewMoveAuditRow({
            id: auditSourceId,
            workspaceId: fromWorkspaceId,
            actor: auditActor,
            target: toWorkspaceId,
            digest,
            metadata,
            ip,
            requestId,
            now: at,
          })),
        );
        tx.set(
          col.audit(toWorkspaceId).doc(auditTargetId),
          normalizeUndefined(buildCrewMoveAuditRow({
            id: auditTargetId,
            workspaceId: toWorkspaceId,
            actor: auditActor,
            target: fromWorkspaceId,
            digest,
            metadata,
            ip,
            requestId,
            now: at,
          })),
        );

        const result = {
          ok: true,
          dry_run: false,
          mode: 'move',
          transfer_id: transferId,
          replayed: false,
          from_workspace_id: fromWorkspaceId,
          to_workspace_id: toWorkspaceId,
          name: plan.org.name,
          org: orgOut(plan.org),
          counts: plan.counts,
          employees: { total: plan.employees.length, moved: plan.employees.length },
          summary: { version: plan.summary.version, counts: plan.summary.counts },
          stayed: stats.stayed,
          dangling_task_refs: stats.dangling_task_refs,
          audit: {
            source: { id: auditSourceId, workspace_id: fromWorkspaceId },
            target: { id: auditTargetId, workspace_id: toWorkspaceId },
          },
          idempotency_key_hash: idempotencyKeyHash,
        };
        tx.set(transferRef, normalizeUndefined({
          workspace_id: toWorkspaceId,
          key_hash: idempotencyKeyHash,
          digest,
          result,
          actor: auditActor,
          created_at: at,
        }));
        return result;
      });
    } finally {
      try {
        await releaseMoveLock({ workspaceId: fromWorkspaceId, lockId: lock.lock_id, now: at });
      } catch (err) {
        console.error('[workforce] failed to release crew move lock:', err && err.message ? err.message : String(err));
      }
    }
  }

  // Best-effort crew.move outcome=error rows in both workspaces after a rolled-back
  // move transaction (SEC-02). Never throws: the caller rethrows the original error.
  async function recordCrewMoveFailure({
    fromWorkspaceId,
    toWorkspaceId,
    actor = null,
    actorUserId = null,
    actorEmail = null,
    errorCode = null,
    errorStatus = null,
    blockers = null,
    counts = null,
    digest = null,
    ip = null,
    requestId = null,
    now: at = nowIso(),
  }) {
    const auditActor = actorEmail || actorUserId || actor || null;
    const metadata = {
      mode: 'move',
      error_code: errorCode || 'move_failed',
      error_status: errorStatus ?? null,
      blocker_count: Array.isArray(blockers) ? blockers.length : null,
      counts: counts || null,
      from_workspace_id: fromWorkspaceId,
      to_workspace_id: toWorkspaceId,
    };
    const written = [];
    for (const [workspaceId, target] of [[fromWorkspaceId, toWorkspaceId], [toWorkspaceId, fromWorkspaceId]]) {
      try {
        const id = newId('aud');
        const row = buildCrewMoveFailureAuditRow({
          id,
          workspaceId,
          actor: auditActor,
          target,
          digest,
          metadata,
          ip,
          requestId,
          now: at,
        });
        await col.audit(workspaceId).doc(id).set(normalizeUndefined(row));
        written.push({ id, workspace_id: workspaceId });
      } catch (err) {
        console.error(
          '[workforce] failed to write crew.move failure audit:',
          err && err.message ? err.message : String(err),
        );
      }
    }
    return { written };
  }

  // Crew copy in one Firestore transaction: source read, target emptiness check, new-id
  // write set, summary rebuild, both audit rows and the idempotency record commit together.
  async function copyCrewAtomic({
    fromWorkspaceId,
    toWorkspaceId,
    name = null,
    actor = null,
    actorUserId = null,
    actorEmail = null,
    idempotencyKeyHash,
    digest,
    ip = null,
    requestId = null,
    skipSourceAudit = false,
    now: at = nowIso(),
  }) {
    const transferRef = db.collection(`workspaces/${toWorkspaceId}/workforce_transfers`).doc(idempotencyKeyHash);
    return db.runTransaction(async (tx) => {
      const existing = await readDoc(tx, `workspaces/${toWorkspaceId}/workforce_transfers/${idempotencyKeyHash}`);
      if (existing) {
        if (existing.data?.digest !== digest) {
          throw new HttpError(409, 'Idempotency key was used with a different request', undefined, 'idempotency_conflict');
        }
        return { ...(existing.data?.result || {}), replayed: true };
      }

      const target = await readOrgDataFrom(tx, toWorkspaceId);
      if (hasOrgData(target)) {
        throw new HttpError(409, 'Target workspace already has a Workforce org', undefined, 'target_has_org');
      }
      const source = await readOrgDataFrom(tx, fromWorkspaceId);
      if (!source.org) {
        throw new HttpError(404, 'Source workspace has no Workforce org', undefined, 'source_no_org');
      }

      const plan = planCrewCopy({
        source,
        fromWorkspaceId,
        toWorkspaceId,
        name,
        actor,
        now: at,
      });
      const summary = buildCrewCopySummary({ workspaceId: toWorkspaceId, plan, now: at });

      tx.set(refFor(paths.org(toWorkspaceId)), normalizeUndefined(plan.org));
      for (const row of plan.teams) {
        tx.set(refFor(`workspaces/${toWorkspaceId}/teams/${row.id}`), normalizeUndefined(row));
        if (row.slug) {
          tx.set(
            db.collection(`workspaces/${toWorkspaceId}/workforce_unique`).doc(`team_slug:${encodeURIComponent(row.slug)}`),
            { kind: 'team_slug', value: row.slug, team_id: row.id },
          );
        }
      }
      for (const row of plan.positions) {
        tx.set(refFor(`workspaces/${toWorkspaceId}/positions/${row.id}`), normalizeUndefined(row));
      }
      for (const row of plan.employees) {
        tx.set(refFor(`workspaces/${toWorkspaceId}/employees/${row.id}`), normalizeUndefined(row));
        if (row.position_id) {
          tx.set(
            db.collection(`workspaces/${toWorkspaceId}/workforce_unique`).doc(`position_occupant:${encodeURIComponent(row.position_id)}`),
            { kind: 'position_occupant', value: row.position_id, employee_id: row.id },
          );
        }
      }
      for (const row of plan.reporting_edges) {
        tx.set(refFor(`workspaces/${toWorkspaceId}/reporting_edges/${row.id}`), normalizeUndefined(row));
      }
      tx.set(refFor(paths.summary(toWorkspaceId)), normalizeUndefined(summary));

      const transferId = newId('xfer');
      const auditSourceId = skipSourceAudit ? null : newId('aud');
      const auditTargetId = newId('aud');
      const metadata = {
        transfer_id: transferId,
        from_workspace_id: fromWorkspaceId,
        to_workspace_id: toWorkspaceId,
        mode: 'copy',
        counts: plan.counts,
        idempotency_key_hash: idempotencyKeyHash,
      };
      const auditActor = actorEmail || actorUserId || actor || null;
      if (!skipSourceAudit) {
        tx.set(
          col.audit(fromWorkspaceId).doc(auditSourceId),
          normalizeUndefined(buildCrewCopyAuditRow({
            id: auditSourceId,
            workspaceId: fromWorkspaceId,
            actor: auditActor,
            target: toWorkspaceId,
            digest,
            metadata,
            ip,
            requestId,
            now: at,
          })),
        );
      }
      tx.set(
        col.audit(toWorkspaceId).doc(auditTargetId),
        normalizeUndefined(buildCrewCopyAuditRow({
          id: auditTargetId,
          workspaceId: toWorkspaceId,
          actor: auditActor,
          target: fromWorkspaceId,
          digest,
          metadata,
          ip,
          requestId,
          now: at,
        })),
      );

      const result = {
        ok: true,
        dry_run: false,
        mode: 'copy',
        transfer_id: transferId,
        replayed: false,
        from_workspace_id: fromWorkspaceId,
        to_workspace_id: toWorkspaceId,
        name: plan.org.name,
        org: orgOut(plan.org),
        counts: plan.counts,
        employees: { total: plan.employees.length, draft: plan.employees.length },
        summary: { version: summary.version, counts: summary.counts },
        audit: {
          source: auditSourceId ? { id: auditSourceId, workspace_id: fromWorkspaceId } : null,
          target: { id: auditTargetId, workspace_id: toWorkspaceId },
        },
        idempotency_key_hash: idempotencyKeyHash,
      };
      tx.set(transferRef, normalizeUndefined({
        workspace_id: toWorkspaceId,
        key_hash: idempotencyKeyHash,
        digest,
        result,
        actor: auditActor,
        created_at: at,
      }));
      return result;
    });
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
    getUserBySsoSub,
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
    getPublication,
    getPublicOrgBySlug,
    listPublicOrgs,
    publishPublicOrg,
    unpublishPublicOrg,
    createApiKey,
    findApiKeysByPrefix,
    listApiKeys,
    revokeApiKey,
    touchApiKey,
    findWorkspaceKeysByPrefix,
    touchWorkspaceKey,
    createAuditEvent,
    listAuditEvents,
    saveOauthClient,
    getOauthClient,
    saveOauthCode,
    getOauthCode,
    deleteOauthCode,
    consumeOauthCode,
    saveOauthToken,
    getOauthToken,
    deleteOauthToken,
    consumeOauthRefreshToken,
    deleteOauthTokensBySession,
    hitRateLimit,
    peekRateLimit,
    pruneRateLimits,
    listWorkspaceIds,
    purgeWorkspace,
    createWebhook,
    listWebhooks,
    getWebhook,
    deleteWebhook,
    createWebhookDelivery,
    updateWebhookDelivery,
    listDueWebhookDeliveries,
    listWebhookDeliveries,
    countPendingWebhookDeliveries,
    listTasksByOwner,
    forWorkspace,
    readOrgData,
    previewCrewMove,
    moveCrewAtomic,
    copyCrewAtomic,
    recordCrewMoveFailure,
    acquireMoveLock,
    releaseMoveLock,
    getMoveLock,
  };
}
