// Minimal readers and writers for the Unity 2022 files this client modifies:
// UnityFS asset bundles, serialized files holding TextAssets, and embedded TrueType fonts.
const MAX_PREFIX = 1024;
const BLOCK_SIZE = 0x20000;
const TEXT_ASSET = 49;
const FONT_ASSET = 128;
// High-frequency Simplified Chinese characters absent from standard Japanese fonts.
// Used to detect bundled Chinese fallback fonts and CJK fonts that need a fallback.
const SIMPLIFIED_PROBE = [...new Set('这为说时们发经进对开动关长认确备获级验购达类击览强该锁剧忆记觉种欢简剑枪满贩卖请选战钟体数还与从给让边过连运导织红线结统总问间闻门闭')]
  .map((char) => char.codePointAt(0));
const MIN_CJK_GLYPHS = 100;
const UNITYFS_MAGIC = Buffer.from('UnityFS\0', 'latin1');
const TAG_CMAP = 0x636d6170;
const TAG_NAME = 0x6e616d65;
const TAG_HEAD = 0x68656164;
const TAG_HHEA = 0x68686561;

function lz4BlockInto(input, output, outStart, size) {
  const inLen = input.length;
  const outEnd = outStart + size;
  let i = 0, o = outStart;
  while (i < inLen) {
    const token = input[i++];
    let literal = token >> 4;
    if (literal === 15) {
      let b;
      do {
        if (i >= inLen) throw new Error('Corrupt LZ4 block');
        b = input[i++];
        literal += b;
      } while (b === 255);
    }
    if (o + literal > outEnd || i + literal > inLen) throw new Error('Corrupt LZ4 block');
    if (literal <= 16) {
      for (let k = 0; k < literal; k++) output[o++] = input[i++];
    } else {
      input.copy(output, o, i, i + literal);
      i += literal;
      o += literal;
    }
    if (i >= inLen) break;
    if (i + 2 > inLen) throw new Error('Corrupt LZ4 block');
    const offset = input[i] | (input[i + 1] << 8);
    i += 2;
    let match = token & 15;
    if (match === 15) {
      let b;
      do {
        if (i >= inLen) throw new Error('Corrupt LZ4 block');
        b = input[i++];
        match += b;
      } while (b === 255);
    }
    match += 4;
    if (!offset || offset > o - outStart || o + match > outEnd) throw new Error('Corrupt LZ4 block');
    if (match <= 12) {
      for (let k = 0; k < match; k++, o++) output[o] = output[o - offset];
    } else if (offset >= match) {
      output.copyWithin(o, o - offset, o - offset + match);
      o += match;
    } else if (offset === 1) {
      output.fill(output[o - 1], o, o + match);
      o += match;
    } else {
      output.copyWithin(o, o - offset, o);
      let copied = offset;
      while (copied < match) {
        const step = copied < match - copied ? copied : match - copied;
        output.copyWithin(o + copied, o, o + step);
        copied += step;
      }
      o += match;
    }
  }
  if (o !== outEnd) throw new Error('LZ4 size mismatch');
  return output;
}

function lz4Block(input, size) {
  return lz4BlockInto(input, Buffer.allocUnsafe(size), 0, size);
}

function decompress(bytes, flags, size) {
  switch (flags & 0x3f) {
    case 0: return bytes;
    case 2: case 3: return lz4Block(bytes, size);
    default: throw new Error(`Unsupported bundle compression ${flags & 0x3f}`);
  }
}

function cString(bytes, offset) {
  const end = bytes.indexOf(0, offset);
  if (end < 0) throw new Error('Unterminated string');
  return { value: bytes.toString('latin1', offset, end), next: end + 1 };
}

const align = (value, to) => Math.ceil(value / to) * to;

