const { app, BrowserWindow, Menu, WebContentsView, ipcMain, dialog, session, webFrameMain, protocol, net, shell } = require('electron');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { fpsScript } = require('./fps-script');
const { gameClockScript, isGameFrameUrl, SPEED_OPTIONS, selectSpeed } = require('./game-clock');
const { gameOnlyScript } = require('./game-only-script');
const { osapiLayoutScript } = require('./osapi-layout-script');
const { isGameAsset, manifestAssets } = require('./game-asset-cache');
const { createGameAssetCache } = require('./game-asset-session');
const { PlayerStateMonitor } = require('./player-state-monitor');
const { DiscordPresence, DISCORD_APPLICATION_ID } = require('./discord-presence');
const { DEFAULT_WINDOW_TITLE, UPDATE_NOTICE, attachPlayerWindowTitle } = require('./player-window-title');
const { isDmmGamePage, withRegionCookie, isDmmRegionCookie, syncRegionCookie, removeRegionCookie } = require('./region-cookie');
const { LANGUAGES, ORIGINAL_LANGUAGE, PATCH_SCHEME, bundleKind, patchesBundle, siblingBundleUrl, patchUrl, originalUrl,
  patchSceneBundle, patchTableBundle, traditionalConverter, pickCoverage } = require('./game-language');
const { OSS_HOST, R18_RESOURCES, MAX_MANIFEST, bundleSource, manifestBundles, BundleCatalog, versionUrl, manifestUrl } =
  require('./yoo-manifest');
const { checkLatest, downloadAsset } = require('./update-check');

// The game fetches the bundles a chosen language rewrites through this scheme; Japanese is never redirected.
protocol.registerSchemesAsPrivileged([{ scheme: PATCH_SCHEME,
  privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } }]);

// Unity's WASM heap is most of the RAM and cannot be shrunk. These only remove
// extra Chromium processes and unused features.
app.commandLine.appendSwitch('renderer-process-limit', '2');
app.commandLine.appendSwitch('disable-features', 'SpareRendererForSitePerProcess,IsolateOrigins,site-per-process');
const HOME = 'https://games.dmm.co.jp/detail/charsapple_x_879635';
const APP_ICON = path.join(__dirname, 'icon.ico');
const TOOLBAR_HEIGHT = 0;
const GAME_WIDTH = 1136;
const GAME_HEIGHT = 640;
const FPS_OPTIONS = [0, 30, 60, 120, 144];
const ZOOM_OPTIONS = [0.75, 0.9, 1, 1.25, 1.5];
const UPDATE_INTERVAL = 6 * 60 * 60 * 1000;
const defaults = {
  pin: false, gameOnly: true, mute: false, zoom: 1, fps: 0, speed: 1, regionCookie: true,
  bridgeEnabled: false, bridgeObject: 'GameManager', bridgeMethod: 'SetTimeScale',
  discordPresence: false,
  playerWindowTitle: true,
  gameLanguage: ORIGINAL_LANGUAGE,
  updateCheck: true,
  bounds: { width: 1100, height: 820 },
};
const OBJECT_NAME = /^[\w /-]{1,80}$/;
const METHOD_NAME = /^[A-Za-z_]\w{0,79}$/;
let settings;
let window;
let game;
let bridgeWindow;
let status = 'Loading…';
let ambientTimer;
let ambientBusy = false;
let assetCache;
// R18 bundle files are named by hash; the package manifest says which bundle each one is.
const bundleCatalog = new BundleCatalog();
let catalogLoad = null;
let catalogLoadedAt = 0;
let assetDownloadController;
let assetDownloadTask;
let playerApiDiagnostic;
let playerStateMonitor;
let discordPresence;
let playerTitle;
let presenceTask = Promise.resolve();
const update = { checking: false, downloading: false, progress: 0, downloaded: null, release: null, message: 'Not checked yet',
  timers: [], checkedAt: 0 };
// Player data refreshes often; it triggers an update check at most this often.
const PLAYER_UPDATE_CHECK_INTERVAL = 10 * 60 * 1000;
let regionCookieTask = Promise.resolve();

function recordProcessExit(processType, details) {
  if (details.reason === 'clean-exit') return;
  // Only native exit metadata, not URLs, page content, cookies or API payloads.
  const record = { time: new Date().toISOString(), processType,
    reason: details.reason, exitCode: details.exitCode, playerApiCaptureActive: !!playerApiDiagnostic?.active };
  console.error('Client process exit:', JSON.stringify(record));
  try {
    fs.mkdirSync(app.getPath('userData'), { recursive: true });
    fs.appendFileSync(path.join(app.getPath('userData'), 'client-process-exits.jsonl'), JSON.stringify(record) + '\n');
  } catch { /* Exit reporting must not cause another failure. */ }
}

function queueRegionCookieUpdate(action) {
  regionCookieTask = regionCookieTask.catch(() => {}).then(action);
  regionCookieTask.catch((error) => { status = `Cookie update failed: ${error.message}`; publish(); });
  return regionCookieTask;
}

