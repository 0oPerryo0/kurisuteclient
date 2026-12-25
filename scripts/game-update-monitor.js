const fs = require('node:fs');
const path = require('node:path');
const { R18_RESOURCES, MAX_MANIFEST, manifestBundles, versionUrl, manifestUrl } = require('../src/yoo-manifest');
const {
  readBundle, readSerialized, readTextAssets, parseFontObject, patchFontBundle, fontCoverage,
} = require('../src/unity-bundle');
const {
  patchSceneBundle, patchTableBundle, readTable, storyTextIds, traditionalConverter, pickCoverage,
} = require('../src/game-language');

const TRACKED_BUNDLES = {
  scene: 'defaultpackage_assets_localresources_scene.bundle',
  table: 'defaultpackage_assets_localresources_table.bundle',
  font: 'defaultpackage_assets_localresources_font.bundle',
};
const STATE_MARKER_START = '<!-- game-monitor-state';
const STATE_MARKER_END = '-->';
const DISCORD_WEBHOOK_HOSTS = new Set([
  'discord.com', 'discordapp.com', 'ptb.discord.com', 'canary.discord.com',
]);

function isDiscordWebhookUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return false;
  try {
    const parsed = new URL(raw.trim());
    return parsed.protocol === 'https:' &&
      !parsed.username && !parsed.password &&
      DISCORD_WEBHOOK_HOSTS.has(parsed.hostname) &&
      /^\/api\/(?:v\d+\/)?webhooks\/\d+\/[A-Za-z0-9_-]+$/.test(parsed.pathname);
  } catch { return false; }
}

function isDiscordUserId(raw) {
  return typeof raw === 'string' && /^\d{17,20}$/.test(raw.trim());
}

function parseState(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  let candidate = text.trim();
  const start = candidate.indexOf(STATE_MARKER_START);
  if (start >= 0) {
    const end = candidate.indexOf(STATE_MARKER_END, start + STATE_MARKER_START.length);
    if (end < 0) return null;
    candidate = candidate.slice(start + STATE_MARKER_START.length, end).trim();
  }
  try {
    const parsed = JSON.parse(candidate);
    if (!parsed || typeof parsed.version !== 'string' || !parsed.version) return null;
    const bundles = parsed.bundles && typeof parsed.bundles === 'object' ? parsed.bundles : {};
    return {
      version: parsed.version,
      bundleCount: Number.isFinite(parsed.bundleCount) ? parsed.bundleCount : null,
      bundles: {
        scene: typeof bundles.scene === 'string' ? bundles.scene : null,
        table: typeof bundles.table === 'string' ? bundles.table : null,
        font: typeof bundles.font === 'string' ? bundles.font : null,
      },
      checkedAt: typeof parsed.checkedAt === 'string' ? parsed.checkedAt : null,
    };
  } catch { return null; }
}

function diffSnapshots(previous, current) {
  if (!previous) {
    return { isInitial: true, versionChanged: true, changedBundles: Object.keys(TRACKED_BUNDLES), updated: true };
  }
  const versionChanged = previous.version !== current.version;
  const changedBundles = Object.keys(TRACKED_BUNDLES).filter(
    (kind) => (previous.bundles?.[kind] || null) !== (current.bundles?.[kind] || null),
  );
  return {
    isInitial: false,
    versionChanged,
    changedBundles,
    updated: versionChanged || changedBundles.length > 0,
  };
}

function extractLanguageTable(bundleBytes) {
  const bundle = readBundle(bundleBytes);
  for (const node of bundle.nodes) {
    let assets;
    try { assets = readTextAssets(node.bytes); } catch { continue; }
    if (assets.has('Language')) return { assets, table: readTable(assets.get('Language')) };
  }
  return null;
}

