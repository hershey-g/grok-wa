import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createListener, buildPayload } from '../src/listener.js';
import { createWhatsAppClient } from '../src/whatsapp.js';
import { StateStore } from '../src/store.js';
import { signatureHeader, verifySignature } from '../src/sign.js';
import {
  API, WEBHOOK, SECRET, TOKEN, USER, tmpDir, fakeClock, json, mockFetch, isUpdates, isStatuses, isWebhook,
  updatesBody, textMsg, memLogger, offsetOf,
} from './helpers.js';

const fastBackoff = { baseMs: 1000, maxMs: 300_000, jitter: 0 };

function setup({ dir = tmpDir(), routes, clock = fakeClock(), ...opts }) {
  const fetch = mockFetch(routes);
  const store = new StateStore(dir);
  const log = memLogger();
  const wa = createWhatsAppClient({ token: TOKEN, apiBase: API, fetch });
  const listener = createListener({
    wa, store, log, fetch, now: clock.now, sleep: clock.sleep,
    webhookUrl: WEBHOOK, webhookSecret: SECRET, allowedSenders: [USER], transcriber: { enabled: false },
    backoffOpts: fastBackoff, ...opts,
  });
  return { dir, fetch, store, log, listener, clock };
}

async function boot(l) {
  // run() records startedAt then loops; tests drive pollOnce() directly.
  if (!l.store.startedAt) l.store.commit((s) => { s.startedAt = Math.floor(l.clock.now() / 1000); });
}

test('forwards a text message with the exact payload and a valid signature, then persists next_offset', async () => {
  const s = setup({
    routes: [
      [isUpdates, () => updatesBody([textMsg('wamid.A1', 'Hello agent')], 1287)],
      [isWebhook, () => new Response(null, { status: 204 })],
    ],
  });
  await boot(s);
  await s.listener.pollOnce();

  const polls = s.fetch.calls.filter((c) => isUpdates(c.url));
  assert.equal(polls.length, 1);
  assert.equal(polls[0].headers.authorization, `Bearer ${TOKEN}`);
  const q = new URL(polls[0].url).searchParams;
  assert.equal(q.get('offset'), '0', 'first poll starts at offset 0 (never offset-less)');
  assert.equal(q.get('timeout'), '25');

  const hooks = s.fetch.calls.filter((c) => isWebhook(c.url));
  assert.equal(hooks.length, 1);
  assert.equal(hooks[0].method, 'POST');
  assert.equal(hooks[0].headers['content-type'], 'application/json');
  assert.equal(hooks[0].body, JSON.stringify({
    source: 'whatsapp-agent',
    update_id: 'wamid.A1',
    from: USER,
    reply_to: USER,
    kind: 'text',
    transcript_status: 'none',
    text: 'Hello agent',
    transcript: '',
    received_at: '2026-12-08T17:00:00.000Z',
    media: null,
  }));
  const sig = hooks[0].headers['x-hub-signature-256'];
  assert.match(sig, /^t=\d+,v1=[0-9a-f]{64}$/);
  assert.equal(sig.split(',')[0], `t=${Math.floor(s.clock.now() / 1000)}`);
  assert.ok(verifySignature(SECRET, hooks[0].body, sig));

  assert.equal(new StateStore(s.dir).offset, '1287');
});

test('forwarded logs delivery time and latency from the WhatsApp timestamp', async () => {
  const clock = fakeClock();
  const timestamp = (clock.now() - 3_000) / 1000;
  const s = setup({
    clock,
    routes: [
      [isUpdates, () => updatesBody([textMsg('wamid.timing', 'Test message', timestamp)], 1288)],
      [isWebhook, () => {
        clock.t += 250;
        return json(204);
      }],
    ],
  });
  await s.listener.pollOnce();
  const delivered = s.log.lines.map(JSON.parse).find((record) => record.event === 'forwarded');
  assert.equal(delivered?.forwarded_at, new Date(clock.now()).toISOString());
  assert.equal(delivered?.receive_to_forward_ms, 3_250);
  const { body } = s.fetch.calls.find((c) => isWebhook(c.url));
  assert.equal(JSON.parse(body).received_at, new Date(timestamp * 1000).toISOString());
  assert.ok(!('forwarded_at' in JSON.parse(body)));
  assert.ok(!('receive_to_forward_ms' in JSON.parse(body)));
});

