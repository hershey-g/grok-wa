// Structured JSON-lines logger. Logs carry event names, IDs and counts only.
// As a second line of defence, any field whose name suggests content, a
// participant or a credential is dropped before it is written.

const FORBIDDEN_KEYS = new Set([
  'text', 'body', 'transcript', 'caption', 'token', 'key', 'secret',
  'authorization', 'from', 'to', 'reply_to', 'wa_id', 'phone', 'name', 'payload',
  'data_base64', 'filename', 'sender_id', 'api_key',
]);

export function createLogger({ write = (line) => process.stdout.write(line + '\n'), now = () => Date.now() } = {}) {
  function emit(level, event, fields = {}) {
    const rec = { ts: new Date(now()).toISOString(), level, event };
    for (const [k, v] of Object.entries(fields)) {
      if (FORBIDDEN_KEYS.has(k.toLowerCase())) continue;
      if (v === undefined) continue;
      if (typeof v === 'number' || typeof v === 'boolean' || v === null) rec[k] = v;
      else if (typeof v === 'string') rec[k] = v.length > 200 ? v.slice(0, 200) : v;
      // objects/arrays are never logged: they could carry message content.
    }
    write(JSON.stringify(rec));
  }
  return {
    info: (event, fields) => emit('info', event, fields),
    warn: (event, fields) => emit('warn', event, fields),
    error: (event, fields) => emit('error', event, fields),
  };
}

export const silentLogger = { info() {}, warn() {}, error() {} };
