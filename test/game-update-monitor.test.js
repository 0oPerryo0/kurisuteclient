const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  isDiscordWebhookUrl,
  parseState,
  diffSnapshots,
  buildDiscordPayload,
  formatStateIssueBody,
  formatUpdateComment,
  fetchVersion,
  sendDiscordWebhook,
} = require('../scripts/game-update-monitor');

test('validates Discord webhook URLs strictly and rejects non-Discord or credentialed URLs', () => {
  assert.equal(isDiscordWebhookUrl('https://discord.com/api/webhooks/123456789/abc_DEF-123'), true);
  assert.equal(isDiscordWebhookUrl('https://discordapp.com/api/v10/webhooks/123/token_9'), true);
  assert.equal(isDiscordWebhookUrl('https://canary.discord.com/api/webhooks/123/token'), true);
  assert.equal(isDiscordWebhookUrl('http://discord.com/api/webhooks/123/token'), false);
  assert.equal(isDiscordWebhookUrl('https://example.com/api/webhooks/123/token'), false);
  assert.equal(isDiscordWebhookUrl('https://user:pass@discord.com/api/webhooks/123/token'), false);
  assert.equal(isDiscordWebhookUrl(''), false);
});

test('round-trips monitor state through tracking issue markdown', () => {
  const state = {
    version: '2026-12-21-021828',
    bundleCount: 1131,
    bundles: {
      scene: 'a08c6ab231687c3f23fed8ae84df87f5',
      table: '3af1bd1689a4a09fc4d3ced32ce0f513',
      font: '59529d4aa80ee102b80547002fc9890c',
    },
    checkedAt: '2026-12-22T00:00:00.000Z',
  };
  const report = {
    ok: true,
    hasMissingGlyphs: false,
    scene: { ok: true, patchedZh: 1, patchedTw: 1 },
    font: { ok: true, fontCount: 8, patchedFonts: ['IBMPlexSansJP-Bold'], fallbacksUsed: ['Tiejili SC'] },
    tableZh: { ok: true, fallback: 424 },
    tableTw: { ok: true, converted: 1200, fallback: 424 },
    glyphs: { missingCn: 0, missingTw: 0, missingCnSample: '', missingTwSample: '' },
  };
  const body = formatStateIssueBody(state, report);
  assert.deepEqual(parseState(body), state);
  assert.equal(parseState('not json'), null);
  assert.equal(parseState(''), null);
});

test('detects version and bundle hash changes accurately', () => {
  const prev = {
    version: '2026-12-21-021828',
    bundleCount: 1131,
    bundles: { scene: 'aaa', table: 'bbb', font: 'ccc' },
  };
  assert.equal(diffSnapshots(null, prev).isInitial, true);
  assert.equal(diffSnapshots(prev, prev).updated, false);

  const nextVersionOnly = { ...prev, version: '2026-12-22-010000' };
  const d1 = diffSnapshots(prev, nextVersionOnly);
  assert.equal(d1.updated, true);
  assert.equal(d1.versionChanged, true);
  assert.deepEqual(d1.changedBundles, []);

  const nextFont = { ...nextVersionOnly, bundles: { scene: 'aaa', table: 'bbb', font: 'ddd' } };
  const d2 = diffSnapshots(prev, nextFont);
  assert.equal(d2.updated, true);
  assert.deepEqual(d2.changedBundles, ['font']);
});

test('builds Discord embeds reflecting healthy updates, missing glyphs, and patch failures', () => {
  const prev = { version: '2026-12-21-021828', bundleCount: 1131, bundles: { scene: 'aaaa1111', table: 'bbbb2222', font: 'cccc3333' } };
  const curr = { version: '2026-12-25-000000', bundleCount: 1135, bundles: { scene: 'aaaa1111', table: 'bbbb9999', font: 'cccc3333' }, checkedAt: '2026-12-25T00:05:00.000Z' };
  const diff = diffSnapshots(prev, curr);

  const healthy = buildDiscordPayload({
    diff, current: curr, previous: prev,
    report: {
      ok: true, hasMissingGlyphs: false,
      scene: { ok: true, patchedZh: 1 },
      font: { ok: true, fontCount: 8, patchedFonts: ['IBMPlexSansJP-Bold'], fallbacksUsed: ['Tiejili SC'] },
      tableZh: { ok: true, fallback: 400 },
      tableTw: { ok: true, converted: 1000, fallback: 400 },
      glyphs: { missingCn: 0, missingTw: 0, missingCnSample: '', missingTwSample: '' },
    },
    runUrl: 'https://github.com/0oPerryo0/kurisuteclient/actions/runs/1',
  });
  assert.equal(healthy.embeds[0].color, 0x2ecc71);
  assert.match(healthy.embeds[0].title, /Game Update: 2026-12-25-000000/);

  const broken = buildDiscordPayload({
    diff, current: curr, previous: prev,
    report: {
      ok: false, hasMissingGlyphs: false,
      scene: { ok: true, patchedZh: 1 },
      font: { ok: false, error: 'Compatible Simplified Chinese font fallback layout not found' },
      tableZh: { ok: true, fallback: 400 },
      tableTw: { ok: true, converted: 1000, fallback: 400 },
      glyphs: null,
    },
  });
  assert.equal(broken.embeds[0].color, 0xe74c3c);
  assert.match(broken.embeds[0].title, /Patch Failed/);

  const comment = formatUpdateComment({
    diff, current: curr, previous: prev, report: { ok: false, hasMissingGlyphs: false, scene: { ok: true, patchedZh: 1 }, font: { ok: false, error: 'boom' }, tableZh: { ok: true, fallback: 0 }, tableTw: { ok: true, converted: 0, fallback: 0 }, glyphs: null },
  });
  assert.match(comment, /Patch check FAILED/);
  assert.match(comment, /`table`/);
});

