// teleagent-dashboard — 账号池版：多账号保活 + 每日积分 + 电源管理 + 机器状态
// 每个账号一套独立目录（JWT/密码密文/积分/时间线/日志），登录串行排队
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const dns = require('dns');

// Windows 上 Node 的 fetch 经常因为先试 IPv6 而直接失败，这里统一优先 IPv4
try { dns.setDefaultResultOrder('ipv4first'); } catch { /* 老版本 Node 忽略 */ }

const Log = require('./lib/log');
const Notifier = require('./lib/notify');
const PanelAuth = require('./lib/panelauth');
const SysMon = require('./lib/sysmon');
const Accounts = require('./lib/accounts');

const ROOT = __dirname;
const DATA_DIR = process.env.TA_DATA_DIR || path.join(ROOT, 'data');
const PORT = parseInt(process.env.PORT || '8590', 10);
const DEBUG = process.env.TA_DEBUG === '1';
const VERSION = require('./package.json').version;
const OFFLINE = process.env.TA_OFFLINE === '1';

fs.mkdirSync(DATA_DIR, { recursive: true });

const log = new Log(DATA_DIR);
const config = loadConfig();
const notifier = new Notifier(config, log);
const sysmon = new SysMon();
const panelAuth = new PanelAuth(config, log, DATA_DIR);
const accounts = new Accounts({ dataDir: DATA_DIR, config, notifier, log, offline: OFFLINE });

// ---------- 配置 ----------
function loadConfig() {
  const def = {
    port: PORT,
    auth: { account: '', passwordEnc: '', autoRelogin: true, reloginDays: 7 },
    keepalive: { enabled: true, mode: 'ticket', refreshSec: 300 },
    points: { claim_time: '08:05', catchup_on_start: true, poll_minutes: 10 },
    power: { restart_plan: { enabled: false, mode: 'daily', time: '04:30', weekday: 0 } },
    notify: { enabled: false, wecomWebhook: '', cooldownMin: 30 },
    api_base: 'https://agent.teleai.com.cn/superCowork/sapi',
  };
  const fp = path.join(DATA_DIR, 'config.json');
  let cur = {};
  try { cur = JSON.parse(fs.readFileSync(fp, 'utf8')); } catch { /* 首次运行 */ }
  const merged = deepMerge(def, cur);
  fs.writeFileSync(fp, JSON.stringify(merged, null, 2));
  merged._file = fp;
  return merged;
}

function deepMerge(a, b) {
  const out = Array.isArray(a) ? [...a] : { ...a };
  if (!b || typeof b !== 'object') return out;
  for (const k of Object.keys(b)) {
    if (b[k] && typeof b[k] === 'object' && !Array.isArray(b[k]) && a[k] && typeof a[k] === 'object' && !Array.isArray(a[k])) {
      out[k] = deepMerge(a[k], b[k]);
    } else if (b[k] !== undefined) {
      out[k] = b[k];
    }
  }
  return out;
}

// ---------- 工具 ----------
async function readJson(req, limit = 1 << 20) {
  let body = '';
  for await (const c of req) {
    body += c;
    if (body.length > limit) {
      const e = new Error('请求体过大');
      e.status = 413;
      throw e;
    }
  }
  try {
    return JSON.parse(body || '{}');
  } catch {
    const e = new Error('请求格式不对（需要 JSON）');
    e.status = 400;
    throw e;
  }
}

const SEC_HEADERS = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'SAMEORIGIN',
};

function htmlHead(extra) {
  return Object.assign({ 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }, SEC_HEADERS, extra || {});
}

function json(res, obj, code = 200) {
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(JSON.stringify(obj));
}

// 从 query 或 path 里取账号 id；没有就取第一个
function pickAccount(req, url) {
  const q = url.searchParams.get('account') || '';
  if (q) {
    const c = accounts.ctxOf(q);
    if (c) return c; // id 失效（账号被删/重建）时回落到默认账号，不报 400
  }
  const m = /^\/api\/accounts\/([0-9a-zA-Z]+)(?:\/|$)/.exec(url.pathname);
  if (m) return accounts.ctxOf(m[1]);
  const first = accounts.records.find((r) => r.enabled !== false) || accounts.records[0];
  return first ? accounts.ctxOf(first.id) : null;
}

function needAccount(req, url) {
  const c = pickAccount(req, url);
  if (!c) {
    const e = new Error('还没有账号，先添加一个');
    e.status = 400;
    throw e;
  }
  return c;
}