// YooAsset may serve a bundle behind zero padding; it is kept as served.
function readBundle(bytes) {
  const file = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  const start = file.subarray(0, MAX_PREFIX + 8).indexOf(UNITYFS_MAGIC);
  if (start < 0) throw new Error('Unrecognized asset bundle');
  for (let k = 0; k < start; k++) if (file[k] !== 0) throw new Error('Unrecognized asset bundle');
  const bundle = file.subarray(start);
  let p = 8;
  const version = bundle.readUInt32BE(p); p += 4;
  const revision = cString(bundle, cString(bundle, p).next);
  p = revision.next;
  const size = Number(bundle.readBigInt64BE(p)), compressedInfo = bundle.readUInt32BE(p + 8),
    uncompressedInfo = bundle.readUInt32BE(p + 12), flags = bundle.readUInt32BE(p + 16);
  p += 20;
  if (version >= 7) p = align(p, 16);
  let infoBytes;
  if (flags & 0x80) infoBytes = bundle.subarray(size - compressedInfo, size);
  else { infoBytes = bundle.subarray(p, p + compressedInfo); p += compressedInfo; }
  const info = decompress(infoBytes, flags, uncompressedInfo);
  if (flags & 0x200) p = align(p, 16);
  const blockCount = info.readInt32BE(16);
  let totalDataSize = 0;
  for (let n = 0, q = 20; n < blockCount; n++, q += 10) {
    const bFlags = info.readUInt16BE(q + 8) & 0x3f;
    totalDataSize += bFlags === 0 ? info.readUInt32BE(q + 4) : info.readUInt32BE(q);
  }
  const data = Buffer.allocUnsafe(totalDataSize);
  let q = 20, dataPos = 0;
  for (let n = 0; n < blockCount; n++, q += 10) {
    const usize = info.readUInt32BE(q), csize = info.readUInt32BE(q + 4), bFlags = info.readUInt16BE(q + 8) & 0x3f;
    if (bFlags === 0) {
      bundle.copy(data, dataPos, p, p + csize);
      dataPos += csize;
    } else if (bFlags === 2 || bFlags === 3) {
      lz4BlockInto(bundle.subarray(p, p + csize), data, dataPos, usize);
      dataPos += usize;
    } else {
      throw new Error(`Unsupported bundle compression ${bFlags}`);
    }
    p += csize;
  }
  const nodeCount = info.readInt32BE(q);
  const rawNodes = new Array(nodeCount);
  let r = q + 4, overlaps = false, prevEnd = 0;
  for (let n = 0; n < nodeCount; n++) {
    const offset = Number(info.readBigInt64BE(r)), length = Number(info.readBigInt64BE(r + 8));
    const name = cString(info, r + 20);
    if (offset < prevEnd) overlaps = true;
    prevEnd = offset + length;
    rawNodes[n] = { name: name.value, flags: info.readUInt32BE(r + 16), offset, length };
    r = name.next;
  }
  if (overlaps && nodeCount > 1) {
    const sorted = [...rawNodes].sort((a, b) => a.offset - b.offset);
    overlaps = false;
    for (let n = 1; n < sorted.length; n++) {
      if (sorted[n].offset < sorted[n - 1].offset + sorted[n - 1].length) { overlaps = true; break; }
    }
  }
  const nodes = new Array(nodeCount);
  for (let n = 0; n < nodeCount; n++) {
    const { name, flags: nodeFlags, offset, length } = rawNodes[n];
    const slice = data.subarray(offset, offset + length);
    nodes[n] = { name, flags: nodeFlags, bytes: overlaps ? Buffer.from(slice) : slice };
  }
  // Copy tiny metadata slices so the multi-megabyte compressed input buffer can be GC'd immediately.
  return {
    prefix: start ? Buffer.from(file.subarray(0, start)) : Buffer.alloc(0),
    header: Buffer.from(bundle.subarray(0, revision.next)),
    version, flags,
    hash: Buffer.from(info.subarray(0, 16)),
    nodes,
  };
}

function bundleLayout({ prefix, header, version, flags }, nodes, dataLength) {
  let nodeTableLength = 0;
  for (let n = 0; n < nodes.length; n++) nodeTableLength += 20 + nodes[n].name.length + 1;
  const blockCount = dataLength > 0 ? Math.ceil(dataLength / BLOCK_SIZE) : 1;
  const infoLength = 16 + 4 + blockCount * 10 + 4 + nodeTableLength;
  let headerLength = header.length + 20;
  if (version >= 7) headerLength = align(headerLength, 16);
  let dataStart = headerLength + infoLength;
  if (flags & 0x200) dataStart = align(dataStart, 16);
  return { base: prefix.length, headerLength, infoLength, blockCount, dataStart, bundleLength: dataStart + dataLength };
}

