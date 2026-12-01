'use strict';
// 面板登录：多用户会话 + Basic 双通道
//   - 页面/浏览器：登录页 POST /api/panel/login → 签名 Cookie（HttpOnly, SameSite=Strict, 7 天）
//   - API/脚本：Authorization: Basic（用户名:密码）
// 用户与密码由 lib/users.js 管理（data/users.json，scrypt 加盐）。
// Cookie 里带用户 id + 该用户的会话纪元 + 全局纪元：
//   - 某个用户退出登录 / 改密码，只让这个用户的旧 Cookie 失效
//   - 管理员「全部下线」时递增全局纪元，所有人重新登录
// Cookie 签名密钥是 data/.panel-key（首次启动生成，重启后会话仍有效），不随密码变化。
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const COOKIE_NAME = 'ta_panel';
const COOKIE_TTL_MS = 7 * 24 * 3600 * 1000; // 7 天
// 暴力破解节流：10 分钟内同一用户名连续失败 N 次后锁定该窗口剩余时间
const FAIL_WINDOW_MS = 10 * 60 * 1000;
const FAIL_LIMIT = 8;
const UID_RE = '[0-9a-f]{6,32}';

function hmacHex(key, msg) { return crypto.createHmac('sha256', key).update(msg).digest('hex'); }
function safeEq(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

class PanelAuth {
  constructor(users, log, dataDir) {
    this.users = users;
    this.log = log;
    this.dataDir = dataDir || '';
    this._cookieKey = this._loadKey();
    this._fails = new Map();
    this.showHint = process.env.TA_PANEL_HINT === '1';
    this.epochFile = dataDir ? path.join(dataDir, '.session-epoch') : '';
    this.epoch = this._loadEpoch(); // 全局纪元
    this.localUser = { id: '', username: 'local', displayName: '本机模式', role: 'admin', local: true };
  }

  // 有用户才需要登录；一个用户都没有 = 本机免登录模式（沿用旧行为）
  get enabled() { return this.users.count() > 0; }

  _loadKey() {
    const f = this.dataDir ? path.join(this.dataDir, '.panel-key') : '';
    if (f) {
      try {
        const h = fs.readFileSync(f, 'utf8').trim();
        if (/^[0-9a-f]{64}$/.test(h)) return Buffer.from(h, 'hex');
      } catch { /* 首次运行 */ }
      const b = crypto.randomBytes(32);
      try { fs.writeFileSync(f, b.toString('hex'), { mode: 0o600 }); } catch (e) {
        if (this.log) this.log.warn('PanelAuth', `Cookie 密钥落盘失败（重启后需重新登录）: ${e.message}`);
      }
      return b;
    }
    return crypto.randomBytes(32);
  }

  _loadEpoch() {
    if (!this.epochFile) return 0;
    try {
      const n = parseInt(fs.readFileSync(this.epochFile, 'utf8').trim(), 10);
      return Number.isInteger(n) && n >= 0 ? n : 0;
    } catch { return 0; }
  }

  // 让所有用户的面板会话失效（管理员操作）
  revokeAll() {
    this.epoch++;
    try {
      if (this.epochFile) fs.writeFileSync(this.epochFile, String(this.epoch), { mode: 0o600 });
    } catch (e) {
      if (this.log) this.log.warn('PanelAuth', `会话纪元落盘失败（重启后旧 Cookie 可能重新可用）: ${e.message}`);
    }
    return this.epoch;
  }

  // 只让某个用户的会话失效（退出登录 / 改密码）
  revokeSession(userId) {
    if (!userId) return null;
    const u = this.users.bumpEpoch(userId);
    if (u) this.log && this.log.info('PanelAuth', `已让用户 ${u.username} 的旧会话失效`);
    return u;
  }

  // ---------- 凭证校验（登录表单用，带节流） ----------
  verifyLogin(user, password) {
    if (!this.enabled) return { ok: true, user: null };
    const name = String(user || '').trim();
    const now = Date.now();
    const list = (this._fails.get(name.toLowerCase()) || []).filter((t) => now - t < FAIL_WINDOW_MS);
    if (list.length >= FAIL_LIMIT) {
      this._fails.set(name.toLowerCase(), list);
      const wait = Math.ceil((FAIL_WINDOW_MS - (now - list[0])) / 60000);
      return { ok: false, error: `尝试次数过多，约 ${Math.max(wait, 1)} 分钟后再试` };
    }
    if (name && String(password || '').length <= 200) {
      const u = this.users.verify(name, String(password || ''));
      if (u) {
        this._fails.delete(name.toLowerCase());
        return { ok: true, user: u };
      }
    }
    list.push(now);
    if (this._fails.size > 500) this._fails.clear(); // 防止用户名枚举把内存刷爆
    this._fails.set(name.toLowerCase(), list);
    return { ok: false, error: '用户名或密码不对' };
  }

  // ---------- Cookie ----------
  issueCookie(req, user) { return this._cookie(req, user, Date.now() + COOKIE_TTL_MS, Math.floor(COOKIE_TTL_MS / 1000)); }
  clearCookie(req) { return this._cookie(req, null, 0, 0); }

  _cookie(req, user, exp, maxAge) {
    const head = `${exp}.${user ? user.id : ''}.${user ? (user.epoch || 0) : 0}.${this.epoch}`;
    const parts = [
      `${COOKIE_NAME}=${head}.${hmacHex(this._cookieKey, head)}`,
      'Path=/', 'HttpOnly', 'SameSite=Strict', `Max-Age=${maxAge}`,
    ];
    // 经 HTTPS（直连 https 或 CF Tunnel 的 x-forwarded-proto）时加 Secure
    const fwd = String((req.headers && req.headers['x-forwarded-proto']) || '').toLowerCase();
    if (fwd === 'https' || (req.socket && req.socket.encrypted)) parts.push('Secure');
    return parts.join('; ');
  }

  _cookieUser(req) {
    const raw = String(req.headers.cookie || '');
    const m = new RegExp(COOKIE_NAME + '=([0-9]+)\\.(' + UID_RE + ')\\.([0-9]+)\\.([0-9]+)\\.([0-9a-f]{64})').exec(raw);
    if (!m) return null;
    const exp = m[1], uid = m[2], ue = m[3], ge = m[4], sig = m[5];
    if (Date.now() > Number(exp)) return null;
    if (Number(ge) !== this.epoch) return null; // 全部下线
    if (!safeEq(sig, hmacHex(this._cookieKey, `${exp}.${uid}.${ue}.${ge}`))) return null;
    const u = this.users.get(uid);
    if (!u || u.enabled === false) return null;
    if (String(u.epoch || 0) !== ue) return null; // 该用户退出 / 改密
    return u;
  }

  _basicUser(req) {
    const m = /^Basic ([A-Za-z0-9+/=]+)$/.exec(String(req.headers.authorization || ''));
    if (!m) return null;
    let pair = '';
    try { pair = Buffer.from(m[1], 'base64').toString('utf8'); } catch { return null; }
    if (!pair || pair.length > 256) return null;
    const i = pair.indexOf(':');
    if (i < 0) return null;
    return this.users.verify(pair.slice(0, i), pair.slice(i + 1));
  }

  // 返回对应的用户（含 id / username / role），未认证返回 null
  authenticate(req) {
    if (!this.enabled) return this.localUser;
    const u = this._cookieUser(req) || this._basicUser(req);
    if (!u) return null;
    return { id: u.id, username: u.username, displayName: u.displayName || u.username, role: u.role === 'admin' ? 'admin' : 'user' };
  }

  // ---------- 请求门禁 ----------
  // 未启用放行（本机模式）；Cookie / Basic 任一通过放行，并把 req.user 设上。
  // 页面请求未认证 → 302 登录页；API 请求未认证 → 401
  check(req, res) {
    if (!this.enabled) {
      req.user = this.localUser;
      return true;
    }
    const u = this.authenticate(req);
    if (u) {
      req.user = u;
      return true;
    }
    const accept = String(req.headers.accept || '');
    const wantsHtml = /text\/html/.test(accept) || /application\/xhtml/.test(accept);
    const isPage = (req.method === 'GET' || req.method === 'HEAD') && !/api\//.test(req.url) && wantsHtml;
    if (isPage) {
      const hintUser = this.users.list().length === 1 ? this.users.list()[0].username : '';
      res.writeHead(302, {
        'cache-control': 'no-store',
        location: '/login' + (this.showHint && hintUser ? `?hint=1&user=${encodeURIComponent(hintUser)}` : ''),
      });
      res.end();
    } else {
      res.writeHead(401, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ ok: false, error: 'unauthorized' }));
    }
    return false;
  }
}

module.exports = PanelAuth;
