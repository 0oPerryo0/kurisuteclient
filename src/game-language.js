const { bundleSource } = require('./yoo-manifest');

// value is GameConfig.LANGUAGE_TYPE in the game's HotUpdate.dll: 简体中文, 英语, 日语, 繁体中文.
// The game reads it once at startup; 繁体中文 shows the same Chinese column as 简体中文.
const LANGUAGES = {
  ja: { label: '日本語 (original)', value: 2 },
  zh: { label: '简体中文', value: 0 },
  tw: { label: '繁體中文（台灣，劇情保留原文）', value: 3, traditional: true },
};
const ORIGINAL_LANGUAGE = 'ja';
const PATCH_SCHEME = 'criste-game';
const BUNDLES = {
  // The live GameConfig is in the YooAsset scene bundle; base-build scene copies are unused.
  scene: 'defaultpackage_assets_localresources_scene.bundle',
  table: 'defaultpackage_assets_localresources_table.bundle',
  font: 'defaultpackage_assets_localresources_font.bundle',
};
const SCENE_FILE = /^(?:level\d+|BuildPlayer-[^./]+)$/;
const MAX_CELL = 32767;

// catalog maps file hashes to bundle names for sources that name files by hash (BundleCatalog).
function bundleKind(url, catalog = null) {
  const source = bundleSource(url);
  if (!source) return null;
  const name = source.fileNames === 'hash' ? catalog?.nameOf(source.hash) : source.file;
  return Object.keys(BUNDLES).find((kind) => BUNDLES[kind] === name) || null;
}

// Bundles the client rewrites for a language; Japanese loads everything unmodified.
function patchesBundle(language, url, catalog = null) {
  const kind = bundleKind(url, catalog), choice = LANGUAGES[language];
  if (!choice || language === ORIGINAL_LANGUAGE) return false;
  return kind === 'scene' || kind === 'table' || (kind === 'font' && language === 'zh');
}

// Another bundle from the same source, or null when a hashed source has no known file for it.
function siblingBundleUrl(url, kind, catalog = null) {
  const source = bundleSource(url);
  if (!source) return null;
  if (source.fileNames !== 'hash') return source.base + BUNDLES[kind];
  const hash = catalog?.hashOf(BUNDLES[kind]);
  return hash ? source.base + hash + '.bundle' : null;
}

function patchUrl(url) {
  return `${PATCH_SCHEME}://bundle/?u=${encodeURIComponent(url)}`;
}

function originalUrl(url, catalog = null) {
  try {
    const parsed = new URL(url);
    const target = parsed.protocol === PATCH_SCHEME + ':' && parsed.hostname === 'bundle' ? parsed.searchParams.get('u') : null;
    return target && ['scene', 'table', 'font'].includes(bundleKind(target, catalog)) ? target : null;
  } catch { return null; }
}

// serverType, resouceType, channelType (官方 = 10001), languageType, dmmPaymentType, dmmGameVariant, SSL.
function findGameConfigs(bytes) {
  const hits = [];
  for (let i = 8; i + 24 <= bytes.length; i += 4) {
    if (bytes.readUInt32LE(i) !== 10001) continue;
    const server = bytes.readUInt32LE(i - 8), resource = bytes.readUInt32LE(i - 4), language = bytes.readUInt32LE(i + 4);
    const payment = bytes.readUInt32LE(i + 8), variant = bytes.readUInt32LE(i + 12), ssl = bytes.readUInt32LE(i + 16);
    if (server <= 3 && resource <= 2 && language <= 3 && payment <= 1 && variant <= 1 && ssl <= 1) hits.push(i + 4);
  }
  return hits;
}

function patchSceneBundle(bytes, language) {
  const choice = LANGUAGES[language];
  if (!choice) throw new Error(`Unknown language ${language}`);
  const { readBundle, writeBundle } = require('./unity-bundle');
  const bundle = readBundle(bytes);
  let patched = 0;
  for (const node of bundle.nodes.filter((item) => SCENE_FILE.test(item.name))) {
    for (const hit of findGameConfigs(node.bytes)) { node.bytes.writeUInt32LE(choice.value, hit); patched++; }
  }
  if (!patched) throw new Error('GameConfig language setting not found in this game build');
  return { bytes: writeBundle(bundle), patched };
}

// Game tables: big-endian row and column counts, then cells as big-endian int16 length + UTF-8.
// Row 2 holds field names; rows 0, 1 and 3 are notes, labels and types.
function readTable(bytes) {
  const len = bytes.length;
  if (len < 8) throw new Error('Corrupt game table');
  const count = bytes.readUInt32BE(0), columns = bytes.readUInt32BE(4);
  const rows = [];
  let p = 8;
  while (p < len) {
    const row = new Array(columns);
    for (let c = 0; c < columns; c++) {
      if (p + 2 > len) throw new Error('Corrupt game table');
      const length = bytes.readInt16BE(p);
      if (length < 0 || p + 2 + length > len) throw new Error('Corrupt game table');
      row[c] = length === 0 ? '' : bytes.toString('utf8', p + 2, p + 2 + length);
      p += 2 + length;
    }
    rows.push(row);
  }
  return { count, columns, rows };
}

