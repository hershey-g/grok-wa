import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { inspect } from 'node:util';
import { createListener } from '../src/listener.js';
import { createWhatsAppClient } from '../src/whatsapp.js';
import { createTranscriber, OPENAI_TRANSCRIBE_URL } from '../src/transcribe.js';
import { SIGNATURE_HEADER, verifySignature } from '../src/sign.js';
import { StateStore } from '../src/store.js';
import {
  API, WEBHOOK, SECRET, TOKEN, OPENAI_KEY, USER, tmpDir, fakeClock, json, mockFetch, isUpdates, isWebhook,
  updatesBody, textMsg, memLogger, sha256hex,
} from './helpers.js';

const MEDIA_ID = '00000000-0000-4000-8000-000000000001';
const AUDIO = Buffer.from('OggS fake opus voice bytes');
const MEDIA_URL = `https://lookaside.fbsbx.com/agent/v1/media/${MEDIA_ID}/content`;
const FAILED = "voice note, couldn't transcribe";
const SCRIBE_URL = 'https://api.elevenlabs.io/v1/speech-to-text';
const ELEVENLABS_KEY = 'fake-elevenlabs-DO_NOT_LOG';
const isScribe = (url) => url.split('?')[0] === SCRIBE_URL;

function voiceMsg(id, extra = {}) {
  return { from: USER, id, timestamp: '1796749200', type: 'audio', audio: { id: MEDIA_ID, mime_type: 'audio/ogg', sha256: 'x', voice: true, ...extra } };
}

function setup(routes, { mediaUrl = MEDIA_URL, apiKey = OPENAI_KEY, prompt, mediaInlineMaxBytes, transcriberOpts } = {}) {
  const fetch = mockFetch([
    ...routes, // test-specific routes take precedence
    [(u) => u === `${API}/media/${MEDIA_ID}`, () => json(200, {
      url: mediaUrl, mime_type: 'audio/ogg', sha256: sha256hex(AUDIO), file_size: AUDIO.length, id: MEDIA_ID, messaging_product: 'whatsapp',
    })],
    [(u) => u === MEDIA_URL, () => new Response(AUDIO, { status: 200, headers: { 'Content-Type': 'audio/ogg' } })],
    [(u) => u === OPENAI_TRANSCRIBE_URL, () => json(200, { text: 'TRANSCRIPT-TEXT please call me back' })],
    [isWebhook, () => new Response('ok', { status: 200 })],
  ]);
  const clock = fakeClock();
  const store = new StateStore(tmpDir());
  store.commit((s) => { s.startedAt = 1; });
  const log = memLogger();
  const wa = createWhatsAppClient({ token: TOKEN, apiBase: API, fetch });
  const transcriber = createTranscriber({ apiKey, model: 'gpt-4o-transcribe', fetch, prompt, now: clock.now, ...transcriberOpts });
  const listener = createListener({
    wa, store, log, fetch, transcriber, now: clock.now, sleep: clock.sleep,
    webhookUrl: WEBHOOK, webhookSecret: SECRET, allowedSenders: [USER], backoffOpts: { jitter: 0 }, mediaInlineMaxBytes,
  });
  return { fetch, listener, log, store, clock };
}

test('voice note: media fetched via GET /media/<id> + url, transcribed with OpenAI, forwarded as kind voice', async () => {
  const s = setup([[isUpdates, () => updatesBody([voiceMsg('wamid.V1')], 5)]]);
  await s.listener.pollOnce();

  const meta = s.fetch.calls.find((c) => c.url === `${API}/media/${MEDIA_ID}`);
  assert.equal(meta.headers.authorization, `Bearer ${TOKEN}`);
  const bin = s.fetch.calls.find((c) => c.url === MEDIA_URL);
  assert.equal(bin.headers.authorization, `Bearer ${TOKEN}`, 'media url fetched with the API token');

  const oa = s.fetch.calls.find((c) => c.url === OPENAI_TRANSCRIBE_URL);
  assert.equal(oa.method, 'POST');
  assert.equal(oa.headers.authorization, `Bearer ${OPENAI_KEY}`);
  assert.equal(oa.body.model, 'gpt-4o-transcribe');
  assert.equal(oa.body.file.type, 'audio/ogg');
  assert.ok(oa.body.file.name.endsWith('.ogg'));
  assert.deepEqual(oa.body.file.bytes, AUDIO);

  const hook = s.fetch.calls.find((c) => isWebhook(c.url));
  const p = JSON.parse(hook.body);
  assert.equal(p.kind, 'voice');
  assert.equal(p.transcript, 'TRANSCRIPT-TEXT please call me back');
  assert.equal(p.transcript_status, 'ok');
  assert.ok(!Object.hasOwn(p, 'transcript_provider'));
  assert.ok(!Object.hasOwn(p, 'transcript_fallback_reason'));
  assert.ok(!s.fetch.calls.some((c) => isScribe(c.url)));
  assert.equal(p.text, '');
  assert.equal(p.update_id, 'wamid.V1');
  assert.equal(s.store.offset, '5');

  const logs = s.log.lines.join('\n');
  assert.ok(!logs.includes('TRANSCRIPT-TEXT'), 'transcript never logged');
  assert.ok(!logs.includes(OPENAI_KEY) && !logs.includes(TOKEN));
});

