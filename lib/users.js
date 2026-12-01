'use strict';
// 面板用户表（data/users.json）：用户、角色、密码哈希
// 密码用 scrypt 加盐；兼容旧版单密码 sha256("user:密码")，首次启动时迁出一个管理员。
// epoch 是会话纪元，退出或改密码 +1，只让这个用户的旧 Cookie 失效。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const USERS_FILE = 'users.json';
const USERNAME_RE = /^[A-Za-z0-9_.@-]{2,32}$/;
const MIN_PASSWORD = 6;
const ROLES = ['admin', 'user'];
const MAX_PASSWORD = 200;

function sha256(s) { return crypto.createHash('sha256').update(String(s)).digest('hex'); }
function safeEq(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
function newId() { return crypto.randomBytes(6).toString('hex'); }
function nowIso() { return new Date().toISOString(); }

// scrypt$<salt>$<hash>
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return `scrypt$${salt}$${hash}`;
}

// stored 支持：
//   scrypt$...            —— 当前格式
//   sha256pair$<hex>      —— 旧版面板密码：sha256("用户名:密码")
function verifyPassword(username, password, stored) {
  const s = String(stored || '');
  if (s.startsWith('scrypt$')) {
    const parts = s.split('$');
    if (parts.length !== 3 || !parts[1] || !parts[2]) return false;
    const expect = Buffer.from(parts[2], 'hex');
    let got;
    try { got = crypto.scryptSync(String(password), parts[1], expect.length); } catch { return false; }
    return got.length === expect.length && crypto.timingSafeEqual(got, expect);
  }
  if (s.startsWith('sha256pair$')) {
    return safeEq(sha256(String(username) + ':' + String(password)), s.slice('sha256pair$'.length));
  }
  return false;
}

function badRequest(msg) {
  const e = new Error(msg);
  e.status = 400;
  return e;
}

function publicUser(u) {
  return {
    id: u.id,
    username: u.username,
    displayName: u.displayName || u.username,
    role: u.role === 'admin' ? 'admin' : 'user',
    enabled: u.enabled !== false,
  };
}

class Users {
  constructor({ dataDir, config, log }) {
    this.dataDir = dataDir;
    this.file = path.join(dataDir, USERS_FILE);
    this.config = config || {};
    this.log = log;
    this.users = [];
    this.load();
    if (!this.users.length) this.seedFromEnv();
  }

  // ---------- 持久化 ----------
  load() {
    try {
      const j = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      this.users = (Array.isArray(j && j.users) ? j.users : [])
        .filter((u) => u && u.id && u.username && u.passHash)
        .map((u) => ({
          ...u,
          role: ROLES.includes(u.role) ? u.role : 'user',
          enabled: u.enabled !== false,
          epoch: Number.isInteger(u.epoch) ? u.epoch : 0,
        }));
    } catch { this.users = []; }
  }

  save() {
    try {
      fs.writeFileSync(this.file, JSON.stringify({ users: this.users }, null, 2), { mode: 0o600 });
      return true;
    } catch (e) {
      if (this.log) this.log.error('Users', `用户表落盘失败: ${e.message}`);
      return false;
    }
  }

  // 旧版只有一个面板密码：第一次启动时把它变成一个管理员账号，之后以 users.json 为准
  seedFromEnv() {
    const envHash = String(process.env.TA_PANEL_PASSWORD_HASH || '').trim().toLowerCase();
    const envPass = String(process.env.TA_PANEL_PASSWORD || '');
    const username = String(process.env.TA_PANEL_USER || 'admin').trim() || 'admin';
    const cfgHash = String((this.config.panel && this.config.panel.pass_hash) || '').trim().toLowerCase();
    let passHash = '';
    if (/^[0-9a-f]{64}$/.test(envHash)) passHash = 'sha256pair$' + envHash;
    else if (envPass) passHash = hashPassword(envPass);
    else if (/^[0-9a-f]{64}$/.test(cfgHash)) passHash = 'sha256pair$' + cfgHash;
    if (!passHash) return null;
    const u = {
      id: newId(),
      username: USERNAME_RE.test(username) ? username : 'admin',
      displayName: '管理员',
      role: 'admin',
      passHash,
      enabled: true,
      epoch: 0,
      createdAt: nowIso(),
      lastLoginAt: null,
    };
    this.users.push(u);
    this.save();
    if (this.log) {
      this.log.info('Users', `已从旧版面板密码迁移出管理员账号 ${u.username}（之后以 data/${USERS_FILE} 为准）`);
    }
    return u;
  }