function writeBundleHeader(output, { prefix, header, flags, hash }, nodes, nodeLengths, layout, dataLength) {
  const { base, headerLength, infoLength, blockCount, dataStart, bundleLength } = layout;
  if (base) prefix.copy(output, 0);
  header.copy(output, base);
  output.fill(0, base + header.length, base + dataStart);
  output.writeBigInt64BE(BigInt(bundleLength), base + header.length);
  output.writeUInt32BE(infoLength, base + header.length + 8);
  output.writeUInt32BE(infoLength, base + header.length + 12);
  // Block info is stored uncompressed, right after the header.
  output.writeUInt32BE((flags & ~0xbf) | 0x40, base + header.length + 16);
  let pos = base + headerLength;
  hash.copy(output, pos); pos += 16;
  output.writeInt32BE(blockCount, pos); pos += 4;
  for (let i = 0, remaining = dataLength; i < blockCount; i++, pos += 10) {
    const bSize = remaining > BLOCK_SIZE ? BLOCK_SIZE : remaining;
    output.writeUInt32BE(bSize, pos);
    output.writeUInt32BE(bSize, pos + 4);
    remaining -= bSize;
  }
  output.writeInt32BE(nodes.length, pos); pos += 4;
  let dataOffset = 0;
  for (let n = 0; n < nodes.length; n++) {
    const node = nodes[n];
    const len = nodeLengths[n];
    output.writeBigInt64BE(BigInt(dataOffset), pos);
    output.writeBigInt64BE(BigInt(len), pos + 8);
    output.writeUInt32BE(node.flags, pos + 16);
    pos += 20;
    output.write(node.name, pos, node.name.length, 'latin1');
    pos += node.name.length;
    output[pos++] = 0;
    dataOffset += len;
  }
}

// Writes the bundle back uncompressed, which Unity loads without any extra settings.
function writeBundle(bundle) {
  const { nodes } = bundle;
  let dataLength = 0;
  const nodeLengths = new Array(nodes.length);
  for (let n = 0; n < nodes.length; n++) {
    const len = nodes[n].bytes.length;
    nodeLengths[n] = len;
    dataLength += len;
  }
  const layout = bundleLayout(bundle, nodes, dataLength);
  const output = Buffer.allocUnsafe(layout.base + layout.bundleLength);
  writeBundleHeader(output, bundle, nodes, nodeLengths, layout, dataLength);
  let writeAt = layout.base + layout.dataStart;
  for (let n = 0; n < nodes.length; n++) {
    nodes[n].bytes.copy(output, writeAt);
    writeAt += nodeLengths[n];
  }
  return output;
}

// Serialized file (format 22+, little-endian metadata): locates every object's data.
function readSerialized(file) {
  const format = file.readUInt32BE(8);
  if (format < 22 || file[16] !== 0) throw new Error(`Unsupported serialized file format ${format}`);
  const dataOffset = Number(file.readBigInt64BE(32));
  let p = cString(file, 48).next;
  p += 4;
  const typeTree = file[p++] !== 0;
  const types = [];
  for (let n = 0, count = file.readInt32LE(p), r = p + 4; n < count; n++) {
    const classId = file.readInt32LE(r);
    r += 7 + (classId === 114 ? 16 : 0) + 16;
    if (typeTree) {
      r += 8 + file.readInt32LE(r) * 32 + file.readInt32LE(r + 4);
      r += 4 + file.readInt32LE(r) * 4;
    }
    types.push(classId);
    p = r;
  }
  const count = file.readInt32LE(p);
  p = align(p + 4, 4);
  const objects = new Array(count);
  for (let n = 0; n < count; n++, p += 24) {
    objects[n] = { entry: p, start: Number(file.readBigInt64LE(p + 8)), size: file.readUInt32LE(p + 16),
      classId: types[file.readInt32LE(p + 20)] };
  }
  return { dataOffset, objects };
}

function textAssetParts(file, dataOffset, object) {
  const base = dataOffset + object.start;
  const nameLength = file.readInt32LE(base);
  const name = file.toString('utf8', base + 4, base + 4 + nameLength);
  const scriptAt = base + align(4 + nameLength, 4);
  const scriptLength = file.readInt32LE(scriptAt);
  return { name, head: file.subarray(base, scriptAt), script: file.subarray(scriptAt + 4, scriptAt + 4 + scriptLength) };
}

