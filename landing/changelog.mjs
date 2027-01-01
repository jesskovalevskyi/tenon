// Tenon changelog: pure normalization/filtering for the public /changelog page.

export const CHANGELOG_PRODUCTS = ['tasks', 'flows', 'crew', 'spaces', 'context', 'landing'];

export const CHANGELOG_PRODUCT_LABELS = {
  tasks: 'Tasks',
  flows: 'Flows',
  crew: 'Crew',
  spaces: 'Spaces',
  context: 'Context',
  landing: 'Landing',
};

export function normalizeProductFilter(value) {
  const v = String(value || '').trim().toLowerCase();
  return CHANGELOG_PRODUCTS.includes(v) ? v : 'all';
}

function normalizeBullets(raw) {
  if (Array.isArray(raw)) return raw.map((b) => String(b || '').trim()).filter(Boolean).slice(0, 3);
  if (typeof raw === 'string' && raw.trim()) {
    return raw.split('\n').map((b) => b.trim()).filter(Boolean).slice(0, 3);
  }
  return [];
}

export function normalizeChangelogEntries(data) {
  let list = [];
  if (Array.isArray(data)) list = data;
  else if (Array.isArray(data?.entries)) list = data.entries;
  else if (Array.isArray(data?.items)) list = data.items;
  else if (Array.isArray(data?.changelog)) list = data.changelog;
  const out = [];
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue;
    if (raw.published === false) continue;
    const id = String(raw.id || '').trim();
    const headline = String(raw.headline || '').trim();
    if (!id || !headline) continue;
    const product = String(raw.product || '').trim().toLowerCase();
    if (!CHANGELOG_PRODUCTS.includes(product)) continue;
    out.push({
      id,
      date: String(raw.date || '').trim(),
      product,
      headline,
      bullets: normalizeBullets(raw.bullets),
      link: raw.link ? String(raw.link).trim() : null,
      sha: raw.sha ? String(raw.sha).trim() : null,
      published: true,
    });
  }
  out.sort((a, b) => {
    if (a.date !== b.date) return a.date < b.date ? 1 : -1;
    if (a.id !== b.id) return a.id < b.id ? 1 : -1;
    return 0;
  });
  return out;
}

export function filterChangelogEntries(entries, product) {
  const p = normalizeProductFilter(product);
  if (p === 'all') return entries;
  return entries.filter((e) => e.product === p);
}