function isIgnorableGlyphCodepoint(cp) {
  return (cp >= 0xfe00 && cp <= 0xfe0f) ||       // Variation Selectors (e.g. U+FE0F emoji selector)
    (cp >= 0xe0100 && cp <= 0xe01ef) ||          // Variation Selectors Supplement (CJK IVS)
    cp === 0xfeff ||                             // BOM / Zero-Width No-Break Space
    (cp >= 0x200b && cp <= 0x200f) ||            // Zero-width spaces / joiners / directional marks
    (cp >= 0x202a && cp <= 0x202e) ||            // Bidi embedding / override controls
    (cp >= 0x2060 && cp <= 0x206f);              // Word joiner / invisible operators / bidi isolates
}

function verifyGlyphCoverage(patchedFontBytes, patchedZhTableBytes, patchedTwTableBytes) {
  const fontNode = readBundle(patchedFontBytes).nodes.find((n) => /^CAB-[0-9a-f]{32}$/i.test(n.name));
  if (!fontNode) return null;
  const file = fontNode.bytes;
  const { dataOffset, objects } = readSerialized(file);
  const byPathId = new Map();
  const parsedFonts = [];
  for (const object of objects) {
    if (object.classId !== 128) continue;
    const body = file.subarray(dataOffset + object.start, dataOffset + object.start + object.size);
    const parsed = parseFontObject(body);
    if (!parsed) continue;
    const pathId = file.readBigInt64LE(object.entry);
    const entry = { pathId, parsed };
    byPathId.set(pathId, entry);
    parsedFonts.push(entry);
  }
  // Effective coverage of each patched CJK font (primary + attached local fallbacks).
  const patchedCjkFonts = parsedFonts.filter((entry) => entry.parsed.fallbacks.length > 0);
  const effectiveCoverages = patchedCjkFonts.map((entry) => {
    const sets = [entry.parsed.coverage].filter(Boolean);
    for (const ref of entry.parsed.fallbacks) {
      const fb = byPathId.get(ref.pathId);
      if (fb?.parsed.coverage) sets.push(fb.parsed.coverage);
    }
    return { name: entry.parsed.name, has: (cp) => sets.some((s) => s.has(cp)) };
  });
  if (!effectiveCoverages.length) return null;

  const findMissing = (tableBytes, onlyUi) => {
    const extracted = extractLanguageTable(tableBytes);
    if (!extracted) return [];
    const { assets, table } = extracted;
    const fields = table.rows[2] || [];
    const idCol = fields.indexOf('ID'), cnCol = fields.indexOf('CN');
    if (idCol < 0 || cnCol < 0) return [];
    const storyIds = onlyUi ? storyTextIds(assets) : new Set();
    const chars = new Set();
    for (const row of table.rows.slice(4)) {
      if (onlyUi && storyIds.has(row[idCol])) continue;
      for (const ch of row[cnCol] || '') {
        const cp = ch.codePointAt(0);
        if (cp >= 0x2e80 && !isIgnorableGlyphCodepoint(cp)) chars.add(cp);
      }
    }
    const missing = [];
    for (const cp of chars) {
      if (effectiveCoverages.some((font) => !font.has(cp))) missing.push(cp);
    }
    return missing;
  };

  const missingCn = findMissing(patchedZhTableBytes, false);
  const missingTw = findMissing(patchedTwTableBytes, true);
  return {
    missingCn: missingCn.length,
    missingTw: missingTw.length,
    missingCnSample: missingCn.slice(0, 20).map((cp) => String.fromCodePoint(cp)).join(''),
    missingTwSample: missingTw.slice(0, 20).map((cp) => String.fromCodePoint(cp)).join(''),
  };
}