test('OpenAI requests reject redirects and send the transcription key only to the OpenAI origin', async () => {
  const target = new URL('https://redirect.example.test/transcription');
  const redirectModes = [];
  const s = setup([
    [isUpdates, () => updatesBody([voiceMsg('wamid.REDIRECT')], 6)],
    [(url) => url === OPENAI_TRANSCRIBE_URL, (url, call, count, init) => {
      redirectModes.push(init.redirect);
      if (init.redirect === 'error') throw new TypeError('redirect rejected');
      return new Response(null, { status: 307, headers: { Location: target.href } });
    }],
  ]);

  await s.listener.pollOnce();

  assert.deepEqual(redirectModes, ['error', 'error', 'error', 'error']);
  const authenticatedCalls = s.fetch.calls.filter((call) => call.headers.authorization === `Bearer ${OPENAI_KEY}`);
  assert.deepEqual(authenticatedCalls.map((call) => new URL(call.url).origin), redirectModes.map(() => 'https://api.openai.com'));
  assert.equal(s.fetch.calls.filter((call) => new URL(call.url).origin === target.origin).length, 0);
  const payload = JSON.parse(s.fetch.calls.find((call) => isWebhook(call.url)).body);
  assert.equal(payload.transcript_status, 'failed');
  assert.equal(s.store.offset, '6');
});

test('forwarded audio without voice:true is transcribed and forwarded with media', async () => {
  const msg = voiceMsg('wamid.V2');
  delete msg.audio.voice;
  msg.context = { forwarded: true };
  const s = setup([[isUpdates, () => updatesBody([msg], 6)]], { mediaInlineMaxBytes: AUDIO.length });
  await s.listener.pollOnce();
  const p = JSON.parse(s.fetch.calls.find((c) => isWebhook(c.url)).body);
  assert.equal(p.kind, 'voice');
  assert.equal(p.transcript, 'TRANSCRIPT-TEXT please call me back');
  assert.equal(p.transcript_status, 'ok');
  assert.deepEqual(p.media, {
    media_id: MEDIA_ID,
    mime_type: 'audio/ogg',
    size_bytes: AUDIO.length,
    filename: 'voice-V2.ogg',
    caption: null,
    sha256: sha256hex(AUDIO),
    omitted_reason: null,
    data_base64: AUDIO.toString('base64'),
  });
  assert.equal(s.fetch.calls.filter((c) => c.url === OPENAI_TRANSCRIBE_URL).length, 1);
  assert.equal(s.store.offset, '6');
});

test('expired media (400) still forwards the voice note, with a failed transcript status', async () => {
  const s = setup([
    [(u) => u === `${API}/media/${MEDIA_ID}`, () => json(400, { error: { code: 100 } })],
    [isUpdates, () => updatesBody([voiceMsg('wamid.V3')], 7)],
  ]);
  await s.listener.pollOnce();
  const p = JSON.parse(s.fetch.calls.find((c) => isWebhook(c.url)).body);
  assert.equal(p.kind, 'voice');
  assert.equal(p.transcript, FAILED);
  assert.equal(p.transcript_status, 'failed');
  assert.equal(p.media.omitted_reason, 'download_failed');
  assert.equal(s.fetch.calls.filter((c) => c.url === OPENAI_TRANSCRIBE_URL).length, 0);
  assert.equal(s.fetch.calls.filter((c) => c.url === `${API}/media/${MEDIA_ID}`).length, 1);
  assert.deepEqual(s.clock.sleeps, []);
  assert.equal(s.store.offset, '7');
});

test('the API token is never sent to a media url on a foreign host', async () => {
  const s = setup([[isUpdates, () => updatesBody([voiceMsg('wamid.V4')], 8)]], { mediaUrl: 'https://evil.example/x' });
  await s.listener.pollOnce();
  assert.ok(!s.fetch.calls.some((c) => c.url.startsWith('https://evil.example')));
  assert.equal(JSON.parse(s.fetch.calls.find((c) => isWebhook(c.url)).body).media.omitted_reason, 'download_failed');
});

