#!/usr/bin/env node
// Entry point: wire config, state and the poll/forward loop.

import { loadConfig } from './config.js';
import { createLogger } from './log.js';
import { StateStore, CorruptStateError, acquireLock } from './store.js';
import { createWhatsAppClient } from './whatsapp.js';
import { createTranscriber } from './transcribe.js';
import { createListener } from './listener.js';

const log = createLogger();

async function main() {
  const { cfg, errors } = loadConfig();
  if (errors.length) {
    for (const e of errors) log.error('config_error', { error: e });
    process.exit(78); // EX_CONFIG
  }
  let store;
  try {
    store = new StateStore(cfg.stateDir);
  } catch (err) {
    if (!(err instanceof CorruptStateError)) throw err;
    // Fail closed: never guess an offset (that could skip or replay messages).
    log.error('state_error', { error: 'state.json is corrupt; fix or remove it', reason: err.reason });
    process.exit(78); // EX_CONFIG
  }
  const release = acquireLock(cfg.stateDir);
  const wa = createWhatsAppClient({ token: cfg.token, apiBase: cfg.apiBase, mediaTimeoutMs: cfg.mediaTimeoutMs });
  const transcriber = createTranscriber({
    apiKey: cfg.openaiApiKey, model: cfg.transcribeModel, prompt: cfg.transcribePrompt,
    elevenLabsApiKey: cfg.elevenLabsApiKey, elevenLabsModel: cfg.elevenLabsModel,
    elevenLabsLanguage: cfg.elevenLabsLanguage, minCharsPerSec: cfg.transcribeMinCharsPerSec,
  });
  const listener = createListener({
    wa, store, transcriber, log,
    webhookUrl: cfg.webhookUrl, webhookSecret: cfg.webhookSecret,
    webhookAuth: cfg.webhookAuth,
    allowedSenders: cfg.allowedSenders, ackSender: cfg.ackSender,
    pollsPerMinute: cfg.pollsPerMinute, startMode: cfg.startMode,
    mediaInlineMaxBytes: cfg.mediaInlineMaxBytes,
    heartbeatFile: cfg.heartbeatFile, typingMaxSeconds: cfg.typingMaxSeconds,
    typingStopOnReply: cfg.typingStopOnReply,
  });

  let stopping = false;
  const shutdown = (sig) => {
    if (stopping) return;
    stopping = true;
    log.info('shutdown', { signal: sig });
    listener.stop();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  try {
    await listener.run();
  } finally {
    release();
  }
}

main().catch(() => {
  log.error('fatal');
  process.exit(1);
});
