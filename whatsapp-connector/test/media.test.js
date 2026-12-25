// The file handling, against the WhatsApp library itself: what it encrypts for
// sending is fetched back and unpacked the way an incoming message is. WhatsApp's
// media servers and VillaSafe's storage are stood in for by a fake fetch().
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { afterEach, test } from 'node:test';
import { generateWAMessageContent } from '@whiskeysockets/baileys';
import jpeg from 'jpeg-js';
import { MAX_FILE_BYTES, bringIn, contentOf, describe, outgoing } from '../media.js';

const log = { info() {}, warn() {}, debug() {}, error() {} };
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

const whatsapp = new Map();
const stored = new Map();
function fakeNetwork({ files = {}, storageDown = 0 } = {}) {
  let down = storageDown;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (init.method === 'PUT') {
      if (down-- > 0) return new Response('busy', { status: 503 });
      stored.set(u, { body: Buffer.from(init.body), type: init.headers['Content-Type'] });
      return new Response('{}');
    }
    if (files[u]) return new Response(files[u]);
    const path = new URL(u).pathname;
    return whatsapp.has(path) ? new Response(whatsapp.get(path)) : new Response('gone', { status: 404 });
  };
}

/** Make the WhatsApp message for some content, keeping its encrypted file where a phone would fetch it. */
const build = (content) =>
  generateWAMessageContent(content, {
    logger: log,
    upload: async (file) => {
      const directPath = `/v/${whatsapp.size + 1}.enc`;
      whatsapp.set(directPath, readFileSync(file));
      return { mediaUrl: `https://mmg.whatsapp.net${directPath}`, directPath };
    },
  });

const OGG = Buffer.concat([Buffer.from('OggS'), Buffer.alloc(24), Buffer.from('OpusHead'), Buffer.alloc(5000, 7)]);
const upload = (id) => ({ wa_id: id, url: `https://storage.test/${id}`, content_type: 'application/pdf' });

test('a document goes out with its name and caption, and comes back whole', async () => {
  const pdf = Buffer.from(`%PDF-1.4 ${'x'.repeat(40_000)}`);
  fakeNetwork({ files: { 'https://storage.test/in.pdf': pdf } });
  const content = await outgoing({ kind: 'document', url: 'https://storage.test/in.pdf', mime: 'application/pdf', name: 'Invoice 01258.pdf', caption: 'As agreed' });
  const message = await build(content);
  assert.deepEqual(describe(message), {
    kind: 'document', mime: 'application/pdf', name: 'Invoice 01258.pdf', size: pdf.length, seconds: null, caption: 'As agreed',
  });
  assert.deepEqual(await bringIn({ msg: { key: { id: 'A' }, message }, upload: upload('A'), sock: {}, log }), { ok: true });
  assert.deepEqual(stored.get('https://storage.test/A').body, pdf);
  assert.equal(stored.get('https://storage.test/A').type, 'application/pdf');
});

test('a photo goes out with its caption, size and small preview', async () => {
  const photo = jpeg.encode({ width: 200, height: 100, data: Buffer.alloc(200 * 100 * 4, 120) }, 80).data;
  fakeNetwork({ files: { 'https://storage.test/p.jpg': photo, 'https://storage.test/odd.jpg': Buffer.from('not a jpeg') } });
  const { imageMessage } = await build(await outgoing({ kind: 'image', url: 'https://storage.test/p.jpg', mime: 'image/jpeg', caption: 'Gate 2' }));
  assert.deepEqual([imageMessage.caption, imageMessage.width, imageMessage.height], ['Gate 2', 200, 100]);
  const small = jpeg.decode(Buffer.from(imageMessage.jpegThumbnail, 'base64'));
  assert.deepEqual([small.width, small.height], [32, 16]);
  // One it can't read goes as it is.
  assert.equal((await outgoing({ kind: 'image', url: 'https://storage.test/odd.jpg' })).width, undefined);
});