test('forwarded logs null latency for missing or invalid WhatsApp timestamps', async () => {
  const batch = [undefined, 'invalid', '1e100', true].map((timestamp, i) => ({
    ...textMsg(`wamid.timing-${i}`, 'Test message'), timestamp,
  }));
  const s = setup({
    routes: [
      [isUpdates, () => updatesBody(batch, 1289)],
      [isWebhook, () => json(204)],
    ],
  });
  await s.listener.pollOnce();
  const delivered = s.log.lines.map(JSON.parse).filter((record) => record.event === 'forwarded');
  assert.deepEqual(delivered.map((record) => record.update_id), batch.map((msg) => msg.id));
  assert.deepEqual(delivered.map((record) => record.receive_to_forward_ms), Array(batch.length).fill(null));
  assert.deepEqual(delivered.map((record) => record.forwarded_at), Array(batch.length).fill(new Date(s.clock.now()).toISOString()));
});

test('forwarded logs null latency for a future WhatsApp timestamp and preserves received_at', async () => {
  const clock = fakeClock();
  const future = clock.now() + 60_000;
  const s = setup({
    clock,
    routes: [
      [isUpdates, () => updatesBody([textMsg('wamid.future', 'Test message', future / 1000)], 1290)],
      [isWebhook, () => json(204)],
    ],
  });
  await s.listener.pollOnce();
  const delivered = s.log.lines.map(JSON.parse).find((record) => record.event === 'forwarded');
  assert.equal(delivered?.receive_to_forward_ms, null);
  const { body } = s.fetch.calls.find((c) => isWebhook(c.url));
  assert.equal(JSON.parse(body).received_at, new Date(future).toISOString());
});

test('offset persistence across restart (atomic file, 64-bit value kept exact)', async () => {
  const dir = tmpDir();
  const big = '9223372036854775806';
  const a = setup({
    dir,
    routes: [
      [isUpdates, () => updatesBody([textMsg('wamid.B1', 'one')], big)],
      [isWebhook, () => new Response('ok', { status: 200 })],
    ],
  });
  await boot(a);
  await a.listener.pollOnce();

  const file = path.join(dir, 'state.json');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith('.tmp')), [], 'no temp files left behind');
  assert.ok(fs.readFileSync(file, 'utf8').includes(`"offset":"${big}"`));

  // "Restart": brand-new store + listener on the same state dir.
  const b = setup({
    dir,
    routes: [
      [isUpdates, () => new Response(null, { status: 204 })],
      [isWebhook, () => new Response('ok', { status: 200 })],
    ],
  });
  await b.listener.pollOnce();
  const poll = b.fetch.calls.find((c) => isUpdates(c.url));
  assert.equal(offsetOf(poll.url), big);
});

test('204 keeps the same offset; a statuses-only batch advances it without any webhook call', async () => {
  let n = 0;
  const s = setup({
    routes: [
      [isUpdates, () => (++n === 1 ? new Response(null, { status: 204 })
        : updatesBody([], 50, [{ id: 'wamid.S', status: 'read', recipient_id: USER, timestamp: '1' }]))],
      [isWebhook, () => { throw new Error('must not be called'); }],
    ],
  });
  s.store.commit((st) => { st.offset = '40'; st.startedAt = 1; });
  await s.listener.pollOnce();
  assert.equal(s.store.offset, '40');
  await s.listener.pollOnce();
  assert.equal(s.store.offset, '50');
  const offsets = s.fetch.calls.filter((c) => isUpdates(c.url)).map((c) => offsetOf(c.url));
  assert.deepEqual(offsets, ['40', '40']);
});

test('heartbeat creates its parent and touches the file on empty, error and successful poll cycles', async (t) => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const heartbeatFile = path.join(dir, 'health', 'listener.heartbeat');
  const old = new Date('2000-01-01');
  const s = setup({
    dir, heartbeatFile,
    routes: [[isUpdates, (_url, _call, count) => {
      if (count === 1) return json(204);
      if (count === 2) throw new TypeError('fake network error');
      return updatesBody([], 37);
    }]],
    sleep: async () => {
      assert.ok(fs.statSync(heartbeatFile).mtime > old);
    },
  });
  await s.listener.pollOnce();
  assert.ok(fs.statSync(heartbeatFile).mtime > old);
  fs.utimesSync(heartbeatFile, old, old);
  await s.listener.pollOnce();
  assert.ok(fs.statSync(heartbeatFile).mtime > old);
  fs.utimesSync(heartbeatFile, old, old);
  await s.listener.pollOnce();
  assert.ok(fs.statSync(heartbeatFile).mtime > old);
  assert.equal(s.store.offset, '37');
});

