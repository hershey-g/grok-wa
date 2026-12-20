// Backoff, Retry-After parsing and a rolling-window rate limiter.

export class Backoff {
  constructor({ baseMs = 1000, maxMs = 300_000, factor = 2, jitter = 0.2, random = Math.random } = {}) {
    Object.assign(this, { baseMs, maxMs, factor, jitter, random });
    this.attempt = 0;
  }
  next() {
    const raw = Math.min(this.maxMs, this.baseMs * this.factor ** this.attempt);
    this.attempt++;
    const j = raw * this.jitter * (this.random() * 2 - 1);
    return Math.max(0, Math.round(Math.min(this.maxMs, raw + j)));
  }
  reset() { this.attempt = 0; }
}

/** Retry-After as delta-seconds or an HTTP date; returns ms or null. */
export function parseRetryAfter(value, nowMs = Date.now()) {
  if (value == null || value === '') return null;
  const s = String(value).trim();
  if (/^\d+$/.test(s)) return Number(s) * 1000;
  const at = Date.parse(s);
  if (Number.isNaN(at)) return null;
  return Math.max(0, at - nowMs);
}

export const RETRY_AFTER_MIN_MS = 1000;
export const RETRY_AFTER_MAX_MS = 300_000;

/**
 * Wait for a Retry-After header: parsed, clamped to 1 s .. 300 s (so 0, a
 * past date or a huge value can neither busy-loop nor stall the service), plus
 * up to `jitter` extra so retries never come earlier than asked. Returns ms,
 * or null when the header is absent or unparsable (caller falls back to backoff).
 */
export function retryAfterDelay(value, nowMs = Date.now(), {
  jitter = 0.2, random = Math.random, minMs = RETRY_AFTER_MIN_MS, maxMs = RETRY_AFTER_MAX_MS,
} = {}) {
  const ms = parseRetryAfter(value, nowMs);
  if (ms === null) return null;
  const base = Math.min(maxMs, Math.max(minMs, ms));
  return Math.round(Math.min(maxMs, base + base * jitter * random()));
}

/** At most `limit` events in any rolling `windowMs`. */
export class RollingWindow {
  constructor(limit, windowMs = 60_000) {
    this.limit = limit;
    this.windowMs = windowMs;
    this.events = [];
  }
  prune(now) {
    while (this.events.length && this.events[0] <= now - this.windowMs) this.events.shift();
  }
  /** ms to wait before another event is allowed (0 = allowed now). */
  waitMs(now) {
    this.prune(now);
    if (this.events.length < this.limit) return 0;
    return this.events[0] + this.windowMs - now;
  }
  /** Record an event if allowed, optionally using a lower limit for this event. */
  tryTake(now, limit = this.limit) {
    this.prune(now);
    if (this.events.length >= Math.min(limit, this.limit)) return false;
    this.events.push(now);
    return true;
  }
}

export const realSleep = (ms, signal) => new Promise((resolve) => {
  if (signal?.aborted) return resolve();
  const t = setTimeout(done, ms);
  function done() { clearTimeout(t); signal?.removeEventListener('abort', done); resolve(); }
  signal?.addEventListener('abort', done, { once: true });
});
