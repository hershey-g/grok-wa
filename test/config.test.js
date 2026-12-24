import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, openSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, parseAllowedSenders } from '../src/config.js';
import { createLogger } from '../src/log.js';
import { createTranscriber } from '../src/transcribe.js';
import { json, mockFetch, tmpDir } from './helpers.js';

const base = {
  WHATSAPP_AGENT_TOKEN: 'tok-SHOULD-NOT-APPEAR',
  WEBHOOK_URL: 'https://hooks.example.test/x',
  WEBHOOK_SECRET: 'sec-SHOULD-NOT-APPEAR',
  ALLOWED_SENDERS: 'user:111',
};

test('config: required vars, defaults, and errors that never echo values', () => {
  const { cfg, errors } = loadConfig(base);
  assert.deepEqual(errors, []);
  assert.equal(cfg.stateDir, '/var/lib/wa-agent-listener');
  assert.equal(cfg.startMode, 'new');
  assert.equal(cfg.pollsPerMinute, 14);
  assert.deepEqual(cfg.allowedSenders, ['user:111']);

  const bad = loadConfig({ ...base, WEBHOOK_SECRET: '', POLLS_PER_MINUTE: '16', WEBHOOK_URL: 'http://plain.test' });
  assert.ok(bad.errors.includes('WEBHOOK_SECRET is required'));
  assert.ok(bad.errors.some((e) => e.startsWith('POLLS_PER_MINUTE must be 1-15')));
  assert.ok(bad.errors.includes('WEBHOOK_URL must be https'));
  assert.ok(!bad.errors.join(' ').includes('SHOULD-NOT-APPEAR'));
});

test('config: heartbeat requires a nonblank HEARTBEAT_FILE', () => {
  assert.equal(loadConfig(base).cfg.heartbeatFile, undefined);
  assert.equal(loadConfig({ ...base, HEARTBEAT_FILE: '   ' }).cfg.heartbeatFile, undefined);
  assert.equal(loadConfig({ ...base, HEARTBEAT_FILE: ' /tmp/test-heartbeat ' }).cfg.heartbeatFile, '/tmp/test-heartbeat');
});

test('logger drops content, participant and credential fields', () => {
  const lines = [];
  const log = createLogger({ write: (l) => lines.push(l), now: () => 0 });
  log.info('x', {
    update_id: 'wamid.1', count: 2, text: 'body', transcript: 't', from: 'user:1',
    token: 'k', payload: { a: 1 }, caption: 'c', Filename: 'private.pdf', DATA_BASE64: 'ZmlsZQ==',
    sender_id: 'user:2', api_key: 'private-key',
  });
  assert.deepEqual(JSON.parse(lines[0]), { ts: '1970-01-01T00:00:00.000Z', level: 'info', event: 'x', update_id: 'wamid.1', count: 2 });
});

test('config: unset MEDIA_INLINE_MAX_BYTES defaults to zero', () => {
  const { cfg, errors } = loadConfig(base);
  assert.deepEqual(errors, []);
  assert.equal(cfg.mediaInlineMaxBytes, 0);
});

test('config: MEDIA_INLINE_MAX_BYTES accepts explicit zero', () => {
  const { cfg, errors } = loadConfig({ ...base, MEDIA_INLINE_MAX_BYTES: '0' });
  assert.deepEqual(errors, []);
  assert.equal(cfg.mediaInlineMaxBytes, 0);
});

test('config: MEDIA_INLINE_MAX_BYTES accepts positive integers up to 20 MiB', () => {
  for (const [value, expected] of [['1', 1], ['1048576', 1_048_576], ['20971520', 20_971_520]]) {
    const { cfg, errors } = loadConfig({ ...base, MEDIA_INLINE_MAX_BYTES: value });
    assert.deepEqual(errors, []);
    assert.equal(cfg.mediaInlineMaxBytes, expected);
  }
});

test('config: malformed or out-of-range MEDIA_INLINE_MAX_BYTES exits 78 before polling', () => {
  const main = fileURLToPath(new URL('../src/main.js', import.meta.url));
  // Even the origin/main baseline exits on first fetch without reaching the network.
  const noNetwork = 'data:text/javascript,globalThis.fetch%3D()%3D%3Eprocess.exit(99)';
  const stateDir = tmpDir();
  for (const value of ['-1', '20971521', '1.5', '1e3', '0x10', '', 'INVALID-PRIVATE-VALUE']) {
    const result = spawnSync(process.execPath, ['--import', noNetwork, main], {
      env: { ...base, STATE_DIR: stateDir, MEDIA_INLINE_MAX_BYTES: value }, encoding: 'utf8', timeout: 5000,
    });
    assert.equal(result.status, 78);
    assert.match(result.stdout, /MEDIA_INLINE_MAX_BYTES must be an integer from 0 to 20971520/);
    assert.doesNotMatch(result.stdout + result.stderr, /INVALID-PRIVATE-VALUE|listener_started/);
  }
});

