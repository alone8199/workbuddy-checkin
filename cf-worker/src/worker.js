// WorkBuddy 每日签到 - Cloudflare Worker 版
// 路由:
//   GET  /            面板
//   GET  /api/status  状态 + 余额 + 账号连接信息
//   POST /api/checkin 手动签到
//   POST /api/sync    本地脚本推送凭据（X-Sync-Key 校验）
//   GET  /api/logs    最近日志
//   GET  /api/records 结构化签到记录
// 凭据来源: KV(credentials) 优先，secret CREDENTIALS 兜底
import { runCheckin, fetchStatus, fetchBalance, tokenExp } from './checkin.js';

const LOG_KEY = 'checkin.log';
const CRED_KEY = 'credentials';
const MAX_LOG_LINES = 200;
const PLUGIN_HOST = 'https://www.workbuddy.cn';
const PLUGIN_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

function nowCN() {  // 用北京时间的可读时间戳
  return new Date().toLocaleString('zh-CN', {
    hour12: false,
    timeZone: 'Asia/Shanghai',
  });
}

// 距到期还有几天（向下取整，最小 0）
function daysLeft(ms) {
  const n = Number(ms) || 0;
  if (!n) return 0;
  return Math.max(0, Math.floor((n - Date.now()) / 864e5));
}

// ---------- 日志（KV 持久化，替代原 checkin.log） ----------
async function appendLog(env, msg) {
  const line = `[${nowCN()}] ${msg}`;
  console.log(line);
  const old = (await env.LOGS.get(LOG_KEY)) || '';
  const lines = (old ? old.split('\n') : []).concat(line);
  const trimmed = lines.slice(-MAX_LOG_LINES).join('\n');
  await env.LOGS.put(LOG_KEY, trimmed);
}

async function readLogs(env, tail = 50) {
  const all = (await env.LOGS.get(LOG_KEY)) || '';
  return all.trim().split('\n').filter(Boolean).slice(-tail).join('\n');
}

// 上游 checkin_dates 可能为 null（赛季切换后接口只给 streak_days）。
// 连续签到天数等价于“截至今天/昨天连续 N 天都签过”，据此反推最近签到日期。
function inferDates(st) {
  if (Array.isArray(st.checkin_dates) && st.checkin_dates.length) {
    return { dates: st.checkin_dates, inferred: false };
  }
  const streak = Number(st.streak_days) || 0;
  if (!streak) return { dates: [], inferred: false };
  const base = st.today_checked_in ? new Date() : new Date(Date.now() - 864e5);
  const out = [];
  const pad = (n) => String(n).padStart(2, '0');
  for (let i = 0; i < Math.min(streak, 366); i++) {
    const d = new Date(base.getFullYear(), base.getMonth(), base.getDate() - i);
    out.push(`${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`);
  }
  return { dates: out.reverse(), inferred: true };
}

// ---------- 官方插件授权链路（扫码 / 登录页 → 双令牌，Worker 自行续期） ----------
function pluginHost(env) {
  return (env.PLUGIN_HOST || PLUGIN_HOST).replace(/\/+$/, '');
}

// 调用 copilot 插件接口。三件套 X-No-* 用于免鉴权的登录态申请。
async function pluginFetch(env, path, { method = 'POST', headers = {}, noAuth = false } = {}) {
  const host = pluginHost(env);
  const h = {
    'Content-Type': 'application/json',
    'User-Agent': PLUGIN_UA,
    'X-Domain': host.replace(/^https?:\/\//, ''),
    ...(noAuth
      ? {
          'X-No-Authorization': 'true',
          'X-No-User-Id': 'true',
          'X-No-Enterprise-Id': 'true',
          'X-No-Department-Info': 'true',
        }
      : {}),
    ...headers,
  };
  const r = await fetch(host + path, {
    method,
    headers: h,
    body: method === 'GET' ? undefined : '{}',
    signal: AbortSignal.timeout(20000),
  });
  const text = await r.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = { code: -1, msg: `HTTP ${r.status} ${text.slice(0, 120)}` };
  }
  return { status: r.status, json: body };
}

function jwtClaims(token) {
  try {
    return JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
  } catch {
    return {};
  }
}

