import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { tmpDir } from './helpers.js';

const boxDir = fileURLToPath(new URL('../deploy/box/', import.meta.url));

function fixture(t) {
  const dir = tmpDir();
  const app = path.join(dir, 'source');
  const box = path.join(app, 'deploy', 'box');
  const env = {
    PATH: process.env.PATH,
    HOME: dir,
    STATE_DIR: path.join(dir, 'state'),
    WA_BOX_RUN_DIR: path.join(dir, 'run'),
    WA_BOX_LOCK_DIR: path.join(dir, 'lock'),
    WA_BOX_LOG_DIR: path.join(dir, 'logs'),
    WA_BOX_CHECK_SECONDS: '0.05',
    WA_BOX_HEARTBEAT_STALE_SECONDS: '1',
    WA_BOX_STOP_TIMEOUT_SECONDS: '1',
    WA_BOX_BACKOFF_MAX_SECONDS: '2',
    WA_BOX_HEALTHY_SECONDS: '2',
  };
  const trace = path.join(dir, 'trace');
  const events = () => fs.existsSync(trace) ? fs.readFileSync(trace, 'utf8').trim().split('\n') : [];
  fs.mkdirSync(box, { recursive: true });
  fs.mkdirSync(path.join(app, 'src'));
  fs.mkdirSync(path.join(app, 'test'));
  fs.writeFileSync(path.join(app, 'package.json'), '{"type":"module"}\n');
  const invoke = (script, ...args) => spawnSync('bash', [path.join(box, script), ...args], {
    env, encoding: 'utf8', timeout: 12_000,
  });
  const f = { dir, app, box, env, trace, events, invoke };
  t.after(() => {
    try {
      f.stopProcesses?.();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  return f;
}

function copyScript(f, name) {
  const script = path.join(f.box, name);
  fs.copyFileSync(path.join(boxDir, name), script);
  fs.chmodSync(script, 0o600); // Shell tests invoke bash explicitly.
  return script;
}

function readLog(f) {
  const file = path.join(f.env.WA_BOX_LOG_DIR, 'listener.log');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
}

function supervisorFixture(t, listenerCode) {
  const f = fixture(t);
  const script = copyScript(f, 'supervisor.sh');
  const listener = path.join(f.app, 'src', 'main.js');
  const foregrounds = [];
  fs.writeFileSync(listener, `
    import fs from 'node:fs';
    const trace = ${JSON.stringify(f.trace)};
    const record = (line) => fs.appendFileSync(trace, line + '\\n');
    const count = fs.existsSync(trace)
      ? fs.readFileSync(trace, 'utf8').split('\\n').filter((s) => s.startsWith('start ')).length + 1
      : 1;
    record('start ' + process.pid);
    ${listenerCode}
  `);
  f.starts = () => f.events().filter((s) => s.startsWith('start ')).map((s) => Number(s.split(' ')[1]));
  f.foreground = () => {
    const child = spawn('bash', [script, 'run'], { env: f.env, stdio: ['ignore', 'pipe', 'pipe'] });
    const output = [];
    child.stdout.on('data', (data) => output.push(data));
    child.stderr.on('data', (data) => output.push(data));
    foregrounds.push(child);
    const done = new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code) => resolve({ code, output: Buffer.concat(output).toString() }));
    });
    return done;
  };
  // Stop before removing the fixture. The fallback handles a broken supervisor.
  f.stopProcesses = () => {
    f.invoke('supervisor.sh', 'stop');
    for (const child of foregrounds) child.kill('SIGKILL');
    for (const pid of f.starts()) {
      try {
        const cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
        if (cmdline.includes(listener)) process.kill(pid, 'SIGKILL');
      } catch (err) {
        if (err.code !== 'ENOENT' && err.code !== 'ESRCH') throw err;
      }
    }
  };
  return f;
}

async function until(predicate, description, timeout = 8_000) {
  const deadline = Date.now() + timeout;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, description);
    await delay(25);
  }
}

function alive(pid) {
  try {
    return fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ').at(-1)[0] !== 'Z';
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ESRCH') return false;
    throw err;
  }
}

test('supervisor flock rejects a second instance', { timeout: 15_000 }, async (t) => {
  const f = supervisorFixture(t, "setInterval(() => {}, 50);");
  const first = f.foreground();
  await until(() => f.starts().length === 1, 'first listener started');
  const second = f.invoke('supervisor.sh', 'run');
  assert.equal(second.status, 1);
  assert.match(second.stdout, /another supervisor holds the lock/);
  assert.equal(f.starts().length, 1);
  assert.equal(f.invoke('supervisor.sh', 'stop').status, 0);
  assert.equal((await first).code, 0);
});