function readTextAssets(file) {
  const { dataOffset, objects } = readSerialized(file);
  const map = new Map();
  for (let i = 0; i < objects.length; i++) {
    const object = objects[i];
    if (object.classId !== TEXT_ASSET) continue;
    const { name, script } = textAssetParts(file, dataOffset, object);
    map.set(name, script);
  }
  return map;
}

// Replaces TextAsset contents by name and moves the following objects to keep 8-byte alignment.
function replaceTextAssets(file, replacements, bundleWrapper = null) {
  const { dataOffset, objects } = readSerialized(file);
  let changed = 0;
  const bytes = rewriteObjects(file, dataOffset, objects, (object, body) => {
    if (object.classId === TEXT_ASSET) {
      const { name, head, script } = textAssetParts(file, dataOffset, object);
      if (head.length + 4 + align(script.length, 4) !== object.size) throw new Error(`Unexpected TextAsset ${name}`);
      const replacement = replacements.get(name);
      if (replacement) {
        const paddedLen = align(replacement.length, 4);
        const out = Buffer.allocUnsafe(head.length + 4 + paddedLen);
        head.copy(out, 0);
        out.writeInt32LE(replacement.length, head.length);
        replacement.copy(out, head.length + 4);
        if (paddedLen > replacement.length) out.fill(0, head.length + 4 + replacement.length);
        changed++;
        return out;
      }
    }
    return body;
  }, bundleWrapper);
  return { bytes, changed };
}

function rewriteObjects(file, dataOffset, objects, replace, bundleWrapper = null) {
  const ordered = [...objects].sort((a, b) => a.start - b.start);
  const bodies = new Array(ordered.length);
  let end = 0, position = 0;
  for (let i = 0; i < ordered.length; i++) {
    const object = ordered[i];
    if (object.start !== align(end, 8)) throw new Error('Unexpected serialized object layout');
    const body = replace(object, file.subarray(dataOffset + object.start, dataOffset + object.start + object.size));
    const start = align(position, 8);
    bodies[i] = { object, body, start, pad: start - position };
    position = start + body.length;
    end = object.start + object.size;
  }
  if (dataOffset + end !== file.length) throw new Error('Unexpected serialized file size');
  const serializedLen = dataOffset + position;
  let output, baseOffset = 0;
  if (bundleWrapper && bundleWrapper.nodes.length === 1) {
    const layout = bundleLayout(bundleWrapper, bundleWrapper.nodes, serializedLen);
    baseOffset = layout.base + layout.dataStart;
    output = Buffer.allocUnsafe(baseOffset + serializedLen);
    writeBundleHeader(output, bundleWrapper, bundleWrapper.nodes, [serializedLen], layout, serializedLen);
  } else {
    output = Buffer.allocUnsafe(serializedLen);
  }
  file.copy(output, baseOffset, 0, dataOffset);
  let writeAt = baseOffset + dataOffset;
  for (let i = 0; i < bodies.length; i++) {
    const { object, body, start, pad } = bodies[i];
    if (pad) { output.fill(0, writeAt, writeAt + pad); writeAt += pad; }
    body.copy(output, writeAt);
    writeAt += body.length;
    output.writeBigInt64LE(BigInt(start), baseOffset + object.entry + 8);
    output.writeUInt32LE(body.length, baseOffset + object.entry + 16);
  }
  output.writeBigInt64BE(BigInt(serializedLen), baseOffset + 24);
  return output;
}

// Unity 2022 Font (classId 128) ends with fontNames[], fallbackFonts[] (local PPtrs),
// fontRenderingMode and two flags. Parse the full Font layout and inspect embedded
// glyph coverage so fallbacks adapt automatically when game updates swap font packs.
function fontFamilyField(family) {
  const text = Buffer.from(family, 'utf8');
  const field = Buffer.alloc(4 + align(text.length, 4));
  field.writeInt32LE(text.length, 0);
  text.copy(field, 4);
  return field;
}