test('polling with heartbeat unset writes no heartbeat', async (t) => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const s = setup({ dir, routes: [[isUpdates, () => json(204)]] });
  const before = fs.readdirSync(dir);
  await s.listener.pollOnce();
  assert.deepEqual(fs.readdirSync(dir), before);
  assert.equal(s.listener.stats.polls, 1);
});

test('heartbeat records progress between messages and before webhook retry backoff', async (t) => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const heartbeatFile = path.join(dir, 'listener.heartbeat');
  const old = new Date('2000-01-01');
  const messageHeartbeats = [];
  const retryHeartbeats = [];
  const s = setup({
    dir, heartbeatFile,
    routes: [
      [isUpdates, () => {
        fs.utimesSync(heartbeatFile, old, old);
        return updatesBody([textMsg('first', 'test'), textMsg('second', 'test')], 39);
      }],
      [isWebhook, (_url, _call, count) => {
        messageHeartbeats.push(fs.statSync(heartbeatFile).mtime > old);
        fs.utimesSync(heartbeatFile, old, old);
        return json(count === 2 ? 503 : 204);
      }],
    ],
    sleep: async () => { retryHeartbeats.push(fs.statSync(heartbeatFile).mtime > old); },
  });
  // Seed the file so the same routes can run on a version without heartbeat writes.
  fs.writeFileSync(heartbeatFile, '');
  await s.listener.pollOnce();
  assert.deepEqual(messageHeartbeats, [true, true, true]);
  assert.deepEqual(retryHeartbeats, [true]);
  assert.equal(s.store.offset, '39');
});

test('heartbeat filesystem errors log a fixed warning and the poll loop continues', async (t) => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const parent = path.join(dir, 'occupied');
  fs.writeFileSync(parent, '');
  const s = setup({
    dir, heartbeatFile: path.join(parent, 'listener.heartbeat'),
    routes: [[isUpdates, (_url, _call, count) => {
      if (count === 1) return updatesBody([], 38);
      s.listener.stop();
      return json(204);
    }]],
  });
  await s.listener.run();
  assert.equal(s.listener.stats.polls, 2);
  assert.equal(s.store.offset, '38');
  assert.deepEqual(s.log.lines.map(JSON.parse).filter((entry) => entry.event === 'heartbeat_update_failed'), [
    { level: 'warn', event: 'heartbeat_update_failed' },
    { level: 'warn', event: 'heartbeat_update_failed' },
  ]);
});

test('no double-forward on retry: webhook 500 then 200, fresh t per attempt, offset only after the 2xx', async () => {
  let hookCalls = 0;
  let s;
  s = setup({
    routes: [
      [isUpdates, () => updatesBody([textMsg('wamid.C1', 'retry me')], 300)],
      [isWebhook, () => {
        hookCalls++;
        assert.equal(s.store.offset, null, 'offset must not advance before a 2xx');
        return new Response('nope', { status: hookCalls === 1 ? 500 : 200 });
      }],
    ],
  });
  await boot(s);
  await s.listener.pollOnce();

  const hooks = s.fetch.calls.filter((c) => isWebhook(c.url));
  assert.equal(hooks.length, 2);
  assert.equal(hooks[0].body, hooks[1].body, 'same raw body on retry');
  const t0 = hooks[0].headers['x-hub-signature-256'].match(/^t=(\d+)/)[1];
  const t1 = hooks[1].headers['x-hub-signature-256'].match(/^t=(\d+)/)[1];
  assert.ok(Number(t1) > Number(t0), 't recomputed on retry');
  assert.ok(verifySignature(SECRET, hooks[1].body, hooks[1].headers['x-hub-signature-256']));
  assert.equal(s.store.offset, '300');

  // Re-delivery of the same batch (e.g. a re-poll) does not forward again.
  s.store.commit((st) => { st.offset = '0'; });
  await s.listener.pollOnce();
  assert.equal(s.fetch.calls.filter((c) => isWebhook(c.url)).length, 2);
});