  // ---------- 查询 ----------
  count() { return this.users.length; }
  list() { return this.users.slice(); }
  get(id) { return this.users.find((u) => u.id === id) || null; }
  byName(username) {
    const n = String(username || '').trim().toLowerCase();
    if (!n) return null;
    return this.users.find((u) => String(u.username).toLowerCase() === n) || null;
  }
  adminCount() { return this.users.filter((u) => u.role === 'admin' && u.enabled !== false).length; }
  primaryAdminId() {
    const a = this.users.find((u) => u.role === 'admin' && u.enabled !== false) || this.users[0];
    return a ? a.id : '';
  }
  publicList() { return this.users.map(publicUser); }

  // ---------- 增删改 ----------
  create({ username, password, role, displayName } = {}) {
    const name = String(username || '').trim();
    if (!USERNAME_RE.test(name)) throw badRequest('用户名 2-32 位，只能字母、数字和 _ . @ -');
    if (this.byName(name)) throw badRequest(`用户名「${name}」已经存在`);
    const pw = String(password || '');
    if (pw.length < MIN_PASSWORD) throw badRequest(`密码至少 ${MIN_PASSWORD} 位`);
    if (pw.length > MAX_PASSWORD) throw badRequest('密码太长了');
    const r = role === undefined ? 'user' : String(role);
    if (!ROLES.includes(r)) throw badRequest('角色只能是 admin 或 user');
    const u = {
      id: newId(),
      username: name,
      displayName: String(displayName || '').trim() || name,
      role: r,
      passHash: hashPassword(pw),
      enabled: true,
      epoch: 0,
      createdAt: nowIso(),
      lastLoginAt: null,
    };
    this.users.push(u);
    this.save();
    if (this.log) this.log.info('Users', `已创建用户 ${u.username}（${u.role}）`);
    return u;
  }

  update(id, patch = {}) {
    const u = this.get(id);
    if (!u) throw badRequest('用户不存在');
    if (patch.displayName !== undefined) u.displayName = String(patch.displayName).trim() || u.username;
    if (patch.role !== undefined) {
      if (!ROLES.includes(String(patch.role))) throw badRequest('角色只能是 admin 或 user');
      u.role = String(patch.role);
    }
    if (patch.enabled !== undefined) u.enabled = !!patch.enabled;
    if (patch.password !== undefined && patch.password !== '') this.setPassword(id, patch.password);
    this.save();
    return u;
  }

  setPassword(id, password) {
    const u = this.get(id);
    if (!u) throw badRequest('用户不存在');
    const pw = String(password || '');
    if (pw.length < MIN_PASSWORD) throw badRequest(`密码至少 ${MIN_PASSWORD} 位`);
    if (pw.length > MAX_PASSWORD) throw badRequest('密码太长了');
    u.passHash = hashPassword(pw);
    u.epoch = (u.epoch || 0) + 1; // 旧会话全部作废
    this.save();
    return u;
  }

  remove(id) {
    const i = this.users.findIndex((u) => u.id === id);
    if (i < 0) throw badRequest('用户不存在');
    const u = this.users[i];
    this.users.splice(i, 1);
    this.save();
    if (this.log) this.log.info('Users', `已删除用户 ${u.username}`);
    return { ok: true, user: publicUser(u) };
  }

  bumpEpoch(id) {
    const u = this.get(id);
    if (!u) return null;
    u.epoch = (u.epoch || 0) + 1;
    this.save();
    return u;
  }

  touch(id) {
    const u = this.get(id);
    if (!u) return;
    u.lastLoginAt = nowIso();
    this.save();
  }

  // 校验用户名密码；停用的用户一律不通过
  verify(username, password) {
    const u = this.byName(username);
    if (!u || u.enabled === false) return null;
    if (!verifyPassword(u.username, password, u.passHash)) return null;
    return u;
  }
}

module.exports = Users;
module.exports.publicUser = publicUser;
module.exports.hashPassword = hashPassword;
module.exports.verifyPassword = verifyPassword;
module.exports.MIN_PASSWORD = MIN_PASSWORD;
