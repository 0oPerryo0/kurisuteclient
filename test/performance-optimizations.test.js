const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');

const { lz4Block, readBundle, writeBundle, fontCoverage } = require('../src/unity-bundle');
const { readTable, writeTable, storyTextIds, traditionalConverter, convertLanguageTable, patchUrl } = require('../src/game-language');
const { GameAssetCache } = require('../src/game-asset-cache');
const { PlayerStateMonitor } = require('../src/player-state-monitor');
const { attachPlayerWindowTitle } = require('../src/player-window-title');
const { gameClockScript } = require('../src/game-clock');
const { initialPlayerReply } = require('./fixtures/player-protobuf.cjs');

test('lz4Block handles RLE (offset=1), overlapping doubling, non-overlapping copies, and corrupt inputs', () => {
  // Literal "A" + match offset=1, len=40 (RLE fill)
  const rle = Buffer.from([0x1f, 0x41, 1, 0, 21]); // lit=1, match=15+4+21=40 => total 41
  assert.equal(lz4Block(rle, 41).toString('latin1'), 'A'.repeat(41));

  // Literal "ABCD" + match offset=4, len=36 (overlapping copyWithin doubling)
  const overlap = Buffer.from([0x4f, 0x41, 0x42, 0x43, 0x44, 4, 0, 17]); // lit=4, match=15+4+17=36 => total 40
  assert.equal(lz4Block(overlap, 40).toString('latin1'), 'ABCD'.repeat(10));

  // Literal 20 bytes + match offset=20, len=20 (non-overlapping copyWithin)
  const lit20 = Buffer.from('0123456789abcdefghij');
  const nonOverlap = Buffer.concat([Buffer.from([0xff, 5]), lit20, Buffer.from([20, 0, 1])]); // lit=20, match=20 => 40
  assert.equal(lz4Block(nonOverlap, 40).toString('latin1'), '0123456789abcdefghij'.repeat(2));

  // Truncated literal length extension throws Corrupt LZ4 block
  assert.throws(() => lz4Block(Buffer.from([0xf0]), 20), /Corrupt LZ4 block/);
  assert.throws(() => lz4Block(Buffer.from([0x10, 0x41, 1]), 5), /Corrupt LZ4 block/);
});

test('fontCoverage finds unaligned fonts with format 4 & 12 cmaps including non-BMP codepoints and ignores noise', () => {
  const makeFont = (format, ranges) => {
    const tags = ['head', 'hhea', 'name', 'cmap', 'post'];
    const cmapOff = 12 + tags.length * 16;
    let table;
    if (format === 12) {
      table = Buffer.alloc(16 + ranges.length * 12);
      table.writeUInt16BE(12, 0);
      table.writeUInt32BE(ranges.length, 12);
      ranges.forEach(([first, last], i) => {
        table.writeUInt32BE(first, 16 + i * 12);
        table.writeUInt32BE(last, 20 + i * 12);
      });
    } else {
      const segs = [...ranges, [0xffff, 0xffff]];
      table = Buffer.alloc(16 + segs.length * 4);
      table.writeUInt16BE(4, 0);
      table.writeUInt16BE(segs.length * 2, 6);
      segs.forEach(([first, last], i) => {
        table.writeUInt16BE(last, 14 + i * 2);
        table.writeUInt16BE(first, 16 + segs.length * 2 + i * 2);
      });
    }
    const cmapHdr = Buffer.alloc(20);
    cmapHdr.writeUInt16BE(2, 2); // Two duplicate subtables pointing to same offset
    cmapHdr.writeUInt32BE(20, 8);
    cmapHdr.writeUInt32BE(20, 16);
    const header = Buffer.alloc(cmapOff);
    header.writeUInt32BE(0x00010000, 0);
    header.writeUInt16BE(tags.length, 4);
    tags.forEach((tag, i) => {
      header.write(tag, 12 + i * 16, 'latin1');
      header.writeUInt32BE(cmapOff, 20 + i * 16);
    });
    return Buffer.concat([header, cmapHdr, table]);
  };
  const noise = Buffer.alloc(1024);
  noise.writeUInt32BE(0x00010000, 10);
  noise.writeUInt16BE(10, 14);
  noise.write('cmap', 500, 'latin1');

  const f1 = makeFont(12, [[0x4e00, 0x4e0f], [0x20000, 0x20002]]);
  const f2 = makeFont(4, [[0x65e5, 0x65e7]]);
  const [c1, c2] = fontCoverage(Buffer.concat([noise, Buffer.from('odd'), f1, Buffer.alloc(17), f2]));
  assert.equal(c1.size, 19);
  assert.equal(c1.has(0x4e00), true);
  assert.equal(c1.has(0x4e0f), true);
  assert.equal(c1.has(0x4e10), false);
  assert.equal(c1.has(0x20001), true);
  assert.equal([...c1].length, 19);
  assert.deepEqual([...c2], [0x65e5, 0x65e6, 0x65e7]);
  c2.delete(0x65e6);
  assert.deepEqual([...c2], [0x65e5, 0x65e7]);
});