function verifyLiveBundles({ sceneBytes, tableBytes, fontBytes }) {
  const report = {
    scene: { ok: false },
    font: { ok: false },
    tableZh: { ok: false },
    tableTw: { ok: false },
    glyphs: null,
  };

  try {
    const zh = patchSceneBundle(sceneBytes, 'zh');
    const tw = patchSceneBundle(sceneBytes, 'tw');
    report.scene = { ok: true, patchedZh: zh.patched, patchedTw: tw.patched };
  } catch (error) {
    report.scene = { ok: false, error: error.message };
  }

  let patchedFontBytes = null;
  try {
    patchedFontBytes = patchFontBundle(fontBytes);
    const fontNode = readBundle(patchedFontBytes).nodes.find((n) => /^CAB-[0-9a-f]{32}$/i.test(n.name));
    const file = fontNode.bytes;
    const { dataOffset, objects } = readSerialized(file);
    const patchedFonts = [];
    const fallbacksUsed = new Set();
    let fontCount = 0;
    for (const object of objects) {
      if (object.classId !== 128) continue;
      const parsed = parseFontObject(file.subarray(dataOffset + object.start, dataOffset + object.start + object.size));
      if (!parsed) continue;
      fontCount++;
      if (parsed.fallbacks.length) {
        patchedFonts.push(parsed.name);
        for (const family of parsed.fontNames.slice(1)) fallbacksUsed.add(family);
      }
    }
    report.font = { ok: true, fontCount, patchedFonts, fallbacksUsed: [...fallbacksUsed] };
  } catch (error) {
    report.font = { ok: false, error: error.message };
  }

  let patchedZhTableBytes = null;
  try {
    const res = patchTableBundle(tableBytes);
    patchedZhTableBytes = res.bytes;
    report.tableZh = { ok: true, fallback: res.fallback };
  } catch (error) {
    report.tableZh = { ok: false, error: error.message };
  }

  let patchedTwTableBytes = null;
  try {
    const OpenCC = require('opencc-js');
    const converters = {
      toTaiwan: OpenCC.Converter({ from: 'cn', to: 'twp' }),
      toJapanese: OpenCC.Converter({ from: 'tw', to: 'jp' }),
      toSimplified: OpenCC.Converter({ from: 'tw', to: 'cn' }),
    };
    const fonts = readBundle(fontBytes).nodes.flatMap((node) => fontCoverage(node.bytes));
    const res = patchTableBundle(
      tableBytes,
      (sample) => traditionalConverter(converters, pickCoverage(fonts, sample)),
    );
    patchedTwTableBytes = res.bytes;
    report.tableTw = { ok: true, converted: res.converted, fallback: res.fallback };
  } catch (error) {
    report.tableTw = { ok: false, error: error.message };
  }

  if (patchedFontBytes && patchedZhTableBytes && patchedTwTableBytes) {
    try {
      report.glyphs = verifyGlyphCoverage(patchedFontBytes, patchedZhTableBytes, patchedTwTableBytes);
    } catch (error) {
      report.glyphs = { error: error.message };
    }
  }

  report.ok = report.scene.ok && report.font.ok && report.tableZh.ok && report.tableTw.ok;
  report.hasMissingGlyphs = !!(report.glyphs && (report.glyphs.missingCn > 0 || report.glyphs.missingTw > 0));
  return report;
}

const shortHash = (hash) => (hash ? hash.slice(0, 8) : 'missing');

function formatReportLines(report) {
  if (!report) return 'Not run';
  const lines = [
    `${report.scene.ok ? '✅' : '❌'} **scene**: ${report.scene.ok ? `${report.scene.patchedZh} GameConfig patched` : report.scene.error}`,
    `${report.font.ok ? '✅' : '❌'} **font**: ${report.font.ok
      ? `${report.font.patchedFonts.length}/${report.font.fontCount} fonts patched → ${report.font.fallbacksUsed.join(', ') || 'none'}`
      : report.font.error}`,
    `${report.tableZh.ok ? '✅' : '❌'} **table (zh)**: ${report.tableZh.ok ? `${report.tableZh.fallback} empty CN filled from JP` : report.tableZh.error}`,
    `${report.tableTw.ok ? '✅' : '❌'} **table (tw)**: ${report.tableTw.ok ? `${report.tableTw.converted} converted, ${report.tableTw.fallback} JP fallback` : report.tableTw.error}`,
  ];
  if (report.glyphs) {
    if (report.glyphs.error) {
      lines.push(`⚠️ **glyphs**: check failed (${report.glyphs.error})`);
    } else {
      const ok = !report.hasMissingGlyphs;
      const sample = [
        report.glyphs.missingCnSample ? `CN: ${report.glyphs.missingCnSample}` : '',
        report.glyphs.missingTwSample ? `TW: ${report.glyphs.missingTwSample}` : '',
      ].filter(Boolean).join(' | ');
      lines.push(`${ok ? '✅' : '⚠️'} **glyphs**: CN missing ${report.glyphs.missingCn}, TW missing ${report.glyphs.missingTw}${sample ? ` (${sample})` : ''}`);
    }
  }
  return lines.join('\n');
}