test('voice note from an unlisted sender: no media download, no transcription, no webhook; offset advances', async () => {
  const msg = { ...voiceMsg('wamid.V5'), from: 'user:example-stranger' };
  const s = setup([[isUpdates, () => updatesBody([msg], 9)]]);
  await s.listener.pollOnce();
  assert.deepEqual(s.fetch.calls.filter((c) => !isUpdates(c.url)), [], 'only the poll itself hit the network');
  assert.equal(s.store.offset, '9');
  assert.ok(!s.log.lines.join('\n').includes('example-stranger'));
});

test('transcription is retried 4 times, then the voice note and its bytes are forwarded with failed status', async () => {
  const s = setup([
    [(u) => u === OPENAI_TRANSCRIBE_URL, () => json(500, { error: { message: 'OPENAI-ERROR-BODY' } })],
    [isUpdates, () => updatesBody([voiceMsg('wamid.V6')], 10)],
  ], { mediaInlineMaxBytes: AUDIO.length });
  await s.listener.pollOnce();
  assert.equal(s.fetch.calls.filter((c) => c.url === OPENAI_TRANSCRIBE_URL).length, 4);
  assert.equal(s.fetch.calls.filter((c) => c.url === `${API}/media/${MEDIA_ID}`).length, 1);
  const hooks = s.fetch.calls.filter((c) => isWebhook(c.url));
  assert.equal(hooks.length, 1);
  const p = JSON.parse(hooks[0].body);
  assert.equal(p.kind, 'voice');
  assert.equal(p.transcript, FAILED);
  assert.equal(p.transcript_status, 'failed');
  assert.equal(p.media.data_base64, AUDIO.toString('base64'));
  assert.equal(s.store.offset, '10');
  const fails = s.log.lines.map((l) => JSON.parse(l)).filter((r) => r.event === 'transcription_failed');
  assert.deepEqual(fails.map((r) => r.attempt), [1, 2, 3, 4]);
  assert.ok(fails.every((r) => r.status === 500), 'HTTP status only');
  assert.ok(!s.log.lines.join('\n').includes('OPENAI-ERROR-BODY'));
});

test('transcription transport failures log neither exception names nor messages', async () => {
  const s = setup([
    [isUpdates, () => updatesBody([voiceMsg('wamid.V7')], 11)],
    [(u) => u === OPENAI_TRANSCRIBE_URL, () => {
      const error = new TypeError('MESSAGE-SHOULD-NOT-APPEAR', { cause: new Error('CAUSE-SHOULD-NOT-APPEAR') });
      error.name = 'NAME-SHOULD-NOT-APPEAR';
      throw error;
    }],
  ]);
  await s.listener.pollOnce();
  const fails = s.log.lines.map((l) => JSON.parse(l)).filter((r) => r.event === 'transcription_failed');
  assert.equal(fails.length, 4);
  assert.ok(fails.every((r) => r.status === 0));
  assert.doesNotMatch(s.log.lines.join('\n'), /SHOULD-NOT-APPEAR/);
  assert.equal(JSON.parse(s.fetch.calls.find((c) => isWebhook(c.url)).body).transcript, FAILED);
});

test('voice without an OpenAI key still forwards its bytes with a failed transcript status', async () => {
  const s = setup([[isUpdates, () => updatesBody([voiceMsg('wamid.V8')], 12)]], {
    apiKey: '', mediaInlineMaxBytes: AUDIO.length,
  });
  await s.listener.pollOnce();
  assert.ok(!s.fetch.calls.some((c) => c.url === OPENAI_TRANSCRIBE_URL));
  const p = JSON.parse(s.fetch.calls.find((c) => isWebhook(c.url)).body);
  assert.equal(p.transcript, FAILED);
  assert.equal(p.transcript_status, 'failed');
  assert.equal(p.media.data_base64, AUDIO.toString('base64'));
  assert.equal(s.store.offset, '12');
});

test('OpenAI multipart sends the default Hasidic Yiddish and English prompt', async () => {
  const s = setup([[isUpdates, () => updatesBody([voiceMsg('wamid.V9')], 13)]]);
  await s.listener.pollOnce();
  const { prompt } = s.fetch.calls.find((c) => c.url === OPENAI_TRANSCRIBE_URL).body;
  assert.match(prompt, /Hasidic Yiddish and English.*mid-sentence/i);
  assert.match(prompt, /Yiddish in Hebrew script and English in Latin script.*do not translate/i);
});

