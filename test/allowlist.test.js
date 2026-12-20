// ALLOWED_SENDERS: only listed senders are forwarded; the service fails closed.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createListener } from '../src/listener.js';
import { createWhatsAppClient } from '../src/whatsapp.js';
import { createLogger } from '../src/log.js';
import { StateStore } from '../src/store.js';
import { verifySignature } from '../src/sign.js';
import {
  API, WEBHOOK, SECRET, TOKEN, USER, tmpDir, fakeClock, mockFetch, isUpdates, isWebhook,
  updatesBody, textMsg, memLogger,
} from './helpers.js';

const STRANGER = 'user:example-stranger';
const MAIN = fileURLToPath(new URL('../src/main.js', import.meta.url));

function fromMsg(from, id, body, ts) {
  return { ...textMsg(id, body, ts), from };
}

function setup({ routes, allowedSenders = [USER], log = memLogger(), dir = tmpDir() }) {
  const clock = fakeClock();
  const fetch = mockFetch(routes);
  const store = new StateStore(dir);
  store.commit((s) => { s.startedAt = 1; });
  const wa = createWhatsAppClient({ token: TOKEN, apiBase: API, fetch });
  const listener = createListener({
    wa, store, log, fetch, now: clock.now, sleep: clock.sleep,
    webhookUrl: WEBHOOK, webhookSecret: SECRET, allowedSenders, transcriber: { enabled: false },
    backoffOpts: { jitter: 0 },
  });
  return { dir, fetch, store, log, listener, clock };
}

const hooksOf = (s) => s.fetch.calls.filter((c) => isWebhook(c.url));

test('allowed sender: forwarded with the text payload and a valid signature', async () => {
  const s = setup({
    routes: [
      [isUpdates, () => updatesBody([textMsg('wamid.AL1', 'from the boss')], 41)],
      [isWebhook, () => new Response(null, { status: 204 })],
    ],
  });
  await s.listener.pollOnce();
  const hooks = hooksOf(s);
  assert.equal(hooks.length, 1);
  assert.deepEqual(JSON.parse(hooks[0].body), {
    source: 'whatsapp-agent',
    update_id: 'wamid.AL1',
    from: USER,
    reply_to: USER,
    kind: 'text',
    transcript_status: 'none',
    text: 'from the boss',
    transcript: '',
    received_at: '2026-12-08T17:00:00.000Z',
    media: null,
  });
  const sig = hooks[0].headers['x-hub-signature-256'];
  assert.match(sig, /^t=\d+,v1=[0-9a-f]{64}$/);
  assert.ok(verifySignature(SECRET, hooks[0].body, sig));
  assert.equal(s.store.offset, '41');
  assert.equal(s.listener.stats.forwarded, 1);
  assert.equal(s.listener.stats.dropped, 0);
});

test('unlisted sender: no webhook call, offset advances, not recorded as delivered', async () => {
  const s = setup({
    routes: [
      [isUpdates, () => updatesBody([fromMsg(STRANGER, 'wamid.X1', 'let me in')], 55)],
      [isWebhook, () => { throw new Error('webhook must not be called for an unlisted sender'); }],
    ],
  });
  await s.listener.pollOnce();
  assert.equal(hooksOf(s).length, 0);
  assert.equal(s.store.offset, '55');
  assert.equal(new StateStore(s.dir).offset, '55', 'advanced offset is persisted');
  assert.deepEqual(s.store.state.delivered, []);
  assert.equal(s.listener.stats.dropped, 1);
  assert.equal(s.listener.stats.forwarded, 0);
  assert.deepEqual(s.clock.sleeps, [], 'dropping never waits or retries');

  // Next poll continues from the advanced offset.
  const t = setup({ dir: s.dir, routes: [[isUpdates, () => new Response(null, { status: 204 })]] });
  await t.listener.pollOnce();
  assert.equal(new URL(t.fetch.calls[0].url).searchParams.get('offset'), '55');
});

test('mixed batch: only listed senders forwarded, in order; offset advances past the dropped ones', async () => {
  const s = setup({
    allowedSenders: [USER, 'user:777'],
    routes: [
      [isUpdates, () => updatesBody([
        fromMsg(STRANGER, 'wamid.M1', 'no'),
        textMsg('wamid.M2', 'yes'),
        fromMsg('user:777', 'wamid.M3', 'yes too'),
        fromMsg(STRANGER, 'wamid.M4', 'no again'),
        { id: 'wamid.M5', timestamp: '1796749200', type: 'text', text: { body: 'no from at all' } },
      ], 90)],
      [isWebhook, () => new Response('ok', { status: 200 })],
    ],
  });
  await s.listener.pollOnce();
  assert.deepEqual(hooksOf(s).map((c) => JSON.parse(c.body).update_id), ['wamid.M2', 'wamid.M3']);
  assert.equal(s.store.offset, '90');
  assert.deepEqual(s.store.state.delivered, ['wamid.M2', 'wamid.M3']);
  assert.equal(s.listener.stats.dropped, 3);
  const done = s.log.lines.map((l) => JSON.parse(l)).find((r) => r.event === 'batch_done');
  assert.equal(done.messages, 5);
  assert.equal(done.dropped, 3);
});

