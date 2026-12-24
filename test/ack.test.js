import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as settle, setTimeout as delay } from 'node:timers/promises';
import { createListener } from '../src/listener.js';
import { createLogger } from '../src/log.js';
import { verifySignature } from '../src/sign.js';
import { StateStore } from '../src/store.js';
import { createWhatsAppClient } from '../src/whatsapp.js';
import {
  API, WEBHOOK, SECRET, TOKEN, tmpDir, fakeClock, json, mockFetch, isUpdates, isStatuses, isWebhook,
  updatesBody, textMsg, memLogger,
} from './helpers.js';

const SENDER = 'user:12025550101';
const STRANGER = 'user:12025550102';
const SECONDARY = 'user:12025550103';
const GROUP_PREFIX = 'group:fake-test-group';
const GROUP_DOMAIN = 'user:fake-test-group@g.us';
const PRIVATE_DETAIL = 'private-test-detail';

function message(id, from = SENDER) {
  return { ...textMsg(`wamid.test-${id}`, 'Test message'), from };
}

function setup({
  dir = tmpDir(), updates, statusResponse = () => json(200, {}), webhook = () => json(204),
  allowedSenders = [SENDER], ackSender, clock = fakeClock(), log = memLogger(), routes = [], ...listenerOpts
}) {
  const fetch = mockFetch([...routes, [isUpdates, updates], [isStatuses, statusResponse], [isWebhook, webhook]]);
  const store = new StateStore(dir);
  const wa = createWhatsAppClient({ token: TOKEN, apiBase: API, fetch });
  const listener = createListener({
    wa, store, log, fetch, now: clock.now, sleep: clock.sleep, allowedSenders, ackSender,
    webhookUrl: WEBHOOK, webhookSecret: SECRET, backoffOpts: { jitter: 0 },
    ...listenerOpts,
  });
  return { dir, listener, store, fetch, clock, log };
}

const posts = (s) => s.fetch.calls.filter((c) => c.method === 'POST');
const statuses = (s) => posts(s).filter((c) => isStatuses(c.url));
const statusIds = (s) => statuses(s).map((c) => JSON.parse(c.body).message_id);
const events = (s, event) => s.log.lines.map((l) => JSON.parse(l)).filter((r) => r.event === event);

for (const { name, ackSender, allowedSenders, replyTo } of [
  { name: 'unset', allowedSenders: [SENDER] },
  { name: 'unset with a secondary sender listed first', allowedSenders: [SECONDARY, SENDER] },
  { name: 'blank', ackSender: '   ', allowedSenders: [SENDER] },
  { name: 'outside the allowlist', ackSender: STRANGER, allowedSenders: [SENDER] },
  { name: 'group: address', ackSender: GROUP_PREFIX, allowedSenders: [GROUP_PREFIX], replyTo: `user:${GROUP_PREFIX}` },
  { name: '@g.us address', ackSender: GROUP_DOMAIN, allowedSenders: [GROUP_DOMAIN] },
]) {
  test(`ACK_SENDER ${name} disables read and typing statuses and preserves forwarding`, async () => {
    const batch = allowedSenders.map((from, i) => message(`disabled-${i}`, from));
    const s = setup({ updates: () => updatesBody(batch, 16), allowedSenders, ackSender });
    const warnings = () => s.log.lines.map((l) => JSON.parse(l)).filter((r) => r.level === 'warn');
    const startupWarnings = warnings();
    await s.listener.pollOnce();

    const hooks = posts(s).filter((c) => isWebhook(c.url));
    assert.deepEqual(hooks.map((c) => JSON.parse(c.body)), batch.map(({ from, id }) => ({
      source: 'whatsapp-agent',
      update_id: id,
      from,
      reply_to: replyTo ?? from,
      kind: 'text',
      transcript_status: 'none',
      text: 'Test message',
      transcript: '',
      received_at: '2026-12-08T17:00:00.000Z',
      media: null,
    })));
    assert.equal(s.store.offset, '16');
    assert.equal(posts(s).filter((c) => isStatuses(c.url)).length, 0);
    assert.deepEqual(startupWarnings, [{
      level: 'warn', event: 'ack_disabled', reason: 'ACK_SENDER must be an allowlisted direct address',
    }]);
    assert.deepEqual(warnings(), startupWarnings);
  });
}

test('one exact read and typing status per new update ID beside its signed text webhook', async () => {
  const bare = SENDER.slice('user:'.length);
  const batch = [message('one'), message('two', bare), message('three'), message('four', bare)];
  for (const [ackSender, expectedPostUrls] of [
    [SENDER, [`${API}/statuses`, WEBHOOK, WEBHOOK, `${API}/statuses`, WEBHOOK, WEBHOOK]],
    [bare, [WEBHOOK, `${API}/statuses`, WEBHOOK, WEBHOOK, `${API}/statuses`, WEBHOOK]],
  ]) {
    const s = setup({
      updates: () => updatesBody(batch, 17),
      allowedSenders: [SENDER, bare], ackSender,
    });
    await s.listener.pollOnce();

    assert.deepEqual(posts(s).filter((c) => isWebhook(c.url)).map((c) => JSON.parse(c.body)),
      batch.map(({ from, id }) => ({
        source: 'whatsapp-agent',
        update_id: id,
        from,
        reply_to: SENDER,
        kind: 'text',
        transcript_status: 'none',
        text: 'Test message',
        transcript: '',
        received_at: '2026-12-08T17:00:00.000Z',
        media: null,
      })));
    for (const hook of posts(s).filter((c) => isWebhook(c.url))) {
      assert.ok(verifySignature(SECRET, hook.body, hook.headers['x-hub-signature-256']));
    }
    assert.equal(s.store.offset, '17');
    assert.deepEqual(posts(s).map((c) => c.url), expectedPostUrls);
    const statuses = posts(s).filter((c) => isStatuses(c.url));
    for (const status of statuses) {
      assert.equal(status.headers.authorization, `Bearer ${TOKEN}`);
      assert.equal(status.headers['content-type'], 'application/json');
    }
    assert.deepEqual(statuses.map((c) => JSON.parse(c.body)),
      batch.filter((m) => m.from === ackSender).map((m) => ({
        messaging_product: 'whatsapp',
        status: 'read',
        message_id: m.id,
        typing_indicator: { type: 'text' },
      })));
  }
});

test('a secondary allowed sender is forwarded without a status POST', async () => {
  const secondary = message('secondary', SECONDARY);
  const s = setup({
    updates: () => updatesBody([secondary], 23),
    allowedSenders: [SENDER, SECONDARY], ackSender: SENDER,
  });
  await s.listener.pollOnce();

  assert.deepEqual(posts(s).map((c) => c.url), [WEBHOOK]);
  assert.equal(JSON.parse(posts(s)[0].body).from, SECONDARY);
  assert.equal(s.store.offset, '23');
});

