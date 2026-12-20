import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { setImmediate } from 'node:timers/promises';
import { inspect } from 'node:util';
import { createListener } from '../src/listener.js';
import { createLogger } from '../src/log.js';
import { SIGNATURE_HEADER, verifySignature } from '../src/sign.js';
import { StateStore } from '../src/store.js';
import { createWhatsAppClient, MediaDownloadError } from '../src/whatsapp.js';
import {
  API, WEBHOOK, SECRET, TOKEN, USER, tmpDir, fakeClock, json, mockFetch, isUpdates, isWebhook,
  updatesBody, textMsg, memLogger, sha256hex,
} from './helpers.js';

const CONTENT = 'https://lookaside.fbsbx.com/attachments/';
const BYTES = Buffer.from([0, 0x80, 0xff, 0xfe, 0, 0x41]);
const HASH = sha256hex(BYTES);
const CAPTION = 'PRIVATE-ATTACHMENT-CAPTION';
const FILENAME = 'private-attachment-filename.pdf';
const TRANSCRIPT = 'PRIVATE-ATTACHMENT-TRANSCRIPT';

function attachment(type, mimeType, fields = {}) {
  return {
    id: `wamid.${type.toUpperCase()}`,
    from: USER,
    timestamp: '1796749200',
    type,
    [type]: { id: `fake-${type}`, mime_type: mimeType, ...fields },
  };
}

function setup(messages, { routes = [], mediaInlineMaxBytes, log = memLogger(), transcriber, sleep, timeoutSignal } = {}) {
  const details = new Map(messages.filter((msg) => msg[msg.type]?.id).map((msg) => [msg[msg.type].id, msg[msg.type]]));
  const fetch = mockFetch([
    ...routes,
    [isUpdates, () => updatesBody(messages, 42)],
    [(url) => url.startsWith(`${API}/media/`), (url) => {
      const id = decodeURIComponent(url.split('/').at(-1));
      return json(200, {
        url: CONTENT + encodeURIComponent(id), mime_type: details.get(id).mime_type,
        file_size: BYTES.length, sha256: HASH,
      });
    }],
    [(url) => url.startsWith(CONTENT), () => new Response(BYTES)],
    [isWebhook, () => new Response(null, { status: 204 })],
  ]);
  const store = new StateStore(tmpDir());
  const clock = fakeClock();
  const wa = createWhatsAppClient({ token: TOKEN, apiBase: API, fetch, timeoutSignal });
  const listener = createListener({
    wa, store, log, fetch, now: clock.now, sleep: sleep ?? clock.sleep, startMode: 'all', transcriber,
    backoffOpts: { jitter: 0 },
    webhookUrl: WEBHOOK, webhookSecret: SECRET, allowedSenders: [USER], mediaInlineMaxBytes,
  });
  const payloads = () => fetch.calls.filter((call) => isWebhook(call.url)).map((call) => JSON.parse(call.body));
  return { listener, fetch, store, clock, payloads, log };
}

test('default payloads omit inline bytes and still hash, count, and transcribe downloaded media', async () => {
  const s = setup([attachment('image', 'image/png'), attachment('audio', 'audio/ogg')], {
    routes: [[(url) => url.startsWith(`${API}/media/`), (url) => json(200, {
      url: CONTENT + url.split('/').at(-1),
    })]],
    transcriber: {
      enabled: true,
      async transcribe(bytes) {
        assert.deepEqual(bytes, BYTES);
        return TRANSCRIPT;
      },
    },
  });
  await s.listener.pollOnce();
  const [image, voice] = s.payloads();
  assert.equal(voice.transcript_status, 'ok');
  assert.equal(voice.transcript, TRANSCRIPT);
  assert.equal(image.media.media_id, 'fake-image');
  assert.equal(voice.media.media_id, 'fake-audio');
  for (const { media } of [image, voice]) {
    assert.equal(media.size_bytes, BYTES.length);
    assert.equal(media.sha256, HASH);
    assert.equal(media.data_base64, null);
    assert.equal(media.omitted_reason, 'inline_disabled');
  }
});

test('webhook payload serializes media last and data_base64 last within media', async () => {
  const s = setup([attachment('image', 'image/png')], { mediaInlineMaxBytes: BYTES.length });
  await s.listener.pollOnce();
  const [payload] = s.payloads();
  assert.deepEqual(Object.keys(payload), [
    'source', 'update_id', 'from', 'reply_to', 'kind', 'transcript_status',
    'text', 'transcript', 'received_at', 'media',
  ]);
  assert.deepEqual(Object.keys(payload.media), [
    'media_id', 'mime_type', 'size_bytes', 'filename', 'caption', 'sha256', 'omitted_reason', 'data_base64',
  ]);
});

