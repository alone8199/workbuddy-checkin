#!/usr/bin/env node
// wb-bind.cjs — WorkBuddy 账号授权与凭据自动同步
//
// 作用：从本机 WorkBuddy 客户端的加密存储中读取当前 accessToken（含 refreshToken 元信息），
//       离线解密后自动推送到 Cloudflare Worker，由 Worker 长期托管并执行每日签到。
//       全程不需要手工复制 token、不需要 wrangler secret put。
//
// 用法：
//   node wb-bind.cjs                    读取本机凭据并推送到 Worker（凭据过期会自动拉起客户端登录）
//   node wb-bind.cjs --check            只看本机凭据状态，不推送
//   node wb-bind.cjs --url <URL> --key <SYNC_KEY>   指定 Worker 地址与同步密钥（会记住）
//   node wb-bind.cjs --no-login         凭据过期时不自动拉起客户端
//   node wb-bind.cjs --watch 6          每 6 小时自动同步一次（前台常驻）
//   node wb-bind.cjs --install          注册 Windows 计划任务（每 3 天自动同步，勿需常驻）
//   node wb-bind.cjs --uninstall        删除计划任务
//
// 环境变量：WB_WORKER_URL / WB_SYNC_KEY / WB_SECRET(可覆盖内置静态密钥)
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync, spawn } = require('child_process');

const ROOT = __dirname;
const CONF = path.join(ROOT, '.cache', 'bind.json');
const TASK_NAME = 'WorkBuddyCheckinSync';
const DEFAULT_URL = 'https://wb-checkin.mayun6943.workers.dev';

// 客户端 at-rest 静态密钥（应用内常量，用于本地字段解封）
const AT_REST_SECRET = process.env.WB_SECRET || 'Sik9U5aXhCdwTVEwsEySDOmDoB9r9ntFxHF1fst9LQI=';

const argv = process.argv.slice(2);
const has = (f) => argv.includes(f);
const argOf = (f) => { const i = argv.indexOf(f); return i > -1 ? argv[i + 1] : undefined; };

const log = (m) => console.log(m);
const die = (m) => { console.error('ERROR: ' + m); process.exit(1); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- 配置 ----------
function loadConf() {
  try { return JSON.parse(fs.readFileSync(CONF, 'utf8')); } catch { return {}; }
}
function saveConf(o) {
  fs.mkdirSync(path.dirname(CONF), { recursive: true });
  fs.writeFileSync(CONF, JSON.stringify(o, null, 2));
}
function resolveTarget() {
  const c = loadConf();
  const url = argOf('--url') || process.env.WB_WORKER_URL || c.url || DEFAULT_URL;
  const key = argOf('--key') || process.env.WB_SYNC_KEY || c.key || '';
  if (argOf('--url') || argOf('--key')) saveConf({ ...c, url, key: key || c.key || '' });
  return { url: url.replace(/\/+$/, ''), key };
}

// ---------- 定位 auth 文件 ----------
function authCandidates() {
  const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const out = [
    path.join(local, 'CodeBuddyExtension', 'Data', 'Public', 'auth', 'workbuddy-desktop.info'),
    path.join(local, 'CodeBuddyExtension', 'Data', 'Public', 'auth', 'workbuddy.info'),
    path.join(local, 'WorkBuddy', 'auth', 'workbuddy-desktop.info'),
    path.join(os.homedir(), '.workbuddy', 'auth', 'workbuddy-desktop.info'),
  ];
  return out.filter((p) => { try { return fs.statSync(p).isFile(); } catch { return false; } });
}
function authFile() {
  const list = authCandidates();
  if (!list.length) return null;
  // 取最近修改的那个（客户端写入最新的就是当前有效凭据）
  return list.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];
}

// ---------- 离线解密（sym-v1 字段封套） ----------
const u32 = (n) => { const b = Buffer.allocUnsafe(4); b.writeUInt32BE(n); return b; };
const lp = (s) => { const b = Buffer.from(s, 'utf8'); return Buffer.concat([u32(b.length), b]); };
const AAD_MAGIC = Buffer.from('WB-AAD\0', 'ascii');