function statusOf(c) {
  const d = accounts.detail(c.rec.id);
  return {
    time: new Date().toISOString(),
    version: VERSION,
    account: { id: c.rec.id, name: c.rec.name },
    accounts: accounts.summary(),
    auth: d.auth,
    keepalive: d.keepalive,
    points: d.points,
    power: d.power,
    scheduler: d.scheduler,
    timeline: d.timeline,
    notify: d.notify,
    system: sysmon.snapshot(),
    panel: { auth_enabled: panelAuth.enabled, user: panelAuth.enabled ? panelAuth.user : null },
  };
}

// ---------- HTTP ----------
async function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  const pathname = url.pathname;

  if (req.method === 'GET' && (pathname === '/login' || pathname === '/login.html')) {
    res.writeHead(200, htmlHead());
    res.end(fs.readFileSync(path.join(ROOT, 'public', 'login.html')));
    return;
  }

  if (req.method === 'GET' && pathname === '/api/health') {
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    });
    res.end(JSON.stringify({ ok: true, version: VERSION, uptime_sec: Math.round(process.uptime()), accounts: accounts.records.length }));
    return;
  }

  // 面板登录
  if (req.method === 'POST' && pathname === '/api/panel/login') {
    const b = await readJson(req);
    const r = panelAuth.verifyLogin(b.user, b.password);
    if (!r.ok) {
      log.warn('PanelAuth', `面板登录失败：${r.error}`);
      return json(res, { ok: false, error: r.error }, 401);
    }
    res.setHeader('set-cookie', panelAuth.issueCookie(req));
    log.info('PanelAuth', '面板登录成功（会话 Cookie 已签发，7 天有效）');
    json(res, { ok: true });
    return;
  }
  if (req.method === 'POST' && pathname === '/api/panel/logout') {
    try { panelAuth.revokeAll(); } catch { /* 忽略 */ }
    res.setHeader('set-cookie', panelAuth.clearCookie(req));
    json(res, { ok: true });
    return;
  }

  if (!panelAuth.check(req, res)) return;

  // ---------- 页面 ----------
  if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
    res.writeHead(200, htmlHead());
    res.end(fs.readFileSync(path.join(ROOT, 'public', 'index.html')));
    return;
  }

  // ---------- 账号池 ----------
  if (pathname === '/api/accounts' && req.method === 'GET') {
    return json(res, { ok: true, accounts: accounts.summary() });
  }
  if (pathname === '/api/accounts' && req.method === 'POST') {
    const b = await readJson(req);
    const rec = accounts.add({ name: b.name, account: b.account, password: b.password, remember: b.remember !== false });
    let loginError = null;
    if (b.password) {
      try {
        await accounts.login(rec.id, { account: rec.account, password: b.password, remember: b.remember !== false });
      } catch (e) {
        loginError = e.message; // 账号已添加，只是首次登录失败
        log.warn('Accounts', `添加账号 ${rec.name} 后首次登录失败：${e.message}`);
      }
    }
    return json(res, { ok: true, account: pickSummary(rec.id), login_error: loginError });
  }

  // 一键暂停 / 恢复（放在 :id 之前，避免被当成账号 id）
  if (req.method === 'POST' && pathname === '/api/accounts/pause-all') return json(res, accounts.pauseAll());
  if (req.method === 'POST' && pathname === '/api/accounts/resume-all') return json(res, accounts.resumeAll());

  const accMatch = /^\/api\/accounts\/([0-9a-zA-Z]+)(?:\/(.+))?$/.exec(pathname);
  if (accMatch) {
    const id = accMatch[1];
    const sub = accMatch[2] || '';
    if (!accounts.records.some((r) => r.id === id)) return json(res, { ok: false, error: '账号不存在' }, 404);

    if (req.method === 'DELETE' && !sub) {
      accounts.remove(id);
      return json(res, { ok: true });
    }
    if (req.method === 'PATCH' && !sub) {
      const b = await readJson(req);
      const rec = accounts.update(id, { name: b.name, enabled: b.enabled, notify: b.notify });
      return json(res, { ok: true, account: pickSummary(rec.id) });
    }
    if (req.method === 'POST' && sub === 'login') {
      const b = await readJson(req);
      try {
        const r = await accounts.login(id, { account: b.account, password: b.password, remember: b.remember !== false });
        return json(res, r);
      } catch (e) {
        log.warn('Login', `登录失败（账号 ${id}）：${e.message}`);
        return json(res, { ok: false, error: e.message }, 400);
      }
    }
    if (req.method === 'POST' && sub === 'relogin') {
      try {
        return json(res, await accounts.relogin(id));
      } catch (e) {
        log.warn('Login', `续期失败（账号 ${id}）：${e.message}`);
        return json(res, { ok: false, error: e.message }, 400);
      }
    }
    if (req.method === 'POST' && sub === 'logout') return json(res, accounts.logout(id));
    if (req.method === 'POST' && sub === 'keepalive/toggle') return json(res, accounts.toggle(id));
    if (req.method === 'POST' && sub === 'keepalive/reconnect') return json(res, await accounts.reconnect(id));
    if (req.method === 'POST' && sub === 'desktop/open') return json(res, { ok: true, url: await accounts.openDesktop(id) });
    if (req.method === 'POST' && sub === 'points/claim') return json(res, await accounts.claim(id));
    if (req.method === 'POST' && sub === 'points/refresh') return json(res, await accounts.ctxOf(id).api.refreshPoints());
    if (req.method === 'POST' && sub === 'power/restart') return json(res, await accounts.restart(id));
    if (req.method === 'POST' && sub === 'power/rebuild') {
      if (String(url.searchParams.get('confirm') || '') !== 'RESET') {
        return json(res, { ok: false, error: '缺少确认参数（confirm=RESET）' }, 400);
      }
      return json(res, await accounts.rebuild(id));
    }
    if (req.method === 'POST' && sub === 'power/cancel') return json(res, await accounts.cancelQueue(id));
    if (req.method === 'GET' && sub === 'service-status') return json(res, await accounts.serviceStatus(id));
    if (req.method === 'GET' && sub === 'timeline') return json(res, { ok: true, ...accounts.timeline(id) });
    if (req.method === 'GET' && sub === 'logs') {
      const n = Math.min(500, Math.max(10, parseInt(url.searchParams.get('n') || '200', 10)));
      return json(res, accounts.logs(id, n));
    }
    if (req.method === 'POST' && sub === 'notify/test') return json(res, await accounts.testNotify(id));
    if (req.method === 'POST' && sub === 'config') return json(res, accounts.patchConfig(id, await readJson(req)));
    return json(res, { ok: false, error: 'not_found' }, 404);
  }

  // ---------- 状态 ----------
  if (req.method === 'GET' && pathname === '/api/status') {
    const c = pickAccount(req, url);
    if (!c) {
      return json(res, {
        time: new Date().toISOString(), version: VERSION, account: null, accounts: [],
        auth: null, keepalive: null, points: null, power: null, scheduler: null, timeline: null,
        system: sysmon.snapshot(), panel: { auth_enabled: panelAuth.enabled, user: panelAuth.enabled ? panelAuth.user : null },
      });
    }
    return json(res, statusOf(c));
  }

  if (req.method === 'GET' && pathname === '/api/logs') return json(res, needAccount(req, url).log.tail(200));
  if (req.method === 'GET' && pathname === '/api/timeline') {
    const c = needAccount(req, url);
    return json(res, { ok: true, ...accounts.timeline(c.rec.id) });
  }

  // ---------- 兼容旧接口（默认作用于当前选中账号） ----------
  if (req.method === 'POST' && pathname === '/api/auth/login') {
    const b = await readJson(req);
    const c = needAccount(req, url);
    const account = String(b.account || '').trim() || c.rec.account;
    const password = String(b.password || '');
    if (!account || !password) return json(res, { ok: false, error: '账号和密码都要填' }, 400);
    try {
      return json(res, await accounts.login(c.rec.id, { account, password, remember: b.remember !== false }));
    } catch (e) {
      log.warn('Login', `登录失败（${c.rec.name}）：${e.message}`);
      return json(res, { ok: false, error: e.message }, 400);
    }
  }
  if (req.method === 'POST' && pathname === '/api/auth/relogin') {
    const c = needAccount(req, url);
    try {
      return json(res, await accounts.relogin(c.rec.id));
    } catch (e) {
      log.warn('Login', `续期失败（${c.rec.name}）：${e.message}`);
      return json(res, { ok: false, error: e.message }, 400);
    }
  }
  if (req.method === 'POST' && pathname === '/api/auth/logout') return json(res, accounts.logout(needAccount(req, url).rec.id));
  if (req.method === 'POST' && pathname === '/api/keepalive/toggle') return json(res, accounts.toggle(needAccount(req, url).rec.id));
  if (req.method === 'POST' && pathname === '/api/keepalive/reconnect') return json(res, await accounts.reconnect(needAccount(req, url).rec.id));
  if (req.method === 'POST' && pathname === '/api/desktop/open') {
    const c = needAccount(req, url);
    return json(res, { ok: true, url: await accounts.openDesktop(c.rec.id) });
  }
  if (req.method === 'POST' && pathname === '/api/points/claim') return json(res, await accounts.claim(needAccount(req, url).rec.id));
  if (req.method === 'POST' && pathname === '/api/points/refresh') {
    const c = needAccount(req, url);
    return json(res, await c.api.refreshPoints());
  }
  if (req.method === 'POST' && pathname === '/api/power/platform-restart') return json(res, await accounts.restart(needAccount(req, url).rec.id));
  if (req.method === 'POST' && pathname === '/api/power/platform-rebuild') {
    if (String(url.searchParams.get('confirm') || '') !== 'RESET') {
      return json(res, { ok: false, error: '缺少确认参数（confirm=RESET）' }, 400);
    }
    return json(res, await accounts.rebuild(needAccount(req, url).rec.id));
  }
  if (req.method === 'POST' && pathname === '/api/power/platform-cancel') return json(res, await accounts.cancelQueue(needAccount(req, url).rec.id));
  if (req.method === 'GET' && pathname === '/api/platform/service-status') {
    return json(res, await accounts.serviceStatus(needAccount(req, url).rec.id));
  }
  if (req.method === 'POST' && pathname === '/api/config') {
    return json(res, accounts.patchConfig(needAccount(req, url).rec.id, await readJson(req)));
  }

  // ---------- 通知（全局） ----------
  if (req.method === 'POST' && pathname === '/api/notify') {
    const patch = await readJson(req);
    config.notify = deepMerge(config.notify || {}, patch);
    fs.writeFileSync(config._file, JSON.stringify({ ...config, _file: undefined }, null, 2));
    notifier.reset();
    return json(res, { ok: true, notify: { enabled: config.notify.enabled, has_webhook: !!config.notify.wecomWebhook } });
  }
  if (req.method === 'POST' && pathname === '/api/notify/test') {
    const r = await notifier.send('测试通知', `来自 teleagent-dashboard\n时间：${new Date().toLocaleString('zh-CN')}`);
    return json(res, r.ok ? { ok: true } : { ok: false, error: r.error || '未配置 webhook' }, r.ok ? 200 : 400);
  }

  // ---------- 调试 ----------
  if (req.method === 'GET' && (pathname === '/api/welfare/probe' || pathname === '/api/welfare/daytask')) {
    if (!DEBUG) return json(res, { error: 'not_found' }, 404);
    const c = needAccount(req, url);
    try {
      if (pathname === '/api/welfare/probe') json(res, { ok: true, results: await c.api.probeWelfareApis() });
      else json(res, await c.api.dayTaskRaw());
    } catch (e) {
      json(res, { ok: false, error: e.message }, 500);
    }
    return;
  }

  json(res, { error: 'not_found' }, 404);
}