test('read and typing reach the API while the webhook is still pending', async (t) => {
  const inbound = message('pending-webhook');
  const response = Promise.withResolvers();
  const issued = Promise.withResolvers();
  const s = setup({
    updates: () => updatesBody([inbound], 41), ackSender: SENDER,
    webhook: () => {
      issued.resolve();
      return response.promise;
    },
  });
  t.after(() => s.listener.stop());
  const poll = s.listener.pollOnce();
  await issued.promise;
  await settle();
  const statusesWhilePending = statuses(s).length;
  const deliveredWhilePending = s.store.isKnown(inbound.id);
  const offsetWhilePending = s.store.offset;
  response.resolve(json(204));
  await poll;

  assert.equal(statusesWhilePending, 1);
  assert.equal(deliveredWhilePending, false);
  assert.equal(offsetWhilePending, null);
  assert.deepEqual(statusIds(s), [inbound.id]);
  assert.equal(new StateStore(s.dir).isKnown(inbound.id), true);
  assert.equal(new StateStore(s.dir).offset, '41');
});

test('a mixed batch forwards both allowed senders and posts a status for the explicit owner once', async () => {
  const batch = [message('mixed-secondary', SECONDARY), message('mixed-owner')];
  const s = setup({ updates: () => updatesBody(batch, 24), allowedSenders: [SECONDARY, SENDER], ackSender: SENDER });
  await s.listener.pollOnce();

  assert.deepEqual(posts(s).map((c) => c.url), [WEBHOOK, `${API}/statuses`, WEBHOOK]);
  assert.deepEqual(posts(s).filter((c) => isWebhook(c.url)).map((c) => JSON.parse(c.body).update_id), batch.map((m) => m.id));
  assert.equal(JSON.parse(posts(s)[1].body).message_id, batch[1].id);
  assert.ok(!s.log.lines.some((l) => JSON.parse(l).event === 'ack_disabled'));
});

test('an outgoing fromMe message with a fresh ID is forwarded without a status POST', async () => {
  const echo = { ...message('outgoing'), fromMe: true, text: { body: 'Outgoing test message' } };
  const s = setup({ updates: () => updatesBody([echo], 25), ackSender: SENDER });
  await s.listener.pollOnce();

  assert.deepEqual(posts(s).map((c) => c.url), [WEBHOOK]);
  const payload = JSON.parse(posts(s)[0].body);
  assert.equal(payload.update_id, echo.id);
  assert.equal(payload.text, echo.text.body);
  assert.equal(s.store.offset, '25');
});

test('a restart between the typing call and the forward still forwards the message, without a second typing call', async () => {
  const updates = () => updatesBody([message('redelivery')], 18);
  const first = setup({
    updates, ackSender: SENDER,
    webhook: (_url, _call, count) => {
      if (count === 2) first.listener.stop();
      return json(503);
    },
  });
  await first.listener.pollOnce();
  assert.equal(first.store.offset, null);
  assert.deepEqual(first.store.state.delivered, []);
  assert.deepEqual(first.store.state.acked, ['wamid.test-redelivery']);

  const restarted = setup({ dir: first.dir, updates, ackSender: SENDER });
  await restarted.listener.pollOnce();
  await restarted.listener.pollOnce();

  assert.deepEqual(posts(restarted).map((c) => c.url), [WEBHOOK]);
  assert.equal(posts(restarted)[0].body, posts(first).find((c) => isWebhook(c.url)).body);
  assert.equal(restarted.store.isKnown('wamid.test-redelivery'), true);
  assert.equal(restarted.store.offset, '18');
  assert.deepEqual(posts(first).map((c) => c.url), [`${API}/statuses`, WEBHOOK, WEBHOOK]);
});

for (const [failure, error] of [
  ['network error', new TypeError('fetch failed')],
  ['timeout', new DOMException('request timed out', 'TimeoutError')],
]) {
  test(`a webhook ${failure} sends one typing call and leaves delivery state unchanged`, async (t) => {
    const inbound = message('failed-webhook');
    const s = setup({
      updates: () => updatesBody([inbound], 42), ackSender: SENDER,
      webhook: (_url, _call, count) => {
        if (count === 2) s.listener.stop();
        throw error;
      },
    });
    t.after(() => s.listener.stop());
    await s.listener.pollOnce();

    assert.equal(s.fetch.calls.filter((c) => isWebhook(c.url)).length, 2);
    assert.deepEqual(statusIds(s), [inbound.id]);
    const persisted = new StateStore(s.dir);
    assert.deepEqual(persisted.state.delivered, []);
    assert.equal(persisted.offset, null);
  });
}

test('a delivered duplicate is skipped before posting a status even if its first status failed', async () => {
  const delivered = message('delivered-after-failed-status');
  const s = setup({
    updates: (_url, _call, count) => updatesBody([delivered], 25 + count),
    ackSender: SENDER,
    statusResponse: () => json(503),
  });
  await s.listener.pollOnce();
  assert.deepEqual(posts(s).map((c) => c.url), [`${API}/statuses`, WEBHOOK]);
  const persisted = new StateStore(s.dir);
  assert.equal(persisted.isKnown(delivered.id), true);
  assert.equal(persisted.offset, '26');
  assert.equal(s.store.isAcked(delivered.id), false);

  await s.listener.pollOnce();
  assert.deepEqual(posts(s).map((c) => c.url), [`${API}/statuses`, WEBHOOK]);
  assert.equal(s.store.offset, '27');
});

test('a synchronous ACK setup failure still persists delivery and allows the next poll', async () => {
  const inbound = message('ack-setup-failed');
  const s = setup({ updates: (_url, _call, n) => updatesBody(n === 1 ? [inbound] : [], 42 + n), ackSender: SENDER });
  s.store.isAcked = () => { throw new Error(PRIVATE_DETAIL); };
  await s.listener.pollOnce();
  assert.equal(new StateStore(s.dir).isKnown(inbound.id), true);
  assert.equal(new StateStore(s.dir).offset, '43');
  assert.deepEqual(events(s, 'ack_task_failed'), [{ level: 'warn', event: 'ack_task_failed' }]);
  assert.deepEqual(statuses(s), []);
  await s.listener.pollOnce();
  assert.equal(new StateStore(s.dir).offset, '44');
});

test('an unlisted sender receives no status POST and the offset advances', async () => {
  const s = setup({ updates: () => updatesBody([message('stranger', STRANGER)], 19), ackSender: SENDER });
  await s.listener.pollOnce();
  assert.deepEqual(posts(s), []);
  assert.equal(s.store.offset, '19');
});

test('a thrown status request error still forwards and logs safe diagnostics for both attempts', { timeout: 5_000 }, async () => {
  const failure = { status: 0, error_name: 'Error', error_code: null, timed_out: false, aborted: false, duration_ms: 0 };
  await assertForwardAfterFailedStatus(() => { throw new Error(PRIVATE_DETAIL); }, [failure, failure], { retry: true });
});

