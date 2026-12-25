// Action-item image attachments: validation, magic-byte sniffing, dimension parsing
// and the storage adapter (GCS when hosted/firestore, local disk for sqlite/dev/tests).
//
// Metadata lives on action_items.attachments as a JSON array of
//   { id, alt, width, height, content_type, size, object }
// The storage layer only knows object paths and bytes; it never sees filenames or alt text.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { HttpError } from './core.mjs';

export const MAX_ATTACHMENTS = 6;
export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024; // 5 MiB per image
export const MAX_ATTACHMENT_TOTAL_BYTES = 20 * 1024 * 1024; // 20 MiB per item
// Multipart overhead around a 20 MiB payload (boundaries, field headers, alt text).
export const ATTACHMENT_BODY_LIMIT = 22 * 1024 * 1024;
export const ATTACHMENT_ALT_MAX = 200;
export const DEFAULT_ATTACHMENTS_BUCKET = 'gen-lang-client-0666974601-tenon-attachments';

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

// Returns { content_type, ext } from the bytes alone; never trusts the filename or
// the client-declared Content-Type.
export function sniffImageType(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(PNG_SIG)) {
    return { content_type: 'image/png', ext: 'png' };
  }
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { content_type: 'image/jpeg', ext: 'jpg' };
  }
  if (buffer.subarray(0, 4).toString('ascii') === 'RIFF'
    && buffer.subarray(8, 12).toString('ascii') === 'WEBP') {
    return { content_type: 'image/webp', ext: 'webp' };
  }
  return null;
}

function pngDimensions(buffer) {
  if (buffer.length < 24) return null;
  // Signature (8) + chunk length (4) + "IHDR" (4) + width (4) + height (4)
  if (buffer.subarray(12, 16).toString('ascii') !== 'IHDR') return null;
  const width = buffer.readUInt32BE(16);
  const height = buffer.readUInt32BE(20);
  return { width, height };
}

function jpegDimensions(buffer) {
  let p = 2;
  while (p + 4 <= buffer.length) {
    if (buffer[p] !== 0xff) { p += 1; continue; }
    let marker = buffer[p + 1];
    // Fill bytes: FF FF ...
    while (marker === 0xff && p + 2 < buffer.length) { p += 1; marker = buffer[p + 1]; }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      p += 2;
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) return null;
    if (p + 3 >= buffer.length) return null;
    const len = buffer.readUInt16BE(p + 2);
    if (len < 2) return null;
    const isSof = (marker >= 0xc0 && marker <= 0xc3)
      || (marker >= 0xc5 && marker <= 0xc7)
      || (marker >= 0xc9 && marker <= 0xcb)
      || (marker >= 0xcd && marker <= 0xcf);
    if (isSof) {
      if (p + 8 >= buffer.length) return null;
      const height = buffer.readUInt16BE(p + 5);
      const width = buffer.readUInt16BE(p + 7);
      return { width, height };
    }
    p += 2 + len;
  }
  return null;
}

function webpDimensions(buffer) {
  if (buffer.length < 30) return null;
  const chunk = buffer.subarray(12, 16).toString('ascii');
  if (chunk === 'VP8 ') {
    if (buffer[23] !== 0x9d || buffer[24] !== 0x01 || buffer[25] !== 0x2a) return null;
    const width = buffer.readUInt16LE(26) & 0x3fff;
    const height = buffer.readUInt16LE(28) & 0x3fff;
    return { width, height };
  }
  if (chunk === 'VP8L') {
    if (buffer[20] !== 0x2f) return null;
    const b1 = buffer[21];
    const b2 = buffer[22];
    const b3 = buffer[23];
    const b4 = buffer[24];
    const width = 1 + (((b2 & 0x3f) << 8) | b1);
    const height = 1 + (((b4 & 0x0f) << 10) | (b3 << 2) | ((b2 & 0xc0) >> 6));
    return { width, height };
  }
  if (chunk === 'VP8X') {
    const width = 1 + buffer.readUIntLE(24, 3);
    const height = 1 + buffer.readUIntLE(27, 3);
    return { width, height };
  }
  return null;
}