function parseFontObject(body) {
  if (body.length < 80) return null;
  const nameLength = body.readInt32LE(0);
  if (nameLength < 0 || 4 + align(nameLength, 4) + 52 > body.length) return null;
  const name = body.toString('utf8', 4, 4 + nameLength);
  let p = 4 + align(nameLength, 4) + 52;
  if (p + 4 > body.length) return null;
  const rectCount = body.readInt32LE(p);
  if (rectCount < 0) return null;
  p += 4 + rectCount * 44;
  if (p + 4 > body.length) return null;
  const kerningCount = body.readInt32LE(p);
  if (kerningCount < 0) return null;
  p += 4 + kerningCount * 8;
  if (p + 8 > body.length) return null;
  p += 4; // m_PixelScale
  const fontDataLength = body.readInt32LE(p);
  if (fontDataLength < 0 || p + 4 + align(fontDataLength, 4) + 16 > body.length) return null;
  const fontData = body.subarray(p + 4, p + 4 + fontDataLength);
  p += 4 + align(fontDataLength, 4) + 12; // m_Ascent, m_Descent, m_DefaultStyle
  const fontNamesAt = p;
  if (p + 4 > body.length) return null;
  const fontNameCount = body.readInt32LE(p);
  if (fontNameCount < 0 || fontNameCount > 64) return null;
  p += 4;
  const fontNames = [];
  for (let i = 0; i < fontNameCount; i++) {
    if (p + 4 > body.length) return null;
    const len = body.readInt32LE(p);
    if (len < 0 || p + 4 + align(len, 4) > body.length) return null;
    fontNames.push(body.toString('utf8', p + 4, p + 4 + len));
    p += 4 + align(len, 4);
  }
  if (p + 4 > body.length) return null;
  const fallbackCount = body.readInt32LE(p);
  if (fallbackCount < 0 || fallbackCount > 64) return null;
  p += 4;
  const fallbacks = [];
  for (let i = 0; i < fallbackCount; i++) {
    if (p + 12 > body.length) return null;
    fallbacks.push({ fileId: body.readInt32LE(p), pathId: body.readBigInt64LE(p + 4) });
    p += 12;
  }
  if (p + 6 !== body.length) return null;
  const [coverage] = fontCoverage(fontData);
  let cjkCount = 0;
  if (coverage) for (const cp of coverage) if (cp >= 0x4e00 && cp <= 0x9fff) cjkCount++;
  return { name, coverage: coverage || null, cjkCount, fontNamesAt, fontNames, fallbacks, tail: body.subarray(p) };
}

function selectChineseFallbacks(entries) {
  const candidates = entries.filter((entry) => entry.parsed.coverage && entry.parsed.fontNames.length > 0);
  const uncovered = new Set(SIMPLIFIED_PROBE);
  const selected = [];
  while (uncovered.size) {
    let best = null, bestHits = 0, bestCjk = -1;
    for (const candidate of candidates) {
      if (selected.includes(candidate)) continue;
      let hits = 0;
      for (const cp of uncovered) if (candidate.parsed.coverage.has(cp)) hits++;
      if (hits > bestHits || (hits === bestHits && hits > 0 && candidate.parsed.cjkCount > bestCjk)) {
        best = candidate; bestHits = hits; bestCjk = candidate.parsed.cjkCount;
      }
    }
    if (!best || bestHits === 0) break;
    if (!selected.length && bestHits < Math.ceil(SIMPLIFIED_PROBE.length / 2)) break;
    selected.push(best);
    for (const cp of best.parsed.coverage) uncovered.delete(cp);
  }
  return selected;
}

function encodeFontNames(names) {
  const count = Buffer.alloc(4);
  count.writeInt32LE(names.length, 0);
  return Buffer.concat([count, ...names.map(fontFamilyField)]);
}

function encodeFallbacks(fallbacks) {
  const output = Buffer.alloc(4 + fallbacks.length * 12);
  output.writeInt32LE(fallbacks.length, 0);
  fallbacks.forEach(({ fileId, pathId }, index) => {
    output.writeInt32LE(fileId, 4 + index * 12);
    output.writeBigInt64LE(pathId, 8 + index * 12);
  });
  return output;
}

