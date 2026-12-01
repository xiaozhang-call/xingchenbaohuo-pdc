// 账号池：每个账号一套独立目录 + 独立 Auth/Api/KeepAlive/Scheduler/Timeline
// 用途：多账号保活、积分、电源管理；登录串行排队，避免同时登录触发风控
// 多用户：每个账号记录带 owner（面板用户 id），普通用户只能看到/操作自己的账号
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const Auth = require('./auth');
const Login = require('./login');
const Api = require('./api');
const KeepAlive = require('./keepalive');
const Power = require('./power');
const Scheduler = require('./scheduler');
const Timeline = require('./timeline');
const Log = require('./log');
const Notifier = require('./notify');
const Channels = require('./channels');

const ACCOUNTS_FILE = 'accounts.json';
const LOGIN_GAP_MS = 3000;   // 两次登录之间的最小间隔
const LOGIN_LOCK_MS = 90 * 1000; // 单次登录最长占用（含滑块重试）

class Accounts {
  constructor({ dataDir, config, notifier, log, offline, defaultOwner }) {
    this.dataDir = dataDir;
    this.root = path.join(dataDir, 'accounts');
    this.file = path.join(dataDir, ACCOUNTS_FILE);
    this.config = config;          // 全局配置（notify / api_base / 默认保活参数）
    this.notifier = notifier;
    this.log = log;
    this.offline = !!offline;
    this.defaultOwner = defaultOwner || ''; // 老数据没有 owner 时归给主管理员
    this.ctx = new Map();          // id -> 运行上下文
    this.records = [];             // 账号记录
    fs.mkdirSync(this.root, { recursive: true });
    this.load();
    this.migrateLegacy();
    this.loginChain = Promise.resolve();
    this.lastLoginAt = 0;
  }

  // ---------- 持久化 ----------
  load() {
    try {
      const j = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      this.records = (Array.isArray(j && j.accounts) ? j.accounts : []).filter((a) => a && a.id);
    } catch { this.records = []; }
    // 老数据没有所有者：归给主管理员（本机免登录模式先留空，之后加用户时会补上）
    let changed = false;
    for (const r of this.records) {
      if (!r.owner && this.defaultOwner) { r.owner = this.defaultOwner; changed = true; }
    }
    if (changed) this.save();
  }

  save() {
    try {
      fs.writeFileSync(this.file, JSON.stringify({ accounts: this.records }, null, 2));
    } catch (e) {
      this.log.error('Accounts', `账号列表落盘失败: ${e.message}`);
    }
  }