test('config: unset MEDIA_FETCH_TIMEOUT_MS defaults to 30000', () => {
  const { cfg, errors } = loadConfig(base);
  assert.deepEqual(errors, []);
  assert.equal(cfg.mediaTimeoutMs, 30_000);
});

test('config: MEDIA_FETCH_TIMEOUT_MS accepts integer milliseconds from 1000 to 120000', () => {
  for (const [value, expected] of [['1000', 1000], [' 2500 ', 2500], ['120000', 120_000]]) {
    const { cfg, errors } = loadConfig({ ...base, MEDIA_FETCH_TIMEOUT_MS: value });
    assert.deepEqual(errors, []);
    assert.equal(cfg.mediaTimeoutMs, expected);
  }
});

test('config: malformed or out-of-range MEDIA_FETCH_TIMEOUT_MS exits 78 before polling', () => {
  const main = fileURLToPath(new URL('../src/main.js', import.meta.url));
  const noNetwork = 'data:text/javascript,globalThis.fetch%3D()%3D%3Eprocess.exit(99)';
  for (const value of ['abc', '-1', '0', '999', '120001', '1.5', '1e3', '0x1000', '']) {
    const env = { ...base, STATE_DIR: tmpDir(), MEDIA_FETCH_TIMEOUT_MS: value };
    const result = spawnSync(process.execPath, ['--import', noNetwork, main], {
      env, encoding: 'utf8', timeout: 5000,
    });
    assert.equal(result.status, 78, JSON.stringify(value));
    assert.deepEqual(loadConfig(env).errors, ['MEDIA_FETCH_TIMEOUT_MS must be an integer from 1000 to 120000']);
  }
});

test('startup: MEDIA_FETCH_TIMEOUT_MS controls the media attempt abort deadline', async () => {
  const main = fileURLToPath(new URL('../src/main.js', import.meta.url));
  const preload = `
    // Scale deadlines so we can exercise the default without a 30-second wait.
    // Record the original deadline and identify the timer that aborts the request.
    const nativeTimeout = AbortSignal.timeout;
    const deadlines = new Map();
    AbortSignal.timeout = (ms) => {
      const signal = nativeTimeout(Math.ceil(ms / 100));
      deadlines.set(signal, ms);
      return signal;
    };

    // Native timeout signals do not keep the process alive while fetch is pending.
    const watchdog = setTimeout(() => process.kill(process.pid, 'SIGTERM'), 4000);
    process.once('SIGTERM', () => clearTimeout(watchdog));
    let polled = false;
    globalThis.fetch = async (input, { signal }) => {
      const { pathname } = new URL(input);
      if (pathname === '/updates' && !polled) {
        polled = true;
        const message = {
          from: process.env.ALLOWED_SENDERS, id: 'wamid.test',
          timestamp: String(Math.floor(Date.now() / 1000)),
          type: 'image', image: { id: 'test-media' },
        };
        return Response.json({
          entry: [{ changes: [{ value: { messages: [message] } }] }], next_offset: 1,
        });
      }
      if (pathname !== '/media/test-media') throw new Error('unexpected fetch');
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          const reason = signal.reason;
          const timer = [...deadlines].find(([source]) => source.aborted && source.reason === reason);
          console.log(JSON.stringify({ event: 'media_request_aborted', timeoutMs: timer?.[1], reason: reason.name }));
          reject(reason);
          if (timer) process.kill(process.pid, 'SIGTERM');
        }, { once: true });
      });
    };
  `;
  const args = ['--import', `data:text/javascript,${encodeURIComponent(preload)}`, main];
  for (const [overrides, timeoutMs] of [[{}, 30_000], [{ MEDIA_FETCH_TIMEOUT_MS: '1000' }, 1000]]) {
    const stateDir = tmpDir();
    const logPath = join(stateDir, 'startup.log');
    let log;
    try {
      log = openSync(logPath, 'w');
      const child = spawn(process.execPath, args, {
        env: { ...base, STATE_DIR: stateDir, WHATSAPP_API_BASE: 'https://whatsapp.example.test', ...overrides },
        stdio: ['ignore', log, 'inherit'],
        timeout: 10_000, killSignal: 'SIGKILL',
      });
      assert.deepEqual(await once(child, 'close'), [0, null], 'listener exited cleanly');
      const stdout = readFileSync(logPath, 'utf8');
      const events = stdout.trim().split('\n').map((line) => JSON.parse(line));
      assert.deepEqual(events.filter(({ event }) => event === 'media_request_aborted'), [
        { event: 'media_request_aborted', timeoutMs, reason: 'TimeoutError' },
      ]);
      assert.ok(events.some(({ event }) => event === 'listener_stopped'), 'listener shut down after SIGTERM');
    } finally {
      if (log !== undefined) closeSync(log);
      rmSync(stateDir, { recursive: true, force: true });
    }
  }
});

