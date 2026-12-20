// Wrap raw AAC/AMR frames in ISO Base Media File Format for OpenAI.
// The codec data is copied as-is. The listener still forwards the source bytes.
import { MAX_TRANSCRIBE_BYTES, audioUploadFile } from './media.js';

const AAC_SAMPLE_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];
const AMR_NB_MAGIC = Buffer.from('#!AMR\n');
const AMR_WB_MAGIC = Buffer.from('#!AMR-WB\n');
const AMR_NB_FRAME_SIZES = [13, 14, 16, 18, 20, 21, 27, 32, 6, 7, 6, 6, 0, 0, 0, 1];
const AMR_WB_FRAME_SIZES = [18, 24, 33, 37, 41, 47, 51, 59, 61, 6, 0, 0, 0, 0, 1, 1];
const IDENTITY_MATRIX = words(0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000);

function words(...values) {
  const result = Buffer.alloc(values.length * 4);
  values.forEach((value, index) => result.writeUInt32BE(value, index * 4));
  return result;
}

function box(type, ...fields) {
  return Buffer.concat([words(8 + fields.reduce((size, field) => size + field.length, 0)), Buffer.from(type), ...fields]);
}

function audioEntry(type, sampleRate, channels, options) {
  return box(type, Buffer.alloc(6), Buffer.from([0, 1]), words(0, 0),
    words((channels << 16) | 16, 0, sampleRate * 0x10000), options);
}

function aacEntry(type, rateIndex, channelConfig) {
  const channels = channelConfig === 7 ? 8 : channelConfig;
  const config = (type << 11) | (rateIndex << 7) | (channelConfig << 3);
  const esds = box('esds', words(0), Buffer.from([
    3, 25, 0, 1, 0, // ES descriptor
    4, 17, 0x40, 0x15, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, // AAC decoder configuration
    5, 2, config >> 8, config & 0xff, // AudioSpecificConfig
    6, 1, 2, // SL configuration
  ]));
  // The legacy track header field is only 16 bits wide. The decoder reads
  // the actual rate from AudioSpecificConfig when the rate exceeds 65535.
  return audioEntry('mp4a', Math.min(AAC_SAMPLE_RATES[rateIndex], 65535), channels, esds);
}

function aacTrack(bytes) {
  const type = (bytes[2] >> 6) + 1;
  const rateIndex = (bytes[2] >> 2) & 0xf;
  const sampleRate = AAC_SAMPLE_RATES[rateIndex];
  const channelConfig = ((bytes[2] & 1) << 2) | (bytes[3] >> 6);
  if (!sampleRate || !channelConfig) throw new Error('unsupported AAC configuration');
  function* frames() {
    for (let offset = 0; offset < bytes.length;) {
      const header = bytes.subarray(offset, offset + 7);
      if (header.length !== 7 || header[0] !== 0xff || (header[1] & 0xf6) !== 0xf0
          || (header[2] & 0xfd) !== (bytes[2] & 0xfd) || (header[3] & 0xc0) !== (bytes[3] & 0xc0) || (header[6] & 3) !== 0) {
        throw new Error('invalid or changing AAC header');
      }
      const headerSize = (header[1] & 1) === 1 ? 7 : 9;
      const frameSize = ((header[3] & 3) << 11) | (header[4] << 3) | (header[5] >> 5);
      if (frameSize <= headerSize || offset + frameSize > bytes.length) throw new Error('invalid AAC frame size');
      yield bytes.subarray(offset + headerSize, offset + frameSize);
      offset += frameSize;
    }
  }
  return { frames, sampleRate, sampleDuration: 1024, entry: aacEntry(type, rateIndex, channelConfig) };
}