test('crash mid-batch: restart re-polls the same offset and forwards only what was not yet delivered', async () => {
  const dir = tmpDir();
  const batch = () => updatesBody([textMsg('wamid.D1', 'first'), textMsg('wamid.D2', 'second')], 77);
  const delivered = [];

  const a = setup({
    dir,
    routes: [
      [isUpdates, batch],
      [isWebhook, (u, c) => {
        const p = JSON.parse(c.body);
        if (p.update_id === 'wamid.D2') { a.listener.stop(); return new Response('down', { status: 503 }); }
        delivered.push(p.update_id);
        return new Response('ok', { status: 200 });
      }],
    ],
  });
  await boot(a);
  await a.listener.pollOnce();
  assert.equal(new StateStore(dir).offset, null, 'offset not advanced: D2 never got a 2xx');

  const b = setup({
    dir,
    routes: [
      [isUpdates, batch],
      [isWebhook, (u, c) => { delivered.push(JSON.parse(c.body).update_id); return new Response('ok', { status: 200 }); }],
    ],
  });
  await b.listener.pollOnce();
  assert.deepEqual(delivered, ['wamid.D1', 'wamid.D2'], 'each message forwarded exactly once, in order');
  assert.equal(new StateStore(dir).offset, '77');
});

test('409 backs off exponentially and reuses the offset', async () => {
  let n = 0;
  const s = setup({
    routes: [
      [isUpdates, () => (++n <= 3 ? json(409, { error: { code: 1752041, message: 'replaced' } }) : new Response(null, { status: 204 }))],
    ],
  });
  s.store.commit((st) => { st.offset = '12'; st.startedAt = 1; });
  for (let i = 0; i < 4; i++) await s.listener.pollOnce();
  assert.deepEqual(s.clock.sleeps, [1000, 2000, 4000]);
  assert.deepEqual(s.fetch.calls.map((c) => offsetOf(c.url)), ['12', '12', '12', '12']);
  assert.ok(s.log.lines.some((l) => l.includes('poll_conflict')));
  // Success resets the backoff.
  n = 0;
  await s.listener.pollOnce();
  assert.equal(s.clock.sleeps.at(-1), 1000);
});

test('429 honours Retry-After (seconds and HTTP date); 5xx and network errors back off', async () => {
  const clock = fakeClock();
  const responses = [
    () => json(429, { error: { code: 130429 } }, { 'Retry-After': '7' }),
    () => json(429, { error: { code: 130429 } }, { 'Retry-After': new Date(clock.now() + 9000).toUTCString() }),
    () => json(500, { error: { code: 2 } }),
    () => new Response('bad gateway', { status: 502 }),
    () => { throw new TypeError('fetch failed'); },
    () => new Response(null, { status: 204 }),
  ];
  let i = 0;
  const s = setup({ clock, routes: [[isUpdates, () => responses[i++]()]] });
  s.store.commit((st) => { st.offset = '5'; st.startedAt = 1; });
  for (let k = 0; k < responses.length; k++) await s.listener.pollOnce();
  // 7s; then HTTP-date 9s ahead of the clock at that point; then 4s, 8s, 16s exponential.
  assert.deepEqual(s.clock.sleeps, [7000, 9000, 4000, 8000, 16000]);
  assert.ok(s.fetch.calls.every((c) => offsetOf(c.url) === '5'));
});

test('polls: at most 15 in any rolling minute and timeout never above 25', async () => {
  const s = setup({ routes: [[isUpdates, () => new Response(null, { status: 204 })]], pollsPerMinute: 99, pollTimeoutS: 60 });
  s.store.commit((st) => { st.offset = '1'; st.startedAt = 1; });
  // The fake API answers 204 instantly and the clock does not move, so only the limiter stops a busy loop.
  for (let i = 0; i < 16; i++) await s.listener.pollOnce();
  const polls = s.fetch.calls.filter((c) => isUpdates(c.url));
  assert.equal(polls.length, 15);
  assert.deepEqual(s.clock.sleeps, [60_000]);
  assert.ok(polls.every((c) => new URL(c.url).searchParams.get('timeout') === '25'));
});