test('audio above the inline cap still reaches OpenAI and is forwarded without bytes', async () => {
  const s = setup([[isUpdates, () => updatesBody([voiceMsg('wamid.V10')], 14)]], { mediaInlineMaxBytes: AUDIO.length - 1 });
  await s.listener.pollOnce();
  const { body } = s.fetch.calls.find((c) => c.url === OPENAI_TRANSCRIBE_URL);
  assert.deepEqual(body.file.bytes, AUDIO);
  const p = JSON.parse(s.fetch.calls.find((c) => isWebhook(c.url)).body);
  assert.equal(p.transcript_status, 'ok');
  assert.equal(p.media.data_base64, null);
  assert.equal(p.media.omitted_reason, 'too_large');
  assert.equal(p.media.sha256, sha256hex(AUDIO));
  assert.equal(s.store.offset, '14');
});

function adtsFrame(frame) {
  const size = frame.length + 7;
  const header = Buffer.from([0xff, 0xf1, 0x50, 0x80 | (size >> 11), (size >> 3) & 0xff, ((size & 7) << 5) | 0x1f, 0xfc]);
  return Buffer.concat([header, frame]);
}

function amrFrame(type, length) {
  const frame = Buffer.alloc(length, 0xaa);
  frame[0] = (type << 3) | 4;
  return frame;
}

const AAC_FRAMES = [Buffer.from([0x21, 0x10, 0x99, 0x87]), Buffer.from([0x24, 0x18, 0x29, 0x40, 0x51])];
const AMR_NB_FRAMES = [amrFrame(0, 13), amrFrame(1, 14)];
const AMR_WB_FRAMES = [amrFrame(0, 18), amrFrame(1, 24)];
const AUDIO_FIXTURES = [
  { mime: 'audio/aac', codec: 'mp4a', rate: 44_100, duration: 1024, frames: AAC_FRAMES,
    source: Buffer.concat(AAC_FRAMES.map(adtsFrame)) },
  { mime: 'audio/amr', codec: 'samr', rate: 8000, duration: 160, frames: AMR_NB_FRAMES,
    source: Buffer.concat([Buffer.from('#!AMR\n'), ...AMR_NB_FRAMES]) },
  { mime: 'audio/amr-wb', codec: 'sawb', rate: 16_000, duration: 320, frames: AMR_WB_FRAMES,
    source: Buffer.concat([Buffer.from('#!AMR-WB\n'), ...AMR_WB_FRAMES]) },
];

function boxData(bytes, type) {
  const index = bytes.indexOf(type);
  assert.ok(index >= 4, `missing ${type} box`);
  const size = bytes.readUInt32BE(index - 4);
  return bytes.subarray(index + 4, index - 4 + size);
}

function audioRoutes(mime, source, messages) {
  return [
    [(u) => u === `${API}/media/${MEDIA_ID}`, () => json(200, {
      url: MEDIA_URL, mime_type: mime, sha256: sha256hex(source),
    })],
    [(u) => u === MEDIA_URL, () => new Response(source)],
    [isUpdates, () => updatesBody(messages, 15)],
  ];
}

const AUDIO_CANARY = 'SYNTHETIC-AUDIO-CANARY';
const SCRIBE_TEXT = 'SCRIBE-TEXT דאָס איז אַ פּראָבע';
const SHORT_TEXT = '  א!\t\n ב.  ';

function oggOpus(seconds) {
  function page(flags, sequence, granule, packet) {
    const header = Buffer.alloc(28);
    header.write('OggS');
    header[5] = flags;
    header.writeBigUInt64LE(BigInt(granule), 6);
    header.writeUInt32LE(1, 14);
    header.writeUInt32LE(sequence, 18);
    header[26] = 1;
    header[27] = packet.length;
    return Buffer.concat([header, packet]);
  }
  const head = Buffer.alloc(19);
  head.write('OpusHead');
  head[8] = 1;
  head[9] = 1;
  head.writeUInt16LE(312, 10);
  return Buffer.concat([page(2, 0, 0, head), page(4, 1, seconds * 48_000 + 312, Buffer.from(AUDIO_CANARY))]);
}

function mp4WithDuration(seconds) {
  function box(type, contents) {
    const header = Buffer.alloc(8);
    header.writeUInt32BE(header.length + contents.length);
    header.write(type, 4);
    return Buffer.concat([header, contents]);
  }
  const movieHeader = Buffer.alloc(20);
  movieHeader.writeUInt32BE(1000, 12);
  movieHeader.writeUInt32BE(seconds * 1000, 16);
  return Buffer.concat([box('ftyp', Buffer.from('isom')), box('moov', box('mvhd', movieHeader))]);
}