function buildDiscordPayload({ diff, current, previous, report, runUrl, isTest = false, mentionUserId = '' }) {
  let color = 0x2ecc71;
  let title = `🆕 クリステの遺宝 Game Update: ${current.version}`;
  const failed = Boolean(report && (!report.ok || report.hasMissingGlyphs));
  if (report && !report.ok) {
    color = 0xe74c3c;
    title = `🚨 クリステの遺宝 Game Update — Patch Failed (${current.version})`;
  } else if (report?.hasMissingGlyphs) {
    color = 0xe67e22;
    title = `⚠️ クリステの遺宝 Game Update — Missing Glyphs (${current.version})`;
  } else if (isTest && !diff.updated) {
    color = 0x3498db;
    title = `🔔 クリステの遺宝 Monitor Check (${current.version})`;
  } else if (diff.isInitial) {
    color = 0x3498db;
    title = `✅ クリステの遺宝 Monitor Initialized (${current.version})`;
  }

  const versionValue = previous && previous.version !== current.version
    ? `\`${previous.version}\` → \`${current.version}\``
    : `\`${current.version}\``;
  const bundleLines = Object.keys(TRACKED_BUNDLES).map((kind) => {
    const changed = !diff.isInitial && diff.changedBundles.includes(kind);
    const prevHash = previous?.bundles?.[kind];
    const currHash = current.bundles?.[kind];
    if (changed && prevHash) return `• **${kind}**: \`${shortHash(prevHash)}\` → \`${shortHash(currHash)}\` *(changed)*`;
    return `• **${kind}**: \`${shortHash(currHash)}\`${changed ? ' *(changed)*' : ''}`;
  });
  if (Number.isFinite(current.bundleCount)) {
    const countDelta = Number.isFinite(previous?.bundleCount) && previous.bundleCount !== current.bundleCount
      ? ` (${current.bundleCount - previous.bundleCount > 0 ? '+' : ''}${current.bundleCount - previous.bundleCount})`
      : '';
    bundleLines.push(`• **total bundles**: ${current.bundleCount}${countDelta}`);
  }

  const fields = [
    { name: 'Package Version', value: versionValue, inline: true },
    { name: 'Tracked Bundles', value: bundleLines.join('\n'), inline: false },
  ];
  if (report) {
    fields.push({ name: 'Client Patch Canary', value: formatReportLines(report).slice(0, 1024), inline: false });
  }
  if (runUrl) {
    fields.push({ name: 'Workflow Run', value: `[View GitHub Actions log](${runUrl})`, inline: false });
  }

  const payload = {
    embeds: [{
      title,
      color,
      fields,
      timestamp: current.checkedAt || new Date().toISOString(),
      footer: { text: 'kurisuteclient Game Update Monitor' },
    }],
  };
  if (failed && isDiscordUserId(mentionUserId)) {
    const userId = mentionUserId.trim();
    payload.content = `<@${userId}>`;
    payload.allowed_mentions = { users: [userId] };
  }
  return payload;
}