test('a message received outside business hours is forwarded immediately', async () => {
  const friday8pm = Date.parse('2026-12-11T20:00:00-05:00'); // Friday evening
  assert.equal(new Date(friday8pm).toLocaleString('en-US', { timeZone: 'America/New_York', weekday: 'long' }), 'Friday');
  const clock = fakeClock(friday8pm);
  const s = setup({
    clock,
    routes: [
      [isUpdates, () => updatesBody([textMsg('wamid.F1', 'after-hours message', friday8pm / 1000)], 900)],
      [isWebhook, () => new Response('ok', { status: 200 })],
    ],
  });
  await boot(s);
  await s.listener.pollOnce();
  const hooks = s.fetch.calls.filter((c) => isWebhook(c.url));
  assert.equal(hooks.length, 1, 'forwarded in the same poll cycle');
  assert.deepEqual(s.clock.sleeps, [], 'no hold, no wait');
  assert.equal(JSON.parse(hooks[0].body).received_at, '2026-12-12T01:00:00.000Z');
  assert.equal(s.store.offset, '900');
});

test('START_MODE=new skips backlog older than the first start; all forwards it', async () => {
  for (const [mode, expected] of [['new', ['wamid.N2']], ['all', ['wamid.N1', 'wamid.N2']]]) {
    const s = setup({
      startMode: mode,
      routes: [
        [isUpdates, () => updatesBody([textMsg('wamid.N1', 'old', 1700000000), textMsg('wamid.N2', 'new', 1796749300)], 10)],
        [isWebhook, () => new Response('ok', { status: 200 })],
      ],
    });
    await boot(s);
    await s.listener.pollOnce();
    const ids = s.fetch.calls.filter((c) => isWebhook(c.url)).map((c) => JSON.parse(c.body).update_id);
    assert.deepEqual(ids, expected, mode);
    assert.equal(s.store.offset, '10');
  }
});

test('kinds: image keeps its kind and caption; reaction remains other', () => {
  const img = { from: USER, id: 'w1', timestamp: '1', type: 'image', image: { id: 'm', mime_type: 'image/jpeg', caption: 'look' } };
  const p = buildPayload(img, { updateId: 'w1', nowMs: 0 });
  assert.equal(p.kind, 'image');
  assert.equal(p.text, 'look');
  const r = buildPayload({ from: USER, id: 'w2', timestamp: '1', type: 'reaction', reaction: { message_id: 'x', emoji: '👍' } }, { updateId: 'w2', nowMs: 0 });
  assert.equal(r.kind, 'other');
  assert.equal(r.text, '');
  assert.equal(r.media, null);
});

test('logs carry ids and counts only: no bodies, sender ids or keys', async () => {
  const s = setup({
    routes: [
      [isUpdates, () => updatesBody([textMsg('wamid.L1', 'SECRET-BODY-123')], 2)],
      [isWebhook, () => new Response('ok', { status: 200 })],
    ],
  });
  await boot(s);
  await s.listener.pollOnce();
  const all = s.log.lines.join('\n');
  assert.ok(all.includes('wamid.L1'));
  for (const bad of ['SECRET-BODY-123', USER, 'example-owner', TOKEN, SECRET]) assert.ok(!all.includes(bad), bad);
});

test('Retry-After on the poll path is clamped: 0 -> 1 s, past date -> 1 s, 999999 -> 300 s', async () => {
  const clock = fakeClock();
  const responses = [
    () => json(429, { error: { code: 130429 } }, { 'Retry-After': '0' }),
    () => json(429, { error: { code: 130429 } }, { 'Retry-After': new Date(clock.now() - 3600_000).toUTCString() }),
    () => json(429, { error: { code: 130429 } }, { 'Retry-After': '999999' }),
    () => new Response(null, { status: 204 }),
  ];
  let i = 0;
  const s = setup({ clock, routes: [[isUpdates, () => responses[i++]()]] });
  s.store.commit((st) => { st.offset = '5'; st.startedAt = 1; });
  for (let k = 0; k < responses.length; k++) await s.listener.pollOnce();
  assert.deepEqual(s.clock.sleeps, [1000, 1000, 300_000]);
  assert.ok(s.fetch.calls.every((c) => offsetOf(c.url) === '5'));

  // With jitter: added on top, never below the clamp, never above 300 s.
  const j = setup({
    backoffOpts: { ...fastBackoff, jitter: 0.2, random: () => 1 },
    routes: [[isUpdates, () => json(429, {}, { 'Retry-After': n++ === 0 ? '0' : '999999' })]],
  });
  let n = 0;
  j.store.commit((st) => { st.offset = '5'; st.startedAt = 1; });
  await j.listener.pollOnce();
  await j.listener.pollOnce();
  assert.deepEqual(j.clock.sleeps, [1200, 300_000]);
});

