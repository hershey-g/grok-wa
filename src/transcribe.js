// Voice-note transcription with an optional ElevenLabs fallback.

import { transcriptionFiles } from './audio-container.js';
import { Backoff, realSleep } from './backoff.js';
import { audioUploadFile } from './media.js';

export const OPENAI_TRANSCRIBE_URL = 'https://api.openai.com/v1/audio/transcriptions';
export const ELEVENLABS_TRANSCRIBE_URL = 'https://api.elevenlabs.io/v1/speech-to-text';
const TRANSCRIPTION_DEADLINE_MS = 180_000;

export const DEFAULT_TRANSCRIBE_PROMPT = 'The speech is mixed Hasidic Yiddish and English and may switch languages mid-sentence. Transcribe Yiddish in Hebrew script and English in Latin script exactly as spoken. Do not translate.';

export class TranscriptionError extends Error {
  constructor(reason, status = 0, retryable = false) {
    super('transcription failed');
    this.reason = reason;
    this.status = status;
    this.retryable = retryable;
  }
}

export function createTranscriber({
  apiKey, model = 'gpt-4o-transcribe', prompt = DEFAULT_TRANSCRIBE_PROMPT,
  elevenLabsApiKey: key, elevenLabsModel = 'scribe_v3', elevenLabsLanguage = 'yid', minCharsPerSec = 5,
  fetch = globalThis.fetch, url = OPENAI_TRANSCRIBE_URL,
  now = () => performance.now(), timeoutSignal = AbortSignal.timeout,
}) {
  const elevenLabsApiKey = key?.trim();
  const elevenLabsEnabled = Boolean(elevenLabsApiKey);
  async function transcribeFile({ bytes, type, ext }, signal, { url, headers, fields }) {
    const form = new FormData();
    for (const [name, value] of Object.entries(fields)) form.append(name, value);
    form.append('file', new Blob([bytes], { type }), `voice.${ext}`);
    let res;
    try {
      signal.throwIfAborted();
      res = await fetch(url, {
        method: 'POST',
        headers,
        body: form,
        redirect: 'error',
        signal,
      });
    } catch {
      throw new TranscriptionError('transport', 0, true);
    }
    if (res.status !== 200) {
      void res.body?.cancel().catch(() => {});
      const retryable = res.status === 429 || (res.status >= 500 && res.status <= 599);
      throw new TranscriptionError('http', res.status, retryable);
    }
    let json;
    try {
      json = await res.json();
    } catch (err) {
      if (err instanceof SyntaxError) throw new TranscriptionError('invalid_response', res.status);
      throw new TranscriptionError('transport', res.status, true);
    }
    if (typeof json?.text !== 'string' || !json.text.trim()) throw new TranscriptionError('invalid_response', res.status);
    return json.text;
  }

  async function runProvider(request, prepareFiles, { signal, attempts, backoffOpts, sleep, onRetry }) {
    const deadline = now() + TRANSCRIPTION_DEADLINE_MS;
    const timeout = timeoutSignal(TRANSCRIPTION_DEADLINE_MS);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    function checkDeadline() {
      if (requestSignal.aborted || now() >= deadline) throw new TranscriptionError('deadline');
    }

    let files;
    try {
      checkDeadline();
      files = prepareFiles(checkDeadline);
    } catch (err) {
      if (err instanceof TranscriptionError) throw err;
      throw new TranscriptionError('invalid_format');
    }
    const parts = [];
    for (const file of files) {
      const backoff = new Backoff(backoffOpts);
      for (let attempt = 1; ; attempt++) {
        checkDeadline();
        try {
          parts.push(await transcribeFile(file, requestSignal, request));
          checkDeadline();
          break;
        } catch (err) {
          checkDeadline();
          if (!(err instanceof TranscriptionError)) throw new TranscriptionError('invalid_format');
          if (!err.retryable || attempt >= attempts) {
            err.attempt = attempt;
            throw err;
          }
          onRetry?.({ attempt, status: err.status });
          const wait = backoff.next();
          if (wait >= deadline - now()) throw new TranscriptionError('deadline');
          await sleep(wait, requestSignal);
        }
      }
    }
    return { text: parts.join('\n'), files };
  }

  const openai = {
    url, headers: { Authorization: `Bearer ${apiKey}` },
    fields: { model, response_format: 'json', prompt },
  };
  const elevenlabs = {
    // Zero-retention mode requires the enterprise tier (tracked in issue #10).
    url: ELEVENLABS_TRANSCRIBE_URL, headers: { 'xi-api-key': elevenLabsApiKey },
    fields: { model_id: elevenLabsModel, language_code: elevenLabsLanguage },
  };
  return {
    enabled: Boolean(apiKey) || elevenLabsEnabled,
    elevenLabsEnabled,
    async transcribe(bytes, mimeType, {
      signal, attempts = 4, backoffOpts, sleep = realSleep, onRetry, withDetails = false,
    } = {}) {
      const options = { signal, attempts, backoffOpts, sleep };
      const checkLength = elevenLabsEnabled && minCharsPerSec > 0;
      const prepareFiles = (checkDeadline) => transcriptionFiles(bytes, mimeType, checkDeadline, checkLength);
      if (!elevenLabsEnabled) {
        if (!apiKey) throw new Error('OPENAI_API_KEY not set');
        return (await runProvider(openai, prepareFiles, { ...options, onRetry })).text;
      }

      let text = null;
      let provider = null;
      let fallbackReason = 'no_openai_key';
      let charsPerSec = null;
      let openaiError;
      if (apiKey) {
        try {
          const result = await runProvider(openai, prepareFiles, options);
          text = result.text;
          provider = 'openai';
          fallbackReason = null;
          if (checkLength && result.files.every((file) => file.durationSeconds > 0)) {
            const duration = result.files.reduce((total, file) => total + file.durationSeconds, 0);
            const normalized = text.replace(/\p{P}/gu, '').replace(/\s+/gu, ' ').trim();
            charsPerSec = [...normalized].length / duration;
            if (charsPerSec < minCharsPerSec) fallbackReason = 'too_short';
          }
        } catch (err) {
          openaiError = err;
          fallbackReason = 'openai_failed';
        }
      }

      let fallbackFailed = false;
      if (fallbackReason) {
        if (signal?.aborted) throw new TranscriptionError('deadline');
        try {
          const result = await runProvider(elevenlabs, () => [audioUploadFile(bytes, mimeType)], options);
          text = result.text;
          provider = 'elevenlabs';
        } catch (err) {
          fallbackFailed = true;
          if (!withDetails && text === null) throw openaiError ?? err;
        }
      }
      return withDetails ? { text, provider, fallbackReason, charsPerSec, fallbackFailed } : text;
    },
  };
}