function showUpdateInTitle() {
  playerTitle?.setUpdateNotice(update.downloading ? `Downloading update ${update.progress}%`
    : update.release && update.downloaded === update.release.version ? 'Update downloaded'
      : update.release ? UPDATE_NOTICE : null);
}
async function checkForUpdates(manual = false) {
  if (update.checking) return;
  update.checking = true;
  update.checkedAt = Date.now();
  try {
    update.release = await checkLatest(net.fetch, app.getVersion());
    showUpdateInTitle();
    update.message = update.release ? `Version ${update.release.version} is available` : `Up to date (${app.getVersion()})`;
    if (update.release || manual) { status = update.release ? `${update.message}. Right-click → Updates to download it.` : update.message; publish(); }
  } catch (error) {
    update.message = `Update check failed: ${error.message}`;
    if (manual) { status = update.message; publish(); }
  } finally { update.checking = false; }
}
function scheduleUpdateChecks() {
  update.timers.forEach(clearTimeout);
  update.timers = settings.updateCheck
    ? [setTimeout(() => checkForUpdates(), 15000), setInterval(() => checkForUpdates(), UPDATE_INTERVAL)] : [];
}
async function downloadUpdate() {
  const release = update.release;
  if (!release || update.downloading) return;
  if (!release.asset) { await shell.openExternal(release.page); return; }
  update.downloading = true;
  update.progress = 0;
  showUpdateInTitle();
  try {
    // A portable build runs from a temporary folder; save beside the exe the user started.
    const directory = process.env.PORTABLE_EXECUTABLE_DIR || app.getPath('downloads');
    let shown = -1;
    const file = await downloadAsset(net.fetch, release.asset, directory, (progress) => {
      const percent = Math.floor(progress * 100);
      if (percent !== update.progress) { update.progress = percent; showUpdateInTitle(); }
      if (percent >= shown + 5) { shown = percent; status = `Downloading ${release.version}… ${percent}%`; publish(); }
    });
    update.downloaded = release.version;
    update.downloading = false;
    showUpdateInTitle();
    status = `Downloaded ${path.basename(file)}`; publish();
    const { response } = await dialog.showMessageBox(window, {
      type: 'info', title: 'Update downloaded', message: `CristeDesktop ${release.version} is ready.`,
      detail: `Saved to ${file}. Running it closes this version; your settings and DMM login are kept.`,
      buttons: ['Later', 'Show in folder', 'Run new version'], defaultId: 2, cancelId: 0, noLink: true,
    });
    if (response === 1) shell.showItemInFolder(file);
    if (response === 2) {
      const error = await shell.openPath(file);
      if (error) throw new Error(error);
      app.quit();
    }
  } finally { update.downloading = false; showUpdateInTitle(); }
}
let lastSavedSettings = null;
let userDataReady = false;
function settingsPath() { return path.join(app.getPath('userData'), 'settings.json'); }
function save() {
  const text = JSON.stringify(settings, null, 2);
  if (text === lastSavedSettings) return;
  if (!userDataReady) {
    fs.mkdirSync(app.getPath('userData'), { recursive: true });
    userDataReady = true;
  }
  fs.writeFileSync(settingsPath(), text);
  lastSavedSettings = text;
}
function readSettings() {
  try {
    const saved = JSON.parse(fs.readFileSync(settingsPath(), 'utf8'));
    const loaded = {
      ...defaults,
      pin: saved.pin === true,
      gameOnly: saved.gameOnly !== false,
      mute: saved.mute === true,
      zoom: ZOOM_OPTIONS.includes(saved.zoom) ? saved.zoom : 1,
      fps: FPS_OPTIONS.includes(saved.fps) ? saved.fps : 0,
      // Hidden 99× must be activated explicitly again after restarting the app.
      speed: SPEED_OPTIONS.includes(saved.speed) ? saved.speed : 1,
      regionCookie: saved.regionCookie !== false,
      bridgeEnabled: saved.bridgeEnabled === true,
      discordPresence: saved.discordPresence === true,
      playerWindowTitle: saved.playerWindowTitle !== false,
      gameLanguage: Object.hasOwn(LANGUAGES, saved.gameLanguage) ? saved.gameLanguage : ORIGINAL_LANGUAGE,
      updateCheck: saved.updateCheck !== false,
      bridgeObject: typeof saved.bridgeObject === 'string' && OBJECT_NAME.test(saved.bridgeObject)
        ? saved.bridgeObject : defaults.bridgeObject,
      bridgeMethod: typeof saved.bridgeMethod === 'string' && METHOD_NAME.test(saved.bridgeMethod)
        ? saved.bridgeMethod : defaults.bridgeMethod,
      bounds: {
        width: Math.max(640, Number(saved.bounds?.width) || 1100),
        height: Math.max(480, Number(saved.bounds?.height) || 820),
      },
    };
    lastSavedSettings = JSON.stringify(loaded, null, 2);
    return loaded;
  } catch { lastSavedSettings = null; return { ...defaults }; }
}
function state() {
  return { ...settings, fullscreen: window.isFullScreen(), status,
    discordStatus: discordPresence?.status || 'Disabled' };
}
function updatePresence() {
  // Serialize privacy reconfiguration so an old reader cannot republish a name.
  discordPresence?.stop();
  playerTitle?.setPlayer(null);
  presenceTask = presenceTask.catch(() => {}).then(async () => {
    discordPresence?.stop();
    const previous = playerStateMonitor;
    playerStateMonitor = null;
    if (previous) await previous.stop();
    playerTitle?.setPlayer(null);
    if ((!settings.discordPresence && !settings.playerWindowTitle) || !window || window.isDestroyed()) return;
    if (settings.discordPresence) discordPresence = new DiscordPresence({ onStatus: () => publish() });
    const monitor = new PlayerStateMonitor(() => gameFrames(true), (player) => {
      if (playerStateMonitor !== monitor) return;
      playerTitle?.setPlayer(settings.playerWindowTitle ? player : null);
      if (settings.discordPresence) discordPresence.setPlayer(player, true);
      if (player && settings.updateCheck && Date.now() - update.checkedAt >= PLAYER_UPDATE_CHECK_INTERVAL) checkForUpdates();
    }, { shareName: settings.discordPresence || settings.playerWindowTitle, polling: settings.discordPresence });
    playerStateMonitor = monitor;
    if (settings.discordPresence) discordPresence.start();
    await monitor.start();
  });
  return presenceTask;
}
async function runCommand(command, value, menuEvent) {
  switch (command) {
    case 'state': break;
    case 'home': playerStateMonitor?.reset(); await game.webContents.loadURL(HOME); break;
    case 'reload': playerStateMonitor?.reset(); game.webContents.reload(); break;
    case 'pin': settings.pin = !settings.pin; window.setAlwaysOnTop(settings.pin); break;
    case 'gameOnly': settings.gameOnly = !settings.gameOnly; applyGameOnly(); updateOsapiLayout(); updateAmbientTimer(); break;
    case 'fullscreen': window.setFullScreen(!window.isFullScreen()); break;
    case 'mute': settings.mute = !settings.mute; game.webContents.setAudioMuted(settings.mute); break;
    case 'regionCookie': {
      settings.regionCookie = !settings.regionCookie;
      const enabled = settings.regionCookie;
      await queueRegionCookieUpdate(() => enabled
        ? syncRegionCookie(game.webContents.session.cookies)
        : removeRegionCookie(game.webContents.session.cookies));
      break;
    }
    case 'deleteCookies': {
      const { response } = await dialog.showMessageBox(window, {
        type: 'warning',
        buttons: ['Cancel', 'Delete cookies'],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
        title: 'Delete app cookies?',
        message: 'Delete cookies saved by this app?',
        detail: 'This signs you out of DMM. It does not delete your settings or cookies in your regular browser.',
      });
      if (response !== 1) break;
      playerStateMonitor?.reset();
      discordPresence?.setPlayer(null, false, true);
      // Stop in-frame requests before clearing authentication, not after.
      const previous = playerStateMonitor;
      playerStateMonitor = null;
      if (previous) await previous.stop();
      await game.webContents.session.clearStorageData({ storages: ['cookies'] });
      await updatePresence();
      status = 'App cookies deleted. Use Home or Reload to sign in again.';
      break;
    }
    case 'zoom':
      if (!ZOOM_OPTIONS.includes(value)) throw new Error('Invalid zoom');
      settings.zoom = value; game.webContents.setZoomFactor(value); updateMinimumSize(); break;
    case 'fps':
      if (!FPS_OPTIONS.includes(value)) throw new Error('Invalid FPS');
      settings.fps = value; applyFps(); break;
    case 'speed':
      settings.speed = selectSpeed(value, menuEvent);
      applySpeed();
      status = settings.speed === 1 ? 'Game clock at 1×' : `Game clock at ${settings.speed}×. Reload the game if it already started.`;
      break;
    case 'bridge': openBridgeWindow(); break;
    case 'bridgeSettings': {
      if (!value || typeof value !== 'object' || typeof value.enabled !== 'boolean' ||
          typeof value.object !== 'string' || !OBJECT_NAME.test(value.object) ||
          typeof value.method !== 'string' || !METHOD_NAME.test(value.method)) throw new Error('Invalid Unity target');
      if (settings.bridgeEnabled && (!value.enabled || value.object !== settings.bridgeObject ||
          value.method !== settings.bridgeMethod)) await sendUnitySpeed(1).catch(() => {});
      settings.bridgeEnabled = value.enabled;
      settings.bridgeObject = value.object;
      settings.bridgeMethod = value.method;
      if (settings.bridgeEnabled) status = await sendUnitySpeed(settings.speed);
      else status = 'Unity bridge disabled';
      break;
    }
    case 'tryUnityGuesses': return { ...state(), status: await tryUnityGuesses() };
    case 'analyzeUnityBuild': return { ...state(), status: await analyzeUnityBuild() };
    case 'inspectUnityRuntime': return { ...state(), status: await inspectUnityRuntime() };
    case 'probeUnityPointers': return { ...state(), status: await probeUnityPointers() };
    case 'storyDiagnostic': status = await inspectStoryUi(); break;
    case 'storyRuntimeProbe': status = await inspectStoryRuntime(); break;
    case 'startPlayerApiDiagnostic': status = await startPlayerApiDiagnostic(); break;
    case 'savePlayerApiDiagnostic': status = await savePlayerApiDiagnostic(); break;
    case 'discordPresence': {
      if (!settings.discordPresence) {
        const { response } = await dialog.showMessageBox(window, {
          type: 'question', title: 'Discord Rich Presence (stable)', message: 'Share your in-game nickname, level and stamina with Discord?',
          detail: `Uses Discord desktop and Application ID ${DISCORD_APPLICATION_ID}. Enabling includes nickname sharing, one-minute player refresh and debounced gameplay-triggered updates. Only an observed empty InitGameDataCs request matched to player data is reused; login, purchase and battle requests are never replayed. Extra refreshes are spaced at least 15 seconds apart and respect server backoff. Repeating initialization has not been independently verified to be side-effect-free. Credentials and player values stay in memory, never in settings or diagnostic reports. Discord shows last-read stamina and its age. Navigation, confirmed logout or disabling clears the activity and stops refreshes. Reload after enabling to observe the initial player request.`,
          buttons: ['Cancel', 'Enable'], defaultId: 0, cancelId: 0, noLink: true,
        });
        if (response !== 1) break;
      }
      settings.discordPresence = !settings.discordPresence;
      await updatePresence();
      status = settings.discordPresence ? 'Discord presence enabled with nickname sharing and automatic refresh. Reload the game to read player data.' : 'Discord presence disabled and cleared; automatic refresh stopped.';
      break;
    }
    case 'gameLanguage': {
      if (!Object.hasOwn(LANGUAGES, value) || value === settings.gameLanguage) break;
      if (settings.gameLanguage === ORIGINAL_LANGUAGE) {
        const { response } = await dialog.showMessageBox(window, {
          type: 'warning', title: 'Game language (experimental)', message: `Switch the game to ${LANGUAGES[value].label}?`,
          detail: 'The game ships its Chinese source text but only shows Japanese. This changes the startup language setting in the copy of the game data this app loads, then reloads the game. 繁體中文 converts menus and other UI text to Taiwan Traditional Chinese with OpenCC; story dialogue stays in the original Simplified Chinese. Nothing is changed on the server. Modifying the game client may violate the service terms. Choose 日本語 to load the unmodified game again.',
          buttons: ['Cancel', 'Switch and reload'], defaultId: 0, cancelId: 0, noLink: true,
        });
        if (response !== 1) break;
      }
      settings.gameLanguage = value;
      status = `Game language: ${LANGUAGES[value].label}. Reloading…`;
      playerStateMonitor?.reset();
      game.webContents.reload();
      break;
    }
    case 'checkUpdates': await checkForUpdates(true); break;
    case 'downloadUpdate': await downloadUpdate(); break;
    case 'openReleasePage': if (update.release) await shell.openExternal(update.release.page); break;
    case 'updateCheck':
      settings.updateCheck = !settings.updateCheck;
      scheduleUpdateChecks();
      status = settings.updateCheck ? 'Automatic update checks enabled' : 'Automatic update checks disabled';
      break;
    case 'playerWindowTitle': {
      settings.playerWindowTitle = !settings.playerWindowTitle;
      await updatePresence();
      status = settings.playerWindowTitle ? 'Local player title enabled. Reload to read player data.' : 'Player title cleared.';
      break;
    }
    case 'discordPreview': {
      const player = playerStateMonitor?.snapshot();
      await dialog.showMessageBox(window, {
        type: 'info', title: 'Discord presence status', message: discordPresence?.status || 'Disabled',
        detail: `Application ID: ${DISCORD_APPLICATION_ID}\n${player
          ? `Level: ${player.level ?? 'unavailable'}\nStamina: ${player.stamina ?? 'unavailable or stale'}${player.staminaLastRead ? ` (last read ${player.staminaAgeMinutes}m ago)` : ''}\nNickname: ${settings.discordPresence ? player.nickname || 'waiting for reload' : 'not shared'}`
          : 'No player state yet. Enable presence and reload the game.'}\nRefresh: ${playerStateMonitor?.refreshState?.status || (settings.discordPresence ? 'Waiting for game reader' : 'Disabled')}\n${settings.discordPresence
          ? 'Refresh interval: 1 minute, plus debounced refreshes after recognized stage completions, sweeps and stamina-item actions. Stage-start stamina is read directly. Last-read values remain visible if a refresh fails; their age is shown. Rejected requests stop refreshing; temporary errors back off.'
          : 'Last-read values remain visible until reload, navigation, confirmed logout or disabling.'} Discord activity is resent every minute. No regeneration is estimated.`,
      });
      break;
    }
    case 'downloadAssets': {
      if (assetDownloadController) break;
      assetDownloadTask = downloadGameAssets();
      try { status = await assetDownloadTask; } finally { assetDownloadTask = null; }
      break;
    }
    case 'cancelAssetDownload': assetDownloadController?.abort(); status = 'Canceling asset download…'; break;
    case 'clearGameCache': {
      const { response } = await dialog.showMessageBox(window, {
        type: 'warning', title: 'Clear game cache?', message: 'Delete downloaded game resources?',
        detail: 'Future loads will download resources again. Your login cookies and app settings are kept.',
        buttons: ['Cancel', 'Clear cache'], defaultId: 0, cancelId: 0, noLink: true,
      });
      if (response !== 1) break;
      assetDownloadController?.abort();
      if (assetDownloadTask) await assetDownloadTask.catch(() => {});
      await assetCache.clear();
      await clearPatchedBundles();
      await game.webContents.session.clearCache();
      status = 'Game cache cleared. Open pages may download resources again.';
      break;
    }
    case 'screenshot': {
      const file = await dialog.showSaveDialog(window, { defaultPath: 'criste-screenshot.png', filters: [{ name: 'PNG image', extensions: ['png'] }] });
      if (!file.canceled && file.filePath) fs.writeFileSync(file.filePath, (await game.webContents.capturePage()).toPNG());
      break;
    }
    case 'layoutReport': await saveLayoutReport(); break;
    case 'timingReport': await saveTimingReport(); break;
    default: throw new Error('Unknown command');
  }
  save();
  publish();
  return state();
}
function showClientMenu(params = {}) {
  const choose = (command, current, options, label) => options.map((value) => ({
    label: label(value), type: 'radio', checked: current === value,
    click: (_item, _window, event) => runCommand(command, value, event).catch((error) => { status = error.message; publish(); }),
  }));
  const edit = params.isEditable
    ? [{ role: 'undo' }, { role: 'redo' }, { type: 'separator' }, { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }, { type: 'separator' }]
    : params.selectionText ? [{ role: 'copy' }, { type: 'separator' }] : [];
  Menu.buildFromTemplate([
    ...edit,
    { label: 'Home', click: () => runCommand('home').catch((error) => { status = error.message; publish(); }) },
    { label: 'Reload', click: () => runCommand('reload').catch((error) => { status = error.message; publish(); }) },
    { label: 'Pin', type: 'checkbox', checked: settings.pin, click: () => runCommand('pin') },
    { label: 'Game only', type: 'checkbox', checked: settings.gameOnly, click: () => runCommand('gameOnly') },
    { label: 'Fullscreen', type: 'checkbox', checked: !!window?.isFullScreen(), click: () => runCommand('fullscreen') },
    { label: 'Mute', type: 'checkbox', checked: settings.mute, click: () => runCommand('mute') },
    { label: 'DMM region cookie override', type: 'checkbox', checked: settings.regionCookie,
      click: () => runCommand('regionCookie') },
    { label: 'Game language (experimental)', submenu: choose('gameLanguage', settings.gameLanguage, Object.keys(LANGUAGES),
      (key) => LANGUAGES[key].label) },
    { label: 'Delete cookies…', click: () => runCommand('deleteCookies').catch((error) => { status = error.message; publish(); }) },
    { label: 'Zoom', submenu: choose('zoom', settings.zoom, ZOOM_OPTIONS, (value) => `${Math.round(value * 100)}%`) },
    { label: 'FPS', submenu: choose('fps', settings.fps, FPS_OPTIONS, (value) => value ? String(value) : 'Native') },
    { label: settings.speed === 99 ? 'Speed (99×)' : 'Speed',
      submenu: choose('speed', settings.speed === 99 ? 10 : settings.speed, SPEED_OPTIONS, (value) => `${value}×`) },
    { label: 'Screenshot', click: () => runCommand('screenshot').catch((error) => { status = error.message; publish(); }) },
    { label: 'Show player info in window title (local)', type: 'checkbox', checked: settings.playerWindowTitle,
      click: () => runCommand('playerWindowTitle').catch(() => { status = 'Could not configure player title'; publish(); }) },
    { label: 'Discord Rich Presence (stable)', submenu: [
      { label: 'Enable', type: 'checkbox', checked: settings.discordPresence,
        click: () => runCommand('discordPresence').catch(() => { status = 'Could not configure Discord presence'; publish(); }) },
      { label: 'Status / player preview…', click: () => runCommand('discordPreview').catch(() => {}) },
      { label: discordPresence?.status || 'Disabled', enabled: false },
    ] },
    { label: update.release ? `Updates (${update.release.version} available)` : 'Updates', submenu: [
      { label: update.downloading ? 'Downloading…' : update.message, enabled: false },
      { label: 'Check now', enabled: !update.checking,
        click: () => runCommand('checkUpdates').catch((error) => { status = error.message; publish(); }) },
      ...(update.release ? [
        { label: update.release.asset ? `Download ${update.release.version}…` : `Get ${update.release.version} from GitHub…`,
          enabled: !update.downloading, click: () => runCommand('downloadUpdate').catch((error) => { status = `Update download failed: ${error.message}`; publish(); }) },
        { label: 'Open release page', click: () => runCommand('openReleasePage').catch(() => {}) },
      ] : []),
      { label: 'Check automatically', type: 'checkbox', checked: settings.updateCheck, click: () => runCommand('updateCheck') },
    ] },
    { type: 'separator' },
    { label: 'Download game assets…', enabled: !assetDownloadController,
      click: () => runCommand('downloadAssets').catch((error) => { status = error.message; publish(); }) },
    { label: 'Cancel asset download', enabled: !!assetDownloadController,
      click: () => runCommand('cancelAssetDownload').catch((error) => { status = error.message; publish(); }) },
    { label: 'Clear game cache…', click: () => runCommand('clearGameCache').catch((error) => { status = error.message; publish(); }) },
    { type: 'separator' },
    { label: String(status || 'Loading…').slice(0, 140), enabled: false },
  ]).popup({ window });
}
function publish() {
  if (window && !window.isDestroyed()) window.webContents.send('client:state', state());
}
function resizeGame() {
  const [width, height] = window.getContentSize();
  game.setBounds({ x: 0, y: TOOLBAR_HEIGHT, width, height: Math.max(0, height - TOOLBAR_HEIGHT) });
}
function wakeGameView() {
  if (!window || window.isDestroyed() || window.isMinimized() || !game || game.webContents.isDestroyed()) return;
  resizeGame();
  const bounds = game.getBounds();
  if (bounds.width < 2 || bounds.height < 2) return;
  // Child views can keep a discarded frame after the taskbar hides and restores the window.
  game.setBounds({ ...bounds, height: bounds.height - 1 });
  game.setBounds(bounds);
}
function wakeGameViewSoon() {
  wakeGameView();
  setTimeout(wakeGameView, 50);
  setTimeout(wakeGameView, 200);
}
function updateMinimumSize() {
  // BrowserWindow minimums include Windows' non-client title bar and borders.
  const [outerWidth, outerHeight] = window.getSize();
  const [contentWidth, contentHeight] = window.getContentSize();
  window.setMinimumSize(
    Math.ceil(GAME_WIDTH * settings.zoom) + outerWidth - contentWidth,
    Math.ceil(GAME_HEIGHT * settings.zoom) + TOOLBAR_HEIGHT + outerHeight - contentHeight,
  );
}
function injectClock(frame) {
  if (!isGameFrameUrl(frame?.url)) return;
  frame.executeJavaScript(gameClockScript(settings.speed))
    .then(() => frame.executeJavaScript(`window.__cristeClock?.setSpeed(${settings.speed})`))
    .catch(() => {});
}
function applySpeed() {
  if (!game || game.webContents.isDestroyed()) return;
  const visit = (frame) => {
    if (!frame) return;
    injectClock(frame);
    for (const child of frame.frames) visit(child);
  };
  visit(game.webContents.mainFrame);
}
function applyFps() {
  if (!game || game.webContents.isDestroyed()) return;
  const script = fpsScript(settings.fps);
  const visit = (frame) => {
    if (!frame) return;
    if (isGameFrameUrl(frame.url))
      frame.executeJavaScript(script).catch(() => {});
    for (const child of frame.frames) visit(child);
  };
  visit(game.webContents.mainFrame);
}
function applyFpsToFrame(processId, routingId) {
  if (!settings.fps) return;
  const frame = webFrameMain.fromId(processId, routingId);
  if (isGameFrameUrl(frame?.url))
    frame.executeJavaScript(fpsScript(settings.fps)).catch(() => {});
}
function gameFrames(includePopups = false) {
  const found = [];
  function visit(frame) {
    if (!frame) return;
    if (isGameFrameUrl(frame.url)) found.push(frame);
    for (const child of frame.frames) visit(child);
  }
  if (game && !game.webContents.isDestroyed()) visit(game.webContents.mainFrame);
  if (includePopups && game && !game.webContents.isDestroyed()) {
    for (const popup of BrowserWindow.getAllWindows()) {
      if (!popup.webContents.isDestroyed() && popup.webContents.session === game.webContents.session)
        visit(popup.webContents.mainFrame);
    }
  }
  return found;
}
function gameFrame() { return gameFrames().at(-1); }
async function sendUnitySpeed(speed, object = settings.bridgeObject, method = settings.bridgeMethod) {
  const frame = gameFrame();
  if (!frame) return 'Game frame not ready';
  const result = await frame.executeJavaScript(`(() => {
    if (typeof window.unityInstance?.SendMessage !== 'function') return 'Unity is still loading';
    try {
      window.unityInstance.SendMessage(${JSON.stringify(object)}, ${JSON.stringify(method)}, ${speed});
      return 'Sent to Unity (method existence is not verifiable from JavaScript)';
    } catch (error) { return 'Unity call failed: ' + String(error?.message || error).slice(0, 100); }
  })()`);
  return result;
}
async function tryUnityGuesses() {
  const { guessScript, OBJECTS, METHODS } = require('./unity-guesses');
  const frame = gameFrame();
  if (!frame) throw new Error('Game frame has not loaded yet');
  const restoreSpeed = settings.bridgeEnabled && settings.speed !== 1;
  if (restoreSpeed) await sendUnitySpeed(1).catch(() => {});
  const results = [];
  try {
    for (const object of OBJECTS) for (const method of METHODS) {
      let rejected = false;
      const onConsole = (_event, details) => {
        const message = typeof details === 'string' ? details : details?.message || '';
        if (/sendmessage|no receiver|object .*not found|method .*not found/i.test(message))
          rejected = true;
      };
      game.webContents.on('console-message', onConsole);
      try {
        if (!await frame.executeJavaScript(guessScript(object, method)))
          throw new Error('Unity is not ready');
        await new Promise((resolve) => setTimeout(resolve, 120));
      } catch (error) {
        if (String(error.message).includes('Unity is not ready')) throw error;
        rejected = true;
      } finally { game.webContents.off('console-message', onConsole); }
      results.push({ object, method, result: rejected ? 'rejected' : 'no detected error' });
    }
  } finally {
    if (restoreSpeed && settings.bridgeEnabled) await sendUnitySpeed(settings.speed).catch(() => {});
  }
  const file = await dialog.showSaveDialog(bridgeWindow, {
    defaultPath: 'criste-unity-guesses.json', filters: [{ name: 'JSON report', extensions: ['json'] }],
  });
  if (!file.canceled && file.filePath) fs.writeFileSync(file.filePath, JSON.stringify({
    note: 'A call without a detected error is NOT proof that the method exists or changes gameplay.',
    results,
  }, null, 2));
  const possible = results.filter((item) => item.result !== 'rejected');
  return `${possible.length} of ${results.length} guesses had no detected error. This is not proof of a match.`;
}
async function analyzeUnityBuild() {
  const { unityBuildResourceListScript } = require('./unity-build-analyzer');
  const { inspectDecodedAsset, decodedBytes } = require('./asset-analysis');
  const { extractMetadata, parseMetadata } = require('./il2cpp-metadata');
  const frame = gameFrame();
  if (!frame) throw new Error('Game frame has not loaded yet');
  const urls = await frame.executeJavaScript(unityBuildResourceListScript());
  const report = { engine: 'Unity WebGL', assetCount: urls.length, assets: [] };
  for (const url of urls) {
    const name = new URL(url).pathname.split('/').pop()?.slice(0, 100) || 'asset';
    const item = { name };
    report.assets.push(item);
    try {
      const response = await session.fromPartition('persist:criste').fetch(url, { credentials: 'include' });
      if (!response.ok || !response.body) { item.error = `HTTP ${response.status}`; continue; }
      const reader = response.body.getReader();
      const chunks = [];
      let size = 0;
      const limit = 26 * 1024 * 1024;
      while (size < limit) {
        const { value, done } = await reader.read();
        if (done) break;
        chunks.push(Buffer.from(value));
        size += value.length;
      }
      if (size >= limit) {
        await reader.cancel();
        item.error = 'Compressed asset exceeds 26 MiB scan limit';
        continue;
      }
      const asset = Buffer.concat(chunks, size);
      const decoded = await decodedBytes(asset, name);
      Object.assign(item, inspectDecodedAsset(decoded, asset));
      if (/\.data(?:\.unityweb|\.gz|\.br)?$/i.test(name)) {
        try {
          if (decoded.truncated) throw new Error('Data archive exceeds decode limit');
          report.metadata = parseMetadata(extractMetadata(decoded.bytes));
        } catch (error) { report.metadataError = String(error.message).slice(0, 160); }
      }
    } catch { item.error = 'Asset fetch or decode failed'; }
  }
  const file = await dialog.showSaveDialog(bridgeWindow, {
    defaultPath: 'criste-unity-build-report.json', filters: [{ name: 'JSON report', extensions: ['json'] }],
  });
  if (!file.canceled && file.filePath) fs.writeFileSync(file.filePath, JSON.stringify({
    note: 'Decompressed asset matches and IL2CPP speed-related declarations only. No URLs, cookies or asset files.',
    ...report,
  }, null, 2));
  const bridge = report.metadata?.bridge;
  return bridge
    ? `${bridge.type}.${bridge.method} is ${bridge.static ? 'static' : 'an instance method'}. ${bridge.note}`
    : `Inspected ${report.assets.length} of ${report.assetCount} Unity assets. Review the saved report.`;
}
async function startPlayerApiDiagnostic() {
  if (playerApiDiagnostic?.active) return 'Player API capture already running';
  const { response } = await dialog.showMessageBox(window, {
    type: 'question', title: 'Player API capture', message: 'Observe game responses for up to three minutes?',
    detail: 'Observes game responses without debugger attachment. Extracts schema-mapped level/energy numeric samples and nickname presence only; nickname values, IDs, tokens and raw bodies are not saved. On save, also scans static protobuf declarations (up to 20 seconds per game frame). No Unity calls or memory writes. Use 1× speed. Start capture, reload, wait for the game home screen, open your profile, then save. Note your displayed level and current stamina for comparison. Starting a new capture discards the previous report.',
    buttons: ['Cancel', 'Start capture'], defaultId: 0, cancelId: 0, noLink: true,
  });
  if (response !== 1) return 'Player API capture canceled';
  if (playerApiDiagnostic?.active) return 'Player API capture already running';
  const { PlayerApiFrameDiagnostic } = require('./player-api-frame-diagnostic');
  const diagnostic = new PlayerApiFrameDiagnostic(() => gameFrames(true), () => {
    status = 'Player API capture stopped. Save the report from the right-click menu.';
    publish();
  });
  await diagnostic.start();
  playerApiDiagnostic = diagnostic;
  return diagnostic.frames.size
    ? 'Player API observer installed in the game frame. Reload, open your profile, then stop and save.'
    : 'Player API capture waiting for the game frame. Reload and wait for the game home screen before saving.';
}
async function savePlayerApiDiagnostic() {
  if (!playerApiDiagnostic) throw new Error('Start a player API capture first');
  const { playerProtocolSchemaScript } = require('./player-protocol-schema');
  const diagnostic = playerApiDiagnostic;
  const report = await diagnostic.stopAndReport();
  const file = await dialog.showSaveDialog(window, {
    defaultPath: 'criste-player-api-report.json', filters: [{ name: 'JSON report', extensions: ['json'] }],
  });
  if (file.canceled || !file.filePath) return 'Player API capture stopped. Report is still available to save.';
  status = 'Reading static protobuf schemas from Unity memory… Allow up to 20 seconds per game frame.';
  publish();
  report.protocolSchemas = [];
  for (const frame of gameFrames(true)) {
    try { report.protocolSchemas.push(await frame.executeJavaScript(playerProtocolSchemaScript())); }
    catch { report.protocolSchemas.push({ error: 'Game frame unavailable during schema inspection' }); }
  }
  fs.writeFileSync(file.filePath, JSON.stringify(report, null, 2));
  return `Player API report saved: ${report.responses.length} bodies, ${report.counts.gameRequests} game requests, ${report.counts.webSocketFramesSeen} socket frames. Fields are unverified.`;
}
async function downloadGameAssets() {
  const { gameAssetListScript } = require('./game-asset-list');
  const frame = gameFrame();
  if (!frame) throw new Error('Load the game before downloading its assets');
  const { response } = await dialog.showMessageBox(window, {
    type: 'question', title: 'Download game assets', message: 'Download all discoverable game assets?',
    detail: 'This warms the browser disk cache and keeps a separate asset copy (copy limit: 2 GiB). Loaded resources and readable manifest references are included. Some assets may remain undiscoverable. This may use substantial bandwidth and disk space.',
    buttons: ['Cancel', 'Download'], defaultId: 0, cancelId: 0, noLink: true,
  });
  if (response !== 1) return 'Asset download canceled';
  if (assetDownloadController) return 'Asset download already running';
  const controller = new AbortController();
  assetDownloadController = controller;
  let completed = 0, failed = 0, lastPublished = 0;
  try {
    const seen = new Set((await frame.executeJavaScript(gameAssetListScript())).filter(isGameAsset));
    const queue = [...seen];
    let cursor = 0;
    const worker = async () => {
      while (cursor < queue.length && !controller.signal.aborted) {
        const url = queue[cursor++];
        try {
          const response = await assetCache.prefetch(url, { signal: controller.signal });
          if (!response.ok) throw new Error('Asset unavailable');
          const isManifest = /\/DefaultPackage_[^/]+\.bytes(?:\?|$)/i.test(url);
          const reader = response.body?.getReader();
          const chunks = []; let length = 0;
          if (reader) {
            try {
              while (true) {
                if (controller.signal.aborted) throw new Error('Canceled');
                const { value, done } = await reader.read();
                if (done) break;
                if (isManifest) {
                  length += value.length;
                  if (length > 16 * 1024 * 1024) throw new Error('Manifest exceeds discovery limit');
                  chunks.push(Buffer.from(value));
                }
              }
            } finally { await reader.cancel().catch(() => {}); }
          }
          if (isManifest) for (const asset of manifestAssets(Buffer.concat(chunks), url)) {
            if (!seen.has(asset) && seen.size < 5000) { seen.add(asset); queue.push(asset); }
          }
          completed++;
        } catch { if (!controller.signal.aborted) failed++; }
        status = `Assets: ${completed} fetched, ${failed} failed, ${queue.length - cursor} queued`;
        const now = Date.now();
        if (now - lastPublished >= 150) { lastPublished = now; publish(); }
      }
    };
    await Promise.all(Array.from({ length: 8 }, worker));
    publish();
    await Promise.all([...assetCache.pending]);
    return `${controller.signal.aborted ? 'Download canceled' : 'Asset download finished'}: ${completed} fetched, ${failed} failed. Cache follows origin rules; discovery may be incomplete.`;
  } finally { assetDownloadController = null; }
}
async function inspectStoryRuntime() {
  const { storyRuntimeProbeScript } = require('./story-runtime-probe');
  const frame = gameFrame();
  if (!frame) throw new Error('Open a story before running the runtime probe');
  const file = await dialog.showSaveDialog(window, {
    defaultPath: 'criste-story-runtime-report.json', filters: [{ name: 'JSON report', extensions: ['json'] }],
  });
  if (file.canceled || !file.filePath) return 'Story runtime probe canceled';
  status = 'Read-only story runtime scan… This can take up to two minutes.';
  publish();
  const report = await frame.executeJavaScript(storyRuntimeProbeScript());
  fs.writeFileSync(file.filePath, JSON.stringify(report, null, 2));
  return report.error || 'Story runtime report saved. Candidate addresses are not verified objects.';
}
async function inspectStoryUi() {
  const { storyDiagnosticScript } = require('./story-diagnostic');
  const frame = gameFrame();
  if (!frame) throw new Error('Open a story in the game before running this diagnostic');
  const file = await dialog.showSaveDialog(window, {
    defaultPath: 'criste-story-ui-report.json', filters: [{ name: 'JSON report', extensions: ['json'] }],
  });
  if (file.canceled || !file.filePath) return 'Story UI diagnostic canceled';
  status = 'Scanning story UI names in memory… This may take a few seconds.';
  publish();
  const report = await frame.executeJavaScript(storyDiagnosticScript());
  fs.writeFileSync(file.filePath, JSON.stringify({
    note: 'Read-only story UI inspection. No Unity methods were called. No cookies, request headers, full URLs, screenshots or dialogue text are deliberately collected. Review candidate names before sharing.',
    ...report,
  }, null, 2));
  return report.unityReady
    ? 'Story UI report saved. Share the JSON report for inspection.'
    : 'Report saved, but Unity was not ready. Open a story and try again.';
}
async function inspectUnityRuntime() {
  const { unityRuntimeInspectorScript } = require('./unity-runtime');
  const frame = gameFrame();
  if (!frame) throw new Error('Game frame has not loaded yet');
  const report = await frame.executeJavaScript(unityRuntimeInspectorScript());
  const file = await dialog.showSaveDialog(bridgeWindow, {
    defaultPath: 'criste-unity-runtime.json', filters: [{ name: 'JSON report', extensions: ['json'] }],
  });
  if (!file.canceled && file.filePath) fs.writeFileSync(file.filePath, JSON.stringify({
    note: 'Loaded Unity object and export names only. No values, URLs, cookies or calls.',
    ...report,
  }, null, 2));
  const leads = report.speedExports || [];
  return leads.length
    ? `Runtime exposes ${leads.length} named speed-related exports. Review the saved report.`
    : `Scanned ${report.exportCount || 0} exports. No named time-scale export is visible to JavaScript.`;
}
async function probeUnityPointers() {
  const { unityPointerProbeScript } = require('./unity-pointer-probe');
  const frame = gameFrame();
  if (!frame) throw new Error('Game frame has not loaded yet');
  const report = await frame.executeJavaScript(unityPointerProbeScript());
  const file = await dialog.showSaveDialog(bridgeWindow, {
    defaultPath: 'criste-unity-pointers.json', filters: [{ name: 'JSON report', extensions: ['json'] }],
  });
  if (!file.canceled && file.filePath) fs.writeFileSync(file.filePath, JSON.stringify({
    note: 'Heap string addresses and nearby pointer words only. No calls, URLs, cookies or asset bytes.',
    ...report,
  }, null, 2));
  const refs = (report.strings || []).reduce((count, item) => count + (item.references?.length || 0), 0);
  if (report.error) return report.error;
  if (report.truncated) return 'Heap search stopped after 20 seconds. Review the partial report.';
  return refs
    ? `Found ${refs} pointers to speed-related strings. Review the saved report.`
    : 'No pointers to SetTimeScale or time.scale were found in the Unity heap.';
}
function openBridgeWindow() {
  if (bridgeWindow && !bridgeWindow.isDestroyed()) { bridgeWindow.focus(); return; }
  bridgeWindow = new BrowserWindow({
    parent: window, modal: true, width: 520, height: 560, resizable: false,
    title: 'Unity speed bridge', backgroundColor: '#181b25', icon: APP_ICON,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), nodeIntegration: false, contextIsolation: true, sandbox: true, spellcheck: false },
  });
  bridgeWindow.loadFile(path.join(__dirname, 'bridge.html'));
  bridgeWindow.on('closed', () => { bridgeWindow = null; });
}
let lastAmbientColors = null;
function applyGameOnly() {
  if (!game || game.webContents.isDestroyed()) return;
  let host;
  try { host = new URL(game.webContents.getURL()).hostname; } catch { return; }
  if (host !== 'play.games.dmm.co.jp') return;
  lastAmbientColors = null;
  game.webContents.executeJavaScript(gameOnlyScript(settings.gameOnly)).catch(() => {});
}
function hexColor(red, green, blue, count) {
  return '#' + Math.round(red / count).toString(16).padStart(2, '0') +
    Math.round(green / count).toString(16).padStart(2, '0') +
    Math.round(blue / count).toString(16).padStart(2, '0');
}
async function refreshAmbient() {
  if (ambientBusy || !settings.gameOnly || !window || window.isDestroyed() ||
      window.isMinimized() || !game || game.webContents.isDestroyed()) return;
  if (!game.webContents.getURL().startsWith('https://play.games.dmm.co.jp/')) return;
  ambientBusy = true;
  try {
    const rect = await game.webContents.executeJavaScript('window.__cristeGameOnly?.getStageRect()');
    if (!rect || rect.width < 250 || rect.height < 200) return;
    if (rect.width >= rect.viewportWidth - 2 && rect.height >= rect.viewportHeight - 2) return;
    const image = await game.webContents.capturePage({
      x: Math.round(rect.x), y: Math.round(rect.y),
      width: Math.round(rect.width), height: Math.round(rect.height),
    });
    if (image.isEmpty()) return;
    const sample = image.resize({ width: 96, height: 54, quality: 'good' });
    const { width, height } = sample.getSize();
    const bitmap = sample.toBitmap();
    const hCount = (width - 8) * 3, vCount = (height - 8) * 3;
    let tr = 0, tg = 0, tb = 0, br = 0, bg = 0, bb = 0;
    for (let x = 4; x < width - 4; x++) {
      for (let i = 0; i < 3; i++) {
        const tIdx = (i * width + x) * 4;
        tb += bitmap[tIdx]; tg += bitmap[tIdx + 1]; tr += bitmap[tIdx + 2];
        const bIdx = ((height - 1 - i) * width + x) * 4;
        bb += bitmap[bIdx]; bg += bitmap[bIdx + 1]; br += bitmap[bIdx + 2];
      }
    }
    let lr = 0, lg = 0, lb = 0, rr = 0, rg = 0, rb = 0;
    for (let y = 4; y < height - 4; y++) {
      const row = y * width;
      for (let i = 0; i < 3; i++) {
        const lIdx = (row + i) * 4;
        lb += bitmap[lIdx]; lg += bitmap[lIdx + 1]; lr += bitmap[lIdx + 2];
        const rIdx = (row + width - 1 - i) * 4;
        rb += bitmap[rIdx]; rg += bitmap[rIdx + 1]; rr += bitmap[rIdx + 2];
      }
    }
    const colors = [
      hexColor(tr, tg, tb, hCount), hexColor(rr, rg, rb, vCount),
      hexColor(br, bg, bb, hCount), hexColor(lr, lg, lb, vCount),
    ];
    const encoded = JSON.stringify(colors);
    if (encoded === lastAmbientColors) return;
    if (game.webContents.getURL().startsWith('https://play.games.dmm.co.jp/')) {
      lastAmbientColors = encoded;
      await game.webContents.executeJavaScript(`window.__cristeGameOnly?.setColors(${encoded})`);
    }
  } catch { /* Page may be navigating or not ready yet. */ }
  finally { ambientBusy = false; }
}
function updateAmbientTimer() {
  clearInterval(ambientTimer);
  ambientTimer = undefined;
  lastAmbientColors = null;
  if (settings.gameOnly && game && !game.webContents.isDestroyed() &&
      game.webContents.getURL().startsWith('https://play.games.dmm.co.jp/')) {
    ambientTimer = setInterval(refreshAmbient, 15000);
    refreshAmbient();
  }
}
function applyOsapiLayout(frame) {
  if (!frame || !frame.url.startsWith('https://osapi.games.dmm.com/')) return;
  frame.executeJavaScript(osapiLayoutScript(settings.gameOnly)).catch(() => {});
}
function updateOsapiLayout() {
  function visit(frame) {
    if (!frame) return;
    applyOsapiLayout(frame);
    for (const child of frame.frames) visit(child);
  }
  visit(game.webContents.mainFrame);
}
const layoutScript = `(() => {
  const sample = (element) => {
    const rect = element.getBoundingClientRect();
    const css = getComputedStyle(element);
    return {
      tag: element.tagName.toLowerCase(),
      box: { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) },
      background: css.backgroundColor, position: css.position, overflow: css.overflow,
      display: css.display, visibility: css.visibility,
    };
  };
  const candidates = [...document.querySelectorAll('canvas, iframe, video')]
    .filter((element) => element.getBoundingClientRect().width >= 250)
    .sort((a, b) => b.getBoundingClientRect().width * b.getBoundingClientRect().height -
      a.getBoundingClientRect().width * a.getBoundingClientRect().height)
    .slice(0, 5);
  return {
    viewport: { width: innerWidth, height: innerHeight },
    document: [sample(document.documentElement), sample(document.body)],
    candidates: candidates.map((element) => {
      const ancestors = [];
      for (let node = element; node && ancestors.length < 7; node = node.parentElement) ancestors.push(sample(node));
      return ancestors;
    }),
  };
})()`;
async function saveLayoutReport() {
  const report = { note: 'Geometry and colors only; no page text, cookies or URL paths.', frames: [] };
  async function visit(frame) {
    if (!frame) return;
    let origin = 'unavailable';
    try { origin = new URL(frame.url).origin; } catch {}
    try {
      report.frames.push({ origin, layout: await frame.executeJavaScript(layoutScript) });
    } catch { report.frames.push({ origin, error: 'Frame unavailable' }); }
    for (const child of frame.frames) await visit(child);
  }
  await visit(game.webContents.mainFrame);
  const file = await dialog.showSaveDialog(window, {
    defaultPath: 'criste-layout-report.json', filters: [{ name: 'JSON report', extensions: ['json'] }],
  });
  if (!file.canceled && file.filePath) fs.writeFileSync(file.filePath, JSON.stringify(report, null, 2));
}
const timingProbe = `(() => {
  const timing = window.__cristeTimingPrototype;
  const engines = ['cc', 'PIXI', 'Phaser', 'Laya', 'egret', 'unityInstance',
    'UnityLoader', 'createUnityInstance', 'Module', 'Godot'];
  const canvas = [...document.querySelectorAll('canvas')].map((element) => ({
    width: element.width, height: element.height,
    visibleWidth: Math.round(element.getBoundingClientRect().width),
    visibleHeight: Math.round(element.getBoundingClientRect().height),
  }));
  return {
    visible: document.visibilityState, now: performance.now(),
    timing: timing ? {
      cap: timing.cap, callbacks: timing.callbacks, lastReal: timing.lastReal,
    } : null,
    engines: Object.fromEntries(engines.map((name) => [name, typeof window[name]])),
    canvas,
  };
})()`;
async function saveTimingReport() {
  let frame;
  function find(current) {
    if (!current) return;
    if (isGameFrameUrl(current.url)) frame = current;
    for (const child of current.frames) find(child);
  }
  find(game.webContents.mainFrame);
  if (!frame) throw new Error('Game frame has not loaded yet');
  const before = await frame.executeJavaScript(timingProbe);
  await new Promise((resolve) => setTimeout(resolve, 1200));
  const after = await frame.executeJavaScript(timingProbe);
  const file = await dialog.showSaveDialog(window, {
    defaultPath: 'criste-timing-report.json', filters: [{ name: 'JSON report', extensions: ['json'] }],
  });
  if (!file.canceled && file.filePath) fs.writeFileSync(file.filePath,
    JSON.stringify({ note: 'No cookies, page text, requests or URLs are included.', before, after }, null, 2));
}
function secureWebContents(contents) {
  contents.setWindowOpenHandler(({ url }) => ({
    action: url.startsWith('https://') ? 'allow' : 'deny',
    overrideBrowserWindowOptions: {
      icon: APP_ICON,
      webPreferences: { partition: 'persist:criste', nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true, spellcheck: false, backgroundThrottling: true },
      width: 900, height: 720,
    },
  }));
  contents.on('will-navigate', (event, url) => {
    if (!url.startsWith('https://')) event.preventDefault();
  });
  contents.on('did-start-navigation', (_event, url, inPlace, isMainFrame, processId, routingId) => {
    if (!inPlace && (isMainFrame || playerStateMonitor?.owner === processId + ':' + routingId ||
        isGameFrameUrl(url))) playerStateMonitor?.reset();
  });
  contents.on('did-frame-finish-load', (_event, _main, processId, routingId) => {
    playerStateMonitor?.installFrame(webFrameMain.fromId(processId, routingId)).catch(() => {});
  });
  contents.on('did-frame-navigate', (_event, _url, _code, _text, _main, processId, routingId) => {
    playerStateMonitor?.installFrame(webFrameMain.fromId(processId, routingId)).catch(() => {});
  });
  contents.on('render-process-gone', () => playerStateMonitor?.reset());
  contents.on('did-create-window', (popup) => secureWebContents(popup.webContents));
}

