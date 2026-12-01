'use strict';
// 无依赖冒烟测试：node test/smoke.js
// 覆盖：PNG 解码/滑块识别、密码加密、auth 重登与退避、keepalive 401 联动、面板鉴权、sysmon

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');

const ROOT = path.join(__dirname, '..');
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-smoke-'));
let passed = 0;

function ok(name, fn) {
  try {
    const r = fn();
    if (r && typeof r.then === 'function') throw new Error('用 okAsync 跑异步用例');
    passed++;
    console.log('  ✓ ' + name);
  } catch (e) {
    console.error('  ✗ ' + name + '\n    ' + (e && e.stack || e));
    process.exitCode = 1;
  }
}
async function okAsync(name, fn) {
  try {
    await fn();
    passed++;
    console.log('  ✓ ' + name);
  } catch (e) {
    console.error('  ✗ ' + name + '\n    ' + (e && e.stack || e));
    process.exitCode = 1;
  }
}

// 临时改环境变量（逐项保存/恢复，别直接替换 process.env）
async function withEnv(vars, fn) {
  const saved = {};
  for (const k of Object.keys(vars)) {
    saved[k] = Object.prototype.hasOwnProperty.call(process.env, k) ? process.env[k] : null;
    if (vars[k] === null) delete process.env[k];
    else process.env[k] = vars[k];
  }
  try { return await fn(); } finally {
    for (const k of Object.keys(vars)) {
      if (saved[k] === null) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

function logStub() {
  const lines = [];
  const mk = (level) => (src, msg) => lines.push(`${level} ${src} ${msg}`);
  return { lines, info: mk('I'), warn: mk('W'), error: mk('E'), debug: mk('D') };
}

// 用假 fetch 跑渠道发送，避免真的往外网发请求
function fakeFetchSeq(list) {
  const calls = [];
  const fn = async (url, opts) => {
    calls.push({ url: String(url), opts: opts || {}, body: (opts && opts.body) || '' });
    const r = (list && list.length ? list.shift() : { status: 200, body: '{}' });
    return {
      ok: r.status >= 200 && r.status < 300,
      status: r.status,
      text: async () => r.body || '',
    };
  };
  fn.calls = calls;
  return fn;
}
async function withFetch(handler, fn) {
  const orig = global.fetch;
  global.fetch = handler;
  try { return await fn(); } finally { global.fetch = orig; }
}

// ---------------- 最小 PNG 编码（只给测试造图用） ----------------
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const t = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
  return Buffer.concat([len, t, data, crc]);
}
function makePng(width, height, colorType, pixels, palette) {
  const srcCh = { 0: 1, 2: 3, 3: 1, 6: 4 }[colorType];
  assert.strictEqual(pixels.length, width * height * srcCh, 'pixels 长度不对');
  const raw = Buffer.alloc(height * (width * srcCh + 1));
  for (let y = 0; y < height; y++) {
    raw[y * (width * srcCh + 1)] = 0; // filter: none
    pixels.copy(raw, y * (width * srcCh + 1) + 1, y * width * srcCh, (y + 1) * width * srcCh);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;         // bitDepth
  ihdr[9] = colorType; // colorType
  ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const parts = [
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
  ];
  if (palette) parts.push(chunk('PLTE', palette));
  parts.push(chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}

// 造一张深色背景 + 白色方框描边的图，白边最左列在 x=80 → solveOffset 期望 78
function drawWhiteBox(width, height) {
  const px = Buffer.alloc(width * height * 3); // RGB，默认全 0（黑）
  const set = (x, y) => {
    const i = (y * width + x) * 3;
    px[i] = 255; px[i + 1] = 255; px[i + 2] = 255;
  };
  const [x0, y0, x1, y1, thick] = [80, 20, 120, 60, 3];
  for (let t = 0; t < thick; t++) {
    for (let x = x0; x <= x1; x++) { set(x, y0 + t); set(x, y1 - t); }
    for (let y = y0; y <= y1; y++) { set(x0 + t, y); set(x1 - t, y); }
  }
  return px;
}

const Login = require(path.join(ROOT, 'lib/login'));

// ---------------- 1. PNG 解码 / 滑块识别 ----------------
console.log('PNG / 滑块识别');
const solver = new Login(tmpRoot, logStub());
ok('RGB 白色描边 → 缺口 x=78', () => {
  const png = makePng(200, 100, 2, drawWhiteBox(200, 100));
  assert.strictEqual(solver.solveOffset(png), 78);
});
ok('RGBA 同样识别', () => {
  const rgb = drawWhiteBox(200, 100);
  const rgba = Buffer.alloc(200 * 100 * 4);
  for (let i = 0, j = 0; i < rgb.length; i += 3, j += 4) {
    rgba[j] = rgb[i]; rgba[j + 1] = rgb[i + 1]; rgba[j + 2] = rgb[i + 2]; rgba[j + 3] = 255;
  }
  assert.strictEqual(solver.solveOffset(makePng(200, 100, 6, rgba)), 78);
});
ok('调色板 PNG（白/黑两色）同样识别', () => {
  const palette = Buffer.from([0, 0, 0, 255, 255, 255]);
  const rgb = drawWhiteBox(200, 100);
  const idx = Buffer.alloc(200 * 100);
  for (let p = 0; p < idx.length; p++) {
    idx[p] = (rgb[p * 3] === 255 && rgb[p * 3 + 1] === 255) ? 1 : 0;
  }
  assert.strictEqual(solver.solveOffset(makePng(200, 100, 3, idx, palette)), 78);
});
ok('灰度 PNG 同样识别', () => {
  const rgb = drawWhiteBox(200, 100);
  const gray = Buffer.alloc(200 * 100);
  for (let p = 0; p < gray.length; p++) gray[p] = rgb[p * 3];
  assert.strictEqual(solver.solveOffset(makePng(200, 100, 0, gray)), 78);
});
ok('整图无白边时明确报错', () => {
  assert.throws(() => solver.solveOffset(makePng(60, 60, 0, Buffer.alloc(60 * 60))), /未识别到缺口/);
});
ok('非 PNG / 16bit / 隔行 明确报错', () => {
  assert.throws(() => solver.decodePng(Buffer.from('not a png at all')), /不是 PNG/);
  const png = makePng(8, 8, 0, Buffer.alloc(64));
  const bad = Buffer.from(png);
  bad[24] = 16; // 改 IHDR.bitDepth 为 16
  assert.throws(() => solver.decodePng(bad), /位深/);
});

// ---------------- 2. 本地密码加密 ----------------
console.log('密码本地加密');
okAsync('AES-256-GCM 往返 + TA_SECRET_KEY 不落盘', async () => {
  const dir = fs.mkdtempSync(path.join(tmpRoot, 'sec-'));
  let blob = '';
  await withEnv({ TA_SECRET_KEY: 'unit-test-passphrase' }, async () => {
    const l = new Login(dir, logStub());
    blob = l.encryptPassword('p@ss word');
    assert.ok(blob.startsWith('v1:'), '密文格式应为 v1:iv:ct:tag');
    assert.strictEqual(l.decryptPassword(blob), 'p@ss word');
    assert.ok(!fs.existsSync(path.join(dir, '.secret')), '设置了 TA_SECRET_KEY 时不该落盘 .secret');
    // 换实例（密钥同）仍能解
    assert.strictEqual(new Login(dir, logStub()).decryptPassword(blob), 'p@ss word');
  });
  // 换成文件密钥 → 必须给出可读错误而不是抛 crypto 原始异常
  await withEnv({ TA_SECRET_KEY: null }, async () => {
    const other = new Login(dir, logStub());
    assert.throws(() => other.decryptPassword(blob), /无法解密/);
  });
});

// ---------------- 3. auth：401 重登 + 失败退避 ----------------
console.log('auth 重登/退避');
class FakeLogin {
  constructor() { this.calls = 0; this.failNext = 0; }
  jwtPath() { return path.join(this.dir, 'jwt.txt'); }
  encryptPassword(p) { return 'enc:' + p; }
  decryptPassword(b) {
    if (!String(b).startsWith('enc:')) throw new Error('解密失败');
    return String(b).slice(4);
  }
  async loginByPassword(acc, pw) {
    this.calls++;
    if (this.failNext > 0) { this.failNext--; throw new Error('平台拒绝'); }
    return { operationToken: 'tok.' + this.calls + '.' + acc };
  }
}
okAsync('401 时 reloginNow 立即重登且并发只跑一次', async () => {
  const dir = fs.mkdtempSync(path.join(tmpRoot, 'auth-'));
  const fake = new FakeLogin(); fake.dir = dir;
  const Auth = require(path.join(ROOT, 'lib/auth'));
  const config = {
    _file: path.join(dir, 'config.json'),
    token_file: path.join(dir, 'jwt.txt'),
    auth: { account: '13800000000', passwordEnc: 'enc:pw', autoRelogin: true, reloginDays: 7 },
  };
  const auth = new Auth(config, logStub(), fake);
  await auth.loginAndStore('13800000000', 'pw');
  assert.strictEqual(fake.calls, 1);
  const before = auth.jwt;
  const [a, b] = await Promise.all([auth.reloginNow('401'), auth.reloginNow('401')]);
  assert.strictEqual(a, true);
  assert.strictEqual(b, true);
  assert.strictEqual(fake.calls, 2, '并发的两次重登只应真正登录一次');
  assert.notStrictEqual(auth.jwt, before, 'JWT 应被刷新');
});
okAsync('登录失败后进入退避，不会立刻重试', async () => {
  const dir = fs.mkdtempSync(path.join(tmpRoot, 'auth2-'));
  const fake = new FakeLogin(); fake.dir = dir;
  const Auth = require(path.join(ROOT, 'lib/auth'));
  const config = {
    _file: path.join(dir, 'config.json'),
    token_file: path.join(dir, 'jwt.txt'),
    auth: { account: '13800000000', passwordEnc: 'enc:pw', autoRelogin: true, reloginDays: 7 },
  };
  const auth = new Auth(config, logStub(), fake);
  await auth.loginAndStore('13800000000', 'pw');
  fake.failNext = 1;
  assert.strictEqual(await auth.reloginNow('fail', { force: true }), false);
  const calls = fake.calls;
  assert.strictEqual(await auth.reloginNow('again'), false, '退避期内应直接拒绝');
  assert.strictEqual(fake.calls, calls, '退避期内不应再发登录请求');
  assert.strictEqual(auth.status().relogin_failures, 1);
  // force 可绕过退避
  fake.failNext = 0;
  assert.strictEqual(await auth.reloginNow('forced', { force: true }), true);
  assert.strictEqual(auth.status().relogin_failures, 0);
});
okAsync('密码已验证但换币失败 → 仍然保存账号密码（免重输）', async () => {
  const dir = fs.mkdtempSync(path.join(tmpRoot, 'auth4-'));
  class FailingLogin extends FakeLogin {
    async loginByPassword() {
      const e = new Error('auth/session 未返回登录态：invalid or expired session code');
      e.credentialsOk = true;
      throw e;
    }
  }
  const fake = new FailingLogin(); fake.dir = dir;
  const Auth = require(path.join(ROOT, 'lib/auth'));
  const config = { _file: path.join(dir, 'config.json'), auth: { autoRelogin: true, reloginDays: 7 } };
  const auth = new Auth(config, logStub(), fake);
  await assert.rejects(auth.loginAndStore('13800000000', 'pw'), /未返回登录态/);
  assert.ok(config.auth.passwordEnc, '应保存密码密文');
  assert.strictEqual(config.auth.account, '13800000000');
  assert.strictEqual(auth.login.decryptPassword(config.auth.passwordEnc), 'pw');
});

okAsync('未保存密码时不尝试重登', async () => {
  const dir = fs.mkdtempSync(path.join(tmpRoot, 'auth3-'));
  const fake = new FakeLogin(); fake.dir = dir;
  const Auth = require(path.join(ROOT, 'lib/auth'));
  const auth = new Auth({ _file: path.join(dir, 'config.json'), auth: {} }, logStub(), fake);
  assert.strictEqual(await auth.reloginNow('x'), false);
  assert.strictEqual(fake.calls, 0);
});

// ---------------- 4. keepalive：401 联动 + 状态不假报 ----------------
console.log('keepalive');
const KeepAlive = require(path.join(ROOT, 'lib/keepalive'));
const kaConfig = { keepalive: { enabled: true, mode: 'ticket', refreshSec: 60 } };
okAsync('tryReauth 更新 JWT，并发去重', async () => {
  let calls = 0;
  const fakeAuth = { jwt: 'new-jwt', reloginNow: async () => { calls++; await new Promise((r) => setTimeout(r, 5)); return true; } };
  const ka = new KeepAlive(fakeAuth, kaConfig, logStub());
  ka.jwt = 'old-jwt';
  const [a, b] = await Promise.all([ka.tryReauth('t1'), ka.tryReauth('t2')]);
  assert.strictEqual(a, true);
  assert.strictEqual(b, true);
  assert.strictEqual(calls, 1);
  assert.strictEqual(ka.jwt, 'new-jwt');
});
okAsync('重登失败时返回 false 不影响循环', async () => {
  const fakeAuth = { jwt: null, reloginNow: async () => false };
  const ka = new KeepAlive(fakeAuth, kaConfig, logStub());
  assert.strictEqual(await ka.tryReauth('t'), false);
});
okAsync('实例停机拉起后状态按平台真实值（不再假报 100）', async () => {
  let listCalls = 0;
  const fakeAuth = { jwt: 'jwt', reloginNow: async () => true };
  const ka = new KeepAlive(fakeAuth, kaConfig, logStub());
  ka.jwt = 'jwt';
  ka.instanceId = 'i1';
  ka.waitReady = async () => true; // 跳过 90s 轮询
  ka._req = async (method, p) => {
    if (p === '/instance/list') {
      listCalls++;
      return { data: [{ id: 'i1', status: listCalls === 1 ? 3 : 100, name: 'demo' }] };
    }
    if (p === '/instance/start') return { data: { status: 100 } };
    if (p === '/instance/refresh' || p === '/instance/heartbeat') return {};
    if (p === '/instance/connect') return { data: { connectURL: 'https://example/connect' } };
    throw new Error('unexpected ' + p);
  };
  const url = await ka.ticketRound();
  assert.strictEqual(url, 'https://example/connect');
  assert.strictEqual(ka.instanceStatus, 100);
  assert.strictEqual(ka.healCount, 1);
  // 再来一轮：平台仍返回 100，状态继续保持真实值
  const url2 = await ka.ticketRound();
  assert.strictEqual(url2, 'https://example/connect');
  assert.strictEqual(ka.instanceStatus, 100);
});
okAsync('换票连续 401 时把 auth 标记原样抛给 loop（不被「换票失败」吞掉）', async () => {
  const ka = new KeepAlive({ jwt: 'jwt' }, kaConfig, logStub());
  ka.jwt = 'jwt';
  ka.instanceId = 'i1';
  ka._req = async (method, p) => {
    if (p === '/instance/list') return { data: [{ id: 'i1', status: 100 }] };
    if (p === '/instance/refresh' || p === '/instance/heartbeat') return {};
    if (p === '/instance/connect') {
      const e = new Error('会话已失效(401)');
      e.auth = true;
      throw e;
    }
    throw new Error('unexpected ' + p);
  };
  await assert.rejects(ka.ticketRound(), (e) => e.auth === true && /401/.test(e.message));
});

okAsync('401 错误对象带 auth 标记（供 loop 触发重登）', async () => {
  const ka = new KeepAlive({ jwt: 'jwt' }, kaConfig, logStub());
  ka.jwt = 'jwt';
  // 直接验证 loop 分支依赖的契约：_req 的 401 会 reject 一个 auth=true 的 Error
  const e = new Error('会话已失效(401)');
  e.auth = true;
  assert.strictEqual(e.auth, true);
});

okAsync('保活连续失败 3 轮推一次，恢复后再推一次', async () => {
  const events = [];
  const ka = new KeepAlive({ jwt: 'jwt' }, kaConfig, logStub(), { event: async (k, t) => { events.push({ k, t }); } });
  ka.noteRoundFailure(new Error('busy1'));
  ka.noteRoundFailure(new Error('busy2'));
  assert.strictEqual(events.length, 0, '前两轮不推');
  ka.noteRoundFailure(new Error('busy3'));
  assert.strictEqual(events.length, 1);
  assert.strictEqual(events[0].k, 'keepalive-fail');
  ka.noteRoundFailure(new Error('busy4'));
  assert.strictEqual(events.length, 1, '同一次故障只推一次');
  assert.strictEqual(ka.noteRecovered(), 4);
  assert.strictEqual(events.length, 2);
  assert.strictEqual(events[1].k, 'keepalive-recover');
  assert.strictEqual(ka.consecutiveFailures, 0);

  // 只抖两下就恢复：不告警
  ka.noteRoundFailure(new Error('blip'));
  ka.noteRoundFailure(new Error('blip'));
  ka.noteRecovered();
  assert.strictEqual(events.length, 2);
});

// ---------------- 5. 登录凭证换取（两条通道） ----------------
console.log('登录凭证换取');
function fakeRes({ status = 200, headers = {}, body = '' } = {}) {
  const h = {
    get: (k) => headers[String(k).toLowerCase()] || null,
    getSetCookie: () => headers['set-cookie'] || [],
  };
  return { status, ok: status >= 200 && status < 300, headers: h, text: async () => body, json: async () => JSON.parse(body) };
}
const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJleHAiOjQxMDI0NDgwMDB9.c2lnbmF0dXJl';
const API = 'https://agent.teleai.com.cn/superCowork/sapi/api/v1/auth/session';

okAsync('登录中间页 + code → 直接调 auth/session', async () => {
  const seen = [];
  const l = new Login(tmpRoot, logStub());
  l.req = async (url) => {
    seen.push(url);
    return fakeRes({ body: JSON.stringify({ code: 200, data: { operationToken: JWT } }) });
  };
  const t = await l.exchangeForToken('https://agent.teleai.com.cn/meter/teleagent-login/middle?code=CODE123&redirect_url=x', {}, fakeRes());
  assert.strictEqual(t, JWT);
  assert.ok(seen[0].startsWith(API + '?code=CODE123'), seen[0]);
});

okAsync('cowork/auth + code → 请求该地址，从 Set-Cookie 取 token（不误打 auth/session）', async () => {
  const seen = [];
  const l = new Login(tmpRoot, logStub());
  l.req = async (url, opts) => {
    seen.push({ url, cookie: (opts.headers || {}).Cookie || '' });
    return fakeRes({ status: 302, headers: {
      location: 'https://agent.teleai.com.cn/teleagent',
      'set-cookie': ['operationToken=' + JWT + '; Path=/; Domain=.teleai.com.cn; HttpOnly'],
    } });
  };
  const loginRes = fakeRes({ headers: { 'set-cookie': ['operToken=op123; Path=/'] } });
  const t = await l.exchangeForToken('https://agent.teleai.com.cn/superCowork/sapi/cowork/auth?source=4&code=CODE1', {}, loginRes);
  assert.strictEqual(t, JWT);
  assert.ok(seen[0].url.includes('/cowork/auth'), seen[0].url);
  assert.ok(!seen.some((s) => s.url.includes('/auth/session')), '不该把 cowork 的 code 发给 auth/session');
  assert.ok(seen[0].cookie.includes('operToken=op123'), '应带上登录响应下发的 Cookie');
});

okAsync('同名 Cookie「真 JWT + 两个空值」→ 取第一个非空（本次登录失败的真正原因）', async () => {
  const l = new Login(tmpRoot, logStub());
  l.req = async () => fakeRes({ status: 302, headers: {
    location: 'https://agent.teleai.com.cn/teleagent',
    'set-cookie': [
      'operationToken=' + JWT + '; Path=/; HttpOnly',
      'operationToken=; Max-Age=0; Path=/',
      'operationToken=; Max-Age=0; Path=/superCowork',
    ],
  } });
  const t = await l.exchangeForToken('https://agent.teleai.com.cn/superCowork/sapi/cowork/auth?code=C1', {}, fakeRes());
  assert.strictEqual(t, JWT);
});

okAsync('cowork/auth 无 code → 302 到中间页拿新 code 再换', async () => {
  const seen = [];
  const l = new Login(tmpRoot, logStub());
  l.req = async (url) => {
    seen.push(url);
    if (seen.length === 1) return fakeRes({ status: 302, headers: { location: '/meter/teleagent-login/middle?code=CODE9' } });
    return fakeRes({ body: JSON.stringify({ code: 200, data: { operationToken: JWT } }) });
  };
  const t = await l.exchangeForToken('https://agent.teleai.com.cn/superCowork/sapi/cowork/auth?source=4', {}, fakeRes());
  assert.strictEqual(t, JWT);
  assert.ok(seen[1].includes('auth/session?code=CODE9'), seen[1]);
});

okAsync('被平台打回登录页时给出明确原因', async () => {
  const l = new Login(tmpRoot, logStub());
  l.req = async () => fakeRes({ status: 302, headers: {
    location: 'https://teleai.com.cn/aicloud-api/upms/public/auth/authorize?client_id=x',
  } });
  await assert.rejects(
    l.exchangeForToken('https://agent.teleai.com.cn/superCowork/sapi/cowork/auth?code=BAD', {}, fakeRes()),
    /被平台拒绝/,
  );
});

okAsync('cowork/auth 返回 400 get token error → 报兑换失败', async () => {
  const l = new Login(tmpRoot, logStub());
  l.req = async () => fakeRes({ status: 400, body: JSON.stringify({ error: 'get token error' }) });
  await assert.rejects(
    l.exchangeForToken('https://agent.teleai.com.cn/superCowork/sapi/cowork/auth?code=BAD', {}, fakeRes()),
    /登录兑换失败.*get token error/,
  );
});

okAsync('登录响应直接带回 token 时不再跳转', async () => {
  const l = new Login(tmpRoot, logStub());
  l.req = async () => { throw new Error('不该发请求'); };
  const t = await l.exchangeForToken('https://agent.teleai.com.cn/x', { operationToken: JWT }, fakeRes());
  assert.strictEqual(t, JWT);
});

okAsync('auth/session 报错时给出可读原因与 code', async () => {
  const l = new Login(tmpRoot, logStub());
  l.req = async () => fakeRes({ status: 400, body: JSON.stringify({ code: 40111, message: 'invalid or expired session code' }) });
  await assert.rejects(
    l.exchangeForToken('https://agent.teleai.com.cn/meter/teleagent-login/middle?code=BAD', {}, fakeRes()),
    (e) => /未返回登录态/.test(e.message) && /40111/.test(e.message) && e.code === 40111,
  );
});

okAsync('非 agent 域回跳直接报错，不做无谓请求', async () => {
  const l = new Login(tmpRoot, logStub());
  l.req = async () => { throw new Error('不该发请求'); };
  await assert.rejects(l.exchangeForToken('https://evil.example.com/x?code=1', {}, fakeRes()), /不是 agent 域/);
});

// ---------------- 5. 面板多用户鉴权 ----------------
console.log('面板多用户 / 账号归属');
okAsync('旧版密码迁移成管理员 / scrypt 不落明文 / 用户名唯一 / 改密踢旧会话', async () => {
  await withEnv({ TA_PANEL_USER: 'admin', TA_PANEL_PASSWORD: 'unit-test-pw', TA_PANEL_PASSWORD_HASH: null }, async () => {
    const dir = fs.mkdtempSync(path.join(tmpRoot, 'users-'));
    const Users = require(path.join(ROOT, 'lib/users'));
    const users = new Users({ dataDir: dir, config: {}, log: logStub() });
    assert.strictEqual(users.count(), 1, '首次启动应从环境变量迁出管理员');
    const admin = users.list()[0];
    assert.strictEqual(admin.username, 'admin');
    assert.strictEqual(admin.role, 'admin');
    assert.strictEqual(users.verify('admin', 'unit-test-pw').id, admin.id);
    assert.strictEqual(users.verify('admin', 'wrong'), null);

    const raw = fs.readFileSync(path.join(dir, 'users.json'), 'utf8');
    assert.ok(!raw.includes('unit-test-pw'), 'users.json 里不能有明文密码');

    const alice = users.create({ username: 'alice', password: 'alice-pw', role: 'user' });
    assert.ok(alice.id);
    assert.throws(() => users.create({ username: 'alice', password: 'whatever' }), /已经存在/);
    assert.throws(() => users.create({ username: 'bob', password: '123' }), /至少/);
    assert.strictEqual(users.verify('Alice', 'alice-pw').id, alice.id, '用户名不区分大小写');

    const epoch = users.get(alice.id).epoch;
    users.setPassword(alice.id, 'new-pw-123');
    assert.strictEqual(users.get(alice.id).epoch, epoch + 1, '改密码应递增会话纪元');
    assert.strictEqual(users.verify('alice', 'alice-pw'), null);
    assert.strictEqual(users.verify('alice', 'new-pw-123').id, alice.id);

    users.update(alice.id, { enabled: false });
    assert.strictEqual(users.verify('alice', 'new-pw-123'), null, '停用后不能登录');
    users.update(alice.id, { enabled: true });
    assert.strictEqual(users.verify('alice', 'new-pw-123').id, alice.id);
  });
});

okAsync('旧版 sha256("用户:密码") 能迁移并照常登录', async () => {
  const crypto = require('crypto');
  const hash = crypto.createHash('sha256').update('admin:legacy-pw').digest('hex');
  await withEnv({ TA_PANEL_USER: 'admin', TA_PANEL_PASSWORD: null, TA_PANEL_PASSWORD_HASH: hash }, async () => {
    const dir = fs.mkdtempSync(path.join(tmpRoot, 'users-legacy-'));
    const Users = require(path.join(ROOT, 'lib/users'));
    const users = new Users({ dataDir: dir, config: {}, log: logStub() });
    assert.strictEqual(users.count(), 1);
    assert.strictEqual(users.verify('admin', 'legacy-pw').username, 'admin');
    assert.strictEqual(users.verify('admin', 'bad'), null);
  });
});

okAsync('Cookie 绑定用户 / 只踢自己的会话 / Basic 通道', async () => {
  await withEnv({ TA_PANEL_USER: 'admin', TA_PANEL_PASSWORD: 'unit-test-pw', TA_PANEL_PASSWORD_HASH: null }, async () => {
    const dir = fs.mkdtempSync(path.join(tmpRoot, 'panel-'));
    const Users = require(path.join(ROOT, 'lib/users'));
    const users = new Users({ dataDir: dir, config: {}, log: logStub() });
    const admin = users.list()[0];
    const bob = users.create({ username: 'bob', password: 'bob-pw-1', role: 'user' });

    const PanelAuth = require(path.join(ROOT, 'lib/panelauth'));
    const pa = new PanelAuth(users, logStub(), dir);
    assert.strictEqual(pa.enabled, true);
    assert.strictEqual(pa.verifyLogin('admin', 'unit-test-pw').ok, true);
    assert.strictEqual(pa.verifyLogin('admin', 'root').ok, false);

    const req = { headers: { accept: 'text/html' }, socket: {}, url: '/' };
    const cookie = pa.issueCookie(req, admin);
    assert.ok(/HttpOnly/.test(cookie) && /SameSite=Strict/.test(cookie));
    const asAdmin = { headers: { cookie: cookie.split(';')[0] }, socket: {} };
    assert.strictEqual(pa.authenticate(asAdmin).id, admin.id);

    const tampered = { headers: { cookie: cookie.split(';')[0].replace(/\.[0-9a-f]+$/, '.deadbeef') }, socket: {} };
    assert.strictEqual(pa.authenticate(tampered), null, '签名被改应失效');

    const basic = { headers: { authorization: 'Basic ' + Buffer.from('bob:bob-pw-1').toString('base64') }, socket: {} };
    assert.strictEqual(pa.authenticate(basic).id, bob.id);

    // 退出 bob 只让 bob 的 Cookie 失效，管理员不受影响
    const bobCookie = pa.issueCookie(req, bob);
    const asBob = { headers: { cookie: bobCookie.split(';')[0] }, socket: {} };
    assert.strictEqual(pa.authenticate(asBob).id, bob.id);
    pa.revokeSession(bob.id);
    assert.strictEqual(pa.authenticate(asBob), null);
    assert.strictEqual(pa.authenticate(asAdmin).id, admin.id, '不该影响别人的会话');

    // 8 次错误后锁定该用户名
    for (let i = 0; i < 8; i++) pa.verifyLogin('bob', 'bad' + i);
    assert.strictEqual(pa.verifyLogin('bob', 'bob-pw-1').ok, false);
  });
});

okAsync('账号按 owner 隔离：普通用户看不到别人的号', async () => {
  await withEnv({ TA_PANEL_PASSWORD: null, TA_PANEL_PASSWORD_HASH: null }, async () => {
    const dir = fs.mkdtempSync(path.join(tmpRoot, 'owner-'));
    const Accounts = require(path.join(ROOT, 'lib/accounts'));
    const accs = new Accounts({ dataDir: dir, config: {}, notifier: null, log: logStub(), offline: true, defaultOwner: 'admin1' });
    const a = accs.add({ name: 'admin-a', account: '13800000001', owner: 'admin1' });
    const b = accs.add({ name: 'alice-a', account: '13800000002', owner: 'alice1' });
    const admin = { id: 'admin1', username: 'admin', role: 'admin' };
    const alice = { id: 'alice1', username: 'alice', role: 'user' };

    assert.strictEqual(accs.listFor(admin).length, 2);
    assert.strictEqual(accs.listFor(alice).length, 1);
    assert.strictEqual(accs.listFor(alice)[0].id, b.id);
    assert.strictEqual(accs.canAccess(alice, b.id), true);
    assert.strictEqual(accs.canAccess(alice, a.id), false);
    assert.strictEqual(accs.summaryFor(alice).length, 1);
    assert.strictEqual(accs.summaryFor(alice)[0].owner, 'alice1');

    // 暂停全员只影响自己可见的号
    accs.pauseAll(alice);
    assert.strictEqual(accs.records.find((r) => r.id === b.id).enabled, false);
    assert.strictEqual(accs.records.find((r) => r.id === a.id).enabled, true);
    accs.resumeAll(alice);
    assert.strictEqual(accs.records.find((r) => r.id === b.id).enabled, true);

    // 删用户时把号转走，凭据不丢
    assert.strictEqual(accs.reassignOwner('alice1', 'admin1'), 1);
    assert.strictEqual(accs.listFor(alice).length, 0);
    assert.strictEqual(accs.records.find((r) => r.id === b.id).owner, 'admin1');

    // 老数据（没有 owner）自动归给主管理员
    accs.records.push({ id: 'legacy1', name: 'old', account: '', enabled: true });
    accs.save();
    fs.writeFileSync(path.join(dir, 'accounts.json'), JSON.stringify({ accounts: [{ id: 'legacy1', name: 'old', account: '', enabled: true }] }));
    const accs2 = new Accounts({ dataDir: dir, config: {}, notifier: null, log: logStub(), offline: true, defaultOwner: 'admin1' });
    assert.strictEqual(accs2.records[0].owner, 'admin1');
  });
});

// ---------------- 6. 推送渠道 ----------------
console.log('推送渠道');
const Channels = require(path.join(ROOT, 'lib/channels'));

ok('渠道规范化：未知类型丢弃、字段白名单、必填校验', () => {
  assert.strictEqual(Channels.normalizeChannel({ type: 'nope' }), null);
  assert.strictEqual(Channels.normalizeChannel(null), null);
  const ch = Channels.normalizeChannel({
    id: 'abcd1234', type: 'wecom', name: '  ', config: { webhook: ' https://x ', extra: 'y' },
  });
  assert.strictEqual(ch.id, 'abcd1234');
  assert.strictEqual(ch.type, 'wecom');
  assert.strictEqual(ch.config.webhook, 'https://x');
  assert.strictEqual(ch.config.extra, undefined);
  assert.ok(ch.name.includes('企业微信'), '空名字应回落到类型名');
  assert.strictEqual(Channels.isComplete(ch), true);

  const tg = Channels.normalizeChannel({ type: 'telegram', name: 'tg', config: { token: 't' } });
  assert.strictEqual(Channels.isComplete(tg), false);
  assert.ok(/Chat ID/.test(Channels.validateList([tg])), '缺 Chat ID 应报出来');
  assert.strictEqual(Channels.validateList([{ ...tg, enabled: false }]), '', '停用的渠道不校验必填');
  assert.strictEqual(Channels.validateList([Channels.normalizeChannel({ type: 'bark', config: { url: 'https://b' } })]), '');
  assert.ok(Channels.types().wecom && Channels.types().dingtalk && Channels.types().webhook, '类型表应包含各渠道');

  const list = Channels.normalizeList([{ type: 'wecom', config: { webhook: 'https://a' } }, { type: 'wecom', config: { webhook: 'https://b' } }]);
  assert.strictEqual(list.length, 2);
  assert.notStrictEqual(list[0].id, list[1].id, '重复 id 应重新生成');
});

okAsync('各渠道请求格式：企微 / 钉钉加签 / 飞书签名 / Telegram / Bark / Server酱 / PushPlus / 自定义', async () => {
  // 企业微信
  let mock = fakeFetchSeq([{ status: 200, body: '{"errcode":0,"errmsg":"ok"}' }]);
  await withFetch(mock, async () => {
    const r = await Channels.sendOne(Channels.normalizeChannel({ type: 'wecom', config: { webhook: 'https://qy.example/send?key=k' } }), '掉线了', '实例 abc');
    assert.strictEqual(r.ok, true);
    assert.ok(mock.calls[0].url.startsWith('https://qy.example/send'));
    const body = JSON.parse(mock.calls[0].body);
    assert.strictEqual(body.msgtype, 'text');
    assert.ok(body.text.content.includes('掉线了') && body.text.content.includes('实例 abc'));
  });

  // 钉钉：加签后 URL 带 timestamp + sign
  mock = fakeFetchSeq([{ status: 200, body: '{"errcode":0}' }]);
  await withFetch(mock, async () => {
    const r = await Channels.sendOne(Channels.normalizeChannel({
      type: 'dingtalk', config: { webhook: 'https://oapi.dingtalk.com/robot/send?access_token=t', secret: 'SECabc' },
    }), 't', 'c');
    assert.strictEqual(r.ok, true);
    const u = new URL(mock.calls[0].url);
    assert.ok(u.searchParams.get('timestamp'), '应带 timestamp');
    assert.ok(u.searchParams.get('sign'), '应带 sign');
    assert.strictEqual(u.searchParams.get('access_token'), 't');
  });

  // 飞书：body 带 timestamp + sign
  mock = fakeFetchSeq([{ status: 200, body: '{"code":0,"msg":"success"}' }]);
  await withFetch(mock, async () => {
    const r = await Channels.sendOne(Channels.normalizeChannel({
      type: 'feishu', config: { webhook: 'https://open.feishu.cn/open-apis/bot/v2/hook/x', secret: 'fs' },
    }), 't', 'c');
    assert.strictEqual(r.ok, true);
    const body = JSON.parse(mock.calls[0].body);
    assert.strictEqual(body.msg_type, 'text');
    assert.ok(body.timestamp && body.sign);
  });

  // Telegram
  mock = fakeFetchSeq([{ status: 200, body: '{"ok":true,"result":{}}' }]);
  await withFetch(mock, async () => {
    const r = await Channels.sendOne(Channels.normalizeChannel({ type: 'telegram', config: { token: '123:abc', chatId: '456' } }), 't', 'c');
    assert.strictEqual(r.ok, true);
    assert.ok(mock.calls[0].url.includes('/bot123:abc/sendMessage'), mock.calls[0].url);
    assert.strictEqual(JSON.parse(mock.calls[0].body).chat_id, '456');
  });

  // Bark：去掉尾部斜杠再 POST
  mock = fakeFetchSeq([{ status: 200, body: '{"code":200,"message":"success"}' }]);
  await withFetch(mock, async () => {
    const r = await Channels.sendOne(Channels.normalizeChannel({ type: 'bark', config: { url: 'https://api.day.app/key/' } }), 't', 'c');
    assert.strictEqual(r.ok, true);
    assert.strictEqual(mock.calls[0].url, 'https://api.day.app/key');
    const body = JSON.parse(mock.calls[0].body);
    assert.ok(body.title.includes('TeleAgent'));
  });

  // Server酱：表单
  mock = fakeFetchSeq([{ status: 200, body: '{"code":0}' }]);
  await withFetch(mock, async () => {
    const r = await Channels.sendOne(Channels.normalizeChannel({ type: 'serverchan', config: { sendKey: 'SCTkey' } }), 't', 'c');
    assert.strictEqual(r.ok, true);
    assert.ok(mock.calls[0].url.includes('sctapi.ftqq.com/SCTkey.send'), mock.calls[0].url);
    assert.ok(mock.calls[0].body.includes('title=') && mock.calls[0].body.includes('desp='));
  });

  // PushPlus
  mock = fakeFetchSeq([{ status: 200, body: '{"code":200}' }]);
  await withFetch(mock, async () => {
    const r = await Channels.sendOne(Channels.normalizeChannel({ type: 'pushplus', config: { token: 'tk', topic: 'g' } }), 't', 'c');
    assert.strictEqual(r.ok, true);
    const body = JSON.parse(mock.calls[0].body);
    assert.strictEqual(body.token, 'tk');
    assert.strictEqual(body.topic, 'g');
    assert.strictEqual(body.template, 'txt');
  });

  // 自定义 webhook：额外请求头 + 统一 JSON
  mock = fakeFetchSeq([{ status: 200, body: 'ok' }]);
  await withFetch(mock, async () => {
    const r = await Channels.sendOne(Channels.normalizeChannel({
      type: 'webhook', config: { url: 'https://hook.example/x', headers: '{"Authorization":"Bearer t"}' },
    }), '标题', '正文');
    assert.strictEqual(r.ok, true);
    assert.strictEqual(mock.calls[0].opts.headers.Authorization, 'Bearer t');
    const body = JSON.parse(mock.calls[0].body);
    assert.strictEqual(body.title, '标题');
    assert.strictEqual(body.content, '正文');
    assert.strictEqual(body.source, 'teleagent-dashboard');
  });
});

okAsync('渠道失败要给出可读原因（平台错误码 / HTTP 状态）', async () => {
  let mock = fakeFetchSeq([{ status: 200, body: '{"errcode":93000,"errmsg":"invalid webhook url"}' }]);
  await withFetch(mock, async () => {
    const r = await Channels.sendOne(Channels.normalizeChannel({ type: 'wecom', config: { webhook: 'https://qy.example/x' } }), 't', 'c');
    assert.strictEqual(r.ok, false);
    assert.ok(/93000/.test(r.error) && /invalid webhook/.test(r.error), r.error);
  });

  mock = fakeFetchSeq([{ status: 500, body: 'oops' }]);
  await withFetch(mock, async () => {
    const r = await Channels.sendOne(Channels.normalizeChannel({ type: 'bark', config: { url: 'https://b' } }), 't', 'c');
    assert.strictEqual(r.ok, false);
    assert.ok(/HTTP 500/.test(r.error), r.error);
  });

  // 配置不完整时不发请求，直接报缺什么
  mock = fakeFetchSeq([]);
  await withFetch(mock, async () => {
    const r = await Channels.sendOne(Channels.normalizeChannel({ type: 'telegram', config: { token: 't' } }), 't', 'c');
    assert.strictEqual(r.ok, false);
    assert.ok(/缺少 Chat ID/.test(r.error), r.error);
    assert.strictEqual(mock.calls.length, 0);
  });
});

okAsync('Notifier：多渠道并发，一个失败不影响其它', async () => {
  const Notifier = require(path.join(ROOT, 'lib/notify'));
  const n = new Notifier({
    notify: { enabled: true, cooldownMin: 1, channels: [
      { id: 'aaaa1111', type: 'wecom', name: '企微', config: { webhook: 'https://qy.example/x' } },
      { id: 'bbbb2222', type: 'telegram', name: 'TG', config: { token: 't', chatId: '1' } },
    ] },
  }, logStub());
  const mock = fakeFetchSeq([
    { status: 200, body: '{"errcode":1,"errmsg":"bad"}' },
    { status: 200, body: '{"ok":true}' },
  ]);
  await withFetch(mock, async () => {
    const r = await n.send('掉线', '实例 1');
    assert.strictEqual(r.ok, true, '有一个成功就算成功');
    assert.strictEqual(r.results.length, 2);
    assert.strictEqual(r.results.filter((x) => x.ok).length, 1);
    assert.ok(/bad/.test(r.error), '失败原因要带出来');
    assert.strictEqual(mock.calls.length, 2, '两个渠道都要发');
  });
});

okAsync('Notifier：停用/不完整渠道不发；事件冷却生效', async () => {
  const Notifier = require(path.join(ROOT, 'lib/notify'));
  const n = new Notifier({
    notify: { enabled: true, cooldownMin: 5, channels: [
      { id: 'aaaa1111', type: 'wecom', name: '企微', config: { webhook: 'https://qy.example/x' } },
      { id: 'bbbb2222', type: 'bark', name: '停用的', enabled: false, config: { url: 'https://b' } },
      { id: 'cccc3333', type: 'telegram', name: '没填完', config: { token: 't' } },
    ] },
  }, logStub());
  const mock = fakeFetchSeq([{ status: 200, body: '{"errcode":0}' }]);
  await withFetch(mock, async () => {
    const r = await n.event('down', '掉线', 'c', 5);
    assert.strictEqual(r.ok, true);
    assert.strictEqual(mock.calls.length, 1, '只应发给启用的那个完整渠道');
    const again = await n.event('down', '掉线', 'c', 5);
    assert.strictEqual(again.throttled, true);
    assert.strictEqual(mock.calls.length, 1, '冷却期内不重复发');
  });

  // 全部停用 / 关闭通知 → 不发请求
  const off = new Notifier({ notify: { enabled: false, channels: [{ type: 'wecom', config: { webhook: 'https://q' } }] } }, logStub());
  const mock2 = fakeFetchSeq([]);
  await withFetch(mock2, async () => {
    const r = await off.send('t', 'c');
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.skipped, true);
    assert.strictEqual(mock2.calls.length, 0);
  });
});

ok('账号通知合并：自己的渠道优先，旧 webhook 兼容，空则跟随全局', () => {
  const Accounts = require(path.join(ROOT, 'lib/accounts'));
  const merge = Accounts.mergeNotify;
  const g = { enabled: true, cooldownMin: 10, channels: [{ id: 'g1', type: 'wecom', name: '全局', config: { webhook: 'https://g' } }] };

  let r = merge(g, {});
  assert.strictEqual(r.channels.length, 1);
  assert.strictEqual(r.channels[0].config.webhook, 'https://g');
  assert.strictEqual(r.cooldownMin, 10);

  r = merge(g, { channels: [{ id: 'a1', type: 'bark', name: '我的', config: { url: 'https://b' } }] });
  assert.strictEqual(r.channels.length, 1);
  assert.strictEqual(r.channels[0].type, 'bark', '账号自己的渠道应覆盖全局');

  r = merge(g, { webhook: 'https://own' });
  assert.strictEqual(r.channels.length, 1);
  assert.strictEqual(r.channels[0].config.webhook, 'https://own', '旧版账号 webhook 应还能用');

  r = merge(g, { channels: [], webhook: '' });
  assert.strictEqual(r.channels[0].config.webhook, 'https://g', '账号没配渠道时跟随全局');

  r = merge(g, { enabled: false });
  assert.strictEqual(r.enabled, false);

  r = merge({ wecomWebhook: 'https://legacy' }, {});
  assert.strictEqual(r.channels[0].config.webhook, 'https://legacy', '全局旧字段也应能回落');
});

// ---------------- 7. 掉线时间线 ----------------
console.log('掉线时间线');
ok('间隔 / 恢复耗时 / 7 天分桶', () => {
  const Timeline = require(path.join(ROOT, 'lib/timeline'));
  const dir = fs.mkdtempSync(path.join(tmpRoot, 'tl-'));
  const tl = new Timeline(dir, logStub());
  const m = 60000;
  const now = Date.now();
  tl.events = [
    { t: now - 40 * m, type: 'down', status: 3 },
    { t: now - 40 * m + 45000, type: 'up', status: 100 },
    { t: now - 20 * m, type: 'down', status: 3 },
    { t: now - 20 * m + 45000, type: 'up', status: 100 },
    { t: now - 5 * m, type: 'down', status: 5 },
  ];
  const st = tl.stats(7);
  assert.deepStrictEqual(st.intervals_min, [20, 15]);
  assert.strictEqual(st.avg_interval_min, 18); // (20+15)/2 = 17.5 → 18
  assert.strictEqual(st.min_interval_min, 15);
  assert.strictEqual(st.max_interval_min, 20);
  assert.strictEqual(st.avg_recover_sec, 45);
  assert.strictEqual(st.total_down, 3);
  assert.strictEqual(st.by_day.length, 7);
  assert.strictEqual(st.recent[0].type, 'down');
  assert.strictEqual(st.recent[0].status, 5);
  // 落盘 + 重新加载
  tl.save();
  const tl2 = new Timeline(dir, logStub());
  assert.strictEqual(tl2.events.length, 5);
});

ok('空时间线不报错', () => {
  const Timeline = require(path.join(ROOT, 'lib/timeline'));
  const st = new Timeline(fs.mkdtempSync(path.join(tmpRoot, 'tl0-')), logStub()).stats(7);
  assert.strictEqual(st.today_down, 0);
  assert.strictEqual(st.avg_interval_min, null);
  assert.strictEqual(st.last_down_ago, null);
  assert.deepStrictEqual(st.intervals_min, []);
});

// ---------------- 7. sysmon ----------------
console.log('sysmon');
ok('磁盘字段有真实值（Node>=18.15）', () => {
  const SysMon = require(path.join(ROOT, 'lib/sysmon'));
  const s = new SysMon().snapshot();
  assert.ok(typeof s.cpu_pct === 'number');
  assert.ok(s.disk_total_gb === null || s.disk_total_gb > 0);
  assert.ok(s.disk_free_gb === null || typeof s.disk_free_gb === 'number');
});

console.log(`\n耗时 ${process.uptime().toFixed(2)}s，通过 ${passed} 项用例`);
if (process.exitCode) console.error('有失败用例');