function buildAad(keyId, suite) {
  return Buffer.concat([
    AAD_MAGIC,
    Buffer.from([1]),
    lp('WBEV1'),          // framing = field
    lp('sym-v1'),         // mode
    u32(suite || 1),
    lp(keyId),
    Buffer.from([2]),     // framing tag: field
    Buffer.from([0]),     // sequence 缺省
    Buffer.from([0]),     // final 缺省
  ]);
}

function unseal(wrapper) {
  if (typeof wrapper === 'string') return wrapper;           // 未加密，直接就是明文
  if (!wrapper || wrapper.$wbEncrypted !== 1 || !wrapper.envelope) throw new Error('不是字段封套');
  const env = JSON.parse(Buffer.from(wrapper.envelope, 'base64').toString('utf8'));
  const key = crypto.createHash('sha256').update(AT_REST_SECRET, 'utf8').digest();
  const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(env.nonce, 'base64'), { authTagLength: 16 });
  d.setAAD(buildAad(env.keyId, env.suite));
  d.setAuthTag(Buffer.from(env.authTag, 'base64'));
  return Buffer.concat([d.update(Buffer.from(env.ciphertext, 'base64')), d.final()]).toString('utf8');
}

function tokenExp(token) {
  try {
    const p = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
    return (p.exp || 0) * 1000;
  } catch { return 0; }
}

function readLocal() {
  const file = authFile();
  if (!file) return { error: '未找到客户端 auth 文件（本机未安装或从未登录 WorkBuddy）' };
  let info;
  try { info = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return { error: 'auth 文件解析失败: ' + e.message }; }

  const auth = info.auth || {};
  let accessToken, refreshToken = '';
  try { accessToken = unseal(auth.accessToken); } catch (e) { return { error: 'accessToken 解密失败: ' + e.message }; }
  try { if (auth.refreshToken) refreshToken = unseal(auth.refreshToken); } catch {}

  const uid = (info.account && info.account.uid) || '';
  const domain = auth.domain || 'www.workbuddy.cn';
  const exp = Number(auth.expiresAt) || tokenExp(accessToken);
  return {
    file, uid, accessToken, refreshToken, domain,
    expiresAt: exp,
    refreshExpiresAt: Number(auth.refreshExpiresAt) || 0,
    mtime: fs.statSync(file).mtime,
  };
}

// ---------- 客户端拉起（登录弹窗） ----------
function findClient() {
  if (process.env.WORKBUDDY_EXE && fs.existsSync(process.env.WORKBUDDY_EXE)) return process.env.WORKBUDDY_EXE;
  const cands = [
    'D:/WB/WorkBuddy/WorkBuddy.exe',
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'WorkBuddy', 'WorkBuddy.exe'),
    path.join(process.env.ProgramFiles || '', 'WorkBuddy', 'WorkBuddy.exe'),
  ];
  for (const p of cands) { try { if (fs.statSync(p).isFile()) return p; } catch {} }
  return null;
}

function running() {
  try {
    const out = execFileSync('tasklist', ['/FI', 'IMAGENAME eq WorkBuddy.exe', '/NH'], { encoding: 'utf8' });
    return out.includes('WorkBuddy.exe');
  } catch { return false; }
}

async function waitForFresh(before, maxMs = 240000) {
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    const cur = readLocal();
    if (!cur.error && cur.mtime > before) return cur;
    await sleep(2000);
  }
  return readLocal();
}

async function withLogin(prev) {
  const exe = findClient();
  if (!exe) die('凭据已过期，且未找到 WorkBuddy 客户端。请手动打开 WorkBuddy 登录后重跑。');
  log('凭据不可用，正在打开 WorkBuddy 供你登录（登录完成后会自动继续）…');
  if (!running()) {
    spawn(exe, [], { detached: true, stdio: 'ignore', cwd: path.dirname(exe) }).unref();
  }
  const after = await waitForFresh(prev.mtime);
  if (after.error || !(after.expiresAt > Date.now())) die('等待登录超时。请在 WorkBuddy 中完成登录后重跑本脚本。');
  log('检测到新的登录凭据。');
  return after;
}

