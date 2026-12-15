// teleagent-dashboard — 多账号保活 + 每日积分 + 电源管理 + 机器状态
// 账号按用户隔离，每个账号一套独立目录，登录串行排队
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const dns = require('dns');

// Windows 上 Node 的 fetch 经常因为先试 IPv6 而直接失败，这里统一优先 IPv4
try { dns.setDefaultResultOrder('ipv4first'); } catch { /* 老版本 Node 忽略 */ }

const Log = require('./lib/log');
const Notifier = require('./lib/notify');
const Channels = require('./lib/channels');
const Users = require('./lib/users');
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
const users = new Users({ dataDir: DATA_DIR, config, log });
const panelAuth = new PanelAuth(users, log, DATA_DIR);
const accounts = new Accounts({
  dataDir: DATA_DIR, config, notifier, log, offline: OFFLINE,
  defaultOwner: users.primaryAdminId(), // 老账号归主管理员
});

// ---------- 配置 ----------
function loadConfig() {
  const def = {
    port: PORT,
    auth: { account: '', passwordEnc: '', autoRelogin: true, reloginDays: 7 },
    keepalive: { enabled: true, mode: 'ticket', refreshSec: 300 },
    points: { claim_time: '08:05', catchup_on_start: true, poll_minutes: 10 },
    power: { restart_plan: { enabled: false, mode: 'daily', time: '04:30', weekday: 0 } },
    notify: { enabled: false, cooldownMin: 30, channels: [] },
    registration: { enabled: true }, // 自助注册：默认开放，管理员可在「用户管理」里关闭
    api_base: 'https://agent.teleai.com.cn/superCowork/sapi',
  };
  const fp = path.join(DATA_DIR, 'config.json');
  let cur = {};
  try { cur = JSON.parse(fs.readFileSync(fp, 'utf8')); } catch { /* 首次运行 */ }
  const merged = deepMerge(def, cur);
  migrateNotify(merged);
  fs.writeFileSync(fp, JSON.stringify(merged, null, 2));
  merged._file = fp;
  return merged;
}

// 旧版只有一个 wecomWebhook：升级成一条「企业微信机器人」渠道
function migrateNotify(cfg) {
  const n = cfg.notify || (cfg.notify = {});
  if (!Array.isArray(n.channels)) n.channels = [];
  if (!n.channels.length && n.wecomWebhook) {
    n.channels.push(Channels.normalizeChannel({
      type: 'wecom', name: '企业微信机器人', enabled: true, config: { webhook: n.wecomWebhook },
    }));
  }
  if (n.cooldownMin == null) n.cooldownMin = 30;
  if (n.enabled === undefined) n.enabled = false;
}

