import { test } from 'node:test';
import assert from 'node:assert/strict';
import { signatureHeader, verifySignature, SIGNATURE_HEADER } from '../src/sign.js';
import { SECRET } from './helpers.js';

test('signing: header name is exactly X-Hub-Signature-256', () => {
  assert.equal(SIGNATURE_HEADER, 'X-Hub-Signature-256');
});

test('signing: known-secret vector is pinned (t=<unix>,v1=<hex hmac over "<t>.<body>">)', () => {
  // Independently computed with:
  //   printf '%s' '1700000000.{"hello":"world"}' | openssl dgst -sha256 -hmac 'whsec_test_known_secret' -hex
  const h = signatureHeader(SECRET, '{"hello":"world"}', 1700000000);
  assert.equal(h, 't=1700000000,v1=e5fc8f54325b9598a06b55734ca9ee2ef885ab022ff3dfd284129d51f9a34123');
  assert.match(h, /^t=\d+,v1=[0-9a-f]{64}$/);
});

test('signing: verify accepts the right secret and rejects tampering', () => {
  const body = '{"source":"whatsapp-agent","update_id":"wamid.X"}';
  const h = signatureHeader(SECRET, body, 1765000000);
  assert.ok(verifySignature(SECRET, body, h, { nowSeconds: 1765000010 }));
  assert.ok(!verifySignature('wrong', body, h));
  assert.ok(!verifySignature(SECRET, body + ' ', h));
  assert.ok(!verifySignature(SECRET, body, h.replace('t=1765000000', 't=1765000001')));
  assert.ok(!verifySignature(SECRET, body, h, { nowSeconds: 1765000000 + 3600 }), 'stale t rejected');
});
