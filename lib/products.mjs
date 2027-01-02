// Canonical Products menu definition for Tasks, Flows, Crew (Workforce) and
// Spaces. Add or reorder a product here and every server-rendered product menu
// updates in one edit.
//
// Context4's UI is a separate repo; it mirrors this list in
// context4ai/repos/ui/src/products.js. Keep that file in sync with this one.
export const PRODUCT_MENU = [
  { id: 'tasks', label: 'Tasks', href: 'https://tasks.tenon.page' },
  { id: 'flows', label: 'Flows', href: 'https://flows.tenon.page' },
  { id: 'crew', label: 'Crew', href: 'https://crew.tenon.page' },
  { id: 'spaces', label: 'Spaces', href: 'https://spaces.tenon.page' },
  { id: 'context', label: 'Context', href: 'https://context4.tenon.page' },
];

function esc(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// Returns one anchor per product in the fixed menu order. `current` is the
// product id rendered with aria-current="page"; `hrefs` overrides an href for
// callers that need an environment-specific URL (e.g. Spaces).
export function productMenuAnchors({ current = '', hrefs = {} } = {}) {
  return PRODUCT_MENU.map((item) => {
    const href = hrefs[item.id] || item.href;
    return `<a href="${esc(href)}"${item.id === current ? ' aria-current="page"' : ''}>${esc(item.label)}</a>`;
  });
}

export function productMenuLinksHtml(options = {}) {
  return productMenuAnchors(options).join('\n      ');
}
