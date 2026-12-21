// In-memory fake of the subset of @google-cloud/firestore used by the Tenon adapter.
// Tests only. Mirrors the Admin SDK surface: collection/doc/where/orderBy/limit/get,
// collectionGroup, runTransaction (serialized, reads-before-writes enforced), batch,
// FieldValue.increment/delete/serverTimestamp, and Timestamp.

export class FakeTimestamp {
  constructor(millis) {
    this._millis = millis;
  }
  toDate() {
    return new Date(this._millis);
  }
  toMillis() {
    return this._millis;
  }
  isEqual(other) {
    return other instanceof FakeTimestamp && other._millis === this._millis;
  }
  static fromDate(d) {
    return new FakeTimestamp(d instanceof Date ? d.getTime() : new Date(d).getTime());
  }
  static now() {
    return new FakeTimestamp(Date.now());
  }
}

class FakeFieldValue {
  constructor(kind, value) {
    this.kind = kind;
    this.value = value;
  }
}

export const FieldValue = {
  increment: (n) => new FakeFieldValue('increment', n),
  delete: () => new FakeFieldValue('delete'),
  serverTimestamp: () => new FakeFieldValue('serverTimestamp'),
};

function isFieldValue(v) {
  return v instanceof FakeFieldValue;
}

function cloneValue(v) {
  if (v instanceof FakeTimestamp) return new FakeTimestamp(v._millis);
  if (v instanceof Date) return new Date(v.getTime());
  if (v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map(cloneValue);
  const out = {};
  for (const [k, val] of Object.entries(v)) out[k] = cloneValue(val);
  return out;
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v) && !(v instanceof FakeTimestamp) && !(v instanceof Date);
}

function mergeDeep(target, source) {
  const out = { ...target };
  for (const [k, v] of Object.entries(source)) {
    if (isPlainObject(v) && isPlainObject(out[k])) out[k] = mergeDeep(out[k], v);
    else out[k] = cloneValue(v);
  }
  return out;
}

function compareValues(a, b) {
  if (a instanceof FakeTimestamp) a = a._millis;
  if (b instanceof FakeTimestamp) b = b._millis;
  if (a instanceof Date) a = a.getTime();
  if (b instanceof Date) b = b.getTime();
  if (a === null && b === null) return 0;
  if (a === null) return -1;
  if (b === null) return 1;
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  if (typeof a === 'string' && typeof b === 'string') return a < b ? -1 : a > b ? 1 : 0;
  const as = String(a);
  const bs = String(b);
  return as < bs ? -1 : as > bs ? 1 : 0;
}

function valueEquals(a, b) {
  if (a instanceof FakeTimestamp && b instanceof FakeTimestamp) return a._millis === b._millis;
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
  if (a === null || b === null) return a === b;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => valueEquals(v, b[i]));
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const ak = Object.keys(a);
    const bk = Object.keys(b);
    return ak.length === bk.length && ak.every((k) => valueEquals(a[k], b[k]));
  }
  return a === b;
}

function applyWrite(existing, data, merge) {
  const base = existing ? cloneValue(existing) : {};
  const out = merge ? mergeDeep(base, {}) : {};
  for (const [k, v] of Object.entries(data)) {
    if (v instanceof FakeFieldValue) {
      if (v.kind === 'delete') {
        delete out[k];
      } else if (v.kind === 'increment') {
        const cur = typeof base[k] === 'number' ? base[k] : 0;
        out[k] = cur + v.value;
      } else if (v.kind === 'serverTimestamp') {
        out[k] = FakeTimestamp.now();
      }
    } else if (merge && isPlainObject(v) && isPlainObject(out[k])) {
      out[k] = mergeDeep(out[k], v);
    } else {
      out[k] = cloneValue(v);
    }
  }
  return out;
}