  // 旧版单账号数据（data/jwt.txt + data/config.json 的 auth）自动升级成一个账号
  migrateLegacy() {
    if (this.records.length) return;
    const legacyCfg = path.join(this.dataDir, 'config.json');
    let cfg = null;
    try { cfg = JSON.parse(fs.readFileSync(legacyCfg, 'utf8')); } catch { /* 没有就算了 */ }
    const acc = cfg && cfg.auth && cfg.auth.account;
    const jwt = path.join(this.dataDir, 'jwt.txt');
    if (!acc && !fs.existsSync(jwt)) return;
    const rec = {
      id: newId(),
      name: acc ? maskAccount(acc) : '默认账号',
      account: acc || '',
      passwordEnc: (cfg && cfg.auth && cfg.auth.passwordEnc) || '',
      enabled: true,
      owner: this.defaultOwner || '',
      createdAt: new Date().toISOString(),
    };
    const dir = path.join(this.root, rec.id);
    fs.mkdirSync(dir, { recursive: true });
    if (fs.existsSync(jwt)) fs.copyFileSync(jwt, path.join(dir, 'jwt.txt'));
    const secret = path.join(this.dataDir, '.secret');
    if (fs.existsSync(secret)) fs.copyFileSync(secret, path.join(dir, '.secret'));
    if (cfg) {
      const keep = { auth: { account: rec.account, passwordEnc: rec.passwordEnc, autoRelogin: true, reloginDays: 7 } };
      fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(keep, null, 2));
    }
    this.records.push(rec);
    this.save();
    this.log.info('Accounts', `已把旧版单账号（${rec.name}）迁移到账号池`);
  }

  // ---------- 实例化 ----------
  ctxOf(id) {
    const rec = this.records.find((a) => a.id === id);
    if (!rec) return null;
    if (this.ctx.has(id)) return this.ctx.get(id);
    const c = this.build(rec);
    this.ctx.set(id, c);
    return c;
  }

  build(rec) {
    const dir = path.join(this.root, rec.id);
    fs.mkdirSync(dir, { recursive: true });
    const log = new Log(dir);
    const login = new Login(dir, log);
    const cfgFile = path.join(dir, 'config.json');
    const saved = readJson(cfgFile) || {};
    const cfg = {
      _file: cfgFile,
      token_file: path.join(dir, 'jwt.txt'),
      api_base: this.config.api_base,
      auth: Object.assign({ account: rec.account || '', passwordEnc: rec.passwordEnc || '', autoRelogin: true, reloginDays: 7 }, saved.auth || {}),
      keepalive: Object.assign({ enabled: true, mode: 'ticket', refreshSec: 300 }, this.config.keepalive || {}, saved.keepalive || {}),
      points: Object.assign({ claim_time: '08:05', catchup_on_start: true, poll_minutes: 10 }, this.config.points || {}, saved.points || {}),
      power: { restart_plan: Object.assign({ enabled: false, mode: 'daily', time: '04:30', weekday: 0 }, (this.config.power && this.config.power.restart_plan) || {}, (saved.power && saved.power.restart_plan) || {}) },
      notify: this.config.notify,
    };
    // 账号密码以 accounts.json 为准（登录/删除时更新）
    cfg.auth.account = rec.account || '';
    cfg.auth.passwordEnc = rec.passwordEnc || '';

    const auth = new Auth(cfg, log, login);
    const api = new Api(auth, cfg, log);
    const timeline = new Timeline(dir, log);
    // 账号级通知：配了自己的 webhook 就用自己的，否则回落到全局
    const notifierInst = new Notifier(
      Object.assign({}, this.config, { notify: mergeNotify(this.config.notify, rec.notify) }),
      log,
    );
    const notifier = {
      event: (key, title, content, cooldown) => notifierInst.event(
        key,
        `[${rec.name || maskAccount(rec.account) || rec.id}] ${title}`,
        content,
        cooldown,
      ),
    };
    const ka = new KeepAlive(auth, cfg, log, notifier, timeline);
    const power = new Power(cfg, log, notifier, ka);
    const scheduler = new Scheduler({ config: cfg, log, api, ka, power, notifier });
    power.setBusyCheck(() => scheduler.running);

    const c = { rec, dir, log, login, cfg, auth, api, ka, power, scheduler, timeline, notifier, notifierInst, svcTimer: null };

    auth.onToken(async (jwt) => {
      api.bindToken(jwt);
      ka.bindToken(jwt);
      if (this.offline) return;
      if (cfg.keepalive.enabled) ka.start(jwt);
      await api.refreshPoints().catch(() => {});
      scheduler.start();
      ka.pollServiceStatus().catch(() => {});
      if (c.svcTimer) clearInterval(c.svcTimer);
      c.svcTimer = setInterval(() => { ka.pollServiceStatus().catch(() => {}); }, 10 * 60 * 1000);
      if (c.svcTimer.unref) c.svcTimer.unref();
    });
    return c;
  }

  // ---------- 启动 / 停止 ----------
  async startAll() {
    let i = 0;
    for (const rec of this.records) {
      if (rec.enabled === false) continue;
      const c = this.ctxOf(rec.id);
      if (!c) continue;
      // 错峰启动：每个账号间隔 800ms，避免同时刷平台接口
      if (i++ > 0) await sleep(800);
      c.auth.init().catch((e) => c.log.error('Auth', `初始化失败: ${e.message}`));
    }
  }

  stopAll() {
    for (const [, c] of this.ctx) {
      try { c.ka.stop(); } catch { /* 忽略 */ }
      try { clearInterval(c.svcTimer); } catch { /* 忽略 */ }
      try { clearInterval(c.power.planTimer); } catch { /* 忽略 */ }
      try { clearInterval(c.scheduler.pollTimer); } catch { /* 忽略 */ }
      try { clearTimeout(c.scheduler.timer); } catch { /* 忽略 */ }
    }
  }

  // ---------- 登录串行队列 ----------
  async queueLogin(fn) {
    const prev = this.loginChain;
    let release;
    this.loginChain = new Promise((r) => { release = r; });
    await prev.catch(() => {});
    const wait = LOGIN_GAP_MS - (Date.now() - this.lastLoginAt);
    if (wait > 0) await sleep(wait);
    let timer = null;
    try {
      return await Promise.race([
        fn(),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('登录超时（可能卡在验证码）')), LOGIN_LOCK_MS);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer); // 不清掉的话，赢的那次结束后超时分支还会 reject，变成未处理异常
      this.lastLoginAt = Date.now();
      release();
    }
  }

  // ---------- 账号增删改 ----------
  add({ name, account, password, remember = true, owner }) {
    const acc = String(account || '').trim();
    if (!acc) throw badRequest('账号不能为空');
    const dup = this.records.find((r) => r.account === acc);
    if (dup) throw badRequest(`这个账号已经在列表里了（${dup.name}），换个手机号再试`);
    const rec = {
      id: newId(),
      name: String(name || '').trim() || maskAccount(acc),
      account: acc,
      passwordEnc: '',
      enabled: true,
      owner: owner || this.defaultOwner || '',
      createdAt: new Date().toISOString(),
    };
    this.records.push(rec);
    this.save();
    const c = this.ctxOf(rec.id);
    if (c && password && remember) {
      // 用该账号自己的密钥加密密码（每个账号目录里的 .secret 不同）
      rec.passwordEnc = c.login.encryptPassword(password);
      c.cfg.auth.account = acc;
      c.cfg.auth.passwordEnc = rec.passwordEnc;
      writeJson(c.cfg._file, stripInternal(c.cfg));
      this.save();
    }
    this.log.info('Accounts', `已添加账号 ${rec.name}`);
    return rec;
  }

  update(id, patch = {}) {
    const rec = this.records.find((a) => a.id === id);
    if (!rec) throw badRequest('账号不存在');
    if (patch.name !== undefined) rec.name = String(patch.name).trim() || rec.name;
    if (patch.enabled !== undefined) rec.enabled = !!patch.enabled;
    if (patch.owner !== undefined && patch.owner !== rec.owner) {
      // 换归属只改账号列表，凭据和目录都不动
      rec.owner = String(patch.owner || '');
    }
    if (patch.notify && typeof patch.notify === 'object') {
      rec.notify = Object.assign({}, rec.notify || {}, patch.notify);
      const c = this.ctx.get(id);
      if (c && c.notifierInst) {
        c.notifierInst.config = Object.assign({}, this.config, { notify: mergeNotify(this.config.notify, rec.notify) });
        c.notifierInst.reset();
      }
    }
    this.save();
    const c = this.ctx.get(id);
    if (c && rec.enabled === false) { try { c.ka.stop(); } catch { /* 忽略 */ } }
    return rec;
  }

  remove(id) {
    const i = this.records.findIndex((a) => a.id === id);
    if (i < 0) throw badRequest('账号不存在');
    const rec = this.records[i];
    const c = this.ctx.get(id);
    if (c) {
      try { c.ka.stop(); } catch { /* 忽略 */ }
      try { clearInterval(c.svcTimer); } catch { /* 忽略 */ }
      try { clearInterval(c.power.planTimer); } catch { /* 忽略 */ }
      this.ctx.delete(id);
    }
    this.records.splice(i, 1);
    this.save();
    try { fs.rmSync(path.join(this.root, id), { recursive: true, force: true }); } catch { /* 忽略 */ }
    this.log.info('Accounts', `已删除账号 ${rec.name}`);
    return { ok: true };
  }

  logout(id) {
    const c = this.ctxOf(id);
    if (!c) throw badRequest('账号不存在');
    const rec = this.records.find((a) => a.id === id);
    rec.passwordEnc = '';
    this.save();
    this.ctx.delete(id);
    return c.auth.clearLogin();
  }

  // ---------- 归属 / 可见性 ----------
  // user: { id, role }；管理员能看全部，普通用户只看 owner 是自己的
  listFor(user) {
    if (!user) return [];
    if (user.role === 'admin') return this.records.slice();
    return this.records.filter((r) => r.owner === user.id);
  }

  canAccess(user, id) {
    const rec = this.records.find((a) => a.id === id);
    if (!rec || !user) return false;
    return user.role === 'admin' || rec.owner === user.id;
  }

  countFor(ownerId) {
    return this.records.filter((r) => r.owner === ownerId).length;
  }

  // 删除用户时把账号转给别人（默认交给主管理员），不销毁凭据
  reassignOwner(fromId, toId) {
    let n = 0;
    for (const r of this.records) {
      if (r.owner === fromId) { r.owner = String(toId || ''); n++; }
    }
    if (n) this.save();
    return n;
  }

  // 全部暂停 / 恢复：只作用于这个用户能看到的账号
  pauseAll(user) {
    let n = 0;
    for (const rec of this.listFor(user)) {
      if (rec.enabled === false) continue;
      rec.enabled = false;
      n++;
      const c = this.ctx.get(rec.id);
      if (c) { try { c.ka.stop(); } catch { /* 忽略 */ } }
    }
    this.save();
    this.log.warn('Accounts', `已暂停 ${this.records.length} 个账号中的 ${n} 个（操作人 ${user ? user.username : '?'}）`);
    return { ok: true, paused: n, total: this.listFor(user).length };
  }

  // 恢复全部：有 JWT 的直接重新开始保活，没有的需要重新登录
  resumeAll(user) {
    let n = 0;
    let needLogin = 0;
    const list = this.listFor(user);
    for (const rec of list) {
      if (rec.enabled !== false) continue;
      rec.enabled = true;
      n++;
      const c = this.ctx.get(rec.id) || this.ctxOf(rec.id);
      if (c && c.auth.jwt && this.config.keepalive && this.config.keepalive.enabled !== false) {
        try { c.ka.start(c.auth.jwt); } catch { /* 忽略 */ }
      } else if (c && !c.auth.jwt) needLogin++;
    }
    this.save();
    this.log.info('Accounts', `已恢复 ${n} 个账号${needLogin ? `，其中 ${needLogin} 个需要重新登录` : ''}（操作人 ${user ? user.username : '?'}）`);
    return { ok: true, resumed: n, need_login: needLogin, total: list.length };
  }

  // 单账号发测试通知（返回每个渠道的结果）
  async testNotify(id, channel) {
    const c = this.ctxOf(id);
    if (!c) throw badRequest('账号不存在');
    const title = '测试通知';
    const content = `账号 ${c.rec.name}\n时间：${new Date().toLocaleString('zh-CN')}`;
    if (channel) {
      // 测试还没保存的渠道配置
      const ch = Channels.normalizeChannel(channel);
      if (!ch) throw badRequest('渠道类型不对');
      const r = await Channels.sendOne(ch, title, content);
      return { ok: r.ok, results: [{ ok: r.ok, error: r.error, channel: r.channel }], error: r.error };
    }
    const r = await c.notifierInst.test(null, title, content);
    return r;
  }

  // 全局通知配置变了：把已经跑起来的账号通知器一起换掉
  refreshNotify() {
    for (const rec of this.records) {
      const c = this.ctx.get(rec.id);
      if (!c || !c.notifierInst) continue;
      c.notifierInst.config = Object.assign({}, this.config, { notify: mergeNotify(this.config.notify, rec.notify) });
      c.notifierInst.reset();
    }
  }

  // ---------- 登录 / 续期 ----------
  async login(id, { account, password, remember = true }) {
    const rec = this.records.find((a) => a.id === id);
    if (!rec) throw badRequest('账号不存在');
    if (this.offline) throw badRequest('离线自检模式，不执行登录');
    const c = this.ctxOf(id);
    const acc = String(account || rec.account || '').trim();
    let r;
    try {
      r = await this.queueLogin(() => c.auth.loginAndStore(acc, String(password), { remember }));
    } catch (e) {
      this.noteFailure(rec, e);
      throw e;
    }
    this.noteSuccess(rec);
    // 登录成功（或密码已验证但换币失败）后同步到账号列表
    const cfgAuth = (c.cfg && c.cfg.auth) || {};
    if (cfgAuth.account) rec.account = cfgAuth.account;
    if (cfgAuth.passwordEnc) rec.passwordEnc = cfgAuth.passwordEnc;
    if (!rec.name || rec.name === maskAccount(rec.account)) rec.name = maskAccount(rec.account);
    this.save();
    return r;
  }

  async relogin(id) {
    const c = this.ctxOf(id);
    if (!c) throw badRequest('账号不存在');
    const rec = this.records.find((a) => a.id === id);
    try {
      const r = await this.queueLogin(() => c.auth.reloginSaved());
      this.noteSuccess(rec);
      return r;
    } catch (e) {
      this.noteFailure(rec, e);
      throw e;
    }
  }

  // 失败计数；只有「认证类」错误累计到 3 次才自动暂停，避免验证码抖动把账号停掉
  noteFailure(rec, e) {
    if (!rec) return;
    const msg = String((e && e.message) || e);
    const authLike = /401|失效|封禁|禁用|停用|账号异常|密码错误|账号或密码/.test(msg);
    rec.failCount = (rec.failCount || 0) + 1;
    rec.lastError = msg.slice(0, 160);
    if (authLike && rec.failCount >= 3 && rec.enabled !== false) {
      rec.enabled = false;
      rec.pausedAt = new Date().toISOString();
      this.save();
      this.log.warn('Accounts', `${rec.name} 连续认证失败 ${rec.failCount} 次，已自动暂停（可在面板重新启用）`);
      return;
    }
    this.save();
  }

  noteSuccess(rec) {
    if (!rec) return;
    rec.failCount = 0;
    rec.lastError = null;
    this.save();
  }

  // ---------- 动作 ----------
  toggle(id) {
    const c = this.ctxOf(id);
    if (!c) throw badRequest('账号不存在');
    return c.ka.toggle();
  }

  reconnect(id) {
    const c = this.ctxOf(id);
    if (!c) throw badRequest('账号不存在');
    return c.ka.reconnect();
  }

  openDesktop(id) {
    const c = this.ctxOf(id);
    if (!c) throw badRequest('账号不存在');
    return c.ka.freshConnectUrl();
  }

  claim(id) {
    const c = this.ctxOf(id);
    if (!c) throw badRequest('账号不存在');
    return c.scheduler.triggerClaim('manual');
  }

  restart(id) {
    const c = this.ctxOf(id);
    if (!c) throw badRequest('账号不存在');
    return c.ka.platformRestart();
  }

  rebuild(id) {
    const c = this.ctxOf(id);
    if (!c) throw badRequest('账号不存在');
    return c.ka.platformRebuild();
  }

  cancelQueue(id) {
    const c = this.ctxOf(id);
    if (!c) throw badRequest('账号不存在');
    return c.ka.platformCancel();
  }

  serviceStatus(id) {
    const c = this.ctxOf(id);
    if (!c) throw badRequest('账号不存在');
    return c.ka.pollServiceStatus();
  }

  timeline(id) {
    const c = this.ctxOf(id);
    if (!c) throw badRequest('账号不存在');
    return c.timeline.stats(7);
  }

  logs(id, n = 200) {
    const c = this.ctxOf(id);
    if (!c) throw badRequest('账号不存在');
    return c.log.tail(n);
  }

  // 账号级配置（保活间隔 / 领取时间 / 重启计划）
  patchConfig(id, patch = {}) {
    const c = this.ctxOf(id);
    if (!c) throw badRequest('账号不存在');
    const cfg = c.cfg;
    if (patch.keepalive && patch.keepalive.refreshSec != null) {
      cfg.keepalive.refreshSec = Math.max(60, parseInt(patch.keepalive.refreshSec, 10) || 300);
      c.ka.refreshSec = cfg.keepalive.refreshSec;
    }
    if (patch.keepalive && patch.keepalive.enabled !== undefined) {
      cfg.keepalive.enabled = !!patch.keepalive.enabled;
    }
    if (patch.points && patch.points.claim_time != null && /^\d{2}:\d{2}$/.test(String(patch.points.claim_time))) {
      cfg.points.claim_time = String(patch.points.claim_time);
      c.scheduler.reschedule();
    }
    if (patch.points && patch.points.catchup_on_start !== undefined) cfg.points.catchup_on_start = !!patch.points.catchup_on_start;
    if (patch.plan && typeof patch.plan === 'object') {
      cfg.power.restart_plan = Power.normalizePlan(patch.plan);
      c.power.applyPlan(cfg.power.restart_plan);
    }
    writeJson(cfg._file, stripInternal(cfg));
    return { ok: true, keepalive: cfg.keepalive, points: cfg.points, plan: cfg.power.restart_plan };
  }

  // ---------- 查询 ----------
  detail(id) {
    const c = this.ctxOf(id);
    if (!c) return null;
    return {
      id: c.rec.id,
      name: c.rec.name,
      auth: c.auth.status(),
      keepalive: c.ka.status(),
      points: c.api.pointsSnapshot(),
      power: c.power.status(),
      scheduler: c.scheduler.status(),
      timeline: safe(() => c.timeline.stats(7), null),
      notify: c.rec.notify || null,
      log: c.log.tail(50),
    };
  }

  summary(list) {
    const records = Array.isArray(list) ? list : this.records;
    return records.map((rec) => {
      const c = this.ctxOf(rec.id);
      if (!c) {
        return { id: rec.id, name: rec.name, account_masked: maskAccount(rec.account), enabled: rec.enabled !== false,
          owner: rec.owner || '', ok: false, state: 'off', instance_status_text: null, points: null, today_down: 0, last_error: null };
      }
      const ka = c.ka.status();
      const st = safe(() => c.timeline.stats(7), null);
      return {
        id: rec.id,
        name: rec.name,
        account_masked: maskAccount((c.auth.config.auth && c.auth.config.auth.account) || rec.account),
        owner: rec.owner || '',
        enabled: rec.enabled !== false,
        ok: !!c.auth.jwt,
        state: ka.state,
        instance_status_text: ka.instance_status_text,
        points: c.api.pointsSnapshot().balance,
        today_down: st ? st.today_down : 0,
        fail_count: rec.failCount || 0,
        last_error: rec.lastError || c.auth.status().error || ka.last_error || null,
      };
    });
  }

  summaryFor(user) {
    return this.summary(this.listFor(user));
  }

  findByAccount(acc) {
    return this.records.find((r) => r.account === acc) || null;
  }
}