test('convertLanguageTable batched path matches single-row conversion and handles NUL safely', () => {
  const fake = {
    toTaiwan: (t) => t.replace(/确认/g, '確認').replace(/说/g, '說'),
    toJapanese: (c) => ({ 說: '説' })[c] || c,
    toSimplified: (c) => ({ 說: '说' })[c] || c,
  };
  const coverage = new Set([...'確認説'].map((c) => c.codePointAt(0)));
  const rows = [
    ['n', 'n', 'n', 'n'], ['l', 'l', 'l', 'l'], ['ID', 'CN', 'JP', 'IsCommon'], ['s', 's', 's', 's'],
  ];
  for (let i = 0; i < 60; i++) {
    rows.push([`ID_${i}`, i % 2 === 0 ? '确认说' : `确认_${i}`, '確認', '']);
  }
  const bytes = writeTable({ count: rows.length, columns: 4, rows });
  const result = convertLanguageTable(bytes, new Set(['ID_0']), () => traditionalConverter(fake, coverage));
  const outRows = readTable(result.bytes).rows;
  assert.equal(result.converted, 59);
  assert.equal(outRows[4][1], '确认说', 'story row untouched');
  assert.equal(outRows[5][1], '確認_1');
  assert.equal(outRows[6][1], '確認説');
  assert.equal(outRows[6][3], '确认说', 'IsCommon stores original simplified text');

  // If a cell contains a literal NUL byte, batched join is skipped cleanly and result stays exact
  rows[5][1] = '确认\x00说';
  const withNul = convertLanguageTable(writeTable({ count: rows.length, columns: 4, rows }),
    new Set(), () => traditionalConverter(fake, coverage));
  assert.equal(readTable(withNul.bytes).rows[5][1], '確認\x00説');
});

test('storyTextIds skips non-story tables and drops IDs from corrupt story tables atomically', () => {
  const okStory = writeTable({
    count: 6, columns: 3,
    rows: [['', '', ''], ['', '', ''], ['ID', 'ScenarioText', 'ScenarioText'], ['s', 's', 's'],
      ['1', 'A;B', 'C|D'], ['2', '', 'E,F']],
  });
  const corruptStory = Buffer.concat([okStory, Buffer.from([0x7f, 0x7f])]);
  const nonStory = writeTable({
    count: 5, columns: 2,
    rows: [['', ''], ['', ''], ['ID', 'Name'], ['s', 's'], ['1', 'Item']],
  });
  const ids = storyTextIds(new Map([['NonStory', nonStory], ['Bad', corruptStory], ['Good', okStory]]));
  assert.deepEqual([...ids], ['A', 'B', 'C', 'D', 'E', 'F']);
});

test('attachPlayerWindowTitle avoids redundant setTitle calls and supports BaseWindow without webContents', () => {
  let setCalls = 0;
  const win = {
    destroyed: false, title: '',
    isDestroyed() { return this.destroyed; },
    setTitle(t) { setCalls++; this.title = t; },
  };
  const ctrl = attachPlayerWindowTitle(win, 'Game');
  assert.equal(setCalls, 1);
  ctrl.setPlayer({ nickname: 'A', level: 10, stamina: 50 });
  assert.equal(setCalls, 2);
  ctrl.setPlayer({ nickname: 'A', level: 10, stamina: 50 });
  assert.equal(setCalls, 2, 'identical title does not invoke setTitle again');
  ctrl.setPlayer({ nickname: 'A', level: 10, stamina: 49 });
  assert.equal(setCalls, 3);
});

