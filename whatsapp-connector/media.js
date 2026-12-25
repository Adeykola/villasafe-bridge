// Files on WhatsApp messages: photos, voice notes, audio and documents.
//
// Coming in: describe() says what a message carries, and bringIn() fetches it
// from WhatsApp (it's encrypted there; the key is in the message) and puts it
// at the one-time address VillaSafe gave for it.
// Going out: outgoing() downloads the file a reply carries and makes the
// WhatsApp message for it.

import { downloadMediaMessage, normalizeMessageContent } from '@whiskeysockets/baileys';
import jpeg from 'jpeg-js';

/** The most a file can weigh, either way (as in the whatsapp-connector function and the inbox). */
export const MAX_FILE_BYTES = 25 * 1024 * 1024;

const TRANSFER_TIMEOUT_MS = 3 * 60_000;

/** Too big to keep: said apart from other failures, as trying again won't help. */
class TooBig extends Error {}

/** WhatsApp's own wrappers off (disappearing, view-once, document with a caption). */
export const contentOf = (message) => normalizeMessageContent(message) || null;

/** The file a message carries, or null. View-once files stay on the phone, as WhatsApp promises the sender. */
export function describe(message) {
  if (!message || message.viewOnceMessage || message.viewOnceMessageV2 || message.viewOnceMessageV2Extension) return null;
  const m = contentOf(message);
  if (!m) return null;
  const image = m.imageMessage;
  const audio = m.audioMessage;
  const doc = m.documentMessage;
  const file = image || audio || doc;
  if (!file || file.viewOnce) return null;
  return {
    kind: image ? 'image' : audio ? (audio.ptt ? 'voice' : 'audio') : 'document',
    mime: file.mimetype || null,
    name: doc?.fileName || doc?.title || null,
    size: Number(file.fileLength) || null,
    seconds: audio?.seconds || null,
    caption: image?.caption || doc?.caption || null,
  };
}

/** Whatever stalls (Wi-Fi up, internet down) is given up on, so the queue moves on. */
export function within(ms, promise, what) {
  let timer;
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} took too long`)), ms);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

async function readAll(stream) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    // The size a message claims is only a claim.
    if (size > MAX_FILE_BYTES) {
      stream.destroy?.();
      throw new TooBig('over the size limit');
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

const pause = (ms) => new Promise((r) => setTimeout(r, ms));

/** Fetch a message's file from WhatsApp and put it in VillaSafe's storage. Three tries. */
export async function bringIn({ msg, upload, sock, log, retryMs = 3000 }) {
  let error;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const data = await within(TRANSFER_TIMEOUT_MS, downloadMediaMessage(msg, 'stream', {}).then(readAll), 'the download');
      const res = await fetch(upload.url, {
        method: 'PUT',
        headers: { 'Content-Type': upload.content_type || 'application/octet-stream', 'x-upsert': 'true' },
        body: data,
        signal: AbortSignal.timeout(TRANSFER_TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`storage answered ${res.status}`);
      return { ok: true };
    } catch (e) {
      if (e instanceof TooBig) return { ok: false, reason: 'too_big', error: e.message };
      error = e;
      log.warn({ err: e.message, attempt }, 'could not bring in a file');
      if (attempt === 3) break;
      // An old file may have left WhatsApp's servers; the phone can put it back.
      if ([404, 410].includes(e.output?.statusCode)) {
        msg = await within(60_000, sock.updateMediaMessage(msg), 'the phone').catch(() => msg);
      }
      await pause(retryMs * attempt);
    }
  }
  return { ok: false, error: error?.message || 'failed' };
}

/**
 * A photo's size and the tiny picture WhatsApp shows, blurred, until the real
 * one loads. The WhatsApp library would use sharp for this, which is built for
 * one kind of computer and isn't in the desktop app; this is plain JavaScript.
 * The inbox always sends JPEG. Without it the photo still goes, so never fails.
 */
export function photoDetails(data) {
  try {
    const { width, height, data: from } = jpeg.decode(data, { useTArray: true });
    const w = 32;
    const h = Math.max(1, Math.round((height / width) * w));
    const to = Buffer.alloc(w * h * 4, 255);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const at = (Math.floor(((y + 0.5) * height) / h) * width + Math.floor(((x + 0.5) * width) / w)) * 4;
        for (let c = 0; c < 3; c++) to[(y * w + x) * 4 + c] = from[at + c];
      }
    }
    return { width, height, jpegThumbnail: jpeg.encode({ width: w, height: h, data: to }, 50).data.toString('base64') };
  } catch {
    return {};
  }
}

/** The WhatsApp message for a reply that carries a file. */
export async function outgoing(media) {
  const res = await fetch(media.url, { signal: AbortSignal.timeout(TRANSFER_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`could not download the file (${res.status})`);
  const data = await readAll(res.body);
  if (!data.length) throw new Error('the file is empty');
  const caption = media.caption || undefined;
  switch (media.kind) {
    case 'image':
      return { image: data, mimetype: media.mime || 'image/jpeg', caption, ...photoDetails(data) };
    case 'voice':
      // Phones only play a voice note that is Opus in an Ogg file.
      if (data.subarray(0, 4).toString('latin1') !== 'OggS' || !data.subarray(0, 64).includes('OpusHead')) throw new Error('the voice note is not in WhatsApp’s format');
      return { audio: data, mimetype: 'audio/ogg; codecs=opus', ptt: true, seconds: media.seconds || undefined };
    case 'document':
      return { document: data, mimetype: media.mime || 'application/octet-stream', fileName: media.name || 'Document', caption };
    default:
      throw new Error(`can't send a ${media.kind}`);
  }
}
