// Features that were removed must stay removed: no listening port, no
// sending, no calendar-based hold.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config.js';

const SRC = fileURLToPath(new URL('../src/', import.meta.url));

test('src/*.js contain no createServer, .listen(, /send, hebcal or PORT', () => {
  const files = fs.readdirSync(SRC).filter((f) => f.endsWith('.js'));
  assert.ok(files.length >= 9, 'all source files scanned');
  for (const f of files) {
    const src = fs.readFileSync(path.join(SRC, f), 'utf8');
    for (const banned of ['createServer', '.listen(', '/send', 'PORT']) {
      assert.ok(!src.includes(banned), `${f} contains ${banned}`);
    }
    assert.ok(!/hebcal/i.test(src), `${f} mentions hebcal`);
  }
});

test('loadConfig ignores PORT', () => {
  const base = {
    WHATSAPP_AGENT_TOKEN: 't', WEBHOOK_URL: 'https://hooks.example.test/x', WEBHOOK_SECRET: 's', ALLOWED_SENDERS: 'user:1',
  };
  const without = loadConfig(base);
  for (const PORT of ['8080', '0', 'not-a-port', '']) {
    const withPort = loadConfig({ ...base, PORT });
    assert.deepEqual(withPort.errors, []);
    assert.deepEqual(withPort.cfg, without.cfg);
    assert.ok(!Object.keys(withPort.cfg).some((k) => /port/i.test(k)));
  }
});