class Query {
  constructor(db, spec) {
    this.db = db;
    this.spec = spec;
  }
  _next(patch) {
    return new Query(this.db, { ...this.spec, ...patch });
  }
  where(field, op, value) {
    return this._next({ filters: [...this.spec.filters, { field, op, value: cloneValue(value) }] });
  }
  orderBy(field, direction = 'asc') {
    return this._next({ orderBy: [...this.spec.orderBy, { field, direction }] });
  }
  limit(n) {
    return this._next({ limit: n });
  }
  async get() {
    const special = this.spec.filters.filter((f) => ['in', 'not-in', 'array-contains-any'].includes(f.op));
    if (special.length > 1) {
      const err = new Error('INVALID_ARGUMENT: Firestore allows at most one in/not-in/array-contains-any filter per query');
      err.code = 'invalid-argument';
      throw err;
    }
    this.db.__queries.push({
      collection: this.spec.collection,
      collectionGroup: this.spec.collectionGroup ? this.spec.collection : null,
      filters: this.spec.filters.map((f) => ({ field: f.field, op: f.op })),
      orderBy: this.spec.orderBy.map((o) => ({ field: o.field, direction: o.direction })),
      limit: this.spec.limit ?? null,
    });
    this.db.__reads.push({
      kind: 'query',
      collection: this.spec.collection,
      filters: this.spec.filters.map((f) => ({ field: f.field, op: f.op })),
      orderBy: this.spec.orderBy.map((o) => ({ field: o.field, direction: o.direction })),
    });
    let entries = [...this.db.__docs.entries()].map(([path, data]) => ({ path, data }));
    const segs = this.spec.collection.split('/');
    if (this.spec.collectionGroup) {
      const name = this.spec.collection;
      entries = entries.filter(({ path }) => {
        const parts = path.split('/');
        return parts.length >= 2 && parts[parts.length - 2] === name;
      });
    } else {
      entries = entries.filter(({ path }) => {
        const parts = path.split('/');
        return parts.length === segs.length + 1 && parts.slice(0, segs.length).join('/') === this.spec.collection;
      });
    }

    for (const filter of this.spec.filters) {
      entries = entries.filter(({ data }) => matchesFilter(data, filter));
    }

    for (const order of this.spec.orderBy) {
      entries = entries.filter(({ data }) => Object.prototype.hasOwnProperty.call(data, order.field) && data[order.field] !== undefined);
      entries.sort((a, b) => {
        const cmp = compareValues(a.data[order.field], b.data[order.field]);
        return order.direction === 'desc' ? -cmp : cmp;
      });
    }

    if (this.spec.limit !== null) entries = entries.slice(0, this.spec.limit);
    const docs = entries.map(({ path, data }) => {
      const id = path.split('/').pop();
      const ref = new DocRef(this.db, path, id);
      return makeSnapshot(ref, data);
    });
    return new QuerySnapshot(docs);
  }
}

function matchesFilter(data, { field, op, value }) {
  const has = Object.prototype.hasOwnProperty.call(data, field);
  const v = data[field];
  switch (op) {
    case '==':
      if (!has) return false;
      return valueEquals(v, value);
    case '!=':
      return !has || !valueEquals(v, value);
    case 'in':
      return has && Array.isArray(value) && value.some((x) => valueEquals(v, x));
    case 'not-in':
      return !has || !(Array.isArray(value) && value.some((x) => valueEquals(v, x)));
    case 'array-contains':
      return has && Array.isArray(v) && v.some((x) => valueEquals(x, value));
    case '<':
      return has && v !== null && compareValues(v, value) < 0;
    case '<=':
      return has && v !== null && compareValues(v, value) <= 0;
    case '>':
      return has && v !== null && compareValues(v, value) > 0;
    case '>=':
      return has && v !== null && compareValues(v, value) >= 0;
    default:
      throw new Error(`Unsupported query operator: ${op}`);
  }
}

class QuerySnapshot {
  constructor(docs) {
    this.docs = docs;
    this.size = docs.length;
    this.empty = docs.length === 0;
  }
  forEach(fn) {
    this.docs.forEach(fn);
  }
}

function makeSnapshot(ref, data) {
  return {
    exists: data !== undefined,
    id: ref.id,
    ref,
    data: () => (data === undefined ? undefined : cloneValue(data)),
  };
}

class DocRef {
  constructor(db, path, id) {
    this.db = db;
    this.path = path;
    this.id = id;
  }
  async get() {
    this.db.__reads.push({ kind: 'doc', path: this.path });
    return makeSnapshot(this, this.db.__docs.get(this.path));
  }
  async set(data, options = {}) {
    const existing = this.db.__docs.get(this.path);
    this.db.__docs.set(this.path, applyWrite(existing, data, Boolean(options.merge)));
    return undefined;
  }
  async create(data) {
    if (this.db.__docs.has(this.path)) {
      const err = new Error(`Document already exists: ${this.path}`);
      err.code = 'already-exists';
      throw err;
    }
    this.db.__docs.set(this.path, applyWrite(undefined, data, false));
    return undefined;
  }
  async update(data) {
    if (!this.db.__docs.has(this.path)) {
      const err = new Error(`No document to update: ${this.path}`);
      err.code = 'not-found';
      throw err;
    }
    this.db.__docs.set(this.path, applyWrite(this.db.__docs.get(this.path), data, true));
    return undefined;
  }
  async delete() {
    this.db.__docs.delete(this.path);
  }
}