function createWindow() {
  window = new BrowserWindow({
    ...settings.bounds,
    minWidth: 760, minHeight: 520,
    title: DEFAULT_WINDOW_TITLE,
    icon: APP_ICON,
    backgroundColor: '#181b25',
    show: false,
    autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), nodeIntegration: false, contextIsolation: true, sandbox: true, spellcheck: false },
  });
  playerTitle = attachPlayerWindowTitle(window);
  game = new WebContentsView({
    webPreferences: { partition: 'persist:criste', nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true, spellcheck: false, backgroundThrottling: false },
  });
  window.contentView.addChildView(game);
  resizeGame();
  window.on('resize', resizeGame);
  window.once('ready-to-show', () => { if (!window.isDestroyed()) window.show(); });
  window.on('restore', wakeGameViewSoon);
  window.on('show', wakeGameViewSoon);
  window.on('enter-full-screen', publish);
  window.on('leave-full-screen', publish);
  window.on('close', () => {
    clearInterval(ambientTimer);
    discordPresence?.stop();
    playerStateMonitor?.stop().catch(() => {});
    if (!window.isMaximized() && !window.isFullScreen()) settings.bounds = window.getBounds();
    save();
  });
  secureWebContents(game.webContents);
  game.webContents.on('render-process-gone', (_event, details) => {
    recordProcessExit('game-renderer', details);
    playerApiDiagnostic?.finish('renderer-exit');
    status = `Game renderer exited: ${details.reason} (${details.exitCode}). Use Reload to retry.`;
    publish();
  });
  game.webContents.on('context-menu', (event, params) => {
    event.preventDefault();
    showClientMenu(params);
  });
  game.webContents.on('did-frame-finish-load', (_event, isMainFrame, processId, routingId) => {
    if (isMainFrame) { applyGameOnly(); updateAmbientTimer(); }
    applyOsapiLayout(webFrameMain.fromId(processId, routingId));
    applyFpsToFrame(processId, routingId);
    injectClock(webFrameMain.fromId(processId, routingId));
    const frame = webFrameMain.fromId(processId, routingId);
    playerApiDiagnostic?.installFrame(frame).catch(() => {});
    if (settings.bridgeEnabled && isGameFrameUrl(frame?.url)) {
      setTimeout(() => { if (settings.bridgeEnabled) sendUnitySpeed(settings.speed).catch(() => {}); }, 5000);
    }
  });
  game.webContents.on('did-frame-navigate', (_event, _url, _code, _text, _isMainFrame, processId, routingId) => {
    playerApiDiagnostic?.installFrame(webFrameMain.fromId(processId, routingId)).catch(() => {});
  });
  game.webContents.on('did-navigate', (_event, url) => {
    try { status = new URL(url).hostname; } catch { status = 'Game'; }
    publish();
    updateAmbientTimer();
  });
  game.webContents.on('did-fail-load', (_event, code, description, url, isMainFrame) => {
    if (isMainFrame && code !== -3) { status = `Load failed: ${description}`; publish(); }
  });
  game.webContents.setAudioMuted(settings.mute);
  game.webContents.setZoomFactor(settings.zoom);
  window.setAlwaysOnTop(settings.pin);
  updateMinimumSize();
  window.loadFile(path.join(__dirname, 'index.html'));
  game.webContents.loadURL(HOME).catch((error) => { status = error.message; publish(); });
}

