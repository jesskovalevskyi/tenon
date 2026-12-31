// Header menus: Products switcher and account More menu behave as one
// mutually-exclusive pair, close on outside tap/click, and close on Escape.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { startAnalyticsHarness, directive } from './helpers/analytics-harness.mjs';

const harness = await startAnalyticsHarness('header-menus');
after(() => harness.close());

function makeMenu(className) {
  const summary = { focused: false, focus() { this.focused = true; } };
  const panel = { name: `${className}-panel` };
  const menu = {
    className,
    open: false,
    listeners: {},
    summary,
    panel,
    addEventListener(type, fn) {
      (this.listeners[type] ||= []).push(fn);
    },
    querySelector(sel) {
      return sel === 'summary' ? summary : null;
    },
    contains(target) {
      return target === menu || target === summary || target === panel;
    },
  };
  return menu;
}

function runUiScript(js) {
  const productMenu = makeMenu('product-menu');
  const overflowMenu = makeMenu('overflow-menu');
  const documentListeners = {};
  const document = {
    querySelectorAll(sel) {
      if (sel === 'details.product-menu, details.overflow-menu') return [productMenu, overflowMenu];
      return [];
    },
    querySelector() { return null; },
    getElementById() { return null; },
    addEventListener(type, fn) {
      (documentListeners[type] ||= []).push(fn);
    },
  };
  vm.runInNewContext(js, { document, setTimeout, navigator: {}, URL, DataTransfer: undefined });
  function fire(type, event) {
    for (const fn of documentListeners[type] || []) fn(event);
  }
  function toggle(menu, open) {
    menu.open = open;
    for (const fn of menu.listeners.toggle || []) fn({ target: menu });
  }
  return { productMenu, overflowMenu, fire, toggle };
}

