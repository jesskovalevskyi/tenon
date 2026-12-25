// Unit tests for attachment sniffing, dimension parsing, limits, alt fallback,
// object naming and the local storage adapter.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  MAX_ATTACHMENTS,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENT_TOTAL_BYTES,
  sniffImageType,
  readImageDimensions,
  validateAttachmentFiles,
  attachmentAlt,
  attachmentObjectPath,
  newAttachmentId,
  createLocalAttachmentStorage,
  resolveAttachmentStorage,
  DEFAULT_ATTACHMENTS_BUCKET,
} from '../lib/attachments.mjs';
import {
  makePng, makeJpeg, makeWebp, makeSvg, makeGif, makeHtml,
} from './helpers/attachment-fixtures.mjs';

test('magic-byte sniffing accepts PNG/JPEG/WebP and rejects SVG/GIF/HTML', () => {
  assert.deepEqual(sniffImageType(makePng()), { content_type: 'image/png', ext: 'png' });
  assert.deepEqual(sniffImageType(makeJpeg()), { content_type: 'image/jpeg', ext: 'jpg' });
  assert.deepEqual(sniffImageType(makeWebp()), { content_type: 'image/webp', ext: 'webp' });
  assert.equal(sniffImageType(makeSvg()), null);
  assert.equal(sniffImageType(makeGif()), null);
  assert.equal(sniffImageType(makeHtml()), null);
  assert.equal(sniffImageType(Buffer.from('')), null);
  // Content type is derived from bytes, not the filename.
  const fake = { name: 'evil.png', type: 'image/png', buffer: makeSvg() };
  assert.throws(
    () => validateAttachmentFiles([fake]),
    (err) => err.status === 415 && /isn't a supported image/.test(err.message)
  );
});

test('dimension parsing reads width and height from each allowed format', () => {
  assert.deepEqual(readImageDimensions(makePng(320, 200), 'image/png'), { width: 320, height: 200 });
  assert.deepEqual(readImageDimensions(makeJpeg(640, 480), 'image/jpeg'), { width: 640, height: 480 });
  assert.deepEqual(readImageDimensions(makeWebp(400, 300), 'image/webp'), { width: 400, height: 300 });
  assert.equal(readImageDimensions(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), 'image/png'), null);
});

test('limits: max 6 images, 5 MB each, 20 MB total, alt max 200', () => {
  const one = { name: 'a.png', buffer: makePng() };
  assert.throws(
    () => validateAttachmentFiles(Array.from({ length: 7 }, () => one)),
    (err) => err.status === 400 && /up to 6 images\. 1 weren't added/.test(err.message)
  );
  assert.throws(
    () => validateAttachmentFiles([one], { existingCount: 6 }),
    (err) => err.status === 400 && /up to 6 images/.test(err.message)
  );

  const big = { name: 'screenshot.png', buffer: Buffer.concat([makePng(), Buffer.alloc(MAX_ATTACHMENT_BYTES)]) };
  assert.throws(
    () => validateAttachmentFiles([big]),
    (err) => err.status === 413 && /screenshot\.png is 5\.0 MB\. Images must be 5 MB or smaller/.test(err.message)
  );

  const almost5 = { name: 'x.png', buffer: Buffer.concat([makePng(), Buffer.alloc(4 * 1024 * 1024)]) };
  // 4 x 4MB = 16MB ok; 5 x 4MB = 20MB + headers > 20MB
  assert.throws(
    () => validateAttachmentFiles(Array.from({ length: 5 }, (_, i) => ({ ...almost5, name: `x${i}.png` }))),
    (err) => err.status === 413 && /total 20 MB or less/.test(err.message)
  );
  assert.ok(MAX_ATTACHMENT_TOTAL_BYTES === 20 * 1024 * 1024);
  assert.ok(MAX_ATTACHMENTS === 6);

  // The total is per item, including bytes already attached by earlier uploads.
  assert.throws(
    () => validateAttachmentFiles([one], {
      existingCount: 4,
      existingBytes: MAX_ATTACHMENT_TOTAL_BYTES,
    }),
    (err) => err.status === 413 && /total 20 MB or less/.test(err.message)
  );
  const remainingOk = validateAttachmentFiles([one], {
    existingCount: 4,
    existingBytes: MAX_ATTACHMENT_TOTAL_BYTES - one.buffer.length,
  });
  assert.equal(remainingOk.length, 1);

  assert.throws(
    () => validateAttachmentFiles([one], { altTexts: ['x'.repeat(201)] }),
    (err) => err.status === 400 && /Alt text must be 200/.test(err.message)
  );
  const ok = validateAttachmentFiles([one], { altTexts: ['A screenshot'] });
  assert.equal(ok[0].alt, 'A screenshot');
  assert.equal(ok[0].content_type, 'image/png');
  assert.equal(ok[0].width, 320);
  assert.equal(ok[0].height, 200);
  assert.equal(ok[0].size, one.buffer.length);
});