test('fetchVersion and sendDiscordWebhook handle valid and failing HTTP responses cleanly', async () => {
  const version = await fetchVersion(async () => new Response('2026-12-21-021828\n', { status: 200 }));
  assert.equal(version, '2026-12-21-021828');
  await assert.rejects(() => fetchVersion(async () => new Response('nope', { status: 503 })), /HTTP 503/);
  await assert.rejects(() => fetchVersion(async () => new Response('bad version!', { status: 200 })), /Unexpected package version/);

  let posted = null;
  await sendDiscordWebhook(async (url, init) => {
    posted = { url, body: JSON.parse(init.body) };
    return new Response(null, { status: 204 });
  }, 'https://discord.com/api/webhooks/123456/secret_token', { embeds: [{ title: 'ok' }] });
  assert.equal(posted.body.embeds[0].title, 'ok');

  await assert.rejects(
    () => sendDiscordWebhook(async () => new Response('bad', { status: 400 }), 'https://discord.com/api/webhooks/123456/secret_token', {}),
    (err) => /HTTP 400/.test(err.message) && !err.message.includes('secret_token'),
  );
});

test('ignores Unicode variation selectors and zero-width format characters without skipping real CJK glyphs', () => {
  const { isIgnorableGlyphCodepoint } = require('../scripts/game-update-monitor');
  for (const cp of [0xfe00, 0xfe0e, 0xfe0f, 0xe0100, 0xe01ef, 0xfeff, 0x200b, 0x200d, 0x2060]) {
    assert.equal(isIgnorableGlyphCodepoint(cp), true, `U+${cp.toString(16).toUpperCase()} should be ignored`);
  }
  for (const ch of ['中', '文', '龍', '雪', 'の', 'ア', '！', '𠀀']) {
    assert.equal(isIgnorableGlyphCodepoint(ch.codePointAt(0)), false, `${ch} must still be checked`);
  }
});

test('pings configured Discord user ID only on patch failures or missing glyphs', () => {
  const { isDiscordUserId } = require('../scripts/game-update-monitor');
  const dummyUserId = '123456789012345678';
  assert.equal(isDiscordUserId(dummyUserId), true);
  assert.equal(isDiscordUserId('@everyone'), false);
  assert.equal(isDiscordUserId('12345'), false);

  const prev = { version: '2026-12-24-015859', bundleCount: 1205, bundles: { scene: 'aaaa1111', table: 'bbbb2222', font: 'cccc3333' } };
  const curr = { version: '2026-12-25-161201', bundleCount: 1205, bundles: { scene: 'aaaa1111', table: 'bbbb9999', font: 'cccc3333' } };
  const diff = diffSnapshots(prev, curr);
  const baseReport = {
    ok: true, hasMissingGlyphs: false,
    scene: { ok: true, patchedZh: 1 },
    font: { ok: true, fontCount: 8, patchedFonts: ['IBMPlexSansJP-Bold'], fallbacksUsed: ['Tiejili SC'] },
    tableZh: { ok: true, fallback: 400 },
    tableTw: { ok: true, converted: 1000, fallback: 400 },
    glyphs: { missingCn: 0, missingTw: 0, missingCnSample: '', missingTwSample: '' },
  };

  const healthy = buildDiscordPayload({ diff, current: curr, previous: prev, report: baseReport, mentionUserId: dummyUserId });
  assert.equal(healthy.content, undefined, 'healthy updates must not ping');
  assert.equal(healthy.allowed_mentions, undefined);

  const missingGlyphs = buildDiscordPayload({
    diff, current: curr, previous: prev,
    report: { ...baseReport, hasMissingGlyphs: true, glyphs: { missingCn: 1, missingTw: 0, missingCnSample: '龍', missingTwSample: '' } },
    mentionUserId: dummyUserId,
  });
  assert.equal(missingGlyphs.content, `<@${dummyUserId}>`);
  assert.deepEqual(missingGlyphs.allowed_mentions, { users: [dummyUserId] });

  const broken = buildDiscordPayload({
    diff, current: curr, previous: prev,
    report: { ...baseReport, ok: false, font: { ok: false, error: 'boom' } },
    mentionUserId: dummyUserId,
  });
  assert.equal(broken.content, `<@${dummyUserId}>`);
  assert.deepEqual(broken.allowed_mentions, { users: [dummyUserId] });

  const invalidId = buildDiscordPayload({
    diff, current: curr, previous: prev,
    report: { ...baseReport, ok: false, font: { ok: false, error: 'boom' } },
    mentionUserId: '@everyone',
  });
  assert.equal(invalidId.content, undefined);
});