test('throwing error accessors still allow forwarding and safe diagnostics', async (t) => {
  const unhandled = [];
  const capture = (err) => unhandled.push(err);
  process.on('unhandledRejection', capture);
  t.after(() => process.off('unhandledRejection', capture));
  const failure = { status: 0, error_name: null, error_code: null, timed_out: false, aborted: false, duration_ms: 0 };
  await assertForwardAfterFailedStatus((_url, _call, count) => {
    const error = new Error(PRIVATE_DETAIL);
    if (count === 1) {
      Object.defineProperty(error, 'cause', { get() { throw new Error(PRIVATE_DETAIL); } });
    } else {
      error.cause = { get code() { throw new Error(PRIVATE_DETAIL); } };
    }
    throw error;
  }, [failure, failure], { retry: true });
  assert.equal(unhandled.length, 0);
});

test('an unexpected initial ack rejection logs only a fixed event and still forwards', async (t) => {
  const originalTimeout = AbortSignal.timeout;
  t.mock.method(AbortSignal, 'timeout', (ms) => {
    if (ms === 5_000) throw new Error(PRIVATE_DETAIL);
    return originalTimeout(ms);
  });
  const s = setup({ updates: () => updatesBody([message('unexpected-ack-error')], 20), ackSender: SENDER });
  t.after(() => s.listener.stop());
  await s.listener.pollOnce();
  await settle();
  assert.deepEqual(posts(s).map((c) => c.url), [WEBHOOK]);
  assert.deepEqual(events(s, 'ack_task_failed'), [{ level: 'warn', event: 'ack_task_failed' }]);
  assert.ok(!s.log.lines.join('\n').includes(PRIVATE_DETAIL));
});

test('a stalled status request times out after delivery and offset are saved', { timeout: 10_000 }, async (t) => {
  const clock = fakeClock();
  let statusSignal;
  let timedOut = false;
  const failed = Promise.withResolvers();
  const inbound = message('stalled-status');
  const s = setup({
    clock, updates: () => updatesBody([inbound], 20), ackSender: SENDER,
    statusResponse: async (_url, _call, count, { signal }) => {
      if (count === 2) return json(204);
      statusSignal = signal;
      try {
        // The ref'ed timer bounds the test if the client breaks the abort path.
        await delay(7_500, undefined, { signal });
      } catch (err) {
        timedOut = err.cause?.name === 'TimeoutError';
        clock.t += 5_000;
        throw err;
      } finally {
        failed.resolve();
      }
      return json(204);
    },
  });
  t.after(() => s.listener.stop());
  await s.listener.pollOnce();
  assert.equal(statusSignal?.aborted, false);
  const persisted = new StateStore(s.dir);
  assert.equal(persisted.isKnown(inbound.id), true);
  assert.equal(persisted.offset, '20');
  await failed.promise;
  await settle();
  assert.equal(timedOut, true);
  assert.deepEqual(posts(s).map((c) => c.url), [`${API}/statuses`, WEBHOOK, `${API}/statuses`]);
  assert.deepEqual(events(s, 'ack_failed'), [{
    level: 'warn', event: 'ack_failed', status: 0, error_name: 'AbortError',
    error_code: 'ABORT_ERR', timed_out: true, aborted: true, duration_ms: 5_000,
  }]);
});

test('the status request uses a five-second timeout', async (t) => {
  const timeouts = t.mock.method(AbortSignal, 'timeout');
  let statusTimeoutMs;
  const s = setup({
    updates: () => updatesBody([message('status-timeout')], 28),
    ackSender: SENDER,
    statusResponse: () => {
      statusTimeoutMs = timeouts.mock.calls.at(-1)?.arguments[0];
      return json(200, {});
    },
  });
  await s.listener.pollOnce();
  assert.equal(statusTimeoutMs, 5_000);
});

test('a 503 status response still forwards and logs only status', { timeout: 5_000 }, async () => {
  await assertForwardAfterFailedStatus(() => json(503, { detail: PRIVATE_DETAIL }), [{ status: 503 }]);
});

test('a 401 status response is logged without retrying', async () => {
  await assertForwardAfterFailedStatus(() => json(401, { detail: PRIVATE_DETAIL }), [{ status: 401 }]);
});

test('a TimeoutError is logged with its duration and retried exactly once', async () => {
  const clock = fakeClock();
  const failure = {
    status: 0, error_name: 'TimeoutError', error_code: null, timed_out: true, aborted: true, duration_ms: 5_000,
  };
  await assertForwardAfterFailedStatus(() => {
    clock.t += 5_000;
    throw new DOMException(PRIVATE_DETAIL, 'TimeoutError');
  }, [failure, failure], { retry: true, clock });
});

test('a transport failure logs the nested network code and a successful retry logs ack_sent', async () => {
  const s = await assertForwardAfterFailedStatus((_url, _call, count) => {
    if (count === 2) return json(204);
    throw Object.assign(new TypeError(PRIVATE_DETAIL, { cause: { code: 'ECONNRESET' } }), { code: 'ENOTFOUND' });
  }, [{
    status: 0, error_name: 'TypeError', error_code: 'ECONNRESET', timed_out: false, aborted: false, duration_ms: 0,
  }], { retry: true });
  assert.deepEqual(events(s, 'ack_sent'), [{ level: 'info', event: 'ack_sent', status: 204 }]);
  assert.equal(s.store.isAcked('wamid.test-failed-status'), true);
});

test('ACK failure logs exclude credentials, headers, bodies, and arbitrary error names and codes', async () => {
  const lines = [];
  const log = { ...createLogger({ write: (line) => lines.push(line) }), lines };
  const s = setup({
    updates: () => updatesBody([message('private-error')], 20), ackSender: SENDER, log,
    statusResponse: (_url, { body, headers }) => {
      throw Object.assign(new Error(PRIVATE_DETAIL), {
        name: TOKEN, headers, body, cause: { code: body, headers, message: PRIVATE_DETAIL },
      });
    },
  });
  await s.listener.pollOnce();
  await settle();
  const failures = events(s, 'ack_failed');
  assert.equal(failures.length, 2);
  for (const { ts, ...failure } of failures) {
    assert.ok(Number.isFinite(Date.parse(ts)));
    assert.deepEqual(failure, {
      level: 'warn', event: 'ack_failed', status: 0, error_name: null, error_code: null,
      timed_out: false, aborted: false, duration_ms: 0,
    });
  }
  for (const privateValue of [TOKEN, 'authorization', 'headers', 'body', 'message_id', PRIVATE_DETAIL]) {
    assert.equal(lines.some((line) => line.includes(privateValue)), false, 'private details must stay out of logs');
  }
});

test('a failed status POST never falls back to a text message', async () => {
  const s = setup({
    updates: () => updatesBody([message('no-text-reply')], 29),
    ackSender: SENDER,
    statusResponse: () => json(503),
  });
  await s.listener.pollOnce();
  assert.ok(posts(s).every((c) => !new URL(c.url).pathname.endsWith('/messages')));
  assert.deepEqual(posts(s).map((c) => c.url), [`${API}/statuses`, WEBHOOK]);
});