test('alt fallback and object path naming', () => {
  const att = { id: 'att_x', alt: '' };
  assert.equal(attachmentAlt(att, 1, 5, 'Approve listing'), 'Image 2 of 5 for Approve listing');
  assert.equal(attachmentAlt({ id: 'att_x', alt: 'Screenshot' }, 0, 1, 'H'), 'Screenshot');
  const id = newAttachmentId();
  assert.match(id, /^att_[A-Za-z0-9_-]{22}$/);
  assert.equal(
    attachmentObjectPath({ workspaceId: 'ws_1', itemId: 'act_1', attachmentId: id, ext: 'png' }),
    `workspaces/ws_1/action-items/act_1/${id}.png`
  );
});

test('storage selection: firestore defaults to GCS bucket, sqlite to local disk', () => {
  const gcs = resolveAttachmentStorage({ storeKind: 'firestore', env: {} });
  assert.equal(gcs.kind, 'gcs');
  assert.equal(gcs.bucket, DEFAULT_ATTACHMENTS_BUCKET);
  assert.equal(DEFAULT_ATTACHMENTS_BUCKET, 'gen-lang-client-0666974601-tenon-attachments');
  const custom = resolveAttachmentStorage({
    storeKind: 'firestore',
    env: { TENON_ATTACHMENTS_BUCKET: 'other-bucket' },
  });
  assert.equal(custom.bucket, 'other-bucket');
  const sqlite = resolveAttachmentStorage({ storeKind: 'sqlite', dbPath: '/tmp/x/tasks.sqlite', env: {} });
  assert.equal(sqlite.kind, 'local');
  assert.equal(sqlite.dir, '/tmp/x/attachments');
  const forced = resolveAttachmentStorage({ storeKind: 'firestore', env: { TENON_ATTACHMENTS_DIR: '/tmp/att' } });
  assert.equal(forced.kind, 'local');
});

test('local storage puts, streams, deletes and rejects path traversal', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-att-unit-'));
  try {
    const storage = createLocalAttachmentStorage({ dir });
    const object = 'workspaces/ws/action-items/act/att_1.png';
    const buf = makePng(10, 20);
    await storage.put(object, buf, 'image/png');
    assert.equal(await storage.exists(object), true);
    const stream = await storage.getStream(object);
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    assert.deepEqual(Buffer.concat(chunks), buf);
    await storage.delete(object);
    assert.equal(await storage.exists(object), false);
    assert.equal(await storage.getStream(object), null);
    await assert.rejects(() => storage.put('../escape.png', buf, 'image/png'));
    await storage.put('workspaces/ws/action-items/act/att_2.png', buf, 'image/png');
    await storage.deletePrefix('workspaces/ws/');
    assert.equal(await storage.exists('workspaces/ws/action-items/act/att_2.png'), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