// ---------- 推送 ----------
async function push(rec, target) {
  if (!target.key) die('缺少同步密钥。请先执行：node wb-bind.cjs --url <你的Worker地址> --key <SYNC_KEY>');
  const res = await fetch(target.url + '/api/sync', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Sync-Key': target.key },
    body: JSON.stringify({
      uid: rec.uid,
      accessToken: rec.accessToken,
      refreshToken: rec.refreshToken,
      domain: rec.domain,
      expiresAt: rec.expiresAt,
      refreshExpiresAt: rec.refreshExpiresAt,
      client: 'wb-bind/' + os.hostname(),
      label: os.hostname(),
    }),
  });
  let body = {};
  try { body = await res.json(); } catch {}
  if (!res.ok || !body.ok) throw new Error(`HTTP ${res.status} ${body.error || body.message || ''}`.trim());
  return body;
}

function describe(rec) {
  const left = rec.expiresAt ? Math.floor((rec.expiresAt - Date.now()) / 864e5) : null;
  const lines = [
    `凭据文件: ${rec.file}`,
    `账号 uid : ${rec.uid || '(缺失)'}`,
    `域      : ${rec.domain}`,
    `到期     : ${rec.expiresAt ? new Date(rec.expiresAt).toLocaleString('zh-CN', { hour12: false }) : '未知'}`
      + (left != null ? `（剩 ${Math.max(0, left)} 天）` : ''),
    `refresh  : ${rec.refreshToken ? '已取得' : '无'}`
      + (rec.refreshExpiresAt ? `，续期权到期 ${new Date(rec.refreshExpiresAt).toLocaleString('zh-CN', { hour12: false })}` : ''),
  ];
  return lines.join('\n');
}

// ---------- 计划任务 ----------
function installTask() {
  const node = process.execPath;
  const script = path.join(ROOT, 'wb-bind.cjs');
  const tr = `"${node}" "${script}"`;
  try { execFileSync('schtasks', ['/Delete', '/TN', TASK_NAME, '/F'], { stdio: 'ignore' }); } catch {}
  execFileSync('schtasks', [
    '/Create', '/TN', TASK_NAME, '/TR', tr, '/SC', 'DAILY', '/MO', '3',
    '/ST', '09:10', '/F', '/RL', 'LIMITED',
  ], { stdio: 'inherit' });
  log(`已注册计划任务「${TASK_NAME}」：每 3 天 09:10 自动同步一次（凭据有效期 28 天，留足余量）。`);
}
function uninstallTask() {
  try {
    execFileSync('schtasks', ['/Delete', '/TN', TASK_NAME, '/F'], { stdio: 'inherit' });
    log(`已删除计划任务「${TASK_NAME}」。`);
  } catch { log('未找到计划任务，无需删除。'); }
}

// ---------- 主流程 ----------
async function once() {
  const target = resolveTarget();
  let rec = readLocal();
  if (rec.error) die(rec.error);

  if (has('--check')) {
    log(describe(rec));
    log(`目标    : ${target.url}${target.key ? '' : '（未配置同步密钥）'}`);
    return;
  }

  if (!(rec.expiresAt > Date.now() + 60000) && !has('--no-login')) {
    rec = await withLogin(rec);
  }
  if (rec.error) die(rec.error);

  log(describe(rec));
  const body = await push(rec, target);
  log(`已同步到 ${target.url} · 到期 ${new Date(body.expiresAt).toLocaleString('zh-CN', { hour12: false })}`);
}

(async () => {
  try {
    if (has('--install')) return installTask();
    if (has('--uninstall')) return uninstallTask();

    if (has('--watch')) {
      const hours = Math.max(1, Number(argOf('--watch')) || 6);
      log(`常驻模式：每 ${hours} 小时同步一次。Ctrl+C 退出。`);
      for (;;) {
        try { await once(); } catch (e) { console.error('同步失败: ' + e.message); }
        await sleep(hours * 3600 * 1000);
      }
    }
    await once();
  } catch (e) {
    die(e.message);
  }
})();