test('supervisor restarts crashes with backoff and resets it after a healthy run', { timeout: 15_000 }, async (t) => {
  const f = supervisorFixture(t, `
    if (count < 3) process.exit(7);
    if (count === 3) setTimeout(() => process.exit(5), 2200);
    else setInterval(() => {}, 50);
  `);
  const result = f.foreground();
  await until(() => f.starts().length === 4, 'listener restarted after each crash');
  assert.equal(f.invoke('supervisor.sh', 'stop').status, 0);
  const { code, output } = await result;
  assert.equal(code, 0);
  assert.deepEqual([...output.matchAll(/listener exited (\d+); restarting in (\d+)s/g)].map((m) => m.slice(1)),
    [['7', '1'], ['7', '2'], ['5', '1']]);
});

test('supervisor exits 78 without restarting a bad configuration', { timeout: 15_000 }, async (t) => {
  const f = supervisorFixture(t, 'process.exit(78);');
  const { code, output } = await f.foreground();
  assert.equal(code, 78);
  assert.match(output, /listener exited 78 .* supervisor stopped/);
  assert.equal(f.starts().length, 1);
  assert.equal(f.invoke('supervisor.sh', 'status').status, 1);
});

test('detached supervisor survives the launching shell and supports status and clean stop', { timeout: 15_000 }, async (t) => {
  const f = supervisorFixture(t, `
    process.on('SIGTERM', () => { record('term'); process.exit(0); });
    record('ready');
    setInterval(() => {}, 50);
  `);
  const start = f.invoke('supervisor.sh', 'start');
  assert.equal(start.status, 0, start.stdout + start.stderr);
  await until(() => f.events().includes('ready'), 'listener ready after the start shell exited');
  const status = f.invoke('supervisor.sh', 'status');
  assert.equal(status.status, 0);
  const pid = Number(status.stdout.match(/pid (\d+)/)?.[1]);
  assert.ok(pid > 0);
  const sessionId = Number(fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ').at(-1).split(' ')[3]);
  assert.equal(sessionId, pid, 'supervisor is a session leader');
  const [child] = f.starts();
  assert.equal(f.invoke('supervisor.sh', 'stop').status, 0);
  assert.ok(f.events().includes('term'));
  await until(() => !alive(child) && !alive(pid), 'supervisor and listener exited after stop');
  assert.equal(f.invoke('supervisor.sh', 'status').status, 1);
});

test('watchdog allows startup grace, escalates TERM to KILL on a stall and leaves a healthy listener running', { timeout: 18_000 }, async (t) => {
  const f = supervisorFixture(t, `
    const pulse = () => fs.writeFileSync(process.env.HEARTBEAT_FILE, '');
    if (count === 1) {
      process.on('SIGTERM', () => record('ignored-term'));
      record('ready');
      setInterval(() => {}, 50);
    } else {
      pulse();
      setInterval(pulse, 75);
    }
  `);
  f.env.HEARTBEAT_FILE = path.join(f.dir, 'heartbeat');
  // A stale heartbeat left by a previous run must still allow startup grace.
  fs.writeFileSync(f.env.HEARTBEAT_FILE, '');
  fs.utimesSync(f.env.HEARTBEAT_FILE, 1, 1);
  assert.equal(f.invoke('supervisor.sh', 'start').status, 0);
  await until(() => f.events().includes('ready'), 'first listener had time to start');
  await delay(200);
  assert.ok(!readLog(f).includes('heartbeat stale'));
  await until(() => f.starts().length === 2, 'watchdog restarted the stalled listener');
  const [hung, healthy] = f.starts();
  assert.ok(f.events().includes('ignored-term'));
  assert.match(readLog(f), /heartbeat stale or missing; restarting listener/);
  assert.match(readLog(f), /did not stop after TERM; sending KILL/);
  assert.equal(alive(hung), false);
  await delay(2_200);
  assert.equal(alive(healthy), true);
  assert.equal(f.starts().length, 2);
});

function startKillableSupervisor(f) {
  const started = f.invoke('supervisor.sh', 'start');
  assert.equal(started.status, 0, started.stdout + started.stderr);
  const pid = Number(started.stdout.match(/pid (\d+)/)?.[1]);
  assert.ok(pid > 0);
  return async () => {
    process.kill(pid, 'SIGKILL');
    await until(() => !alive(pid), 'supervisor died after SIGKILL');
  };
}

test('status reports an orphaned listener and stop terminates and removes its record', { timeout: 15_000 }, async (t) => {
  const f = supervisorFixture(t, `
    process.on('SIGTERM', () => { record('term'); process.exit(0); });
    record('ready');
    setInterval(() => {}, 50);
  `);
  const kill = startKillableSupervisor(f);
  await until(() => f.events().includes('ready'), 'listener ready');
  const [listener] = f.starts();
  await kill();
  assert.ok(alive(listener), 'listener survived the supervisor SIGKILL');

  const status = f.invoke('supervisor.sh', 'status');
  assert.equal(status.status, 1);
  assert.match(status.stdout, new RegExp(`orphaned listener is running .*pid ${listener}`));
  const pidFile = path.join(f.env.WA_BOX_RUN_DIR, 'listener.pid');
  assert.equal(Number(fs.readFileSync(pidFile, 'utf8').split(' ')[0]), listener);

  const stop = f.invoke('supervisor.sh', 'stop');
  assert.equal(stop.status, 0, stop.stdout + stop.stderr);
  assert.match(stop.stdout, /orphaned listener stopped/);
  assert.ok(f.events().includes('term'));
  assert.equal(alive(listener), false);
  assert.equal(fs.existsSync(pidFile), false);
});

test('start kills a TERM-resistant orphaned listener before launching another poller', { timeout: 15_000 }, async (t) => {
  const f = supervisorFixture(t, `
    if (count === 1) {
      process.on('SIGTERM', () => record('ignored-term'));
    } else {
      const firstPid = fs.readFileSync(trace, 'utf8').match(/^start (\\d+)/)[1];
      try {
        const state = fs.readFileSync('/proc/' + firstPid + '/stat', 'utf8').split(') ').at(-1)[0];
        if (state !== 'Z' && state !== 'X') record('overlap');
      } catch (err) {
        if (err.code !== 'ENOENT' && err.code !== 'ESRCH') throw err;
      }
    }
    record('ready ' + count);
    setInterval(() => {}, 50);
  `);
  const kill = startKillableSupervisor(f);
  await until(() => f.events().includes('ready 1'), 'first listener ready');
  await kill();
  const restart = f.invoke('supervisor.sh', 'start');
  assert.equal(restart.status, 0, restart.stdout + restart.stderr);
  await until(() => f.events().includes('ready 2'), 'replacement listener ready');

  const pollers = f.starts();
  assert.equal(pollers.length, 2);
  assert.deepEqual(pollers.filter(alive), [pollers[1]]);
  assert.ok(!f.events().includes('overlap'));
  assert.ok(f.events().includes('ignored-term'));
  assert.match(readLog(f), /did not stop after TERM; sending KILL/);
});

test('orphan cleanup discards a stale PID record without signalling the unrelated process', async (t) => {
  const f = fixture(t);
  copyScript(f, 'supervisor.sh');
  const unrelated = spawn('sleep', ['30'], { stdio: 'ignore' });
  t.after(() => unrelated.kill('SIGKILL'));
  await new Promise((resolve, reject) => {
    unrelated.once('spawn', resolve);
    unrelated.once('error', reject);
  });
  const stat = fs.readFileSync(`/proc/${unrelated.pid}/stat`, 'utf8').split(') ').at(-1).split(' ');
  const staleStamp = BigInt(stat[19]) + 1n;
  const bootId = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  const pidFile = path.join(f.env.WA_BOX_RUN_DIR, 'listener.pid');
  fs.mkdirSync(f.env.WA_BOX_RUN_DIR);
  fs.writeFileSync(pidFile, `${unrelated.pid} ${staleStamp} ${bootId}\n`);

  const stop = f.invoke('supervisor.sh', 'stop');
  assert.equal(stop.status, 0, stop.stdout + stop.stderr);
  assert.ok(alive(unrelated.pid));
  assert.equal(fs.existsSync(pidFile), false);
});

test('a whitespace-only HEARTBEAT_FILE keeps the watchdog disabled', { timeout: 15_000 }, async (t) => {
  const f = supervisorFixture(t, `
    if (process.env.HEARTBEAT_FILE.trim()) process.exit(78);
    setInterval(() => {}, 50);
  `);
  f.env.HEARTBEAT_FILE = '   ';
  assert.equal(f.invoke('supervisor.sh', 'start').status, 0);
  await until(() => f.starts().length === 1, 'listener started');
  const [listener] = f.starts();
  await delay(2_250);
  assert.doesNotMatch(readLog(f), /heartbeat stale/);
  assert.deepEqual(f.starts().filter(alive), [listener]);
  assert.equal(f.starts().length, 1);
});

test('a padded HEARTBEAT_FILE watches the trimmed path and restarts a stalled listener', { timeout: 15_000 }, async (t) => {
  const f = supervisorFixture(t, `
    const heartbeat = process.env.HEARTBEAT_FILE.trim();
    const pulse = () => {
      if (count > 1 || !fs.existsSync(heartbeat + '.pause')) fs.writeFileSync(heartbeat, '');
    };
    pulse();
    setInterval(pulse, 75);
  `);
  const heartbeat = path.join(f.dir, 'listener heartbeat');
  f.env.HEARTBEAT_FILE = ` \t\r\n${heartbeat}\v\f  `;
  assert.equal(f.invoke('supervisor.sh', 'start').status, 0);
  await until(() => fs.existsSync(heartbeat), 'listener wrote to the trimmed path');
  await delay(2_250);
  assert.doesNotMatch(readLog(f), /heartbeat stale/);
  assert.equal(f.starts().length, 1);

  fs.writeFileSync(heartbeat + '.pause', '');
  await until(() => f.starts().length === 2, 'watchdog restarted the stalled listener');
  assert.match(readLog(f), /heartbeat stale or missing; restarting listener/);
  assert.deepEqual(f.starts().filter(alive), [f.starts()[1]]);
});

test('startup clears old heartbeats on every launch and a future heartbeat stays fresh', { timeout: 15_000 }, async (t) => {
  const f = supervisorFixture(t, `
    const heartbeat = process.env.HEARTBEAT_FILE;
    record((fs.existsSync(heartbeat) ? 'old-heartbeat ' : 'cleared-heartbeat ') + count);
    fs.writeFileSync(heartbeat, '');
    const future = Date.now() / 1000 + 300;
    fs.utimesSync(heartbeat, future, future);
    if (count === 1) process.exit(7);
    setInterval(() => {}, 50);
  `);
  const heartbeat = path.join(f.dir, 'heartbeat');
  f.env.HEARTBEAT_FILE = heartbeat;
  fs.writeFileSync(heartbeat, '');
  fs.utimesSync(heartbeat, 1, 1);
  assert.equal(f.invoke('supervisor.sh', 'start').status, 0);
  await until(() => f.starts().length >= 2, 'listener relaunched after a crash');
  await until(() => f.events().some((event) => /heartbeat 2$/.test(event)), 'second launch checked the heartbeat');
  assert.deepEqual(f.events().filter((event) => /heartbeat [12]$/.test(event)), [
    'cleared-heartbeat 1', 'cleared-heartbeat 2',
  ]);
  await delay(2_250);
  assert.equal(f.starts().length, 2);
  assert.ok(alive(f.starts()[1]));
  assert.doesNotMatch(readLog(f), /heartbeat stale/);
});

test('supervisor creates private PID files and tightens reused runtime file permissions', { timeout: 15_000 }, async (t) => {
  const f = supervisorFixture(t, 'setInterval(() => {}, 50);');
  const mode = (file) => fs.statSync(file).mode & 0o777;
  const log = path.join(f.env.WA_BOX_LOG_DIR, 'listener.log');
  const lock = path.join(f.env.WA_BOX_LOCK_DIR, 'supervisor.lock');
  const supervisorPid = path.join(f.env.WA_BOX_RUN_DIR, 'supervisor.pid');
  const listenerPid = path.join(f.env.WA_BOX_RUN_DIR, 'listener.pid');
  for (const file of [lock, log]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '');
    fs.chmodSync(file, 0o644);
  }
  assert.equal(f.invoke('supervisor.sh', 'start').status, 0);
  await until(() => f.starts().length === 1, 'listener started');
  assert.equal(mode(log), 0o600);
  assert.equal(mode(lock), 0o600);
  for (const file of [supervisorPid, listenerPid]) {
    assert.equal(mode(file), 0o600);
    fs.chmodSync(file, 0o644);
  }
  assert.equal(f.invoke('supervisor.sh', 'status').status, 0);
  assert.equal(mode(supervisorPid), 0o600);
  assert.equal(mode(listenerPid), 0o600);
});