export function readImageDimensions(buffer, contentType) {
  let dims = null;
  if (contentType === 'image/png') dims = pngDimensions(buffer);
  else if (contentType === 'image/jpeg') dims = jpegDimensions(buffer);
  else if (contentType === 'image/webp') dims = webpDimensions(buffer);
  if (!dims) return null;
  const { width, height } = dims;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) return null;
  if (width > 16384 || height > 16384 || width * height > 50_000_000) return null;
  return { width, height };
}

export function newAttachmentId() {
  return `att_${crypto.randomBytes(16).toString('base64url')}`;
}

export function attachmentObjectPath({ workspaceId, itemId, attachmentId, ext }) {
  return `workspaces/${workspaceId}/action-items/${itemId}/${attachmentId}.${ext}`;
}

function mb(bytes) {
  return (bytes / (1024 * 1024)).toFixed(1);
}

// Validates a batch of uploaded files. Throws HttpError on the first invalid file so
// the caller can reject before creating a task or writing any object.
export function validateAttachmentFiles(files, {
  altTexts = [],
  existingCount = 0,
  existingBytes = 0,
  maxFiles = MAX_ATTACHMENTS,
  maxFileBytes = MAX_ATTACHMENT_BYTES,
  maxTotalBytes = MAX_ATTACHMENT_TOTAL_BYTES,
} = {}) {
  const list = Array.isArray(files) ? files : [];
  const remaining = Math.max(0, maxFiles - existingCount);
  if (list.length > remaining) {
    const extra = list.length - remaining;
    throw new HttpError(
      400,
      `You can attach up to ${maxFiles} images. ${extra} weren't added.`,
      undefined,
      'too_many_attachments'
    );
  }
  let total = Number.isFinite(Number(existingBytes)) ? Number(existingBytes) : 0;
  const out = [];
  for (let i = 0; i < list.length; i += 1) {
    const file = list[i];
    const name = String(file?.name || `image ${i + 1}`).slice(0, 255);
    const buffer = file?.buffer;
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
      throw new HttpError(400, `Couldn't read ${name}. Try exporting it again.`, undefined, 'unreadable_image');
    }
    if (buffer.length > maxFileBytes) {
      throw new HttpError(
        413,
        `${name} is ${mb(buffer.length)} MB. Images must be 5 MB or smaller.`,
        undefined,
        'attachment_too_large'
      );
    }
    total += buffer.length;
    if (total > maxTotalBytes) {
      throw new HttpError(
        413,
        'Images must total 20 MB or less.',
        undefined,
        'attachments_total_too_large'
      );
    }
    const sniffed = sniffImageType(buffer);
    if (!sniffed) {
      throw new HttpError(
        415,
        "That file isn't a supported image. Use JPEG, PNG or WebP.",
        undefined,
        'unsupported_attachment_type'
      );
    }
    const dims = readImageDimensions(buffer, sniffed.content_type);
    if (!dims) {
      throw new HttpError(400, `Couldn't read ${name}. Try exporting it again.`, undefined, 'unreadable_image');
    }
    const rawAlt = altTexts[i] === undefined || altTexts[i] === null ? '' : String(altTexts[i]);
    const alt = rawAlt.trim();
    if (alt.length > ATTACHMENT_ALT_MAX) {
      throw new HttpError(
        400,
        `Alt text must be ${ATTACHMENT_ALT_MAX} characters or fewer.`,
        undefined,
        'attachment_alt_too_long'
      );
    }
    out.push({
      name,
      buffer,
      content_type: sniffed.content_type,
      ext: sniffed.ext,
      width: dims.width,
      height: dims.height,
      size: buffer.length,
      alt,
    });
  }
  return out;
}

// The renderer's fallback alt text when the owner left alt empty.
export function attachmentAlt(attachment, index, total, headline) {
  const alt = typeof attachment?.alt === 'string' ? attachment.alt.trim() : '';
  if (alt) return alt;
  const h = String(headline || '').trim() || 'action item';
  return `Image ${index + 1} of ${total} for ${h}`;
}

// --- storage adapters -------------------------------------------------------

