// Minimal client for the WhatsApp Agent Platform API (developer manual v1,
// Aug 25 2026). Auth: "Authorization: Bearer <API token>".

import crypto from 'node:crypto';
import { MAX_TRANSCRIBE_BYTES, mediaSize, mediaType, sha256Hex } from './media.js';

export const DEFAULT_API_BASE = 'https://api.whatsapp.com/agent/v1';
export const MAX_POLL_TIMEOUT_S = 25; // manual: timeout range 0-25
export const POLL_LIMIT = 100;        // manual: limit <= 100
export const DEFAULT_MEDIA_FETCH_TIMEOUT_MS = 30_000;
const MEDIA_METADATA_MAX_BYTES = 64 * 1024;
// The WhatsApp Agent Platform manual requires the same token on the CDN GET.
const MEDIA_CDN_ORIGIN = 'https://lookaside.fbsbx.com';

export class ApiError extends Error {
  constructor(status, code, retryAfter) {
    super(`whatsapp api http ${status}${code ? ` code ${code}` : ''}`);
    this.status = status;
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

export class MediaDownloadError extends Error {
  constructor(status, metadata, { retryable = false, retryAfter = null, timedOut = false } = {}) {
    super('media download failed');
    this.status = status;
    this.metadata = metadata;
    this.retryable = retryable;
    this.retryAfter = retryAfter;
    this.timedOut = timedOut;
  }
}

async function errorFrom(res) {
  let code;
  try { code = (await res.json())?.error?.code; } catch { /* ignore */ }
  return new ApiError(res.status, code, res.headers.get('retry-after'));
}

function httpsUrl(value) {
  // Check the authority before URL normalization can discard empty userinfo.
  if (typeof value !== 'string' || !/^https:\/\/[^/@?#\\]+(?:[/?#]|$)/i.test(value)) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password ? url : null;
  } catch {
    return null;
  }
}

async function mediaResponse(fetch, url, request, metadata) {
  let res;
  try {
    request.signal.throwIfAborted();
    res = await fetch(url, request);
  } catch {
    throw new MediaDownloadError(0, metadata, { retryable: true });
  }
  if (res.status === 200) return res;
  void res.body?.cancel().catch(() => {});
  throw new MediaDownloadError(res.status, metadata, {
    retryable: res.status === 429 || (res.status >= 500 && res.status <= 599),
    retryAfter: res.headers.get('retry-after'),
  });
}

async function* mediaChunks(res, signal, metadata) {
  if (!res.body) throw new MediaDownloadError(res.status, metadata);
  const reader = res.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    signal.throwIfAborted();
    for (;;) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) return;
      yield value;
    }
  } catch {
    throw new MediaDownloadError(res.status, metadata, { retryable: true });
  } finally {
    signal.removeEventListener('abort', cancel);
    cancel();
    reader.releaseLock();
  }
}

async function readMediaMetadata(res, signal) {
  const chunks = [];
  let size = 0;
  for await (const chunk of mediaChunks(res, signal)) {
    size += chunk.length;
    if (size > MEDIA_METADATA_MAX_BYTES) throw new MediaDownloadError(res.status);
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
  } catch {
    throw new MediaDownloadError(res.status);
  }
}

/** Iterate the change values of a GET /updates response, in order. */
function* changeValues(body) {
  for (const entry of body?.entry ?? []) {
    for (const change of entry?.changes ?? []) yield change?.value;
  }
}

/** Iterate inbound messages in order, each with the index of the change it came in. */
export function* inboundMessages(body) {
  let change = 0;
  for (const value of changeValues(body)) {
    for (const msg of value?.messages ?? []) yield { msg, change };
    change++;
  }
}

/** Iterate delivery receipts in order, with the same change index. Anything but a list is ignored. */
export function* deliveryReceipts(body) {
  let change = 0;
  for (const value of changeValues(body)) {
    if (Array.isArray(value?.statuses)) {
      for (const receipt of value.statuses) yield { receipt, change };
    }
    change++;
  }
}