test('TRANSCRIBE_PROMPT overrides the OpenAI multipart prompt', async () => {
  const prompt = 'Write both languages exactly as spoken.';
  const { cfg, errors } = loadConfig({ ...base, TRANSCRIBE_PROMPT: prompt });
  assert.deepEqual(errors, []);
  const fetch = mockFetch([[() => true, () => json(200, { text: 'test transcript' })]]);
  const transcriber = createTranscriber({ apiKey: 'fake-openai-key', prompt: cfg.transcribePrompt, fetch });
  await transcriber.transcribe(Buffer.from('fake audio'), 'audio/ogg');
  assert.equal(fetch.calls[0].body.prompt, prompt);
});

test('config: ElevenLabs settings trim values and default when blank or unset', () => {
  for (const value of [undefined, '', ' \t ']) {
    const { cfg, errors } = loadConfig({
      ...base, ELEVENLABS_API_KEY: value, ELEVENLABS_STT_MODEL: value, ELEVENLABS_LANGUAGE: value,
    });
    assert.deepEqual(errors, []);
    assert.equal(cfg.elevenLabsApiKey, '');
    assert.equal(cfg.elevenLabsModel, 'scribe_v3');
    assert.equal(cfg.elevenLabsLanguage, 'yid');
    assert.equal(cfg.transcribeMinCharsPerSec, 5);
  }
  const { cfg, errors } = loadConfig({
    ...base, ELEVENLABS_API_KEY: ' fake-eleven-key ', ELEVENLABS_STT_MODEL: ' fake_scribe ', ELEVENLABS_LANGUAGE: ' eng ',
  });
  assert.deepEqual(errors, []);
  assert.equal(cfg.elevenLabsApiKey, 'fake-eleven-key');
  assert.equal(cfg.elevenLabsModel, 'fake_scribe');
  assert.equal(cfg.elevenLabsLanguage, 'eng');
});

test('config: transcription threshold accepts decimal rates from 0 to 50', () => {
  for (const [value, expected] of [['0', 0], [' 2.5 ', 2.5], ['5e-1', 0.5], ['50', 50]]) {
    const { cfg, errors } = loadConfig({ ...base, ELEVENLABS_API_KEY: 'fake-key', TRANSCRIBE_MIN_CHARS_PER_SEC: value });
    assert.deepEqual(errors, []);
    assert.equal(cfg.transcribeMinCharsPerSec, expected);
  }
});

test('config: invalid transcription threshold exits 78 before polling without logging values or keys', () => {
  const main = fileURLToPath(new URL('../src/main.js', import.meta.url));
  const noNetwork = 'data:text/javascript,globalThis.fetch%3D()%3D%3Eprocess.exit(99)';
  const stateDir = tmpDir();
  for (const value of ['', ' \t ', '-0.1', '50.01', 'Infinity', '0x10', 'INVALID-PRIVATE-VALUE']) {
    const result = spawnSync(process.execPath, ['--import', noNetwork, main], {
      env: { ...base, STATE_DIR: stateDir, ELEVENLABS_API_KEY: 'FAKE-PRIVATE-KEY', TRANSCRIBE_MIN_CHARS_PER_SEC: value },
      encoding: 'utf8', timeout: 5000,
    });
    assert.equal(result.status, 78, JSON.stringify(value));
    assert.match(result.stdout, /TRANSCRIBE_MIN_CHARS_PER_SEC must be a number from 0 to 50/);
    assert.doesNotMatch(result.stdout + result.stderr, /INVALID-PRIVATE-VALUE|FAKE-PRIVATE-KEY|listener_started/);
  }
});

