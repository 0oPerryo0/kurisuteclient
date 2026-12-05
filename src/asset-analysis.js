const { Readable } = require('node:stream');
const zlib = require('node:zlib');

const MAX_DECODED = 96 * 1024 * 1024;
const TERMS = [
  'timescale', 'setgamespeed', 'setbattlespeed', 'settimescale',
  'speedmultiplier', 'battlemanager', 'gamemanager', 'speedcontroller',
  'global-metadata', 'unityengine.time',
];
// CVE-2026-111497: Brotli decoder out-of-bounds write. First fixed release per line.
const BROTLI_FIXED = { 22: [22, 23, 4], 24: [24, 22, 1], 26: [26, 12, 1] };

function brotliPatched(version = process.versions.node) {
  const parts = version.split('.').map(Number);
  const fixed = BROTLI_FIXED[parts[0]];
  if (!fixed) return parts[0] > 26;
  for (let i = 1; i < 3; i++) if (parts[i] !== fixed[i]) return parts[i] > fixed[i];
  return true;
}

async function decodedBytes(bytes, name, nodeVersion = process.versions.node) {
  if (bytes[0] === 0x00 && bytes.subarray(1, 4).toString('ascii') === 'asm')
    return { bytes, format: 'wasm', truncated: false };
  const gzip = bytes[0] === 0x1f && bytes[1] === 0x8b;
  if (!gzip && !/\.unityweb$|\.br$/i.test(name))
    return { bytes, format: 'uncompressed or unknown', truncated: false };
  if (!gzip && !brotliPatched(nodeVersion))
    return { bytes, format: 'brotli (disabled: unpatched runtime)', truncated: false };
  const decoder = gzip ? zlib.createGunzip() : zlib.createBrotliDecompress();
  const chunks = [];
  let size = 0;
  let truncated = false;
  try {
    for await (const chunk of Readable.from([bytes]).pipe(decoder)) {
      const remaining = MAX_DECODED - size;
      if (chunk.length > remaining) {
        chunks.push(chunk.subarray(0, remaining));
        size = MAX_DECODED;
        truncated = true;
        decoder.destroy();
        break;
      }
      chunks.push(chunk);
      size += chunk.length;
    }
  } catch (error) {
    if (!truncated) return { bytes, format: 'unknown compression', truncated: false };
  }
  return { bytes: Buffer.concat(chunks, size), format: gzip ? 'gzip' : 'brotli', truncated };
}

const TERM_SPECS = TERMS.map((term) => {
  const codes = new Uint8Array(term.length);
  const isLetter = new Uint8Array(term.length);
  for (let i = 0; i < term.length; i++) {
    const c = term.charCodeAt(i);
    codes[i] = c;
    isLetter[i] = c >= 97 && c <= 122 ? 1 : 0;
  }
  const lo0 = codes[0];
  const hi0 = isLetter[0] ? lo0 - 32 : lo0;
  return { term, codes, isLetter, len: term.length, lo0, hi0 };
});

function inspectDecodedAsset(decoded, rawBytes) {
  const buf = Buffer.isBuffer(decoded.bytes) ? decoded.bytes : Buffer.from(decoded.bytes);
  const bufLen = buf.length;
  const hits = [];
  for (let t = 0; t < TERM_SPECS.length && hits.length < 80; t++) {
    const { term, codes, isLetter, len, lo0, hi0 } = TERM_SPECS[t];
    let pLo = buf.indexOf(lo0, 0);
    let pHi = hi0 === lo0 ? -1 : buf.indexOf(hi0, 0);
    let found = 0;
    while ((pLo >= 0 || pHi >= 0) && found < 10 && hits.length < 80) {
      const index = pLo >= 0 && (pHi < 0 || pLo < pHi) ? pLo : pHi;
      if (index === pLo) pLo = buf.indexOf(lo0, index + 1);
      if (index === pHi) pHi = buf.indexOf(hi0, index + 1);
      if (index + len > bufLen) break;
      let matched = true;
      for (let k = 1; k < len; k++) {
        const b = buf[index + k];
        if (isLetter[k] ? (b | 32) !== codes[k] : b !== codes[k]) { matched = false; break; }
      }
      if (!matched) continue;
      found++;
      hits.push({
        term, offset: index,
        around: buf.toString('latin1', index > 35 ? index - 35 : 0, Math.min(bufLen, index + len + 35))
          .replace(/[^\x20-\x7e]/g, ' ').trim(),
      });
    }
  }
  return {
    compressedBytes: rawBytes.length,
    decodedBytes: bufLen,
    format: decoded.format,
    truncated: decoded.truncated,
    magic: rawBytes.subarray(0, 8).toString('hex'),
    hits,
  };
}

async function inspectAsset(bytes, name, nodeVersion) {
  const decoded = await decodedBytes(bytes, name, nodeVersion);
  return inspectDecodedAsset(decoded, bytes);
}

module.exports = { inspectAsset, inspectDecodedAsset, decodedBytes, brotliPatched };
