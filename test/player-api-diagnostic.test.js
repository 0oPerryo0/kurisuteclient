const { test } = require('node:test');
const assert = require('node:assert/strict');
const { summarizePlayerJson, isGameUrl, isGameFrameUrl } = require('../src/player-api-diagnostic');

test('player API summary keeps candidate numbers but omits names, IDs and secrets', () => {
  const summary = summarizePlayerJson(JSON.stringify({
    data: { player: { nickname: 'PRIVATE_NAME', playerId: 'PRIVATE_ID', level: 42,
      stamina: { current: 120, max: 160 }, token: 'PRIVATE_TOKEN',
      session: { level: 999 }, email: 'PRIVATE_EMAIL' }, inventory: [{ level: 2 }, { level: 3 }] },
  }));
  assert.equal(summary.format, 'json');
  const output = JSON.stringify(summary);
  assert.equal(/PRIVATE_|token|session|playerId|email/.test(output), false);
  assert.deepEqual(summary.candidates.find((item) => item.category === 'accountName'), {
    path: '$.data.player.nickname', category: 'accountName', type: 'string', valueOmitted: true,
  });
  assert.equal(summary.candidates.find((item) => item.path === '$.data.player.level').sample, 42);
  assert.equal(summary.candidates.find((item) => item.path === '$.data.player.stamina.current').sample, 120);
  assert.equal(summary.candidates.find((item) => item.path === '$.data.player.stamina.max').sample, 160);
  assert.ok(summary.fields.some((item) => item.path === '$.data.inventory[0].level'));
  assert.equal(summary.fields.some((item) => item.path.includes('[1]')), false);
});

test('game API origin check accepts only https://games.mofushippo.com', () => {
  assert.equal(isGameUrl('https://games.mofushippo.com/game'), true);
  assert.equal(isGameUrl('https://games.mofushippo.com.evil.com/game'), false);
  assert.equal(isGameUrl('https://accounts.dmm.co.jp/login'), false);
});

test('game pages may run on CloudFront while game API requests stay on mofushippo', () => {
  const cdn = 'https://d1yl2keu90rg3.cloudfront.net/r18/webgl/v1.0.5/index.html';
  assert.equal(isGameFrameUrl(cdn), true);
  assert.equal(isGameFrameUrl('https://games.mofushippo.com/CryWebAws/'), true);
  assert.equal(isGameUrl(cdn), false);
  for (const url of ['http://d1yl2keu90rg3.cloudfront.net/r18/', 'https://evil.cloudfront.net/r18/',
    'https://d1yl2keu90rg3.cloudfront.net.evil.com/', 'https://play.games.dmm.co.jp/', 'about:blank', undefined])
    assert.equal(isGameFrameUrl(url), false, String(url));
});

test('API summary bounds depth and size and handles binary or invalid JSON', () => {
  assert.equal(summarizePlayerJson('encrypted data').format, 'non-json');
  assert.equal(summarizePlayerJson('x'.repeat(2 * 1024 * 1024 + 1)).format, 'oversized');
  let deep = { level: 1 };
  for (let i = 0; i < 20; i++) deep = { child: deep };
  assert.equal(summarizePlayerJson(JSON.stringify(deep)).candidates.length, 0);
  const wide = Object.fromEntries(Array.from({ length: 1000 }, (_, i) => ['field' + i, i]));
  assert.equal(summarizePlayerJson(JSON.stringify(wide)).fields.length, 250);
});
