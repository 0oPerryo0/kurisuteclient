const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { EventEmitter } = require('node:events');

const { lz4Block, readBundle, writeBundle, fontCoverage } = require('../src/unity-bundle');
const { readTable, writeTable, storyTextIds, traditionalConverter, convertLanguageTable, patchUrl } = require('../src/game-language');
const { GameAssetCache } = require('../src/game-asset-cache');
const { PlayerStateMonitor } = require('../src/player-state-monitor');
const { attachPlayerWindowTitle } = require('../src/player-window-title');
const { inspectAsset, inspectDecodedAsset, decodedBytes } = require('../src/asset-analysis');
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

test('attachPlayerWindowTitle avoids redundant setTitle calls when formatted title is unchanged', () => {
  let setCalls = 0;
  const win = {
    webContents: new EventEmitter(), destroyed: false, title: '',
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

test('inspectAsset and inspectDecodedAsset match case-insensitively with exact offsets', async () => {
  const raw = Buffer.from('prefix_SetTimeScale_mid_GLOBAL-METADATA_end_UnityEngine.Time');
  const direct = await inspectAsset(raw, 'game.data');
  const decoded = await decodedBytes(raw, 'game.data');
  const reused = inspectDecodedAsset(decoded, raw);
  assert.deepEqual(reused, direct);
  assert.deepEqual(direct.hits.map((h) => [h.term, h.offset]), [
    ['timescale', raw.indexOf('TimeScale')],
    ['settimescale', raw.indexOf('SetTimeScale')],
    ['global-metadata', raw.indexOf('GLOBAL-METADATA')],
    ['unityengine.time', raw.indexOf('UnityEngine.Time')],
  ]);
});

test('serveBundle caches patched bundles in memory and on disk and invalidates on etag change or clearGameCache', async (t) => {
  const userDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'criste-patch-cache-'));
  t.after(() => fs.promises.rm(userDir, { recursive: true, force: true }));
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
      memSize: () => patchedBundles.size,
    };
  `, context, { filename: mainPath });

  const h = context.harness;
  h.setup(mockAssetCache);

  // 1st request: cache miss -> reads original, patches, caches in memory & disk
  const r1 = Buffer.from(await (await h.serve(new Request(patchUrl(url)))).arrayBuffer());
  assert.equal(bodyReads, 1);
  assert.equal(readBundle(r1).nodes[0].bytes.readUInt32LE(24), 0, 'patched to zh (0)');
  // Wait briefly for async disk write
  await new Promise((resolve) => setTimeout(resolve, 100));

  // 2nd request: memory hit -> does not read original body
  const r2 = Buffer.from(await (await h.serve(new Request(patchUrl(url)))).arrayBuffer());
  assert.equal(bodyReads, 1);
  assert.deepEqual(r2, r1);

  // 3rd request after clearing memory cache (simulates app restart): disk hit!
  h.clearMem();
  assert.equal(h.memSize(), 0);
  const r3 = Buffer.from(await (await h.serve(new Request(patchUrl(url)))).arrayBuffer());
  assert.equal(bodyReads, 1, 'disk cache served without reading original bundle');
  assert.deepEqual(r3, r1);
  assert.equal(h.memSize(), 1);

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