test('supervisor refuses symlinks on runtime PID, log and lock files', { timeout: 15_000 }, (t) => {
  const f = supervisorFixture(t, 'setInterval(() => {}, 50);');
  const target = path.join(f.dir, 'target');
  fs.writeFileSync(target, 'untouched\n');
  fs.chmodSync(target, 0o644);
  for (const [dir, name] of [
    [f.env.WA_BOX_LOG_DIR, 'listener.log'],
    [f.env.WA_BOX_RUN_DIR, 'supervisor.pid'],
    [f.env.WA_BOX_RUN_DIR, 'listener.pid'],
    [f.env.WA_BOX_LOCK_DIR, 'supervisor.lock'],
  ]) {
    fs.mkdirSync(dir, { recursive: true });
    const link = path.join(dir, name);
    fs.symlinkSync(target, link);
    const start = f.invoke('supervisor.sh', 'start');
    assert.equal(start.status, 1, start.stdout + start.stderr);
    assert.match(start.stdout, /refusing unsafe runtime file/);
    assert.equal(fs.readFileSync(target, 'utf8'), 'untouched\n');
    assert.equal(fs.statSync(target).mode & 0o777, 0o644);
    fs.unlinkSync(link);
  }
  assert.equal(f.starts().length, 0);
});

function installerFixture(t) {
  const f = fixture(t);
  copyScript(f, 'install.sh');
  const target = path.join(f.dir, 'installed box');
  f.env.WA_BOX_INSTALL_DIR = target;
  for (const file of ['README.md', '.env.example', 'deploy/wa-agent-listener.service', 'deploy/box/README.md', 'src/main.js']) {
    fs.writeFileSync(path.join(f.app, file), 'original\n');
  }
  fs.writeFileSync(path.join(f.box, 'supervisor.sh'), `
    printf '%s\\n' "$1" >> ${JSON.stringify(f.trace)}
  `);
  const testFile = path.join(f.app, 'test', 'smoke.test.js');
  const writeTest = (pass) => fs.writeFileSync(testFile, `
    import { test } from 'node:test';
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    test('installed smoke test', () => {
      assert.match(process.cwd(), /[.]stage[.]/);
      fs.appendFileSync(${JSON.stringify(f.trace)}, 'test\\n');
      assert.equal(${pass}, true);
    });
  `);
  writeTest(true);
  f.install = (...args) => f.invoke('install.sh', ...args);
  f.backups = () => fs.readdirSync(f.dir).filter((name) => name.startsWith('installed box.backup.'));
  return { ...f, target, writeTest };
}