test('config: invalid transcription threshold is ignored at startup with the ElevenLabs key unset or blank', () => {
  const main = fileURLToPath(new URL('../src/main.js', import.meta.url));
  const noNetwork = 'data:text/javascript,globalThis.fetch%3D()%3D%3Eprocess.exit(99)';
  for (const key of [{}, { ELEVENLABS_API_KEY: '' }, { ELEVENLABS_API_KEY: ' \t ' }]) {
    const result = spawnSync(process.execPath, ['--import', noNetwork, main], {
      env: { ...base, ...key, STATE_DIR: tmpDir(), TRANSCRIBE_MIN_CHARS_PER_SEC: 'INVALID-PRIVATE-VALUE' },
      encoding: 'utf8', timeout: 5000,
    });
    assert.equal(result.status, 99);
    assert.doesNotMatch(result.stdout + result.stderr, /TRANSCRIBE_MIN_CHARS_PER_SEC|INVALID-PRIVATE-VALUE/);
  }
});

test('config: ALLOWED_SENDERS is trimmed, empty entries ignored, duplicates collapsed', () => {
  assert.deepEqual(parseAllowedSenders(' user:1 , ,user:2,,user:1 ,\tuser:3\n'), ['user:1', 'user:2', 'user:3']);
  const { cfg, errors } = loadConfig({ ...base, ALLOWED_SENDERS: 'user:111, user:222 ,' });
  assert.deepEqual(errors, []);
  assert.deepEqual(cfg.allowedSenders, ['user:111', 'user:222']);
});

test('config: ACK_SENDER requires an explicit allowlisted direct address', () => {
  const env = { ...base, ALLOWED_SENDERS: ' , user:111, user:222, group:fake, user:fake@g.us ' };
  for (const ACK_SENDER of [undefined, '', '  ', '222', 'user:333', 'group:fake', 'user:fake@g.us']) {
    const { cfg, errors } = loadConfig({ ...env, ACK_SENDER });
    assert.deepEqual(errors, []);
    assert.equal(cfg.ackSender, null);
  }
  const { cfg, errors } = loadConfig({ ...env, ACK_SENDER: ' user:222 ' });
  assert.deepEqual(errors, []);
  assert.equal(cfg.ackSender, 'user:222');
});

test('config: missing or empty ALLOWED_SENDERS is an error naming the var, never its value (fail closed)', () => {
  const missing = { ...base };
  delete missing.ALLOWED_SENDERS;
  for (const env of [missing, { ...base, ALLOWED_SENDERS: '' }, { ...base, ALLOWED_SENDERS: '  ' }, { ...base, ALLOWED_SENDERS: ' , ,' }]) {
    const { errors } = loadConfig(env);
    assert.deepEqual(errors, ['ALLOWED_SENDERS is required']);
  }
  // A valid list never shows up in errors raised for other vars.
  const other = loadConfig({ ...base, ALLOWED_SENDERS: 'user:SHOULD-NOT-APPEAR', WEBHOOK_SECRET: '' });
  assert.ok(!other.errors.join(' ').includes('SHOULD-NOT-APPEAR'));
});

test('config: TYPING_MAX_SECONDS defaults to 300 and accepts whole numbers from 0 to 300', () => {
  for (const [value, expected] of [[undefined, 300], ['0', 0], [' 45 ', 45], ['300', 300]]) {
    const { cfg, errors } = loadConfig({ ...base, TYPING_MAX_SECONDS: value });
    assert.deepEqual(errors, []);
    assert.equal(cfg.typingMaxSeconds, expected);
  }
});

test('config: malformed or out-of-range TYPING_MAX_SECONDS exits 78 before polling', () => {
  const main = fileURLToPath(new URL('../src/main.js', import.meta.url));
  const noNetwork = 'data:text/javascript,globalThis.fetch%3D()%3D%3Eprocess.exit(99)';
  const error = 'TYPING_MAX_SECONDS must be an integer from 0 to 300';
  for (const value of ['', ' ', '-1', '301', '1.5', '1e2', '0x10', 'INVALID-PRIVATE-VALUE']) {
    assert.deepEqual(loadConfig({ ...base, TYPING_MAX_SECONDS: value }).errors, [error], JSON.stringify(value));
  }
  const result = spawnSync(process.execPath, ['--import', noNetwork, main], {
    env: { ...base, STATE_DIR: tmpDir(), TYPING_MAX_SECONDS: 'INVALID-PRIVATE-VALUE' }, encoding: 'utf8', timeout: 5000,
  });
  assert.equal(result.status, 78);
  assert.ok(result.stdout.includes(error));
  assert.doesNotMatch(result.stdout + result.stderr, /INVALID-PRIVATE-VALUE|listener_started/);
});

