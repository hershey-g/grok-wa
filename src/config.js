// Environment -> config. Secrets are read here and never logged.

import { DEFAULT_API_BASE, DEFAULT_MEDIA_FETCH_TIMEOUT_MS } from './whatsapp.js';
import { isDirectAckSender, MAX_POLLS_PER_MINUTE, MAX_TYPING_SECONDS, MEDIA_DOWNLOAD_BUDGET_MS } from './listener.js';
import { DEFAULT_MEDIA_INLINE_MAX_BYTES, MAX_MEDIA_INLINE_BYTES } from './media.js';

const MIN_MEDIA_FETCH_TIMEOUT_MS = 1000;

/** ALLOWED_SENDERS: comma-separated messages[].from ids; trimmed, empty entries ignored. */
export function parseAllowedSenders(value) {
  return [...new Set(String(value ?? '').split(',').map((x) => x.trim()).filter(Boolean))];
}

export function loadConfig(env = process.env) {
  const errors = [];
  const need = (name) => {
    const v = (env[name] || '').trim();
    if (!v) errors.push(`${name} is required`);
    return v;
  };
  const allowedSenders = parseAllowedSenders(env.ALLOWED_SENDERS);
  const ackSender = (env.ACK_SENDER || '').trim();
  const inlineLimit = env.MEDIA_INLINE_MAX_BYTES?.trim();
  const mediaTimeout = env.MEDIA_FETCH_TIMEOUT_MS?.trim();
  const typingMax = env.TYPING_MAX_SECONDS?.trim();
  const typingStop = env.TYPING_STOP_ON_REPLY?.trim();
  const elevenLabsApiKey = env.ELEVENLABS_API_KEY?.trim() || '';
  const minCharsPerSec = elevenLabsApiKey ? env.TRANSCRIBE_MIN_CHARS_PER_SEC?.trim() : undefined;
  const cfg = {
    token: need('WHATSAPP_AGENT_TOKEN'),
    webhookUrl: need('WEBHOOK_URL'),
    webhookSecret: need('WEBHOOK_SECRET'),
    webhookAuth: env.WEBHOOK_AUTH?.trim() || 'signature',
    allowedSenders,
    ackSender: allowedSenders.includes(ackSender) && isDirectAckSender(ackSender) ? ackSender : null,
    openaiApiKey: (env.OPENAI_API_KEY || '').trim(),
    transcribeModel: (env.OPENAI_TRANSCRIBE_MODEL || 'gpt-4o-transcribe').trim(),
    transcribePrompt: env.TRANSCRIBE_PROMPT?.trim() || undefined,
    elevenLabsApiKey,
    elevenLabsModel: env.ELEVENLABS_STT_MODEL?.trim() || 'scribe_v3',
    elevenLabsLanguage: env.ELEVENLABS_LANGUAGE?.trim() || 'yid',
    transcribeMinCharsPerSec: minCharsPerSec === undefined ? 5 : Number(minCharsPerSec),
    mediaInlineMaxBytes: inlineLimit === undefined ? DEFAULT_MEDIA_INLINE_MAX_BYTES : Number(inlineLimit),
    mediaTimeoutMs: mediaTimeout === undefined ? DEFAULT_MEDIA_FETCH_TIMEOUT_MS : Number(mediaTimeout),
    typingMaxSeconds: typingMax === undefined ? MAX_TYPING_SECONDS : Number(typingMax),
    typingStopOnReply: typingStop === '1',
    apiBase: (env.WHATSAPP_API_BASE || DEFAULT_API_BASE).trim(),
    stateDir: (env.STATE_DIR || '/var/lib/wa-agent-listener').trim(),
    heartbeatFile: env.HEARTBEAT_FILE?.trim() || undefined,
    startMode: (env.START_MODE || 'new').trim(),
    pollsPerMinute: Number(env.POLLS_PER_MINUTE || 14),
  };
  // Fail closed: without an allowlist nothing may be forwarded, so refuse to start.
  if (!cfg.allowedSenders.length) errors.push('ALLOWED_SENDERS is required');
  if (cfg.webhookUrl && !/^https:\/\//.test(cfg.webhookUrl)) errors.push('WEBHOOK_URL must be https');
  if (!['signature', 'bearer'].includes(cfg.webhookAuth)) errors.push('WEBHOOK_AUTH must be signature or bearer');
  if (!['new', 'all'].includes(cfg.startMode)) errors.push('START_MODE must be new or all');
  if (!(cfg.pollsPerMinute >= 1 && cfg.pollsPerMinute <= MAX_POLLS_PER_MINUTE)) {
    errors.push(`POLLS_PER_MINUTE must be 1-${MAX_POLLS_PER_MINUTE}`);
  }
  if ((inlineLimit !== undefined && !/^\d+$/.test(inlineLimit)) ||
      cfg.mediaInlineMaxBytes < 0 || cfg.mediaInlineMaxBytes > MAX_MEDIA_INLINE_BYTES) {
    errors.push(`MEDIA_INLINE_MAX_BYTES must be an integer from 0 to ${MAX_MEDIA_INLINE_BYTES}`);
  }
  if ((mediaTimeout !== undefined && !/^\d+$/.test(mediaTimeout)) ||
      cfg.mediaTimeoutMs < MIN_MEDIA_FETCH_TIMEOUT_MS || cfg.mediaTimeoutMs > MEDIA_DOWNLOAD_BUDGET_MS) {
    errors.push(`MEDIA_FETCH_TIMEOUT_MS must be an integer from ${MIN_MEDIA_FETCH_TIMEOUT_MS} to ${MEDIA_DOWNLOAD_BUDGET_MS}`);
  }
  if ((typingMax !== undefined && !/^\d+$/.test(typingMax)) || cfg.typingMaxSeconds > MAX_TYPING_SECONDS) {
    errors.push(`TYPING_MAX_SECONDS must be an integer from 0 to ${MAX_TYPING_SECONDS}`);
  }
  if (typingStop !== undefined && typingStop !== '0' && typingStop !== '1') {
    errors.push('TYPING_STOP_ON_REPLY must be 1 or 0');
  }
  if ((minCharsPerSec !== undefined && !/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(minCharsPerSec)) ||
      !(cfg.transcribeMinCharsPerSec >= 0 && cfg.transcribeMinCharsPerSec <= 50)) {
    errors.push('TRANSCRIBE_MIN_CHARS_PER_SEC must be a number from 0 to 50');
  }
  return { cfg, errors };
}