function amrTrack(bytes) {
  const wideband = bytes.subarray(0, AMR_WB_MAGIC.length).equals(AMR_WB_MAGIC);
  const magic = wideband ? AMR_WB_MAGIC : AMR_NB_MAGIC;
  if (!bytes.subarray(0, magic.length).equals(magic)) throw new Error('invalid AMR header');
  const sampleRate = wideband ? 16000 : 8000;
  const sizes = wideband ? AMR_WB_FRAME_SIZES : AMR_NB_FRAME_SIZES;
  function* frames() {
    for (let offset = magic.length; offset < bytes.length;) {
      const size = sizes[(bytes[offset] >> 3) & 0xf];
      if (!size || offset + size > bytes.length) throw new Error('invalid AMR frame size');
      yield bytes.subarray(offset, offset + size);
      offset += size;
    }
  }
  const damr = box('damr', Buffer.from('node'), Buffer.from([0, 0x81, 0xff, 0, 1]));
  const entry = audioEntry(wideband ? 'sawb' : 'samr', sampleRate, 1, damr);
  return { frames, sampleRate, sampleDuration: sampleRate / 50, entry };
}

function sampleSizes(frames) {
  const first = frames[0].length;
  if (frames.every((frame) => frame.length === first)) return box('stsz', words(0, first, frames.length));
  if (frames.every((frame) => frame.length < 256)) {
    return box('stz2', words(0, 8, frames.length), Buffer.from(frames.map((frame) => frame.length)));
  }
  const sizes = Buffer.alloc(frames.length * 4);
  frames.forEach((frame, index) => sizes.writeUInt32BE(frame.length, index * 4));
  return box('stsz', words(0, 0, frames.length), sizes);
}

function muxAudio({ sampleRate, sampleDuration, entry }, frames) {
  const ftyp = box('ftyp', Buffer.from('isom'), words(0x200), Buffer.from('isomiso2'));
  const contentSize = frames.reduce((size, frame) => size + frame.length, 0);
  const mdat = Buffer.concat([words(8 + contentSize), Buffer.from('mdat'), ...frames], 8 + contentSize);
  const count = frames.length;
  const duration = count * sampleDuration;
  const durationMs = Math.ceil(duration * 1000 / sampleRate);
  const mvhd = box('mvhd', words(0, 0, 0, 1000, durationMs, 0x10000, 0x01000000, 0, 0),
    IDENTITY_MATRIX, Buffer.alloc(24), words(2));
  const tkhd = box('tkhd', words(3, 0, 0, 1, 0, durationMs, 0, 0, 0, 0x01000000),
    IDENTITY_MATRIX, words(0, 0));
  const mdhd = box('mdhd', words(0, 0, 0, sampleRate, duration, 0x55c40000));
  const hdlr = box('hdlr', words(0, 0), Buffer.from('soun'), Buffer.alloc(13));
  const dinf = box('dinf', box('dref', words(0, 1), box('url ', words(1))));
  const stbl = box('stbl',
    box('stsd', words(0, 1), entry),
    box('stts', words(0, 1, count, sampleDuration)),
    box('stsc', words(0, 1, 1, count, 1)),
    sampleSizes(frames),
    box('stco', words(0, 1, ftyp.length + 8)));
  const minf = box('minf', box('smhd', words(0, 0)), dinf, stbl);
  const moov = box('moov', mvhd, box('trak', tkhd, box('mdia', mdhd, hdlr, minf)));
  return Buffer.concat([ftyp, mdat, moov]);
}