test('image, document, video, and sticker forward their metadata and exact bytes; reactions remain other', async () => {
  const s = setup([
    attachment('image', 'image/jpeg', { caption: CAPTION }),
    attachment('document', 'application/pdf', { filename: FILENAME }),
    attachment('video', 'video/mp4', { caption: 'fake video caption' }),
    attachment('sticker', 'image/webp'),
    { ...textMsg('wamid.REACT', ''), type: 'reaction', reaction: { emoji: '👍' } },
  ], { mediaInlineMaxBytes: BYTES.length });
  await s.listener.pollOnce();
  const payloads = s.payloads();
  assert.deepEqual(payloads.map(({ kind, text }) => [kind, text]), [
    ['image', CAPTION], ['document', ''], ['video', 'fake video caption'], ['sticker', ''], ['other', ''],
  ]);
  assert.deepEqual(payloads.slice(0, 4).map(({ media }) => media.filename), [
    'image-IMAGE.jpg', FILENAME, 'video-VIDEO.mp4', 'sticker-STICKER.webp',
  ]);
  assert.deepEqual(payloads.slice(0, 4).map(({ media }) => media.mime_type), [
    'image/jpeg', 'application/pdf', 'video/mp4', 'image/webp',
  ]);
  for (const { kind, media, text, transcript, transcript_status } of payloads.slice(0, 4)) {
    assert.equal(media.media_id, `fake-${kind}`);
    assert.equal(media.size_bytes, BYTES.length);
    assert.equal(media.sha256, HASH);
    assert.equal(media.caption, text || null);
    assert.equal(media.omitted_reason, null);
    assert.deepEqual(Buffer.from(media.data_base64, 'base64'), BYTES);
    assert.equal(transcript, '');
    assert.equal(transcript_status, 'none');
  }
  assert.equal(payloads[4].media, null);
  assert.equal(payloads[4].transcript_status, 'none');
  assert.equal(s.fetch.calls.filter((call) => call.url.startsWith(CONTENT)).length, 4);
  assert.equal(s.store.offset, '42');
});

test('404 and network media download failures are forwarded and the next message and offset advance', async () => {
  const s = setup([
    attachment('image', 'image/png', { caption: CAPTION, sha256: HASH }),
    attachment('document', 'application/pdf', { filename: FILENAME }),
    textMsg('wamid.NEXT', 'after failures'),
  ], { routes: [
    [(url) => url === `${API}/media/fake-image`, () => json(404, { error: { message: 'private expired media' } })],
    [(url) => url === `${CONTENT}fake-document`, () => { throw new Error('private network detail'); }],
  ] });
  await s.listener.pollOnce();
  assert.deepEqual(s.payloads().map(({ update_id }) => update_id), ['wamid.IMAGE', 'wamid.DOCUMENT', 'wamid.NEXT']);
  const [image, document] = s.payloads();
  assert.equal(image.text, CAPTION);
  assert.equal(image.media.sha256, HASH);
  assert.equal(image.media.size_bytes, null);
  assert.equal(document.media.filename, FILENAME);
  assert.equal(document.media.size_bytes, BYTES.length);
  assert.equal(document.media.sha256, HASH);
  for (const item of [image, document]) {
    assert.equal(item.media.data_base64, null);
    assert.equal(item.media.omitted_reason, 'download_failed');
  }
  assert.deepEqual(s.clock.sleeps, [1000, 2000, 4000]);
  assert.equal(s.fetch.calls.filter((call) => call.url === `${API}/media/fake-image`).length, 1);
  assert.equal(s.fetch.calls.filter((call) => call.url === `${CONTENT}fake-document`).length, 4);
  assert.equal(s.store.offset, '42');
  assert.doesNotMatch(s.log.lines.join('\n'), /private expired media|private network detail/);
});

test('oversize media uses the downloaded byte count and hash even without file size metadata', async () => {
  const s = setup([attachment('video', 'video/mp4')], {
    mediaInlineMaxBytes: BYTES.length - 1,
    routes: [[(url) => url === `${API}/media/fake-video`, () => json(200, { url: CONTENT + 'fake-video' })]],
  });
  await s.listener.pollOnce();
  const [video] = s.payloads();
  assert.deepEqual(video.media, {
    media_id: 'fake-video', mime_type: 'video/mp4', size_bytes: BYTES.length,
    filename: 'video-VIDEO.mp4', caption: null, sha256: HASH, data_base64: null, omitted_reason: 'too_large',
  });
  assert.equal(s.store.offset, '42');
});