async function assertForwardAfterFailedStatus(statusResponse, failures, { retry = false, ...opts } = {}) {
  const s = setup({ updates: () => updatesBody([message('failed-status')], 20), ackSender: SENDER, statusResponse, ...opts });
  await s.listener.pollOnce();
  await settle();
  assert.equal(s.store.offset, '20');
  assert.deepEqual(posts(s).map((c) => c.url), [`${API}/statuses`, WEBHOOK, ...(retry ? [`${API}/statuses`] : [])]);
  assert.deepEqual(events(s, 'ack_failed'), failures.map((fields) => ({ level: 'warn', event: 'ack_failed', ...fields })));
  assert.ok(!s.log.lines.join('\n').includes(PRIVATE_DETAIL));
  s.listener.stop();
  return s;
}

test('the 13th status request is skipped while forwarding, and capacity returns after 60 seconds', async () => {
  const batch = Array.from({ length: 13 }, (_, i) => message(`limit-${i}`));
  const s = setup({
    updates: (_url, _call, count) => count === 1 ? updatesBody(batch, 21) : updatesBody([message('after-limit')], 22),
    ackSender: SENDER,
  });
  await s.listener.pollOnce();

  assert.deepEqual(posts(s).map((c) => c.url), [...Array(12).fill([`${API}/statuses`, WEBHOOK]).flat(), WEBHOOK]);
  assert.deepEqual(posts(s).filter((c) => isWebhook(c.url)).map((c) => JSON.parse(c.body).update_id), batch.map((m) => m.id));
  assert.equal(s.store.offset, '21');
  assert.deepEqual(s.clock.sleeps, []);
  assert.equal(s.log.lines.map((l) => JSON.parse(l)).filter((r) => r.event === 'ack skipped: rate limited').length, 1);

  s.clock.t += 60_000;
  await s.listener.pollOnce();
  assert.deepEqual(posts(s).slice(-2).map((c) => c.url), [`${API}/statuses`, WEBHOOK]);
  assert.equal(s.store.offset, '22');
});

function refreshClock(t) {
  const clock = fakeClock();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: clock.now() });
  clock.now = () => Date.now();
  return clock;
}

test('typing refresh repeats the eligible status every 20 seconds and leaves no timer at the five-minute cap', async (t) => {
  const clock = refreshClock(t);
  const timers = t.mock.method(globalThis, 'setTimeout');
  const s = setup({
    clock, updates: () => updatesBody([
      message('typing'), message('secondary-typing', SECONDARY), { ...message('outgoing-typing'), fromMe: true },
    ], 30),
    allowedSenders: [SENDER, SECONDARY], ackSender: SENDER,
  });
  t.after(() => s.listener.stop());
  await s.listener.pollOnce();
  await settle();
  const original = statuses(s)[0];
  assert.ok(original);
  t.mock.timers.tick(19_999);
  assert.equal(statuses(s).length, 1);
  t.mock.timers.tick(1);
  await settle();
  assert.deepEqual(statuses(s), [original, original]);

  for (let seconds = 40; seconds <= 300; seconds += 20) {
    t.mock.timers.tick(20_000);
    await settle();
    assert.equal(statuses(s).length, Math.min(15, 1 + seconds / 20));
  }
  assert.deepEqual(statuses(s), Array(15).fill(original));
  assert.equal(timers.mock.callCount(), 14, 'only the 14 refresh timers before the cap were scheduled');
  t.mock.timers.tick(60_000);
  await settle();
  assert.equal(statuses(s).length, 15);
});

test('a newer successful ack replaces the previous refresh timer in the chat', async (t) => {
  const clock = refreshClock(t);
  const older = message('older-typing');
  const newer = message('newer-typing');
  const s = setup({
    clock, ackSender: SENDER,
    updates: (_url, _call, count) => updatesBody([count === 1 ? older : newer], 30 + count),
  });
  t.after(() => s.listener.stop());
  await s.listener.pollOnce();
  await settle();
  t.mock.timers.tick(10_000);
  await s.listener.pollOnce();
  await settle();

  t.mock.timers.tick(10_000);
  await settle();
  assert.deepEqual(statusIds(s), [older.id, newer.id]);
  t.mock.timers.tick(10_000);
  await settle();
  assert.deepEqual(statusIds(s), [older.id, newer.id, newer.id]);
});

test('a late successful older ack persists without replacing the newer refresh', async (t) => {
  const clock = refreshClock(t);
  const older = message('late-older-typing');
  const newer = message('early-newer-typing');
  const response = Promise.withResolvers();
  const s = setup({
    clock, ackSender: SENDER,
    updates: () => updatesBody([older, newer], 35),
    statusResponse: (_url, _call, count) => count === 1 ? response.promise : json(204),
  });
  t.after(() => s.listener.stop());
  await s.listener.pollOnce();
  await settle();
  assert.equal(s.store.isAcked(newer.id), true);
  assert.equal(s.store.isAcked(older.id), false);
  t.mock.timers.tick(1_000);
  response.resolve(json(204));
  await settle();
  assert.equal(s.store.isAcked(older.id), true);

  t.mock.timers.tick(19_000);
  await settle();
  t.mock.timers.tick(1_000);
  await settle();
  assert.deepEqual(statusIds(s), [older.id, newer.id, newer.id]);
});