// 落盘：新的 accessToken + refreshToken（refresh 会轮换，必须立刻保存）
// 同一个 uid 视为同一账户，重复授权即更新令牌而不是新增一条。
async function saveTokens(env, t, extra = {}) {
  const claims = jwtClaims(t.accessToken);
  const expiresAt =
    Number(t.expiresAt) ||
    (claims.exp ? claims.exp * 1000 : Date.now() + (Number(t.expiresIn) || 0) * 1000);
  const uid = String(t.uid || claims.sub || extra.uid || '').trim();
  if (!uid) throw new Error('令牌里没有 uid，无法用于签到接口');
  const acct = {
    uid,
    accessToken: t.accessToken,
    refreshToken: t.refreshToken || '',
    domain: pluginHost(env).replace(/^https?:\/\//, ''),
    expiresAt,
    refreshExpiresAt: Number(t.refreshExpiresIn) || 0,
    syncedAt: Date.now(),
    source: extra.source || 'qr',
    account: extra.account || claims.preferred_username || '',
    needAuth: false,
  };
  return upsertAccount(env, acct);
}

// ---------- 账户池 ----------
const IDX_KEY = 'accounts';
const ACCT_PREFIX = 'acct:';
const ACTIVE_KEY = 'active-account';

const newId = () => crypto.randomUUID().replace(/-/g, '').slice(0, 10);
const maskUid = (uid) => {
  const s = String(uid || '');
  return s.length <= 8 ? s : s.slice(0, 4) + '…' + s.slice(-4);
};

// 取昵称当账户备注名，失败就算了，不影响授权
async function fetchNickname(env, acct) {
  try {
    const host = pluginHost(env);
    const r = await fetch(host + '/v2/accounts', {
      headers: {
        'Accept': 'application/json',
        'Authorization': 'Bearer ' + acct.accessToken,
        'X-User-Id': acct.uid,
        'X-Domain': host.replace(/^https?:\/\//, ''),
        'User-Agent': PLUGIN_UA,
      },
      signal: AbortSignal.timeout(15000),
    });
    const j = await r.json();
    const list = j?.data?.accounts ?? j?.data;
    const first = Array.isArray(list) ? (list.find((x) => x.uid === acct.uid) || list[0]) : null;
    const nick = String(first?.nickname || first?.nickName || first?.name || '').trim();
    return nick.slice(0, 24);
  } catch {
    return '';
  }
}

async function listIndex(env) {
  try {
    const o = JSON.parse((await env.LOGS.get(IDX_KEY)) || '[]');
    return Array.isArray(o) ? o : [];
  } catch {
    return [];
  }
}
const saveIndex = (env, list) => env.LOGS.put(IDX_KEY, JSON.stringify(list));

async function getAccount(env, id) {
  if (!id) return null;
  const raw = await env.LOGS.get(ACCT_PREFIX + id);
  if (!raw) return null;
  try {
    const o = JSON.parse(raw);
    return o && o.accessToken ? { ...o, id } : null;
  } catch {
    return null;
  }
}

async function putAccount(env, acct) {
  await env.LOGS.put(ACCT_PREFIX + acct.id, JSON.stringify(acct));
}

// uid 已存在 → 更新；否则新建并写索引
async function upsertAccount(env, data) {
  const list = await listIndex(env);
  let id = data.id;
  if (!id) {
    const hit = list.find((a) => a.uid === data.uid);
    id = hit ? hit.id : newId();
  }
  const acct = { ...data, id, updatedAt: Date.now() };
  delete acct._source;
  if (!acct.account && acct.accessToken) {
    const nick = await fetchNickname(env, acct);
    if (nick) acct.account = nick;
  }
  await putAccount(env, acct);

  const idx = list.findIndex((a) => a.id === id);
  const meta = {
    id,
    uid: acct.uid,
    name: acct.account || maskUid(acct.uid),
    createdAt: idx >= 0 ? list[idx].createdAt : Date.now(),
  };
  if (idx >= 0) list[idx] = meta;
  else list.push(meta);
  await saveIndex(env, list);

  const active = await env.LOGS.get(ACTIVE_KEY);
  if (!active || active === id || idx < 0) await env.LOGS.put(ACTIVE_KEY, id);
  return acct;
}

async function deleteAccount(env, id) {
  await env.LOGS.delete(ACCT_PREFIX + id);
  const list = (await listIndex(env)).filter((a) => a.id !== id);
  await saveIndex(env, list);
  if ((await env.LOGS.get(ACTIVE_KEY)) === id) {
    await env.LOGS.put(ACTIVE_KEY, list[0] ? list[0].id : '');
  }
  return list;
}

async function allAccounts(env) {
  await ensureMigrated(env);
  const list = await listIndex(env);
  const out = [];
  for (const meta of list) {
    const a = await getAccount(env, meta.id);
    if (a) out.push({ ...a, name: meta.name, createdAt: meta.createdAt });
  }
  return out;
}

async function activeAccount(env) {
  const list = await allAccounts(env);
  if (!list.length) return null;
  const want = await env.LOGS.get(ACTIVE_KEY);
  return list.find((a) => a.id === want) || list[0];
}

// 单账户平滑迁移到账户池（老的 credentials / CREDENTIALS 不用重配）
async function ensureMigrated(env) {
  if ((await listIndex(env)).length) return;
  let cred = null;
  try {
    const raw = await env.LOGS.get(CRED_KEY);
    if (raw) cred = JSON.parse(raw);
  } catch {}
  if (!cred || !cred.accessToken) {
    try {
      const o = JSON.parse(env.CREDENTIALS);
      if (o && o.accessToken) cred = o;
    } catch {}
  }
  if (!cred || !cred.accessToken) return;
  await upsertAccount(env, {
    uid: cred.uid,
    accessToken: cred.accessToken,
    refreshToken: cred.refreshToken || '',
    domain: cred.domain || 'www.workbuddy.cn',
    expiresAt: cred.expiresAt || tokenExp(cred.accessToken),
    refreshExpiresAt: cred.refreshExpiresAt || 0,
    syncedAt: cred.syncedAt || Date.now(),
    source: cred.source || 'legacy',
    account: cred.account || '',
    needAuth: false,
  });
  await env.LOGS.delete(CRED_KEY);
}

// 距到期 3 天内自动用 refreshToken 换新令牌
async function refreshAccount(env, acct) {
  if (!acct || !acct.refreshToken) return acct;
  const left = (Number(acct.expiresAt) || 0) - Date.now();
  if (left > 3 * 864e5 && !acct.needAuth) return acct;
  const host = pluginHost(env);
  try {
    const r = await fetch(host + '/v2/plugin/auth/token/refresh', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Refresh-Token': acct.refreshToken,
        'X-Auth-Refresh-Source': 'plugin',
        'X-Domain': host.replace(/^https?:\/\//, ''),
        'User-Agent': PLUGIN_UA,
      },
      body: '{}',
      signal: AbortSignal.timeout(20000),
    });
    const j = await r.json();
    if (j.code !== 0 || !j.data?.accessToken) {
      const dead = { ...acct, needAuth: true };
      await putAccount(env, dead);
      await appendLog(env, `${tag(acct)}REFRESH_FAIL: code=${j.code} ${j.msg || ''}（需重新授权）`);
      return dead;
    }
    const saved = await saveTokens(
      env,
      { ...j.data, uid: acct.uid, refreshToken: j.data.refreshToken || acct.refreshToken },
      { source: 'refresh', account: acct.account, uid: acct.uid }
    );
    await appendLog(env, `${tag(acct)}REFRESH_OK: 令牌已自动续期（剩 ${daysLeft(saved.expiresAt)} 天）`);
    return { ...saved, name: acct.name };
  } catch (e) {
    await appendLog(env, `${tag(acct)}REFRESH_FAIL: ${e.message}`);
    return acct;
  }
}

// 日志里带上账户名，便于多账户区分
const tag = (acct) => (acct && (acct.name || acct.account) ? `[${acct.name || acct.account}] ` : '');

// ---------- 鉴权：口令（PBKDF2）+ 签名会话 + 限流 + CSRF ----------
const SESS_COOKIE = 'wb_sess';
const CSRF_COOKIE = 'wb_csrf';
const SESS_TTL = 7 * 86400;

function bufToB64url(buf) {
  const b = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function b64urlToBuf(str) {
  const s = String(str).replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(s + '==='.slice((s.length + 3) % 4));
  const u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  return u;
}

// 定长比较，避免按字节提前返回导致的时序泄漏
function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  let diff = a.length ^ b.length;
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

function getCookie(request, name) {
  const raw = request.headers.get('Cookie') || '';
  for (const part of raw.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return v.join('=');
  }
  return '';
}

async function hmac(env, data) {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(env.SESSION_SECRET || 'no-secret-configured'),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  return bufToB64url(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(data)));
}

async function issueSession(env) {
  const sid = crypto.randomUUID();
  const exp = Math.floor(Date.now() / 1000) + SESS_TTL;
  const payload = bufToB64url(new TextEncoder().encode(JSON.stringify({ sid, exp })));
  const token = payload + '.' + (await hmac(env, payload));
  const csrf = await hmac(env, 'csrf:' + sid);
  return { token, csrf };
}

async function readSession(request, env) {
  const raw = getCookie(request, SESS_COOKIE);
  if (!raw) return null;
  const i = raw.lastIndexOf('.');
  if (i < 1) return null;
  const payload = raw.slice(0, i), sig = raw.slice(i + 1);
  if (!timingSafeEqualStr(sig, await hmac(env, payload))) return null;
  try {
    const o = JSON.parse(new TextDecoder().decode(b64urlToBuf(payload)));
    if (!o.exp || o.exp < Date.now() / 1000) return null;
    return o;
  } catch {
    return null;
  }
}

// ADMIN_AUTH 格式: pbkdf2$sha256$<iter>$<saltB64url>$<hashB64url>
async function verifyPassword(env, password) {
  const parts = String(env.ADMIN_AUTH || '').split('$');
  if (parts.length !== 5 || parts[0] !== 'pbkdf2') return false;
  const iter = Number(parts[2]) || 0;
  if (!iter) return false;
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(String(password)),
    'PBKDF2',
    false,
    ['deriveBits']
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: b64urlToBuf(parts[3]), iterations: iter, hash: 'SHA-256' },
    key,
    256
  );
  return timingSafeEqualStr(bufToB64url(new Uint8Array(bits)), parts[4]);
}

// 可选两步验证（设置 TOTP_SECRET 后生效，Base32）
function base32Decode(input) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const clean = String(input).toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0, value = 0;
  const out = [];
  for (const ch of clean) {
    const idx = alphabet.indexOf(ch);
    if (idx < 0) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return new Uint8Array(out);
}

async function verifyTotp(env, code) {
  const secret = String(env.TOTP_SECRET || '').trim();
  if (!secret) return true; // 未启用
  const c = String(code || '').replace(/\s/g, '');
  if (!/^\d{6}$/.test(c)) return false;
  const raw = base32Decode(secret);
  const counter = Math.floor(Date.now() / 30000);
  const key = await crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
  for (const offset of [-1, 0, 1]) {
    const buf = new ArrayBuffer(8);
    new DataView(buf).setUint32(4, counter + offset);
    const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, buf));
    const o = mac[19] & 0x0f;
    const v = (((mac[o] & 0x7f) << 24) | (mac[o + 1] << 16) | (mac[o + 2] << 8) | mac[o + 3]) % 1e6;
    if (String(v).padStart(6, '0') === c) return true;
  }
  return false;
}

const rlKey = (request) => 'rl:' + (request.headers.get('CF-Connecting-IP') || 'unknown');
async function loginBlocked(env, request) {
  return (Number(await env.LOGS.get(rlKey(request))) || 0) >= 8;
}
async function bumpLoginFail(env, request) {
  const k = rlKey(request);
  const n = (Number(await env.LOGS.get(k)) || 0) + 1;
  await env.LOGS.put(k, String(n), { expirationTtl: 900 });
  return n;
}
const clearLoginFail = (env, request) => env.LOGS.delete(rlKey(request));

// 写操作一律要求 CSRF 双提交 + 同源校验
function csrfOk(request) {
  const header = request.headers.get('X-CSRF') || '';
  const cookie = getCookie(request, CSRF_COOKIE);
  if (!header || !cookie || !timingSafeEqualStr(header, cookie)) return false;
  const origin = request.headers.get('Origin');
  if (origin) {
    try {
      if (origin !== new URL(request.url).origin) return false;
    } catch {
      return false;
    }
  }
  return true;
}

const sessCookie = (token) =>
  `${SESS_COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESS_TTL}`;
const csrfSetCookie = (csrf) =>
  `${CSRF_COOKIE}=${csrf}; Path=/; Secure; SameSite=Lax; Max-Age=${SESS_TTL}`;
const clearCookies = () => `${SESS_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;


// 从日志解析结构化签到记录。日志行格式: [时间] [账户名] KIND: message
// 只保留与签到结果相关的记录，同步/续期之类的运维行只在「运行日志」里看。
function parseRecords(raw) {
  const lines = (raw || '').trim().split('\n').filter(Boolean);
  const records = [];
  const KEEP = new Set(['success', 'already', 'auth', 'inactive', 'ended', 'fail']);
  for (const line of lines) {
    const m = line.match(/^\[([^\]]+)\]\s*(?:\[([^\]]+)\]\s*)?([A-Za-z_]+)(?:\(([^)]*)\))?:\s*(.*)$/);
    if (!m) continue;
    const [, time, tagName, rawKind, , message] = m;
    let kind = rawKind.toLowerCase();
    if (kind === 'ok') kind = 'already';
    else if (kind === 'exit') kind = message.includes('过期') ? 'auth' : 'inactive';
    else if (kind === 'error') kind = 'fail';
    if (!KEEP.has(kind)) continue;
    records.push({ time, kind, message, account: tagName || '' });
  }
  return records.reverse(); // 最新在前
}

function computeStats(records) {
  const total = records.length;
  const now = new Date();
  const monthPrefix = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  const month = records.filter((r) => r.time.includes(monthPrefix)).length;
  const okCount = records.filter((r) => r.kind === 'success' || r.kind === 'already').length;
  const rate = total ? Math.round((okCount / total) * 100) : 0;
  return { total, month, rate };
}

// ---------- JSON 响应 ----------
const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });

// ---------- 面板 HTML ----------
function panelHtml(csrf) {
  return `<!DOCTYPE html><html lang="zh"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>签到 · WorkBuddy</title><style>
