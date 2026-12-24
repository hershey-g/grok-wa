# wa-agent-listener

A small always-on service that long-polls the **WhatsApp Agent Platform** API
(`GET https://api.whatsapp.com/agent/v1/updates`) and forwards every inbound
message from an allowed sender (`ALLOWED_SENDERS`) to a webhook as signed JSON.
Media can accompany the payload as inline bytes. The listener transcribes audio
with OpenAI and can fall back to ElevenLabs Scribe.

As soon as it accepts a new message from the configured owner (`ACK_SENDER`), it
also marks it read and shows a typing indicator on a best-effort basis. It opens no listening
port. Run only one poller per API token.

- Node.js ≥ 22, **zero npm dependencies** (built-in `fetch`, `crypto`, `node:test`).
- Field names follow the developer manual v1 (Aug 25 2026).

## How it works

```
GET /updates?offset=N&limit=100&timeout=25   (one poller, ≤15 polls/min)
   │ 200 → for each entry[].changes[].value.messages[], in order:
   │        sender not in ALLOWED_SENDERS? → drop (log id + count), next message
   │        already forwarded? → skip, next message
   │        start read and typing status if eligible → POST /statuses (not awaited)
   │        media? → GET /media/<id> → GET url → transcribe audio (OpenAI, optional Scribe fallback)
   │        POST WEBHOOK_URL (signed), retry with backoff until 2xx
   │        record update_id as delivered if present  (atomic state write)
   │      then persist next_offset                   (atomic state write)
   │ 204 → re-poll with the same offset
   │ 409 / 429 / 5xx / network error → back off, reuse the same offset
```

### Delivery guarantees

- **Nothing missed.** `next_offset` is persisted only after every message in
  the batch got a 2xx from the webhook. A crash or restart re-polls the same
  offset (the API keeps entries for 30 days and polling does not consume them).
  The service never polls without an offset, so nothing can slip between
  polls.
- **Message ID dedupe.** After each 2xx an available `update_id` is written
  to state before the next message is sent, and already-delivered ids are
  skipped when a batch is re-polled. If the listener crashes between the
  webhook's 2xx and the state write, the receiver can dedupe on `update_id`.
- **Webhook down.** A message is retried until the webhook returns 2xx
  (backoff 1 s doubling to 5 min, `Retry-After` honoured), and polling waits
  meanwhile. This applies to a persistent 4xx too, since advancing past an
  unforwarded message would lose it. Watch for `webhook_retry` in the logs.
- **Durable writes.** State is one JSON file replaced atomically: temp file →
  `fsync` → `rename` → `fsync` of the directory. `next_offset` is stored as a
  decimal string taken straight from the raw response, so 64-bit values are
  never rounded.
- **One poller.** A lock file in `STATE_DIR` stops a second local instance. If
  the API answers 409 (a newer poll elsewhere replaced ours), the service backs
  off (1 s doubling to 5 min) and logs `poll_conflict`.
- **Rate limits.** At most `POLLS_PER_MINUTE` (default 14, hard max 15) polls
  in any rolling 60 s, `timeout` is capped at 25. On 429, `Retry-After`
  (seconds or HTTP date) is honoured; otherwise exponential backoff with jitter.
- **Read receipts with typing.** Set `ACK_SENDER` to the owner's direct address
  exactly as listed in `ALLOWED_SENDERS`. If it is unset, blank, outside the allowlist, or
  starts with `group:` or contains `@g.us`, the listener logs `ack_disabled`
  once at startup and continues forwarding as usual. A new message is eligible
  when its sender matches `ACK_SENDER` exactly and it passes the startup filters.
  With `START_MODE=all`, messages in the retained backlog can also qualify.
  Messages marked `fromMe: true` and messages without an ID follow
  the regular webhook path without a status POST. The listener uses the existing
  API token to POST a `read` status with a `text` typing indicator for `messages[].id`.
  The request starts when the message is accepted, before media download,
  transcription and the webhook, and none of them wait for it. If the listener
  restarts before the forward, the message is still forwarded, without a second
  status when the first one was recorded. Each attempt has a timeout of up to 5 s.
  Transport failures can retry once when the shared budget allows, and HTTP
  errors end the attempt sequence. Status failures log
  the HTTP status (`0` for a thrown error) and safe transport diagnostics when
  available. After a successful status, the listener refreshes typing on a
  best-effort basis about every 20 s. The refresh loop stops after
  `TYPING_MAX_SECONDS` (default 300), even if the forward is still being retried,
  when a newer message in the chat receives a successful status, or on shutdown.
  WhatsApp clears the indicator when a reply is sent, but by default the
  listener keeps refreshing, so typing can show after the answer. If the
  receiver shows typing itself, set a low `TYPING_MAX_SECONDS`, or set
  `TYPING_STOP_ON_REPLY=1` if it does so only after its first reply. The refresh
  then ends at the first delivery receipt for a new reply that is not older than
  the message. Receipts arrive with the next poll, which waits for the current
  forward to finish. The listener keeps up
  to 2,000 update IDs of successful status calls in `state.json` to prevent a
  second status for an already acknowledged message.
  The 12-attempt limit per rolling 60 s includes initial requests, retries, and
  refreshes. Retries and refreshes can run while fewer than 8 slots in that
  shared window are used, leaving the last 4 slots for initial requests.
  The listener logs `ack skipped: rate limited` when it skips an attempt.