test('installer tests a clean staged copy and then stops and starts the supervisor', (t) => {
  const f = installerFixture(t);
  fs.writeFileSync(path.join(f.app, '.env'), 'private fixture\n');
  fs.mkdirSync(path.join(f.app, 'auth'));
  const install = f.install(f.target);
  assert.equal(install.status, 0, install.stdout + install.stderr);
  assert.deepEqual(f.events(), ['test', 'stop', 'start']);
  assert.ok(fs.existsSync(path.join(f.target, 'src', 'main.js')));
  assert.ok(fs.existsSync(path.join(f.target, '.env.example')));
  assert.equal(fs.existsSync(path.join(f.target, '.env')), false);
  assert.equal(fs.existsSync(path.join(f.target, 'auth')), false);
  assert.deepEqual(f.backups(), []);
});

test('installer backs up old code, keeps local configuration and state, and supports skipping restart', (t) => {
  const f = installerFixture(t);
  f.env.WA_BOX_SKIP_RESTART = '1';
  const first = f.install();
  assert.equal(first.status, 0, first.stdout + first.stderr);
  const localFiles = ['.env', 'auth.json', 'state.json'];
  for (const file of localFiles) fs.writeFileSync(path.join(f.target, file), 'local fixture\n');
  fs.writeFileSync(path.join(f.app, 'src', 'main.js'), 'updated\n');
  const update = f.install();
  assert.equal(update.status, 0, update.stdout + update.stderr);
  assert.deepEqual(f.events(), ['test', 'test']);
  const [backup] = f.backups();
  assert.match(backup, /[.]backup[.]\d{8}T\d{6}Z[.]/);
  assert.equal(fs.readFileSync(path.join(f.dir, backup, 'src', 'main.js'), 'utf8'), 'original\n');
  assert.equal(fs.readFileSync(path.join(f.target, 'src', 'main.js'), 'utf8'), 'updated\n');
  for (const file of localFiles) {
    assert.equal(fs.readFileSync(path.join(f.target, file), 'utf8'), 'local fixture\n');
    assert.equal(fs.existsSync(path.join(f.dir, backup, file)), false);
  }
});

test('installer leaves the current copy and supervisor alone when release tests fail', (t) => {
  const f = installerFixture(t);
  const first = f.install();
  assert.equal(first.status, 0, first.stdout + first.stderr);
  f.writeTest(false);
  fs.writeFileSync(path.join(f.app, 'src', 'main.js'), 'broken\n');
  const update = f.install();
  assert.equal(update.status, 1);
  assert.match(update.stderr, /Installation tests failed/);
  assert.deepEqual(f.events(), ['test', 'stop', 'start', 'test']);
  assert.equal(fs.readFileSync(path.join(f.target, 'src', 'main.js'), 'utf8'), 'original\n');
});