test('a late refresh uses only the time left before the typing cap on each attempt', async (t) => {
  const clock = refreshClock(t);
  const timeouts = t.mock.method(AbortSignal, 'timeout', (ms) => {
    const timer = new AbortController();
    setTimeout(() => timer.abort(new DOMException('Test request timed out', 'TimeoutError')), ms).unref();
    return timer.signal;
  });
  const firstRefresh = Promise.withResolvers();
  let retrySignal;
  const s = setup({
    clock, ackSender: SENDER, updates: () => updatesBody([message('near-typing-cap')], 36),
    statusResponse: (_url, _call, count, { signal }) => {
      if (count === 2) return firstRefresh.promise;
      if (count === 3) {
        retrySignal = signal;
        return new Promise((_, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      }
      return json(204);
    },
  });
  t.after(() => s.listener.stop());
  await s.listener.pollOnce();
  await settle();
  t.mock.timers.tick(299_000);
  await settle();
  assert.equal(statuses(s).length, 2);
  assert.equal(timeouts.mock.calls.at(-1).arguments[0], 1_000);

  t.mock.timers.tick(500);
  firstRefresh.reject(new Error(PRIVATE_DETAIL));
  await settle();
  assert.equal(statuses(s).length, 3);
  assert.equal(timeouts.mock.calls.at(-1).arguments[0], 500);

  t.mock.timers.tick(499);
  assert.equal(retrySignal.aborted, false);
  t.mock.timers.tick(1);
  await settle();
  assert.equal(retrySignal.aborted, true);
  t.mock.timers.tick(20_000);
  await settle();
  assert.equal(statuses(s).length, 3);
});

test('listener shutdown clears the scheduled typing refresh timer', async (t) => {
  const clock = refreshClock(t);
  const timers = t.mock.method(globalThis, 'setTimeout');
  const cleared = t.mock.method(globalThis, 'clearTimeout');
  const s = setup({ clock, updates: () => updatesBody([message('stop-typing')], 31), ackSender: SENDER });
  await s.listener.pollOnce();
  await settle();
  assert.equal(timers.mock.callCount(), 1);
  const timer = timers.mock.calls[0].result;
  s.listener.stop();
  assert.ok(cleared.mock.calls.some(({ arguments: args }) => args[0] === timer));
  t.mock.timers.tick(300_000);
  await settle();
  assert.equal(statuses(s).length, 1);
  assert.equal(timers.mock.callCount(), 1);
});

test('shutdown aborts a pending refresh without retrying or rescheduling it', async (t) => {
  const clock = refreshClock(t);
  let refreshSignal;
  const s = setup({
    clock, updates: () => updatesBody([message('abort-refresh')], 32), ackSender: SENDER,
    statusResponse: (_url, _call, count, { signal }) => {
      if (count === 1) return json(204);
      refreshSignal = signal;
      return new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    },
  });
  t.after(() => s.listener.stop());
  await s.listener.pollOnce();
  await settle();
  t.mock.timers.tick(20_000);
  assert.equal(refreshSignal?.aborted, false);
  s.listener.stop();
  await settle();
  assert.equal(refreshSignal.aborted, true);
  assert.equal(events(s, 'ack_failed')[0]?.aborted, true);
  t.mock.timers.tick(300_000);
  await settle();
  assert.equal(statuses(s).length, 2);
});

test('run waits for an aborted refresh to settle before logging listener_stopped', { timeout: 5_000 }, async (t) => {
  const clock = refreshClock(t);
  const refresh = Promise.withResolvers();
  let refreshSignal;
  const s = setup({
    clock, ackSender: SENDER,
    updates: (_url, _call, count, { signal }) => {
      if (count === 1) return updatesBody([message('drain-refresh')], 37);
      return new Promise((resolve) => {
        signal.addEventListener('abort', () => resolve(json(204)), { once: true });
      });
    },
    statusResponse: (_url, _call, count, { signal }) => {
      if (count === 1) return json(204);
      refreshSignal = signal;
      return refresh.promise;
    },
  });
  t.after(() => s.listener.stop());
  const run = s.listener.run();
  await settle();
  t.mock.timers.tick(20_000);
  assert.equal(refreshSignal?.aborted, false);

  s.listener.stop();
  await settle();
  const stoppedBeforeRefreshSettled = events(s, 'listener_stopped').length;
  refresh.reject(refreshSignal.reason);
  await run;
  assert.equal(refreshSignal.aborted, true);
  assert.equal(stoppedBeforeRefreshSettled, 0);
  assert.equal(events(s, 'ack_failed')[0]?.aborted, true);
  assert.equal(JSON.parse(s.log.lines.at(-1)).event, 'listener_stopped');
});

test('shutdown after a confirmed initial status still persists its message ID', async (t) => {
  const clock = refreshClock(t);
  const inbound = message('persist-on-stop');
  const response = Promise.withResolvers();
  const s = setup({
    clock, ackSender: SENDER, updates: () => updatesBody([inbound], 38),
    statusResponse: () => response.promise,
  });
  t.after(() => s.listener.stop());
  await s.listener.pollOnce();
  response.resolve({
    get status() {
      // Stop after sendStatus receives the 204 and before acknowledge resumes.
      queueMicrotask(() => queueMicrotask(() => s.listener.stop()));
      return 204;
    },
  });
  await settle();
  assert.equal(s.listener.signal.aborted, true);
  assert.equal(new StateStore(s.dir).isAcked(inbound.id), true);
  t.mock.timers.tick(20_000);
  await settle();
  assert.deepEqual(statusIds(s), [inbound.id]);
});

test('typing refreshes skip attempts when the rolling status limit is full and resume when it clears', async (t) => {
  const clock = refreshClock(t);
  const batch = Array.from({ length: 12 }, (_, i) => message(`refresh-limit-${i}`));
  const s = setup({
    clock, updates: () => updatesBody(batch, 33), ackSender: SENDER,
    statusResponse: (_url, _call, count) => json(count === 1 ? 204 : 503),
  });
  t.after(() => s.listener.stop());
  await s.listener.pollOnce();
  await settle();
  assert.equal(statuses(s).length, 12);
  for (let i = 1; i <= 2; i++) {
    t.mock.timers.tick(20_000);
    await settle();
    assert.equal(statuses(s).length, 12);
    assert.equal(events(s, 'ack skipped: rate limited').length, i);
  }
  t.mock.timers.tick(20_000);
  await settle();
  assert.equal(statuses(s).length, 13);
  assert.deepEqual(statuses(s).at(-1), statuses(s)[0]);
  assert.equal(s.store.offset, '33');
});

test('transport retries consume the same rolling status limit as initial attempts', async () => {
  const batch = Array.from({ length: 12 }, (_, i) => message(`retry-limit-${i}`));
  const s = setup({
    updates: () => updatesBody(batch, 34), ackSender: SENDER,
    statusResponse: (_url, _call, count) => {
      if (count === 12) throw new TypeError(PRIVATE_DETAIL);
      return json(503);
    },
  });
  await s.listener.pollOnce();
  await settle();
  assert.equal(statuses(s).length, 12);
  assert.equal(events(s, 'ack skipped: rate limited').length, 1);
  assert.equal(posts(s).filter((c) => isWebhook(c.url)).length, 12);
  assert.equal(s.store.offset, '34');
});

test('a refresh leaves four slots for initial acks in the shared window', async (t) => {
  const clock = refreshClock(t);
  const initial = Array.from({ length: 7 }, (_, i) => message(`refresh-pressure-${i}`));
  const fresh = Array.from({ length: 4 }, (_, i) => message(`fresh-under-refresh-pressure-${i}`));
  const s = setup({
    clock, ackSender: SENDER,
    updates: (_url, _call, count) => updatesBody(count === 1 ? initial : fresh, 38 + count),
    statusResponse: (_url, _call, count) => json(count === 1 || count >= 9 ? 204 : 503),
  });
  t.after(() => s.listener.stop());
  await s.listener.pollOnce();
  await settle();
  t.mock.timers.tick(20_000);
  await settle();
  assert.equal(statuses(s).length, 8);
  t.mock.timers.tick(20_000);
  await settle();
  await s.listener.pollOnce();
  await settle();
  assert.deepEqual(statusIds(s).slice(7), [initial[0].id, ...fresh.map((msg) => msg.id)]);
  assert.equal(fresh.every((msg) => s.store.isAcked(msg.id)), true);
});

test('transport retries leave capacity for fresh initial acks', async (t) => {
  const initial = Array.from({ length: 4 }, (_, i) => message(`retry-pressure-${i}`));
  const fresh = Array.from({ length: 4 }, (_, i) => message(`fresh-under-retry-pressure-${i}`));
  const s = setup({
    ackSender: SENDER,
    updates: (_url, _call, count) => updatesBody(count === 1 ? initial : fresh, 40 + count),
    statusResponse: (_url, { body }) => {
      const { message_id: id } = JSON.parse(body);
      if (initial.some((msg) => msg.id === id) || id === fresh[0].id) throw new TypeError(PRIVATE_DETAIL);
      return json(204);
    },
  });
  t.after(() => s.listener.stop());
  await s.listener.pollOnce();
  await settle();
  assert.equal(statuses(s).length, 8);
  await s.listener.pollOnce();
  await settle();
  assert.deepEqual(statusIds(s).slice(8), fresh.map((msg) => msg.id));
  assert.equal(fresh.every((msg) => s.store.isKnown(msg.id)), true);
  assert.equal(fresh.slice(1).every((msg) => s.store.isAcked(msg.id)), true);
});

const MEDIA_URL = 'https://lookaside.fbsbx.com/test-voice';
const isMedia = (u) => u === `${API}/media/test-voice`;
const voice = (id) => ({
  from: SENDER, id: `wamid.test-${id}`, timestamp: '1796749200', type: 'audio',
  audio: { id: 'test-voice', mime_type: 'audio/ogg' },
});

test('typing starts while a voice note is still downloading', async (t) => {
  const inbound = voice('downloading');
  const download = Promise.withResolvers();
  const s = setup({
    updates: () => updatesBody([inbound], 50), ackSender: SENDER, routes: [[isMedia, () => download.promise]],
  });
  t.after(() => s.listener.stop());
  const poll = s.listener.pollOnce();
  await settle();
  const early = posts(s).map((c) => c.url);
  download.resolve(json(404));
  await poll;

  assert.deepEqual(early, [`${API}/statuses`]);
  assert.deepEqual(statusIds(s), [inbound.id]);
  assert.equal(JSON.parse(posts(s).at(-1).body).media.omitted_reason, 'download_failed');
  assert.equal(s.store.offset, '50');
});

test('typing starts while a voice note is still being transcribed', async (t) => {
  const inbound = voice('transcribing');
  const started = Promise.withResolvers();
  const transcript = Promise.withResolvers();
  const s = setup({
    updates: () => updatesBody([inbound], 51), ackSender: SENDER,
    routes: [
      [isMedia, () => json(200, { url: MEDIA_URL, mime_type: 'audio/ogg' })],
      [(u) => u === MEDIA_URL, () => new Response('fake voice bytes')],
    ],
    transcriber: { enabled: true, transcribe: () => { started.resolve(); return transcript.promise; } },
  });
  t.after(() => s.listener.stop());
  const poll = s.listener.pollOnce();
  await started.promise;
  const early = posts(s).map((c) => c.url);
  transcript.resolve('Test transcript');
  await poll;

  assert.deepEqual(early, [`${API}/statuses`]);
  assert.deepEqual(statusIds(s), [inbound.id]);
  assert.equal(JSON.parse(posts(s).at(-1).body).transcript, 'Test transcript');
  assert.equal(s.store.offset, '51');
});

test('a typing call that never answers does not delay the forward or the offset', async (t) => {
  const inbound = message('hung-typing');
  const s = setup({
    updates: () => updatesBody([inbound], 52), ackSender: SENDER,
    statusResponse: (_url, _call, _count, { signal }) => new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }),
  });
  t.after(() => s.listener.stop());
  await s.listener.pollOnce();
  assert.deepEqual(posts(s).map((c) => c.url), [`${API}/statuses`, WEBHOOK]);
  assert.equal(s.store.isAcked(inbound.id), false);
  assert.equal(s.store.isKnown(inbound.id), true);
  assert.equal(s.store.offset, '52');
});