- **Retry-After is clamped** to 1 s – 300 s on both the poll and webhook paths
  (so `0`, a date in the past or `999999` can neither busy-loop nor stall the
  service), plus up to 20% jitter added on top (never earlier than asked).
- **Corrupt state fails closed.** If `state.json` is not valid JSON or has the
  wrong shape, the service exits 78 without touching it (it never guesses an
  offset, which could skip or replay messages). Fix or remove the file.

### Allowed senders

Only messages whose `messages[].from` is listed in `ALLOWED_SENDERS` are
forwarded. The match is exact (e.g. `user:example-owner`; no prefix, case or
substring matching). Everything else is dropped before any media download,
transcription or webhook call, and logged as `sender_not_allowed` with the
message id and a running `dropped` count only (never the sender id). Dropped
messages do not hold up the queue: `next_offset` still advances past them
once the rest of the batch is forwarded, and `batch_done` reports how many
were dropped.

The list fails closed: if `ALLOWED_SENDERS` is missing or has no non-empty
entries, the service refuses to start (exit 78), as with `WEBHOOK_SECRET`.

### Webhook payload

`POST WEBHOOK_URL`, `Content-Type: application/json`:

```json
{
  "source": "whatsapp-agent",
  "update_id": "wamid.HBg...",
  "from": "user:example-owner",
  "reply_to": "user:example-owner",
  "kind": "text",
  "transcript_status": "none",
  "transcript_provider": null,
  "transcript_fallback_reason": null,
  "text": "Hello agent",
  "transcript": "",
  "received_at": "2026-12-08T17:00:00.000Z",
  "media": null
}
```

The listener serializes the fields in the order shown, with `media` last.
Within `media`, `data_base64` is the final field.

- `update_id`: the WhatsApp message id (`messages[].id`, wamid). The API has
  no per-message offset, so this is the stable, unique id to dedupe on. A message
  without an id is forwarded with an empty `update_id` and has no dedupe key.
- `from`: `messages[].from` as received. The manual's identifiers already
  have the form `user:<id>`, so `reply_to` is the same value (a `user:`
  prefix is added only if it is missing).
- `kind` is `text`, `voice` for all audio messages including forwarded audio,
  or `image`, `document`, `video`, or `sticker` for those media types.
  Reactions and other unknown types use `other`.
- `text`: `text.body` for text; the caption for media with a caption; else `""`.
- `transcript` contains the voice transcription and `transcript_status` is `ok`
  on success. If neither key is set, media is unavailable, the audio exceeds
  25 MiB, or transcription fails, the transcript is
  `voice note, couldn't transcribe` and the status is `failed`. For non-audio
  messages the transcript is `""` and the status is `none`.
- `transcript_provider` identifies the selected transcript as `openai` or
  `elevenlabs`. It is `null` when no transcript is available.
- `transcript_fallback_reason` records why the listener tried Scribe. It is
  `too_short`, `openai_failed`, or `no_openai_key`, and `null` when Scribe was
  unused. If Scribe fails or returns empty text, the listener keeps the OpenAI
  text and status when available.