test('the 25 MiB transcription cap includes its exact boundary while larger audio still forwards metadata', async () => {
  const maximum = 25 * 1024 * 1024;
  const sizes = [maximum, maximum + 1];
  const calls = [];
  const extra = attachment('audio', 'audio/ogg', { id: 'fake-audio-larger' });
  extra.id = 'wamid.AUDIO_LARGER';
  const s = setup([attachment('audio', 'audio/ogg'), extra], {
    mediaInlineMaxBytes: 1,
    transcriber: {
      enabled: true,
      async transcribe(bytes) {
        calls.push(bytes.length);
        return TRANSCRIPT;
      },
    },
    routes: [
      [(url) => url.startsWith(`${API}/media/`), (url) => json(200, {
        url: CONTENT + url.split('/').at(-1),
      })],
      [(url) => url.startsWith(CONTENT), (url, call, count) => new Response(Buffer.alloc(sizes[count - 1]))],
    ],
  });
  await s.listener.pollOnce();
  assert.deepEqual(calls, [maximum]);
  const payloads = s.payloads();
  assert.deepEqual(payloads.map(({ transcript_status }) => transcript_status), ['ok', 'failed']);
  assert.deepEqual(payloads.map(({ media }) => media.size_bytes), sizes);
  assert.ok(payloads.every(({ media }) => media.omitted_reason === 'too_large' && media.data_base64 === null));
  assert.ok(payloads.every(({ media }) => /^[a-f0-9]{64}$/.test(media.sha256)));
  assert.ok(s.log.lines.some((line) => /"event":"transcription_skipped".*"reason":"too_large"/.test(line)));
  assert.equal(s.store.offset, '42');
});

test('media metadata and content requests refuse redirects to foreign hosts', async () => {
  const redirected = 'https://foreign.example.test/attachment';
  const requests = [];
  const s = setup([attachment('image', 'image/png'), attachment('document', 'application/pdf')], {
    routes: [
      [(url) => url === `${API}/media/fake-image` || url === `${CONTENT}fake-document`, (url, call, count, init) => {
        requests.push({ redirect: init.redirect, authorization: call.headers.authorization });
        return Response.redirect(redirected);
      }],
    ],
  });
  await s.listener.pollOnce();
  assert.deepEqual(requests, Array(2).fill({ redirect: 'manual', authorization: `Bearer ${TOKEN}` }));
  assert.ok(!s.fetch.calls.some((call) => call.url === redirected));
  assert.deepEqual(s.payloads().map(({ media }) => media.omitted_reason), ['download_failed', 'download_failed']);
  assert.equal(s.store.offset, '42');
});

test('attachment and voice logs carry no base64, caption, filename, transcript, or sender', async () => {
  const lines = [];
  const s = setup([
    attachment('document', 'application/pdf', { filename: FILENAME, caption: CAPTION }),
    attachment('audio', 'audio/ogg'),
  ], {
    mediaInlineMaxBytes: BYTES.length,
    log: createLogger({ write: (line) => lines.push(line) }),
    transcriber: { enabled: true, transcribe: async () => TRANSCRIPT },
  });
  await s.listener.pollOnce();
  const [document, voice] = s.payloads();
  assert.equal(document.media.data_base64, BYTES.toString('base64'));
  assert.equal(document.media.filename, FILENAME);
  assert.equal(document.text, CAPTION);
  assert.equal(voice.transcript, TRANSCRIPT);
  assert.match(lines.join('\n'), /wamid.DOCUMENT/);
  for (const privateValue of [BYTES.toString('base64'), CAPTION, FILENAME, TRANSCRIPT, USER, TOKEN, SECRET]) {
    assert.ok(!lines.join('\n').includes(privateValue));
  }
});

test('media credentials use only the configured API origin and the exact CDN origin', async () => {
  const apiBase = 'https://BRIDGE.example.test:8443/agent/v1/';
  const metadataUrl = 'https://bridge.example.test:8443/agent/v1/media/fake-id';
  const allowed = [
    ['https://BRIDGE.example.test:8443/content', 'https://bridge.example.test:8443/content'],
    ['https://LOOKASIDE.FBSBX.COM:443/content', 'https://lookaside.fbsbx.com/content'],
    ['https://%6cookaside.fbsbx.com/content', 'https://lookaside.fbsbx.com/content'],
  ];
  const forbidden = [
    'https://lookaside.fbsbx.com:444/content', 'https://api.whatsapp.com/content',
    'https://bridge.example.test/content', 'https://bridge.example.test:9443/content',
    'http://lookaside.fbsbx.com/content', 'https://fake@lookaside.fbsbx.com/content',
    'https://@lookaside.fbsbx.com/content', 'https://lookaside.fbsbx.com./content',
    'https://lookaside.fbsbx.com.foreign.test/content', 'https://foreign.example.test/content',
    'https://[::1]:8443/content', '//lookaside.fbsbx.com/content',
  ];
  for (const [url, normalized] of [...forbidden.map((url) => [url, null]), ...allowed]) {
    const fetch = mockFetch([
      [(u) => u === metadataUrl, () => json(200, { url })],
      [() => true, () => new Response(BYTES)],
    ]);
    const wa = createWhatsAppClient({ token: TOKEN, apiBase, fetch });
    if (normalized) assert.deepEqual((await wa.downloadMedia('fake-id')).bytes, BYTES, url);
    else await assert.rejects(wa.downloadMedia('fake-id'), /media download failed/, url);
    assert.deepEqual(fetch.calls.map((call) => [call.url, call.headers.authorization]),
      [metadataUrl, ...(normalized ? [normalized] : [])].map((u) => [u, `Bearer ${TOKEN}`]), url);
  }
});

