export const DEFAULT_MEDIA_INLINE_MAX_BYTES = 0;
export const MAX_MEDIA_INLINE_BYTES = 20 * 1024 * 1024;
export const MAX_TRANSCRIBE_BYTES = 25 * 1024 * 1024;

const audioExtensions = new Map(Object.entries({
  'audio/ogg': 'ogg', 'audio/opus': 'ogg', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a',
  'audio/aac': 'aac', 'audio/amr': 'amr', 'audio/wav': 'wav', 'audio/webm': 'webm',
  'audio/x-wav': 'wav', 'audio/flac': 'flac', 'audio/amr-wb': 'amr',
}));

const attachmentExtensions = new Map(Object.entries({
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp',
  'image/heic': 'heic', 'image/heif': 'heif', 'video/mp4': 'mp4',
  'video/3gpp': '3gp', 'video/quicktime': 'mov', 'video/webm': 'webm',
  'application/pdf': 'pdf', 'application/zip': 'zip', 'text/plain': 'txt',
  'text/csv': 'csv', 'application/msword': 'doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.ms-excel': 'xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.ms-powerpoint': 'ppt',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
}));

export function mediaType(mimeType) {
  return String(mimeType ?? '').split(';')[0].trim().toLowerCase();
}

export function mediaExtension(mimeType) {
  const type = mediaType(mimeType);
  return audioExtensions.get(type) ?? attachmentExtensions.get(type);
}

export function audioUploadFile(bytes, mimeType) {
  const type = mediaType(mimeType);
  const ext = audioExtensions.get(type);
  if (!ext) throw new Error('unsupported audio type');
  return { bytes, type, ext };
}

export function sha256Hex(value) {
  if (typeof value !== 'string') return null;
  if (/^[0-9a-f]{64}$/i.test(value)) return value.toLowerCase();
  if (/^[a-z0-9+/]{43}=?$/i.test(value)) return Buffer.from(value, 'base64').toString('hex');
  return null;
}

export function mediaSize(value) {
  if (typeof value !== 'number' && !(typeof value === 'string' && /^\d+$/.test(value))) return null;
  const size = Number(value);
  return Number.isSafeInteger(size) && size >= 0 ? size : null;
}