class CollectionRef extends Query {
  constructor(db, path) {
    super(db, { collection: path, collectionGroup: null, filters: [], orderBy: [], limit: null });
    this.path = path;
    this.id = path.split('/').pop();
  }
  doc(id) {
    const docId = id || this.db.__autoId();
    return new DocRef(this.db, `${this.path}/${docId}`, docId);
  }
  async add(data) {
    const ref = this.doc();
    await ref.set(data);
    return ref;
  }
}

class Transaction {
  constructor(db) {
    this.db = db;
    this.reads = [];
    this.writes = [];
    this.wrote = false;
  }
  _assertRead() {
    if (this.wrote) throw new Error('Firestore transactions require all reads before all writes');
  }
  async get(refOrQuery) {
    this._assertRead();
    if (refOrQuery instanceof Query) {
      const snap = await refOrQuery.get();
      this.reads.push(snap);
      return snap;
    }
    const snap = await refOrQuery.get();
    this.reads.push(snap);
    return snap;
  }
  set(ref, data, options = {}) {
    this.wrote = true;
    this.writes.push({ type: 'set', ref, data, options });
    return this;
  }
  create(ref, data) {
    this.wrote = true;
    this.writes.push({ type: 'create', ref, data });
    return this;
  }
  update(ref, data) {
    this.wrote = true;
    this.writes.push({ type: 'update', ref, data });
    return this;
  }
  delete(ref) {
    this.wrote = true;
    this.writes.push({ type: 'delete', ref });
    return this;
  }
  async _commit() {
    for (const w of this.writes) {
      if (w.type === 'set') await w.ref.set(w.data, w.options);
      else if (w.type === 'create') await w.ref.create(w.data);
      else if (w.type === 'update') await w.ref.update(w.data);
      else if (w.type === 'delete') await w.ref.delete();
    }
  }
}

class Batch {
  constructor(db) {
    this.db = db;
    this.writes = [];
  }
  set(ref, data, options = {}) {
    this.writes.push({ type: 'set', ref, data, options });
    return this;
  }
  create(ref, data) {
    this.writes.push({ type: 'create', ref, data });
    return this;
  }
  update(ref, data) {
    this.writes.push({ type: 'update', ref, data });
    return this;
  }
  delete(ref) {
    this.writes.push({ type: 'delete', ref });
    return this;
  }
  async commit() {
    for (const w of this.writes) {
      if (w.type === 'set') await w.ref.set(w.data, w.options);
      else if (w.type === 'create') await w.ref.create(w.data);
      else if (w.type === 'update') await w.ref.update(w.data);
      else if (w.type === 'delete') await w.ref.delete();
    }
  }
}

export class FakeFirestore {
  constructor() {
    this.__docs = new Map();
    this.__queries = [];
    this.__reads = [];
    this.__txChain = Promise.resolve();
    this.__idSeq = 0;
    this.FieldValue = FieldValue;
    this.Timestamp = FakeTimestamp;
  }
  __autoId() {
    this.__idSeq += 1;
    return `auto_${String(this.__idSeq).padStart(8, '0')}`;
  }
  collection(path) {
    return new CollectionRef(this, path);
  }
  collectionGroup(name) {
    return new Query(this, { collection: name, collectionGroup: true, filters: [], orderBy: [], limit: null });
  }
  async runTransaction(fn) {
    const run = this.__txChain.then(async () => {
      const tx = new Transaction(this);
      const result = await fn(tx);
      await tx._commit();
      return result;
    });
    this.__txChain = run.catch(() => {});
    return run;
  }
  batch() {
    return new Batch(this);
  }
  // Test helpers
  __dump() {
    const out = {};
    for (const [path, data] of this.__docs.entries()) out[path] = cloneValue(data);
    return out;
  }
  __get(path) {
    const data = this.__docs.get(path);
    return data === undefined ? undefined : cloneValue(data);
  }
  __set(path, data) {
    this.__docs.set(path, cloneValue(data));
  }
  __clearQueries() {
    this.__queries.length = 0;
  }
  __clearReads() {
    this.__reads.length = 0;
  }
}