// 全局通知配置 + 账号自己的通知配置 → Notifier 需要的结构
// 全局渠道 + 账号自己的渠道 → 这个账号实际生效的通知配置
// 账号配了自己的渠道就只用自己的（老的单个 webhook 也算自己的）；否则跟随全局
function mergeNotify(globalN, recN) {
  const g = globalN || {};
  const r = recN || {};
  const gList = Channels.normalizeList(g.channels);
  const recList = Channels.normalizeList(r.channels);
  const legacy = r.webhook
    ? Channels.normalizeList([{ type: 'wecom', name: '企业微信机器人', enabled: true, config: { webhook: r.webhook } }])
    : [];
  const gLegacy = (!gList.length && g.wecomWebhook)
    ? Channels.normalizeList([{ type: 'wecom', name: '企业微信机器人', enabled: true, config: { webhook: g.wecomWebhook } }])
    : [];
  return {
    enabled: r.enabled !== undefined ? !!r.enabled : (g.enabled !== false),
    cooldownMin: r.cooldownMin || g.cooldownMin || 30,
    channels: recList.length ? recList : (legacy.length ? legacy : (gList.length ? gList : gLegacy)),
  };
}

function badRequest(msg) {
  const e = new Error(msg);
  e.status = 400;
  return e;
}
function newId() { return crypto.randomBytes(4).toString('hex'); }
function maskAccount(acc) {
  const s = String(acc || '');
  if (/^\d{11}$/.test(s)) return s.slice(0, 3) + '****' + s.slice(7);
  if (s.length > 8) return s.slice(0, 3) + '***' + s.slice(-2);
  return s || '未登录';
}
function readJson(f) { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } }
function writeJson(f, o) { try { fs.writeFileSync(f, JSON.stringify(o, null, 2)); } catch { /* 忽略 */ } }
function stripInternal(cfg) { const o = Object.assign({}, cfg); delete o._file; return o; }
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function safe(fn, dflt) { try { return fn(); } catch { return dflt; } }

module.exports = Accounts;
module.exports.mergeNotify = mergeNotify;