test('served tenon-ui.js keeps the header menu handler and existing handlers', async () => {
  const res = await harness.req('GET', '/assets/tenon-ui.js');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /application\/javascript/);
  const js = res.text;

  assert.doesNotThrow(() => new vm.Script(js), 'served tenon-ui.js must parse');
  assert.match(js, /details\.product-menu, details\.overflow-menu/);
  assert.match(js, /addEventListener\('toggle'/);
  assert.match(js, /addEventListener\('pointerdown'/);
  assert.match(js, /addEventListener\('click'/);
  assert.match(js, /event\.key !== 'Escape'/);
  assert.match(js, /focusTarget\.focus\(\)/);

  // Existing handlers must remain intact.
  assert.match(js, /Opening Google…/);
  assert.match(js, /Copied/);
  assert.match(js, /data-att-upload/);
  assert.match(js, /attachment-lightbox/);
  assert.match(js, /ArrowLeft/);
  assert.match(js, /ArrowRight/);
});

test('header menus: opening one closes the other, outside tap closes both, Escape restores focus', async () => {
  const res = await harness.req('GET', '/assets/tenon-ui.js');
  const { productMenu, overflowMenu, fire, toggle } = runUiScript(res.text);

  // Opening the Products switcher leaves only it open.
  toggle(productMenu, true);
  assert.equal(productMenu.open, true);
  assert.equal(overflowMenu.open, false);

  // Opening the account menu closes Products (mutually exclusive).
  toggle(overflowMenu, true);
  assert.equal(overflowMenu.open, true);
  assert.equal(productMenu.open, false);

  // A pointerdown inside the open menu does not close it.
  fire('pointerdown', { target: overflowMenu.panel });
  assert.equal(overflowMenu.open, true);

  // A pointerdown outside closes every open menu.
  fire('pointerdown', { target: { name: 'page' } });
  assert.equal(overflowMenu.open, false);
  assert.equal(productMenu.open, false);

  // Same for click/tap fallback.
  toggle(productMenu, true);
  toggle(overflowMenu, true);
  assert.equal(productMenu.open, false);
  fire('click', { target: { name: 'page' } });
  assert.equal(overflowMenu.open, false);
  assert.equal(productMenu.open, false);

  // Escape closes the open menu and returns focus to its summary.
  toggle(productMenu, true);
  let prevented = false;
  fire('keydown', { key: 'Escape', preventDefault() { prevented = true; } });
  assert.equal(productMenu.open, false);
  assert.equal(prevented, true);
  assert.equal(productMenu.summary.focused, true);
  assert.equal(overflowMenu.summary.focused, false);
});

function toggleDeclarations(html, className) {
  const css = [...html.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].map((m) => m[1]).join('\n');
  const decls = {};
  for (const match of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selectors = match[1].split(',').map((s) => s.trim());
    if (!selectors.includes(className)) continue;
    for (const part of match[2].split(';')) {
      const idx = part.indexOf(':');
      if (idx === -1) continue;
      decls[part.slice(0, idx).trim()] = part.slice(idx + 1).trim();
    }
  }
  return decls;
}

test('header menu toggles share identical sizing with a 44px touch target', async () => {
  const page = await harness.req('GET', '/');
  assert.equal(page.status, 200);
  const product = toggleDeclarations(page.text, '.product-toggle');
  const overflow = toggleDeclarations(page.text, '.overflow-toggle');

  assert.ok(Object.keys(product).length > 0, '.product-toggle rule present');
  assert.ok(Object.keys(overflow).length > 0, '.overflow-toggle rule present');
  assert.deepEqual(overflow, product, 'Products and More toggles must have identical declarations');
  assert.equal(product['min-height'], '44px');
  assert.equal(product['padding'], '7px 12px');
  assert.equal(product['font-size'], '.88rem');
  assert.equal(product['border-radius'], '8px');
});

test('tenon.page CSP allows the same-origin UI script on signed-in pages', async () => {
  const res = await harness.req('GET', '/signup');
  const csp = res.headers.get('content-security-policy') || '';
  assert.match(directive(csp, 'script-src'), /'self'/);
  assert.match(res.text, /<script src="\/assets\/tenon-ui\.js" defer><\/script>/);
});

test('every page that renders a header menu includes the UI script', async () => {
  const publicPaths = ['/', '/signup', '/login'];
  for (const pathname of publicPaths) {
    const page = await harness.req('GET', pathname);
    assert.equal(page.status, 200, `${pathname}: status`);
    assert.match(page.text, /class="(?:product-menu|overflow-menu)"/, `${pathname}: menu rendered`);
    assert.match(page.text, /<script src="\/assets\/tenon-ui\.js" defer><\/script>/, `${pathname}: UI script`);
  }

  const { res, cookie } = await harness.login('menu.coverage@example.com', {
    sub: 'sub_menu_coverage',
    name: 'Menu Coverage',
  });
  assert.equal(res.status, 303, res.text);
  assert.ok(cookie, 'session cookie');
  const user = await harness.store.getUserByEmail('menu.coverage@example.com');
  const memberships = await harness.store.listUserWorkspaces(user.id);
  const slug = memberships[0].workspace.slug;
  const ws = harness.store.forWorkspace(memberships[0].workspace.id);
  await ws.createGoal({
    id: 'goal_menu_coverage',
    title: 'Menu coverage goal',
    outcome: 'A goal page with the shared header',
    status_note: null,
    next_steps: null,
    state: 'scheduled',
    owner_agent: 'agent',
    target_date: null,
    actor: 'seed',
    now: new Date().toISOString(),
  });

  const hostedPaths = [
    `/w/${slug}/`,
    `/w/${slug}/decisions`,
    `/w/${slug}/work-log`,
    `/w/${slug}/next-work`,
    `/w/${slug}/goals/goal_menu_coverage`,
    `/w/${slug}/settings`,
    `/w/${slug}/settings/keys`,
    `/w/${slug}/settings/members`,
    `/w/${slug}/invites`,
  ];
  for (const pathname of hostedPaths) {
    const page = await harness.req('GET', pathname, { cookie });
    assert.equal(page.status, 200, `${pathname}: status`);
    assert.match(page.text, /class="(?:product-menu|overflow-menu)"/, `${pathname}: menu rendered`);
    assert.match(page.text, /<script src="\/assets\/tenon-ui\.js" defer><\/script>/, `${pathname}: UI script`);
    assert.match(directive(page.headers.get('content-security-policy') || '', 'script-src'), /'self'/, `${pathname}: CSP allows same-origin script`);
  }
});