test('startup: TYPING_MAX_SECONDS reaches the listener', () => {
  const main = fileURLToPath(new URL('../src/main.js', import.meta.url));
  // Report whether a 20 s refresh was scheduled after one acknowledged message.
  const preload = `
    const nativeSetTimeout = globalThis.setTimeout;
    let statuses = 0;
    let refreshes = 0;
    let polls = 0;
    globalThis.setTimeout = (fn, ms, ...args) => {
      if (ms > 15_000 && ms <= 20_000) refreshes++;
      return nativeSetTimeout(fn, ms, ...args);
    };
    globalThis.fetch = async (input) => {
      const { pathname } = new URL(input);
      if (pathname.endsWith('/statuses')) statuses++;
      if (!pathname.endsWith('/updates')) return new Response(null, { status: 204 });
      if (++polls > 1) {
        nativeSetTimeout(() => { console.log(JSON.stringify({ statuses, refreshes })); process.exit(0); }, 50);
        return new Promise(() => {});
      }
      const message = { from: 'user:111', id: 'wamid.test', timestamp: '1796749200', type: 'text', text: { body: 'x' } };
      return Response.json({ entry: [{ changes: [{ value: { messages: [message] } }] }], next_offset: 1 });
    };
  `;
  for (const [value, refreshes] of [['0', 0], ['300', 1]]) {
    const { stdout } = spawnSync(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(preload)}`, main], {
      env: { ...base, ACK_SENDER: 'user:111', START_MODE: 'all', STATE_DIR: tmpDir(), TYPING_MAX_SECONDS: value },
      encoding: 'utf8', timeout: 5000,
    });
    assert.deepEqual(JSON.parse(stdout.trim().split('\n').at(-1)), { statuses: 1, refreshes });
  }
});

test('config: TYPING_STOP_ON_REPLY defaults to off and accepts 1 or 0', () => {
  for (const [value, expected] of [[undefined, false], ['0', false], ['1', true], [' 1 ', true]]) {
    const { cfg, errors } = loadConfig({ ...base, TYPING_STOP_ON_REPLY: value });
    assert.deepEqual(errors, []);
    assert.equal(cfg.typingStopOnReply, expected);
  }
});

test('config: any other TYPING_STOP_ON_REPLY exits 78 before polling', () => {
  const main = fileURLToPath(new URL('../src/main.js', import.meta.url));
  const noNetwork = 'data:text/javascript,globalThis.fetch%3D()%3D%3Eprocess.exit(99)';
  const error = 'TYPING_STOP_ON_REPLY must be 1 or 0';
  for (const value of ['', ' ', '2', '-1', '01', '1.0', 'true', 'yes', 'INVALID-PRIVATE-VALUE']) {
    assert.deepEqual(loadConfig({ ...base, TYPING_STOP_ON_REPLY: value }).errors, [error], JSON.stringify(value));
  }
  const result = spawnSync(process.execPath, ['--import', noNetwork, main], {
    env: { ...base, STATE_DIR: tmpDir(), TYPING_STOP_ON_REPLY: 'INVALID-PRIVATE-VALUE' }, encoding: 'utf8', timeout: 5000,
  });
  assert.equal(result.status, 78);
  assert.ok(result.stdout.includes(error));
  assert.doesNotMatch(result.stdout + result.stderr, /INVALID-PRIVATE-VALUE|listener_started/);
});

test('startup: TYPING_STOP_ON_REPLY reaches the listener', () => {
  const main = fileURLToPath(new URL('../src/main.js', import.meta.url));
  const preload = `
    let polls = 0;
    globalThis.fetch = async (input) => {
      if (!new URL(input).pathname.endsWith('/updates')) return new Response(null, { status: 204 });
      if (++polls > 2) process.exit(0);
      const value = polls === 1
        ? { messages: [{ from: 'user:111', id: 'wamid.test', timestamp: '1796749200', type: 'text', text: { body: 'x' } }] }
        : { statuses: [{ id: 'wamid.reply', status: 'delivered', recipient_id: 'user:111', timestamp: '1796749205' }] };
      return Response.json({ entry: [{ changes: [{ value }] }], next_offset: polls });
    };
  `;
  for (const [value, expected] of [['0', false], ['1', true]]) {
    const { status, stdout } = spawnSync(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(preload)}`, main], {
      env: { ...base, ACK_SENDER: 'user:111', START_MODE: 'all', STATE_DIR: tmpDir(), TYPING_STOP_ON_REPLY: value },
      encoding: 'utf8', timeout: 5000,
    });
    assert.equal(status, 0);
    assert.equal(stdout.includes('"typing_stopped"'), expected);
  }
});