let taiwanConverters;
let gameFonts = null;
const PATCH_CACHE_VERSION = 1;
const patchedBundles = new Map();
const patchedBundleWrites = new Set();
let patchedBundleGeneration = 0;
function patchedBundlesDir() { return path.join(app.getPath('userData'), 'patched-bundles'); }
function rememberPatchedBundle(key, bytes) {
  patchedBundles.delete(key);
  patchedBundles.set(key, bytes);
  if (patchedBundles.size > 6) patchedBundles.delete(patchedBundles.keys().next().value);
}
function patchedCacheKey(language, kind, url, validator, fontKey = '') {
  return crypto.createHash('sha256')
    .update(`${PATCH_CACHE_VERSION}\n${language}\n${kind}\n${url}\n${validator}\n${fontKey}`)
    .digest('hex');
}
async function readPatchedBundle(key) {
  const inMemory = patchedBundles.get(key);
  if (inMemory) { rememberPatchedBundle(key, inMemory); return inMemory; }
  if (!fs.promises?.readFile) return null;
  const generation = patchedBundleGeneration;
  try {
    const bytes = await fs.promises.readFile(path.join(patchedBundlesDir(), key + '.bundle'));
    if (generation === patchedBundleGeneration) rememberPatchedBundle(key, bytes);
    return bytes;
  } catch { return null; }
}
function writePatchedBundle(key, bytes, generation) {
  if (generation !== patchedBundleGeneration) return Promise.resolve();
  rememberPatchedBundle(key, bytes);
  if (!fs.promises?.writeFile) return Promise.resolve();
  const dir = patchedBundlesDir();
  const target = path.join(dir, key + '.bundle');
  const temp = target + '.tmp';
  const task = (async () => {
    try {
      await fs.promises.mkdir(dir, { recursive: true });
      if (generation !== patchedBundleGeneration) return;
      await fs.promises.writeFile(temp, bytes);
      if (generation !== patchedBundleGeneration) return;
      await fs.promises.rename(temp, target);
      const names = (await fs.promises.readdir(dir)).filter((name) => /^[a-f0-9]{64}\.bundle$/.test(name));
      if (names.length > 8) {
        const entries = (await Promise.all(names.map(async (name) => {
          const file = path.join(dir, name);
          try { return { file, time: (await fs.promises.stat(file)).mtimeMs }; } catch { return null; }
        }))).filter(Boolean).sort((a, b) => a.time - b.time);
        for (const entry of entries.slice(0, entries.length - 8))
          await fs.promises.rm(entry.file, { force: true }).catch(() => {});
      }
    } catch {}
    finally { await fs.promises.rm(temp, { force: true }).catch(() => {}); }
  })().finally(() => { patchedBundleWrites.delete(task); });
  patchedBundleWrites.add(task);
  return task;
}
async function clearPatchedBundles() {
  patchedBundleGeneration++;
  patchedBundles.clear();
  gameFonts = null;
  await Promise.all([...patchedBundleWrites]);
  if (fs.promises?.rm) await fs.promises.rm(patchedBundlesDir(), { recursive: true, force: true }).catch(() => {});
}
function taiwanText() {
  // Loaded only when Traditional Chinese is used; the dictionaries are several megabytes.
  if (!taiwanConverters) {
    const OpenCC = require('opencc-js');
    taiwanConverters = { toTaiwan: OpenCC.Converter({ from: 'cn', to: 'twp' }),
      toJapanese: OpenCC.Converter({ from: 'tw', to: 'jp' }), toSimplified: OpenCC.Converter({ from: 'tw', to: 'cn' }) };
  }
  return taiwanConverters;
}
async function fontBundleBeside(tableUrl) {
  // Converted text must stay drawable by the game's own fonts, which WebGL cannot fall back from.
  const url = siblingBundleUrl(tableUrl, 'font', bundleCatalog);
  if (!url) return { key: '', load: async () => [], cancel() {} };
  try {
    const response = await assetCache.fetch(url);
    if (!response.ok) return { key: '', load: async () => [], cancel() {} };
    const validator = response.headers.get('etag') || response.headers.get('last-modified') || '';
    const key = validator ? `${url}\n${validator}` : '';
    let consumed = false;
    return {
      key,
      async load() {
        consumed = true;
        if (key && gameFonts?.key === key) {
          await response.body?.cancel?.().catch(() => {});
          return gameFonts.fonts;
        }
        const { readBundle, fontCoverage } = require('./unity-bundle');
        const bundle = readBundle(Buffer.from(await response.arrayBuffer()));
        const fonts = bundle.nodes.flatMap((node) => fontCoverage(node.bytes));
        if (key) gameFonts = { key, fonts };
        return fonts;
      },
      cancel() {
        if (!consumed) { consumed = true; response.body?.cancel?.().catch(() => {}); }
      },
    };
  } catch { return { key: '', load: async () => [], cancel() {} }; }
}
// Learns hash-named bundle files from the package manifest beside them. A hash missing after a load
// means the game updated, so it reloads, at most every 30 seconds. Failures leave files unpatched.
async function loadBundleCatalog(base) {
  const current = await assetCache.fetch(new Request(versionUrl(base), { cache: 'no-store' }));
  if (!current.ok) throw new Error('Package version unavailable');
  const version = (await current.text()).trim();
  const response = await assetCache.fetch(new Request(manifestUrl(base, version), { cache: 'no-store' }));
  if (!response.ok) throw new Error('Package manifest unavailable');
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length > MAX_MANIFEST) throw new Error('Package manifest too large');
  bundleCatalog.add(manifestBundles(bytes));
}
function knowBundle(url) {
  const source = bundleSource(url);
  if (source?.fileNames !== 'hash' || bundleCatalog.nameOf(source.hash)) return Promise.resolve();
  if (!catalogLoad && Date.now() - catalogLoadedAt > 30000) {
    catalogLoad = loadBundleCatalog(source.base).catch(() => {})
      .finally(() => { catalogLoadedAt = Date.now(); catalogLoad = null; });
  }
  return catalogLoad || Promise.resolve();
}
// Both bundle servers answer with a wildcard; matching it serves the mofushippo and CloudFront game pages alike.
const BUNDLE_CORS = { 'access-control-allow-origin': '*' };
async function serveBundle(request) {
  const url = originalUrl(request.url, bundleCatalog);
  if (!url) return new Response('Not found', { status: 404 });
  // No validators: Unity's cached original then fails revalidation and fetches this response.
  if (request.method === 'HEAD') return new Response(null, { headers: BUNDLE_CORS });
  // Not redirected by the page, so this reuses the asset cache and the session's own fetch.
  const response = await assetCache.fetch(url);
  if (!response.ok) return response;
  const headers = { ...BUNDLE_CORS, 'cache-control': 'no-store',
    'content-type': response.headers.get('content-type') || 'application/octet-stream' };
  const language = settings.gameLanguage;
  if (!patchesBundle(language, url, bundleCatalog)) return new Response(response.body, { headers });
  const generation = patchedBundleGeneration;
  const kind = bundleKind(url, bundleCatalog);
  const validator = response.headers.get('etag') || response.headers.get('last-modified') || '';
  const fontInfo = kind === 'table' ? await fontBundleBeside(url) : null;
  if (validator && (kind !== 'table' || fontInfo.key)) {
    const key = patchedCacheKey(language, kind, url, validator, kind === 'table' ? fontInfo.key : '');
    const cached = await readPatchedBundle(key);
    if (cached) {
      response.body?.cancel?.().catch(() => {});
      fontInfo?.cancel();
      return new Response(cached, { headers: { ...headers, 'content-length': String(cached.length) } });
    }
  }
  const original = Buffer.from(await response.arrayBuffer());
  const effectiveValidator = validator || ('sha256:' + crypto.createHash('sha256').update(original).digest('hex'));
  const cacheKey = (kind !== 'table' || fontInfo.key)
    ? patchedCacheKey(language, kind, url, effectiveValidator, kind === 'table' ? fontInfo.key : '') : null;
  if (!validator && cacheKey) {
    const cached = await readPatchedBundle(cacheKey);
    if (cached) {
      fontInfo?.cancel();
      return new Response(cached, { headers: { ...headers, 'content-length': String(cached.length) } });
    }
  }
  try {
    let patched;
    if (kind === 'font') {
      const { patchFontBundle } = require('./unity-bundle');
      patched = patchFontBundle(original);
    } else if (kind === 'scene') {
      patched = patchSceneBundle(original, language).bytes;
    } else {
      const fonts = await fontInfo.load();
      patched = patchTableBundle(original, (sample) => traditionalConverter(taiwanText(), pickCoverage(fonts, sample))).bytes;
    }
    if (cacheKey) writePatchedBundle(cacheKey, patched, generation);
    return new Response(patched, { headers: { ...headers, 'content-length': String(patched.length) } });
  } catch (error) {
    fontInfo?.cancel();
    // An unrecognized build loads unmodified instead of failing.
    status = `Language patch unavailable for ${kind} data: ${error.message}`; publish();
    return new Response(original, { headers });
  }
}

