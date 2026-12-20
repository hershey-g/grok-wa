// Durable state: one JSON file, replaced atomically (temp file + fsync +
// rename + directory fsync), so a crash leaves either the old or the new
// state, never a partial one.

import fs from 'node:fs';
import path from 'node:path';

export function atomicWriteFileSync(file, data) {
  const dir = path.dirname(file);
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${Date.now()}.tmp`);
  const fd = fs.openSync(tmp, 'w', 0o600);
  try {
    fs.writeSync(fd, data);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
  // Make the rename itself durable.
  const dfd = fs.openSync(dir, 'r');
  try { fs.fsyncSync(dfd); } finally { fs.closeSync(dfd); }
}

export function readJsonSync(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

const RECENT_IDS_LIMIT = 2000;

/** state.json exists but cannot be trusted. Never carries file content. */
export class CorruptStateError extends Error {
  constructor(file, reason) {
    super(`${file} is corrupt (${reason}); fix or remove it`);
    this.name = 'CorruptStateError';
    this.reason = reason;
  }
}

function validate(file, loaded) {
  if (loaded === null) return;
  if (typeof loaded !== 'object' || Array.isArray(loaded)) throw new CorruptStateError(file, 'not an object');
  const { offset = null, startedAt = null, delivered = [], acked = [] } = loaded;
  if (!(offset === null || (typeof offset === 'string' && /^-?\d+$/.test(offset)) || Number.isInteger(offset))) {
    throw new CorruptStateError(file, 'bad offset');
  }
  if (!(startedAt === null || Number.isFinite(startedAt))) throw new CorruptStateError(file, 'bad startedAt');
  if (!Array.isArray(delivered) || !delivered.every((x) => typeof x === 'string')) {
    throw new CorruptStateError(file, 'bad delivered');
  }
  if (!Array.isArray(acked) || !acked.every((x) => typeof x === 'string')) {
    throw new CorruptStateError(file, 'bad acked');
  }
}

function emptyState() {
  return {
    version: 1,
    // next_offset from the API, kept as a decimal string so a 64-bit value
    // is never rounded. null means "not started yet".
    offset: null,
    // Unix seconds of the very first start (START_MODE=new skips older messages).
    startedAt: null,
    // Recently forwarded update ids, so a re-polled batch is never re-sent.
    delivered: [],
    // Recently acknowledged update ids, including those still awaiting forwarding.
    acked: [],
  };
}

export class StateStore {
  constructor(stateDir) {
    this.dir = stateDir;
    this.file = path.join(stateDir, 'state.json');
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    let loaded;
    try {
      loaded = readJsonSync(this.file);
    } catch (err) {
      // Unparsable JSON. The parser's message can quote file content: drop it.
      if (err instanceof SyntaxError) throw new CorruptStateError(this.file, 'invalid JSON');
      throw err;
    }
    validate(this.file, loaded);
    this.state = { ...emptyState(), ...(loaded || {}) };
    if (this.state.offset !== null) this.state.offset = String(this.state.offset);
  }

  get offset() { return this.state.offset; }
  get startedAt() { return this.state.startedAt; }

  isKnown(updateId) {
    return this.state.delivered.includes(updateId);
  }

  isAcked(updateId) {
    return this.state.acked.includes(updateId);
  }

  /** Apply a mutation and persist it atomically before returning. */
  commit(mutate) {
    const next = structuredClone(this.state);
    mutate(next);
    if (next.delivered.length > RECENT_IDS_LIMIT) next.delivered = next.delivered.slice(-RECENT_IDS_LIMIT);
    if (next.acked.length > RECENT_IDS_LIMIT) next.acked = next.acked.slice(-RECENT_IDS_LIMIT);
    atomicWriteFileSync(this.file, JSON.stringify(next));
    this.state = next;
  }
}

/** Single-instance guard per state dir (the API allows one poller per key). */
export function acquireLock(stateDir) {
  const lock = path.join(stateDir, 'listener.lock');
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lock, 'wx', 0o600);
      fs.writeSync(fd, String(process.pid));
      fs.closeSync(fd);
      return () => { try { fs.unlinkSync(lock); } catch { /* ignore */ } };
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      const pid = Number(fs.readFileSync(lock, 'utf8'));
      let alive = false;
      if (pid > 0) {
        try { process.kill(pid, 0); alive = true; } catch (e) { alive = e.code === 'EPERM'; }
      }
      if (alive && pid !== process.pid) throw new Error(`another listener (pid ${pid}) holds ${lock}`);
      fs.unlinkSync(lock); // stale
    }
  }
  throw new Error('could not acquire lock');
}
