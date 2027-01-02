// Shared Products menu definition: fixed order/labels, single source module,
// and aria-current marking without a separate CURRENT label.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PRODUCT_MENU, productMenuAnchors } from '../lib/products.mjs';
import { PRODUCT_LINKS } from '../spaces/ui.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('shared Products definition has the five products in fixed order with identical labels', () => {
  assert.deepEqual(PRODUCT_MENU.map((item) => item.id), ['tasks', 'flows', 'crew', 'spaces', 'context']);
  assert.deepEqual(PRODUCT_MENU.map((item) => item.label), ['Tasks', 'Flows', 'Crew', 'Spaces', 'Context']);
  assert.deepEqual(PRODUCT_MENU.map((item) => item.href), [
    'https://tasks.tenon.page',
    'https://flows.tenon.page',
    'https://crew.tenon.page',
    'https://spaces.tenon.page',
    'https://context4.tenon.page',
  ]);
});

test('shared anchor renderer marks exactly the current product with aria-current and no CURRENT text', () => {
  for (const current of PRODUCT_MENU.map((item) => item.id)) {
    const anchors = productMenuAnchors({ current });
    assert.equal(anchors.length, 5);
    const currentAnchors = anchors.filter((a) => a.includes('aria-current="page"'));
    assert.equal(currentAnchors.length, 1, `${current}: exactly one current link`);
    assert.match(currentAnchors[0], new RegExp(`>${PRODUCT_MENU.find((item) => item.id === current).label}</a>$`));
    for (const anchor of anchors) {
      assert.doesNotMatch(anchor, />[^<]*Current[^<]*</i);
    }
  }
});

test('Spaces PRODUCT_LINKS is derived from the shared definition with Spaces current', () => {
  assert.deepEqual(PRODUCT_LINKS.map((item) => item.label), ['Tasks', 'Flows', 'Crew', 'Spaces', 'Context']);
  assert.deepEqual(PRODUCT_LINKS.map((item) => item.href), PRODUCT_MENU.map((item) => item.href));
  assert.deepEqual(PRODUCT_LINKS.filter((item) => item.current).map((item) => item.label), ['Spaces']);
});

test('Tasks, Flows, Crew and Spaces menu renderers all consume lib/products.mjs', () => {
  const files = [
    'server.mjs',
    'spaces/ui.mjs',
    'workforce/server.mjs',
  ];
  for (const file of files) {
    const source = fs.readFileSync(path.join(repoRoot, file), 'utf8');
    assert.match(source, /from ['"](?:\.\.?\/)+lib\/products\.mjs['"]/, `${file} imports the shared Products definition`);
  }
});

test('product menu panels stay within a 390px viewport with 44px touch targets', () => {
  const checks = [
    ['server.mjs', /\.product-panel \{[^}]*max-width: calc\(100vw - 24px\)/],
    ['spaces/ui.mjs', /\.product-panel \{[^}]*max-width: calc\(100vw - 24px\)/],
    ['workforce/server.mjs', /\.products-list \{[^}]*max-width: calc\(100vw - 32px\)/],
  ];
  for (const [file, pattern] of checks) {
    const source = fs.readFileSync(path.join(repoRoot, file), 'utf8');
    assert.match(source, pattern, `${file}: menu panel bounded by viewport width`);
    assert.match(source, /min-height: 44px/, `${file}: 44px touch target`);
  }
});
