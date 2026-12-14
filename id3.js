export const ACCENT_PALETTES = [
  ['#9E2A3B', '#3B0F17'],
  ['#1E7D68', '#0D352C'],
  ['#3E4CA8', '#171E47'],
  ['#B86B21', '#45260A'],
  ['#7A3EB1', '#2E1647'],
  ['#1E6F9F', '#0C2D42'],
  ['#A63A6D', '#3E1428'],
  ['#9E4B2E', '#3D1B10'],
  ['#2E7D32', '#123314'],
  ['#8C2F8C', '#341134'],
];

const AUDIO_EXT_REGEX = /\.(mp3|m4a|wav|flac|ogg|aac|opus|wma|aiff|alac|webm|mp4)$/i;

const DOWNLOAD_CLUTTER_PATTERNS = [
  /^(?:y2mate\.com|yt1s\.com|snapinsta|ssstik|spotifydown\.com|spotidownloader)\s*[-–—_:]+\s*/i,
  /\((?:official\s*(?:music\s*)?video|official\s*audio|official\s*lyric\s*video|lyrics?|audio|hd|hq|4k|video\s*oficial|letra|audio\s*oficial|visualizer)\)/gi,
  /\[(?:official\s*(?:music\s*)?video|official\s*audio|official\s*lyric\s*video|lyrics?|audio|hd|hq|4k|320\s*kbps|128\s*kbps|video\s*oficial|letra|mp3)\]/gi,
  /\b(?:320kbps|256kbps|192kbps|128kbps)\b/gi,
];

const MAX_HEADER_BYTES = 262144;
const MAX_ARTWORK_BYTES = 200000;

function hashString(input) {
  let hash = 0;
  for (let i = 0; i < input.length; i++) {
    hash = (hash << 5) - hash + input.charCodeAt(i);
    hash |= 0;
  }
  return Math.abs(hash);
}

export function getAccentPalette(seed) {
  const idx = hashString(seed || 'sonora') % ACCENT_PALETTES.length;
  return ACCENT_PALETTES[idx];
}

export function parseAudioFilename(filename) {
  let cleaned = (filename || 'Pista sin título').replace(AUDIO_EXT_REGEX, '');
  cleaned = cleaned.replace(/^\s*\d{1,3}\s*[-._)]\s+/, '');

  for (const pattern of DOWNLOAD_CLUTTER_PATTERNS) {
    cleaned = cleaned.replace(pattern, '');
  }

  cleaned = cleaned.replace(/_/g, ' ').replace(/\s{2,}/g, ' ').trim();
  cleaned = cleaned.replace(/[-–—]\s*$/, '').trim();

  let artist = 'Artista desconocido';
  let title = cleaned || 'Pista sin título';

  const sep = cleaned.match(/^(.+?)\s+[-–—]\s+(.+)$/);
  if (sep) {
    const left = sep[1].trim();
    const right = sep[2].trim();
    if (left && right) {
      artist = left;
      title = right;
    }
  }

  const [accentColor, accentColorDark] = getAccentPalette(`${artist}-${title}`);
  return {
    title,
    artist,
    album: 'Descargas',
    folder: 'Mi iPhone',
    accentColor,
    accentColorDark,
  };
}

export function formatTime(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
  const total = Math.floor(seconds);
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const ss = secs < 10 ? `0${secs}` : `${secs}`;
  if (hrs > 0) {
    const mm = mins < 10 ? `0${mins}` : `${mins}`;
    return `${hrs}:${mm}:${ss}`;
  }
  return `${mins}:${ss}`;
}

export function formatTotalDuration(totalSeconds) {
  if (!Number.isFinite(totalSeconds) || totalSeconds <= 0) return '0 min';
  const minsTotal = Math.round(totalSeconds / 60);
  if (minsTotal < 1) return `${Math.round(totalSeconds)} s`;
  const hrs = Math.floor(minsTotal / 60);
  const mins = minsTotal % 60;
  if (hrs > 0) return mins > 0 ? `${hrs} h ${mins} min` : `${hrs} h`;
  return `${mins} min`;
}

export function getAudioExtension(filename) {
  const m = (filename || '').match(AUDIO_EXT_REGEX);
  return m ? m[1].toUpperCase() : 'AUDIO';
}

function readSyncSafeInt(bytes, offset) {
  return (
    ((bytes[offset] & 0x7f) << 21) |
    ((bytes[offset + 1] & 0x7f) << 14) |
    ((bytes[offset + 2] & 0x7f) << 7) |
    (bytes[offset + 3] & 0x7f)
  );
}

function readUint32BE(bytes, offset) {
  return (
    ((bytes[offset] << 24) >>> 0) +
    (bytes[offset + 1] << 16) +
    (bytes[offset + 2] << 8) +
    bytes[offset + 3]
  );
}

function decodeLatin1(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 0) break;
    out += String.fromCharCode(bytes[i]);
  }
  return out;
}

