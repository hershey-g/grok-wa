// Backoff, Retry-After parsing and clamping.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Backoff, parseRetryAfter, retryAfterDelay, RETRY_AFTER_MIN_MS, RETRY_AFTER_MAX_MS } from '../src/backoff.js';

test('backoff: doubles from base, capped at 300 s', () => {
  const b = new Backoff({ jitter: 0 });
  const seq = Array.from({ length: 12 }, () => b.next());
  assert.deepEqual(seq, [1000, 2000, 4000, 8000, 16000, 32000, 64000, 128000, 256000, 300000, 300000, 300000]);
  for (let i = 0; i < 50; i++) assert.equal(b.next(), 300_000, 'stays at the cap');
});

test('backoff: jitter stays within +/-jitter of the raw delay and never exceeds the cap', () => {
  for (const r of [0, 0.25, 0.5, 0.75, 0.999999, 1]) {
    const b = new Backoff({ jitter: 0.2, random: () => r });
    for (let attempt = 0; attempt < 15; attempt++) {
      const raw = Math.min(300_000, 1000 * 2 ** attempt);
      const v = b.next();
      assert.ok(v >= Math.round(raw * 0.8) && v <= Math.round(raw * 1.2), `attempt ${attempt} r=${r}: ${v}`);
      assert.ok(v <= 300_000, 'cap holds with jitter');
    }
  }
  // Extremes are reached exactly.
  assert.equal(new Backoff({ jitter: 0.2, random: () => 0 }).next(), 800);
  assert.equal(new Backoff({ jitter: 0.2, random: () => 1 }).next(), 1200);
  // Random sampling with the real RNG.
  const b = new Backoff();
  for (let i = 0; i < 200; i++) { b.reset(); b.next(); const v = b.next(); assert.ok(v >= 1600 && v <= 2400, String(v)); }
});

test('backoff: reset() starts over at the base delay', () => {
  const b = new Backoff({ jitter: 0 });
  b.next(); b.next(); b.next();
  assert.equal(b.attempt, 3);
  b.reset();
  assert.equal(b.attempt, 0);
  assert.equal(b.next(), 1000);
  assert.equal(b.next(), 2000);
});

test('backoff: result is never negative, even with jitter >= 1', () => {
  for (const jitter of [1, 1.5, 5]) {
    const b = new Backoff({ jitter, random: () => 0 });
    for (let i = 0; i < 12; i++) assert.ok(b.next() >= 0);
  }
  const z = new Backoff({ baseMs: 0, jitter: 0.2 });
  for (let i = 0; i < 5; i++) assert.equal(z.next(), 0);
});

test('parseRetryAfter: seconds, HTTP date, junk', () => {
  const now = Date.parse('2026-12-08T17:00:00Z');
  assert.equal(parseRetryAfter('7', now), 7000);
  assert.equal(parseRetryAfter(new Date(now + 9000).toUTCString(), now), 9000);
  assert.equal(parseRetryAfter(new Date(now - 60_000).toUTCString(), now), 0);
  for (const v of [undefined, null, '', 'soon', 'abc123']) assert.equal(parseRetryAfter(v, now), null, String(v));
  // Date.parse reads '-5' and '1.5' as (past) dates: 0 ms, which the clamp turns into 1 s.
  assert.equal(parseRetryAfter('-5', now), 0);
  assert.equal(retryAfterDelay('-5', now, { jitter: 0 }), 1000);
  assert.equal(retryAfterDelay('1.5', now, { jitter: 0 }), 1000);
});

test('retryAfterDelay: clamped to 1-300 s (0, past date, 999999, huge) without jitter', () => {
  const now = Date.parse('2026-12-08T17:00:00Z');
  const o = { jitter: 0 };
  assert.equal(RETRY_AFTER_MIN_MS, 1000);
  assert.equal(RETRY_AFTER_MAX_MS, 300_000);
  assert.equal(retryAfterDelay('0', now, o), 1000);
  assert.equal(retryAfterDelay(new Date(now - 3600_000).toUTCString(), now, o), 1000);
  assert.equal(retryAfterDelay('999999', now, o), 300_000);
  assert.equal(retryAfterDelay('9'.repeat(400), now, o), 300_000, 'Infinity-sized value still capped');
  assert.equal(retryAfterDelay(new Date(now + 10 * 86400_000).toUTCString(), now, o), 300_000);
  assert.equal(retryAfterDelay('7', now, o), 7000, 'in-range values unchanged');
  assert.equal(retryAfterDelay('garbage', now, o), null, 'unparsable -> caller falls back to backoff');
  assert.equal(retryAfterDelay(undefined, now, o), null);
});

test('retryAfterDelay: jitter only adds (never earlier than asked) and never passes 300 s', () => {
  const now = 0;
  for (const r of [0, 0.3, 0.7, 1]) {
    const o = { jitter: 0.2, random: () => r };
    assert.equal(retryAfterDelay('7', now, o), Math.round(7000 * (1 + 0.2 * r)));
    assert.equal(retryAfterDelay('0', now, o), Math.round(1000 * (1 + 0.2 * r)));
    assert.equal(retryAfterDelay('999999', now, o), 300_000);
    assert.equal(retryAfterDelay('290', now, o), Math.min(300_000, Math.round(290_000 * (1 + 0.2 * r))));
  }
  for (let i = 0; i < 200; i++) {
    const v = retryAfterDelay('10', now);
    assert.ok(v >= 10_000 && v <= 12_000, String(v));
  }
});