test('webhook retries send one initial typing call, and refresh stops at the limit while the forward is still pending', async (t) => {
  const clock = refreshClock(t);
  const inbound = message('retrying-forward');
  const held = Promise.withResolvers();
  const s = setup({
    clock, updates: () => updatesBody([inbound], 53), ackSender: SENDER, typingMaxSeconds: 60,
    webhook: (_url, _call, count) => count < 4 ? json(503) : held.promise,
    sleep: async () => {},
  });
  t.after(() => s.listener.stop());
  const poll = s.listener.pollOnce();
  await settle();
  assert.equal(posts(s).filter((c) => isWebhook(c.url)).length, 4);
  assert.deepEqual(statusIds(s), [inbound.id]);
  for (let i = 0; i < 6; i++) {
    t.mock.timers.tick(20_000);
    await settle();
  }
  assert.equal(statuses(s).length, 3, 'initial call plus refreshes at 20 s and 40 s');
  assert.equal(s.store.offset, null);
  held.resolve(json(204));
  await poll;
  assert.equal(statuses(s).length, 3);
  assert.equal(s.store.offset, '53');
});

for (const [typingMaxSeconds, expected] of [[undefined, 15], [0, 1], [20, 1], [50, 3], [300, 15]]) {
  test(`a typing limit of ${typingMaxSeconds ?? 'the default'} sends ${expected} status calls in total`, async (t) => {
    const clock = refreshClock(t);
    const s = setup({
      clock, updates: () => updatesBody([message('typing-limit')], 54), ackSender: SENDER, typingMaxSeconds,
    });
    t.after(() => s.listener.stop());
    await s.listener.pollOnce();
    await settle();
    for (let i = 0; i < 20; i++) {
      t.mock.timers.tick(20_000);
      await settle();
    }
    assert.equal(statuses(s).length, expected);
  });
}

test('shutdown while the webhook and typing call are both pending ends cleanly and forwards after a restart', { timeout: 5_000 }, async () => {
  const inbound = message('stop-both');
  const updates = () => updatesBody([inbound], 55);
  const hang = (_url, _call, _count, { signal }) => new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
  const first = setup({ updates, ackSender: SENDER, webhook: hang, statusResponse: hang });
  // The first ever start skips messages older than itself; this one is not a backlog message.
  first.store.commit((state) => { state.startedAt = 1; });
  const run = first.listener.run();
  await settle();
  assert.equal(posts(first).length, 2);
  first.listener.stop();
  await run;
  assert.equal(JSON.parse(first.log.lines.at(-1)).event, 'listener_stopped');
  assert.equal(statuses(first).length, 1);
  assert.equal(new StateStore(first.dir).offset, null);

  const restarted = setup({ dir: first.dir, updates, ackSender: SENDER });
  await restarted.listener.pollOnce();
  assert.deepEqual(posts(restarted).filter((c) => isWebhook(c.url)).map((c) => JSON.parse(c.body).update_id), [inbound.id]);
  assert.equal(restarted.store.offset, '55');
});

test('a backlog message skipped by START_MODE=new gets no typing call', async () => {
  const s = setup({ updates: () => updatesBody([message('backlog')], 56), ackSender: SENDER });
  s.store.commit((state) => { state.startedAt = 1796749201; });
  await s.listener.pollOnce();
  assert.deepEqual(posts(s), []);
  assert.equal(s.store.offset, '56');
});

const SENT_AT = 1796749200; // textMsg's default timestamp
const receipt = (id, { at = SENT_AT + 5, status = 'delivered', to = SENDER } = {}) =>
  ({ id: `wamid.out-${id}`, status, recipient_id: to, timestamp: String(at) });

/** An updates response with one entry per { messages, statuses }, in order. */
function changesBody(changes, nextOffset) {
  return json(200, { entry: changes.map((value) => ({ changes: [{ value }] })), next_offset: nextOffset });
}