- `received_at`: the message `timestamp` as ISO 8601 (UTC).
- `media` is an object for audio, images, documents, videos and stickers. It is
  `null` for all other messages. The object contains

  | Field | Value |
  |---|---|
  | `media_id` | WhatsApp media ID, or `null` if missing |
  | `mime_type` | MIME type from the download or WhatsApp message, or `null` if unknown |
  | `size_bytes` | Raw byte count, or the available metadata size if a download fails |
  | `filename` | Document filename if supplied. Otherwise `<kind>-<wamid-suffix>.<ext>`, using up to the last 24 characters after `wamid.` and `.bin` for unknown MIME types |
  | `caption` | Caption as received, or `null` |
  | `sha256` | Lowercase hex SHA-256 of downloaded bytes. On failure, the advertised digest when available, otherwise `null` |
  | `omitted_reason` | `inline_disabled` when a download succeeds and inline media is off, `too_large` above an enabled inline limit, `download_failed` for missing, expired, failed, or invalid downloads, `receiver_too_large` after a webhook HTTP 413, or `null` when bytes are included |
  | `data_base64` | Base64-encoded bytes if inline media is enabled, the download succeeds, and the raw size is at or below `MEDIA_INLINE_MAX_BYTES`. Otherwise `null` |

  Inline media is off by default. If the receiver's wake truncates the body,
  parse `media.media_id` from the full webhook payload. The `media` object
  appears last and may be outside the wake. Expired media may no longer be
  downloadable.

  1. Encode `media_id` as a single URL path segment and send
     `GET /agent/v1/media/<media_id>` to the configured HTTPS WhatsApp Agent
     API origin with its bearer token.
  2. Before attaching the same bearer token to a `GET` of the returned `url`,
     verify that it is an absolute HTTPS URL on an allowed origin. The
     listener pins the configured API origin (`https://api.whatsapp.com` by
     default) and also allows `https://lookaside.fbsbx.com` on the content hop.
     The WhatsApp Agent Platform Developer Manual (Aug 25, 2026, “Download
     media”) requires the same token for that CDN request.

  Reject URLs with userinfo and refuse redirects on both hops. When inline
  bytes are present, the receiver can decode them from the signed JSON.
  Unknown sizes are `null`. For network errors, HTTP 429 and 5xx, the listener
  attempts the download up to four times within a two-minute budget and honors
  `Retry-After` clamped to 1–300 seconds when it fits. The listener forwards
  available media metadata when the download fails, including on expiry or a
  digest mismatch. The listener still downloads media to compute its byte count
  and SHA-256 when inline media is off. Audio up to 25 MiB can still be
  transcribed, and enabled inline media is forwarded up to its limit even if
  transcription fails.
  Raw AAC and AMR are wrapped in a container OpenAI accepts. Inline media and
  its hash always use the original bytes.

**The receiver must treat `text`, captions, filenames, MIME types, transcripts,
and decoded media bytes as untrusted input.** Allowed senders can forward
arbitrary content. Never evaluate these fields as code, commands or prompts
with authority, interpolate them into shell, SQL or HTML unescaped, or let
them change which actions the receiver is allowed to take.
Delivery receipts (`statuses[]`) are not forwarded. They are used only by
`TYPING_STOP_ON_REPLY`.

### Signature

```
X-Hub-Signature-256: t=<unix seconds>,v1=<hex HMAC-SHA256(WEBHOOK_SECRET, "<t>.<raw body>")>
```

`t` is recomputed on every attempt, retries included. The raw body is
identical across retries. To verify on the receiving side, recompute the HMAC
over `"<t>.<raw request body>"`, compare it in constant time, and reject a `t`
more than a few minutes old. `verifySignature()` in `src/sign.js` is a
reference implementation.

`WEBHOOK_AUTH` selects how each POST is authenticated. `signature` (the default,
also used when it is unset or blank) sends the header above. `bearer` sends
`Authorization: Bearer <WEBHOOK_SECRET>` on every attempt and no
`X-Hub-Signature-256` header, for receivers that expect the key itself. Any
other value stops startup with exit code 78.

## Configuration