function writeTable({ count, columns, rows }) {
  const totalCells = rows.length * columns;
  const lengths = new Int32Array(totalCells);
  let totalBytes = 8, idx = 0;
  for (let r = 0; r < rows.length; r++) {
    const row = rows[r];
    for (let c = 0; c < row.length; c++) {
      const cell = row[c];
      const byteLen = cell.length === 0 ? 0 : Buffer.byteLength(cell, 'utf8');
      if (byteLen > MAX_CELL) throw new Error('Game table cell too long');
      lengths[idx++] = byteLen;
      totalBytes += 2 + byteLen;
    }
  }
  const output = Buffer.allocUnsafe(totalBytes);
  output.writeUInt32BE(count, 0);
  output.writeUInt32BE(columns, 4);
  let p = 8;
  idx = 0;
  for (let r = 0; r < rows.length; r++) {
    const row = rows[r];
    for (let c = 0; c < row.length; c++) {
      const byteLen = lengths[idx++];
      output.writeInt16BE(byteLen, p);
      p += 2;
      if (byteLen > 0) {
        output.write(row[c], p, byteLen, 'utf8');
        p += byteLen;
      }
    }
  }
  return output;
}

// Language IDs of story dialogue: every table with a ScenarioText field is a story script.
function storyTextIds(assets) {
  const ids = new Set();
  for (const bytes of assets.values()) {
    const len = bytes.length;
    if (len < 8) continue;
    const columns = bytes.readUInt32BE(4);
    if (!columns) continue;
    let p = 8, rowIndex = 0, corrupt = false;
    const scenarioCols = [];
    // Skip rows 0 and 1 without UTF-8 decoding; decode only 12-byte field names in row 2.
    while (p < len && rowIndex < 3) {
      for (let c = 0; c < columns; c++) {
        if (p + 2 > len) { corrupt = true; break; }
        const length = bytes.readInt16BE(p);
        if (length < 0 || p + 2 + length > len) { corrupt = true; break; }
        if (rowIndex === 2 && length === 12 && bytes.toString('latin1', p + 2, p + 14) === 'ScenarioText') {
          scenarioCols.push(c);
        }
        p += 2 + length;
      }
      if (corrupt) break;
      rowIndex++;
    }
    if (corrupt || !scenarioCols.length) continue;
    const isScenarioCol = columns <= 64 ? null : new Set(scenarioCols);
    const col0 = scenarioCols[0], singleCol = scenarioCols.length === 1;
    const found = [];
    while (p < len) {
      for (let c = 0; c < columns; c++) {
        if (p + 2 > len) { corrupt = true; break; }
        const length = bytes.readInt16BE(p);
        if (length < 0 || p + 2 + length > len) { corrupt = true; break; }
        if (rowIndex >= 4 && length > 0 &&
            (singleCol ? c === col0 : (isScenarioCol ? isScenarioCol.has(c) : scenarioCols.includes(c)))) {
          const text = bytes.toString('utf8', p + 2, p + 2 + length);
          for (const id of text.split(/[;,|]/)) if (id) found.push(id);
        }
        p += 2 + length;
      }
      if (corrupt) break;
      rowIndex++;
    }
    if (!corrupt) for (let i = 0; i < found.length; i++) ids.add(found[i]);
  }
  return ids;
}

const singleCodepoint = (text) => {
  if (!text) return -1;
  const cp = text.codePointAt(0);
  return text.length === (cp > 0xffff ? 2 : 1) ? cp : -1;
};

// Taiwan Traditional text drawn with the game's font: characters the font lacks use their
// Japanese form (說→説) or, failing that, the Simplified form, so nothing renders blank.
function traditionalConverter({ toTaiwan, toJapanese, toSimplified }, coverage) {
  if (!coverage) {
    const fn = (text) => toTaiwan(text);
    fn._batch = true;
    return fn;
  }
  const jpCache = new Map();
  const cnCache = new Map();
  const fn = (text) => {
    const converted = toTaiwan(text);
    const len = converted.length;
    let out = null, last = 0;
    for (let i = 0; i < len;) {
      const code = converted.charCodeAt(i);
      if (code < 0x2e80) { i++; continue; }
      const cp = (code >= 0xd800 && code <= 0xdbff && i + 1 < len) ? converted.codePointAt(i) : code;
      const step = cp > 0xffff ? 2 : 1;
      if (coverage.has(cp)) { i += step; continue; }
      const char = step === 1 ? converted[i] : converted.slice(i, i + 2);
      let jp = jpCache.get(char);
      if (jp === undefined) {
        const alt = toJapanese(char);
        jp = { alt, cp: singleCodepoint(alt) };
        jpCache.set(char, jp);
      }
      let chosen = char;
      if (jp.cp >= 0 && coverage.has(jp.cp)) {
        chosen = jp.alt;
      } else {
        let cn = cnCache.get(char);
        if (cn === undefined) {
          const alt = toSimplified(char);
          cn = { alt, cp: singleCodepoint(alt) };
          cnCache.set(char, cn);
        }
        if (cn.cp >= 0 && coverage.has(cn.cp)) chosen = cn.alt;
      }
      if (chosen !== char) {
        if (out === null) out = converted.slice(0, i);
        else out += converted.slice(last, i);
        out += chosen;
        last = i + step;
      }
      i += step;
    }
    return out === null ? converted : out + converted.slice(last);
  };
  fn._batch = true;
  return fn;
}