function formatStateIssueBody(state, report) {
  const rows = Object.keys(TRACKED_BUNDLES).map((kind) => `| \`${kind}\` | \`${state.bundles?.[kind] || 'missing'}\` |`).join('\n');
  return [
    'Automated state tracker for official クリステの遺宝 (R18 CDN) updates.',
    'This issue stays **closed** while all client patches pass and is **reopened** if a game update breaks patching.',
    '',
    `- **Latest package version**: \`${state.version}\``,
    `- **Total bundles**: ${state.bundleCount ?? 'unknown'}`,
    `- **Last checked**: ${state.checkedAt || new Date().toISOString()}`,
    '',
    '| Bundle | MD5 Hash |',
    '| --- | --- |',
    rows,
    '',
    '### Latest Patch Canary',
    formatReportLines(report),
    '',
    STATE_MARKER_START,
    JSON.stringify(state, null, 2),
    STATE_MARKER_END,
  ].join('\n');
}

function formatUpdateComment({ diff, current, previous, report, runUrl }) {
  const header = report && !report.ok
    ? `### 🚨 Game update \`${current.version}\` — Patch check FAILED`
    : report?.hasMissingGlyphs
      ? `### ⚠️ Game update \`${current.version}\` — Missing glyphs detected`
      : `### 🆕 Game update \`${current.version}\``;
  const changed = diff.changedBundles.length ? diff.changedBundles.map((k) => `\`${k}\``).join(', ') : 'none of scene/table/font';
  return [
    header,
    '',
    `- **Version**: \`${previous?.version || 'none'}\` → \`${current.version}\``,
    `- **Changed tracked bundles**: ${changed}`,
    ...(runUrl ? [`- **Workflow run**: ${runUrl}`] : []),
    '',
    formatReportLines(report),
  ].join('\n');
}

async function fetchVersion(fetchImpl, base = R18_RESOURCES) {
  const res = await fetchImpl(versionUrl(base), { cache: 'no-store' });
  if (!res.ok) throw new Error(`Failed to fetch DefaultPackage.version (HTTP ${res.status})`);
  const version = (await res.text()).trim();
  if (!/^[\w.-]{1,64}$/.test(version)) throw new Error(`Unexpected package version: ${version.slice(0, 40)}`);
  return version;
}

async function fetchSnapshot(fetchImpl, base = R18_RESOURCES, knownVersion = null) {
  const version = knownVersion || await fetchVersion(fetchImpl, base);
  const res = await fetchImpl(manifestUrl(base, version), { cache: 'no-store' });
  if (!res.ok) throw new Error(`Failed to fetch manifest for ${version} (HTTP ${res.status})`);
  const bytes = Buffer.from(await res.arrayBuffer());
  if (bytes.length > MAX_MANIFEST) throw new Error(`Manifest too large (${bytes.length} bytes)`);
  const map = manifestBundles(bytes);
  const bundles = {};
  for (const [kind, name] of Object.entries(TRACKED_BUNDLES)) {
    bundles[kind] = map.get(name) || null;
  }
  return { version, bundleCount: map.size, bundles, checkedAt: new Date().toISOString() };
}

async function fetchBundleBytes(fetchImpl, hash, base = R18_RESOURCES) {
  if (!hash) throw new Error('Bundle hash missing from manifest');
  const res = await fetchImpl(`${base}${hash}.bundle`, { cache: 'no-store' });
  if (!res.ok) throw new Error(`Failed to fetch bundle ${hash} (HTTP ${res.status})`);
  return Buffer.from(await res.arrayBuffer());
}

async function sendDiscordWebhook(fetchImpl, webhookUrl, payload) {
  if (!isDiscordWebhookUrl(webhookUrl)) {
    throw new Error('DISCORD_WEBHOOK_URL is not a valid Discord webhook URL');
  }
  const res = await fetchImpl(webhookUrl.trim(), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    const detail = (await res.text().catch(() => '')).slice(0, 200);
    throw new Error(`Discord webhook failed (HTTP ${res.status})${detail ? `: ${detail}` : ''}`);
  }
}