*{box-sizing:border-box;margin:0;padding:0}
:root{
  --bg:#f6f7f9;--card:#fff;--soft:#fcfcfd;
  --ink:#101828;--ink2:#344054;--dim:#667085;--faint:#98a2b3;
  --line:#eaecf0;--line2:#f2f4f7;
  --accent:#2563eb;--accent-d:#1d4fd8;--accent-s:#eff4ff;
  --gold:var(--accent);--green:#12b76a;--amber:#f79009;--red:#f04438;
  --radius:16px;
  --mono:ui-monospace,SFMono-Regular,'SF Mono',Menlo,Consolas,'Liberation Mono',monospace;
}
html{-webkit-text-size-adjust:100%}
body{
  background:var(--bg);color:var(--ink);min-height:100vh;font-size:14px;line-height:1.5;
  font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',system-ui,'PingFang SC','Hiragino Sans GB','Microsoft YaHei',sans-serif;
  -webkit-font-smoothing:antialiased;text-rendering:optimizeLegibility;
  padding:0 clamp(14px,4vw,40px);
}
.shell{max-width:1080px;margin:0 auto;padding:clamp(16px,3vw,30px) 0 44px}

/* ---- masthead ---- */
.mast{display:flex;align-items:center;justify-content:space-between;gap:16px;margin-bottom:clamp(16px,2.4vw,22px);flex-wrap:wrap}
.mid{display:flex;align-items:center;gap:11px;min-width:0}
.logo{width:36px;height:36px;border-radius:10px;display:grid;place-items:center;flex:none;
  background:var(--accent);color:#fff;box-shadow:0 1px 2px rgba(37,99,235,.4)}
.word{font-size:15px;font-weight:650;letter-spacing:-.01em;line-height:1.25}
.sub{font-size:12px;color:var(--faint);line-height:1.25}
.meta{display:flex;align-items:center;gap:8px;background:var(--card);border:1px solid var(--line);
  border-radius:99px;padding:7px 13px;font-size:12px;color:var(--dim)}
.meta b{font-weight:500;color:var(--ink2);font-variant-numeric:tabular-nums}
.dot{width:6px;height:6px;border-radius:99px;background:var(--green);box-shadow:0 0 0 3px rgba(18,183,106,.15)}

/* ---- hero ---- */
.hero{display:grid;grid-template-columns:minmax(0,1fr) 262px;background:var(--card);
  border:1px solid var(--line);border-radius:var(--radius);overflow:hidden;
  box-shadow:0 1px 2px rgba(16,24,40,.04)}
.hl{padding:clamp(20px,2.8vw,28px);min-width:0;display:flex;flex-direction:column;justify-content:center}
.kick{font-size:12px;color:var(--dim)}
.bal{display:flex;align-items:baseline;gap:8px;margin-top:4px}
.bal .n{font-size:clamp(42px,7vw,58px);font-weight:600;letter-spacing:-.035em;line-height:1.1;
  font-variant-numeric:tabular-nums;color:var(--ink)}
.bal .u{font-size:13px;color:var(--faint);font-weight:500}
.groups{display:flex;flex-wrap:wrap;gap:7px;margin-top:18px}
.groups span.g{display:inline-flex;align-items:center;gap:7px;background:var(--line2);
  border-radius:8px;padding:5px 10px;min-width:0}
.groups .gn{font-size:11.5px;color:var(--dim);white-space:nowrap}
.groups .gv{font-size:12px;font-weight:600;color:var(--ink2);font-variant-numeric:tabular-nums}

.hr{padding:clamp(20px,2.8vw,28px);border-left:1px solid var(--line2);background:var(--soft);
  display:flex;flex-direction:column;justify-content:space-between;gap:18px}
.st-label{font-size:11.5px;color:var(--faint)}
.st-word{font-size:19px;font-weight:600;letter-spacing:-.012em;margin-top:5px}
.st-word.ok{color:var(--green)}.st-word.warn{color:var(--amber)}.st-word.bad{color:var(--red)}
.st-note{font-size:12px;color:var(--dim);margin-top:5px;font-variant-numeric:tabular-nums}
.btn{width:100%;height:42px;border:0;border-radius:10px;background:var(--accent);color:#fff;
  font-size:13.5px;font-weight:600;letter-spacing:.01em;cursor:pointer;
  transition:background .15s,transform .12s,box-shadow .15s;box-shadow:0 1px 2px rgba(16,24,40,.08)}
.btn:hover:not(:disabled){background:var(--accent-d);transform:translateY(-1px);
  box-shadow:0 6px 16px -6px rgba(37,99,235,.65)}
.btn:active:not(:disabled){transform:none;box-shadow:0 1px 2px rgba(16,24,40,.08)}
.btn:focus-visible{outline:3px solid rgba(37,99,235,.28);outline-offset:2px}
.btn:disabled{background:var(--line2);color:var(--faint);cursor:default;box-shadow:none}
.hint{font-size:11px;color:var(--faint);text-align:center;margin-top:10px;letter-spacing:.02em}

/* ---- stat strip ---- */
.strip{display:grid;grid-template-columns:repeat(4,1fr);gap:12px;margin-top:12px}
.cell{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:15px 17px;
  box-shadow:0 1px 2px rgba(16,24,40,.03);min-width:0}
.cell .k{font-size:11.5px;color:var(--dim);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.cell .v{font-size:24px;font-weight:600;letter-spacing:-.025em;margin-top:7px;color:var(--ink);
  font-variant-numeric:tabular-nums;display:flex;align-items:baseline;gap:4px}
.cell .v em{font-style:normal;font-size:12px;color:var(--faint);font-weight:400;letter-spacing:0}
.track{height:4px;background:var(--line2);border-radius:99px;margin-top:12px;overflow:hidden}
.track i{display:block;height:100%;width:0;background:var(--accent);border-radius:99px;
  transition:width .8s cubic-bezier(.16,1,.3,1)}
.track.low i{background:var(--red)}

/* ---- 账户池 ---- */
.lbtn{height:32px;padding:0 13px;border:1px solid var(--line);border-radius:8px;background:var(--card);
  color:var(--ink2);font-size:12px;font-weight:500;cursor:pointer;font-family:inherit;flex:none;
  transition:background .15s,border-color .15s,color .15s}
.lbtn:hover{background:var(--accent-s);border-color:#c7d7fe;color:var(--accent)}
.lbtn:active{background:#e6eeff}
.lbtn.primary{background:var(--accent);border-color:var(--accent);color:#fff;
  box-shadow:0 1px 2px rgba(37,99,235,.35)}
.lbtn.primary:hover{background:var(--accent-d);border-color:var(--accent-d);color:#fff}
.lbtn:disabled{opacity:.55;cursor:default;box-shadow:none}
.acbtns{display:flex;gap:8px;flex:none;flex-wrap:wrap}
.acclist{display:flex;flex-direction:column;gap:8px}
.accrow{display:flex;align-items:center;gap:11px;border:1px solid var(--line);border-radius:10px;
  padding:11px 13px;background:var(--soft);transition:border-color .15s,background .15s}
.accrow.on{border-color:#c7d7fe;background:var(--accent-s)}
.accrow .ad{width:8px;height:8px;border-radius:99px;background:var(--green);flex:none;
  box-shadow:0 0 0 3px rgba(18,183,106,.13)}
.accrow .ad.warn{background:var(--amber);box-shadow:0 0 0 3px rgba(247,144,9,.13)}
.accrow .ad.bad{background:var(--red);box-shadow:0 0 0 3px rgba(240,68,56,.13)}
.accrow .abody{min-width:0;flex:1}
.accrow .an{font-size:12.5px;font-weight:600;color:var(--ink);letter-spacing:-.01em;
  white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.accrow .au{font-size:11px;color:var(--dim);margin-top:2px;font-variant-numeric:tabular-nums;
  white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.accrow .ax{display:flex;gap:6px;align-items:center;flex:none}
.mini{height:26px;padding:0 9px;border:1px solid var(--line);border-radius:7px;background:var(--card);
  color:var(--ink2);font-size:11.5px;cursor:pointer;font-family:inherit;transition:.15s}
.mini:hover{background:var(--accent-s);color:var(--accent);border-color:#c7d7fe}
.mini.del:hover{background:#fef3f2;color:var(--red);border-color:#fecdca}
.tag{font-size:10.5px;line-height:1;padding:4px 7px;border-radius:99px;background:var(--line2);color:var(--ink2);flex:none}
.tag.cur{background:#fff;color:var(--accent);border:1px solid #c7d7fe}
.exit{margin-left:4px;font-size:11.5px;color:var(--dim);text-decoration:none;padding:3px 8px;
  border:1px solid var(--line);border-radius:7px;background:var(--card)}
.exit:hover{color:var(--red);border-color:#fecdca;background:#fef3f2}

/* ---- calendar ---- */
.sect{background:var(--card);border:1px solid var(--line);border-radius:var(--radius);
  margin-top:12px;padding:clamp(18px,2.6vw,24px);box-shadow:0 1px 2px rgba(16,24,40,.03)}
.sh{display:flex;align-items:center;justify-content:space-between;gap:14px;margin-bottom:16px;flex-wrap:wrap}
.sh h2{font-size:15px;font-weight:600;letter-spacing:-.012em;line-height:1.3}
.sh .cap{font-size:11.5px;color:var(--dim);font-variant-numeric:tabular-nums;margin-top:4px}
.sh .cap b{color:var(--ink2);font-weight:600}
.calnav{display:flex;align-items:center;gap:2px;flex:none;background:var(--card);
  border:1px solid var(--line);border-radius:10px;padding:3px;
  box-shadow:0 1px 2px rgba(16,24,40,.04)}
.calnav button{width:26px;height:26px;border:0;border-radius:7px;background:none;color:var(--ink2);
  font-size:15px;line-height:1;cursor:pointer;display:grid;place-items:center;padding:0;
  transition:background .15s,color .15s,box-shadow .15s}
.calnav button:hover:not(:disabled){background:var(--line2);color:var(--ink)}
.calnav button:active:not(:disabled){background:#e9ecf1}
.calnav button:focus-visible{outline:2px solid rgba(37,99,235,.35);outline-offset:1px}
.calnav button:disabled{opacity:.34;cursor:default}
.calnav .ym{font-size:13px;font-weight:600;color:var(--ink);padding:0 8px;min-width:86px;text-align:center;
  font-variant-numeric:tabular-nums;letter-spacing:-.01em}
.calarea{display:grid;grid-template-columns:minmax(0,500px) minmax(0,320px);
  gap:clamp(22px,3.4vw,44px);align-items:stretch}
.calbox{min-width:0}
.wdays{display:grid;grid-template-columns:repeat(7,1fr);gap:6px;margin-bottom:6px}
.wdays span{font-size:11px;color:var(--faint);text-align:center;padding-bottom:2px}
.cal{display:grid;grid-template-columns:repeat(7,1fr);gap:6px}
.day{aspect-ratio:1/.74;border:1px solid #eef0f4;border-radius:8px;background:#fafbfc;
  font-size:12px;font-weight:500;color:var(--faint);font-variant-numeric:tabular-nums;
  display:flex;align-items:center;justify-content:center;
  transition:background .15s,border-color .15s,transform .12s;animation:pop .28s cubic-bezier(.16,1,.3,1) both}
.day.pad{border:0;background:none;animation:none}
.day:hover:not(.pad){border-color:#d0d5dd;transform:translateY(-1px)}
.day.on{background:var(--accent);border-color:var(--accent);color:#fff;font-weight:600;
  box-shadow:0 2px 6px -2px rgba(37,99,235,.5)}
.day.on:hover{background:var(--accent-d);border-color:var(--accent-d);box-shadow:0 4px 10px -3px rgba(37,99,235,.55)}
.day.fut{background:transparent;border-style:dashed;border-color:#dfe3ea;color:#cfd5df}
.day.tdy{box-shadow:0 0 0 2px rgba(37,99,235,.22)}
.day.tdy.on{box-shadow:0 0 0 2px rgba(37,99,235,.3),0 2px 6px -2px rgba(37,99,235,.5)}
.cside{border-left:1px solid var(--line2);padding-left:clamp(18px,2.8vw,32px);
  display:flex;flex-direction:column}
.cs{flex:1;display:flex;align-items:center;justify-content:space-between;gap:14px;
  border-bottom:1px solid var(--line2)}
.cs:last-child{border-bottom:0}
.cs .k{font-size:12px;color:var(--dim)}
.cs .v{font-size:21px;font-weight:600;letter-spacing:-.025em;color:var(--ink);
  font-variant-numeric:tabular-nums;white-space:nowrap}
.cs .v em{font-style:normal;font-size:11.5px;color:var(--faint);margin-left:3px;font-weight:400}
.legend{display:flex;align-items:center;gap:16px;margin-top:14px;font-size:11.5px;color:var(--dim);flex-wrap:wrap}
.legend i{display:inline-block;width:10px;height:10px;border-radius:3px;margin-right:6px;vertical-align:-1px}
@keyframes pop{from{opacity:0;transform:scale(.94)}to{opacity:1;transform:none}}

/* ---- tabs ---- */
.tabsec{background:var(--card);border:1px solid var(--line);border-radius:var(--radius);
  margin-top:12px;overflow:hidden;box-shadow:0 1px 2px rgba(16,24,40,.03)}
.tabs{display:flex;gap:24px;padding:0 clamp(16px,2.4vw,22px);border-bottom:1px solid var(--line2)}
.tab{background:none;border:0;padding:15px 0 13px;cursor:pointer;position:relative;
  font-size:13px;font-weight:500;color:var(--dim);transition:color .15s}
.tab:hover{color:var(--ink2)}
.tab.on{color:var(--accent);font-weight:600}
.tab.on::after{content:'';position:absolute;left:0;right:0;bottom:-1px;height:2px;
  background:var(--accent);border-radius:2px 2px 0 0}
.tab:focus-visible{outline:2px solid rgba(37,99,235,.3);outline-offset:3px;border-radius:4px}
.pane{display:none;padding:4px clamp(16px,2.4vw,22px) 10px}
.pane.on{display:block;animation:fade .28s ease both}
@keyframes fade{from{opacity:0;transform:translateY(3px)}to{opacity:1;transform:none}}
#records{max-height:398px;overflow:auto}
.rec{display:grid;grid-template-columns:96px minmax(0,1fr) auto;gap:14px;align-items:center;
  padding:12px 0;border-bottom:1px solid var(--line2)}
.rec:last-child{border-bottom:0}
.rec .t{font-size:12px;color:var(--faint);font-variant-numeric:tabular-nums}
.rec .m{font-size:13px;color:var(--ink2);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.rec .b{display:inline-flex;align-items:center;gap:5px;font-size:11px;font-weight:500;
  padding:3px 9px;border-radius:99px;white-space:nowrap}
.rec .b i{width:5px;height:5px;border-radius:99px;background:currentColor;flex:none}
.rec .b.ok{color:#067647;background:#ecfdf3}
.rec .b.warn{color:#b54708;background:#fffaeb}
.rec .b.bad{color:#b42318;background:#fef3f2}
.empty{padding:38px 0;text-align:center;color:var(--faint);font-size:12.5px;line-height:1.9}
.tri{display:grid;grid-template-columns:repeat(3,1fr);gap:12px;padding:12px 0 14px}
.tri .x{padding:15px 16px;background:var(--soft);border:1px solid var(--line2);border-radius:12px}
.tri .n{font-size:27px;font-weight:600;letter-spacing:-.03em;color:var(--ink);font-variant-numeric:tabular-nums}
.tri .l{font-size:11.5px;color:var(--dim);margin-top:5px}
#logs{background:var(--soft);border:1px solid var(--line2);border-radius:12px;padding:13px 15px;margin:10px 0 14px;
  font-family:var(--mono);font-size:11.5px;line-height:1.7;color:var(--dim);max-height:340px;overflow:auto;
  white-space:pre-wrap;word-break:break-all}
#logs::-webkit-scrollbar,#records::-webkit-scrollbar{width:8px}
#logs::-webkit-scrollbar-thumb,#records::-webkit-scrollbar-thumb{background:#dfe3ea;border-radius:99px}
#logs::-webkit-scrollbar-track,#records::-webkit-scrollbar-track{background:transparent}

/* ---- foot ---- */
.foot{display:flex;justify-content:space-between;gap:12px;padding:22px 4px 0;
  font-size:11.5px;color:var(--faint);flex-wrap:wrap}
.foot .r{color:#c3c9d4}

/* ---- toast ---- */
#toast{position:fixed;left:50%;bottom:28px;transform:translate(-50%,12px);z-index:200;
  display:flex;align-items:center;gap:8px;padding:11px 16px;border-radius:10px;
  background:#101828;color:#fff;box-shadow:0 14px 34px -10px rgba(16,24,40,.45);
  font-size:12.5px;opacity:0;pointer-events:none;transition:opacity .22s,transform .22s;max-width:calc(100vw - 32px)}
#toast.show{opacity:1;transform:translate(-50%,0)}
#toast i{width:6px;height:6px;border-radius:99px;background:var(--accent);flex:none}

/* ---- responsive ---- */
@media(max-width:880px){
  .hero{grid-template-columns:1fr}
  .hr{border-left:0;border-top:1px solid var(--line2);flex-direction:column;gap:16px}
  .btn{width:100%}
}
@media(max-width:760px){
  .strip{grid-template-columns:1fr 1fr}
  .calarea{grid-template-columns:1fr;gap:22px}
  .cside{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));border-left:0;
    border-top:1px solid var(--line2);padding-left:0;padding-top:18px;gap:0}
  .cs{display:block;padding:0 12px;margin:0;border-bottom:0;border-left:1px solid var(--line2)}
  .cs:first-child{padding-left:0;border-left:0}
  .cs .v{font-size:18px;margin-top:6px}
  .tri{grid-template-columns:1fr 1fr}
  .tri .x:last-child{grid-column:1/3}
}
@media(max-width:560px){
  .mast{margin-bottom:14px}
  .meta{display:none}
  .hl{padding:18px}
  .hr{padding:18px}
  .cal{gap:5px}
  .wdays{gap:5px}
  .day{padding:5px 6px;font-size:10.5px;border-radius:7px;aspect-ratio:1/.9}
  .tabs{gap:18px}
  .rec{grid-template-columns:1fr auto;gap:3px 10px;padding:11px 0}
  .rec .t{grid-row:1;grid-column:1}
  .rec .m{grid-row:2;grid-column:1}
  .rec .b{grid-row:1/3;grid-column:2;align-self:center}
  .groups{gap:6px;margin-top:14px}
  .tri .n{font-size:22px}
}
@media(prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important}}
</style></head><body>
<div class="shell">

  <header class="mast">
    <div class="mid">
      <div class="logo">
        <svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l2.3 4.9 5.2.68-3.86 3.62 1.02 5.2L12 14.9l-4.66 2.5 1.02-5.2L4.5 8.58l5.2-.68L12 3z"/></svg>
      </div>
      <div>
        <div class="word">WorkBuddy</div>
        <div class="sub">每日签到</div>
      </div>
    </div>
    <div class="meta">
      <span class="dot"></span><b id="clock">--:--:--</b>
      <span style="color:#d0d5dd">·</span><span>自动值守</span>
      <a class="exit" href="/logout">退出</a>
    </div>
  </header>

  <section class="hero">
    <div class="hl">
      <div class="kick">积分余额</div>
      <div class="bal"><span class="n" id="bal">—</span><span class="u">分</span></div>
      <div class="groups" id="groups"></div>
    </div>
    <div class="hr">
      <div>
        <div class="st-label">今日状态</div>
        <div class="st-word warn" id="stWord">读取中</div>
        <div class="st-note" id="stNote">&nbsp;</div>
      </div>
      <div style="width:100%">
        <button class="btn" id="go" disabled>读取中</button>
        <div class="hint">上次 <span id="lastRun">—</span> · 下次 06:00</div>
      </div>
    </div>
  </section>

  <section class="strip">
    <div class="cell"><div class="k">连续签到</div><div class="v"><span id="streak">—</span><em>天</em></div></div>
    <div class="cell"><div class="k">活动累计</div><div class="v"><span id="actsum">—</span><em>分</em></div></div>
    <div class="cell"><div class="k">今日获得</div><div class="v"><span id="tcredit">—</span><em>分</em></div></div>
    <div class="cell"><div class="k">令牌剩余</div><div class="v"><span id="exp">—</span><em>天</em></div>
      <div class="track" id="expTrack"><i id="expBar"></i></div></div>
  </section>

  <section class="sect accs">
    <div class="sh">
      <div>
        <h2>账户池</h2>
        <div class="cap">已连接 <b id="accCount">—</b> 个账户 · 每日 06:00 全量签到</div>
      </div>
      <div class="acbtns">
        <button class="lbtn" id="accAll" type="button">全部签到</button>
        <button class="lbtn primary" id="accAdd" type="button">添加账户</button>
      </div>
    </div>
    <div class="acclist" id="acclist"><div class="empty">读取中</div></div>
  </section>

  <section class="sect">
    <div class="sh">
      <div>
        <h2>签到日历</h2>
        <div class="cap">本月已签到 <b id="heatcap">—</b></div>
      </div>
      <div class="calnav">
        <button id="prevM" type="button" aria-label="上一月">‹</button>
        <span class="ym" id="calYm">—</span>
        <button id="nextM" type="button" aria-label="下一月">›</button>
      </div>
    </div>
    <div class="calarea">
      <div class="calbox">
        <div class="wdays"><span>一</span><span>二</span><span>三</span><span>四</span><span>五</span><span>六</span><span>日</span></div>
        <div class="cal" id="cal"></div>
        <div class="legend">
          <span><i style="background:#2563eb"></i>已签到</span>
          <span><i style="background:#fafbfc;border:1px solid #eef0f4"></i>未签到</span>
          <span><i style="background:transparent;border:1px dashed #e4e7ec"></i>未到</span>
        </div>
      </div>
      <div class="cside">
        <div class="cs"><div class="k">本月签到</div><div class="v"><span id="hmMonth">—</span><em>天</em></div></div>
        <div class="cs"><div class="k">覆盖率</div><div class="v"><span id="hmRate">—</span><em>%</em></div></div>
        <div class="cs"><div class="k">最长连续</div><div class="v"><span id="hmMax">—</span><em>天</em></div></div>
      </div>
    </div>
  </section>

  <section class="tabsec">
    <div class="tabs">
      <button class="tab on" data-p="records">签到记录</button>
      <button class="tab" data-p="statspane">统计</button>
      <button class="tab" data-p="logspane">运行日志</button>
    </div>
    <div class="pane on" id="records"><div class="empty">读取中</div></div>
    <div class="pane" id="statspane">
      <div class="tri">
        <div class="x"><div class="n" id="st_total">—</div><div class="l">累计签到</div></div>
        <div class="x"><div class="n" id="st_month">—</div><div class="l">本月签到</div></div>
        <div class="x"><div class="n" id="st_rate">—</div><div class="l">成功率</div></div>
      </div>
    </div>
    <div class="pane" id="logspane"><pre id="logs">读取中</pre></div>
  </section>

  <footer class="foot"><span>WorkBuddy · 每日签到 · Cloudflare Worker</span><span class="r" id="refreshed">—</span></footer>
</div>
<div id="toast"><i></i><span id="toastText"></span></div>
<script>
var $ = function(id){ return document.getElementById(id); };
var CSRF = ${JSON.stringify(String(csrf || ''))};
function api(p){
  return fetch(p, {method: 'GET', credentials: 'same-origin'}).then(function(r){
    if (r.status === 401) { location.href = '/login'; throw new Error('未登录'); }
    return r.json();
  });
}
function post(p){
  return fetch(p, {method: 'POST', credentials: 'same-origin', headers: {'X-CSRF': CSRF}}).then(function(r){
    if (r.status === 401) { location.href = '/login'; throw new Error('未登录'); }
    return r.json();
  });
}
function esc(s){ return String(s == null ? '' : s).replace(/[&<>"]/g, function(c){ return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]; }); }
function fmt(n){ var v = Math.floor(Number(n) || 0); return v.toLocaleString('en-US'); }

function toast(msg, bad){
  var t = $('toast');
  $('toastText').textContent = msg;
  t.querySelector('i').style.background = bad ? 'var(--red)' : 'var(--accent)';
  t.classList.add('show');
  clearTimeout(toast._h);
  toast._h = setTimeout(function(){ t.classList.remove('show'); }, 3200);
}

function countUp(el, to){
  var start = performance.now(), dur = 780;
  function step(now){
    var k = Math.min(1, (now - start) / dur);
    var e = 1 - Math.pow(1 - k, 3);
    el.textContent = fmt(to * e);
    if (k < 1) requestAnimationFrame(step);
  }
  requestAnimationFrame(step);
}

document.querySelectorAll('.tab').forEach(function(tb){
  tb.onclick = function(){
    document.querySelectorAll('.tab').forEach(function(x){ x.classList.remove('on'); });
    document.querySelectorAll('.pane').forEach(function(x){ x.classList.remove('on'); });
    tb.classList.add('on');
    $(tb.dataset.p).classList.add('on');
  };
});

function recRow(r){
  var k = r.kind;
  var cls = (k === 'success' || k === 'already') ? 'ok' : (k === 'auth' || k === 'fail') ? 'bad' : 'warn';
  var label = k === 'success' ? '成功' : k === 'already' ? '已签' : k === 'auth' ? '已过期'
            : k === 'fail' ? '失败' : k === 'inactive' ? '未开启' : k === 'ended' ? '已结束' : '信息';
  var t = String(r.time || '');
  var short = t.length >= 16 ? t.slice(5, 16) : t;
  return '<div class="rec"><div class="t">' + esc(short) + '</div>'
       + '<div class="m">' + esc((r.account ? r.account + ' · ' : '') + r.message) + '</div>'
       + '<div class="b ' + cls + '"><i></i>' + label + '</div></div>';
}

function loadRecords(){
  return api('/api/records').then(function(d){
    var list = d.records || [];
    $('records').innerHTML = list.length
      ? list.map(recRow).join('')
      : '<div class="empty">暂无签到记录<br>等待首次自动签到</div>';
    var lr = $('lastRun');
    if (lr) lr.textContent = list.length && list[0].time ? String(list[0].time).slice(5, 16) : '—';
    if (d.stats) {
      $('st_total').textContent = d.stats.total;
      $('st_month').textContent = d.stats.month;
      $('st_rate').textContent = d.stats.rate + '%';
    }
  }).catch(function(){ $('records').innerHTML = '<div class="empty">记录读取失败</div>'; });
}
function loadLogs(){
  return api('/api/logs').then(function(l){ $('logs').textContent = l.logs || '(暂无日志)'; })
    .catch(function(){ $('logs').textContent = '(日志读取失败)'; });
}

// 月历热力图：7 列 = 周一~周日，行 = 周，每格带日期
var calOffset = 0, calStatus = null;
function renderHeat(s){
  if (s) calStatus = s; else s = calStatus || {};
  var set = {};
  (s.checkin_dates || []).forEach(function(d){ set[d] = 1; });
  function ymd(d){ return d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2) + '-' + ('0' + d.getDate()).slice(-2); }

  var now = new Date();
  var today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  var todayKey = ymd(today);

  // 当前查看的月份：offset=0 为本月，负数往前翻
  var view = new Date(today.getFullYear(), today.getMonth() + calOffset, 1);
  var y = view.getFullYear(), m = view.getMonth();
  var lead = (new Date(y, m, 1).getDay() + 6) % 7;        // 该月 1 号距周一几天
  var total = new Date(y, m + 1, 0).getDate();            // 该月天数，自动适配 28/29/30/31

  var cells = [], monthDays = 0, i;
  for (i = 0; i < lead; i++) cells.push('<div class="day pad"></div>');

  for (i = 1; i <= total; i++){
    var dt = new Date(y, m, i);
    var key = ymd(dt);
    var future = dt.getTime() > today.getTime();
    var on = !!set[key];
    if (on) monthDays++;
    var cls = 'day' + (on ? ' on' : '') + (future ? ' fut' : '') + (key === todayKey ? ' tdy' : '');
    cells.push('<div class="' + cls + '" style="animation-delay:' + (i * 7) + 'ms" title="'
      + key + (future ? ' · 未到' : (on ? ' · 已签到' : ' · 未签到')) + '"><span>' + i + '</span></div>');
  }
  $('cal').innerHTML = cells.join('');
  $('calYm').textContent = y + '年' + (m + 1) + '月';
  $('heatcap').textContent = monthDays + ' 天 / 共 ' + total + ' 天'
    + (s && s.checkin_dates_inferred ? '（按连续天数推算）' : '');
  $('prevM').disabled = calOffset <= -24;
  $('nextM').disabled = calOffset >= 0;

  // 历史最长连续
  var keys = [], kk;
  for (kk in set) if (set.hasOwnProperty(kk)) keys.push(kk);
  keys.sort();
  var best = 0, run = 0, prev = null;
  keys.forEach(function(k){
    var d = new Date(k + 'T00:00:00');
    run = (prev && (d - prev) === 864e5) ? run + 1 : 1;
    if (run > best) best = run;
    prev = d;
  });

  $('hmMonth').textContent = monthDays;
  $('hmMax').textContent = best || 0;
  $('hmRate').textContent = total ? Math.round(monthDays / total * 100) : 0;
}

$('prevM').onclick = function(){
  if (calOffset <= -24) return;
  calOffset--; renderHeat(calStatus);
};
$('nextM').onclick = function(){
  if (calOffset >= 0) return;
  calOffset++; renderHeat(calStatus);
};

function load(){
  return api('/api/status').then(function(s){
    renderAccounts(s);

    if (s.connected === false) { $('bal').textContent = '—'; }
    else { countUp($('bal'), Number(s.balance) || 0); }

    var g = (s.groups || []).filter(function(x){ return x && x.name; });
    $('groups').innerHTML = g.length
      ? g.map(function(x){
          return '<span class="g"><span class="gn">' + esc(x.name) + '</span>'
               + '<span class="gv">' + fmt(x.remain) + '</span></span>';
        }).join('')
      : '<span class="g"><span class="gn">暂无分组数据</span></span>';

    $('streak').textContent = s.streak_days != null ? s.streak_days : '—';
    $('actsum').textContent = s.total_credits != null ? fmt(s.total_credits) : '—';

    var word = $('stWord'), note = $('stNote'), go = $('go'), tc = $('tcredit');
    if (s.connected === false){
      word.className = 'st-word bad'; word.textContent = '账号未连接';
      note.textContent = '执行 node wb-bind.cjs 自动授权并同步';
      go.disabled = true; go.textContent = '不可用';
      tc.textContent = '—';
    } else if (s.expired){
      word.className = 'st-word bad'; word.textContent = '凭据已过期';
      note.textContent = '需要重新导出 accessToken';
      go.disabled = true; go.textContent = '不可用';
      tc.textContent = '—';
    } else if (s.today_checked_in){
      word.className = 'st-word ok'; word.textContent = '今日已签到';
      note.textContent = '+' + (s.today_credit || 0) + ' 分已入账 · 连续 ' + (s.streak_days || 0) + ' 天';
      go.disabled = true; go.textContent = '已完成';
      tc.textContent = s.today_credit != null ? fmt(s.today_credit) : '—';
    } else if (!s.active){
      word.className = 'st-word warn'; word.textContent = '活动未开启';
      note.textContent = s.activity_name || '当前没有进行中的签到活动';
      go.disabled = true; go.textContent = '不可用';
      tc.textContent = '—';
    } else {
      word.className = 'st-word warn'; word.textContent = '今日待签到';
      note.textContent = '点击右侧按钮立即完成';
      go.disabled = false; go.textContent = '立即签到';
      tc.textContent = '—';
    }

    var exp = $('exp'), bar = $('expBar'), track = $('expTrack');
    if (s.expired){
      exp.textContent = '0'; bar.style.width = '100%'; track.className = 'track low';
    } else if (s.token_exp){
      var days = Math.floor((s.token_exp - Date.now()) / 864e5);
      if (days < 0) days = 0;
      exp.textContent = days;
      bar.style.width = Math.max(2, Math.min(100, days / 30 * 100)) + '%';
      track.className = 'track' + (days < 7 ? ' low' : '');
    } else {
      exp.textContent = '—'; bar.style.width = '0';
    }

    renderHeat(s);
    $('refreshed').textContent = '刷新 ' + new Date().toLocaleTimeString('zh-CN', {hour12: false});
    return Promise.all([loadRecords(), loadLogs()]);
  }).catch(function(e){
    $('stWord').className = 'st-word bad';
    $('stWord').textContent = '连接失败';
    $('stNote').textContent = '无法读取签到状态';
    $('go').disabled = true; $('go').textContent = '不可用';
  });
}

var authState = null, authTimer = null, authDeadline = 0;

var ACCLIST = [];

function fmtStamp(ms){
  if (!ms) return '—';
  return new Date(ms).toLocaleString('zh-CN', {hour12:false, month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit'});
}

function renderAccounts(s){
  var list = (s && s.accounts) || [];
  ACCLIST = list;
  $('accCount').textContent = list.length;
  if (!list.length){
    $('acclist').innerHTML = '<div class="empty">还没有账户。点右上「添加账户」，扫码授权后自动绑定。</div>';
    return;
  }
  var cur = (s.link && s.link.id) || '';
  $('acclist').innerHTML = list.map(function(a){
    var left = a.refreshExpiresAt
      ? Math.max(0, Math.floor((a.refreshExpiresAt - Date.now()) / 864e5))
      : (a.expiresAt ? Math.max(0, Math.floor((a.expiresAt - Date.now()) / 864e5)) : null);
    var dot = a.needAuth ? 'bad' : (left != null && left <= 3 ? 'warn' : 'ok');
    var bits = [a.uid || ''];
    if (left != null) bits.push('续期权 ' + left + ' 天');
    if (a.needAuth) bits.push('需重新授权');
    var isCur = a.id === cur;
    return '<div class="accrow ' + (isCur ? 'on' : '') + '">'
      + '<span class="ad ' + dot + '"></span>'
      + '<div class="abody"><div class="an">' + esc(a.name || a.account || '账户') + '</div>'
      + '<div class="au">' + esc(bits.join(' · ')) + '</div></div>'
      + '<div class="ax">' + (isCur ? '<span class="tag cur">当前</span>'
          : '<button class="mini" data-sw="' + a.id + '" type="button">切换</button>')
      + '<button class="mini del" data-del="' + a.id + '" type="button">移除</button></div></div>';
  }).join('');

  Array.prototype.forEach.call(document.querySelectorAll('[data-sw]'), function(b){
    b.onclick = function(){
      b.disabled = true;
      post('/api/accounts/switch?id=' + encodeURIComponent(b.dataset.sw))
        .then(function(){ toast('已切换账户'); load(); })
        .catch(function(){ b.disabled = false; toast('切换失败', true); });
    };
  });
  Array.prototype.forEach.call(document.querySelectorAll('[data-del]'), function(b){
    b.onclick = function(){
      if (!confirm('确定移除该账户？令牌会从服务器删除。')) return;
      b.disabled = true;
      post('/api/accounts/delete?id=' + encodeURIComponent(b.dataset.del))
        .then(function(){ toast('已移除'); load(); })
        .catch(function(){ b.disabled = false; toast('移除失败', true); });
    };
  });
}

function startAuth(){
  var btn = $('accAdd');
  btn.disabled = true; btn.textContent = '等待确认';
  post('/api/auth/start').then(function(d){
    if (!d.authUrl) throw new Error(d.error || '申请登录态失败');
    authState = d.state;
    authDeadline = Date.now() + 5 * 60000;
    var w = window.open(d.authUrl, '_blank', 'noopener,noreferrer');
    toast(w ? '已打开登录页，扫码或登录后自动绑定' : '请允许弹窗，或手动打开登录页');
    if (!w) $('acclist').insertAdjacentHTML('afterbegin',
      '<div class="accrow"><div class="abody"><div class="an">等待授权</div>'
      + '<div class="au"><a href="' + esc(d.authUrl) + '" target="_blank" rel="noopener noreferrer">点此打开 WorkBuddy 登录页</a></div></div></div>');
    pollAuth();
  }).catch(function(e){
    toast(e.message || '授权初始化失败', true);
    btn.disabled = false; btn.textContent = '添加账户';
  });
}

function pollAuth(){
  clearTimeout(authTimer);
  if (!authState) return;
  if (Date.now() > authDeadline){
    authState = null;
    $('accAdd').disabled = false; $('accAdd').textContent = '添加账户';
    toast('授权超时，可重试', true);
    return;
  }
  post('/api/auth/poll?state=' + encodeURIComponent(authState)).then(function(d){
    if (d.status === 'ok'){
      authState = null;
      toast('授权成功：' + (d.account || d.uid || '账户已绑定'));
      $('accAdd').disabled = false; $('accAdd').textContent = '添加账户';
      load();
      return;
    }
    if (d.status === 'fail'){
      authState = null;
      $('accAdd').disabled = false; $('accAdd').textContent = '添加账户';
      toast(d.error || '授权失败', true);
      return;
    }
    authTimer = setTimeout(pollAuth, 2500);
  }).catch(function(){
    authTimer = setTimeout(pollAuth, 4000);
  });
}

$('accAdd').onclick = startAuth;
$('accAll').onclick = function(){
  var b = $('accAll');
  b.disabled = true; b.textContent = '签到中';
  post('/api/checkin?scope=all').then(function(r){
    var list = (r && r.results) || [];
    var ok = list.filter(function(x){ return x.kind === 'success' || x.kind === 'already'; }).length;
    toast('已处理 ' + list.length + ' 个账户，成功 ' + ok + ' 个', ok !== list.length);
    b.disabled = false; b.textContent = '全部签到';
    load();
  }).catch(function(){ toast('签到请求失败', true); b.disabled = false; b.textContent = '全部签到'; });
};

$('go').onclick = function(){
  var b = $('go');
  b.disabled = true; b.textContent = '签到中';
  post('/api/checkin').then(function(r){
    var ok = r && (r.kind === 'success' || r.kind === 'already');
    toast(r && r.message ? r.message : '已提交', !ok);
    if (ok){
      setTimeout(function(){ load(); }, 400);
    } else {
      b.disabled = false; b.textContent = '立即签到';
      loadRecords();
    }
  }).catch(function(){
    toast('签到请求失败', true);
    b.disabled = false; b.textContent = '立即签到';
  });
};

function tick(){ $('clock').textContent = new Date().toLocaleTimeString('zh-CN', {hour12: false}); }
tick(); setInterval(tick, 1000);
load(); setInterval(load, 60000);
</script></body></html>`;
}

// ---------- 登录页 ----------
function loginHtml(msg, hasTotp) {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="robots" content="noindex,nofollow">
<title>WorkBuddy 每日签到 · 登录</title>
<style>
*{box-sizing:border-box;margin:0;padding:0}
:root{--ink:#101828;--ink2:#475467;--dim:#667085;--line:#e4e7ec;--bg:#f6f7f9;--accent:#2563eb;--red:#f04438}
body{min-height:100dvh;display:grid;place-items:center;padding:24px;background:var(--bg);
  font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;
  color:var(--ink);-webkit-font-smoothing:antialiased}
.card{width:100%;max-width:352px;background:#fff;border:1px solid var(--line);border-radius:16px;
  padding:30px 26px;box-shadow:0 18px 40px -22px rgba(16,24,40,.22)}
.brand{display:flex;align-items:center;gap:10px;margin-bottom:22px}
.logo{width:34px;height:34px;border-radius:10px;display:grid;place-items:center;color:#fff;
  background:linear-gradient(135deg,#2563eb,#4f7dfb);box-shadow:0 4px 12px -4px rgba(37,99,235,.45)}
.brand b{font-size:14px;letter-spacing:-.01em;display:block}
.brand span{font-size:11.5px;color:var(--dim)}
h1{font-size:17px;letter-spacing:-.02em;margin-bottom:6px}
.sub{font-size:12.5px;color:var(--dim);margin-bottom:20px}
label{display:block;font-size:12px;color:var(--ink2);font-weight:500;margin-bottom:7px}
input{width:100%;height:42px;padding:0 12px;border:1px solid var(--line);border-radius:10px;
  font:14px/1 inherit;color:var(--ink);background:#fff;transition:border-color .15s,box-shadow .15s}
input:focus{outline:0;border-color:#93b4fd;box-shadow:0 0 0 3px rgba(37,99,235,.12)}
.field{margin-bottom:14px}
button{width:100%;height:42px;margin-top:6px;border:0;border-radius:10px;color:#fff;cursor:pointer;
  font:600 13.5px/1 inherit;background:var(--accent);transition:background .15s,transform .1s}
button:hover{background:#1d4fd8}
button:active{transform:translateY(1px)}
.err{margin-bottom:14px;padding:9px 11px;border-radius:9px;background:#fef3f2;
  border:1px solid #fecdca;color:#b42318;font-size:12px}
.note{margin-top:18px;font-size:11px;color:#98a2b3;text-align:center;line-height:1.6}
</style></head><body>
<form class="card" method="post" action="/login" autocomplete="off">
  <div class="brand">
    <div class="logo"><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l2.3 4.9 5.2.68-3.86 3.62 1.02 5.2L12 14.9l-4.66 2.5 1.02-5.2L4.5 8.58l5.2-.68L12 3z"/></svg></div>
    <div><b>WorkBuddy</b><span>每日签到 · 控制台</span></div>
  </div>
  <h1>需要登录</h1>
  <div class="sub">该面板包含账号凭据，仅限本人访问。</div>
  ${msg ? '<div class="err">' + msg + '</div>' : ''}
  <div class="field">
    <label for="p">访问口令</label>
    <input id="p" name="password" type="password" required autofocus autocomplete="current-password" placeholder="输入你的口令">
  </div>
  ${hasTotp ? '<div class="field"><label for="c">两步验证码</label><input id="c" name="code" inputmode="numeric" pattern="[0-9]*" maxlength="6" placeholder="6 位动态码"></div>' : ''}
  <button type="submit">登录</button>
  <div class="note">口令错误 8 次将锁定 15 分钟<br>会话 7 天有效，仅本设备</div>
</form>
</body></html>`;
}

// ---------- Worker 入口 ----------
export default {
  // 定时触发：逐个账户续期 + 签到
  async scheduled(event, env, ctx) {
    const list = await allAccounts(env);
    if (!list.length) {
      await appendLog(env, 'ERROR: 账户池为空，跳过本次签到（面板扫码添加账户）');
      return;
    }
    const delay = Math.floor(Math.random() * 5000);
    await new Promise((r) => setTimeout(r, delay));

    for (const original of list) {
      let acct = original;
      try {
        acct = await refreshAccount(env, acct);
        if (acct.needAuth) {
          await appendLog(env, `${tag(acct)}AUTH(过期): refreshToken 已失效，需重新授权`);
          continue;
        }
        const res = await runCheckin(acct);
        await appendLog(env, `${tag(acct)}${res.kind.toUpperCase()}: ${res.message}`);
      } catch (e) {
        const kind = e.code === 'AUTH' ? 'AUTH(过期)' : 'ERROR';
        await appendLog(env, `${tag(acct)}${kind}: ${e.message}`);
      }
    }
  },

  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const method = request.method;
    const html = (body, status = 200, extra = {}) =>
      new Response(body, {
        status,
        headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', ...extra },
      });

    // ---- 登录页 ----
    if (url.pathname === '/login') {
      const hasTotp = !!env.TOTP_SECRET;
      if (method !== 'POST') return html(loginHtml('', hasTotp));

      if (await loginBlocked(env, request)) {
        return html(loginHtml('尝试次数过多，请 15 分钟后再试', hasTotp), 429);
      }
      let form;
      try {
        form = await request.formData();
      } catch {
        return html(loginHtml('请求格式不正确', hasTotp), 400);
      }
      const pw = String(form.get('password') || '');
      const code = String(form.get('code') || '');
      const passOk = await verifyPassword(env, pw);
      const totpOk = await verifyTotp(env, code);
      if (!passOk || !totpOk) {
        const n = await bumpLoginFail(env, request);
        return html(loginHtml(`口令或验证码不正确（连续失败 ${n} 次）`, hasTotp), 401);
      }
      await clearLoginFail(env, request);
      const s = await issueSession(env);
      const headers = new Headers({ Location: '/', 'Cache-Control': 'no-store' });
      headers.append('Set-Cookie', sessCookie(s.token));
      headers.append('Set-Cookie', csrfSetCookie(s.csrf));
      return new Response(null, { status: 303, headers });
    }

    // ---- 登出 ----
    if (url.pathname === '/logout') {
      const headers = new Headers({ Location: '/login', 'Cache-Control': 'no-store' });
      headers.append('Set-Cookie', clearCookies());
      headers.append('Set-Cookie', `${CSRF_COOKIE}=; Path=/; Secure; SameSite=Lax; Max-Age=0`);
      return new Response(null, { status: 303, headers });
    }

    // ---- 本地脚本通道：只认同步密钥，不依赖会话 ----
    if (url.pathname === '/api/sync') {
      if (method !== 'POST') return json({ error: '请用 POST' }, 405);
      const key = request.headers.get('X-Sync-Key') || '';
      if (!env.SYNC_KEY || !timingSafeEqualStr(key, env.SYNC_KEY)) {
        return json({ error: '同步密钥不匹配' }, 403);
      }
      let body;
      try {
        body = await request.json();
      } catch {
        return json({ error: '请求体不是合法 JSON' }, 400);
      }
      const uid = String(body.uid || '').trim();
      const accessToken = String(body.accessToken || '').trim();
      const claims = jwtClaims(accessToken);
      if (!accessToken || !claims.sub || !claims.exp || claims.exp * 1000 < Date.now()) {
        return json({ error: 'accessToken 无效或已过期' }, 400);
      }
      if (uid && uid !== claims.sub) return json({ error: 'uid 与令牌不匹配' }, 400);
      const expiresAt = Number(body.expiresAt) || claims.exp * 1000;
      const acct = await upsertAccount(env, {
        uid: uid || claims.sub,
        accessToken,
        domain: body.domain || 'www.workbuddy.cn',
        refreshToken: body.refreshToken || '',
        expiresAt,
        refreshExpiresAt: Number(body.refreshExpiresAt) || 0,
        syncedAt: Date.now(),
        source: 'local',
        account: String(body.label || '').slice(0, 24),
        client: String(body.client || '').slice(0, 40),
        needAuth: false,
      });
      await appendLog(env, `${tag(acct)}SYNC: 凭据已同步（剩 ${daysLeft(expiresAt)} 天）`);
      return json({ ok: true, id: acct.id, expiresAt, syncedAt: acct.syncedAt });
    }

    // ---- 会话校验 ----
    const sess = await readSession(request, env);
    if (!sess) {
      if (url.pathname.startsWith('/api/')) return json({ error: '未登录' }, 401);
      return Response.redirect(url.origin + '/login', 302);
    }
    // 写操作：CSRF 双提交 + 同源
    if (method !== 'GET' && method !== 'HEAD' && !csrfOk(request)) {
      return json({ error: 'CSRF 校验失败，请刷新页面重试' }, 403);
    }

    // ---- 账户池 ----
    if (url.pathname === '/api/accounts') {
      const [list, active] = await Promise.all([allAccounts(env), activeAccount(env)]);
      return json({
        active: active ? active.id : '',
        accounts: list.map((a) => ({
          id: a.id,
          name: a.name || a.account || maskUid(a.uid),
          account: a.account || '',
          uid: maskUid(a.uid),
          source: a.source || '',
          expiresAt: a.expiresAt,
          refreshExpiresAt: a.refreshExpiresAt,
          syncedAt: a.syncedAt,
          needAuth: !!a.needAuth,
        })),
      });
    }

    if (url.pathname === '/api/accounts/switch' && method === 'POST') {
      const id = url.searchParams.get('id') || '';
      const list = await listIndex(env);
      if (!list.some((a) => a.id === id)) return json({ error: '账户不存在' }, 404);
      await env.LOGS.put(ACTIVE_KEY, id);
      return json({ ok: true, active: id });
    }

    if (url.pathname === '/api/accounts/delete' && method === 'POST') {
      const id = url.searchParams.get('id') || '';
      const list = await listIndex(env);
      const hit = list.find((a) => a.id === id);
      if (!hit) return json({ error: '账户不存在' }, 404);
      await deleteAccount(env, id);
      await appendLog(env, `[${hit.name}] 已移除账户`);
      return json({ ok: true });
    }

    // ---- 扫码授权 ----
    if (url.pathname === '/api/auth/start') {
      try {
        const r = await pluginFetch(env, '/v2/plugin/auth/state?platform=workbuddy', { noAuth: true });
        const d = r.json?.data;
        if (r.json?.code !== 0 || !d?.state) {
          return json({ error: `申请登录态失败 code=${r.json?.code} ${r.json?.msg || ''}` }, 502);
        }
        return json({ ok: true, state: d.state, authUrl: d.authUrl });
      } catch (e) {
        return json({ error: '无法连接授权服务: ' + e.message }, 502);
      }
    }

    if (url.pathname === '/api/auth/poll') {
      const state = url.searchParams.get('state') || '';
      if (!state) return json({ error: '缺少 state' }, 400);
      try {
        const r = await pluginFetch(
          env,
          `/v2/plugin/auth/token?state=${encodeURIComponent(state)}`,
          { method: 'GET', noAuth: true }
        );
        const j = r.json || {};
        if (j.code === 11217) return json({ status: 'pending' });
        if (j.code === 0 && j.data?.accessToken) {
          const acct = await saveTokens(env, j.data, { source: 'qr' });
          await appendLog(env, `${tag(acct)}AUTH: 授权完成（剩 ${daysLeft(acct.expiresAt)} 天）`);
          return json({ status: 'ok', id: acct.id, account: acct.account, uid: maskUid(acct.uid), expiresAt: acct.expiresAt });
        }
        return json({ status: 'fail', error: `code=${j.code} ${j.msg || ''}` }, 400);
      } catch (e) {
        return json({ status: 'fail', error: e.message }, 502);
      }
    }

    // ---- 状态（当前账户） ----
    if (url.pathname === '/api/status') {
      let acct = await activeAccount(env);
      if (!acct) return json({ connected: false, expired: true, link: { connected: false }, accounts: [] });
      acct = await refreshAccount(env, acct);
      const [st, bal] = await Promise.all([
        fetchStatus(acct).catch((e) => (e.code === 'AUTH' ? { expired: true } : { expired: false, error: e.message })),
        fetchBalance(acct).catch((e) => (e.code === 'AUTH' ? { expired: true } : { expired: false })),
      ]);
      const inf = inferDates(st);
      const list = await listIndex(env);
      return json({
        ...st,
        checkin_dates: inf.dates,
        checkin_dates_inferred: inf.inferred,
        balance: bal.balance,
        groups: bal.groups,
        token_exp: tokenExp(acct.accessToken),
        accounts: list,
        link: {
          connected: true,
          id: acct.id,
          source: acct.source === 'local' ? 'local' : acct.source || 'qr',
          account: acct.account || '',
          name: acct.name || '',
          domain: acct.domain || 'www.workbuddy.cn',
          expiresAt: acct.expiresAt || tokenExp(acct.accessToken),
          refreshExpiresAt: acct.refreshExpiresAt || 0,
          syncedAt: acct.syncedAt || 0,
          needAuth: !!acct.needAuth,
        },
      });
    }

    // ---- 签到（当前账户，或 ?scope=all 全量） ----
    if (url.pathname === '/api/checkin') {
      if (method !== 'POST') return json({ error: '请用 POST' }, 405);
      const scope = url.searchParams.get('scope') || 'active';
      const targets = scope === 'all' ? await allAccounts(env) : [await activeAccount(env)].filter(Boolean);
      if (!targets.length) return json({ kind: 'error', message: '账户池为空，请先添加账户' }, 400);
      const results = [];
      for (const original of targets) {
        let acct = original;
        try {
          acct = await refreshAccount(env, acct);
          if (acct.needAuth) {
            results.push({ id: acct.id, name: acct.name, kind: 'auth', message: '需要重新授权' });
            await appendLog(env, `${tag(acct)}AUTH(过期): 需重新授权`);
            continue;
          }
          const r = await runCheckin(acct);
          await appendLog(env, `${tag(acct)}${r.kind.toUpperCase()}: ${r.message}`);
          results.push({ id: acct.id, name: acct.name, ...r });
        } catch (e) {
          const kind = e.code === 'AUTH' ? 'auth' : 'error';
          await appendLog(env, `${tag(acct)}${kind === 'auth' ? 'AUTH(过期)' : 'ERROR'}: ${e.message}`);
          results.push({ id: acct.id, name: acct.name, kind, message: e.message });
        }
      }
      return json(results.length === 1 ? results[0] : { results });
    }

    if (url.pathname === '/api/logs') return json({ logs: await readLogs(env) });

    if (url.pathname === '/api/records') {
      const all = (await env.LOGS.get(LOG_KEY)) || '';
      const records = parseRecords(all);
      return json({ records: records.slice(0, 40), stats: computeStats(records) });
    }

    if (url.pathname === '/') {
      const csrf = getCookie(request, CSRF_COOKIE);
      return new Response(panelHtml(csrf), {
        headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
      });
    }

    return new Response('not found', { status: 404 });
  },
};
