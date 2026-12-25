// Firestore adapter: attachment metadata on action_items.attachments, lookup docs,
// summary queue rendering and workspace delete cleanup (FakeFirestore + local storage).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FakeFirestore } from './helpers/fake-firestore.mjs';
import { createFirestoreStore } from '../lib/store-firestore.mjs';
import { createLocalAttachmentStorage } from '../lib/attachments.mjs';
import { actionItemOut } from '../lib/core.mjs';
import { makePng } from './helpers/attachment-fixtures.mjs';

test('Firestore store: attachments metadata, lookup, queue summary, remove and workspace delete', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-att-fs-'));
  const storage = createLocalAttachmentStorage({ dir: path.join(tmp, 'attachments') });
  try {
    const fake = new FakeFirestore();
    const store = await createFirestoreStore({ client: fake, attachmentStorage: storage });
    await store.init();
    const now = '2026-12-25T10:00:00.000Z';
    await store.createWorkspace({ id: 'ws_fs', name: 'FS', slug: 'fs', createdBy: 'cli', now });
    const ws = store.forWorkspace('ws_fs');
    await ws.createGoal({
      id: 'goal_fs', title: 'G', outcome: 'O', status_note: null, next_steps: null,
      state: 'active', owner_agent: 'a', target_date: null, actor: 'seed', now,
    });
    await ws.createTask({
      id: 'tsk_fs',
      fields: {
        title: 'T', outcome: null, acceptance: null, state: 'scheduled', project: null,
        goal_id: 'goal_fs', parent_id: null, owner_agent: 'a', next_check_at: now,
        condition: null, timeout_at: null, needs_by: null, links: '[]', last_checked_at: null,
        created_by: 'seed',
      },
      actor: 'seed', now,
    });
    const created = await ws.createActionItem('tsk_fs', {
      id: 'act_fs', headline: 'Approve shots', question: 'Match?', context: null,
      options: '[]', kind: 'info', recommendation: null, needs_by: null, if_missed: null,
      amount: null, links: '[]', dedupeKey: null, queue_task_id: null, source: 'api',
      actor: 'api', now,
    });
    assert.equal(created.status, 201);
    assert.deepEqual(actionItemOut(created.action_item).attachments, []);

    const id1 = 'att_fs1';
    const object1 = `workspaces/ws_fs/action-items/act_fs/${id1}.png`;
    const png = makePng(100, 80);
    await storage.put(object1, png, 'image/png');
    const added = await ws.addAttachments('act_fs', [{
      id: id1, alt: 'First', width: 100, height: 80, content_type: 'image/png',
      size: png.length, object: object1,
    }]);
    assert.equal(added.action_item.attachments.length, 1);
    assert.equal(added.action_item.attachments[0].alt, 'First');

    const record = await store.getAttachmentRecord(id1);
    assert.equal(record.workspace_id, 'ws_fs');
    assert.equal(record.action_item_id, 'act_fs');
    assert.equal(record.object, object1);
    assert.equal(record.content_type, 'image/png');

    // Summary queue and goal inline items both carry attachments.
    const queue = await ws.queueRows({});
    assert.equal(queue.length, 1);
    assert.equal(queue[0].attachments.length, 1);
    assert.equal(queue[0].attachments[0].id, id1);
    const inline = await ws.goalInlineItems('goal_fs');
    assert.equal(inline[0].attachments.length, 1);

    // Remove deletes both the metadata and the stored object.
    const removed = await ws.removeAttachment('act_fs', id1);
    assert.equal(removed.removed.id, id1);
    assert.equal(removed.action_item.attachments.length, 0);
    assert.equal(await store.getAttachmentRecord(id1), null);
    assert.equal(await storage.exists(object1), false);
    const queueAfter = await ws.queueRows({});
    assert.deepEqual(queueAfter[0].attachments, []);

    // Add two back and delete the workspace: lookup docs, objects and metadata go.
    const id2 = 'att_fs2';
    const id3 = 'att_fs3';
    const object2 = `workspaces/ws_fs/action-items/act_fs/${id2}.png`;
    const object3 = `workspaces/ws_fs/action-items/act_fs/${id3}.png`;
    await storage.put(object2, png, 'image/png');
    await storage.put(object3, png, 'image/png');
    await ws.addAttachments('act_fs', [
      { id: id2, alt: '', width: 100, height: 80, content_type: 'image/png', size: png.length, object: object2 },
      { id: id3, alt: '', width: 100, height: 80, content_type: 'image/png', size: png.length, object: object3 },
    ]);
    const dry = await store.deleteWorkspace('ws_fs', { dryRun: true, now });
    assert.equal(dry.deleted.attachments, 2);
    const del = await store.deleteWorkspace('ws_fs', { actor: 'ops@example.com', now });
    assert.equal(del.deleted.attachments, 2);
    assert.equal(await store.getAttachmentRecord(id2), null);
    assert.equal(await store.getAttachmentRecord(id3), null);
    assert.equal(await storage.exists(object2), false);
    assert.equal(await storage.exists(object3), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