test('PlayerStateMonitor probes with tiny script in steady state without re-injecting full script', async (t) => {
  const body = initialPlayerReply();
  const url = 'https://games.mofushippo.com/game/';
  const nativeFetch = () => {
    const res = new Response(body, { headers: { 'content-type': 'text/plain' } });
    Object.defineProperty(res, 'url', { value: url });
    return Promise.resolve(res);
  };
  const ctx = vm.createContext({ window: { fetch: nativeFetch }, location: { href: url }, URL,
    TextEncoder, TextDecoder, Uint8Array, Blob, DecompressionStream, atob, setTimeout, clearTimeout });
  const lengths = [];
  const frame = {
    url, processId: 1, routingId: 2,
    executeJavaScript(src) { lengths.push(src.length); return Promise.resolve(vm.runInContext(src, ctx)); },
  };
  const monitor = new PlayerStateMonitor(() => [frame], () => {}, { shareName: true });
  t.after(() => monitor.stop());
  await monitor.start();
  const afterStart = lengths.length;
  for (let i = 0; i < 10; i++) await monitor.scan();
  const steadyLengths = lengths.slice(afterStart);
  assert.equal(steadyLengths.length, 10, 'only 1 IPC call per scan tick');
  assert.ok(steadyLengths.every((n) => n < 300), 'steady-state probes stay tiny instead of re-sending 30KB observer');
});

test('gameClockScript updates an already-installed clock speed in a single execution without jumping', () => {
  let real = 1000;
  class Performance { now() { return real; } }
  const win = {};
  const ctx = { window: win, location: { origin: 'https://games.mofushippo.com' },
    performance: new Performance(), Performance };
  vm.runInNewContext(gameClockScript(2), ctx);
  real = 1100;
  assert.equal(ctx.performance.now(), 1200);
  vm.runInNewContext(gameClockScript(5), ctx);
  assert.equal(win.__cristeClock.speed(), 5);
  real = 1200;
  assert.equal(ctx.performance.now(), 1700);
});

