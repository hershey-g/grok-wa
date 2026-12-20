// State store fail-closed behaviour and the single-instance lock.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { StateStore, CorruptStateError, acquireLock } from '../src/store.js';
import { tmpDir, TOKEN, SECRET, WEBHOOK, USER } from './helpers.js';

const MAIN = fileURLToPath(new URL('../src/main.js', import.meta.url));

function deadPid() {
  const r = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' });
  return Number(r.stdout);
}

test('acquireLock: free dir -> lock file with our pid (0600); release removes it', () => {
  const dir = tmpDir();
  const release = acquireLock(dir);
  const lock = path.join(dir, 'listener.lock');
  assert.equal(fs.readFileSync(lock, 'utf8'), String(process.pid));
  assert.equal(fs.statSync(lock).mode & 0o777, 0o600);
  release();
  assert.ok(!fs.existsSync(lock));
});

test('acquireLock: a live pid holding the lock refuses a second instance', async () => {
  const dir = tmpDir();
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
  try {
    await new Promise((r) => child.once('spawn', r));
    fs.writeFileSync(path.join(dir, 'listener.lock'), String(child.pid));
    assert.throws(() => acquireLock(dir), new RegExp(`another listener \\(pid ${child.pid}\\)`));
    assert.equal(fs.readFileSync(path.join(dir, 'listener.lock'), 'utf8'), String(child.pid), 'live lock untouched');
  } finally {
    child.kill('SIGKILL');
  }
});

test('acquireLock: a stale lock (dead pid, garbage, our own pid) is taken over', () => {
  for (const content of [String(deadPid()), 'garbage', '', String(process.pid)]) {
    const dir = tmpDir();
    fs.writeFileSync(path.join(dir, 'listener.lock'), content);
    const release = acquireLock(dir);
    assert.equal(fs.readFileSync(path.join(dir, 'listener.lock'), 'utf8'), String(process.pid), JSON.stringify(content));
    release();
  }
});

test('acquireLock: EPERM from kill(pid, 0) means the pid is alive (another user) -> refused', (t) => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'listener.lock'), '424242');
  const probed = [];
  t.mock.method(process, 'kill', (pid, sig) => {
    probed.push([pid, sig]);
    throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
  });
  assert.throws(() => acquireLock(dir), /another listener \(pid 424242\)/);
  assert.deepEqual(probed, [[424242, 0]]);
  assert.ok(fs.existsSync(path.join(dir, 'listener.lock')));

  // ESRCH (no such process) is stale and is taken over.
  t.mock.method(process, 'kill', () => { throw Object.assign(new Error('no such process'), { code: 'ESRCH' }); });
  const release = acquireLock(dir);
  assert.equal(fs.readFileSync(path.join(dir, 'listener.lock'), 'utf8'), String(process.pid));
  release();
});

const CORRUPT = {
  'invalid JSON': '{"offset":"12", CONTENT-MARKER',
  'empty file': '',
  'array': '["CONTENT-MARKER"]',
  'string': '"CONTENT-MARKER"',
  'delivered not an array': '{"offset":"5","delivered":"CONTENT-MARKER"}',
  'delivered with non-strings': '{"offset":"5","delivered":[1,2]}',
  'offset not numeric': '{"offset":"CONTENT-MARKER","delivered":[]}',
  'startedAt not a number': '{"offset":null,"startedAt":"CONTENT-MARKER"}',
};

test('StateStore: corrupt state.json throws CorruptStateError without quoting file content', () => {
  for (const [name, content] of Object.entries(CORRUPT)) {
    const dir = tmpDir();
    fs.writeFileSync(path.join(dir, 'state.json'), content);
    assert.throws(() => new StateStore(dir), (err) => {
      assert.ok(err instanceof CorruptStateError, name);
      assert.ok(!err.message.includes('CONTENT-MARKER'), name);
      return true;
    });
    assert.equal(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'), content, 'file left untouched');
  }
});

test('StateStore: valid states still load (missing file, legacy numeric offset, partial object)', () => {
  assert.equal(new StateStore(tmpDir()).offset, null);
  for (const [content, offset] of [['{"offset":42,"delivered":[]}', '42'], ['{}', null], ['{"offset":"9223372036854775806"}', '9223372036854775806']]) {
    const dir = tmpDir();
    fs.writeFileSync(path.join(dir, 'state.json'), content);
    assert.equal(new StateStore(dir).offset, offset);
  }
});

test('service fails closed with exit 78 on a corrupt state.json (file untouched, no lock, no poll)', () => {
  for (const [name, content] of Object.entries(CORRUPT)) {
    const dir = tmpDir();
    const file = path.join(dir, 'state.json');
    fs.writeFileSync(file, content);
    const r = spawnSync(process.execPath, [MAIN], {
      encoding: 'utf8',
      timeout: 10_000,
      env: {
        PATH: process.env.PATH,
        WHATSAPP_AGENT_TOKEN: TOKEN, WEBHOOK_URL: WEBHOOK, WEBHOOK_SECRET: SECRET, ALLOWED_SENDERS: USER,
        WHATSAPP_API_BASE: 'https://127.0.0.1:9/agent/v1', // unroutable: must exit before polling
        STATE_DIR: dir,
      },
    });
    assert.equal(r.status, 78, name);
    const out = r.stdout + r.stderr;
    const recs = out.trim().split('\n').map((l) => JSON.parse(l));
    assert.ok(recs.some((x) => x.event === 'state_error' && x.level === 'error'), name);
    assert.ok(!recs.some((x) => x.event === 'listener_started'), name);
    for (const bad of ['CONTENT-MARKER', TOKEN, SECRET, USER]) assert.ok(!out.includes(bad), `${name}: ${bad}`);
    assert.equal(fs.readFileSync(file, 'utf8'), content, `${name}: untouched`);
    assert.deepEqual(fs.readdirSync(dir), ['state.json'], `${name}: no lock or temp file`);
  }
});