test('Retry-After on the webhook path is clamped: 0 -> 1 s, past date -> 1 s, 999999 -> 300 s', async () => {
  const clock = fakeClock();
  let h = 0;
  const s = setup({
    clock,
    routes: [
      [isUpdates, () => updatesBody([textMsg('wamid.RA1', 'hi')], 31)],
      [isWebhook, () => {
        h++;
        if (h === 1) return new Response('', { status: 429, headers: { 'Retry-After': '0' } });
        if (h === 2) return new Response('', { status: 503, headers: { 'Retry-After': new Date(clock.now() - 60_000).toUTCString() } });
        if (h === 3) return new Response('', { status: 429, headers: { 'Retry-After': '999999' } });
        return new Response('ok', { status: 200 });
      }],
    ],
  });
  await boot(s);
  await s.listener.pollOnce();
  assert.equal(h, 4);
  assert.deepEqual(s.clock.sleeps, [1000, 1000, 300_000]);
  assert.equal(s.store.offset, '31');
});

test('messages without ids are logged and forwarded in order without status calls', async () => {
  const s = setup({
    ackSender: USER,
    routes: [
      [isUpdates, () => updatesBody([
        textMsg(undefined, 'no id here'), textMsg('', 'empty id'), textMsg('wamid.I2', 'has id'),
      ], 61)],
      [isWebhook, () => new Response('ok', { status: 200 })],
      [isStatuses, () => json(204)],
    ],
  });
  await boot(s);
  await s.listener.pollOnce();
  const posts = s.fetch.calls.filter((c) => c.method === 'POST');
  assert.deepEqual(posts.map((c) => c.url), [WEBHOOK, WEBHOOK, `${API}/statuses`, WEBHOOK]);
  const hooks = posts.filter((c) => isWebhook(c.url));
  assert.deepEqual(hooks.map((c) => {
    const { update_id, text } = JSON.parse(c.body);
    return [update_id, text];
  }), [
    ['', 'no id here'], ['', 'empty id'], ['wamid.I2', 'has id'],
  ]);
  assert.deepEqual(s.store.state.delivered, ['wamid.I2']);
  assert.equal(s.log.lines.filter((l) => l.includes('message_without_id')).length, 2);
  assert.equal(s.store.offset, '61');
});

test('a persistent 4xx from the webhook never advances the offset (retried, same body, until stopped)', async () => {
  const dir = tmpDir();
  let h = 0;
  const s = setup({
    dir,
    routes: [
      [isUpdates, () => updatesBody([textMsg('wamid.P1', 'stuck')], 444)],
      [isWebhook, () => {
        if (++h === 8) s.listener.stop();
        return new Response('bad request', { status: h % 2 ? 400 : 422 });
      }],
    ],
  });
  await boot(s);
  await s.listener.pollOnce();
  const hooks = s.fetch.calls.filter((c) => isWebhook(c.url));
  assert.equal(hooks.length, 8);
  assert.ok(hooks.every((c) => c.body === hooks[0].body));
  assert.equal(s.store.offset, null);
  assert.deepEqual(s.store.state.delivered, []);
  assert.equal(new StateStore(dir).offset, null, 'nothing persisted');
  assert.equal(s.log.lines.filter((l) => l.includes('webhook_retry')).length, 8);
  assert.deepEqual(s.clock.sleeps, [1000, 2000, 4000, 8000, 16000, 32000, 64000, 128000]);
  assert.ok(!s.log.lines.some((l) => l.includes('"forwarded"')));
});