test('serveBundle caches patched bundles in memory and on disk and invalidates on etag change or clearGameCache', async (t) => {
  const userDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'criste-patch-cache-'));
  let clearAll;
  t.after(async () => {
    await clearAll?.();
    await fs.promises.rm(userDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const mainPath = path.join(__dirname, '..', 'src', 'main.js');
  const localRequire = createRequire(mainPath);

  const gameConfig = Buffer.alloc(28);
  [3, 2, 10001, 2, 0, 0, 1].forEach((v, i) => gameConfig.writeUInt32LE(v, i * 4));
  const sceneNode = Buffer.concat([Buffer.alloc(12), gameConfig, Buffer.alloc(8)]);
  const sceneBundle = writeBundle({
    prefix: Buffer.alloc(0),
    header: Buffer.concat([
      Buffer.from('UnityFS\0', 'latin1'),
      Buffer.from([0, 0, 0, 8]),
      Buffer.from('5.x.x\0' + '2022.3.34f1c1\0', 'latin1'),
    ]),
    version: 8, flags: 0x240, hash: Buffer.alloc(16, 1),
    nodes: [{ name: 'BuildPlayer-Home', flags: 4, bytes: sceneNode }],
  });

  let etag = '"v1"';
  let bodyReads = 0;
  let fetches = 0;
  const url = 'https://crystal-test1.oss-cn-beijing.aliyuncs.com/resouce-dev-aws/defaultpackage_assets_localresources_scene.bundle';
  const mockAssetCache = {
    async fetch() {
      fetches++;
      const res = new Response(sceneBundle, { headers: { etag, 'content-type': 'application/octet-stream' } });
      const origArr = res.arrayBuffer.bind(res);
      res.arrayBuffer = () => { bodyReads++; return origArr(); };
      return res;
    },
    async clear() {},
  };

  const electron = {
    app: { commandLine: { appendSwitch() {} }, whenReady: () => ({ then() {} }), on() {},
      getPath: () => userDir, getVersion: () => '0.0.10' },
    net: { async fetch() { return { ok: false, status: 404 }; } },
    shell: { showItemInFolder() {}, async openPath() { return ''; }, async openExternal() {} },
    Menu: { buildFromTemplate() { return { popup() {} }; } },
    protocol: { registerSchemesAsPrivileged() {} },
    dialog: { async showMessageBox() { return { response: 1 }; } },
  };
  const context = vm.createContext({
    __dirname: path.dirname(mainPath), console, setTimeout, clearTimeout, setInterval, clearInterval,
    process: { env: {} }, Buffer, Response, Request, URL, module: { exports: {} },
    require(id) { return id === 'electron' ? electron : localRequire(id); },
  });
  vm.runInContext(fs.readFileSync(mainPath, 'utf8') + `
    globalThis.harness = {
      setup(cache) { settings = { ...defaults, gameLanguage: 'zh' }; assetCache = cache; },
      serve: serveBundle,
      clearMem: () => patchedBundles.clear(),
      clearAll: clearPatchedBundles,
      flushWrites: () => Promise.all([...patchedBundleWrites]),
      memSize: () => patchedBundles.size,
    };
  `, context, { filename: mainPath });

  const h = context.harness;
  clearAll = h.clearAll;
  h.setup(mockAssetCache);

  // 1st request: cache miss -> reads original, patches, caches in memory & disk
  const r1 = Buffer.from(await (await h.serve(new Request(patchUrl(url)))).arrayBuffer());
  assert.equal(bodyReads, 1);
  assert.equal(readBundle(r1).nodes[0].bytes.readUInt32LE(24), 0, 'patched to zh (0)');
  // Wait for async disk write to settle deterministically
  await h.flushWrites();

  // 2nd request after disk write finishes: streamed from disk with 0 RAM retention!
  assert.equal(h.memSize(), 0, 'in-memory copy evicted once persisted to disk');
  const r2 = Buffer.from(await (await h.serve(new Request(patchUrl(url)))).arrayBuffer());
  assert.equal(bodyReads, 1);
  assert.deepEqual(r2, r1);
  assert.equal(h.memSize(), 0, 'disk-cached bundle streamed without pinning in RAM');

  // 3rd request: still served from disk stream with 0 RAM retention
  h.clearMem();
  const r3 = Buffer.from(await (await h.serve(new Request(patchUrl(url)))).arrayBuffer());
  assert.equal(bodyReads, 1, 'disk cache served without reading original bundle');
  assert.deepEqual(r3, r1);
  assert.equal(h.memSize(), 0, 'disk hits never reload multi-MB buffers into patchedBundles Map');

  // 4th request with new etag: cache invalidated -> reads original & re-patches
  etag = '"v2"';
  const r4 = Buffer.from(await (await h.serve(new Request(patchUrl(url)))).arrayBuffer());
  assert.equal(bodyReads, 2);
  assert.deepEqual(r4, r1);

  // clearAll clears both memory and disk caches
  await h.clearAll();
  assert.equal(h.memSize(), 0);
  await h.serve(new Request(patchUrl(url)));
  assert.equal(bodyReads, 3);
  assert.equal(fetches, 5);
});

test('R18 tw table cache hit skips font.bundle I/O, evicts opencc-js after cold patch, and syncLanguageInterceptor unhooks ja', async (t) => {
  const userDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'criste-tw-mem-'));
  let clearAll;
  t.after(async () => {
    await clearAll?.();
    await fs.promises.rm(userDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const mainPath = path.join(__dirname, '..', 'src', 'main.js');
  const localRequire = createRequire(mainPath);

  const langTable = writeTable({
    count: 5, columns: 6,
    rows: [
      ['索引', '', '中文', '', '', '是否重复'], ['', '', '', '日语', '', ''],
      ['ID', '', 'CN', 'JP', 'EN', 'IsCommon'], ['string', '', 'string', 'string', '', 'string'],
      ['Confirm', '', '确认', '確認', '', ''],
    ],
  });
  const pad = (n) => Buffer.alloc((4 - (n % 4)) % 4);
  const nameBytes = Buffer.from('Language', 'utf8');
  const head = Buffer.alloc(4); head.writeInt32LE(nameBytes.length, 0);
  const lenBuf = Buffer.alloc(4); lenBuf.writeInt32LE(langTable.length, 0);
  const body = Buffer.concat([head, nameBytes, pad(nameBytes.length), lenBuf, langTable, pad(langTable.length)]);
  const type = Buffer.alloc(23); type.writeInt32LE(49, 0); type.writeInt16LE(-1, 5);
  const counts = Buffer.alloc(9); counts.writeInt32LE(20, 0); counts.writeInt32LE(1, 5);
  const objCount = Buffer.alloc(4); objCount.writeInt32LE(1, 0);
  let meta = Buffer.concat([Buffer.from('2022.3.34f1c1\0', 'latin1'), counts, type, objCount]);
  meta = Buffer.concat([meta, pad(48 + meta.length)]);
  const entry = Buffer.alloc(24); entry.writeBigInt64LE(1n, 0); entry.writeBigInt64LE(0n, 8); entry.writeUInt32LE(body.length, 16);
  const metadata = Buffer.concat([meta, entry, Buffer.alloc(13)]);
  const dataOffset = Math.ceil((48 + metadata.length) / 16) * 16;
  const serializedFile = Buffer.concat([
    (() => {
      const h = Buffer.alloc(48);
      h.writeUInt32BE(22, 8); h.writeUInt32BE(metadata.length, 20);
      h.writeBigInt64BE(BigInt(dataOffset + body.length), 24); h.writeBigInt64BE(BigInt(dataOffset), 32);
      return h;
    })(),
    metadata, Buffer.alloc(dataOffset - 48 - metadata.length), body,
  ]);
  const tableBundle = writeBundle({
    prefix: Buffer.alloc(0),
    header: Buffer.concat([Buffer.from('UnityFS\0', 'latin1'), Buffer.from([0, 0, 0, 8]), Buffer.from('5.x.x\0' + '2022.3.34f1c1\0', 'latin1')]),
    version: 8, flags: 0x240, hash: Buffer.alloc(16, 3),
    nodes: [{ name: 'CAB-tables', flags: 4, bytes: serializedFile }],
  });
  const emptyFontBundle = writeBundle({
    prefix: Buffer.alloc(0),
    header: Buffer.concat([Buffer.from('UnityFS\0', 'latin1'), Buffer.from([0, 0, 0, 8]), Buffer.from('5.x.x\0' + '2022.3.34f1c1\0', 'latin1')]),
    version: 8, flags: 0x240, hash: Buffer.alloc(16, 4),
    nodes: [{ name: 'CAB-font', flags: 4, bytes: Buffer.alloc(64) }],
  });

  const tableHash = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const fontHash = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const tableUrl = `https://d1yl2keu90rg3.cloudfront.net/r18/resources/${tableHash}.bundle`;
  const fontUrl = `https://d1yl2keu90rg3.cloudfront.net/r18/resources/${fontHash}.bundle`;
  let fontFetches = 0;
  const mockCache = {
    async fetch(u) {
      if (u === fontUrl) { fontFetches++; return new Response(emptyFontBundle, { headers: { etag: '"f1"' } }); }
      return new Response(tableBundle, { headers: { etag: '"t1"' } });
    },
    async clear() {},
  };
  const beforeRequestCalls = [];
  const mockSession = { webRequest: { onBeforeRequest(...args) { beforeRequestCalls.push(args); } } };
  const electron = {
    app: { commandLine: { appendSwitch() {} }, whenReady: () => ({ then() {} }), on() {},
      getPath: () => userDir, getVersion: () => '0.0.10' },
    net: { async fetch() { return { ok: false, status: 404 }; } },
    shell: { showItemInFolder() {}, async openPath() { return ''; }, async openExternal() {} },
    Menu: { buildFromTemplate() { return { popup() {} }; } },
    protocol: { registerSchemesAsPrivileged() {} },
    dialog: { async showMessageBox() { return { response: 1 }; } },
  };
  const context = vm.createContext({
    __dirname: path.dirname(mainPath), console, setTimeout, clearTimeout, setInterval, clearInterval,
    process: { env: {} }, Buffer, Response, Request, URL, module: { exports: {} },
    require: Object.assign((id) => (id === 'electron' ? electron : localRequire(id)), {
      resolve: localRequire.resolve,
      cache: localRequire.cache,
    }),
  });
  vm.runInContext(fs.readFileSync(mainPath, 'utf8') + `
    globalThis.harness = {
      setup(cache, sess) {
        settings = { ...defaults, gameLanguage: 'tw' };
        assetCache = cache;
        gameSession = sess;
        bundleCatalog.add(new Map([
          ['defaultpackage_assets_localresources_table.bundle', '${tableHash}'],
          ['defaultpackage_assets_localresources_font.bundle', '${fontHash}'],
        ]));
      },
      serve: serveBundle,
      clearAll: clearPatchedBundles,
      flushWrites: () => Promise.all([...patchedBundleWrites]),
      setLang(lang) { settings.gameLanguage = lang; syncLanguageInterceptor(); },
      clearFonts() { gameFonts = null; },
    };
  `, context, { filename: mainPath });

  const h = context.harness;
  clearAll = h.clearAll;
  h.setup(mockCache, mockSession);

  // Cold tw request loads font.bundle and opencc-js, then evicts opencc-js from require.cache
  await (await h.serve(new Request(patchUrl(tableUrl)))).arrayBuffer();
  assert.equal(fontFetches, 1);
  assert.equal(localRequire.resolve('opencc-js') in localRequire.cache, false, 'opencc-js evicted from require.cache after patch');

  await h.flushWrites();
  h.clearFonts();

  // Warm tw request: R18 hash fontKey hits disk cache with ZERO font.bundle fetches!
  await (await h.serve(new Request(patchUrl(tableUrl)))).arrayBuffer();
  assert.equal(fontFetches, 1, 'R18 warm tw table hit does not fetch font.bundle at all');

  // Conditional webRequest hook: ja unregisters onBeforeRequest(null), tw registers filter
  h.setLang('ja');
  assert.deepEqual(beforeRequestCalls.at(-1), [null]);
  h.setLang('tw');
  assert.equal(beforeRequestCalls.at(-1).length, 2);
});

test('serveBundle patches table.bundle with JP fallback in zh mode without fetching font.bundle', async (t) => {
  const { readTextAssets } = require('../src/unity-bundle');
  const userDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'criste-zh-table-'));
  let clearAll;
  t.after(async () => {
    await clearAll?.();
    await fs.promises.rm(userDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const mainPath = path.join(__dirname, '..', 'src', 'main.js');
  const localRequire = createRequire(mainPath);

  const langTable = writeTable({
    count: 6, columns: 6,
    rows: [
      ['索引', '', '中文', '', '', '是否重复'],
      ['', '', '', '日语', '', ''],
      ['ID', '', 'CN', 'JP', 'EN', 'IsCommon'],
      ['string', '', 'string', 'string', '', 'string'],
      ['Skill_10203111_Name', '腐食', '', '腐食', '', ''],
      ['Skill_10261111_Name', '', '猛爪击', '猛爪撃', '', ''],
    ],
  });
  // Minimal Format-22 serialized TextAsset container holding Language
  const pad = (n) => Buffer.alloc((4 - (n % 4)) % 4);
  const nameBytes = Buffer.from('Language', 'utf8');
  const head = Buffer.alloc(4); head.writeInt32LE(nameBytes.length, 0);
  const lenBuf = Buffer.alloc(4); lenBuf.writeInt32LE(langTable.length, 0);
  const body = Buffer.concat([head, nameBytes, pad(nameBytes.length), lenBuf, langTable, pad(langTable.length)]);
  const type = Buffer.alloc(23); type.writeInt32LE(49, 0); type.writeInt16LE(-1, 5);
  const counts = Buffer.alloc(9); counts.writeInt32LE(20, 0); counts.writeInt32LE(1, 5);
  const objCount = Buffer.alloc(4); objCount.writeInt32LE(1, 0);
  let meta = Buffer.concat([Buffer.from('2022.3.34f1c1\0', 'latin1'), counts, type, objCount]);
  meta = Buffer.concat([meta, pad(48 + meta.length)]);
  const entry = Buffer.alloc(24); entry.writeBigInt64LE(1n, 0); entry.writeBigInt64LE(0n, 8); entry.writeUInt32LE(body.length, 16);
  const metadata = Buffer.concat([meta, entry, Buffer.alloc(13)]);
  const dataOffset = Math.ceil((48 + metadata.length) / 16) * 16;
  const serializedFile = Buffer.concat([
    (() => {
      const h = Buffer.alloc(48);
      h.writeUInt32BE(22, 8); h.writeUInt32BE(metadata.length, 20);
      h.writeBigInt64BE(BigInt(dataOffset + body.length), 24); h.writeBigInt64BE(BigInt(dataOffset), 32);
      return h;
    })(),
    metadata, Buffer.alloc(dataOffset - 48 - metadata.length), body,
  ]);
  const tableBundle = writeBundle({
    prefix: Buffer.alloc(0),
    header: Buffer.concat([Buffer.from('UnityFS\0', 'latin1'), Buffer.from([0, 0, 0, 8]), Buffer.from('5.x.x\0' + '2022.3.34f1c1\0', 'latin1')]),
    version: 8, flags: 0x240, hash: Buffer.alloc(16, 2),
    nodes: [{ name: 'CAB-tables', flags: 4, bytes: serializedFile }],
  });

  const requestedUrls = [];
  const tableUrl = 'https://crystal-test1.oss-cn-beijing.aliyuncs.com/resouce-dev-aws/defaultpackage_assets_localresources_table.bundle';
  const mockAssetCache = {
    async fetch(u) {
      requestedUrls.push(u);
      return new Response(tableBundle, { headers: { etag: '"t1"', 'content-type': 'application/octet-stream' } });
    },
    async clear() {},
  };
  const electron = {
    app: { commandLine: { appendSwitch() {} }, whenReady: () => ({ then() {} }), on() {},
      getPath: () => userDir, getVersion: () => '0.0.10' },
    net: { async fetch() { return { ok: false, status: 404 }; } },
    shell: { showItemInFolder() {}, async openPath() { return ''; }, async openExternal() {} },
    Menu: { buildFromTemplate() { return { popup() {} }; } },
    protocol: { registerSchemesAsPrivileged() {} },
    dialog: { async showMessageBox() { return { response: 1 }; } },
  };
  const context = vm.createContext({
    __dirname: path.dirname(mainPath), console, setTimeout, clearTimeout, setInterval, clearInterval,
    process: { env: {} }, Buffer, Response, Request, URL, module: { exports: {} },
    require(id) {
      if (id === 'electron') return electron;
      if (id === 'opencc-js') throw new Error('zh mode must not load opencc-js');
      return localRequire(id);
    },
  });
  vm.runInContext(fs.readFileSync(mainPath, 'utf8') + `
    globalThis.harness = {
      setup(cache) { settings = { ...defaults, gameLanguage: 'zh' }; assetCache = cache; },
      serve: serveBundle,
      clearAll: clearPatchedBundles,
    };
  `, context, { filename: mainPath });

  clearAll = context.harness.clearAll;
  context.harness.setup(mockAssetCache);
  const out = Buffer.from(await (await context.harness.serve(new Request(patchUrl(tableUrl)))).arrayBuffer());
  assert.deepEqual(requestedUrls, [tableUrl], 'zh table patch never fetches font.bundle');
  const rows = readTable(readTextAssets(readBundle(out).nodes[0].bytes).get('Language')).rows;
  assert.equal(rows[4][2], '腐食', 'missing CN filled from JP');
  assert.equal(rows[5][2], '猛爪击', 'existing CN kept in Simplified');
});

test('createWindow uses BaseWindow without a shell renderer and resolves frames once per load event', (t) => {
  const { EventEmitter } = require('node:events');
  const mainPath = path.join(__dirname, '..', 'src', 'main.js');
  const localRequire = createRequire(mainPath);
  const created = { base: [], browser: [], views: [], loaded: [], fromIdCalls: 0, executed: [] };
  const timers = [];
  const trackedTimeout = (fn, ms) => { const id = setTimeout(fn, ms); timers.push(id); return id; };
  t.after(() => timers.forEach(clearTimeout));

  class MockBaseWindow extends EventEmitter {
    constructor(options) {
      super();
      this.options = options;
      this.shown = false;
      this.title = options.title || '';
      this.alwaysOnTop = false;
      this.minSize = null;
      this.children = [];
      this.contentView = { addChildView: (view) => this.children.push(view) };
      created.base.push(this);
    }
    isDestroyed() { return false; }
    isMinimized() { return false; }
    isMaximized() { return false; }
    isFullScreen() { return false; }
    getSize() { return [1116, 859]; }
    getContentSize() { return [1100, 820]; }
    setMinimumSize(w, h) { this.minSize = [w, h]; }
    setAlwaysOnTop(v) { this.alwaysOnTop = v; }
    setTitle(t) { this.title = t; }
    show() { this.shown = true; this.emit('show'); }
  }
  class MockBrowserWindow {
    constructor() { created.browser.push(this); }
    static getAllWindows() { return []; }
  }
  class MockWebContentsView {
    constructor(options) {
      this.options = options;
      this.bounds = { x: 0, y: 0, width: 0, height: 0 };
      const wc = new EventEmitter();
      wc.isDestroyed = () => false;
      wc.setWindowOpenHandler = () => {};
      wc.setAudioMuted = (v) => { this.muted = v; };
      wc.setZoomFactor = (v) => { this.zoom = v; };
      wc.getURL = () => 'https://games.dmm.co.jp/detail/charsapple_x_879635';
      wc.loadURL = async (url) => { created.loaded.push(url); };
      this.webContents = wc;
      created.views.push(this);
    }
    setBounds(b) { this.bounds = { ...b }; }
    getBounds() { return this.bounds; }
  }
  const fakeFrame = {
    url: 'https://games.mofushippo.com/CryWebAws/',
    executeJavaScript: async (src) => { created.executed.push(src); },
  };
  const electron = {
    app: { commandLine: { appendSwitch() {} }, whenReady: () => ({ then() {} }), on() {},
      getPath: () => os.tmpdir(), getVersion: () => '0.0.10' },
    BaseWindow: MockBaseWindow,
    BrowserWindow: MockBrowserWindow,
    WebContentsView: MockWebContentsView,
    webFrameMain: { fromId() { created.fromIdCalls++; return fakeFrame; } },
    net: { async fetch() { return { ok: false, status: 404 }; } },
    shell: { showItemInFolder() {}, async openPath() { return ''; }, async openExternal() {} },
    Menu: { buildFromTemplate() { return { popup() {} }; } },
    protocol: { registerSchemesAsPrivileged() {} },
    dialog: { async showMessageBox() { return { response: 1 }; } },
  };
  const context = vm.createContext({
    __dirname: path.dirname(mainPath), console, setTimeout: trackedTimeout, clearTimeout, setInterval, clearInterval,
    process: { env: {} }, Buffer, Response, Request, URL, module: { exports: {} },
    require(id) { return id === 'electron' ? electron : localRequire(id); },
  });
  vm.runInContext(fs.readFileSync(mainPath, 'utf8') + `
    globalThis.startWindow = () => { settings = { ...defaults, fps: 60, speed: 2 }; createWindow(); };
  `, context, { filename: mainPath });

  context.startWindow();
  assert.equal(created.base.length, 1, 'uses BaseWindow instead of BrowserWindow');
  assert.equal(created.browser.length, 0, 'never spawns a hidden shell BrowserWindow renderer');
  assert.equal(created.base[0].shown, true, 'shows window immediately without waiting for index.html');
  assert.equal(created.base[0].children.length, 1);
  assert.deepEqual(created.views[0].bounds, { x: 0, y: 0, width: 1100, height: 820 });
  assert.deepEqual(created.base[0].minSize, [1136 + 16, 640 + 39]);
  assert.equal(created.loaded[0], 'https://games.dmm.co.jp/detail/charsapple_x_879635');

  created.views[0].webContents.emit('did-frame-finish-load', {}, false, 1, 2);
  assert.equal(created.fromIdCalls, 1, 'webFrameMain.fromId looked up only once per did-frame-finish-load');
  assert.equal(created.executed.length, 2, 'applies FPS cap and game clock in single IPC calls');
});