function setupFallback({
  source = oggOpus(1), mime = 'audio/ogg', openai = () => json(200, { text: SHORT_TEXT }),
  scribe = () => json(200, { text: SCRIBE_TEXT }), apiKey = OPENAI_KEY, transcriberOpts = {},
} = {}) {
  return setup([
    [(u) => u === (transcriberOpts.url ?? OPENAI_TRANSCRIBE_URL), openai],
    [isScribe, scribe],
    ...audioRoutes(mime, source, [voiceMsg('wamid.FALLBACK', { mime_type: mime })]),
  ], { apiKey, transcriberOpts: { elevenLabsApiKey: ELEVENLABS_KEY, ...transcriberOpts } });
}

function fallbackOutcome(s) {
  const { transcript, transcript_status, transcript_provider, transcript_fallback_reason } =
    JSON.parse(s.fetch.calls.find((c) => isWebhook(c.url)).body);
  return [transcript, transcript_status, transcript_provider, transcript_fallback_reason];
}

test('short normalized Ogg transcript uses Scribe and writes the signed fields and safe diagnostics', async () => {
  const source = oggOpus(1);
  const s = setupFallback({ source });
  await s.listener.pollOnce();
  assert.deepEqual(fallbackOutcome(s), [SCRIBE_TEXT, 'ok', 'elevenlabs', 'too_short']);
  const calls = s.fetch.calls.filter((c) => isScribe(c.url));
  assert.deepEqual(calls, [{
    url: SCRIBE_URL, method: 'POST', headers: { 'xi-api-key': ELEVENLABS_KEY },
    body: { model_id: 'scribe_v3', language_code: 'yid', file: { name: 'voice.ogg', type: 'audio/ogg', bytes: source } },
  }]);
  const hook = s.fetch.calls.find((c) => isWebhook(c.url));
  assert.match(hook.body, /"transcript_status":"ok","transcript_provider":"elevenlabs","transcript_fallback_reason":"too_short","text":/);
  assert.ok(verifySignature(SECRET, hook.body, hook.headers[SIGNATURE_HEADER.toLowerCase()]));
  const logs = s.log.lines.map((line) => JSON.parse(line));
  assert.deepEqual(logs.find((line) => line.event === 'transcribed'), {
    level: 'info', event: 'transcribed', provider: 'elevenlabs', reason: 'too_short', chars_per_sec: 3, latency_ms: 0,
  });
  for (const secret of [SCRIBE_TEXT, OPENAI_KEY, ELEVENLABS_KEY, AUDIO_CANARY, source.toString('base64')]) {
    assert.ok(!s.log.lines.join('\n').includes(secret));
  }
});

for (const [mime, source] of [
  ['text/plain', Buffer.from('synthetic text attachment')],
  ['video/mp4', mp4WithDuration(1)],
  ['application/octet-stream', Buffer.from('synthetic unknown bytes')],
]) {
  test(`Scribe rejects ${mime} attachments with zero vendor calls`, async () => {
    const s = setupFallback({ mime, source, openai: () => json(400) });
    await s.listener.pollOnce();
    assert.equal(s.fetch.calls.filter((c) => isScribe(c.url)).length, 0, 'Scribe calls');
    assert.equal(s.fetch.calls.filter((c) => c.url === OPENAI_TRANSCRIBE_URL).length, 0, 'OpenAI calls');
    assert.deepEqual(fallbackOutcome(s), [FAILED, 'failed', null, 'openai_failed']);
  });
}

test('OpenAI remains selected at the exact rate threshold and above it', async () => {
  for (const text of [' f!i ve  ', 'a transcript long enough']) {
    const s = setupFallback({ openai: () => json(200, { text }) });
    await s.listener.pollOnce();
    assert.deepEqual(fallbackOutcome(s), [text, 'ok', 'openai', null]);
    assert.ok(!s.fetch.calls.some((c) => isScribe(c.url)));
  }
});

test('known-duration audio stays on OpenAI with both Scribe fields omitted when the key is unset or blank', async () => {
  for (const elevenLabsApiKey of [undefined, '', ' \t ']) {
    const s = setupFallback({ transcriberOpts: { elevenLabsApiKey } });
    await s.listener.pollOnce();
    assert.deepEqual(fallbackOutcome(s), [SHORT_TEXT, 'ok', undefined, undefined]);
    assert.ok(!s.fetch.calls.some((c) => isScribe(c.url)));
  }
});

test('with an ElevenLabs key the signed text payload includes both Scribe fields', async () => {
  const s = setup([[isUpdates, () => updatesBody([textMsg('wamid.TEXT', 'synthetic text')], 15)]], {
    transcriberOpts: { elevenLabsApiKey: ELEVENLABS_KEY },
  });
  await s.listener.pollOnce();
  const hook = s.fetch.calls.find((c) => isWebhook(c.url));
  assert.deepEqual(fallbackOutcome(s), ['', 'none', null, null]);
  assert.ok(verifySignature(SECRET, hook.body, hook.headers[SIGNATURE_HEADER.toLowerCase()]));
});

