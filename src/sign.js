// Webhook signature: X-Hub-Signature-256: t=<unix seconds>,v1=<hex HMAC-SHA256>
// keyed with WEBHOOK_SECRET over the string "<t>.<raw body>".

import crypto from 'node:crypto';

export const SIGNATURE_HEADER = 'X-Hub-Signature-256';

export function signatureHeader(secret, rawBody, unixSeconds) {
  const t = Math.floor(unixSeconds);
  const v1 = crypto.createHmac('sha256', secret).update(`${t}.${rawBody}`, 'utf8').digest('hex');
  return `t=${t},v1=${v1}`;
}

/** Receiver-side check, used by tests and documented for the webhook owner. */
export function verifySignature(secret, rawBody, header, { nowSeconds, toleranceSeconds = 300 } = {}) {
  const m = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(header || '');
  if (!m) return false;
  const t = Number(m[1]);
  if (nowSeconds !== undefined && Math.abs(nowSeconds - t) > toleranceSeconds) return false;
  const expected = crypto.createHmac('sha256', secret).update(`${t}.${rawBody}`, 'utf8').digest();
  const got = Buffer.from(m[2], 'hex');
  return got.length === expected.length && crypto.timingSafeEqual(got, expected);
}