test('metadata stays on the normalized configured API origin and refuses insecure or userinfo bases', async () => {
  const unexpectedFetch = mockFetch([]);
  for (const apiBase of ['https://fake:pass@bridge.example.test/agent/v1', 'https://@bridge.example.test/agent/v1',
    'http://bridge.example.test/agent/v1', '//bridge.example.test/agent/v1']) {
    assert.throws(() => createWhatsAppClient({ token: TOKEN, apiBase, fetch: unexpectedFetch }), /invalid WhatsApp API base/);
  }
  assert.deepEqual(unexpectedFetch.calls, []);
  const ipv6Origin = 'https://[::1]:8443';
  for (const [apiBase, origin] of [
    ['https://%62RIDGE.example.test:443/agent/v1/', 'https://bridge.example.test'],
    [`${ipv6Origin}/agent/v1`, ipv6Origin],
  ]) {
    const fetch = mockFetch([
      [(u) => u === `${origin}/agent/v1/media/fake-id`, () => json(200, { url: `${origin}/content` })],
      [(u) => u === `${origin}/content`, () => new Response(BYTES)],
    ]);
    const wa = createWhatsAppClient({ token: TOKEN, apiBase, fetch });
    assert.deepEqual((await wa.downloadMedia('fake-id')).bytes, BYTES);
    assert.ok(fetch.calls.every((call) => call.headers.authorization === `Bearer ${TOKEN}`));
  }
});

test('media lookup encodes the ID under its route, ignores message URLs, and omits unsafe IDs from logs', async () => {
  const unsafeId = 'unsafe/id?source#value';
  const longId = 'a'.repeat(129);
  const externalUrl = 'https://foreign.example.test/fake-content';
  const image = attachment('image', 'image/png', { id: unsafeId, url: externalUrl });
  image.media_url = externalUrl;
  const s = setup([image, attachment('document', 'application/pdf', { id: longId })]);
  await s.listener.pollOnce();
  assert.deepEqual(s.fetch.calls.filter((call) => call.method === 'GET' && !isUpdates(call.url)).map((call) => call.url), [
    `${API}/media/${encodeURIComponent(unsafeId)}`, `${CONTENT}${encodeURIComponent(unsafeId)}`,
    `${API}/media/${longId}`, `${CONTENT}${longId}`,
  ]);
  assert.deepEqual(s.payloads().map(({ media }) => media.media_id), [unsafeId, longId]);
  assert.doesNotMatch(s.log.lines.join('\n'), /unsafe\/id|a{129}/);

  const fetch = mockFetch([]);
  const wa = createWhatsAppClient({ token: TOKEN, apiBase: API, fetch });
  await assert.rejects(wa.downloadMedia('..'), /media download failed/);
  assert.deepEqual(fetch.calls, []);
});

test('a metadata 503 followed by a content 503 recovers within the same download budget', async () => {
  const s = setup([attachment('image', 'image/png')], { mediaInlineMaxBytes: BYTES.length, routes: [
    [(url) => url === `${API}/media/fake-image`, (url, call, count) => count === 1
      ? json(503) : json(200, { url: CONTENT + 'fake-image' })],
    [(url) => url === `${CONTENT}fake-image`, (url, call, count) =>
      count === 1 ? json(503) : new Response(BYTES)],
  ] });
  await s.listener.pollOnce();
  assert.deepEqual(s.clock.sleeps, [1000, 2000]);
  assert.equal(s.fetch.calls.filter((call) => call.url === `${API}/media/fake-image`).length, 3);
  assert.equal(s.payloads()[0].media.data_base64, BYTES.toString('base64'));
  assert.equal(s.store.offset, '42');
});

test('four media 503 responses forward download_failed and the queue advances', async () => {
  const s = setup([attachment('image', 'image/png'), textMsg('wamid.NEXT', 'after failure')], { routes: [
    [(url) => url === `${CONTENT}fake-image`, () => json(503)],
  ] });
  await s.listener.pollOnce();
  assert.equal(s.fetch.calls.filter((call) => call.url === `${CONTENT}fake-image`).length, 4);
  assert.deepEqual(s.clock.sleeps, [1000, 2000, 4000]);
  assert.deepEqual(s.payloads().map(({ update_id }) => update_id), ['wamid.IMAGE', 'wamid.NEXT']);
  assert.equal(s.payloads()[0].media.omitted_reason, 'download_failed');
  assert.equal(s.store.offset, '42');
});