test('unknown duration and a zero threshold both skip the length check', async () => {
  for (const options of [{ source: AUDIO }, { transcriberOpts: { minCharsPerSec: 0 } }]) {
    const s = setupFallback(options);
    await s.listener.pollOnce();
    assert.deepEqual(fallbackOutcome(s), [SHORT_TEXT, 'ok', 'openai', null]);
    assert.ok(!s.fetch.calls.some((c) => isScribe(c.url)));
  }
});

test('the short-transcript check uses packaged AMR sample timing and MP4 movie timing', async () => {
  const amr = Buffer.concat([Buffer.from('#!AMR\n'), Buffer.alloc(50, 0x7c)]);
  for (const [mime, source] of [['audio/amr', amr], ['audio/mp4', mp4WithDuration(1)]]) {
    const s = setupFallback({ mime, source });
    await s.listener.pollOnce();
    assert.deepEqual(fallbackOutcome(s), [SCRIBE_TEXT, 'ok', 'elevenlabs', 'too_short']);
    assert.deepEqual(s.fetch.calls.find((c) => isScribe(c.url)).body.file.bytes, source);
  }
});

test('terminal OpenAI failure falls back after its retries and Scribe has its own backoff and timeout', async () => {
  const timeouts = [];
  const s = setupFallback({
    openai: () => json(500),
    scribe: (u, call, count) => count === 1 ? json(429) : json(200, { text: SCRIBE_TEXT }),
    transcriberOpts: { timeoutSignal: (ms) => { timeouts.push(ms); return new AbortController().signal; } },
  });
  await s.listener.pollOnce();
  const providers = s.fetch.calls.map((c) => c.url.split('?')[0]).filter((u) => u === OPENAI_TRANSCRIBE_URL || isScribe(u));
  assert.deepEqual(providers, [OPENAI_TRANSCRIBE_URL, OPENAI_TRANSCRIBE_URL, OPENAI_TRANSCRIBE_URL, OPENAI_TRANSCRIBE_URL, SCRIBE_URL, SCRIBE_URL]);
  assert.deepEqual(s.clock.sleeps, [1000, 2000, 4000, 1000]);
  assert.deepEqual(timeouts, [180_000, 180_000]);
  assert.deepEqual(fallbackOutcome(s), [SCRIBE_TEXT, 'ok', 'elevenlabs', 'openai_failed']);
});

test('Scribe can transcribe without an OpenAI key and sends the configured model and language', async () => {
  const s = setupFallback({
    apiKey: '', transcriberOpts: { elevenLabsModel: 'test_scribe', elevenLabsLanguage: 'eng' },
  });
  await s.listener.pollOnce();
  assert.ok(!s.fetch.calls.some((c) => c.url === OPENAI_TRANSCRIBE_URL));
  const { model_id, language_code } = s.fetch.calls.find((c) => isScribe(c.url)).body;
  assert.deepEqual([model_id, language_code], ['test_scribe', 'eng']);
  assert.deepEqual(fallbackOutcome(s), [SCRIBE_TEXT, 'ok', 'elevenlabs', 'no_openai_key']);
});

test('empty or failed Scribe responses preserve the OpenAI text or failed status', async () => {
  const short = setupFallback({ scribe: () => json(200, { text: ' \t ' }) });
  const failed = setupFallback({ openai: () => json(400), scribe: () => json(400) });
  await short.listener.pollOnce();
  await failed.listener.pollOnce();
  assert.deepEqual(fallbackOutcome(short), [SHORT_TEXT, 'ok', 'openai', 'too_short']);
  assert.deepEqual(fallbackOutcome(failed), [FAILED, 'failed', null, 'openai_failed']);
  for (const s of [short, failed]) {
    assert.equal(s.fetch.calls.filter((c) => isScribe(c.url)).length, 1);
    assert.ok(s.log.lines.some((line) => JSON.parse(line).event === 'transcription_fallback_failed'));
    assert.equal(s.store.offset, '15');
  }
});

test('Scribe refuses redirects and xi-api-key is sent only to the pinned ElevenLabs origin', async () => {
  const foreignUrl = 'https://redirect.example.test/speech-to-text';
  const redirectModes = [];
  const s = setupFallback({
    scribe: (url, call, count, { redirect }) => {
      redirectModes.push(redirect);
      if (redirect === 'error') throw new TypeError('redirect rejected');
      return new Response(null, { status: 307, headers: { Location: foreignUrl } });
    },
    transcriberOpts: { url: 'https://openai.example.test/transcribe' },
  });
  await s.listener.pollOnce();
  assert.deepEqual(redirectModes, ['error', 'error', 'error', 'error']);
  const authenticated = s.fetch.calls.filter((c) => Object.hasOwn(c.headers, 'xi-api-key'));
  assert.equal(authenticated.length, 4);
  assert.ok(authenticated.every((c) => new URL(c.url).origin === 'https://api.elevenlabs.io'));
  assert.ok(s.fetch.calls.every((c) => c.url !== foreignUrl));
  assert.deepEqual(fallbackOutcome(s), [SHORT_TEXT, 'ok', 'openai', 'too_short']);
});