/** Poll once per batch, then report which messages are refreshed 20 s later. */
async function refreshedAfter(t, batches, opts = {}) {
  const clock = refreshClock(t);
  const s = setup({
    clock, ackSender: SENDER, typingStopOnReply: true,
    updates: (_url, _call, count) => changesBody(batches[count - 1], 60 + count), ...opts,
  });
  t.after(() => s.listener.stop());
  for (let i = 1; i <= batches.length; i++) {
    await s.listener.pollOnce();
    await settle();
    assert.equal(s.store.offset, String(60 + i));
  }
  const initial = statuses(s).length;
  t.mock.timers.tick(20_000);
  await settle();
  return { s, refreshed: statusIds(s).slice(initial) };
}

/** Three refresh intervals, one at a time: one big tick would jump past the typing deadline. */
async function tickRefreshes(t) {
  for (let i = 0; i < 3; i++) {
    t.mock.timers.tick(20_000);
    await settle();
  }
}

const stops = (s) => events(s, 'typing_stopped');
const STOPPED = { level: 'info', event: 'typing_stopped', reason: 'reply_receipt' };

for (const status of ['delivered', 'read']) {
  test(`a "${status}" receipt for a new reply stops the typing refresh and logs only the reason`, async (t) => {
    const { s, refreshed } = await refreshedAfter(t, [
      [{ messages: [message('answered')] }], [{ statuses: [receipt('answer', { status })] }],
    ]);
    assert.deepEqual(refreshed, []);
    assert.deepEqual(stops(s), [STOPPED]);
    await tickRefreshes(t);
    assert.equal(statuses(s).length, 1);
  });
}

test('a receipt keeps typing refreshing while the stop setting is off, which is the default', async (t) => {
  const inbound = message('setting-off');
  const { s, refreshed } = await refreshedAfter(t, [
    [{ messages: [inbound] }], [{ statuses: [receipt('answer')] }],
  ], { typingStopOnReply: undefined });
  assert.deepEqual(refreshed, [inbound.id]);
  assert.deepEqual(stops(s), []);
});

test('a receipt from the same second as the message stops the refresh', async (t) => {
  const { refreshed } = await refreshedAfter(t, [
    [{ messages: [message('same-second')] }], [{ statuses: [receipt('answer', { at: SENT_AT })] }],
  ]);
  assert.deepEqual(refreshed, []);
});

for (const [name, statusList] of [
  ['older than the message', [receipt('earlier', { at: SENT_AT - 1 })]],
  ['for another recipient', [receipt('other', { to: SECONDARY })]],
]) {
  test(`a receipt ${name} keeps typing refreshing`, async (t) => {
    const inbound = message('unrelated-receipt');
    const { s, refreshed } = await refreshedAfter(t, [[{ messages: [inbound] }], [{ statuses: statusList }]]);
    assert.deepEqual(refreshed, [inbound.id]);
    assert.deepEqual(stops(s), []);
  });
}

test('a late "read" of an earlier answer keeps typing refreshing for the next message', async (t) => {
  const next = { ...message('next-question'), timestamp: String(SENT_AT + 10) };
  const { s, refreshed } = await refreshedAfter(t, [
    [{ messages: [message('first-question')] }],
    [{ statuses: [receipt('first-answer')] }],
    [{ messages: [next] }],
    [{ statuses: [receipt('first-answer', { at: SENT_AT + 12, status: 'read' })] }],
  ]);
  assert.deepEqual(refreshed, [next.id]);
  assert.equal(stops(s).length, 1);
});

test('a "read" is late even when the first receipt was too old to stop anything', async (t) => {
  const inbound = message('after-old-answer');
  const { refreshed } = await refreshedAfter(t, [
    [{ statuses: [receipt('old-answer', { at: SENT_AT - 5 })] }],
    [{ messages: [inbound] }],
    [{ statuses: [receipt('old-answer', { status: 'read' })] }],
  ]);
  assert.deepEqual(refreshed, [inbound.id]);
});

test('the set of seen outbound ids is bounded and drops the oldest first', async (t) => {
  const old = Array.from({ length: 1_001 }, (_, i) => receipt(`old-${i}`, { at: SENT_AT - 5 }));
  const inbound = message('bounded');
  const recent = await refreshedAfter(t, [
    [{ statuses: old }], [{ messages: [inbound] }], [{ statuses: [receipt('old-1', { status: 'read' })] }],
  ]);
  assert.deepEqual(recent.refreshed, [inbound.id]);
  t.mock.timers.reset();
  const dropped = await refreshedAfter(t, [
    [{ statuses: old }], [{ messages: [inbound] }], [{ statuses: [receipt('old-0', { status: 'read' })] }],
  ]);
  assert.deepEqual(dropped.refreshed, []);
});

for (const [name, batch, stopped] of [
  ['before its message', [{ statuses: [receipt('a')] }, { messages: [message('b')] }], false],
  ['after its message', [{ messages: [message('b')] }, { statuses: [receipt('a')] }], true],
  ['beside its message, one second newer', [{ messages: [message('b')], statuses: [receipt('a', { at: SENT_AT + 1 })] }], true],
  // Nothing shows which came first, so typing stays on.
  ['beside its message, from the same second', [{ messages: [message('b')], statuses: [receipt('a', { at: SENT_AT })] }], false],
]) {
  test(`one batch with a receipt ${name} ${stopped ? 'stops' : 'keeps'} the refresh`, async (t) => {
    const { s, refreshed } = await refreshedAfter(t, [batch]);
    assert.deepEqual(statusIds(s)[0], 'wamid.test-b', 'the first typing call is always sent');
    assert.deepEqual(refreshed, stopped ? [] : ['wamid.test-b']);
    assert.deepEqual(stops(s), stopped ? [STOPPED] : []);
    assert.equal(posts(s).filter((c) => isWebhook(c.url)).length, 1);
  });
}

test('a receipt between two messages in one batch leaves the newer message refreshing', async (t) => {
  const newer = message('newer');
  const { refreshed } = await refreshedAfter(t, [
    [{ messages: [message('older')] }, { statuses: [receipt('older-answer')] }, { messages: [newer] }],
  ]);
  assert.deepEqual(refreshed, [newer.id]);
});

test('a newer message starts its own typing after a stop', async (t) => {
  const newer = { ...message('after-stop'), timestamp: String(SENT_AT + 10) };
  const { s, refreshed } = await refreshedAfter(t, [
    [{ messages: [message('stopped')] }], [{ statuses: [receipt('answer')] }], [{ messages: [newer] }],
  ]);
  assert.deepEqual(statusIds(s), ['wamid.test-stopped', newer.id, newer.id]);
  assert.deepEqual(refreshed, [newer.id]);
});

