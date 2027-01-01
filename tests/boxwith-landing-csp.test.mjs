// BoxWith landing: CSP compliance — no inline style= attributes in HTML.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const boxwithDir = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'landing',
  'boxwith',
);

test('landing/boxwith HTML files have no inline style= attributes', () => {
  const files = fs
    .readdirSync(boxwithDir)
    .filter((name) => name.endsWith('.html'))
    .sort();
  assert.ok(files.length > 0, 'expected landing/boxwith HTML files');
  for (const file of files) {
    const html = fs.readFileSync(path.join(boxwithDir, file), 'utf8');
    const matches = html.match(/\bstyle\s*=/gi) ?? [];
    assert.equal(matches.length, 0, `${file} contains ${matches.length} inline style= attribute(s)`);
  }
});