test('media Retry-After honors both hops and skips a retry that would cross the shared budget', async () => {
  const start = fakeClock().t;
  const retryDate = new Date(start + 110_000).toUTCString();
  const s = setup([attachment('image', 'image/png'), textMsg('wamid.NEXT', 'after budget')], { routes: [
    [(url) => url === `${API}/media/fake-image`, (url, call, count) => count === 1
      ? json(429, {}, { 'Retry-After': retryDate }) : json(200, { url: CONTENT + 'fake-image' })],
    [(url) => url === `${CONTENT}fake-image`, (url, call, count) => json(503, {}, {
      'Retry-After': count === 1 ? '0' : '999999',
    })],
  ] });
  await s.listener.pollOnce();
  assert.deepEqual(s.clock.sleeps, [110_000, 1000]);
  assert.equal(s.fetch.calls.filter((call) => call.url === `${CONTENT}fake-image`).length, 2);
  assert.equal(s.payloads()[0].media.omitted_reason, 'download_failed');
  assert.equal(s.store.offset, '42');
});

test('stopping during a media retry leaves the batch pending', async () => {
  const s = setup([attachment('image', 'image/png')], {
    routes: [[(url) => url === `${CONTENT}fake-image`, () => json(503)]],
    sleep: async () => s.listener.stop(),
  });
  await s.listener.pollOnce();
  assert.equal(s.fetch.calls.filter((call) => call.url === `${CONTENT}fake-image`).length, 1);
  assert.deepEqual(s.payloads(), []);
  assert.equal(s.store.offset, null);
});

test('media hop errors scrub transport causes, HTTP bodies, and malformed JSON', async () => {
  const canary = 'fake-private-canary';
  const transportError = new TypeError(`network error at https://${canary}.test/`, { cause: new Error(canary) });
  for (const [metadata, content, status] of [
    [() => { throw transportError; }, null, 0],
    [() => json(403, { error: { code: canary } }), null, 403],
    [() => new Response(`"${canary}" :`), null, 200],
    [() => json(200, { url: CONTENT + 'fake' }), () => { throw transportError; }, 0],
  ]) {
    const fetch = mockFetch([[(u) => u.startsWith(API), metadata], [(u) => u.startsWith(CONTENT), content]]);
    const wa = createWhatsAppClient({ token: TOKEN, apiBase: API, fetch });
    await assert.rejects(wa.downloadMedia('fake-id'), (err) => {
      assert.equal(err.status, status);
      assert.equal(err.message, 'media download failed');
      assert.doesNotMatch(inspect(err), new RegExp(canary));
      return true;
    });
  }
});

test('media metadata cancels HTTP error bodies and bounds successful response bodies', async () => {
  for (const status of [403, 200]) {
    let reads = 0;
    let canceled = false;
    const fetch = mockFetch([[(u) => u.startsWith(API), () => new Response(new ReadableStream({
      pull(controller) {
        reads++;
        controller.enqueue(new Uint8Array(64 * 1024 + 1).fill(0x20));
        // A second pull closes the fake so a reader with no bound can finish.
        if (reads === 2) controller.close();
      },
      cancel() { canceled = true; },
    }, { highWaterMark: 0 }), { status })]]);
    const wa = createWhatsAppClient({ token: TOKEN, apiBase: API, fetch });
    await assert.rejects(wa.downloadMedia('fake-id'), /media download failed/);
    assert.equal(reads, status === 200 ? 1 : 0);
    assert.ok(canceled);
  }
});

function shortMediaTimeout() {
  const timeout = new AbortController();
  setTimeout(() => timeout.abort(new DOMException('test deadline', 'TimeoutError')), 10);
  return timeout.signal;
}

function stallHeaders(signal, upstreamText = 'mock request aborted') {
  return new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(new Error(upstreamText)), { once: true });
  });
}