| Variable | Required | Default | Notes |
|---|---|---|---|
| `WHATSAPP_AGENT_TOKEN` | yes | | API token (WhatsApp › agent chat › Chat info › API key). Sent as `Authorization: Bearer …` |
| `WEBHOOK_URL` | yes | | Must be `https://` |
| `WEBHOOK_SECRET` | yes | | HMAC key. The service refuses to start without it |
| `ALLOWED_SENDERS` | yes | | Comma-separated sender ids as in `messages[].from` (e.g. `user:<id>,user:<id>`). Whitespace trimmed, empty entries ignored. Exact match; other senders are dropped. The service refuses to start if it is empty |
| `ACK_SENDER` | for read receipts with typing | | the owner's direct address exactly as it appears in `ALLOWED_SENDERS` and `messages[].from`. Group addresses are invalid |
| `TYPING_MAX_SECONDS` | no | `300` | Integer from 0 to 300. How long typing keeps refreshing for one message, counted from its first successful status. Refreshes are 20 s apart, so 0 to 20 means the first call only. Blank or invalid values stop startup with exit code 78 |
| `TYPING_STOP_ON_REPLY` | no | `0` | `1` stops the typing refresh once a delivery receipt shows the agent has replied. Turn it on only when the receiver refreshes typing itself after its first reply. Values other than `1` and `0` stop startup with exit code 78 |
| `OPENAI_API_KEY` | no | | Primary transcription key. With an empty value, the listener uses Scribe if configured |
| `OPENAI_TRANSCRIBE_MODEL` | no | `gpt-4o-transcribe` | |
| `TRANSCRIBE_PROMPT` | no | Hasidic Yiddish and English instructions | The default asks for verbatim Hebrew-script Yiddish and Latin-script English, including switches mid-sentence. A nonblank value replaces the default |
| `ELEVENLABS_API_KEY` | no | | Set to enable the Scribe fallback. Unset, blank and whitespace-only values disable it |
| `ELEVENLABS_STT_MODEL` | no | `scribe_v3` | Scribe model ID. Blank and whitespace-only values use the default |
| `ELEVENLABS_LANGUAGE` | no | `yid` | Scribe language code. Blank and whitespace-only values use the default |
| `TRANSCRIBE_MIN_CHARS_PER_SEC` | no | `5` | Number from 0 to 50. Use `0` to disable the length check. Blank and invalid values stop startup with exit code 78 |
| `MEDIA_INLINE_MAX_BYTES` | no | `0` (inline off) | Integer from 0 to 20971520 (20 MiB), inclusive. Positive values enable inline media and limit its raw size before base64 encoding |
| `MEDIA_FETCH_TIMEOUT_MS` | no | `30000` | Integer from 1000 to 120000 milliseconds per download attempt, covering metadata and content, including both bodies. The total download budget is 120 seconds. Blank or invalid values stop startup with exit code 78 |
| `STATE_DIR` | no | `/var/lib/wa-agent-listener` | Holds `state.json` and the lock file |
| `START_MODE` | no | `new` | First start only. `new`: read from offset 0 but skip messages older than the first start. `all`: forward the whole retained backlog (up to 30 days) |
| `POLLS_PER_MINUTE` | no | `14` | 1–15 |
| `WHATSAPP_API_BASE` | no | `https://api.whatsapp.com/agent/v1` | |

With `ELEVENLABS_API_KEY` set, the listener uses Scribe if OpenAI fails after
its retries, the OpenAI key is empty, or the OpenAI transcript falls below
`TRANSCRIBE_MIN_CHARS_PER_SEC`. The rate uses Unicode punctuation removal,
whitespace collapsed to single spaces, and leading and trailing spaces trimmed.
Duration comes from AAC or AMR sample timing, Ogg Opus granule timing, or the
MP4 movie header when available. The listener skips the length check when the
duration is unknown. A zero threshold still allows fallback for OpenAI errors
or a missing OpenAI key.

Each provider has a three-minute deadline for the message, including audio
preparation, uploads, and backoff. Transient errors allow up to four attempts
per upload. Scribe requests go to `https://api.elevenlabs.io/v1/speech-to-text`
and refuse redirects.

An unset `MEDIA_INLINE_MAX_BYTES` or an explicit `0` disables inline media.
A blank or whitespace-only value stops startup with exit code 78.

When setting `MEDIA_INLINE_MAX_BYTES`, budget roughly 1.37 times the raw limit
for base64 plus the JSON envelope and metadata. The base64 field is exactly
`4 × ceil(raw bytes / 3)` bytes. Inline media increases both the size and
sensitivity of the signed webhook body. On HTTP 413 the listener immediately
resends the same message with a fresh
signature, `data_base64: null`, and `omitted_reason: "receiver_too_large"`.
Responses to the reduced payload use the normal delivery and retry rules.

See `.env.example`. A bad or missing config makes the service exit with
code 78, which the systemd unit does not restart-loop on.

### Logging

Logs are JSON lines on stdout (journald). Media and transcription events use
message and media IDs, byte and character counts, attempts, and HTTP statuses.
With Scribe enabled, transcription outcome events report the provider, fallback
reason, rounded OpenAI characters per second when measured, and latency.
The `forwarded` event includes `forwarded_at` (ISO 8601 UTC) and
`receive_to_forward_ms` (milliseconds from the WhatsApp message timestamp, which
is in seconds, to delivery). Latency is null for missing or invalid timestamps
and timestamps later than delivery.
The logger drops fields such as bodies, captions, transcripts, filenames,
base64 data, sender IDs, and keys.