function writeGitHubOutput(outputPath, values) {
  if (!outputPath) return;
  const lines = Object.entries(values).map(([k, v]) => `${k}=${String(v)}`);
  fs.appendFileSync(outputPath, lines.join('\n') + '\n');
}

async function main() {
  const stateFile = process.env.MONITOR_STATE_FILE || '';
  const previousText = stateFile && fs.existsSync(stateFile)
    ? fs.readFileSync(stateFile, 'utf8')
    : (process.env.PREVIOUS_STATE || '');
  const previous = parseState(previousText);
  const forceNotify = process.env.FORCE_NOTIFY === 'true';
  const webhookUrl = process.env.DISCORD_WEBHOOK_URL || '';
  const mentionUserId = process.env.DISCORD_MENTION_USER_ID || '';
  const runUrl = process.env.RUN_URL || '';
  const outDir = process.env.MONITOR_OUT_DIR || '';
  const githubOutput = process.env.GITHUB_OUTPUT || '';

  const liveVersion = await fetchVersion(fetch);
  if (previous && previous.version === liveVersion && !forceNotify) {
    console.log(`No game update: version unchanged (${liveVersion})`);
    writeGitHubOutput(githubOutput, { updated: 'false', patch_ok: 'true', notified_failure: 'false', version: liveVersion });
    return;
  }

  const current = await fetchSnapshot(fetch, R18_RESOURCES, liveVersion);
  const diff = diffSnapshots(previous, current);
  console.log(`Snapshot ${current.version} (previous: ${previous?.version || 'none'}, changed bundles: ${diff.changedBundles.join(', ') || 'none'})`);

  const [sceneBytes, tableBytes, fontBytes] = await Promise.all([
    fetchBundleBytes(fetch, current.bundles.scene),
    fetchBundleBytes(fetch, current.bundles.table),
    fetchBundleBytes(fetch, current.bundles.font),
  ]);
  const report = verifyLiveBundles({ sceneBytes, tableBytes, fontBytes });
  console.log(formatReportLines(report));

  if (outDir) {
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, 'issue-body.md'), formatStateIssueBody(current, report));
    if (!diff.isInitial && diff.updated) {
      fs.writeFileSync(path.join(outDir, 'comment-body.md'), formatUpdateComment({ diff, current, previous, report, runUrl }));
    }
  }

  const patchOk = report.ok && !report.hasMissingGlyphs;
  const shouldNotify = diff.updated || forceNotify || !patchOk;
  let notifiedFailure = false;
  if (shouldNotify && webhookUrl) {
    const payload = buildDiscordPayload({
      diff, current, previous, report, runUrl, isTest: forceNotify && !diff.updated, mentionUserId,
    });
    await sendDiscordWebhook(fetch, webhookUrl, payload);
    notifiedFailure = !patchOk;
    console.log('Discord notification sent.');
  } else if (shouldNotify && !webhookUrl) {
    console.log('DISCORD_WEBHOOK_URL secret is not configured; skipped Discord notification.');
  }

  writeGitHubOutput(githubOutput, {
    updated: diff.updated ? 'true' : 'false',
    is_initial: diff.isInitial ? 'true' : 'false',
    patch_ok: patchOk ? 'true' : 'false',
    notified_failure: notifiedFailure ? 'true' : 'false',
    version: current.version,
  });
}

if (require.main === module) {
  main().catch((error) => {
    console.error('Game update monitor failed:', error.message);
    process.exitCode = 1;
  });
}

module.exports = {
  TRACKED_BUNDLES,
  isDiscordWebhookUrl,
  isDiscordUserId,
  isIgnorableGlyphCodepoint,
  parseState,
  diffSnapshots,
  verifyLiveBundles,
  formatReportLines,
  buildDiscordPayload,
  formatStateIssueBody,
  formatUpdateComment,
  fetchVersion,
  fetchSnapshot,
  sendDiscordWebhook,
};