function safeJoin(root, objectPath) {
  const rel = String(objectPath || '').replace(/^\/+/, '');
  if (!rel || rel.split('/').some((part) => part === '..' || part === '')) {
    throw new Error('Invalid attachment object path');
  }
  const full = path.resolve(root, rel);
  const rootResolved = path.resolve(root);
  if (full !== rootResolved && !full.startsWith(rootResolved + path.sep)) {
    throw new Error('Invalid attachment object path');
  }
  return full;
}

export function createLocalAttachmentStorage({ dir } = {}) {
  const root = path.resolve(dir || path.join(process.cwd(), 'attachments'));
  return {
    kind: 'local',
    dir: root,
    async put(objectPath, buffer) {
      const full = safeJoin(root, objectPath);
      await fs.promises.mkdir(path.dirname(full), { recursive: true });
      await fs.promises.writeFile(full, buffer);
    },
    async getStream(objectPath) {
      const full = safeJoin(root, objectPath);
      try {
        const st = await fs.promises.stat(full);
        if (!st.isFile()) return null;
      } catch {
        return null;
      }
      return fs.createReadStream(full);
    },
    async exists(objectPath) {
      try {
        const st = await fs.promises.stat(safeJoin(root, objectPath));
        return st.isFile();
      } catch {
        return false;
      }
    },
    async delete(objectPath) {
      try {
        await fs.promises.unlink(safeJoin(root, objectPath));
      } catch (err) {
        if (err && err.code !== 'ENOENT') throw err;
      }
    },
    async deletePrefix(prefix) {
      const rel = String(prefix || '').replace(/\/+$/, '');
      if (!rel) return;
      const full = safeJoin(root, rel);
      await fs.promises.rm(full, { recursive: true, force: true });
    },
  };
}

export function createGcsAttachmentStorage({ bucketName, projectId = null } = {}) {
  const bucket = bucketName || DEFAULT_ATTACHMENTS_BUCKET;
  let bucketRef = null;
  async function getBucket() {
    if (bucketRef) return bucketRef;
    const mod = await import('@google-cloud/storage');
    const client = new mod.Storage(projectId ? { projectId } : undefined);
    bucketRef = client.bucket(bucket);
    return bucketRef;
  }
  return {
    kind: 'gcs',
    bucket,
    async put(objectPath, buffer, contentType) {
      const b = await getBucket();
      await b.file(objectPath).save(buffer, {
        resumable: false,
        contentType,
        preconditionOpts: { ifGenerationMatch: 0 },
        metadata: { cacheControl: 'private, max-age=300' },
      });
    },
    async getStream(objectPath) {
      const b = await getBucket();
      const file = b.file(objectPath);
      const [exists] = await file.exists();
      if (!exists) return null;
      return file.createReadStream();
    },
    async exists(objectPath) {
      const b = await getBucket();
      const [exists] = await b.file(objectPath).exists();
      return exists;
    },
    async delete(objectPath) {
      const b = await getBucket();
      await b.file(objectPath).delete({ ignoreNotFound: true });
    },
    async deletePrefix(prefix) {
      const b = await getBucket();
      const [files] = await b.getFiles({ prefix });
      for (const file of files) {
        await file.delete({ ignoreNotFound: true });
      }
    },
  };
}

// Selection: GCS in Firestore/hosted mode (unless TENON_ATTACHMENTS_DIR forces local,
// which tests use); local disk for SQLite/dev/tests.
export function resolveAttachmentStorage({ storeKind = 'sqlite', dbPath = null, env = process.env } = {}) {
  const dirEnv = env.TENON_ATTACHMENTS_DIR === undefined ? '' : String(env.TENON_ATTACHMENTS_DIR).trim();
  if (dirEnv) return createLocalAttachmentStorage({ dir: dirEnv });
  if (String(storeKind).toLowerCase() === 'firestore') {
    const bucket = env.TENON_ATTACHMENTS_BUCKET
      ? String(env.TENON_ATTACHMENTS_BUCKET).trim()
      : DEFAULT_ATTACHMENTS_BUCKET;
    return createGcsAttachmentStorage({
      bucketName: bucket || DEFAULT_ATTACHMENTS_BUCKET,
      projectId: env.TENON_FIRESTORE_PROJECT || null,
    });
  }
  const db = dbPath || env.TASKS_DB || '/data/tasks.sqlite';
  return createLocalAttachmentStorage({ dir: path.join(path.dirname(db), 'attachments') });
}