## Local development

```sh
npm test                      # all tests, all APIs mocked, no network
cp .env.example .env.local    # fill in, then:
set -a; . ./.env.local; set +a; STATE_DIR=./state npm start
```

Local environment files, `state/`, and `artifacts/` are git-ignored.

## Tests

`node --test`, no network and no dependencies. Covered:

- offset persistence across restart (atomic file, mode 0600, no temp files left, 64-bit offset exact)
- 204 keeps the offset; a statuses-only batch advances it without forwarding
- no double-forward on retry (500 → 200; offset only after the 2xx; re-poll skips delivered ids)
- crash mid-batch → restart forwards only the undelivered message, in order
- 409 exponential backoff with the offset reused; 429 `Retry-After` (seconds and HTTP date); 5xx and network errors back off
- ≤15 polls per rolling minute, timeout ≤25
- signing: exact header name, `t=…,v1=…` format, pinned known-secret vector (checked against `openssl`), fresh `t` on retry, verification
- messages received outside business hours are forwarded immediately
- audio with or without the voice flag, forwarded audio, media and OpenAI auth, raw AAC and AMR packaging, default and overridden multipart prompts, expired media, foreign hosts and redirects
- Scribe fallback for short transcripts, terminal OpenAI failure and missing OpenAI keys, plus signed field order, fallback errors, configuration and redirect refusal
- image, document, video, and sticker routing, captions, filenames, MIME types, byte counts, SHA-256 and exact base64 roundtrip; reactions remain `other`
- HTTP and network download failures preserve forwarding and batch progress; oversize inline media keeps metadata and audio at or below the 25 MiB OpenAI limit still reaches transcription
- allowed senders: exact signed text payload, unlisted text or voice dropped before any media or webhook call, ordered mixed batches, durable offset progress, and exit 78 for a missing allowlist
- logs exclude bodies, base64, captions, filenames, transcripts, sender IDs, and keys; config checks the inline byte limit and rejects invalid values with exit 78
- Retry-After clamp (0, past HTTP date, 999999) on the poll and webhook paths, plus jitter bounds
- backoff: jitter bounds, 300 s cap, `reset()`, never negative
- `acquireLock`: live pid, stale lock, EPERM
- transient transcription failures retry only the failed upload within a shared deadline. Terminal failures and missing keys forward the fixed failure transcript, failed status, and inline bytes
- read and typing status: exact POST body, explicit direct sender, outgoing and missing-ID gates, redelivery, start beside media, transcription and the webhook, 5 s timeout, retry on transport errors, typing refresh, `TYPING_MAX_SECONDS`, `TYPING_STOP_ON_REPLY` receipts and shutdown, failure isolation, and rolling limit
- messages with no id still forward in order, and a persistent webhook 4xx never advances the offset
- corrupt `state.json` → exit 78, file left untouched
- removed features stay removed: no `createServer`, `.listen(`, `/send`, `hebcal` or `PORT` in `src/`; `loadConfig` ignores `PORT`

CI: `.github/workflows/test.yml` runs `npm test` on Node 22 and 24.

For a non-systemd Linux deployment, see the [non-systemd box kit](deploy/box/).

## Deploy (systemd)

Not deployed from here. Steps for the host operator:

```sh
# 1. Code
sudo mkdir -p /opt/wa-agent-listener
sudo rsync -a --delete --exclude .git --exclude artifacts/ ./ /opt/wa-agent-listener/
node --version                                  # must be >= 22, at /usr/bin/node

# 2. Secrets (root-only)
sudo install -d -m 700 /etc/wa-agent-listener
sudo install -m 600 .env.example /etc/wa-agent-listener/env
sudoedit /etc/wa-agent-listener/env             # token, webhook secret, allowed senders, ACK_SENDER for read and typing, OpenAI key

# 3. Service
sudo install -m 644 deploy/wa-agent-listener.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now wa-agent-listener
journalctl -u wa-agent-listener -f
```

The unit runs as a `DynamicUser` with `StateDirectory=wa-agent-listener`
(`/var/lib/wa-agent-listener`, mode 0700) and a hardened sandbox. Run only
**one** instance per API token. A second poller using the same token causes HTTP 409 responses.

To replay from a known point, stop the service, edit `offset` in
`/var/lib/private/wa-agent-listener/state.json`, and start it again.
