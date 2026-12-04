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

// Fetch the full profile of the shared role: role info first, then the six
// other endpoints with the openid/role_id learned from it. Requests are
// serialized with cfg.poe2.fetchDelayMs between them (default 300 ms).
export async function fetchPoe2Bundle(cfg, { shareCode } = {}) {
  const poe2 = poe2Config(cfg);
  const startedAt = new Date().toISOString();
  const startedMs = Date.now();
  const shareCodeUsed = resolveShareCode(cfg, shareCode);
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

  // The API rotates the share code; persist the newest one atomically.
  const rawReturned = raw.GetRoleInfo ? raw.GetRoleInfo.share_code : null;
  const shareCodeReturned = rawReturned ? String(rawReturned) : null;
  const file = shareCodeFilePath(cfg);
  let shareCodeRotated = false;
  if (shareCodeReturned && shareCodeReturned !== shareCodeUsed) {
    shareCodeRotated = true;
    try {
      writeShareCodeFile(file, shareCodeReturned);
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
    shareCodeUsed,
    shareCodeReturned,
    shareCodeRotated,
    shareCodeFile: file,
    role,
    openid: identity.openid,
    roleId: identity.role_id,
    raw,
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