test('a voice note goes out as a voice note', async () => {
  fakeNetwork({ files: { 'https://storage.test/v.ogg': OGG } });
  const message = await build(await outgoing({ kind: 'voice', url: 'https://storage.test/v.ogg', seconds: 7 }));
  assert.equal(message.audioMessage.ptt, true);
  assert.equal(message.audioMessage.mimetype, 'audio/ogg; codecs=opus');
  assert.equal(message.audioMessage.seconds, 7);
  assert.equal(describe(message).kind, 'voice');
});

test('a recording in another format is refused rather than sent unplayable', async () => {
  fakeNetwork({ files: { 'https://storage.test/v.webm': Buffer.from('webm webm') } });
  await assert.rejects(outgoing({ kind: 'voice', url: 'https://storage.test/v.webm' }), /format/);
  // Ogg, but with its opening page missing.
  fakeNetwork({ files: { 'https://storage.test/v.ogg': Buffer.concat([Buffer.from('OggS'), Buffer.alloc(500, 7)]) } });
  await assert.rejects(outgoing({ kind: 'voice', url: 'https://storage.test/v.ogg' }), /format/);
});

test('a file that is no longer in storage is an error, not an empty message', async () => {
  fakeNetwork();
  await assert.rejects(outgoing({ kind: 'image', url: 'https://storage.test/none.jpg' }), /404/);
});

test('wrapped messages: a document with a caption, and disappearing ones', () => {
  const doc = { documentMessage: { mimetype: 'application/pdf', fileName: 'a.pdf', caption: 'hello', fileLength: 10 } };
  assert.equal(describe({ documentWithCaptionMessage: { message: doc } }).caption, 'hello');
  assert.equal(describe({ ephemeralMessage: { message: { documentWithCaptionMessage: { message: doc } } } }).name, 'a.pdf');
  assert.equal(contentOf({ ephemeralMessage: { message: { conversation: 'hi' } } }).conversation, 'hi');
});

test('view-once photos, videos and plain text have no file to bring in', () => {
  const image = { imageMessage: { mimetype: 'image/jpeg', fileLength: 10 } };
  assert.equal(describe({ viewOnceMessageV2: { message: image } }), null);
  assert.equal(describe({ imageMessage: { ...image.imageMessage, viewOnce: true } }), null);
  assert.equal(describe({ videoMessage: { mimetype: 'video/mp4' } }), null);
  assert.equal(describe({ conversation: 'hello' }), null);
  assert.equal(describe(null), null);
});

test('storage busy: tried again', async () => {
  fakeNetwork({ storageDown: 2 });
  const message = await build({ document: Buffer.from('hello'), mimetype: 'text/plain', fileName: 'a.txt' });
  assert.deepEqual(await bringIn({ msg: { key: { id: 'B' }, message }, upload: upload('B'), sock: {}, log, retryMs: 1 }), { ok: true });
});

test('a file gone from WhatsApp: the phone is asked to put it back', async () => {
  fakeNetwork();
  const message = await build({ document: Buffer.from('hello again'), mimetype: 'text/plain', fileName: 'a.txt' });
  const gone = { documentMessage: { ...message.documentMessage, directPath: '/v/expired.enc' } };
  let asked = 0;
  const sock = { updateMediaMessage: async (m) => { asked++; return { ...m, message }; } };
  assert.deepEqual(await bringIn({ msg: { key: { id: 'C' }, message: gone }, upload: upload('C'), sock, log, retryMs: 1 }), { ok: true });
  assert.equal(asked, 1);
  assert.equal(stored.get('https://storage.test/C').body.toString(), 'hello again');
});

test('a file bigger than it claims is dropped, once', async () => {
  fakeNetwork();
  const message = await build({ document: Buffer.alloc(MAX_FILE_BYTES + 1), mimetype: 'application/zip', fileName: 'a.zip' });
  const result = await bringIn({ msg: { key: { id: 'D' }, message }, upload: upload('D'), sock: {}, log, retryMs: 1 });
  assert.equal(result.reason, 'too_big');
  assert.equal(stored.has('https://storage.test/D'), false);
});
