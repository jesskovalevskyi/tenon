import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSqliteWorkforceStore } from '../lib/workforce-store-sqlite.mjs';

test('SQLite ensureDefaultWorkspace returns the workspace holding the default slug', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workforce-default-slug-'));
  try {
    const store = createSqliteWorkforceStore({ dbPath: path.join(dir, 'workforce.sqlite') });
    await store.init();
    await store.createWorkspace({
      id: 'ws_default', name: 'Default', slug: 'default', createdBy: 'test', allowReservedSlug: true,
    });

    const resolved = await store.ensureDefaultWorkspace();
    assert.equal(resolved.id, 'ws_default');
    assert.equal(resolved.slug, 'default');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