test('multi-frame AAC, AMR-NB and AMR-WB use correct sample tables and preserve the original webhook bytes', async () => {
  for (const { mime, codec, rate, duration, source, frames } of AUDIO_FIXTURES) {
    const s = setup(audioRoutes(mime, source, [voiceMsg('wamid.Raw', { mime_type: mime, voice: false })]), {
      mediaInlineMaxBytes: source.length,
    });
    await s.listener.pollOnce();
    const file = s.fetch.calls.find((c) => c.url === OPENAI_TRANSCRIBE_URL)?.body.file;
    assert.ok(file, 'OpenAI got a request');
    assert.equal(file.type, 'audio/mp4');
    assert.equal(file.name, 'voice.m4a');
    assert.equal(file.bytes.toString('ascii', 4, 8), 'ftyp');
    assert.ok(file.bytes.includes(codec));
    assert.deepEqual(boxData(file.bytes, 'mdat'), Buffer.concat(frames));
    const stz2 = boxData(file.bytes, 'stz2');
    assert.equal(stz2[7], 8);
    assert.equal(stz2.readUInt32BE(8), frames.length);
    assert.deepEqual([...stz2.subarray(12)], frames.map((frame) => frame.length));
    const stts = boxData(file.bytes, 'stts');
    assert.equal(stts.readUInt32BE(4), 1);
    assert.equal(stts.readUInt32BE(8), frames.length);
    assert.equal(stts.readUInt32BE(12), duration);
    const mdhd = boxData(file.bytes, 'mdhd');
    assert.equal(mdhd.readUInt32BE(12), rate);
    assert.equal(mdhd.readUInt32BE(16), frames.length * duration);
    const p = JSON.parse(s.fetch.calls.find((c) => isWebhook(c.url)).body);
    assert.deepEqual(Buffer.from(p.media.data_base64, 'base64'), source);
    assert.equal(p.media.mime_type, mime);
    assert.equal(p.media.sha256, sha256hex(source));
    assert.equal(p.transcript_status, 'ok');
  }
});

test('truncated AAC and AMR frames and unsupported MIME are terminal format errors', async () => {
  const malformed = AUDIO_FIXTURES.map(({ mime, source }) => ({ mime, source: source.subarray(0, -1) }));
  malformed.push({ mime: 'audio/amr', source: Buffer.from('fake invalid AMR header') });
  malformed.push({ mime: 'audio/fake-format', source: AUDIO });
  for (const { mime, source } of malformed) {
    const s = setup(audioRoutes(mime, source, [voiceMsg('wamid.BAD'), textMsg('wamid.NEXT', 'after format error')]), {
      mediaInlineMaxBytes: source.length,
    });
    await s.listener.pollOnce();
    assert.deepEqual(s.clock.sleeps, [], mime);
    assert.ok(!s.fetch.calls.some((c) => c.url === OPENAI_TRANSCRIBE_URL), mime);
    assert.match(s.log.lines.join('\n'), /"event":"transcription_skipped".*"reason":"invalid_format"/, mime);
    const hooks = s.fetch.calls.filter((c) => isWebhook(c.url)).map((c) => JSON.parse(c.body));
    assert.deepEqual(hooks.map((p) => p.update_id), ['wamid.BAD', 'wamid.NEXT']);
    assert.equal(hooks[0].transcript_status, 'failed');
    assert.equal(hooks[0].media.data_base64, source.toString('base64'));
    assert.equal(s.store.offset, '15');
  }
});

test('OpenAI HTTP 400 is terminal and the queue advances', async () => {
  const s = setup([
    [(u) => u === OPENAI_TRANSCRIBE_URL, () => json(400, { error: { message: 'fake unsupported container' } })],
    [isUpdates, () => updatesBody([voiceMsg('wamid.BAD'), textMsg('wamid.NEXT', 'after bad request')], 16)],
  ]);
  await s.listener.pollOnce();
  assert.equal(s.fetch.calls.filter((c) => c.url === OPENAI_TRANSCRIBE_URL).length, 1);
  assert.deepEqual(s.clock.sleeps, []);
  assert.doesNotMatch(s.log.lines.join('\n'), /fake unsupported container/);
  assert.deepEqual(s.fetch.calls.filter((c) => isWebhook(c.url)).map((c) => JSON.parse(c.body).transcript_status), ['failed', 'none']);
  assert.equal(s.store.offset, '16');
});

