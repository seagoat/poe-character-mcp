// PoE2 Tencent-CN data source: the public WeGame companion ("poe2_helper")
// profile API. No login and no POESESSID: a share code (a long link token)
// identifies the role. The full share code is never logged or handed to MCP
// clients - only a masked form ("first 8 chars + ...").
//
// The API answers GetRoleInfo with a *rotated* share_code; when that happens
// the new value is persisted atomically to <poe2.root>/data/share_code.txt so
// the next fetch keeps working even if the configured code goes stale.
//
// Endpoints (all GET, JSON): GetRoleInfo, GetSkills, GetEquipments,
// GetJewels, GetTalentTree, GetRoleProfile, GetRoleSummary. The role block of
// GetRoleInfo carries openid + role_id, which the other six endpoints need.
//
// Usage:
//   const bundle = await fetchPoe2Bundle(loadConfig());
//   const status = await fetchPoe2Role(loadConfig());
import fs from 'node:fs';
import path from 'node:path';

const API_BASE = 'https://www.wegame.com.cn/api/v1/wegame.pallas.poe2.Profile';

export const POE2_ENDPOINTS = [
  'GetRoleInfo',
  'GetSkills',
  'GetEquipments',
  'GetJewels',
  'GetTalentTree',
  'GetRoleProfile',
  'GetRoleSummary'
];

// PoE2 has no public stash/bag API, so the PoE1 "wealth = currency in stash" method
// cannot apply. The companion API still exposes season totals per role, which is
// what the helper page shows next to the character: divine + exalted orbs.
export const POE2_CURRENCY_ENDPOINT = 'GetSeasonCurrencySummary';

// The helper page's "关键数据" card. Some endpoints (this one, GetRoleList) are
// POST endpoints in the official helper bundle, so keep the request shapes apart
// from the GET ones above.
export const POE2_KEY_DATA_ENDPOINT = 'GetRoleKeyData';

async function requestJsonPost(cfg, endpoint, body, warnings) {
  const poe2 = poe2Config(cfg);
  const timeoutMs = Math.max(1000, Number(poe2.timeoutMs) || 30000);
  const retryDelayMs = Math.max(0, Number(poe2.fetchDelayMs) || 0);
  let lastError = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (attempt > 0) await sleep(retryDelayMs);
    let response;
    try {
      response = await fetch(API_BASE + '/' + endpoint, {
        method: 'POST',
        headers: { ...REQUEST_HEADERS, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...body, from_src: 'poe2_helper' }),
        signal: AbortSignal.timeout(timeoutMs)
      });
    } catch (error) {
      const timedOut = error && (error.name === 'TimeoutError' || error.name === 'AbortError');
      throw new Error(
        'PoE2 API ' + endpoint + ' request failed: ' +
          (timedOut ? 'timed out after ' + timeoutMs + ' ms' : (error && error.message ? error.message : String(error)))
      );
    }
    if (response.status >= 500 && attempt === 0) {
      lastError = new Error('PoE2 API ' + endpoint + ' failed: HTTP ' + response.status);
      if (Array.isArray(warnings)) warnings.push(endpoint + ' answered HTTP ' + response.status + '; retried once');
      continue;
    }
    if (!response.ok) throw new Error('PoE2 API ' + endpoint + ' failed: HTTP ' + response.status);
    const text = await response.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch (error) {
      throw new Error('PoE2 API ' + endpoint + ' returned invalid JSON: ' + error.message);
    }
    if (!json || typeof json !== 'object' || !json.result) {
      throw new Error('PoE2 API ' + endpoint + ' returned an unexpected response (missing "result")');
    }
    if (Number(json.result.error_code) !== 0) {
      throw new Error(
        'PoE2 API ' + endpoint + ' returned error_code=' + String(json.result.error_code) +
          (json.result.error_message ? ' (' + String(json.result.error_message) + ')' : '')
      );
    }
    return json;
  }
  throw lastError || new Error('PoE2 API ' + endpoint + ' failed');
}