function oggOpusDuration(bytes, checkDeadline) {
  let serial;
  let preSkip;
  for (let offset = 0; offset + 27 <= bytes.length;) {
    checkDeadline();
    if (bytes.toString('ascii', offset, offset + 4) !== 'OggS' || bytes[offset + 4] !== 0) return null;
    const flags = bytes[offset + 5];
    const pageSerial = bytes.readUInt32LE(offset + 14);
    const segmentCount = bytes[offset + 26];
    const body = offset + 27 + segmentCount;
    if (body > bytes.length) return null;
    let end = body;
    for (let i = offset + 27; i < body; i++) end += bytes[i];
    if (end > bytes.length) return null;
    if (offset === 0) {
      if (!(flags & 2) || !segmentCount || bytes[offset + 27] < 19 ||
          bytes.toString('ascii', body, body + 8) !== 'OpusHead') return null;
      serial = pageSerial;
      preSkip = bytes.readUInt16LE(body + 10);
    } else if (pageSerial !== serial || (flags & 2)) {
      return null;
    }
    if (flags & 4) {
      if (end !== bytes.length) return null;
      const samples = Number(bytes.readBigInt64LE(offset + 6)) - preSkip;
      return Number.isSafeInteger(samples) && samples > 0 ? samples / 48_000 : null;
    }
    offset = end;
  }
  return null;
}

function findBox(bytes, type, checkDeadline) {
  for (let offset = 0; offset + 8 <= bytes.length;) {
    checkDeadline();
    const size = bytes.readUInt32BE(offset);
    const headerSize = size === 1 ? 16 : 8;
    if (offset + headerSize > bytes.length) return null;
    const length = size === 1 ? Number(bytes.readBigUInt64BE(offset + 8)) : size || bytes.length - offset;
    if (length < headerSize || length > bytes.length - offset) return null;
    const end = offset + length;
    if (bytes.toString('ascii', offset + 4, offset + 8) === type) return bytes.subarray(offset + headerSize, end);
    offset = end;
  }
  return null;
}

function mp4Duration(bytes, checkDeadline) {
  const movie = findBox(bytes, 'moov', checkDeadline);
  const header = movie && findBox(movie, 'mvhd', checkDeadline);
  if (!header) return null;
  const version = header[0];
  if (version === 0 && header.length >= 20) {
    const scale = header.readUInt32BE(12);
    const duration = header.readUInt32BE(16);
    return scale && duration && duration !== 0xffffffff ? duration / scale : null;
  }
  if (version === 1 && header.length >= 32) {
    const scale = header.readUInt32BE(20);
    const duration = Number(header.readBigUInt64BE(24));
    return scale && duration && Number.isSafeInteger(duration) ? duration / scale : null;
  }
  return null;
}

export function transcriptionFiles(bytes, mimeType, checkDeadline = () => {}, includeDuration = false) {
  const original = audioUploadFile(bytes, mimeType);
  const { type } = original;
  const isAmr = type === 'audio/amr' || type === 'audio/amr-wb';
  function originalFile(file) {
    if (includeDuration && file.ext === 'ogg') file.durationSeconds = oggOpusDuration(bytes, checkDeadline);
    if (includeDuration && file.ext === 'm4a') file.durationSeconds = mp4Duration(bytes, checkDeadline);
    return [file];
  }
  if (type !== 'audio/aac' && !isAmr) return originalFile(original);
  if (bytes.toString('ascii', 4, 8) === 'ftyp') return originalFile({ bytes, type: 'audio/mp4', ext: 'm4a' });

  const audio = isAmr ? amrTrack(bytes) : aacTrack(bytes);
  // Keep the new container under the API cap, including for a raw file at
  // the limit. Allow up to four table bytes per frame and space for headers.
  const files = [];
  let frames = [];
  let size = 1024;
  function appendFile() {
    checkDeadline();
    files.push({
      bytes: muxAudio(audio, frames), type: 'audio/mp4', ext: 'm4a',
      durationSeconds: frames.length * audio.sampleDuration / audio.sampleRate,
    });
  }
  for (const frame of audio.frames()) {
    if (frames.length % 1024 === 0) checkDeadline();
    if (size + frame.length + 4 > MAX_TRANSCRIBE_BYTES || frames.length === 250_000) {
      appendFile();
      frames = [];
      size = 1024;
    }
    frames.push(frame);
    size += frame.length + 4;
  }
  if (!frames.length) throw new Error('audio contains no frames');
  appendFile();
  return files;
}