test('transcription errors scrub malformed JSON, HTTP error bodies, and nested transport causes', async () => {
  const canary = 'fake-private-canary';
  for (const [fetch, status] of [
    [async () => { throw new Error(`https://${canary}.test/`, { cause: new Error(canary) }); }, 0],
    [async () => new Response(canary), 200],
    [async () => json(400, { error: { message: canary } }), 400],
  ]) {
    const transcriber = createTranscriber({ apiKey: OPENAI_KEY, fetch });
    await assert.rejects(transcriber.transcribe(AUDIO, 'audio/ogg', { attempts: 1 }), (err) => {
      assert.equal(err.status, status);
      assert.equal(err.message, 'transcription failed');
      assert.doesNotMatch(inspect(err), new RegExp(canary));
      return true;
    });
  }
});

const FIRST_PART_FRAMES = 250_000;
const MULTIPART_AMR = Buffer.concat([Buffer.from('#!AMR\n'), Buffer.alloc(FIRST_PART_FRAMES + 2, 0x7c)]);
const multipartRoutes = () => audioRoutes('audio/amr', MULTIPART_AMR, [
  voiceMsg('wamid.MULTIPART', { mime_type: 'audio/amr' }), textMsg('wamid.NEXT', 'after multipart'),
]);

test('multipart transcription retries only the failed part and joins text in order', async () => {
  const framesPerUpload = [];
  const s = setup([
    [(u) => u === OPENAI_TRANSCRIBE_URL, (u, { body }) => {
      const frames = boxData(body.file.bytes, 'mdat').length;
      framesPerUpload.push(frames);
      if (frames === FIRST_PART_FRAMES) return json(200, { text: 'first part' });
      return framesPerUpload.filter((n) => n === 2).length === 1 ? json(503) : json(200, { text: 'last part' });
    }],
    ...multipartRoutes(),
  ]);
  await s.listener.pollOnce();
  assert.deepEqual(framesPerUpload, [FIRST_PART_FRAMES, 2, 2]);
  assert.deepEqual(s.clock.sleeps, [1000]);
  const hooks = s.fetch.calls.filter((c) => isWebhook(c.url)).map((c) => JSON.parse(c.body));
  assert.equal(hooks[0].transcript, 'first part\nlast part');
  assert.equal(hooks[1].update_id, 'wamid.NEXT');
  assert.equal(s.store.offset, '15');
});

test('one transcription deadline aborts a stalled later part and the next update advances', async () => {
  const deadline = new AbortController();
  const timeouts = [];
  const signals = [];
  const startedAt = fakeClock().t;
  const s = setup([
    [(u) => u === OPENAI_TRANSCRIBE_URL, async (u, call, count, { signal }) => {
      signals.push(signal);
      if (count === 1) {
        s.clock.t = startedAt + 170_000;
        return json(200, { text: 'first part' });
      }
      const stalled = new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
      s.clock.t = startedAt + 180_000;
      deadline.abort();
      return Promise.race([stalled, setImmediate().then(() => json(200, { text: 'late result' }))]);
    }],
    ...multipartRoutes(),
  ], { transcriberOpts: { timeoutSignal: (ms) => { timeouts.push(ms); return deadline.signal; } } });
  await s.listener.pollOnce();
  const hooks = s.fetch.calls.filter((c) => isWebhook(c.url)).map((c) => JSON.parse(c.body));
  assert.deepEqual(hooks.map(({ transcript_status }) => transcript_status), ['failed', 'none']);
  assert.equal(hooks[1].update_id, 'wamid.NEXT');
  assert.deepEqual(timeouts, [180_000]);
  assert.equal(signals.length, 2);
  assert.equal(signals[0], signals[1]);
  assert.ok(signals[1].aborted);
  assert.deepEqual(s.clock.sleeps, []);
  assert.equal(s.store.offset, '15');
});

test('the transcription deadline also bounds AAC and AMR preparation', async () => {
  for (const { mime, source } of AUDIO_FIXTURES) {
    let checks = 0;
    const fetch = mockFetch([[(u) => u === OPENAI_TRANSCRIBE_URL, () => json(200, { text: 'unexpected upload' })]]);
    const transcriber = createTranscriber({ apiKey: OPENAI_KEY, fetch, now: () => checks++ < 2 ? 0 : 180_000 });
    await assert.rejects(transcriber.transcribe(source, mime), { reason: 'deadline' });
    assert.deepEqual(fetch.calls, []);
  }
});