export function createWhatsAppClient({
  token, apiBase = DEFAULT_API_BASE, fetch = globalThis.fetch,
  mediaTimeoutMs = DEFAULT_MEDIA_FETCH_TIMEOUT_MS, timeoutSignal = AbortSignal.timeout,
}) {
  if (!token) throw new Error('WHATSAPP_AGENT_TOKEN is required');
  const apiUrl = httpsUrl(apiBase);
  if (!apiUrl || apiUrl.search || apiUrl.hash) throw new Error('invalid WhatsApp API base');
  const auth = { Authorization: `Bearer ${token}` };
  const base = apiUrl.origin + apiUrl.pathname.replace(/\/+$/, '');

  return {
    /**
     * GET /updates. Returns { status: 204 } or { status: 200, body, nextOffset }.
     * nextOffset is a decimal string taken from the raw JSON so 64-bit values
     * survive unchanged. Throws ApiError for any other status.
     */
    async getUpdates({ offset, timeoutS = MAX_POLL_TIMEOUT_S, limit = POLL_LIMIT, signal }) {
      const t = Math.max(0, Math.min(MAX_POLL_TIMEOUT_S, Math.floor(timeoutS)));
      const qs = new URLSearchParams();
      if (offset !== null && offset !== undefined) qs.set('offset', String(offset));
      qs.set('limit', String(limit));
      qs.set('timeout', String(t));
      const ctl = AbortSignal.timeout((t + 20) * 1000);
      const res = await fetch(`${base}/updates?${qs}`, {
        headers: auth,
        signal: signal ? AbortSignal.any([signal, ctl]) : ctl,
      });
      if (res.status === 204) return { status: 204 };
      if (res.status !== 200) throw await errorFrom(res);
      const raw = await res.text();
      const body = JSON.parse(raw);
      const m = /"next_offset"\s*:\s*(-?\d+)/.exec(raw);
      if (!m) throw new Error('updates response without next_offset');
      return { status: 200, body, nextOffset: m[1] };
    },

    /** Mark an inbound message read, show typing, and return the HTTP status. */
    async markReadWithTyping(messageId, { signal } = {}) {
      const res = await fetch(`${base}/statuses`, {
        method: 'POST',
        headers: { ...auth, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          status: 'read',
          message_id: messageId,
          typing_indicator: { type: 'text' },
        }),
        redirect: 'manual',
        signal,
      });
      // Only the status matters. Release the body without waiting for it.
      void res.body?.cancel().catch(() => {});
      return res.status;
    },

    /** GET /media/<id> then the content. Retain bytes only up to retainBytes. */
    async downloadMedia(mediaId, { signal, retainBytes = MAX_TRANSCRIBE_BYTES } = {}) {
      let encodedId;
      try { encodedId = encodeURIComponent(mediaId); } catch { throw new MediaDownloadError(0); }
      if (!encodedId || encodedId === '.' || encodedId === '..') throw new MediaDownloadError(0);
      const timeout = timeoutSignal(mediaTimeoutMs);
      const attemptSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
      const request = { headers: auth, redirect: 'manual', signal: attemptSignal };
      try {
        const metaRes = await mediaResponse(fetch, `${base}/media/${encodedId}`, request);
        const meta = await readMediaMetadata(metaRes, attemptSignal);
        const metadata = {
          mimeType: typeof meta?.mime_type === 'string' ? meta.mime_type : null,
          sizeBytes: mediaSize(meta?.file_size),
          sha256: sha256Hex(meta?.sha256),
        };
        const url = httpsUrl(meta?.url);
        if (!url || (url.origin !== apiUrl.origin && url.origin !== MEDIA_CDN_ORIGIN)) {
          throw new MediaDownloadError(0, metadata);
        }
        const binRes = await mediaResponse(fetch, url, request, metadata);
        const contentType = binRes.headers.get('content-type');
        if (!metadata.mimeType && mediaType(contentType) !== 'application/octet-stream') metadata.mimeType = contentType;
        const chunks = [];
        const hash = crypto.createHash('sha256');
        let sizeBytes = 0;
        // Fetch may decompress the body, so measure the actual bytes as they arrive.
        for await (const chunk of mediaChunks(binRes, attemptSignal, metadata)) {
          sizeBytes += chunk.length;
          hash.update(chunk);
          if (sizeBytes <= retainBytes) chunks.push(chunk);
          else chunks.length = 0;
        }
        const sha256 = hash.digest('hex');
        if (meta.sha256 != null && sha256 !== metadata.sha256) {
          throw new MediaDownloadError(binRes.status, metadata);
        }
        const bytes = sizeBytes <= retainBytes ? Buffer.concat(chunks, sizeBytes) : null;
        return { bytes, mimeType: metadata.mimeType, sizeBytes, sha256 };
      } catch (err) {
        // AbortSignal.any keeps the first reason, including a caller's budget timeout.
        const reason = attemptSignal.reason;
        if (err instanceof MediaDownloadError && attemptSignal.aborted &&
            (reason?.name === 'TimeoutError' || (timeout.aborted && reason === timeout.reason))) {
          throw new MediaDownloadError(0, err.metadata, { retryable: true, timedOut: true });
        }
        throw err;
      }
    },
  };
}