for (const hop of ['metadata', 'binary']) {
  test(`media timeout aborts ${hop} fetch waiting for headers`, { timeout: 1000 }, async () => {
    for (const signal of [undefined, new AbortController().signal]) {
      let stalledSignal;
      const stalled = (url, call, count, { signal: requestSignal }) => {
        stalledSignal = requestSignal;
        return stallHeaders(requestSignal);
      };
      const fetch = mockFetch([
        [(url) => url.startsWith(API), hop === 'metadata' ? stalled : () => json(200, { url: CONTENT + 'fake' })],
        [(url) => url.startsWith(CONTENT), stalled],
      ]);
      const wa = createWhatsAppClient({ token: TOKEN, apiBase: API, fetch, timeoutSignal: shortMediaTimeout });
      await assert.rejects(wa.downloadMedia('fake-id', { signal }), {
        constructor: MediaDownloadError, retryable: true, status: 0,
      });
      assert.equal(stalledSignal.aborted, true);
      if (signal) assert.equal(signal.aborted, false);
      assert.equal(fetch.calls.length, hop === 'metadata' ? 1 : 2);
    }
  });

  test(`poller advances after the media timeout waiting for ${hop} headers`, { timeout: 1000 }, async () => {
    const url = hop === 'metadata' ? API + '/media/fake-image' : CONTENT + 'fake-image';
    const s = setup([attachment('image', 'image/png'), textMsg('wamid.NEXT', 'after timeout')], {
      routes: [[(u) => u === url, (u, call, count, { signal }) => stallHeaders(signal)]],
      timeoutSignal: shortMediaTimeout,
    });
    await s.listener.pollOnce();
    assert.equal(s.fetch.calls.filter((call) => call.url === url).length, 4);
    assert.deepEqual(s.clock.sleeps, [1000, 2000, 4000]);
    assert.deepEqual(s.payloads().map(({ update_id }) => update_id), ['wamid.IMAGE', 'wamid.NEXT']);
    assert.equal(s.payloads()[0].media.omitted_reason, 'download_failed');
    assert.equal(s.store.offset, '42');
  });

  test(`the 30-second media attempt cancels a stalled ${hop} body`, { timeout: 1000 }, async () => {
    const timeout = new AbortController();
    let responseController;
    let canceled = false;
    let started;
    const reading = new Promise((resolve) => { started = resolve; });
    const requests = [];
    const stalled = () => new Response(new ReadableStream({
      start(controller) { responseController = controller; },
      pull() { started(); return new Promise(() => {}); },
      cancel() { canceled = true; },
    }, { highWaterMark: 0 }));
    const fetch = mockFetch([
      [(u) => u.startsWith(API), (u, call, count, { signal }) => {
        requests.push(signal);
        return hop === 'metadata' ? stalled() : json(200, { url: CONTENT + 'fake' });
      }],
      [(u) => u.startsWith(CONTENT), (u, call, count, { signal }) => {
        requests.push(signal);
        return stalled();
      }],
    ]);
    const delays = [];
    const wa = createWhatsAppClient({ token: TOKEN, apiBase: API, fetch, timeoutSignal: (ms) => {
      delays.push(ms);
      return timeout.signal;
    } });
    const download = wa.downloadMedia('fake-id').catch((err) => err);
    await reading;
    timeout.abort();
    const result = await Promise.race([download, setImmediate()]);
    if (!canceled) responseController.close();
    assert.deepEqual(delays, [30_000]);
    assert.ok(requests.every((signal) => signal.aborted && signal === requests[0]));
    assert.ok(canceled);
    assert.ok(result instanceof MediaDownloadError);
    assert.equal(result.retryable, true);
    assert.equal(result.status, 0);
    assert.equal(result.timedOut, true);
  });
}

test('both media requests share a timeout-bearing signal alongside the caller signal', async () => {
  const caller = new AbortController();
  const timeout = new AbortController();
  const requests = [];
  const capture = (response) => (url, call, count, { signal }) => {
    requests.push(signal);
    return response;
  };
  const fetch = mockFetch([
    [(url) => url.startsWith(API), capture(json(200, { url: CONTENT + 'fake' }))],
    [(url) => url.startsWith(CONTENT), capture(new Response(BYTES))],
  ]);
  const wa = createWhatsAppClient({ token: TOKEN, apiBase: API, fetch, timeoutSignal: () => timeout.signal });
  await wa.downloadMedia('fake-id', { signal: caller.signal });

  assert.equal(requests.length, 2);
  for (const signal of requests) {
    assert.ok(signal instanceof AbortSignal);
    assert.notEqual(signal, caller.signal);
    assert.equal(signal, requests[0]);
    assert.equal(signal.aborted, false);
  }
  timeout.abort();
  assert.ok(requests.every((signal) => signal.aborted));
  assert.equal(caller.signal.aborted, false);
});

test('media honors caller shutdown and classifies a caller deadline as a timeout', async () => {
  for (const reason of [new DOMException('shutdown', 'AbortError'), new DOMException('budget', 'TimeoutError')]) {
    const caller = new AbortController();
    const attempt = new AbortController();
    let requestSignal;
    const fetch = mockFetch([[(url) => url.startsWith(API), (url, call, count, { signal }) => {
      requestSignal = signal;
      const stalled = stallHeaders(signal);
      caller.abort(reason);
      return stalled;
    }]]);
    const wa = createWhatsAppClient({ token: TOKEN, apiBase: API, fetch, timeoutSignal: () => attempt.signal });
    await assert.rejects(wa.downloadMedia('fake-id', { signal: caller.signal }), {
      constructor: MediaDownloadError, retryable: true, status: 0, timedOut: reason.name === 'TimeoutError',
    });
    assert.equal(requestSignal.reason, reason);
    assert.equal(attempt.signal.aborted, false);
  }
});