function decodeUtf16(bytes, hasBom) {
  let offset = 0;
  let littleEndian = false;
  if (hasBom && bytes.length >= 2) {
    if (bytes[0] === 0xff && bytes[1] === 0xfe) {
      littleEndian = true;
      offset = 2;
    } else if (bytes[0] === 0xfe && bytes[1] === 0xff) {
      littleEndian = false;
      offset = 2;
    }
  }
  let out = '';
  for (let i = offset; i + 1 < bytes.length; i += 2) {
    const code = littleEndian
      ? bytes[i] | (bytes[i + 1] << 8)
      : (bytes[i] << 8) | bytes[i + 1];
    if (code === 0) break;
    out += String.fromCharCode(code);
  }
  return out;
}

function decodeTextFrame(frameData) {
  if (frameData.length <= 1) return '';
  const enc = frameData[0];
  const payload = frameData.subarray(1);
  let text = '';
  if (enc === 0) {
    text = decodeLatin1(payload);
  } else if (enc === 1) {
    text = decodeUtf16(payload, true);
  } else if (enc === 2) {
    text = decodeUtf16(payload, false);
  } else if (enc === 3) {
    let end = payload.length;
    while (end > 0 && payload[end - 1] === 0) end--;
    text = new TextDecoder('utf-8').decode(payload.subarray(0, end));
  } else {
    text = decodeLatin1(payload);
  }
  return text.replace(/\0/g, '').trim();
}

function bytesToBase64(bytes) {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function decodeApicFrame(frameData) {
  if (frameData.length < 16) return undefined;
  const enc = frameData[0];
  let cursor = 1;
  let mimeEnd = cursor;
  while (mimeEnd < frameData.length && frameData[mimeEnd] !== 0) mimeEnd++;
  let mime = decodeLatin1(frameData.subarray(cursor, mimeEnd)).toLowerCase();
  if (!mime || mime === 'image/jpg' || !mime.startsWith('image/')) {
    mime = 'image/jpeg';
  }
  cursor = mimeEnd + 2; // skip null + picture type
  if (cursor >= frameData.length) return undefined;

  if (enc === 1 || enc === 2) {
    while (cursor + 1 < frameData.length) {
      if (frameData[cursor] === 0 && frameData[cursor + 1] === 0) {
        cursor += 2;
        break;
      }
      cursor += 2;
    }
  } else {
    while (cursor < frameData.length && frameData[cursor] !== 0) cursor++;
    cursor += 1;
  }

  if (cursor >= frameData.length) return undefined;
  const img = frameData.subarray(cursor);
  if (img.length < 32 || img.length > MAX_ARTWORK_BYTES) return undefined;
  return `data:${mime};base64,${bytesToBase64(img)}`;
}

export async function extractMp3MetadataFromBlob(blob, filename = '') {
  try {
    if (!filename.toLowerCase().endsWith('.mp3') && blob.type !== 'audio/mpeg') {
      return null;
    }
    const buf = await blob.slice(0, MAX_HEADER_BYTES).arrayBuffer();
    const bytes = new Uint8Array(buf);
    if (bytes.length < 10) return null;
    if (bytes[0] !== 0x49 || bytes[1] !== 0x44 || bytes[2] !== 0x33) return null;

    const major = bytes[3];
    if (major !== 3 && major !== 4) return null;

    const flags = bytes[5];
    const tagSize = readSyncSafeInt(bytes, 6);
    const limit = Math.min(bytes.length, 10 + tagSize);
    let offset = 10;

    if ((flags & 0x40) !== 0 && offset + 4 <= limit) {
      const extSize =
        major === 4 ? readSyncSafeInt(bytes, offset) : readUint32BE(bytes, offset);
      offset += major === 4 ? extSize : extSize + 4;
    }

    const result = {};
    while (offset + 10 <= limit) {
      const frameId = String.fromCharCode(
        bytes[offset],
        bytes[offset + 1],
        bytes[offset + 2],
        bytes[offset + 3]
      );
      if (frameId === '\0\0\0\0' || !/^[A-Z0-9]{4}$/.test(frameId)) break;

      const frameSize =
        major === 4
          ? readSyncSafeInt(bytes, offset + 4)
          : readUint32BE(bytes, offset + 4);
      offset += 10;
      if (frameSize <= 0 || offset + frameSize > limit) break;

      const payload = bytes.subarray(offset, offset + frameSize);
      offset += frameSize;

      if (frameId === 'TIT2' && !result.title) {
        const v = decodeTextFrame(payload);
        if (v) result.title = v;
      } else if (frameId === 'TPE1' && !result.artist) {
        const v = decodeTextFrame(payload);
        if (v) result.artist = v;
      } else if (frameId === 'TALB' && !result.album) {
        const v = decodeTextFrame(payload);
        if (v) result.album = v;
      } else if (frameId === 'APIC' && !result.artworkDataUrl) {
        const art = decodeApicFrame(payload);
        if (art) result.artworkDataUrl = art;
      }

      if (result.title && result.artist && result.album && result.artworkDataUrl) {
        break;
      }
    }

    return Object.keys(result).length > 0 ? result : null;
  } catch {
    return null;
  }
}