test('malformed receipts are ignored and never mark an outbound id as seen', async (t) => {
  const inbound = message('malformed');
  const good = receipt('answer');
  const bad = [
    null, 7, 'text', [], {}, { ...good, id: undefined }, { ...good, id: '' }, { ...good, id: 5 },
    { ...good, status: 'failed' }, { ...good, status: undefined }, { ...good, recipient_id: undefined },
    ...[undefined, null, '', 'soon', '-1', '0', '1e10', [good.timestamp], {}].map((timestamp) => ({ ...good, timestamp })),
  ];
  const { s, refreshed } = await refreshedAfter(t, [
    [{ messages: [inbound] }],
    [{ statuses: bad }, ...[null, 'text', 7, {}, true].map((value) => ({ statuses: value })), {}],
  ]);
  assert.deepEqual(refreshed, [inbound.id]);
  assert.deepEqual(stops(s), []);
  // The same outbound id still counts once a valid receipt arrives.
  s.fetch.calls.length = 0;
  const next = setup({
    clock: s.clock, ackSender: SENDER, typingStopOnReply: true,
    updates: (_url, _call, count) => changesBody([[{ messages: [inbound] }], [{ statuses: bad }], [{ statuses: [good] }]][count - 1], count),
  });
  t.after(() => next.listener.stop());
  for (let i = 0; i < 3; i++) await next.listener.pollOnce();
  await settle();
  assert.deepEqual(stops(next), [STOPPED]);
});

test('malformed statuses beside a message do not affect its forward or offset', async (t) => {
  const inbound = message('beside-malformed');
  const { s, refreshed } = await refreshedAfter(t, [[{ messages: [inbound], statuses: { length: 1 } }]]);
  assert.equal(posts(s).filter((c) => isWebhook(c.url)).length, 1);
  assert.deepEqual(refreshed, [inbound.id]);
});

test('a message without a usable timestamp keeps refreshing, since no receipt can be shown to be newer', async (t) => {
  const inbound = { ...message('no-timestamp'), timestamp: undefined };
  const { refreshed } = await refreshedAfter(t, [[{ messages: [inbound] }], [{ statuses: [receipt('answer')] }]]);
  assert.deepEqual(refreshed, [inbound.id]);
});

test('a stop during the first typing call lets it finish but keeps the refresh from starting', async (t) => {
  const clock = refreshClock(t);
  const inbound = message('in-flight');
  const response = Promise.withResolvers();
  let firstSignal;
  const s = setup({
    clock, ackSender: SENDER, typingStopOnReply: true,
    updates: (_url, _call, count) => changesBody([count === 1 ? { messages: [inbound] } : { statuses: [receipt('answer')] }], count),
    statusResponse: (_url, _call, _count, { signal }) => { firstSignal = signal; return response.promise; },
  });
  t.after(() => s.listener.stop());
  await s.listener.pollOnce();
  await s.listener.pollOnce();
  assert.deepEqual(stops(s), [STOPPED]);
  assert.equal(firstSignal.aborted, false);
  response.resolve(json(204));
  await settle();
  assert.equal(s.store.isAcked(inbound.id), true);
  await tickRefreshes(t);
  assert.deepEqual(statusIds(s), [inbound.id]);
});

test('a stop aborts a refresh that is in flight and schedules no other', async (t) => {
  const clock = refreshClock(t);
  let refreshSignal;
  const s = setup({
    clock, ackSender: SENDER, typingStopOnReply: true,
    updates: (_url, _call, count) => changesBody([count === 1 ? { messages: [message('mid-refresh')] } : { statuses: [receipt('answer')] }], count),
    statusResponse: (_url, _call, count, { signal }) => {
      if (count === 1) return json(204);
      refreshSignal = signal;
      return new Promise((_, reject) => { signal.addEventListener('abort', () => reject(signal.reason), { once: true }); });
    },
  });
  t.after(() => s.listener.stop());
  await s.listener.pollOnce();
  await settle();
  t.mock.timers.tick(20_000);
  assert.equal(refreshSignal?.aborted, false);
  await s.listener.pollOnce();
  assert.equal(refreshSignal.aborted, true);
  await settle();
  await tickRefreshes(t);
  assert.equal(statuses(s).length, 2);
});

test('a receipt takes effect while the webhook is still pending, and the forward finishes as usual', async (t) => {
  const clock = refreshClock(t);
  const older = message('waiting-older');
  const held = message('held-forward', SECONDARY);
  const webhook = Promise.withResolvers();
  const s = setup({
    clock, ackSender: SENDER, allowedSenders: [SENDER, SECONDARY], typingStopOnReply: true,
    updates: (_url, _call, count) => changesBody(count === 1 ? [{ messages: [older] }]
      : [{ messages: [held] }, { statuses: [receipt('answer')] }], 70 + count),
    webhook: (_url, _call, count) => count === 1 ? json(204) : webhook.promise,
  });
  t.after(() => s.listener.stop());
  await s.listener.pollOnce();
  await settle();
  const poll = s.listener.pollOnce();
  await settle();
  t.mock.timers.tick(20_000);
  await settle();
  assert.deepEqual(statusIds(s), [older.id], 'no refresh although the receipt is behind a pending forward');
  assert.equal(s.store.isKnown(held.id), false);
  assert.equal(s.store.offset, '71');
  webhook.resolve(json(204));
  await poll;
  assert.equal(s.store.isKnown(held.id), true);
  assert.equal(s.store.offset, '72');
});

test('a receipt behind its own message stops the refresh while that forward is still pending', async (t) => {
  const clock = refreshClock(t);
  const inbound = message('own-forward-pending');
  const webhook = Promise.withResolvers();
  const s = setup({
    clock, ackSender: SENDER, typingStopOnReply: true, webhook: () => webhook.promise,
    updates: () => changesBody([{ messages: [inbound] }, { statuses: [receipt('answer')] }], 80),
  });
  t.after(() => s.listener.stop());
  const poll = s.listener.pollOnce();
  await settle();
  t.mock.timers.tick(20_000);
  await settle();
  assert.deepEqual(statusIds(s), [inbound.id]);
  assert.equal(s.store.offset, null);
  webhook.resolve(json(204));
  await poll;
  assert.equal(s.store.offset, '80');
});

test('a receipt scan that fails does not hold back messages listed before the bad part', async (t) => {
  const inbound = message('scan-failure');
  const s = setup({
    ackSender: SENDER, typingStopOnReply: true,
    updates: () => json(200, { entry: [{ changes: [{ value: { messages: [inbound] } }] }, { changes: 5 }], next_offset: 90 }),
  });
  t.after(() => s.listener.stop());
  await assert.rejects(s.listener.pollOnce(), TypeError); // As without the setting: the offset stays put.
  assert.equal(s.store.isKnown(inbound.id), true);
  assert.equal(s.store.offset, null);
  assert.deepEqual(events(s, 'receipt_scan_failed'), [{ level: 'warn', event: 'receipt_scan_failed' }]);
});

test('a malformed statuses list does not hide a valid receipt in the same batch', async (t) => {
  const malformed = [null, 'text', 7, {}, true].map((value) => ({ statuses: value }));
  const { s, refreshed } = await refreshedAfter(t, [
    [{ messages: [message('hidden')] }], [...malformed, { statuses: [null, receipt('answer')] }],
  ]);
  assert.deepEqual(refreshed, []);
  assert.deepEqual(events(s, 'receipt_scan_failed'), []);
});