/** Normalize GetRoleKeyData.data into the local vocabulary. */
export function normalizeKeyData(data) {
  if (!data || typeof data !== 'object') return null;
  const number = (value) => {
    if (value == null || value === '') return null;
    const parsed = Number(String(value).replace('%', ''));
    return Number.isFinite(parsed) ? parsed : null;
  };
  const resist = data.resist_attr || {};
  const abilities = data.abilities || {};
  return {
    life: number(data.life),
    mana: number(data.mana),
    spirit: number(data.spirit),
    rarity: number(data.rarity),
    movementVelocity: number(data.movement_velocity),
    evasion: number(data.defense_attr && data.defense_attr.value),
    evasionLabel: (data.defense_attr && data.defense_attr.name) || null,
    evasionRate: number(data.regen_attr && data.regen_attr.value),
    evasionRateLabel: (data.regen_attr && data.regen_attr.name) || null,
    resistances: {
      fire: number(resist.fire_resistance),
      cold: number(resist.cold_resistance),
      lightning: number(resist.lightning_resistance),
      chaos: number(resist.chaos_resistance)
    },
    damageIncrease: number(data.damage_inc && data.damage_inc.value),
    skillLevelIncrease: number(data.skill_level_inc),
    attributes: {
      strength: number(abilities.strength),
      dexterity: number(abilities.dexterity),
      intelligence: number(abilities.intelligence)
    },
    skills: Array.isArray(data.skills)
      ? data.skills.map((skill) => ({
          name: skill && skill.name ? String(skill.name) : null,
          totalDps: skill ? number(skill.total_dps) : null
        }))
      : [],
    source: POE2_KEY_DATA_ENDPOINT
  };
}

// Desktop Chrome UA: the API rejects/tarpits some non-browser agents.
const DESKTOP_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const REQUEST_HEADERS = {
  'User-Agent': DESKTOP_UA,
  Accept: 'application/json, text/plain, */*',
  'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8'
};

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, Number(ms) || 0)));
}

export function maskShareCode(value) {
  if (!value) return null;
  const text = String(value);
  return text.length > 8 ? text.slice(0, 8) + '...' : '***';
}

function poe2Config(cfg) {
  const poe2 = cfg && cfg.poe2;
  if (!poe2) throw new Error('PoE2 is not configured (config.poe2 is missing)');
  return poe2;
}

export function shareCodeFilePath(cfg) {
  const poe2 = cfg && cfg.poe2 ? cfg.poe2 : {};
  if (poe2.shareCodeFile) return path.resolve(String(poe2.shareCodeFile));
  if (!poe2.root) return null;
  return path.join(path.resolve(String(poe2.root)), 'data', 'share_code.txt');
}

function shareCodeSlug(value) {
  const text = String(value == null ? '' : value).replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 80);
  return text || 'role';
}

// Rotated codes are persisted per character so fetching an alt never overwrites
// the primary share_code.txt used by the default fetch.
export function shareCodePathForCharacter(cfg, characterName) {
  const poe2 = cfg && cfg.poe2 ? cfg.poe2 : {};
  const primaryName = poe2.characterName ? String(poe2.characterName) : '';
  if (!characterName || (primaryName && String(characterName) === primaryName)) return shareCodeFilePath(cfg);
  if (!poe2.root) return null;
  return path.join(path.resolve(String(poe2.root)), 'data', 'share_codes', shareCodeSlug(characterName) + '.txt');
}

// ── Role registry ───────────────────────────────────────────────────────────
// Characters added at runtime (WeGame share link pasted in the panel) live in
// <poe2.root>/data/share_codes/roles.json instead of config.json: the config is a
// hand-edited dev file, while this is user state that must survive upgrades and
// stay writable when the package is installed read-only under node_modules.
export function rolesRegistryPath(cfg) {
  const poe2 = cfg && cfg.poe2 ? cfg.poe2 : {};
  if (!poe2.root) return null;
  return path.join(path.resolve(String(poe2.root)), 'data', 'share_codes', 'roles.json');
}

export function readRolesRegistry(cfg) {
  const file = rolesRegistryPath(cfg);
  if (!file) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out = {};
    for (const [name, value] of Object.entries(parsed)) {
      if (typeof value === 'string') out[name] = { shareCode: value };
      else if (value && typeof value === 'object') out[name] = { ...value };
    }
    return out;
  } catch {
    return {};
  }
}