// The font that already draws the most of the game's Chinese UI text is the one to fit.
function pickCoverage(fonts, sample) {
  const unique = new Set();
  for (let i = 0, len = sample.length; i < len;) {
    const code = sample.charCodeAt(i);
    if (code < 0x2e80) { i++; continue; }
    const cp = (code >= 0xd800 && code <= 0xdbff && i + 1 < len) ? sample.codePointAt(i) : code;
    unique.add(cp);
    i += cp > 0xffff ? 2 : 1;
  }
  const codepoints = Array.from(unique);
  let best = null, bestCount = -1;
  for (let f = 0; f < fonts.length; f++) {
    const font = fonts[f];
    let count = 0;
    for (let i = 0; i < codepoints.length; i++) if (font.has(codepoints[i])) count++;
    if (count > bestCount) { best = font; bestCount = count; }
  }
  return best;
}

// Fills missing CN entries from JP so keys with blank Chinese text show Japanese instead of raw IDs.
// When makeConverter is supplied (Traditional Chinese), converts non-story CN rows and keeps the
// original Simplified text in IsCommon so prefabs' built-in text still finds its row.
function convertLanguageTable(bytes, storyIds, makeConverter = null) {
  const table = readTable(bytes);
  const fields = table.rows[2] || [];
  const id = fields.indexOf('ID'), cn = fields.indexOf('CN'), jp = fields.indexOf('JP'), common = fields.indexOf('IsCommon');
  if (id < 0 || cn < 0 || common < 0) throw new Error('Unexpected Language table layout');
  let converted = 0, fallback = 0;
  const rows = [];
  const sampleParts = [];
  for (let i = 4; i < table.rows.length; i++) {
    const row = table.rows[i];
    if (!row[cn]) {
      if (jp >= 0 && row[jp]) { row[cn] = row[jp]; fallback++; }
      continue;
    }
    if (makeConverter && !storyIds?.has(row[id])) {
      rows.push(row);
      sampleParts.push(row[cn]);
    }
  }
  if (makeConverter && rows.length) {
    const sample = sampleParts.join('');
    const convert = makeConverter(sample);
    const cache = new Map();
    if (convert._batch && rows.length > 32 && sample.indexOf('\x00') < 0) {
      const unique = [];
      for (let i = 0; i < rows.length; i++) {
        const source = rows[i][cn];
        if (!cache.has(source)) { cache.set(source, source); unique.push(source); }
      }
      const results = convert(unique.join('\x00')).split('\x00');
      if (results.length === unique.length) {
        for (let i = 0; i < unique.length; i++) cache.set(unique[i], results[i]);
      } else {
        cache.clear();
      }
    }
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const source = row[cn];
      let text = cache.get(source);
      if (text === undefined) {
        text = convert(source);
        cache.set(source, text);
      }
      if (text === source) continue;
      if (!row[common]) row[common] = source;
      row[cn] = text;
      converted++;
    }
  }
  return { bytes: writeTable(table), converted, fallback };
}

function patchTableBundle(bytes, makeConverter = null) {
  const { readBundle, writeBundle, readTextAssets, replaceTextAssets } = require('./unity-bundle');
  const bundle = readBundle(bytes);
  let converted = -1, fallback = 0;
  let directOutput = null;
  const singleNode = bundle.nodes.length === 1;
  for (const node of bundle.nodes) {
    let assets;
    try { assets = readTextAssets(node.bytes); } catch { continue; }
    if (!assets.has('Language')) continue;
    const storyIds = makeConverter ? storyTextIds(assets) : null;
    const result = convertLanguageTable(assets.get('Language'), storyIds, makeConverter);
    const rewritten = replaceTextAssets(node.bytes, new Map([['Language', result.bytes]]), singleNode ? bundle : null).bytes;
    if (singleNode) { directOutput = rewritten; node.bytes = null; }
    else node.bytes = rewritten;
    converted = result.converted;
    fallback = result.fallback;
  }
  if (converted < 0) throw new Error('Language table not found in this game build');
  return { bytes: directOutput || writeBundle(bundle), converted, fallback };
}

module.exports = {
  LANGUAGES, ORIGINAL_LANGUAGE, PATCH_SCHEME, bundleKind, patchesBundle, siblingBundleUrl, patchUrl, originalUrl,
  findGameConfigs, patchSceneBundle, readTable, writeTable, storyTextIds, traditionalConverter, pickCoverage,
  convertLanguageTable, patchTableBundle,
};