function patchFontBundle(bytes) {
  const bundle = readBundle(bytes);
  let compatible = false;
  let directOutput = null;
  const singleNode = bundle.nodes.length === 1;
  for (const node of bundle.nodes.filter((node) => /^CAB-[0-9a-f]{32}$/i.test(node.name))) {
    const file = node.bytes;
    const { dataOffset, objects } = readSerialized(file);
    const parsedByObject = new Map();
    const entries = [];
    for (const object of objects) {
      if (object.classId !== FONT_ASSET) continue;
      const start = dataOffset + object.start;
      const parsed = parseFontObject(file.subarray(start, start + object.size));
      if (!parsed) continue;
      const entry = { object, pathId: file.readBigInt64LE(object.entry), parsed };
      parsedByObject.set(object, entry);
      entries.push(entry);
    }
    const fallbacks = selectChineseFallbacks(entries);
    if (!fallbacks.length) continue;
    compatible = true;
    const fallbackSet = new Set(fallbacks);
    const coveredProbe = SIMPLIFIED_PROBE.filter((cp) => fallbacks.some((fb) => fb.parsed.coverage.has(cp)));
    let changed = false;
    const rewritten = rewriteObjects(file, dataOffset, objects, (object, body) => {
      const entry = parsedByObject.get(object);
      if (!entry || fallbackSet.has(entry)) return body;
      const { parsed } = entry;
      if (!parsed.coverage || parsed.cjkCount < MIN_CJK_GLYPHS) return body;
      if (!coveredProbe.some((cp) => !parsed.coverage.has(cp))) return body;
      const names = [...parsed.fontNames];
      const refs = [...parsed.fallbacks];
      let updated = false;
      for (const fb of fallbacks) {
        const family = fb.parsed.fontNames[0];
        if (family && !names.includes(family)) { names.push(family); updated = true; }
        if (!refs.some((ref) => ref.fileId === 0 && ref.pathId === fb.pathId)) {
          refs.push({ fileId: 0, pathId: fb.pathId });
          updated = true;
        }
      }
      if (!updated) return body;
      changed = true;
      return Buffer.concat([body.subarray(0, parsed.fontNamesAt), encodeFontNames(names), encodeFallbacks(refs), parsed.tail]);
    }, singleNode ? bundle : null);
    if (singleNode) { directOutput = rewritten; node.bytes = null; }
    else if (changed) node.bytes = rewritten;
  }
  if (!compatible) throw new Error('Compatible Simplified Chinese font fallback layout not found');
  return directOutput || writeBundle(bundle);
}

const TAG_CMAP_BUF = Buffer.from('cmap', 'latin1');
const POPCOUNT = new Uint8Array(256);
for (let i = 1; i < 256; i++) POPCOUNT[i] = POPCOUNT[i >> 1] + (i & 1);

class CodepointSet {
  constructor() {
    this.bits = new Uint8Array(8192);
    this.size = 0;
  }
  _ensure(cp) {
    const byteIdx = cp >>> 3;
    if (byteIdx >= this.bits.length) {
      const next = new Uint8Array(Math.min(0x22000, Math.max(byteIdx + 1, this.bits.length * 2)));
      next.set(this.bits);
      this.bits = next;
    }
  }
  add(cp) {
    if (cp < 0 || cp > 0x10ffff) return this;
    this._ensure(cp);
    const idx = cp >>> 3, mask = 1 << (cp & 7);
    if (!(this.bits[idx] & mask)) { this.bits[idx] |= mask; this.size++; }
    return this;
  }
  addRange(first, last) {
    if (last > 0x10ffff || first < 0 || first > last) return;
    this._ensure(last);
    const bits = this.bits;
    let c = first;
    while (c <= last && (c & 7) !== 0) {
      const idx = c >>> 3, mask = 1 << (c & 7);
      if (!(bits[idx] & mask)) { bits[idx] |= mask; this.size++; }
      c++;
    }
    if (c > last) return;
    const byteStart = c >>> 3;
    const byteEnd = (last + 1) >>> 3;
    for (let b = byteStart; b < byteEnd; b++) {
      const prev = bits[b];
      if (prev !== 255) {
        bits[b] = 255;
        this.size += 8 - POPCOUNT[prev];
      }
    }
    c = byteEnd << 3;
    while (c <= last) {
      const idx = c >>> 3, mask = 1 << (c & 7);
      if (!(bits[idx] & mask)) { bits[idx] |= mask; this.size++; }
      c++;
    }
  }
  has(cp) {
    if (cp < 0) return false;
    const idx = cp >>> 3;
    return idx < this.bits.length && (this.bits[idx] & (1 << (cp & 7))) !== 0;
  }
  delete(cp) {
    if (cp < 0) return false;
    const idx = cp >>> 3;
    if (idx >= this.bits.length) return false;
    const mask = 1 << (cp & 7);
    if (!(this.bits[idx] & mask)) return false;
    this.bits[idx] &= ~mask;
    this.size--;
    return true;
  }
  *[Symbol.iterator]() {
    const bits = this.bits;
    for (let b = 0; b < bits.length; b++) {
      const v = bits[b];
      if (!v) continue;
      const base = b << 3;
      for (let bit = 0; bit < 8; bit++) if (v & (1 << bit)) yield base + bit;
    }
  }
}