test('the media attempt uses the configured value for its timeout', async () => {
  const delays = [];
  const fetch = mockFetch([
    [(url) => url.startsWith(API), () => json(200, { url: CONTENT + 'fake' })],
    [(url) => url.startsWith(CONTENT), () => new Response(BYTES)],
  ]);
  const wa = createWhatsAppClient({
    token: TOKEN, apiBase: API, fetch, mediaTimeoutMs: 2500,
    timeoutSignal: (ms) => {
      delays.push(ms);
      return new AbortController().signal;
    },
  });
  await wa.downloadMedia('fake-id');
  assert.deepEqual(delays, [2500]);
});

test('a media timeout warning distinguishes it from transport errors and scrubs request details', { timeout: 1000 }, async () => {
  const contentUrl = CONTENT + 'fake-image';
  const upstreamText = 'private mock upstream response';
  const lines = [];
  const log = createLogger({ write: (line) => lines.push(line) });
  const s = setup([attachment('image', 'image/png'), attachment('document', 'application/pdf')], {
    log, timeoutSignal: shortMediaTimeout, routes: [
      [(url) => url === contentUrl, (url, call, count, { signal }) => stallHeaders(signal, upstreamText)],
      [(url) => url === CONTENT + 'fake-document', () => { throw new Error(upstreamText); }],
    ],
  });
  await s.listener.pollOnce();

  assert.ok([API, contentUrl, TOKEN, upstreamText].every((value) => !lines.some((line) => line.includes(value))));
  const warnings = lines.map((line) => JSON.parse(line)).filter(({ event }) => event === 'media_download_failed');
  assert.deepEqual(warnings.map(({ level, status, timed_out }) => [level, status, timed_out]), [
    ['warn', 0, true], ['warn', 0, undefined],
  ]);
});

test('the streaming cap drops chunks despite a misleading content-length', () => {
  const script = `
    import assert from 'node:assert/strict';
    import { createHash } from 'node:crypto';
    import { setImmediate } from 'node:timers/promises';
    import { createWhatsAppClient } from './src/whatsapp.js';

    for (const headers of [{ 'Content-Length': '1' }, {}]) {
      let firstChunk;
      let retained;
      let reads = 0;
      const body = new ReadableStream({
        async pull(controller) {
          if (reads === 3) {
            // Each turn allows the current read and temporary references to finish.
            await setImmediate();
            globalThis.gc();
            retained = firstChunk.deref() !== undefined;
            controller.close();
            return;
          }
          const bytes = new Uint8Array(1024).fill(++reads);
          if (reads === 1) firstChunk = new WeakRef(bytes);
          controller.enqueue(bytes);
        },
      }, { highWaterMark: 0 });
      const fetch = async (url) => String(url).includes('/media/')
        ? Response.json({ url: 'https://lookaside.fbsbx.com/fake-content' })
        : new Response(body, { headers });
      const wa = createWhatsAppClient({ token: 'fake-token', fetch });
      const result = await wa.downloadMedia('fake-id', { retainBytes: 1024 });
      assert.equal(retained, false, 'first chunk retained after crossing the cap');
      assert.equal(result.bytes, null);
      assert.equal(result.sizeBytes, 3072);
      const actual = Buffer.concat([Buffer.alloc(1024, 1), Buffer.alloc(1024, 2), Buffer.alloc(1024, 3)]);
      assert.equal(result.sha256, createHash('sha256').update(actual).digest('hex'));
    }
  `;
  execFileSync(process.execPath, ['--expose-gc', '--input-type=module', '-e', script], {
    cwd: new URL('..', import.meta.url), timeout: 5000, stdio: 'pipe',
  });
});

test('media SHA-256 accepts hex or base64 and rejects mismatched or empty advertised digests', async () => {
  const digest = Buffer.from(HASH, 'hex').toString('base64');
  const inputs = [HASH, digest, '0'.repeat(64), ''];
  const routes = [[(u) => u.startsWith(`${API}/media/`), (u, call, count) => json(200, {
    url: CONTENT + 'fake-image', sha256: inputs[count - 1],
  })]];
  const messages = inputs.map((_, index) => ({ ...attachment('image', 'image/png'), id: `wamid.HASH${index}` }));
  const s = setup([...messages, textMsg('wamid.NEXT', 'after digest mismatch')], {
    mediaInlineMaxBytes: BYTES.length, routes,
  });
  await s.listener.pollOnce();
  assert.deepEqual(s.payloads().slice(0, 4).map(({ media }) => [media.data_base64, media.omitted_reason]), [
    [BYTES.toString('base64'), null], [BYTES.toString('base64'), null], [null, 'download_failed'],
    [null, 'download_failed'],
  ]);
  assert.deepEqual(s.payloads().slice(0, 2).map(({ media }) => media.sha256), [HASH, HASH]);
  assert.equal(s.fetch.calls.filter((call) => call.url === `${CONTENT}fake-image`).length, 4);
  assert.equal(s.payloads().at(-1).update_id, 'wamid.NEXT');
  assert.equal(s.store.offset, '42');
});