function pickSummary(id) {
  return accounts.summary().find((a) => a.id === id) || null;
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((e) => {
    log.error('HTTP', `请求处理异常（${req.method} ${req.url}）：${e && e.message}${e && e.stack ? '\n' + String(e.stack).split('\n').slice(1, 4).join(' | ') : ''}`);
    if (res.headersSent) return res.end();
    const code = (e && Number(e.status)) || 500;
    json(res, { error: code < 500 ? String(e.message) : 'internal_error' }, code);
  });
});

// ---------- 启动 ----------
const HOST = process.env.TA_HOST || '127.0.0.1';
const LOOPBACK = /^(127\.|::1$|localhost$|\[::1\])/i.test(HOST);
if (!panelAuth.enabled && !LOOPBACK && process.env.TA_ALLOW_INSECURE !== '1') {
  const msg = `拒绝启动：正在监听 ${HOST} 但未设置面板密码（TA_PANEL_USER / TA_PANEL_PASSWORD）。`
    + '这会把云电脑入口票据暴露给任何能访问该端口的人。请设置面板密码，'
    + '或改 TA_HOST=127.0.0.1 只本机访问；确认风险仍要继续可设 TA_ALLOW_INSECURE=1。';
  log.error('System', msg);
  console.error('\n[teleagent-dashboard] ' + msg + '\n');
  process.exit(1);
}
if (!panelAuth.enabled && LOOPBACK) {
  log.warn('System', '面板登录保护未开启（未设 TA_PANEL_PASSWORD）——仅本机 127.0.0.1 可访问，可接受');
}

server.listen(PORT, HOST, () => {
  const shown = HOST === '0.0.0.0' ? '127.0.0.1（已监听全部网卡）' : HOST;
  log.info('System', `teleagent-dashboard v${VERSION} 已就绪: http://${shown}:${PORT}（账号 ${accounts.records.length} 个）`);
  if (panelAuth.enabled) log.info('System', `面板登录保护已开启（用户 ${panelAuth.user}）`);
  accounts.startAll().catch((e) => log.error('System', `账号启动异常: ${e.message}`));
});

function shutdown(sig) {
  log.info('System', `收到 ${sig}，正在退出…`);
  try { accounts.stopAll(); } catch { /* 忽略 */ }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
