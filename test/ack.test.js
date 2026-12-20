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
  allowedSenders = [SENDER], ackSender, clock = fakeClock(), log = memLogger(),
}) {
  const fetch = mockFetch([[isUpdates, updates], [isStatuses, statusResponse], [isWebhook, webhook]]);
  const store = new StateStore(dir);
  const wa = createWhatsAppClient({ token: TOKEN, apiBase: API, fetch });
  const listener = createListener({
    wa, store, log, fetch, now: clock.now, sleep: clock.sleep, allowedSenders, ackSender,
    webhookUrl: WEBHOOK, webhookSecret: SECRET, backoffOpts: { jitter: 0 },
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

test('one exact read and typing status per new update ID after its signed text webhook', async () => {
  const bare = SENDER.slice('user:'.length);
  const batch = [message('one'), message('two', bare), message('three'), message('four', bare)];
  for (const [ackSender, expectedPostUrls] of [
    [SENDER, [WEBHOOK, `${API}/statuses`, WEBHOOK, WEBHOOK, `${API}/statuses`, WEBHOOK]],
    [bare, [WEBHOOK, WEBHOOK, `${API}/statuses`, WEBHOOK, WEBHOOK, `${API}/statuses`]],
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

test('read and typing wait for the in-flight webhook to complete with 2xx', async (t) => {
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

  assert.equal(statusesWhilePending, 0);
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

  assert.deepEqual(posts(s).map((c) => c.url), [WEBHOOK, WEBHOOK, `${API}/statuses`]);
  assert.deepEqual(posts(s).filter((c) => isWebhook(c.url)).map((c) => JSON.parse(c.body).update_id), batch.map((m) => m.id));
  assert.equal(JSON.parse(posts(s)[2].body).message_id, batch[1].id);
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

test('redelivery after an interrupted webhook acknowledges only after successful delivery across a restart', async () => {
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
  assert.deepEqual(first.store.state.acked, []);

  const restarted = setup({ dir: first.dir, updates, ackSender: SENDER });
  await restarted.listener.pollOnce();
  await restarted.listener.pollOnce();

  assert.deepEqual(posts(restarted).map((c) => c.url), [WEBHOOK, `${API}/statuses`]);
  assert.equal(posts(restarted)[0].body, posts(first).find((c) => isWebhook(c.url)).body);
  assert.equal(restarted.store.offset, '18');
  assert.deepEqual(posts(first).map((c) => c.url), [WEBHOOK, WEBHOOK]);
});

for (const [failure, error] of [
  ['network error', new TypeError('fetch failed')],
  ['timeout', new DOMException('request timed out', 'TimeoutError')],
]) {
  test(`a webhook ${failure} leaves the message unread and delivery state unchanged`, async (t) => {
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
    assert.deepEqual(statusIds(s), []);
    const persisted = new StateStore(s.dir);
    assert.deepEqual(persisted.state.delivered, []);
    assert.deepEqual(persisted.state.acked, []);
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
  assert.deepEqual(posts(s).map((c) => c.url), [WEBHOOK, `${API}/statuses`]);
  const persisted = new StateStore(s.dir);
  assert.equal(persisted.isKnown(delivered.id), true);
  assert.equal(persisted.offset, '26');
  assert.equal(s.store.isAcked(delivered.id), false);

  await s.listener.pollOnce();
  assert.deepEqual(posts(s).map((c) => c.url), [WEBHOOK, `${API}/statuses`]);
  assert.equal(s.store.offset, '27');
});

test('a synchronous ACK setup failure after 2xx still persists delivery and allows the next poll', async () => {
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
  assert.deepEqual(posts(s).map((c) => c.url), [WEBHOOK, `${API}/statuses`, `${API}/statuses`]);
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
  assert.deepEqual(posts(s).map((c) => c.url), [WEBHOOK, `${API}/statuses`]);
});

async function assertForwardAfterFailedStatus(statusResponse, failures, { retry = false, ...opts } = {}) {
  const s = setup({ updates: () => updatesBody([message('failed-status')], 20), ackSender: SENDER, statusResponse, ...opts });
  await s.listener.pollOnce();
  await settle();
  assert.equal(s.store.offset, '20');
  assert.deepEqual(posts(s).map((c) => c.url), [WEBHOOK, `${API}/statuses`, ...(retry ? [`${API}/statuses`] : [])]);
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

  assert.deepEqual(posts(s).map((c) => c.url), [...Array(12).fill([WEBHOOK, `${API}/statuses`]).flat(), WEBHOOK]);
  assert.deepEqual(posts(s).filter((c) => isWebhook(c.url)).map((c) => JSON.parse(c.body).update_id), batch.map((m) => m.id));
  assert.equal(s.store.offset, '21');
  assert.deepEqual(s.clock.sleeps, []);
  assert.equal(s.log.lines.map((l) => JSON.parse(l)).filter((r) => r.event === 'ack skipped: rate limited').length, 1);

  s.clock.t += 60_000;
  await s.listener.pollOnce();
  assert.deepEqual(posts(s).slice(-2).map((c) => c.url), [WEBHOOK, `${API}/statuses`]);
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
