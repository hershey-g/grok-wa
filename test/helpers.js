// Test helpers: fake clock/sleep, a routing fetch mock, temp state dirs.
// No test touches the network.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

export const API = 'https://api.whatsapp.test/agent/v1';
export const WEBHOOK = 'https://hooks.example.test/wa';
export const SECRET = 'whsec_test_known_secret';
export const TOKEN = 'wa_test_token_DO_NOT_LOG';
export const OPENAI_KEY = 'sk-test-openai-DO_NOT_LOG';
export const USER = 'user:example-owner';

export function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'wa-listener-test-'));
}

export function fakeClock(startMs = Date.parse('2026-12-08T17:00:00Z')) {
  const c = { t: startMs, sleeps: [] };
  c.now = () => c.t;
  c.sleep = async (ms) => { c.sleeps.push(ms); c.t += ms; };
  return c;
}

export function json(status, obj, headers = {}) {
  return new Response(obj === undefined ? null : JSON.stringify(obj), {
    status, headers: { 'Content-Type': 'application/json', ...headers },
  });
}

/**
 * fetch mock. `routes` is a list of [predicate(url, call), handler(url, call, count, init)].
 * Every call is recorded in `calls` (url, method, headers, body).
 */
export function mockFetch(routes) {
  const calls = [];
  const fn = async (input, init = {}) => {
    const url = String(input);
    const headers = Object.fromEntries(new Headers(init.headers || {}).entries());
    let body = init.body;
    if (body instanceof FormData) {
      const fd = {};
      for (const [k, v] of body.entries()) fd[k] = typeof v === 'string' ? v : { name: v.name, type: v.type, bytes: Buffer.from(await v.arrayBuffer()) };
      body = fd;
    }
    const call = { url, method: init.method || 'GET', headers, body };
    calls.push(call);
    for (const [match, handler] of routes) {
      if (match(url, call)) return handler(url, call, calls.filter((c) => match(c.url, c)).length, init);
    }
    throw new Error(`unmocked fetch ${call.method} ${url}`);
  };
  fn.calls = calls;
  return fn;
}

export const isUpdates = (u) => u.startsWith(`${API}/updates`);
export const isStatuses = (u) => u === `${API}/statuses`;
export const isWebhook = (u) => u === WEBHOOK;

export function updatesBody(messages, nextOffset, statuses = []) {
  const raw = `{"object":"whatsapp_agent_platform","entry":[{"id":"123456789","changes":[{"field":"messages","value":{"messaging_product":"whatsapp","contacts":[],"messages":${JSON.stringify(messages)},"statuses":${JSON.stringify(statuses)}}}]}],"next_offset":${nextOffset}}`;
  return new Response(raw, { status: 200, headers: { 'Content-Type': 'application/json' } });
}

export function textMsg(id, body, ts = 1796749200) {
  return { from: USER, id, timestamp: String(ts), type: 'text', text: { body } };
}

export function memLogger() {
  const lines = [];
  const mk = (level) => (event, fields = {}) => lines.push(JSON.stringify({ level, event, ...fields }));
  return { lines, info: mk('info'), warn: mk('warn'), error: mk('error') };
}

export const sha256hex = (b) => crypto.createHash('sha256').update(b).digest('hex');
export const offsetOf = (url) => new URL(url).searchParams.get('offset');