// Character coverage of TrueType/OpenType fonts embedded anywhere in the given bytes.
function fontCoverage(bytes) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  const len = buf.length;
  const fonts = [];
  const seenOffsets = new Set();
  // Every valid TrueType/OpenType font has a 'cmap' table record in slots 0..39 after its 00 01 00 00 or OTTO header.
  for (let pos = buf.indexOf(TAG_CMAP_BUF, 12); pos >= 0; pos = buf.indexOf(TAG_CMAP_BUF, pos + 4)) {
    for (let slot = 0; slot < 40; slot++) {
      const o = pos - 12 - slot * 16;
      if (o < 0) break;
      const isTtf = buf[o] === 0 && buf[o + 1] === 1 && buf[o + 2] === 0 && buf[o + 3] === 0;
      const isOtf = buf[o] === 0x4f && buf[o + 1] === 0x54 && buf[o + 2] === 0x54 && buf[o + 3] === 0x4f;
      if (!isTtf && !isOtf) continue;
      if (seenOffsets.has(o)) continue;
      const count = buf.readUInt16BE(o + 4);
      if (count < 5 || count > 40 || slot >= count || o + 12 + count * 16 > len) continue;
      seenOffsets.add(o);
      let cmap = -1, hasName = false, hasHead = false, hasHhea = false;
      for (let n = 0, at = o + 12; n < count; n++, at += 16) {
        const tag = buf.readUInt32BE(at);
        if (tag === TAG_CMAP) {
          const off = o + buf.readUInt32BE(at + 8);
          if (off < len) cmap = off;
        } else if (tag === TAG_NAME) {
          if (o + buf.readUInt32BE(at + 8) < len) hasName = true;
        } else if (tag === TAG_HEAD) {
          if (o + buf.readUInt32BE(at + 8) < len) hasHead = true;
        } else if (tag === TAG_HHEA) {
          if (o + buf.readUInt32BE(at + 8) < len) hasHhea = true;
        }
      }
      if (cmap < 0 || !hasName || !hasHead || !hasHhea || cmap + 4 > len) continue;
      try {
        const codepoints = new CodepointSet();
        const subtables = buf.readUInt16BE(cmap + 2);
        const seenTables = [];
        for (let n = 0; n < subtables; n++) {
          const table = cmap + buf.readUInt32BE(cmap + 8 + n * 8);
          if (seenTables.includes(table)) continue;
          seenTables.push(table);
          const format = buf.readUInt16BE(table);
          if (format === 12) {
            for (let g = 0, groups = buf.readUInt32BE(table + 12); g < groups; g++) {
              const first = buf.readUInt32BE(table + 16 + g * 12), last = buf.readUInt32BE(table + 20 + g * 12);
              if (last > 0x10ffff || last < first) throw new Error('Not a font');
              codepoints.addRange(first, last);
            }
          } else if (format === 4) {
            const segments = buf.readUInt16BE(table + 6) >>> 1;
            const firstBase = table + 16 + segments * 2;
            for (let s = 0; s < segments; s++) {
              const last = buf.readUInt16BE(table + 14 + s * 2), first = buf.readUInt16BE(firstBase + s * 2);
              if (first !== 0xffff) codepoints.addRange(first, last);
            }
          }
        }
        if (codepoints.size) fonts.push(codepoints);
      } catch { /* Not a font header. */ }
    }
  }
  return fonts;
}

module.exports = { lz4Block, readBundle, writeBundle, readSerialized, readTextAssets, replaceTextAssets, parseFontObject, patchFontBundle, fontCoverage };