test('config: WEBHOOK_AUTH defaults to signature and accepts signature or bearer', () => {
  for (const [value, expected] of [
    [undefined, 'signature'], ['', 'signature'], [' \t ', 'signature'], ['signature', 'signature'],
    [' signature ', 'signature'], ['bearer', 'bearer'], [' bearer ', 'bearer'],
  ]) {
    const { cfg, errors } = loadConfig({ ...base, WEBHOOK_AUTH: value });
    assert.deepEqual(errors, []);
    assert.equal(cfg.webhookAuth, expected, JSON.stringify(value));
  }
});

test('config: an https webhook is still required with WEBHOOK_AUTH=bearer', () => {
  for (const url of ['http://plain.test', 'http://hooks.example.test/x']) {
    assert.deepEqual(loadConfig({ ...base, WEBHOOK_AUTH: 'bearer', WEBHOOK_URL: url }).errors, ['WEBHOOK_URL must be https']);
  }
});

test('config: any other WEBHOOK_AUTH exits 78 before polling without logging the value or key', () => {
  const main = fileURLToPath(new URL('../src/main.js', import.meta.url));
  const noNetwork = 'data:text/javascript,globalThis.fetch%3D()%3D%3Eprocess.exit(99)';
  const error = 'WEBHOOK_AUTH must be signature or bearer';
  for (const value of ['Bearer', 'BEARER', 'Signature', 'basic', 'sig', 'none', base.WEBHOOK_SECRET]) {
    assert.deepEqual(loadConfig({ ...base, WEBHOOK_AUTH: value }).errors, [error], value);
  }
  const result = spawnSync(process.execPath, ['--import', noNetwork, main], {
    env: { ...base, STATE_DIR: tmpDir(), WEBHOOK_AUTH: 'INVALID-PRIVATE-VALUE' }, encoding: 'utf8', timeout: 5000,
  });
  assert.equal(result.status, 78);
  assert.ok(result.stdout.includes(error));
  assert.doesNotMatch(result.stdout + result.stderr, /INVALID-PRIVATE-VALUE|SHOULD-NOT-APPEAR|listener_started/);
});

test('startup: WEBHOOK_AUTH reaches the listener and failures never print the key', () => {
  const main = fileURLToPath(new URL('../src/main.js', import.meta.url));
  // Report which auth each webhook attempt used, without printing the key. Backoff waits are shortened.
  const preload = `
    const nativeSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = (fn, ms, ...args) => nativeSetTimeout(fn, Math.min(ms, 5), ...args);
    const modes = [];
    let polls = 0;
    globalThis.fetch = async (input, init) => {
      if (new URL(input).pathname.endsWith('/updates')) {
        if (++polls > 1) { console.log(JSON.stringify({ modes })); process.exit(0); }
        const message = { from: 'user:111', id: 'wamid.test', timestamp: '1796749200', type: 'text', text: { body: 'x' } };
        return Response.json({ entry: [{ changes: [{ value: { messages: [message] } }] }], next_offset: 1 });
      }
      const headers = new Headers(init.headers);
      const bearer = headers.get('authorization') === 'Bearer ' + process.env.WEBHOOK_SECRET;
      modes.push([bearer, headers.has('authorization'), headers.has('x-hub-signature-256')]);
      if (modes.length === 1) return new Response(null, { status: 401 });
      if (modes.length === 2) throw new TypeError(JSON.stringify([...headers]));
      return new Response(null, { status: 204 });
    };
  `;
  for (const [value, mode] of [['', [false, false, true]], ['bearer', [true, true, false]]]) {
    const { status, stdout, stderr } = spawnSync(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(preload)}`, main], {
      env: { ...base, START_MODE: 'all', STATE_DIR: tmpDir(), WEBHOOK_AUTH: value }, encoding: 'utf8', timeout: 5000,
    });
    assert.equal(status, 0);
    assert.deepEqual(JSON.parse(stdout.trim().split('\n').at(-1)), { modes: [mode, mode, mode] });
    assert.match(stdout, /"webhook_retry".*"status":401/);
    assert.match(stdout, /"webhook_error"/);
    assert.doesNotMatch(stdout + stderr, /SHOULD-NOT-APPEAR|v1=[0-9a-f]/);
  }
});