test('matching is exact on messages[].from (no prefix, case or substring matches)', async () => {
  const bare = USER.slice('user:'.length);
  const s = setup({
    routes: [
      [isUpdates, () => updatesBody([
        fromMsg(bare, 'wamid.E1', 'bare id'),
        fromMsg(USER.toUpperCase(), 'wamid.E2', 'upper'),
        fromMsg(`${USER}9`, 'wamid.E3', 'longer'),
        fromMsg(` ${USER}`, 'wamid.E4', 'padded'),
      ], 12)],
      [isWebhook, () => { throw new Error('must not be called'); }],
    ],
  });
  await s.listener.pollOnce();
  assert.equal(hooksOf(s).length, 0);
  assert.equal(s.listener.stats.dropped, 4);
  assert.equal(s.store.offset, '12');
});

test('dropped message stops nothing: a later webhook failure still holds the offset', async () => {
  let n = 0;
  const s = setup({
    routes: [
      [isUpdates, () => updatesBody([fromMsg(STRANGER, 'wamid.H1', 'x'), textMsg('wamid.H2', 'y')], 300)],
      [isWebhook, () => {
        n++;
        assert.equal(s.store.offset, null, 'offset must not advance before the allowed message gets a 2xx');
        return new Response('', { status: n === 1 ? 503 : 200 });
      }],
    ],
  });
  await s.listener.pollOnce();
  assert.equal(n, 2);
  assert.equal(s.store.offset, '300');
});

test('logs never contain sender ids, for allowed or dropped messages (memory and real logger)', async () => {
  const routes = [
    [isUpdates, () => updatesBody([textMsg('wamid.G1', 'BODY-ALLOWED'), fromMsg(STRANGER, 'wamid.G2', 'BODY-DROPPED')], 8)],
    [isWebhook, () => new Response('ok', { status: 200 })],
  ];
  const mem = setup({ routes });
  await mem.listener.pollOnce();

  const realLines = [];
  const real = setup({ routes, log: createLogger({ write: (l) => realLines.push(l), now: () => 0 }) });
  await real.listener.pollOnce();

  for (const lines of [mem.log.lines, realLines]) {
    const all = lines.join('\n');
    assert.ok(all.includes('wamid.G1'), 'allowed message id is logged');
    const drop = lines.map((l) => JSON.parse(l)).find((r) => r.event === 'sender_not_allowed');
    assert.ok(drop, 'drop is logged');
    // Event name, level, timestamp, message id and a dropped count only.
    assert.deepEqual(Object.keys(drop).filter((k) => !['ts', 'level', 'event'].includes(k)).sort(), ['dropped', 'update_id']);
    assert.equal(drop.update_id, 'wamid.G2');
    assert.equal(drop.dropped, 1);
    for (const bad of [USER, STRANGER, USER.slice(5), STRANGER.slice(5), 'BODY-ALLOWED', 'BODY-DROPPED', TOKEN, SECRET]) {
      assert.ok(!all.includes(bad), `log must not contain ${bad}`);
    }
  }
});

test('createListener refuses to start without an allowlist (fail closed)', () => {
  const base = {
    wa: {}, store: {}, log: memLogger(), webhookUrl: WEBHOOK, webhookSecret: SECRET,
  };
  for (const allowedSenders of [undefined, null, [], [''], ['  ', '']]) {
    assert.throws(() => createListener({ ...base, allowedSenders }), /^Error: ALLOWED_SENDERS is required$/, JSON.stringify(allowedSenders));
  }
});

test('service refuses to start (exit 78) when ALLOWED_SENDERS is empty or missing, without echoing values', () => {
  const stateDir = tmpDir();
  const env = {
    PATH: process.env.PATH,
    WHATSAPP_AGENT_TOKEN: TOKEN,
    WEBHOOK_URL: WEBHOOK,
    WEBHOOK_SECRET: SECRET,
    // Unroutable: the service must exit before it ever polls.
    WHATSAPP_API_BASE: 'https://127.0.0.1:9/agent/v1',
    STATE_DIR: stateDir,
  };
  for (const allowed of [undefined, '', '   ', ' , ,, ']) {
    const e = { ...env };
    if (allowed !== undefined) e.ALLOWED_SENDERS = allowed;
    const r = spawnSync(process.execPath, [MAIN], { env: e, encoding: 'utf8', timeout: 10_000 });
    assert.equal(r.status, 78, `exit code for ALLOWED_SENDERS=${JSON.stringify(allowed)}`);
    const out = r.stdout + r.stderr;
    const errs = out.trim().split('\n').map((l) => JSON.parse(l)).filter((x) => x.event === 'config_error');
    assert.deepEqual(errs.map((x) => x.error), ['ALLOWED_SENDERS is required']);
    for (const bad of [TOKEN, SECRET]) assert.ok(!out.includes(bad));
    assert.ok(!out.includes('listener_started'));
  }
  assert.deepEqual(fs.readdirSync(stateDir), [], 'no state or lock written');
  assert.ok(!fs.existsSync(path.join(stateDir, 'state.json')));
});
