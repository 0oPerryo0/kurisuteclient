// Shared game-origin and safe JSON schema helpers for live player-state reading.
const { GAME_FRAME_ORIGINS } = require('./game-clock');
const MAX_BODY = 512 * 1024;
const SECRET_KEY = /token|auth|cookie|session|password|secret|(?:user|account|player|platform)[_-]?id|email|address|phone|payment|receipt/i;

function isGameUrl(value) {
  try { const url = new URL(value); return url.protocol === 'https:' && url.hostname === 'games.mofushippo.com'; }
  catch { return false; }
}

// The Unity page may run on a CDN origin; game API requests still go to games.mofushippo.com.
function isGameFrameUrl(value) {
  if (isGameUrl(value)) return true;
  try { return GAME_FRAME_ORIGINS.includes(new URL(value).origin); }
  catch { return false; }
}

function summarizePlayerJson(text) {
  if (text.length > MAX_BODY || (text.length * 3 > MAX_BODY && new TextEncoder().encode(text).byteLength > MAX_BODY))
    return { format: 'oversized', fields: [], candidates: [] };
  let i = 0;
  const len = text.length;
  while (i < len) {
    const c = text.charCodeAt(i);
    if (c === 32 || c === 9 || c === 10 || c === 13) i++;
    else break;
  }
  if (i >= len) return { format: 'non-json', fields: [], candidates: [] };
  const first = text.charCodeAt(i);
  if (first !== 123 && first !== 91 && first !== 34 && first !== 116 && first !== 102 && first !== 110 && first !== 45 && (first < 48 || first > 57))
    return { format: 'non-json', fields: [], candidates: [] };
  let data;
  try { data = JSON.parse(text); } catch { return { format: 'non-json', fields: [], candidates: [] }; }
  return summarizePlayerData(data);
}

function summarizePlayerData(data) {
  const fields = [], candidates = [];
  let visited = 0;
  const walk = (value, route, depth) => {
    if (++visited > 2000 || depth > 12 || fields.length >= 250) return;
    if (Array.isArray(value)) {
      fields.push({ path: route, type: 'array' });
      // One element gives a schema without accumulating other players' data.
      if (value.length) walk(value[0], route + '[0]', depth + 1);
    } else if (value && typeof value === 'object') {
      for (const [key, item] of Object.entries(value)) {
        if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(key) || SECRET_KEY.test(key)) continue;
        const path = route + '.' + key;
        if (item && typeof item === 'object') { walk(item, path, depth + 1); continue; }
        const type = item === null ? 'null' : typeof item;
        fields.push({ path, type });
        const normal = key.replace(/_/g, '').toLowerCase();
        let category;
        if (/^(?:username|playername|accountname|nickname|rolename|displayname)$/.test(normal) ||
            (normal === 'name' && /(?:player|user|account|profile|role)(?:info|data)?(?:\.|\[)/i.test(path))) category = 'accountName';
        else if (/^(?:(?:player|user|account|role)?(?:level|lv)|rank)$/.test(normal)) category = 'level';
        else if (/^(?:(?:current|cur|now|max|maximum)?(?:stamina|energy|ap|vigor|vitality|physicalpower)|(?:stamina|energy|ap|vigor|vitality|physicalpower)(?:current|cur|now|max|maximum|limit))$/.test(normal)) category = 'stamina';
        else if (/^(?:value|current|cur|now|max|maximum|limit)$/.test(normal) &&
            /(?:\.(?:stamina|energy|ap|vigor|vitality|physicalpower)(?:info|data)?)(?:\.|\[)/i.test(path)) category = 'stamina';
        if (category) {
          const candidate = { path, category, type };
          const numeric = typeof item === 'number' ? item : typeof item === 'string' && /^\d{1,9}$/.test(item) ? Number(item) : NaN;
          if (category !== 'accountName' && Number.isSafeInteger(numeric) && numeric >= 0 && numeric <= 1000000000)
            candidate.sample = numeric;
          else candidate.valueOmitted = true;
          candidates.push(candidate);
        }
        if (fields.length >= 250) break;
      }
    }
  };
  walk(data, '$', 0);
  return { format: 'json', fields, candidates,
    note: 'Candidate names only; unit levels, other players and currencies may match. Validate against the in-game profile and stamina display.' };
}

function playerApiHelpersScript() {
  return `const MAX_BODY = ${MAX_BODY}; const SECRET_KEY = ${SECRET_KEY};
    const GAME_FRAME_ORIGINS = ${JSON.stringify(GAME_FRAME_ORIGINS)};
    ${isGameUrl.toString()} ${isGameFrameUrl.toString()} ${summarizePlayerData.toString()} ${summarizePlayerJson.toString()}`;
}

module.exports = { summarizePlayerJson, summarizePlayerData, playerApiHelpersScript, isGameUrl, isGameFrameUrl };
