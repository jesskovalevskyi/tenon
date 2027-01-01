// Firestore storage for the public changelog (spec v1 §3).
//
// One top-level collection, `changelog_entries`, in the Tenon project
// (TENON_FIRESTORE_PROJECT; prod gen-lang-client-0666974601). Document id is the
// entry id, so a repeat POST is a transaction-protected get-then-set: 201 new,
// 200 identical content, 409 same id with different content. The list query is
// `where published == true` only and sorting happens in the service, so no
// composite index is required.

import { CHANGELOG_COLLECTION, sameChangelogContent } from './changelog.mjs';

let clientFactoryOverride = null;

// Test hook: register a fake Firestore client factory before importing server.mjs
// with TENON_STORE=firestore.
export function setChangelogFirestoreClientFactory(fn) {
  clientFactoryOverride = fn;
}

export function createFirestoreChangelogStore({
  client = null,
  projectId = null,
  now = () => new Date().toISOString(),
} = {}) {
  let db = client;
  let col = null;

  async function init() {
    if (!db) {
      if (clientFactoryOverride) {
        db = await clientFactoryOverride({ projectId });
      } else {
        if (!projectId) {
          throw new Error('TENON_FIRESTORE_PROJECT is required for the Firestore changelog store');
        }
        const mod = await import('@google-cloud/firestore');
        const Firestore = mod.Firestore || mod.default;
        db = new Firestore({ projectId });
      }
    }
    col = db.collection(CHANGELOG_COLLECTION);
  }

  function ensure() {
    if (!col) throw new Error('changelog store not initialized');
  }

  function fromSnap(snap) {
    if (!snap || !snap.exists) return null;
    const data = typeof snap.data === 'function' ? snap.data() : snap.data;
    return { ...(data || {}), id: snap.id };
  }

  return {
    kind: 'firestore',
    async init() {
      await init();
    },
    async get(id) {
      ensure();
      const snap = await col.doc(id).get();
      return fromSnap(snap);
    },
    async listPublished() {
      ensure();
      const snap = await col.where('published', '==', true).get();
      return snap.docs.map((d) => ({ ...(d.data() || {}), id: d.id }));
    },
    async create(entry) {
      ensure();
      const ref = col.doc(entry.id);
      const run = async (tx) => {
        const snap = await tx.get(ref);
        if (snap.exists) {
          const existing = fromSnap(snap);
          return sameChangelogContent(existing, entry)
            ? { status: 'exists', entry: existing }
            : { status: 'conflict', entry: existing };
        }
        const stored = { ...entry, created_at: now() };
        tx.set(ref, stored);
        return { status: 'created', entry: stored };
      };
      if (typeof db.runTransaction === 'function') {
        return db.runTransaction(run);
      }
      return run({ get: (r) => r.get(), set: (r, data) => r.set(data) });
    },
    async setProduct(id, product) {
      ensure();
      const ref = col.doc(id);
      const run = async (tx) => {
        const snap = await tx.get(ref);
        if (!snap.exists) return { status: 'not_found', entry: null };
        const existing = fromSnap(snap);
        if (existing.product === product) return { status: 'unchanged', entry: existing };
        tx.update(ref, { product });
        return { status: 'updated', entry: { ...existing, product } };
      };
      if (typeof db.runTransaction === 'function') {
        return db.runTransaction(run);
      }
      return run({ get: (r) => r.get(), update: (r, data) => r.update(data) });
    },
  };
}