function notifyView() {
  const n = config.notify || {};
  return {
    enabled: n.enabled !== false,
    cooldownMin: n.cooldownMin || 30,
    channels: Channels.normalizeList(n.channels),
  };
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

function fail(res, msg, code = 400) {
  return json(res, { ok: false, error: msg }, code);
}

function isAdmin(user) { return !!user && user.role === 'admin'; }

// 自助注册默认开启，管理员可在「用户管理」里关闭；面板没启用登录时没有注册的意义
function registrationEnabled() {
  return panelAuth.enabled && !!(config.registration && config.registration.enabled);
}

// 注册接口不要求登录，按来源 IP 限流，避免被拿来批量建号或拿密码哈希拖垮机器
const REG_WINDOW_MS = 10 * 60 * 1000;
const REG_LIMIT = 10;
const registrationHits = new Map();
function registrationAllowed(req) {
  const ip = (req.socket && req.socket.remoteAddress) || 'unknown';
  const now = Date.now();
  const hits = (registrationHits.get(ip) || []).filter((t) => now - t < REG_WINDOW_MS);
  if (hits.length >= REG_LIMIT) {
    registrationHits.set(ip, hits);
    return false;
  }
  hits.push(now);
  registrationHits.set(ip, hits);
  if (registrationHits.size > 500) {
    for (const [key, times] of registrationHits) {
      if (!times.length || now - times[times.length - 1] >= REG_WINDOW_MS) registrationHits.delete(key);
    }
  }
  return true;
}

function persistConfig() {
  try {
    fs.writeFileSync(config._file, JSON.stringify({ ...config, _file: undefined }, null, 2));
    return true;
  } catch (e) {
    log.error('System', `配置落盘失败: ${e.message}`);
    return false;
  }
}

function userView(u) {
  return Object.assign(Users.publicUser(u), {
    createdAt: u.createdAt || null,
    lastLoginAt: u.lastLoginAt || null,
    accounts: accounts.countFor(u.id),
  });
}

// 从 query 或 path 里取账号 id；只能在当前用户可见的账号里取
function pickAccount(user, url) {
  const visible = accounts.listFor(user);
  if (!visible.length) return null;
  const q = url.searchParams.get('account') || '';
  if (q && accounts.canAccess(user, q)) return accounts.ctxOf(q); // id 失效时回落到默认账号，不报 400
  const m = /^\/api\/accounts\/([0-9a-zA-Z]+)(?:\/|$)/.exec(url.pathname);
  if (m && accounts.canAccess(user, m[1])) return accounts.ctxOf(m[1]);
  const first = visible.find((r) => r.enabled !== false) || visible[0];
  return first ? accounts.ctxOf(first.id) : null;
}

function needAccount(user, url) {
  const c = pickAccount(user, url);
  if (!c) {
    const e = new Error('还没有账号，先添加一个');
    e.status = 400;
    throw e;
  }
  return c;
}

function statusOf(c, user) {
  const d = accounts.detail(c.rec.id);
  return {
    time: new Date().toISOString(),
    version: VERSION,
    account: { id: c.rec.id, name: c.rec.name, owner: c.rec.owner || '' },
    accounts: accounts.summaryFor(user),
    auth: d.auth,
    keepalive: d.keepalive,
    points: d.points,
    power: d.power,
    scheduler: d.scheduler,
    timeline: d.timeline,
    notify: d.notify,
    system: sysmon.snapshot(),
    panel: panelInfo(user),
  };
}

function panelInfo(user) {
  return {
    auth_enabled: panelAuth.enabled,
    registration_enabled: registrationEnabled(),
    id: user ? user.id : null,
    user: user ? user.username : null,
    display_name: user ? user.displayName : null,
    role: user ? user.role : null,
    local: !!(user && user.local),
  };
}

function emptyStatus(user) {
  return {
    time: new Date().toISOString(), version: VERSION, account: null, accounts: [],
    auth: null, keepalive: null, points: null, power: null, scheduler: null, timeline: null,
    system: sysmon.snapshot(), panel: panelInfo(user),
  };
}

// 新建/修改账号时决定归属：普通用户只能给自己，管理员可以指定给谁
function resolveOwner(req, requested) {
  if (!panelAuth.enabled) return ''; // 本机免登录模式：先不归属到任何用户
  if (!isAdmin(req.user)) return req.user.id;
  const want = String(requested || '').trim();
  if (!want) return req.user.id;
  const u = users.get(want);
  if (!u) {
    const e = new Error('归属用户不存在');
    e.status = 400;
    throw e;
  }
  return u.id;
}

// ---------- HTTP ----------
async function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  const pathname = url.pathname;

  if (req.method === 'GET' && (pathname === '/login' || pathname === '/login.html'
    || pathname === '/register' || pathname === '/register.html')) {
    res.writeHead(200, htmlHead());
    res.end(fs.readFileSync(path.join(ROOT, 'public', 'login.html')));
    return;
  }

  // 登录页 / 注册页查询是否开放注册（只暴露开关状态，不泄露用户信息）
  if (req.method === 'GET' && pathname === '/api/panel/registration') {
    return json(res, { ok: true, enabled: registrationEnabled() });
  }

  // 自助注册：只能创建普通用户，成功后直接签发登录 Cookie
  if (req.method === 'POST' && pathname === '/api/panel/register') {
    if (!panelAuth.enabled) return fail(res, '面板登录未启用，不需要注册');
    if (!registrationEnabled()) return fail(res, '注册未开启，请联系管理员', 403);
    if (!registrationAllowed(req)) return fail(res, '注册太频繁，请稍后再试', 429);
    const b = await readJson(req);
    let u;
    try {
      u = users.create({ username: b.username, password: b.password, role: 'user' });
    } catch (e) {
      return fail(res, e.message, e.status || 400);
    }
    users.touch(u.id);
    res.setHeader('set-cookie', panelAuth.issueCookie(req, u));
    log.info('PanelAuth', `自助注册成功：${u.username}（普通用户），会话 Cookie 已签发`);
    return json(res, { ok: true, user: Users.publicUser(u) });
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
    if (r.user) {
      users.touch(r.user.id);
      res.setHeader('set-cookie', panelAuth.issueCookie(req, r.user));
      log.info('PanelAuth', `面板登录成功：${r.user.username}（${r.user.role}），会话 Cookie 已签发，7 天有效`);
    }
    json(res, { ok: true, user: r.user ? Users.publicUser(r.user) : null });
    return;
  }
  if (req.method === 'POST' && pathname === '/api/panel/logout') {
    // 只让当前用户的会话失效，别把别人的登录一起踢掉
    const me = panelAuth.authenticate(req);
    try { if (me && me.id) panelAuth.revokeSession(me.id); } catch { /* 忽略 */ }
    res.setHeader('set-cookie', panelAuth.clearCookie(req));
    json(res, { ok: true });
    return;
  }

  if (!panelAuth.check(req, res)) return;

  // 本机免登录模式下 check() 已经填了 localUser；这里兜底
  if (!req.user) req.user = panelAuth.localUser;

  // ---------- 当前用户 ----------
  if (req.method === 'GET' && pathname === '/api/panel/me') {
    return json(res, { ok: true, panel: panelInfo(req.user), user: req.user });
  }

  // 改自己的密码
  if (req.method === 'POST' && pathname === '/api/panel/password') {
    if (!panelAuth.enabled) return fail(res, '面板登录未启用，不需要改密码');
    const b = await readJson(req);
    const me = users.get(req.user.id);
    if (!me) return fail(res, '用户不存在', 404);
    if (!users.verify(me.username, String(b.old_password || b.old || ''))) {
      return fail(res, '原密码不对');
    }
    try {
      users.setPassword(me.id, b.new_password || b.new);
    } catch (e) {
      return fail(res, e.message, e.status || 400);
    }
    // 改密码会换掉会话纪元，这里给当前浏览器续一张新 Cookie，避免把自己踢下线
    res.setHeader('set-cookie', panelAuth.issueCookie(req, users.get(me.id)));
    log.info('PanelAuth', `用户 ${me.username} 修改了自己的密码`);
    return json(res, { ok: true });
  }

  // 管理员开关自助注册
  if (req.method === 'POST' && pathname === '/api/panel/registration') {
    if (!isAdmin(req.user)) return fail(res, '只有管理员能修改注册开关', 403);
    const b = await readJson(req);
    if (typeof b.enabled !== 'boolean') return fail(res, 'enabled 必须是布尔值');
    const prevRegistration = config.registration;
    config.registration = Object.assign({}, config.registration, { enabled: b.enabled });
    if (!persistConfig()) {
      config.registration = prevRegistration;
      return fail(res, '配置保存失败', 500);
    }
    log.info('PanelAuth', `管理员 ${req.user.username} ${b.enabled ? '开启' : '关闭'}了自助注册`);
    return json(res, { ok: true, enabled: registrationEnabled() });
  }

  // ---------- 用户管理（只有管理员） ----------
  if (pathname === '/api/users' && req.method === 'GET') {
    if (!isAdmin(req.user)) return fail(res, '只有管理员能查看用户列表', 403);
    return json(res, { ok: true, users: users.list().map(userView), me: req.user });
  }
  if (pathname === '/api/users' && req.method === 'POST') {
    if (!isAdmin(req.user)) return fail(res, '只有管理员能创建用户', 403);
    const b = await readJson(req);
    let u;
    try {
      u = users.create({ username: b.username, password: b.password, role: b.role, displayName: b.displayName });
    } catch (e) {
      return fail(res, e.message, e.status || 400);
    }
    log.info('Users', `管理员 ${req.user.username} 创建了用户 ${u.username}（${u.role}）`);
    return json(res, { ok: true, user: userView(u) });
  }
  const userMatch = /^\/api\/users\/([0-9a-f]{6,32})$/.exec(pathname);
  if (userMatch) {
    if (!isAdmin(req.user)) return fail(res, '只有管理员能管理用户', 403);
    const target = users.get(userMatch[1]);
    if (!target) return fail(res, '用户不存在', 404);
    if (req.method === 'PATCH') {
      const b = await readJson(req);
      const demote = b.role !== undefined && b.role !== 'admin' && target.role === 'admin';
      const disable = b.enabled === false && target.role === 'admin';
      if ((demote || disable) && users.adminCount() <= 1) return fail(res, '至少要保留一个启用中的管理员');
      if (target.id === req.user.id && b.enabled === false) return fail(res, '不能停用自己');
      if (target.id === req.user.id && demote) return fail(res, '不能把自己降成普通用户');
      let u;
      try {
        u = users.update(target.id, { displayName: b.displayName, role: b.role, enabled: b.enabled, password: b.password });
      } catch (e) {
        return fail(res, e.message, e.status || 400);
      }
      log.info('Users', `管理员 ${req.user.username} 修改了用户 ${u.username}${b.password ? '（已重置密码，旧会话作废）' : ''}`);
      return json(res, { ok: true, user: userView(u) });
    }
    if (req.method === 'DELETE') {
      if (target.id === req.user.id) return fail(res, '不能删除自己');
      if (target.role === 'admin' && users.adminCount() <= 1) return fail(res, '至少要保留一个管理员');
      const owned = accounts.countFor(target.id);
      if (owned > 0 && url.searchParams.get('transfer') !== '1') {
        return fail(res, `该用户还有 ${owned} 个账号，先转移（加 ?transfer=1 交给其他管理员）或先删掉这些账号`);
      }
      if (owned > 0) {
        const to = users.list().find((u) => u.id !== target.id && u.role === 'admin' && u.enabled !== false);
        const moved = accounts.reassignOwner(target.id, to ? to.id : '');
        log.info('Users', `删除用户 ${target.username} 前把 ${moved} 个账号转给了 ${to ? to.username : '（未分配）'}`);
      }
      users.remove(target.id);
      log.info('Users', `管理员 ${req.user.username} 删除了用户 ${target.username}`);
      return json(res, { ok: true });
    }
    return fail(res, 'not_found', 404);
  }
  // 管理员把所有人踢下线（自己会拿到新 Cookie，不用重新登录）
  if (req.method === 'POST' && pathname === '/api/panel/revoke-all') {
    if (!isAdmin(req.user)) return fail(res, '只有管理员能执行', 403);
    panelAuth.revokeAll();
    if (req.user.id) res.setHeader('set-cookie', panelAuth.issueCookie(req, users.get(req.user.id)));
    log.warn('PanelAuth', `管理员 ${req.user.username} 让所有面板会话失效`);
    return json(res, { ok: true });
  }

  // ---------- 页面 ----------
  if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
    res.writeHead(200, htmlHead());
    res.end(fs.readFileSync(path.join(ROOT, 'public', 'index.html')));
    return;
  }

  // ---------- 账号池 ----------
  if (pathname === '/api/accounts' && req.method === 'GET') {
    return json(res, { ok: true, accounts: accounts.summaryFor(req.user) });
  }
  if (pathname === '/api/accounts' && req.method === 'POST') {
    const b = await readJson(req);
    let owner;
    try { owner = resolveOwner(req, b.owner); } catch (e) { return fail(res, e.message, e.status || 400); }
    const rec = accounts.add({ name: b.name, account: b.account, password: b.password, remember: b.remember !== false, owner });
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

  // 一键暂停 / 恢复（只作用于当前用户可见的账号；放在 :id 之前，避免被当成账号 id）
  if (req.method === 'POST' && pathname === '/api/accounts/pause-all') return json(res, accounts.pauseAll(req.user));
  if (req.method === 'POST' && pathname === '/api/accounts/resume-all') return json(res, accounts.resumeAll(req.user));

  const accMatch = /^\/api\/accounts\/([0-9a-zA-Z]+)(?:\/(.+))?$/.exec(pathname);
  if (accMatch) {
    const id = accMatch[1];
    const sub = accMatch[2] || '';
    // 别人的账号一律当成不存在，避免暴露 id 是否有效
    if (!accounts.canAccess(req.user, id)) return json(res, { ok: false, error: '账号不存在' }, 404);

    if (req.method === 'DELETE' && !sub) {
      accounts.remove(id);
      return json(res, { ok: true });
    }
    if (req.method === 'PATCH' && !sub) {
      const b = await readJson(req);
      let owner;
      if (b.owner !== undefined) {
        if (!isAdmin(req.user)) return fail(res, '只有管理员能转移账号归属', 403);
        if (b.owner && !users.get(String(b.owner))) return fail(res, '归属用户不存在');
        owner = b.owner ? String(b.owner) : '';
      }
      let notify = b.notify;
      if (notify && typeof notify === 'object') {
        notify = Object.assign({}, notify);
        if (notify.channels !== undefined) {
          notify.channels = Channels.normalizeList(notify.channels);
          const err = Channels.validateList(notify.channels);
          if (err) return fail(res, err);
        }
        if (notify.webhook !== undefined) notify.webhook = String(notify.webhook || '').trim();
        if (notify.enabled !== undefined) notify.enabled = !!notify.enabled;
      }
      const rec = accounts.update(id, { name: b.name, enabled: b.enabled, notify, owner });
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
    if (req.method === 'POST' && sub === 'notify/test') {
      const b = await readJson(req);
      return json(res, await accounts.testNotify(id, b.channel));
    }
    if (req.method === 'POST' && sub === 'config') return json(res, accounts.patchConfig(id, await readJson(req)));
    return json(res, { ok: false, error: 'not_found' }, 404);
  }

  // ---------- 状态 ----------
  if (req.method === 'GET' && pathname === '/api/status') {
    const c = pickAccount(req.user, url);
    if (!c) return json(res, emptyStatus(req.user));
    return json(res, statusOf(c, req.user));
  }

  if (req.method === 'GET' && pathname === '/api/logs') return json(res, needAccount(req.user, url).log.tail(200));
  if (req.method === 'GET' && pathname === '/api/timeline') {
    const c = needAccount(req.user, url);
    return json(res, { ok: true, ...accounts.timeline(c.rec.id) });
  }

  // ---------- 兼容旧接口（默认作用于当前用户当前选中账号） ----------
  if (req.method === 'POST' && pathname === '/api/auth/login') {
    const b = await readJson(req);
    const c = needAccount(req.user, url);
    const account = String(b.account || '').trim() || c.rec.account;
    const password = String(b.password || '');
    if (!account || !password) return json(res, { ok: false, error: '账号和密码都要填' }, 400);
    try {
      return json(res, await accounts.login(c.rec.id, { account, password, remember: b.remember !== false }));
    } catch (e) {
      log.warn('Login', `登录失败（${c.rec.id}）：${e.message}`);
      return json(res, { ok: false, error: e.message }, 400);
    }
  }
  if (req.method === 'POST' && pathname === '/api/auth/relogin') {
    const c = needAccount(req.user, url);
    try {
      return json(res, await accounts.relogin(c.rec.id));
    } catch (e) {
      log.warn('Login', `续期失败（${c.rec.id}）：${e.message}`);
      return json(res, { ok: false, error: e.message }, 400);
    }
  }
  if (req.method === 'POST' && pathname === '/api/auth/logout') return json(res, accounts.logout(needAccount(req.user, url).rec.id));
  if (req.method === 'POST' && pathname === '/api/keepalive/toggle') return json(res, accounts.toggle(needAccount(req.user, url).rec.id));
  if (req.method === 'POST' && pathname === '/api/keepalive/reconnect') return json(res, await accounts.reconnect(needAccount(req.user, url).rec.id));
  if (req.method === 'POST' && pathname === '/api/desktop/open') {
    const c = needAccount(req.user, url);
    return json(res, { ok: true, url: await accounts.openDesktop(c.rec.id) });
  }
  if (req.method === 'POST' && pathname === '/api/points/claim') return json(res, await accounts.claim(needAccount(req.user, url).rec.id));
  if (req.method === 'POST' && pathname === '/api/points/refresh') {
    const c = needAccount(req.user, url);
    return json(res, await c.api.refreshPoints());
  }
  if (req.method === 'POST' && pathname === '/api/power/platform-restart') return json(res, await accounts.restart(needAccount(req.user, url).rec.id));
  if (req.method === 'POST' && pathname === '/api/power/platform-rebuild') {
    if (String(url.searchParams.get('confirm') || '') !== 'RESET') {
      return json(res, { ok: false, error: '缺少确认参数（confirm=RESET）' }, 400);
    }
    return json(res, await accounts.rebuild(needAccount(req.user, url).rec.id));
  }
  if (req.method === 'POST' && pathname === '/api/power/platform-cancel') return json(res, await accounts.cancelQueue(needAccount(req.user, url).rec.id));
  if (req.method === 'GET' && pathname === '/api/platform/service-status') {
    return json(res, await accounts.serviceStatus(needAccount(req.user, url).rec.id));
  }
  if (req.method === 'POST' && pathname === '/api/config') {
    return json(res, accounts.patchConfig(needAccount(req.user, url).rec.id, await readJson(req)));
  }

  // ---------- 通知（全局，仅管理员改；渠道类型任何登录用户都能读） ----------
  if (req.method === 'GET' && pathname === '/api/notify/types') {
    return json(res, { ok: true, types: Channels.types() });
  }
  if (req.method === 'GET' && pathname === '/api/notify') {
    if (!isAdmin(req.user)) return fail(res, '只有管理员能查看全局通知配置', 403);
    return json(res, { ok: true, notify: notifyView(), types: Channels.types() });
  }
  if (req.method === 'POST' && pathname === '/api/notify') {
    if (!isAdmin(req.user)) return fail(res, '只有管理员能改全局通知', 403);
    const b = await readJson(req);
    let channels;
    if (Array.isArray(b.channels)) {
      channels = Channels.normalizeList(b.channels);
      const err = Channels.validateList(channels);
      if (err) return fail(res, err);
    } else {
      // 兼容旧接口：只传 wecomWebhook / enabled
      channels = Channels.normalizeList(config.notify.channels);
      if (b.wecomWebhook !== undefined) {
        const hook = String(b.wecomWebhook || '').trim();
        const i = channels.findIndex((c) => c.type === 'wecom');
        if (hook && i >= 0) channels[i].config.webhook = hook;
        else if (hook) channels.push(Channels.normalizeChannel({ type: 'wecom', name: '企业微信机器人', config: { webhook: hook } }));
        else if (i >= 0) channels.splice(i, 1);
      }
    }
    const enabled = b.enabled !== undefined ? !!b.enabled : config.notify.enabled !== false;
    if (enabled && !channels.some((c) => c.enabled !== false)) return fail(res, '至少启用一个推送渠道');
    const rawCd = b.cooldownMin != null ? b.cooldownMin : config.notify.cooldownMin;
    const cooldownMin = Math.max(1, Math.min(1440, parseInt(rawCd, 10) || 30));
    config.notify = { enabled, cooldownMin, channels, wecomWebhook: '' };
    fs.writeFileSync(config._file, JSON.stringify({ ...config, _file: undefined }, null, 2));
    notifier.reset();
    try { accounts.refreshNotify(); } catch { /* 忽略 */ }
    log.info('Notify', `管理员 ${req.user.username} 更新了推送渠道（启用 ${channels.filter((c) => c.enabled !== false).length} 个）`);
    return json(res, { ok: true, notify: notifyView() });
  }
  if (req.method === 'POST' && pathname === '/api/notify/test') {
    if (!isAdmin(req.user)) return fail(res, '只有管理员能发全局测试通知', 403);
    const b = await readJson(req);
    const title = '测试通知';
    const content = `来自 teleagent-dashboard\n时间：${new Date().toLocaleString('zh-CN')}`;
    let r;
    if (b.channel) {
      const ch = Channels.normalizeChannel(b.channel);
      if (!ch) return fail(res, '渠道类型不对');
      const one = await Channels.sendOne(ch, title, content);
      r = { ok: one.ok, results: [one], error: one.error };
    } else {
      r = await notifier.test(b.channel_id, title, content);
    }
    const body = { ok: r.ok, results: r.results || [], error: r.error };
    return json(res, r.ok ? body : Object.assign(body, { ok: false }), r.ok ? 200 : 400);
  }

  // ---------- 调试 ----------
  if (req.method === 'GET' && (pathname === '/api/welfare/probe' || pathname === '/api/welfare/daytask')) {
    if (!DEBUG) return json(res, { error: 'not_found' }, 404);
    const c = needAccount(req.user, url);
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
  const msg = `拒绝启动：正在监听 ${HOST} 但还没有任何面板用户（TA_PANEL_USER / TA_PANEL_PASSWORD）。`
    + '这会把云电脑入口票据暴露给任何能访问该端口的人。请设置面板用户，'
    + '或改 TA_HOST=127.0.0.1 只本机访问；确认风险仍要继续可设 TA_ALLOW_INSECURE=1。';
  log.error('System', msg);
  console.error('\n[teleagent-dashboard] ' + msg + '\n');
  process.exit(1);
}
if (!panelAuth.enabled && LOOPBACK) {
  log.warn('System', '面板登录保护未开启（没有任何面板用户）——仅本机 127.0.0.1 可访问，可接受');
}

server.listen(PORT, HOST, () => {
  const shown = HOST === '0.0.0.0' ? '127.0.0.1（已监听全部网卡）' : HOST;
  log.info('System', `teleagent-dashboard v${VERSION} 已就绪: http://${shown}:${PORT}（账号 ${accounts.records.length} 个）`);
  if (panelAuth.enabled) {
    const admins = users.list().filter((u) => u.role === 'admin').map((u) => u.username);
    log.info('System', `面板登录保护已开启（${users.count()} 个用户，管理员：${admins.join('、') || '无'}）——每个用户只能管理自己的账号`);
    log.info('System', `自助注册：${registrationEnabled() ? '已开启' : '已关闭'}（管理员可在用户管理里修改）`);
  }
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
