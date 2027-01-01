// Tenon changelog: entry schema, validation and the storage-agnostic service.
//
// One entry = one user-visible change set in one production deploy (spec v1 §2).
// Storage lives in the Firestore collection `changelog_entries`; tests use the
// in-memory store below or the fake Firestore client. The API and the release
// hook share this module so validation is identical on both paths.

import { HttpError, sha256Hex } from './core.mjs';

export const CHANGELOG_PRODUCTS = ['tasks', 'flows', 'crew', 'spaces', 'context', 'landing'];
export const CHANGELOG_COLLECTION = 'changelog_entries';
export const MAX_HEADLINE_LENGTH = 80;
export const MAX_BULLET_LENGTH = 140;
export const MAX_BULLETS = 3;
export const MAX_LINK_LENGTH = 500;

const ID_RE = /^(\d{4}-\d{2}-\d{2})-([0-9a-f]{7})$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const SHA_RE = /^[0-9a-f]{7,40}$/;

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function validDate(value) {
  if (typeof value !== 'string' || !DATE_RE.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return false;
  return d.toISOString().slice(0, 10) === value;
}

function validLink(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_LINK_LENGTH) return false;
  try {
    const u = new URL(value);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

// Validate and normalize an entry. Published entries require a headline and
// 1-3 bullets; drafts (published:false) may omit the headline and bullets so
// the release hook can file a draft when the release operator forgot the text.
export function validateChangelogEntry(input) {
  const errors = [];
  if (!isPlainObject(input)) {
    return { ok: false, errors: ['body must be a JSON object'], entry: null };
  }
  const { id, date, product, headline, bullets, link, sha, published } = input;

  if (typeof published !== 'boolean') errors.push('published must be a boolean');

  if (typeof id !== 'string' || !ID_RE.test(id)) {
    errors.push('id must match YYYY-MM-DD-<7-char-short-sha>');
  }
  if (!validDate(date)) errors.push('date must be a valid YYYY-MM-DD date');
  if (typeof id === 'string' && ID_RE.test(id) && validDate(date) && id.slice(0, 10) !== date) {
    errors.push('id date must match date');
  }
  if (typeof product !== 'string' || !CHANGELOG_PRODUCTS.includes(product)) {
    errors.push(`product must be one of: ${CHANGELOG_PRODUCTS.join(', ')}`);
  }

  const isPublished = published === true;
  let normalizedHeadline = '';
  if (headline !== undefined && headline !== null) {
    if (typeof headline !== 'string') {
      errors.push('headline must be a string');
    } else {
      normalizedHeadline = headline.trim();
      if (normalizedHeadline.length > MAX_HEADLINE_LENGTH) {
        errors.push(`headline must be at most ${MAX_HEADLINE_LENGTH} characters`);
      }
      if (isPublished && normalizedHeadline.length === 0) {
        errors.push('headline is required for a published entry');
      }
    }
  } else if (isPublished) {
    errors.push('headline is required for a published entry');
  }

  let normalizedBullets = [];
  if (bullets !== undefined && bullets !== null) {
    if (!Array.isArray(bullets)) {
      errors.push('bullets must be an array');
    } else {
      if (bullets.length > MAX_BULLETS) {
        errors.push(`bullets must contain at most ${MAX_BULLETS} items`);
      }
      if (isPublished && bullets.length === 0) {
        errors.push('bullets must contain 1-3 items for a published entry');
      }
      normalizedBullets = bullets.map((b) => {
        if (typeof b !== 'string') {
          errors.push('each bullet must be a string');
          return '';
        }
        const t = b.trim();
        if (!t) errors.push('bullets must not be empty');
        if (t.length > MAX_BULLET_LENGTH) {
          errors.push(`each bullet must be at most ${MAX_BULLET_LENGTH} characters`);
        }
        return t;
      });
    }
  } else if (isPublished) {
    errors.push('bullets must contain 1-3 items for a published entry');
  }

  let normalizedLink = null;
  if (link !== undefined && link !== null && link !== '') {
    if (!validLink(link)) {
      errors.push('link must be an absolute http(s) URL');
    } else {
      normalizedLink = link.trim();
    }
  }

  let normalizedSha = null;
  if (sha !== undefined && sha !== null && sha !== '') {
    if (typeof sha !== 'string' || !SHA_RE.test(sha)) {
      errors.push('sha must be a 7-40 character lowercase hex commit sha');
    } else {
      normalizedSha = sha;
    }
  }

  if (errors.length > 0) return { ok: false, errors, entry: null };

  return {
    ok: true,
    errors: [],
    entry: {
      id,
      date,
      product,
      headline: normalizedHeadline,
      bullets: normalizedBullets,
      link: normalizedLink,
      sha: normalizedSha,
      published: published === true,
    },
  };
}

// Compare the public fields only; created_at and other storage metadata are
// ignored so a repeat POST of the same content dedupes (200) instead of 409.
export function sameChangelogContent(a, b) {
  if (!a || !b) return false;
  const norm = (e) => ({
    id: e.id,
    date: e.date,
    product: e.product,
    headline: typeof e.headline === 'string' ? e.headline.trim() : '',
    bullets: Array.isArray(e.bullets) ? e.bullets.map((x) => String(x).trim()) : [],
    link: e.link || null,
    sha: e.sha || null,
    published: e.published === true,
  });
  const na = norm(a);
  const nb = norm(b);
  if (na.id !== nb.id || na.date !== nb.date || na.product !== nb.product) return false;
  if (na.headline !== nb.headline || na.link !== nb.link || na.sha !== nb.sha) return false;
  if (na.published !== nb.published) return false;
  if (na.bullets.length !== nb.bullets.length) return false;
  return na.bullets.every((v, i) => v === nb.bullets[i]);
}

export function publicChangelogEntry(entry) {
  return {
    id: entry.id,
    date: entry.date,
    product: entry.product,
    headline: entry.headline || '',
    bullets: Array.isArray(entry.bullets) ? entry.bullets.slice() : [],
    link: entry.link || null,
    sha: entry.sha || null,
  };
}

export function changelogEtag(entries) {
  return `"${sha256Hex(JSON.stringify(entries))}"`;
}

// In-memory store used by tests and by local/self-hosted sqlite runs.
export function createMemoryChangelogStore({ now = () => new Date().toISOString() } = {}) {
  const rows = new Map();
  const clone = (e) => ({ ...e, bullets: e.bullets.slice() });
  return {
    kind: 'memory',
    async init() {},
    async get(id) {
      return rows.has(id) ? clone(rows.get(id)) : null;
    },
    async listPublished() {
      return [...rows.values()].filter((e) => e.published === true).map(clone);
    },
    async create(entry) {
      if (rows.has(entry.id)) {
        const existing = rows.get(entry.id);
        return sameChangelogContent(existing, entry)
          ? { status: 'exists', entry: clone(existing) }
          : { status: 'conflict', entry: clone(existing) };
      }
      const stored = { ...entry, bullets: entry.bullets.slice(), created_at: now() };
      rows.set(entry.id, stored);
      return { status: 'created', entry: clone(stored) };
    },
    async setProduct(id, product) {
      if (!rows.has(id)) return { status: 'not_found', entry: null };
      const existing = rows.get(id);
      if (existing.product === product) return { status: 'unchanged', entry: clone(existing) };
      const updated = { ...existing, product, bullets: existing.bullets.slice() };
      rows.set(id, updated);
      return { status: 'updated', entry: clone(updated) };
    },
  };
}

export function createChangelogService({ store, now = () => new Date().toISOString() } = {}) {
  if (!store) throw new Error('createChangelogService requires a store');

  async function init() {
    await store.init();
  }

  async function list({ product } = {}) {
    const filter = typeof product === 'string' && product.trim() !== '' ? product.trim() : null;
    if (filter !== null && !CHANGELOG_PRODUCTS.includes(filter)) {
      throw new HttpError(400, 'Invalid product', { allowed: CHANGELOG_PRODUCTS }, 'invalid_product');
    }
    const rows = (await store.listPublished()).filter((e) => e.published === true);
    const filtered = filter ? rows.filter((e) => e.product === filter) : rows;
    filtered.sort((a, b) => {
      if (a.date !== b.date) return a.date < b.date ? 1 : -1;
      const ac = a.created_at || '';
      const bc = b.created_at || '';
      if (ac !== bc) return ac < bc ? -1 : 1;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
    return filtered.map(publicChangelogEntry);
  }

  async function create(input) {
    const result = validateChangelogEntry(input);
    if (!result.ok) {
      throw new HttpError(400, 'Invalid changelog entry', result.errors, 'invalid_entry');
    }
    const stored = await store.create(result.entry);
    if (stored.status === 'conflict') {
      throw new HttpError(
        409,
        'A changelog entry with this id already exists with different content',
        undefined,
        'changelog_conflict',
      );
    }
    return {
      status: stored.status === 'created' ? 201 : 200,
      deduped: stored.status === 'exists',
      entry: publicChangelogEntry(stored.entry || result.entry),
    };
  }

  // Re-tag an existing entry (e.g. a Flows release filed under tasks).
  // Idempotent: the same product is a no-op, and once stored the re-tagged
  // entry dedupes on a repeat POST (200) like any other identical content.
  async function retag({ id, product } = {}) {
    if (typeof id !== 'string' || !ID_RE.test(id)) {
      throw new HttpError(400, 'Invalid entry id', undefined, 'invalid_entry');
    }
    const p = typeof product === 'string' ? product.trim() : '';
    if (!CHANGELOG_PRODUCTS.includes(p)) {
      throw new HttpError(400, 'Invalid product', { allowed: CHANGELOG_PRODUCTS }, 'invalid_product');
    }
    const result = await store.setProduct(id, p);
    if (result.status === 'not_found') {
      throw new HttpError(404, 'Changelog entry not found', undefined, 'not_found');
    }
    return {
      status: 200,
      changed: result.status === 'updated',
      deduped: result.status === 'unchanged',
      entry: publicChangelogEntry(result.entry),
    };
  }

  return { init, list, create, retag, now };
}