export function writeRolesRegistry(cfg, roles) {
  const file = rolesRegistryPath(cfg);
  if (!file) throw new Error('poe2.root is not configured; cannot persist PoE2 roles');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(roles, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
  return file;
}

/** Accepts every share-link shape WeGame produces, or the bare share_code. */
export function normalizeShareCode(value) {
  const text = String(value == null ? '' : value).trim();
  // WeGame hands out three shapes:
  //   .../poe2/#/share/<token>      (hash route, current helper app)
  //   .../poe2/?share_code=<token>  (query, older links)
  //   <token>                       (bare code)
  const patterns = [
    /share_code=([^&#\s]+)/i,
    /#\/share\/([^/?#\s]+)/i,
    /\/share\/([^/?#\s]+)/i
  ];
  let code = text;
  for (const pattern of patterns) {
    const match = pattern.exec(text);
    if (match) {
      code = match[1];
      break;
    }
  }
  try {
    code = decodeURIComponent(code).trim();
  } catch {
    // keep the raw text when it is not percent-encoded
  }
  if (!/^[A-Za-z0-9_-]{16,}$/.test(code)) {
    throw new Error(
      'share code looks invalid: paste the WeGame share link (either ".../#/share/<code>" or "...?share_code=<code>") ' +
        'or the bare share_code value'
    );
  }
  return code;
}

export function upsertRole(cfg, { characterName, shareCode, accountName, league } = {}) {
  const name = String(characterName == null ? '' : characterName).trim();
  if (!name) throw new Error('characterName is required');
  const code = normalizeShareCode(shareCode);
  const roles = readRolesRegistry(cfg);
  roles[name] = {
    shareCode: code,
    ...(accountName ? { accountName: String(accountName).trim() } : {}),
    ...(league ? { league: String(league).trim() } : {}),
    addedAt: new Date().toISOString()
  };
  writeRolesRegistry(cfg, roles);
  return roles[name];
}

export function removeRole(cfg, characterName) {
  const name = String(characterName == null ? '' : characterName).trim();
  const roles = readRolesRegistry(cfg);
  if (!name || !(name in roles)) return false;
  delete roles[name];
  writeRolesRegistry(cfg, roles);
  return true;
}

/**
 * All configured PoE2 share targets: the primary character (shareCode +
 * share_code.txt) plus cfg.poe2.shareCodes dictionary entries. Rotated codes in
 * data/share_codes/<name>.txt override the configured value. Codes stay masked
 * in every returned field; the raw code is only used for the network request.
 */
export function listShareTargets(cfg) {
  const poe2 = cfg && cfg.poe2 ? cfg.poe2 : {};
  const targets = [];
  const seenNames = new Set();
  const addTarget = (entry) => {
    const characterName = entry.characterName ? String(entry.characterName) : null;
    if (characterName && seenNames.has(characterName)) return;
    if (characterName) seenNames.add(characterName);
    targets.push({
      characterName,
      shareCode: entry.shareCode,
      shareCodeMasked: maskShareCode(entry.shareCode),
      shareCodeFile: entry.shareCodeFile || null,
      accountName: entry.accountName || poe2.accountName || null,
      league: entry.league || poe2.league || null,
      primary: Boolean(entry.primary)
    });
  };

  const primaryFile = shareCodeFilePath(cfg);
  const primaryCode = (poe2.shareCode && String(poe2.shareCode).trim()) || readShareCodeFile(primaryFile);
  if (primaryCode) {
    addTarget({
      characterName: poe2.characterName || null,
      shareCode: primaryCode,
      shareCodeFile: primaryFile,
      primary: true
    });
  }

  const raw = poe2.shareCodes;
  const entries = [];
  if (Array.isArray(raw)) {
    for (const value of raw) {
      if (typeof value === 'string') entries.push({ shareCode: value });
      else if (value && typeof value === 'object') entries.push(value);
    }
  } else if (raw && typeof raw === 'object') {
    for (const [key, value] of Object.entries(raw)) {
      if (typeof value === 'string') entries.push({ characterName: key, shareCode: value });
      else if (value && typeof value === 'object') entries.push({ ...value, characterName: value.characterName || key });
    }
  }
  for (const entry of entries) {
    const characterName = entry.characterName ? String(entry.characterName) : null;
    const file = characterName ? shareCodePathForCharacter(cfg, characterName) : null;
    const rotated = file ? readShareCodeFile(file) : null;
    const code = rotated || (entry.shareCode ? String(entry.shareCode).trim() : null);
    if (!code) continue;
    addTarget({
      characterName,
      shareCode: code,
      shareCodeFile: file,
      accountName: entry.accountName,
      league: entry.league
    });
  }

  // Runtime-added roles (panel "add PoE2 character"): same treatment as configured
  // dictionary entries, including rotated per-character code files.
  for (const [name, entry] of Object.entries(readRolesRegistry(cfg))) {
    const file = shareCodePathForCharacter(cfg, name);
    const rotated = file ? readShareCodeFile(file) : null;
    const code = rotated || (entry.shareCode ? String(entry.shareCode).trim() : null);
    if (!code) continue;
    addTarget({
      characterName: name,
      shareCode: code,
      shareCodeFile: file,
      accountName: entry.accountName,
      league: entry.league
    });
  }
  return targets;
}

export function resolveShareTarget(cfg, characterName) {
  const targets = listShareTargets(cfg);
  if (characterName) {
    const wanted = String(characterName);
    const hit = targets.find((target) => target.characterName === wanted);
    if (hit) return hit;
    const known = targets.map((target) => target.characterName || '(unnamed)');
    throw new Error(
      'Unknown PoE2 character "' + wanted + '"; configured share codes: ' + (known.length ? known.join(', ') : '(none)')
    );
  }
  const primary = targets.find((target) => target.primary) || targets[0];
  if (!primary) {
    throw new Error(
      'No PoE2 share code configured. Set poe2.shareCode / poe2.shareCodes in config.json, ' +
        'POE2_SHARE_CODE, or <poe2.root>/data/share_code.txt.'
    );
  }
  return primary;
}

function readShareCodeFile(file) {
  if (!file) return null;
  try {
    const text = fs.readFileSync(file, 'utf8').trim();
    if (!text) return null;
    // The file may contain just the code, or "share_code=... <code>" lines.
    const match = /[A-Za-z0-9_-]{30,}/.exec(text);
    return match ? match[0] : text.split(/\s+/)[0];
  } catch {
    return null;
  }
}

function writeShareCodeFile(file, code) {
  if (!file) throw new Error('share code file path is not configured');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, String(code) + '\n', 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch (error) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // ignore cleanup failure
    }
    throw error;
  }
}

// Resolution order: explicit argument > config.poe2.shareCode > shareCodeFile.
export function resolveShareCode(cfg, override) {
  const poe2 = poe2Config(cfg);
  if (override && String(override).trim()) return String(override).trim();
  if (poe2.shareCode && String(poe2.shareCode).trim()) return String(poe2.shareCode).trim();
  const file = shareCodeFilePath(cfg);
  const fromFile = readShareCodeFile(file);
  if (fromFile) return fromFile;
  throw new Error(
    'No PoE2 share code available: set poe2.shareCode in config.json, the POE2_SHARE_CODE environment ' +
      'variable, or write the code to ' + (file || '<poe2.root>/data/share_code.txt')
  );
}

function buildEndpointUrl(shareCode, endpoint, extra = {}) {
  const params = new URLSearchParams();
  params.set('share_code', shareCode);
  params.set('from_src', 'poe2_helper');
  params.set('area', '0');
  params.set('openid', extra.openid == null ? '' : String(extra.openid));
  params.set('role_id', extra.role_id == null ? '' : String(extra.role_id));
  return API_BASE + '/' + endpoint + '?' + params.toString();
}

// One endpoint call with a single retry on HTTP 5xx. Every failure is reported
// with the endpoint name so the caller can tell which request broke.
async function requestJson(cfg, endpoint, url, warnings) {
  const poe2 = poe2Config(cfg);
  const timeoutMs = Math.max(1000, Number(poe2.timeoutMs) || 30000);
  const retryDelayMs = Math.max(0, Number(poe2.fetchDelayMs) || 0);
  let lastError = null;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (attempt > 0) await sleep(retryDelayMs);
    let response;
    try {
      response = await fetch(url, { headers: REQUEST_HEADERS, signal: AbortSignal.timeout(timeoutMs) });
    } catch (error) {
      const timedOut = error && (error.name === 'TimeoutError' || error.name === 'AbortError');
      throw new Error(
        'PoE2 API ' + endpoint + ' request failed: ' +
          (timedOut ? 'timed out after ' + timeoutMs + ' ms' : (error && error.message ? error.message : String(error)))
      );
    }
    if (response.status >= 500 && attempt === 0) {
      lastError = new Error('PoE2 API ' + endpoint + ' failed: HTTP ' + response.status);
      if (Array.isArray(warnings)) warnings.push(endpoint + ' answered HTTP ' + response.status + '; retried once');
      continue;
    }
    if (!response.ok) {
      throw new Error('PoE2 API ' + endpoint + ' failed: HTTP ' + response.status + (response.statusText ? ' ' + response.statusText : ''));
    }
    const text = await response.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch (error) {
      throw new Error('PoE2 API ' + endpoint + ' returned invalid JSON: ' + error.message);
    }
    if (!json || typeof json !== 'object' || !json.result) {
      throw new Error('PoE2 API ' + endpoint + ' returned an unexpected response (missing "result")');
    }
    const result = json.result;
    if (Number(result.error_code) !== 0) {
      throw new Error(
        'PoE2 API ' + endpoint + ' returned error_code=' + String(result.error_code) +
          (result.error_message ? ' (' + String(result.error_message) + ')' : '')
      );
    }
    return json;
  }
  throw lastError || new Error('PoE2 API ' + endpoint + ' failed');
}

// The share link only carries the share_code token, not the character name: the
// name (and account/level/class) comes back from GetRoleInfo. Probe it before
// registering a role so the registry key always equals the real character channel
// and the first snapshot lands under the right name.
export async function probeShareCode(cfg, shareCode) {
  const code = normalizeShareCode(shareCode);
  const warnings = [];
  const json = await requestJson(cfg, 'GetRoleInfo', buildEndpointUrl(code, 'GetRoleInfo', {}), warnings);
  // The response is { result: { error_code, ... }, role: {...}, share_code: '...' }:
  // requestJson already validated result.error_code, so read role/share_code off the
  // top level (this is also what fetchPoe2Bundle does).
  const role = json && json.role ? json.role : null;
  if (!role || role.openid == null || role.role_id == null) {
    throw new Error('PoE2 API GetRoleInfo returned no usable role block (openid/role_id missing)');
  }
  const returned = json.share_code ? String(json.share_code) : null;
  return {
    characterName: role.name ? String(role.name) : null,
    level: role.level == null ? null : Number(role.level),
    className: role.class_name || null,
    accountName: role.account_name || null,
    league: role.league_id || null,
    shareCode: returned || code,
    shareCodeMasked: maskShareCode(returned || code),
    warnings
  };
}

// Fetch the full profile of the shared role: role info first, then the six
// other endpoints with the openid/role_id learned from it. Requests are
// serialized with cfg.poe2.fetchDelayMs between them (default 300 ms).
export async function fetchPoe2Bundle(cfg, { shareCode, characterName } = {}) {
  const poe2 = poe2Config(cfg);
  const startedAt = new Date().toISOString();
  const startedMs = Date.now();
  let target = null;
  let shareCodeUsed;
  if (shareCode && String(shareCode).trim()) {
    shareCodeUsed = String(shareCode).trim();
    if (characterName) {
      try { target = resolveShareTarget(cfg, characterName); } catch { target = null; }
    }
  } else {
    target = resolveShareTarget(cfg, characterName);
    shareCodeUsed = target.shareCode;
  }
  const warnings = [];
  const raw = {};

  let firstRequest = true;
  async function get(endpoint, extra) {
    if (!firstRequest) await sleep(poe2.fetchDelayMs);
    firstRequest = false;
    raw[endpoint] = await requestJson(cfg, endpoint, buildEndpointUrl(shareCodeUsed, endpoint, extra), warnings);
  }

  await get('GetRoleInfo');
  const role = raw.GetRoleInfo && raw.GetRoleInfo.role ? raw.GetRoleInfo.role : null;
  if (!role || role.openid == null || role.role_id == null) {
    throw new Error('PoE2 API GetRoleInfo returned no usable role block (openid/role_id missing)');
  }
  const identity = { openid: String(role.openid), role_id: String(role.role_id) };
  for (const endpoint of POE2_ENDPOINTS.slice(1)) {
    await get(endpoint, identity);
  }

  // Season currency totals (the helper page's divine/exalted numbers). Best effort:
  // a currency hiccup must not fail an otherwise good character snapshot.
  let currency = null;
  try {
    const currencyRaw = await requestJson(
      cfg,
      POE2_CURRENCY_ENDPOINT,
      buildEndpointUrl(shareCodeUsed, POE2_CURRENCY_ENDPOINT, identity),
      warnings
    );
    raw[POE2_CURRENCY_ENDPOINT] = currencyRaw;
    currency = currencyFromRaw(currencyRaw);
  } catch (error) {
    warnings.push('GetSeasonCurrencySummary failed: ' + (error && error.message ? error.message : String(error)));
  }

  // Key stats the helper page shows (life/mana/evasion/resists/spirit/attributes/
  // per-skill DPS). Best effort as well.
  let keyData = null;
  try {
    const keyRaw = await requestJsonPost(
      cfg,
      POE2_KEY_DATA_ENDPOINT,
      { openid: identity.openid, role_id: identity.role_id, share_code: shareCodeUsed },
      warnings
    );
    raw[POE2_KEY_DATA_ENDPOINT] = keyRaw;
    keyData = normalizeKeyData(keyRaw.data);
  } catch (error) {
    warnings.push('GetRoleKeyData failed: ' + (error && error.message ? error.message : String(error)));
  }

  // The API rotates the share code; persist the newest one atomically. With a
  // multi-role dictionary the rotated code is stored per character.
  const rawReturned = raw.GetRoleInfo ? raw.GetRoleInfo.share_code : null;
  const shareCodeReturned = rawReturned ? String(rawReturned) : null;
  const file = target && target.shareCodeFile ? target.shareCodeFile : shareCodeFilePath(cfg);
  let shareCodeRotated = false;
  if (shareCodeReturned && shareCodeReturned !== shareCodeUsed) {
    shareCodeRotated = true;
    try {
      writeShareCodeFile(file, shareCodeReturned);
      if (target) target.shareCode = shareCodeReturned;
      warnings.push(
        'WeGame returned a new share code (' + maskShareCode(shareCodeUsed) + ' -> ' + maskShareCode(shareCodeReturned) +
          '); stored it in ' + file
      );
    } catch (error) {
      warnings.push('WeGame returned a new share code but it could not be stored in ' + file + ': ' + error.message);
    }
  }

  return {
    fetchedAt: new Date().toISOString(),
    startedAt,
    durationMs: Date.now() - startedMs,
    characterName: (target && target.characterName) || (role && role.name) || null,
    shareCodeUsed,
    shareCodeReturned,
    shareCodeFile: file,
    role,
    openid: identity.openid,
    roleId: identity.role_id,
    currency,
    keyData,
    raw,
    warnings
  };
}

/** Live GetRoleKeyData for one role (no snapshot). */
export async function fetchKeyData(cfg, { characterName } = {}) {
  const target = resolveShareTarget(cfg, characterName);
  const warnings = [];
  const info = await requestJson(cfg, 'GetRoleInfo', buildEndpointUrl(target.shareCode, 'GetRoleInfo', {}), warnings);
  const role = info && info.role ? info.role : null;
  if (!role || role.openid == null || role.role_id == null) {
    throw new Error('PoE2 API GetRoleInfo returned no usable role block (openid/role_id missing)');
  }
  const raw = await requestJsonPost(
    cfg,
    POE2_KEY_DATA_ENDPOINT,
    { openid: String(role.openid), role_id: String(role.role_id), share_code: target.shareCode },
    warnings
  );
  const keyData = normalizeKeyData(raw.data);
  if (!keyData) throw new Error('GetRoleKeyData returned no data');
  return {
    ...keyData,
    characterName: target.characterName || (role.name ? String(role.name) : null),
    level: role.level == null ? null : Number(role.level),
    className: role.class_name || null,
    fetchedAt: new Date().toISOString(),
    warnings
  };
}

/** Map a GetSeasonCurrencySummary payload onto the local wealth vocabulary. */
export function currencyFromRaw(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const number = (value) => {
    if (value == null || value === '') return null;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  };
  const divine = number(payload.total_divine_count);
  const exalted = number(payload.total_exalted_count);
  if (divine == null && exalted == null) return null;
  return {
    divine,
    exalted,
    yesterdayDivine: number(payload.yesterday_divine_count),
    yesterdayExalted: number(payload.yesterday_exalted_count),
    source: POE2_CURRENCY_ENDPOINT
  };
}

/**
 * Live season currency for one role (no snapshot involved): GetRoleInfo for the
 * identity, then GetSeasonCurrencySummary. Used by the poe2_wealth tool when the
 * caller wants numbers fresher than the newest snapshot.
 */
export async function fetchSeasonCurrency(cfg, { characterName } = {}) {
  const target = resolveShareTarget(cfg, characterName);
  const warnings = [];
  const info = await requestJson(cfg, 'GetRoleInfo', buildEndpointUrl(target.shareCode, 'GetRoleInfo', {}), warnings);
  const role = info && info.role ? info.role : null;
  if (!role || role.openid == null || role.role_id == null) {
    throw new Error('PoE2 API GetRoleInfo returned no usable role block (openid/role_id missing)');
  }
  const identity = { openid: String(role.openid), role_id: String(role.role_id) };
  await sleep(Number(cfg && cfg.poe2 && cfg.poe2.fetchDelayMs) || 0);
  const raw = await requestJson(
    cfg,
    POE2_CURRENCY_ENDPOINT,
    buildEndpointUrl(target.shareCode, POE2_CURRENCY_ENDPOINT, identity),
    warnings
  );
  const currency = currencyFromRaw(raw);
  if (!currency) throw new Error('GetSeasonCurrencySummary returned no currency counts');
  return {
    ...currency,
    characterName: target.characterName || (role.name ? String(role.name) : null),
    level: role.level == null ? null : Number(role.level),
    className: role.class_name || null,
    fetchedAt: new Date().toISOString(),
    warnings
  };
}

// Lightweight status probe used by the MCP status tool: GetRoleInfo only, and
// it never throws. The share code stays masked.
export async function fetchPoe2Role(cfg) {
  const at = new Date().toISOString();
  let poe2 = null;
  try {
    poe2 = poe2Config(cfg);
    const shareCodeUsed = resolveShareCode(cfg);
    const json = await requestJson(cfg, 'GetRoleInfo', buildEndpointUrl(shareCodeUsed, 'GetRoleInfo', {}), []);
    const role = (json && json.role) || {};
    const returned = json && json.share_code ? String(json.share_code) : null;
    return {
      ok: true,
      fetchedAt: at,
      name: role.name || null,
      level: role.level == null ? null : Number(role.level),
      className: role.class_name || null,
      league: poe2 && poe2.league ? String(poe2.league) : null,
      leagueId: role.league_id ? String(role.league_id) : null,
      lastLoginTime: role.last_login_time == null ? null : Number(role.last_login_time),
      shareCodePresent: Boolean(returned || shareCodeUsed),
      shareCodeMasked: maskShareCode(returned || shareCodeUsed)
    };
  } catch (error) {
    return {
      ok: false,
      fetchedAt: at,
      level: null,
      name: null,
      className: null,
      league: poe2 && poe2.league ? String(poe2.league) : null,
      lastLoginTime: null,
      shareCodePresent: Boolean(poe2 && (poe2.shareCode || readShareCodeFile(shareCodeFilePath(cfg)))),
      error: error && error.message ? error.message : String(error)
    };
  }
}