for (const [label, opts] of [['default', {}], ['signature', { webhookAuth: 'signature' }]]) {
  test(`webhook auth ${label}: sends exactly the signed headers and no Authorization`, async () => {
    let sent;
    const s = setup({
      ...opts,
      routes: [
        [isUpdates, () => updatesBody([textMsg('wamid.auth', 'hi')], 500)],
        [isWebhook, (url, call, count, init) => { sent = init.headers; return json(204); }],
      ],
    });
    await s.listener.pollOnce();
    const { body } = s.fetch.calls.find((c) => isWebhook(c.url));
    const t = Math.floor(s.clock.now() / 1000);
    assert.deepEqual(Object.entries(sent), [
      ['Content-Type', 'application/json'],
      ['X-Hub-Signature-256', signatureHeader(SECRET, body, t)],
    ]);
    assert.ok(verifySignature(SECRET, body, sent['X-Hub-Signature-256']));
  });
}

test('webhook auth bearer: sends the key as Authorization and no signature', async () => {
  let sent;
  const s = setup({
    webhookAuth: 'bearer',
    routes: [
      [isUpdates, () => updatesBody([textMsg('wamid.auth', 'hi')], 501)],
      [isWebhook, (url, call, count, init) => { sent = init.headers; return json(204); }],
    ],
  });
  await s.listener.pollOnce();
  assert.deepEqual(sent, { 'Content-Type': 'application/json', Authorization: `Bearer ${SECRET}` });
  assert.equal(s.store.offset, '501');
});

test('webhook auth bearer: every retry resends the key, and a 401 or network error never logs it', async () => {
  const s = setup({
    webhookAuth: 'bearer',
    routes: [
      [isUpdates, () => updatesBody([textMsg('wamid.auth', 'hi')], 502)],
      [isWebhook, (url, call, count, init) => {
        if (count === 1) return new Response(init.headers.Authorization, { status: 401 });
        if (count === 2) {
          const detail = JSON.stringify(init.headers);
          throw new TypeError(`fetch failed ${detail}`, { cause: new Error(detail) });
        }
        return json(204);
      }],
    ],
  });
  await s.listener.pollOnce();
  const hooks = s.fetch.calls.filter((c) => isWebhook(c.url));
  assert.deepEqual(hooks.map((c) => c.headers.authorization), Array(3).fill(`Bearer ${SECRET}`));
  assert.ok(hooks.every((c) => !('x-hub-signature-256' in c.headers)));
  const records = s.log.lines.map(JSON.parse);
  assert.equal(records.find((r) => r.event === 'webhook_retry')?.status, 401);
  assert.equal(records.find((r) => r.event === 'webhook_error')?.status, 0);
  const output = s.log.lines.join('\n');
  assert.ok(!output.includes(SECRET));
  assert.doesNotMatch(output, /bearer|authorization|x-hub-signature/i);
});

test('webhook auth bearer: a redirect is not followed and counts as a failure', async () => {
  const modes = [];
  const s = setup({
    webhookAuth: 'bearer',
    routes: [
      [isUpdates, () => updatesBody([textMsg('wamid.auth', 'hi')], 503)],
      [isWebhook, (url, call, count, init) => {
        modes.push(init.redirect);
        if (count === 2) s.listener.stop();
        // Node returns the 3xx itself; the fetch standard returns an opaque redirect.
        return count === 1
          ? new Response(null, { status: 307, headers: { Location: 'https://other.example.test/wa' } })
          : { type: 'opaqueredirect', status: 0, headers: new Headers(), arrayBuffer: async () => new ArrayBuffer(0) };
      }],
    ],
  });
  await s.listener.pollOnce();
  assert.deepEqual(modes, ['manual', 'manual']);
  const hooks = s.fetch.calls.filter((c) => isWebhook(c.url));
  assert.deepEqual(hooks.map((c) => c.headers.authorization), Array(2).fill(`Bearer ${SECRET}`));
  assert.ok(s.fetch.calls.every((c) => isUpdates(c.url) || isWebhook(c.url)), 'no request to the redirect target');
  assert.equal(s.store.offset, null);
  assert.deepEqual(s.store.state.delivered, []);
  const statuses = s.log.lines.map(JSON.parse).filter((r) => r.event === 'webhook_retry').map((r) => r.status);
  assert.deepEqual(statuses, [307, 0]);
});