for (const [status, type] of [[307, 'default'], [308, 'default'], [0, 'opaqueredirect'], [0, 'error']]) {
  test(`webhook ${status || type} leaves the update pending until the next 2xx`, async () => {
    const updateId = 'wamid.IMAGE';
    const target = new URL('https://redirect.example.test/private-location');
    const redirect = status === 0 ? Response.error() : new Response('private response body', {
      status, headers: { Location: target.href },
    });
    if (type === 'opaqueredirect') Object.defineProperty(redirect, 'type', { value: type });
    const redirectModes = [];
    const pending = [];
    const s = setup([attachment('image', 'image/png')], {
      routes: [[isWebhook, (url, call, count, init) => {
        redirectModes.push(init.redirect);
        return count === 1 ? redirect : new Response(null, { status: 204 });
      }]],
      sleep: async (wait) => {
        const persisted = new StateStore(s.store.dir);
        pending.push({ offset: persisted.offset, delivered: persisted.isKnown(updateId), wait });
      },
    });
    s.store.commit((state) => { state.offset = '41'; });

    await s.listener.pollOnce();

    assert.deepEqual(redirectModes, ['manual', 'manual']);
    assert.deepEqual(pending, [{ offset: '41', delivered: false, wait: 1000 }]);
    assert.equal(s.fetch.calls.filter((call) => new URL(call.url).origin === target.origin).length, 0);
    const [first, retry] = s.payloads();
    assert.equal(first.update_id, updateId);
    assert.deepEqual(retry, first);
    const retries = s.log.lines.map((line) => JSON.parse(line)).filter((line) => line.event === 'webhook_retry');
    assert.deepEqual(retries, [{ level: 'warn', event: 'webhook_retry', status }]);
    assert.doesNotMatch(s.log.lines.join('\n'), /private-location|private response body/);
    const persisted = new StateStore(s.store.dir);
    assert.equal(persisted.isKnown(updateId), true);
    assert.equal(persisted.offset, '42');
  });
}

for (const secondStatus of [204, 413]) {
  test(`webhook 413 resends signed opt-in media without bytes and handles a reduced ${secondStatus}`, async () => {
    const firstId = 'wamid.IMAGE';
    const caption = CAPTION.repeat(500);
    const offsetsDuringDelivery = [];
    const redirectModes = [];
    const s = setup([attachment('image', 'image/png', { caption }), textMsg('wamid.NEXT', 'after 413')], {
      mediaInlineMaxBytes: BYTES.length,
      routes: [[isWebhook, (url, call, count, init) => {
        redirectModes.push(init.redirect);
        offsetsDuringDelivery.push(new StateStore(s.store.dir).offset);
        const status = [413, secondStatus, 204, 204][count - 1];
        return new Response(null, { status, headers: status === 413 ? { 'Retry-After': '4' } : {} });
      }]],
    });
    await s.listener.pollOnce();
    const calls = s.fetch.calls.filter((call) => isWebhook(call.url));
    assert.deepEqual(redirectModes, calls.map(() => 'manual'));
    const [full, reduced, ...rest] = s.payloads();
    assert.equal(full.update_id, firstId);
    assert.equal(full.text, caption);
    assert.equal(full.media.data_base64, BYTES.toString('base64'));
    assert.deepEqual(reduced, {
      ...full, media: { ...full.media, data_base64: null, omitted_reason: 'receiver_too_large' },
    });
    assert.deepEqual(Object.keys(reduced.media), Object.keys(full.media));
    assert.deepEqual(rest.map(({ update_id }) => update_id), secondStatus === 413 ? [firstId, 'wamid.NEXT'] : ['wamid.NEXT']);
    if (secondStatus === 413) assert.deepEqual(rest[0], reduced);
    assert.deepEqual(s.clock.sleeps, secondStatus === 413 ? [4000] : []);
    assert.ok(offsetsDuringDelivery.every((offset) => offset === null));
    for (const { body, headers } of calls) assert.ok(verifySignature(SECRET, body, headers[SIGNATURE_HEADER.toLowerCase()]));
    for (const { body } of calls.slice(0, 2)) {
      assert.match(body, /"transcript_status":"none","text":/);
      assert.ok(body.indexOf('"text":') < body.indexOf('"transcript":'));
      assert.ok(body.indexOf('"transcript":') < body.indexOf('"media":'));
    }
    assert.notEqual(calls[0].headers[SIGNATURE_HEADER.toLowerCase()], calls[1].headers[SIGNATURE_HEADER.toLowerCase()]);
    assert.equal(s.fetch.calls.filter((call) => call.url === `${CONTENT}fake-image`).length, 1);
    assert.equal(new StateStore(s.store.dir).offset, '42');
  });
}
