// The poll -> forward loop.
//
// Delivery rules:
//  * One poll at a time, at most `pollsPerMinute` (<= 15) in any rolling minute,
//    timeout never above 25 s.
//  * Each inbound message is POSTed to the webhook, in order, retried with
//    backoff until it gets a 2xx. Its update_id is then recorded durably.
//  * next_offset is persisted (atomically) only after every message of the
//    batch has been forwarded with a 2xx, so a crash re-polls the same batch;
//    already-forwarded update_ids are skipped, so nothing is sent twice.
//  * Only messages whose `from` is in ALLOWED_SENDERS are forwarded. Others
//    are dropped (no media download, no webhook call) and the offset still
//    advances past them. Logs carry the message id and a count, never the sender.
//  * A new inbound owner message starts a best-effort read and typing status as
//    soon as it is accepted, beside media, transcription and the webhook. It
//    never delays the forward. Typing refreshes for at most `typingMaxSeconds`.
//  * With `typingStopOnReply`, a delivery receipt for a new outbound message to
//    ACK_SENDER ends the refresh. Receipts never affect forwarding or offsets.
//  * 409 (another poller), 429 (Retry-After honoured, clamped to 1-300 s plus
//    jitter) and 5xx back off.

import { constants as osConstants } from 'node:os';
import { mkdir, utimes, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { Backoff, RollingWindow, retryAfterDelay, realSleep } from './backoff.js';
import { signatureHeader, SIGNATURE_HEADER } from './sign.js';
import { ApiError, MediaDownloadError, deliveryReceipts, inboundMessages, MAX_POLL_TIMEOUT_S } from './whatsapp.js';
import { DEFAULT_MEDIA_INLINE_MAX_BYTES, MAX_TRANSCRIBE_BYTES, mediaExtension, mediaSize, mediaType, sha256Hex } from './media.js';
import { TranscriptionError } from './transcribe.js';

export const MAX_POLLS_PER_MINUTE = 15;
const MAX_STATUS_CALLS_PER_MINUTE = 12;
const BACKGROUND_STATUS_WINDOW_LIMIT = 8;
const ACK_TIMEOUT_MS = 5_000;
const TYPING_REFRESH_MS = 20_000;
export const MAX_TYPING_SECONDS = 300;
const MAX_SEEN_OUTBOUND_IDS = 1_000;
const ACK_ERROR_NAMES = new Set(['Error', 'TypeError', 'AbortError', 'TimeoutError', 'DOMException', 'AggregateError']);
const ACK_ERROR_CODES = new Set([
  ...Object.keys(osConstants.errno), 'ABORT_ERR', 'EAI_AGAIN', 'EAI_FAIL', 'EAI_NONAME', 'ENOTFOUND',
  'ERR_TLS_CERT_ALTNAME_INVALID', 'CERT_HAS_EXPIRED', 'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET', 'UND_ERR_ABORTED',
]);
const ACK_TIMEOUT_CODES = new Set([
  'ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT',
]);
const MEDIA_DOWNLOAD_ATTEMPTS = 4;
export const MEDIA_DOWNLOAD_BUDGET_MS = 120_000;
const LOGGABLE_MEDIA_ID = /^[a-z0-9_-]{1,128}$/i;
const ATTACHMENT_TYPES = new Set(['image', 'document', 'video', 'sticker']);
const FAILED_TRANSCRIPT = "voice note, couldn't transcribe";

export function messageKind(msg) {
  const type = msg?.type;
  if (type === 'audio') return 'voice';
  if (type === 'text' || ATTACHMENT_TYPES.has(type)) return type;
  return 'other';
}

function timestampMs(timestamp) {
  const ms = Number(timestamp) * 1000;
  return ms > 0 && ms <= 8.64e15 ? ms : null;
}

/** Unix seconds as a string (the manual's form) or number, in ms. Null if malformed. */
function unixTimeMs(timestamp) {
  const valid = typeof timestamp === 'number' || (typeof timestamp === 'string' && /^\d+$/.test(timestamp));
  return valid ? timestampMs(timestamp) : null;
}

function ackErrorDetails(err) {
  try {
    const name = err?.name;
    const cause = err?.cause;
    const causeCode = cause?.code;
    return { name, causeName: cause?.name, code: typeof causeCode === 'string' ? causeCode : err?.code };
  } catch {
    return { name: null, causeName: null, code: null };
  }
}

function formatReplyTo(from) {
  // The manual's `from` is already "user:<id>" and must be sent back unchanged.
  return from.startsWith('user:') ? from : `user:${from}`;
}

export function isDirectAckSender(from) {
  return typeof from === 'string' && from.length > 0 && !from.startsWith('group:') && !from.includes('@g.us');
}

export function buildPayload(msg, {
  updateId, nowMs, media = null, transcript = null, elevenLabsEnabled = false,
  transcriptProvider = null, transcriptFallbackReason = null,
}) {
  const from = String(msg?.from ?? '');
  const kind = messageKind(msg);
  let text = '';
  if (kind === 'text') text = String(msg.text?.body ?? '');
  else if (msg?.type && typeof msg[msg.type]?.caption === 'string') text = msg[msg.type].caption;
  return {
    source: 'whatsapp-agent',
    update_id: updateId,
    from,
    reply_to: formatReplyTo(from),
    kind,
    transcript_status: kind === 'voice' ? (transcript === null ? 'failed' : 'ok') : 'none',
    ...(elevenLabsEnabled && {
      transcript_provider: transcriptProvider,
      transcript_fallback_reason: transcriptFallbackReason,
    }),
    text,
    transcript: kind === 'voice' ? (transcript ?? FAILED_TRANSCRIPT) : '',
    received_at: new Date(timestampMs(msg?.timestamp) ?? nowMs).toISOString(),
    media,
  };
}

export function createListener({
  wa, store, webhookUrl, webhookSecret, allowedSenders, ackSender, transcriber, log,
  fetch = globalThis.fetch, now = () => Date.now(), sleep = realSleep,
  pollsPerMinute = 14, pollTimeoutS = MAX_POLL_TIMEOUT_S, startMode = 'new',
  transcribeAttempts = 4, backoffOpts = {}, mediaInlineMaxBytes = DEFAULT_MEDIA_INLINE_MAX_BYTES,
  heartbeatFile, typingMaxSeconds = MAX_TYPING_SECONDS, typingStopOnReply = false,
  webhookAuth = 'signature',
}) {
  if (!webhookUrl) throw new Error('WEBHOOK_URL is required');
  if (!webhookSecret) throw new Error('WEBHOOK_SECRET is required');
  const allowed = new Set([...(allowedSenders ?? [])].map((x) => String(x).trim()).filter(Boolean));
  if (!allowed.size) throw new Error('ALLOWED_SENDERS is required'); // fail closed
  const ackEnabled = allowed.has(ackSender) && isDirectAckSender(ackSender);
  if (!ackEnabled) log.warn('ack_disabled', { reason: 'ACK_SENDER must be an allowlisted direct address' });
  const polls = new RollingWindow(Math.min(MAX_POLLS_PER_MINUTE, Math.max(1, pollsPerMinute)));
  const statusCalls = new RollingWindow(MAX_STATUS_CALLS_PER_MINUTE);
  // update_id -> { typing, done }. `typing` is { updateId, sequence, sentAtMs, replied }.
  const pendingAcks = new Map();
  const seenOutboundIds = new Set();
  const activeRefreshes = new Set();
  // Only the configured direct ACK_SENDER has a typing job.
  let typingJob = null;
  let ackSequence = 0;
  let latestTypingSequence = 0;
  const pollBackoff = new Backoff(backoffOpts);
  const controller = new AbortController();
  const signal = controller.signal;
  const retryAfterOpts = { jitter: backoffOpts.jitter ?? 0.2, random: backoffOpts.random ?? Math.random };
  const stats = { polls: 0, forwarded: 0, skipped: 0, dropped: 0, webhookFailures: 0 };

  async function heartbeat() {
    try {
      await mkdir(dirname(heartbeatFile), { recursive: true, mode: 0o700 });
      const time = new Date();
      try {
        await utimes(heartbeatFile, time, time);
      } catch (err) {
        if (err.code !== 'ENOENT') throw err;
        // An empty, exclusively created file is already a complete heartbeat.
        await writeFile(heartbeatFile, '', { flag: 'wx', mode: 0o600 });
      }
    } catch {
      log.warn('heartbeat_update_failed');
    }
  }

  async function sendStatus(updateId, { deadline = Infinity, requestSignal = signal } = {}) {
    for (let attempt = 1; attempt <= 2 && !requestSignal.aborted; attempt++) {
      const startedAt = now();
      const remainingMs = deadline - startedAt;
      if (remainingMs <= 0) break;
      const limit = deadline === Infinity && attempt === 1
        ? MAX_STATUS_CALLS_PER_MINUTE : BACKGROUND_STATUS_WINDOW_LIMIT;
      if (!statusCalls.tryTake(startedAt, limit)) {
        log.warn('ack skipped: rate limited');
        break;
      }

      const timeout = AbortSignal.timeout(Math.min(ACK_TIMEOUT_MS, remainingMs));
      let status;
      try {
        status = await wa.markReadWithTyping(updateId, { signal: AbortSignal.any([requestSignal, timeout]) });
      } catch (err) {
        const { name, causeName, code } = ackErrorDetails(err);
        // Only known names and codes are safe to log. Errors can carry request data.
        log.warn('ack_failed', {
          status: 0,
          error_name: ACK_ERROR_NAMES.has(name) ? name : null,
          error_code: ACK_ERROR_CODES.has(code) ? code : null,
          timed_out: timeout.aborted || name === 'TimeoutError' || causeName === 'TimeoutError'
            || ACK_TIMEOUT_CODES.has(code),
          aborted: requestSignal.aborted || timeout.aborted || name === 'AbortError' || name === 'TimeoutError'
            || code === 'ABORT_ERR' || code === 'UND_ERR_ABORTED',
          duration_ms: Math.max(0, now() - startedAt),
        });
        continue;
      }

      if (status >= 200 && status < 300) return status;
      log.warn('ack_failed', { status });
      break;
    }
    return null;
  }

  function cancelTypingRefresh() {
    if (!typingJob) return;
    const { timer, refreshController } = typingJob;
    typingJob = null;
    clearTimeout(timer);
    refreshController.abort();
  }

  function startTypingRefresh(typing) {
    const { updateId, sequence } = typing;
    // Keep the latest success even after its job expires, in case an older ack is still pending.
    if (signal.aborted || sequence <= latestTypingSequence) return;
    latestTypingSequence = sequence;
    cancelTypingRefresh();
    if (typing.replied) return;
    const refreshController = new AbortController();
    const requestSignal = AbortSignal.any([signal, refreshController.signal]);
    const job = { typing, refreshController, timer: null };
    typingJob = job;
    const deadline = now() + typingMaxSeconds * 1000;

    async function refresh() {
      const startedAt = now();
      try {
        const status = await sendStatus(updateId, { deadline, requestSignal });
        if (status !== null) log.info('ack_sent', { status });
      } catch {
        // A refresh is best effort. Request failures are logged in sendStatus.
      }
      schedule(startedAt + TYPING_REFRESH_MS);
    }

    function schedule(nextAt) {
      if (requestSignal.aborted) return;
      if (nextAt >= deadline) {
        typingJob = null;
        return;
      }
      job.timer = setTimeout(() => {
        job.timer = null;
        const pending = refresh().catch(() => {}).finally(() => activeRefreshes.delete(pending));
        activeRefreshes.add(pending);
      }, Math.max(0, nextAt - now()));
      job.timer.unref();
    }
    schedule(now() + TYPING_REFRESH_MS);
  }

  /** Replies to ACK_SENDER that this batch reports for the first time, as { change, atMs }. */
  function newReplies(body) {
    const replies = [];
    for (const { receipt, change } of deliveryReceipts(body)) {
      const { id, status, recipient_id: recipient, timestamp } = receipt ?? {};
      const atMs = unixTimeMs(timestamp);
      if (typeof id !== 'string' || !id || typeof recipient !== 'string' || atMs === null) continue;
      if (status !== 'delivered' && status !== 'read') continue;
      if (seenOutboundIds.has(id)) continue;
      seenOutboundIds.add(id);
      if (seenOutboundIds.size > MAX_SEEN_OUTBOUND_IDS) seenOutboundIds.delete(seenOutboundIds.values().next().value);
      if (recipient === ackSender) replies.push({ change, atMs });
    }
    return replies;
  }

  function logTypingStopped() {
    log.info('typing_stopped', { reason: 'reply_receipt' });
  }

  /** Stop typing for messages of earlier batches that these replies are not older than. */
  function stopAnsweredTyping(replies) {
    const answered = ({ sentAtMs }) => sentAtMs !== null && replies.some(({ atMs }) => atMs >= sentAtMs);
    let stopped = false;
    for (const { typing } of pendingAcks.values()) {
      if (typing.replied || !answered(typing)) continue;
      typing.replied = true; // The first call finishes, but no refresh starts after it.
      stopped = true;
    }
    if (typingJob && answered(typingJob.typing)) {
      cancelTypingRefresh();
      stopped = true;
    }
    if (stopped) logTypingStopped();
  }

  /** Whether a reply in the same batch came after this message. */
  function answeredInBatch(replies, change, sentAtMs) {
    // Messages and receipts of one change are separate lists, so only a later time shows the order.
    return sentAtMs !== null && replies.some((reply) => reply.change === change
      ? reply.atMs > sentAtMs : reply.change > change && reply.atMs >= sentAtMs);
  }

  async function acknowledge(typing) {
    const { updateId } = typing;
    const status = await sendStatus(updateId);
    if (status === null) return;
    startTypingRefresh(typing);
    try {
      store.commit((s) => { s.acked.push(updateId); });
    } catch {
      log.warn('ack_state_error', { status });
      return;
    }
    log.info('ack_sent', { status });
  }

  function startAck(updateId, sentAtMs, replied) {
    if (signal.aborted || pendingAcks.has(updateId) || typingJob?.typing.updateId === updateId || store.isAcked(updateId)) return;
    const typing = { updateId, sequence: ++ackSequence, sentAtMs, replied };
    if (replied) logTypingStopped();
    const done = acknowledge(typing)
      .catch(() => { log.warn('ack_task_failed'); })
      .finally(() => pendingAcks.delete(updateId));
    pendingAcks.set(updateId, { typing, done });
  }

  async function downloadFor(mediaId, retainBytes) {
    const deadline = now() + MEDIA_DOWNLOAD_BUDGET_MS;
    const downloadSignal = AbortSignal.any([signal, AbortSignal.timeout(MEDIA_DOWNLOAD_BUDGET_MS)]);
    const backoff = new Backoff(backoffOpts);
    let status = 0;
    let timedOut = false;
    let metadata;
    for (let attempt = 1; attempt <= MEDIA_DOWNLOAD_ATTEMPTS && !downloadSignal.aborted && now() < deadline; attempt++) {
      try {
        const download = await wa.downloadMedia(mediaId, { signal: downloadSignal, retainBytes });
        if (downloadSignal.aborted || now() >= deadline) break;
        return { download, metadata: download };
      } catch (err) {
        if (!(err instanceof MediaDownloadError)) break;
        metadata = err.metadata ?? metadata;
        status = err.status;
        timedOut = err.timedOut;
        if (!err.retryable || attempt === MEDIA_DOWNLOAD_ATTEMPTS || downloadSignal.aborted) break;
        const wait = retryAfterDelay(err.retryAfter, now(), retryAfterOpts) ?? backoff.next();
        if (wait >= deadline - now()) break;
        await sleep(wait, downloadSignal);
      }
    }
    return { metadata, status, timedOut };
  }

  async function prepareMedia(inbound, kind, updateId) {
    const id = inbound?.id;
    const mediaId = typeof id === 'string' || typeof id === 'number' ? String(id) || null : null;
    const logFields = { update_id: updateId };
    if (mediaId && LOGGABLE_MEDIA_ID.test(mediaId)) logFields.media_id = mediaId;
    const shouldTranscribe = kind === 'voice' && transcriber?.enabled;
    const { download, metadata, status = 0, timedOut } = mediaId
      ? await downloadFor(mediaId, shouldTranscribe ? MAX_TRANSCRIBE_BYTES : mediaInlineMaxBytes) : {};
    if (!download) log.warn('media_download_failed', { ...logFields, status, ...(timedOut && { timed_out: true }) });

    const bytes = download?.bytes;
    const size = metadata?.sizeBytes ?? mediaSize(inbound?.file_size);
    const downloadedType = metadata?.mimeType;
    const inboundType = typeof inbound?.mime_type === 'string' ? inbound.mime_type : null;
    const mimeType = downloadedType && mediaType(downloadedType) !== 'application/octet-stream'
      ? downloadedType : inboundType || downloadedType || null;
    const suffix = updateId.replace(/^wamid\./, '').replace(/[^a-z0-9_-]/gi, '_').slice(-24) || 'unknown';
    const filename = kind === 'document' && typeof inbound?.filename === 'string' && inbound.filename;
    const media = {
      media_id: mediaId,
      mime_type: mimeType,
      size_bytes: size,
      filename: filename || `${kind}-${suffix}.${mediaExtension(mimeType) || 'bin'}`,
      caption: typeof inbound?.caption === 'string' ? inbound.caption : null,
      sha256: metadata?.sha256 ?? sha256Hex(inbound?.sha256),
      omitted_reason: 'download_failed',
      data_base64: null,
    };
    if (download) {
      if (mediaInlineMaxBytes === 0) {
        media.omitted_reason = 'inline_disabled';
      } else if (bytes && size <= mediaInlineMaxBytes) {
        media.omitted_reason = null;
        media.data_base64 = bytes.toString('base64');
      } else {
        media.omitted_reason = 'too_large';
      }
      log.info('media_downloaded', { ...logFields, size_bytes: size });
    }

    let transcription;
    if (kind === 'voice' && !transcriber?.enabled) {
      log.warn('transcription_skipped', { ...logFields, reason: 'no_api_key' });
    } else if (shouldTranscribe && download && !bytes) {
      log.warn('transcription_skipped', { ...logFields, reason: 'too_large' });
    } else if (shouldTranscribe && bytes && !signal.aborted) {
      transcription = await transcriptFor(bytes, mimeType, logFields);
    }
    return { media, ...transcription };
  }

  async function transcriptFor(bytes, mimeType, logFields) {
    const startedAt = now();
    try {
      const result = await transcriber.transcribe(bytes, mimeType, {
        signal, attempts: transcribeAttempts, backoffOpts, sleep, withDetails: true,
        onRetry: ({ attempt, status }) => log.warn('transcription_failed', { ...logFields, attempt, status }),
      });
      if (typeof result === 'string') {
        log.info('transcribed', { ...logFields, chars: result.length });
        return { transcript: result };
      }
      const { text, provider, fallbackReason, charsPerSec, fallbackFailed } = result;
      const fields = {
        provider, reason: fallbackReason, chars_per_sec: charsPerSec === null ? null : Math.round(charsPerSec),
        latency_ms: Math.round(now() - startedAt),
      };
      if (fallbackFailed) log.warn('transcription_fallback_failed', { ...fields, provider: 'elevenlabs' });
      if (provider) log.info('transcribed', fields);
      return { transcript: text, transcriptProvider: provider, transcriptFallbackReason: fallbackReason };
    } catch (err) {
      const failure = err instanceof TranscriptionError ? err : null;
      if (failure?.reason === 'invalid_format') {
        log.warn('transcription_skipped', { ...logFields, reason: 'invalid_format' });
      } else {
        log.warn('transcription_failed', {
          ...logFields, attempt: failure?.attempt, status: failure?.status ?? 0, reason: failure?.reason,
        });
      }
    }
  }

  /** POST to the webhook until a 2xx. Returns false only if stopped. */
  async function forward(payload, receivedAtMs) {
    let raw = JSON.stringify(payload);
    let hasInlineMedia = payload.media?.data_base64 != null;
    const bo = new Backoff(backoffOpts);
    for (let attempt = 1; !signal.aborted; attempt++) {
      // Built fresh for every attempt, retries included, so t is current. Never logged.
      const auth = webhookAuth === 'bearer'
        ? { Authorization: `Bearer ${webhookSecret}` }
        : { [SIGNATURE_HEADER]: signatureHeader(webhookSecret, raw, Math.floor(now() / 1000)) };
      let status;
      let retryAfter = null;
      try {
        const res = await fetch(webhookUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...auth },
          body: raw,
          redirect: 'manual',
          signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
        });
        status = res.type === 'opaqueredirect' ? 0 : res.status;
        retryAfter = res.headers.get('retry-after');
        try { await res.arrayBuffer(); } catch { /* drain */ }
      } catch {
        if (signal.aborted) return false;
        log.warn('webhook_error', { update_id: payload.update_id, attempt, status: 0 });
      }
      if (status >= 200 && status < 300) {
        const forwardedAtMs = now();
        log.info('forwarded', {
          update_id: payload.update_id, kind: payload.kind, attempt, status,
          forwarded_at: new Date(forwardedAtMs).toISOString(),
          receive_to_forward_ms: receivedAtMs === null || receivedAtMs > forwardedAtMs ? null : forwardedAtMs - receivedAtMs,
        });
        return true;
      }
      stats.webhookFailures++;
      if (status === 413 && hasInlineMedia) {
        raw = JSON.stringify({
          ...payload, media: { ...payload.media, data_base64: null, omitted_reason: 'receiver_too_large' },
        });
        hasInlineMedia = false;
        log.warn('webhook_media_omitted', { update_id: payload.update_id, attempt, status });
        continue;
      }
      const wait = retryAfterDelay(retryAfter, now(), retryAfterOpts) ?? bo.next();
      if (status === 0 || (status >= 300 && status < 400)) {
        log.warn('webhook_retry', { status });
      } else if (status) {
        log.warn('webhook_retry', { update_id: payload.update_id, attempt, status, wait_ms: wait });
      }
      if (heartbeatFile) await heartbeat();
      await sleep(wait, signal);
    }
    return false;
  }

  /** Forward a batch in order; returns { messages, dropped }, or false if stopped part-way. */
  async function handleBatch(body) {
    let n = 0;
    let dropped = 0;
    // Read up front, so a pending forward does not hold back a stop.
    let replies = [];
    if (typingStopOnReply && ackEnabled) {
      try {
        replies = newReplies(body);
        stopAnsweredTyping(replies);
      } catch {
        log.warn('receipt_scan_failed');
      }
    }
    for (const { msg, change } of inboundMessages(body)) {
      n++;
      const updateId = String(msg?.id ?? '');
      if (!updateId) log.warn('message_without_id');
      const from = String(msg?.from ?? '');
      if (!allowed.has(from)) {
        // Never log the sender id: message id and a count only.
        dropped++;
        stats.dropped++;
        log.info('sender_not_allowed', { update_id: updateId, dropped: stats.dropped });
        continue;
      }
      if (updateId && store.isKnown(updateId)) {
        stats.skipped++;
        log.info('already_forwarded', { update_id: updateId });
        continue;
      }
      if (startMode === 'new' && store.startedAt && Number(msg.timestamp) < store.startedAt) {
        stats.skipped++;
        continue;
      }
      if (updateId && ackEnabled && from === ackSender && msg.fromMe !== true) {
        try {
          const sentAtMs = unixTimeMs(msg.timestamp);
          // Not awaited: the forward never waits for typing.
          startAck(updateId, sentAtMs, answeredInBatch(replies, change, sentAtMs));
        } catch {
          log.warn('ack_task_failed');
        }
      }
      if (heartbeatFile) await heartbeat();
      const kind = messageKind(msg);
      const prepared = kind === 'voice' || ATTACHMENT_TYPES.has(kind) ? await prepareMedia(msg[msg.type], kind, updateId) : {};
      if (signal.aborted) return false;
      const payload = buildPayload(msg, {
        updateId, nowMs: now(), elevenLabsEnabled: transcriber?.elevenLabsEnabled, ...prepared,
      });
      const timestamp = msg.timestamp;
      const receivedAtMs = typeof timestamp === 'string' || typeof timestamp === 'number' ? timestampMs(timestamp) : null;
      if (!(await forward(payload, receivedAtMs))) return false;
      if (updateId) store.commit((s) => { s.delivered.push(updateId); });
      stats.forwarded++;
    }
    return { messages: n, dropped };
  }

  async function pollOnce() {
    if (heartbeatFile) await heartbeat();
    const wait = polls.waitMs(now());
    if (wait > 0) { await sleep(wait, signal); return; }
    polls.tryTake(now());
    stats.polls++;
    // First ever poll: offset 0 (START_MODE=new filters the backlog by time),
    // never an offset-less poll, so nothing between polls can be skipped.
    const offset = store.offset ?? '0';
    let res;
    try {
      res = await wa.getUpdates({ offset, timeoutS: pollTimeoutS, signal });
    } catch (err) {
      if (signal.aborted) return;
      let waitMs = pollBackoff.next();
      if (err instanceof ApiError) {
        if (err.status === 429) waitMs = retryAfterDelay(err.retryAfter, now(), retryAfterOpts) ?? waitMs;
        const code = Number.isInteger(err.code) ? err.code : undefined;
        log.warn(err.status === 409 ? 'poll_conflict' : 'poll_error', { status: err.status, code, wait_ms: waitMs });
      } else {
        log.warn('poll_error', { status: 0, wait_ms: waitMs });
      }
      if (heartbeatFile) await heartbeat();
      await sleep(waitMs, signal);
      return;
    }
    pollBackoff.reset();
    if (res.status === 204) return; // re-poll with the same offset
    const result = await handleBatch(res.body);
    if (result === false) return; // stopped mid-batch: offset NOT advanced
    store.commit((s) => { s.offset = res.nextOffset; });
    if (result.messages) log.info('batch_done', { messages: result.messages, dropped: result.dropped, next_offset: res.nextOffset });
  }

  function stop() {
    controller.abort();
    cancelTypingRefresh();
  }

  async function run() {
    if (!store.startedAt) store.commit((s) => { s.startedAt = Math.floor(now() / 1000); });
    log.info('listener_started', { offset: store.offset ?? 'none', start_mode: startMode });
    try {
      while (!signal.aborted) await pollOnce();
    } finally {
      // Finish ack writes and refresh cleanup before the service releases its state lock.
      stop();
      await Promise.allSettled([...[...pendingAcks.values()].map(({ done }) => done), ...activeRefreshes]);
    }
    log.info('listener_stopped', { ...stats });
  }

  return { run, pollOnce, stop, stats, signal };
}