const REGION_COOKIE_FILTER = {
  urls: [
    'https://special.dmm.co.jp/not-available-in-your-region*',
    'https://play.games.dmm.co.jp/*',
    'https://games.dmm.co.jp/*',
    'https://dmm.co.jp/netgame*',
    'https://www.dmm.co.jp/netgame*',
  ],
  types: ['mainFrame', 'subFrame'],
};

app.whenReady().then(() => {
  settings = readSettings();
  // Keep the DMM login session in this app, not in the user's regular browser.
  const gameSession = session.fromPartition('persist:criste');
  gameSession.setSpellCheckerEnabled(false);
  assetCache = createGameAssetCache(gameSession, path.join(app.getPath('userData'), 'game-assets'));
  gameSession.cookies.on('changed', (_event, cookie, cause, removed) => {
    if (!settings.regionCookie || removed || !isDmmRegionCookie(cookie) ||
        cookie.value === 'ec_mrnhbtk') return;
    queueRegionCookieUpdate(() => settings.regionCookie
      ? syncRegionCookie(gameSession.cookies) : Promise.resolve());
  });
  if (settings.regionCookie) queueRegionCookieUpdate(() => syncRegionCookie(gameSession.cookies));
  gameSession.webRequest.onBeforeSendHeaders(REGION_COOKIE_FILTER, (details, callback) => {
    if (!settings.regionCookie || !isDmmGamePage(details.url)) {
      callback({});
      return;
    }
    const headers = { ...details.requestHeaders };
    const name = Object.keys(headers).find((key) => key.toLowerCase() === 'cookie') || 'Cookie';
    headers[name] = withRegionCookie(headers[name]);
    callback({ requestHeaders: headers });
  });
  gameSession.protocol.handle(PATCH_SCHEME, (request) => serveBundle(request).catch((error) => {
    status = `Language patch failed: ${error.message}`; publish();
    return new Response('Game bundle unavailable', { status: 502 });
  }));
  gameSession.webRequest.onBeforeRequest({ urls: [`https://${OSS_HOST}/*`, `${R18_RESOURCES}*`] }, (details, callback) => {
    // Only page requests are redirected; the app's own session fetches always reach the server.
    // Unity revalidates cross-origin cache entries with HEAD, so both methods must reach the patch scheme.
    if (!['GET', 'HEAD'].includes(details.method) || !details.webContentsId || settings.gameLanguage === ORIGINAL_LANGUAGE) {
      callback({});
      return;
    }
    const source = bundleSource(details.url);
    if (!source) { callback({}); return; }
    if (source.fileNames !== 'hash' || bundleCatalog.nameOf(source.hash)) {
      callback(patchesBundle(settings.gameLanguage, details.url, bundleCatalog)
        ? { redirectURL: patchUrl(details.url) } : {});
      return;
    }
    knowBundle(details.url).then(() => callback(patchesBundle(settings.gameLanguage, details.url, bundleCatalog)
      ? { redirectURL: patchUrl(details.url) } : {}), () => callback({}));
  });
  ipcMain.handle('client:command', async (event, command, value) => {
    if (event.sender !== window.webContents && event.sender !== bridgeWindow?.webContents)
      throw new Error('Untrusted sender');
    if (['bridgeSettings', 'tryUnityGuesses', 'analyzeUnityBuild', 'inspectUnityRuntime', 'probeUnityPointers'].includes(command) &&
        event.sender !== bridgeWindow?.webContents) throw new Error('Open Unity bridge settings first');
    return runCommand(command, value);
  });
  createWindow();
  updatePresence().catch(() => { status = 'Could not start Discord presence'; publish(); });
  scheduleUpdateChecks();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});
app.on('window-all-closed', () => app.quit());
app.on('before-quit', () => { discordPresence?.stop(); playerStateMonitor?.stop().catch(() => {}); });
app.on('child-process-gone', (_event, details) => recordProcessExit(details.type, details));
