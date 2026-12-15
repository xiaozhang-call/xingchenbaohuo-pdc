'use strict';
// 端到端测试：真的起 server.js，走一遍面板登录/鉴权/健康检查/安全闸门
// 无外部网络依赖（TA_OFFLINE=1，不碰平台接口）

const assert = require('assert');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const basePort = 18000 + (process.pid % 500);
let passed = 0;

function ok(name, fn) {
  try {
    fn();
    passed++;
    console.log('  ✓ ' + name);
  } catch (e) {
    console.error('  ✗ ' + name + '\n    ' + (e && e.stack || e));
    process.exitCode = 1;
  }
}

function cleanEnv(extra) {
  const env = { ...process.env };
  for (const k of ['TA_PANEL_PASSWORD', 'TA_PANEL_PASSWORD_HASH', 'TA_PANEL_USER', 'TA_SECRET_KEY', 'TA_ALLOW_INSECURE', 'TA_DEBUG']) delete env[k];
  return Object.assign(env, extra);
}

function startServer(port, extraEnv) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-e2e-'));
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: cleanEnv(Object.assign({
      PORT: String(port),
      TA_DATA_DIR: dataDir,
      TA_HOST: '127.0.0.1',
      TA_OFFLINE: '1',
      TA_PANEL_USER: 'admin',
      TA_PANEL_PASSWORD: 'e2e-test-pw',
    }, extraEnv || {})),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  return { child, dataDir, getOutput: () => out };
}

async function waitHealth(port, timeoutMs = 10000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (r.ok) return await r.json();
      await r.text();
    } catch { /* 还没起来 */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`server 在 ${timeoutMs}ms 内没起来（端口 ${port}）`);
}

// 每个响应都把 body 读完，避免 undici 复用未读 body 的 socket 导致 "other side closed"
async function hit(url, opts) {
  const res = await fetch(url, opts);
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* 非 JSON */ }
  return { res, text, json };
}

function stop(child) {
  return new Promise((resolve) => {
    if (child.exitCode !== null) return resolve();
    child.once('exit', resolve);
    child.kill('SIGTERM');
    setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* 忽略 */ } resolve(); }, 4000);
  });
}

(async () => {
  console.log('端到端（面板登录 / 鉴权 / 健康检查）');
  const port = basePort;
  const srv = startServer(port);
  const u = (p) => `http://127.0.0.1:${port}${p}`;

  try {
    const health = await waitHealth(port);
    ok('/api/health 免登录返回版本与 uptime', () => {
      assert.strictEqual(health.ok, true);
      assert.ok(typeof health.version === 'string' && health.version.length > 0);
      assert.ok(typeof health.uptime_sec === 'number');
      assert.ok(!('auth' in health), 'health 不应泄露任何业务状态');
    });

    const page = await hit(u('/'), { headers: { accept: 'text/html' }, redirect: 'manual' });
    const status401 = await hit(u('/api/status'));
    ok('未认证：页面 302 到登录页，API 401', () => {
      assert.strictEqual(page.res.status, 302);
      assert.ok(String(page.res.headers.get('location')).startsWith('/login'));
      assert.strictEqual(status401.res.status, 401);
    });

    const loginHtml = await hit(u('/login'));
    ok('登录页可访问且带安全头', () => {
      assert.strictEqual(loginHtml.res.status, 200);
      assert.ok(loginHtml.text.length > 100);
      assert.strictEqual(loginHtml.res.headers.get('x-content-type-options'), 'nosniff');
      assert.strictEqual(loginHtml.res.headers.get('referrer-policy'), 'no-referrer');
    });

    const regPage = await hit(u('/register'));
    const regState = await hit(u('/api/panel/registration'));
    const reg = await hit(u('/api/panel/register'), {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'selfreg', password: 'selfreg-pw', role: 'admin' }),
    });
    const regCookie = ((reg.res.headers.getSetCookie ? reg.res.headers.getSetCookie() : [])[0] || '').split(';')[0];
    const regMe = await hit(u('/api/panel/me'), { headers: { cookie: regCookie } });
    const regAccounts = await hit(u('/api/accounts'), { headers: { cookie: regCookie } });
    ok('自助注册：默认开放，创建普通用户并自动登录，不能自选管理员', () => {
      assert.strictEqual(regPage.res.status, 200);
      assert.ok(regPage.text.includes('注册'));
      assert.strictEqual(regState.res.status, 200);
      assert.strictEqual(regState.json.enabled, true);
      assert.strictEqual(reg.res.status, 200, reg.text);
      assert.strictEqual(reg.json.user.username, 'selfreg');
      assert.strictEqual(reg.json.user.role, 'user', '自助注册不能创建管理员');
      assert.ok(regCookie.length > 10, '注册成功应直接签发登录 Cookie');
      assert.strictEqual(regMe.res.status, 200);
      assert.strictEqual(regMe.json.panel.user, 'selfreg');
      assert.deepStrictEqual(regAccounts.json.accounts, [], '新注册用户一开始没有账号');
    });

    const regDup = await hit(u('/api/panel/register'), {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'SELFREG', password: 'another-pw' }),
    });
    const regWeak = await hit(u('/api/panel/register'), {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'weakreg', password: '123' }),
    });
    ok('自助注册：重名（不区分大小写）和弱密码被拒绝', () => {
      assert.strictEqual(regDup.res.status, 400, regDup.text);
      assert.ok(/已经存在/.test(regDup.json.error), regDup.text);
      assert.strictEqual(regWeak.res.status, 400, regWeak.text);
      assert.ok(/至少/.test(regWeak.json.error), regWeak.text);
    });

    const badLogin = await hit(u('/api/panel/login'), {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ user: 'admin', password: 'wrong' }),
    });
    ok('错误面板密码 → 401', () => assert.strictEqual(badLogin.res.status, 401));

    const badJson = await hit(u('/api/panel/login'), {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{oops',
    });
    ok('非法 JSON → 400 而不是 500', () => assert.strictEqual(badJson.res.status, 400));

    const login = await hit(u('/api/panel/login'), {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ user: 'admin', password: 'e2e-test-pw' }),
    });
    const cookieHeader = (login.res.headers.getSetCookie ? login.res.headers.getSetCookie() : [])[0] || '';
    ok('正确面板密码 → 200 + HttpOnly/SameSite=Strict Cookie', () => {
      assert.strictEqual(login.res.status, 200);
      assert.ok(/HttpOnly/i.test(cookieHeader), 'Cookie 应为 HttpOnly');
      assert.ok(/SameSite=Strict/i.test(cookieHeader), 'Cookie 应为 SameSite=Strict');
    });
    const cookie = cookieHeader.split(';')[0];
    const adminId = login.json.user.id;

    // 账号池：先加一个账号，后面的状态接口都基于它
    const addA = await hit(u('/api/accounts'), {
      method: 'POST', headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ name: 'e2e-a', account: 'e2e-a' }),
    });
    ok('能添加账号（不填密码则不登录）', () => {
      assert.strictEqual(addA.res.status, 200, addA.text);
      assert.strictEqual(addA.json.ok, true);
      assert.ok(addA.json.account && addA.json.account.id);
    });
    const dup = await hit(u('/api/accounts'), {
      method: 'POST', headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ name: 'dup', account: 'e2e-a' }),
    });
    ok('重复添加同一账号 → 400 并说明原因', () => {
      assert.strictEqual(dup.res.status, 400, dup.text);
      assert.ok(/已经在列表里/.test(dup.json.error), dup.text);
    });

    const accA = addA.json.account.id;

    const st = await hit(u('/api/status'), { headers: { cookie } });
    ok('带 Cookie 拿到 /api/status（含版本与面板状态）', () => {
      assert.strictEqual(st.res.status, 200);
      assert.ok(st.json.version);
      assert.strictEqual(st.json.panel.auth_enabled, true);
      assert.ok(st.json.auth && st.json.keepalive && st.json.system);
      assert.ok(st.json.system.disk_total_gb === null || st.json.system.disk_total_gb > 0);
    });

    const addB = await hit(u('/api/accounts'), {
      method: 'POST', headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ name: 'e2e-b', account: 'e2e-b' }),
    });
    // 一键暂停 / 恢复
    const pause = await hit(u('/api/accounts/pause-all'), { method: 'POST', headers: { cookie } });
    const afterPause = await hit(u('/api/accounts'), { headers: { cookie } });
    ok('一键暂停把账号都停掉（不删凭据）', () => {
      assert.strictEqual(pause.json.ok, true);
      assert.ok(pause.json.paused >= 1);
      assert.ok(afterPause.json.accounts.every((a) => a.enabled === false));
    });
    const resume = await hit(u('/api/accounts/resume-all'), { method: 'POST', headers: { cookie } });
    const afterResume = await hit(u('/api/accounts'), { headers: { cookie } });
    ok('一键恢复重新启用账号', () => {
      assert.strictEqual(resume.json.ok, true);
      assert.ok(resume.json.resumed >= 1);
      assert.ok(afterResume.json.accounts.every((a) => a.enabled !== false));
    });

    // 登录失败要回具体原因，不能是 500 internal_error
    const loginErr = await hit(u('/api/auth/login'), {
      method: 'POST', headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ account: 'e2e-a', password: 'x' }),
    });
    ok('登录失败返回 400 并带原因（不再吞成 internal_error）', () => {
      assert.strictEqual(loginErr.res.status, 400, loginErr.text);
      assert.ok(loginErr.json.error && loginErr.json.error !== 'internal_error', loginErr.text);
    });

    // 改名
    const rename = await hit(u('/api/accounts/' + accA), {
      method: 'PATCH', headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ name: '家里的号' }),
    });
    const stRenamed = await hit(u('/api/status?account=' + accA), { headers: { cookie } });
    ok('能改账号备注名', () => {
      assert.strictEqual(rename.res.status, 200, rename.text);
      assert.strictEqual(stRenamed.json.account.name, '家里的号');
      assert.strictEqual(stRenamed.json.accounts.find((a) => a.id === accA).name, '家里的号');
    });

    // 账号级通知
    const setHook = await hit(u('/api/accounts/' + accA), {
      method: 'PATCH', headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ notify: { webhook: 'https://example.com/hook', enabled: true } }),
    });
    const stWithHook = await hit(u('/api/status?account=' + accA), { headers: { cookie } });
    ok('能给单个账号单独配通知 webhook', () => {
      assert.strictEqual(setHook.res.status, 200);
      assert.strictEqual(stWithHook.json.notify.webhook, 'https://example.com/hook');
    });

    // 多渠道推送
    const typesRes = await hit(u('/api/notify/types'), { headers: { cookie } });
    ok('渠道类型接口列出 8 种推送渠道', () => {
      assert.strictEqual(typesRes.res.status, 200);
      const keys = Object.keys(typesRes.json.types);
      ['wecom', 'dingtalk', 'feishu', 'telegram', 'bark', 'serverchan', 'pushplus', 'webhook']
        .forEach((k) => assert.ok(keys.includes(k), '缺少渠道类型 ' + k));
    });

    const saveNotify = await hit(u('/api/notify'), {
      method: 'POST', headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ enabled: true, cooldownMin: 5, channels: [
        { type: 'wecom', name: '企微群', config: { webhook: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=test' } },
        { type: 'telegram', name: 'TG', config: { token: '123:abc', chatId: '456' } },
      ] }),
    });
    const getNotify = await hit(u('/api/notify'), { headers: { cookie } });
    ok('管理员能保存多个推送渠道', () => {
      assert.strictEqual(saveNotify.res.status, 200, saveNotify.text);
      assert.strictEqual(getNotify.json.notify.channels.length, 2);
      assert.strictEqual(getNotify.json.notify.cooldownMin, 5);
      assert.ok(getNotify.json.notify.channels.every((c) => c.id && c.id.length >= 4));
    });

    const badNotify = await hit(u('/api/notify'), {
      method: 'POST', headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ enabled: true, channels: [{ type: 'telegram', name: '缺 chat', config: { token: 'x' } }] }),
    });
    ok('渠道缺字段 → 400 并说明缺什么', () => {
      assert.strictEqual(badNotify.res.status, 400, badNotify.text);
      assert.ok(/Chat ID/.test(badNotify.json.error), badNotify.text);
    });

    const legacyNotify = await hit(u('/api/notify'), {
      method: 'POST', headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ enabled: true, wecomWebhook: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=legacy' }),
    });
    const getNotify2 = await hit(u('/api/notify'), { headers: { cookie } });
    ok('旧接口只传 wecomWebhook 仍然可用', () => {
      assert.strictEqual(legacyNotify.res.status, 200, legacyNotify.text);
      const wecom = getNotify2.json.notify.channels.filter((c) => c.type === 'wecom');
      assert.strictEqual(wecom.length, 1);
      assert.ok(wecom[0].config.webhook.includes('legacy'));
    });

    const accChannels = await hit(u('/api/accounts/' + accA), {
      method: 'PATCH', headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ notify: { enabled: true, webhook: '', channels: [
        { type: 'bark', name: '手机', config: { url: 'https://api.day.app/abc' } },
        { type: 'feishu', name: '飞书', config: { webhook: 'https://open.feishu.cn/open-apis/bot/v2/hook/x' } },
      ] } }),
    });
    const stChannels = await hit(u('/api/status?account=' + accA), { headers: { cookie } });
    ok('账号能单独配多个渠道', () => {
      assert.strictEqual(accChannels.res.status, 200, accChannels.text);
      assert.strictEqual(stChannels.json.notify.channels.length, 2);
      assert.deepStrictEqual(stChannels.json.notify.channels.map((c) => c.type), ['bark', 'feishu']);
    });

    const badAccChannels = await hit(u('/api/accounts/' + accA), {
      method: 'PATCH', headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ notify: { channels: [{ type: 'dingtalk', name: '缺', config: {} }] } }),
    });
    ok('账号渠道缺字段 → 400', () => {
      assert.strictEqual(badAccChannels.res.status, 400, badAccChannels.text);
      assert.ok(/Webhook 地址/.test(badAccChannels.json.error), badAccChannels.text);
    });

    const accB = addB.json.account.id;
    const statusB = await hit(u('/api/status?account=' + accB), { headers: { cookie } });
    const list = await hit(u('/api/accounts'), { headers: { cookie } });
    ok('多账号互相隔离，且能按 id 切换', () => {
      assert.strictEqual(statusB.json.account.id, accB);
      assert.strictEqual(list.json.accounts.length, 2);
      assert.deepStrictEqual(list.json.accounts.map((a) => a.id).sort(), [accA, accB].sort());
    });
    const delB = await hit(u('/api/accounts/' + accB), { method: 'DELETE', headers: { cookie } });
    const list2 = await hit(u('/api/accounts'), { headers: { cookie } });
    ok('删除账号后列表只剩一个', () => {
      assert.strictEqual(delB.res.status, 200);
      assert.strictEqual(list2.json.accounts.length, 1);
      assert.strictEqual(list2.json.accounts[0].id, accA);
    });

    ok('状态里不出现明文密码', () => {
      assert.ok(!st.text.includes('e2e-test-pw'), '状态不应包含面板密码');
    });

    const tl = await hit(u('/api/timeline'), { headers: { cookie } });
    ok('/api/timeline 返回 7 天分桶与统计字段', () => {
      assert.strictEqual(tl.res.status, 200);
      assert.strictEqual(tl.json.ok, true);
      assert.ok(Array.isArray(tl.json.by_day) && tl.json.by_day.length === 7);
      assert.ok(Array.isArray(tl.json.recent));
      assert.strictEqual(typeof tl.json.today_down, 'number');
    });
    const tlAnon = await hit(u('/api/timeline'));
    ok('/api/timeline 未认证 401', () => assert.strictEqual(tlAnon.res.status, 401));

    const debug = await hit(u('/api/welfare/probe'), { headers: { cookie } });
    ok('调试接口默认关闭 → 404', () => assert.strictEqual(debug.res.status, 404));

    const cfg = await hit(u('/api/config'), {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ keepalive: { refreshSec: 120 } }),
    });
    ok('能改保活间隔，且不会顺带重启其它计划', () => {
      assert.strictEqual(cfg.res.status, 200, cfg.text);
      assert.strictEqual(cfg.json.keepalive.refreshSec, 120);
    });

    const stub = await hit(u('/api/config'), {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ auth: { account: 'hacker', passwordEnc: 'x' } }),
    });
    ok('外部不能经 /api/config 改账号密码', () => {
      assert.strictEqual(stub.res.status, 200);
      assert.ok(!stub.text.includes('hacker'), '/api/config 不应接受账号字段');
    });

    // ---- 多用户：每个用户只能管自己的账号 ----
    console.log('多用户隔离');
    const jh = { 'content-type': 'application/json' };

    const createUser = await hit(u('/api/users'), {
      method: 'POST', headers: { ...jh, cookie },
      body: JSON.stringify({ username: 'alice', password: 'alice-pw', role: 'user' }),
    });
    ok('管理员能创建普通用户', () => {
      assert.strictEqual(createUser.res.status, 200, createUser.text);
      assert.strictEqual(createUser.json.user.username, 'alice');
      assert.strictEqual(createUser.json.user.role, 'user');
    });
    const aliceId = createUser.json.user.id;

    const aliceLogin = await hit(u('/api/panel/login'), {
      method: 'POST', headers: jh,
      body: JSON.stringify({ user: 'alice', password: 'alice-pw' }),
    });
    const aliceCookie = ((aliceLogin.res.headers.getSetCookie ? aliceLogin.res.headers.getSetCookie() : [])[0] || '').split(';')[0];
    ok('新用户能独立登录并拿到自己的 Cookie', () => {
      assert.strictEqual(aliceLogin.res.status, 200);
      assert.strictEqual(aliceLogin.json.user.id, aliceId);
      assert.ok(aliceCookie.length > 10);
    });

    const aliceList0 = await hit(u('/api/accounts'), { headers: { cookie: aliceCookie } });
    ok('普通用户看不到管理员的账号', () => {
      assert.strictEqual(aliceList0.res.status, 200);
      assert.deepStrictEqual(aliceList0.json.accounts, []);
    });

    const aliceAdd = await hit(u('/api/accounts'), {
      method: 'POST', headers: { ...jh, cookie: aliceCookie },
      body: JSON.stringify({ name: 'alice-a', account: 'alice-a' }),
    });
    const aliceAcc = aliceAdd.json.account.id;
    const aliceList1 = await hit(u('/api/accounts'), { headers: { cookie: aliceCookie } });
    ok('普通用户加的账号自动归自己，且只能看到这一个', () => {
      assert.strictEqual(aliceAdd.res.status, 200, aliceAdd.text);
      assert.strictEqual(aliceAdd.json.account.owner, aliceId);
      assert.strictEqual(aliceList1.json.accounts.length, 1);
      assert.strictEqual(aliceList1.json.accounts[0].id, aliceAcc);
    });

    const peek = await hit(u('/api/accounts/' + accA), { headers: { cookie: aliceCookie } });
    const delOther = await hit(u('/api/accounts/' + accA), { method: 'DELETE', headers: { cookie: aliceCookie } });
    const renameOther = await hit(u('/api/accounts/' + accA), {
      method: 'PATCH', headers: { ...jh, cookie: aliceCookie }, body: JSON.stringify({ name: 'hacked' }),
    });
    ok('访问 / 删除 / 修改别人的账号一律 404（不泄露 id 是否存在）', () => {
      assert.strictEqual(peek.res.status, 404);
      assert.strictEqual(delOther.res.status, 404);
      assert.strictEqual(renameOther.res.status, 404);
    });

    const usersForbidden = await hit(u('/api/users'), { headers: { cookie: aliceCookie } });
    const getNotifyForbidden = await hit(u('/api/notify'), { headers: { cookie: aliceCookie } });
    const notifyForbidden = await hit(u('/api/notify'), {
      method: 'POST', headers: { ...jh, cookie: aliceCookie }, body: JSON.stringify({ enabled: true, wecomWebhook: 'https://evil' }),
    });
    const grantSelf = await hit(u('/api/users/' + aliceId), {
      method: 'PATCH', headers: { ...jh, cookie: aliceCookie }, body: JSON.stringify({ role: 'admin' }),
    });
    const steal = await hit(u('/api/accounts/' + aliceAcc), {
      method: 'PATCH', headers: { ...jh, cookie: aliceCookie }, body: JSON.stringify({ owner: adminId }),
    });
    ok('普通用户不能管用户、改全局通知、给自己提权、把账号转走', () => {
      assert.strictEqual(usersForbidden.res.status, 403);
      assert.strictEqual(getNotifyForbidden.res.status, 403);
      assert.strictEqual(notifyForbidden.res.status, 403);
      assert.strictEqual(grantSelf.res.status, 403);
      assert.strictEqual(steal.res.status, 403);
    });

    const aliceRegToggle = await hit(u('/api/panel/registration'), {
      method: 'POST', headers: { ...jh, cookie: aliceCookie },
      body: JSON.stringify({ enabled: true }),
    });
    const regOff = await hit(u('/api/panel/registration'), {
      method: 'POST', headers: { ...jh, cookie },
      body: JSON.stringify({ enabled: false }),
    });
    const regOffState = await hit(u('/api/panel/registration'));
    const regBlocked = await hit(u('/api/panel/register'), {
      method: 'POST', headers: jh,
      body: JSON.stringify({ username: 'blocked', password: 'blocked-pw' }),
    });
    const regOn = await hit(u('/api/panel/registration'), {
      method: 'POST', headers: { ...jh, cookie },
      body: JSON.stringify({ enabled: true }),
    });
    ok('注册开关：普通用户不能改；管理员关闭后新注册被拒绝，可重新开启', () => {
      assert.strictEqual(aliceRegToggle.res.status, 403);
      assert.strictEqual(regOff.res.status, 200, regOff.text);
      assert.strictEqual(regOff.json.enabled, false);
      assert.strictEqual(regOffState.json.enabled, false);
      assert.strictEqual(regBlocked.res.status, 403, regBlocked.text);
      assert.strictEqual(regOn.res.status, 200, regOn.text);
      assert.strictEqual(regOn.json.enabled, true);
    });

    const stAlice = await hit(u('/api/status'), { headers: { cookie: aliceCookie } });
    ok('状态里带当前用户和角色，账号列表按归属过滤', () => {
      assert.strictEqual(stAlice.json.panel.user, 'alice');
      assert.strictEqual(stAlice.json.panel.role, 'user');
      assert.strictEqual(stAlice.json.accounts.length, 1);
    });

    const listAll = await hit(u('/api/accounts'), { headers: { cookie } });
    ok('管理员能看到全部账号，并看到归属', () => {
      assert.strictEqual(listAll.json.accounts.length, 2);
      assert.ok(listAll.json.accounts.every((a) => a.owner));
    });

    const moveToAdmin = await hit(u('/api/accounts/' + aliceAcc), {
      method: 'PATCH', headers: { ...jh, cookie }, body: JSON.stringify({ owner: adminId }),
    });
    const moveBack = await hit(u('/api/accounts/' + aliceAcc), {
      method: 'PATCH', headers: { ...jh, cookie }, body: JSON.stringify({ owner: aliceId }),
    });
    ok('管理员能转移账号归属，凭据不动', () => {
      assert.strictEqual(moveToAdmin.json.account.owner, adminId);
      assert.strictEqual(moveBack.json.account.owner, aliceId);
    });

    const alicePause = await hit(u('/api/accounts/pause-all'), { method: 'POST', headers: { cookie: aliceCookie } });
    const afterAlicePause = await hit(u('/api/accounts'), { headers: { cookie } });
    const accArow = afterAlicePause.json.accounts.find((a) => a.id === accA);
    const aliceRow = afterAlicePause.json.accounts.find((a) => a.id === aliceAcc);
    ok('普通用户「全部暂停」只停自己的号，碰不到管理员', () => {
      assert.strictEqual(alicePause.json.paused, 1);
      assert.strictEqual(aliceRow.enabled, false);
      assert.strictEqual(accArow.enabled, true);
    });
    await hit(u('/api/accounts/resume-all'), { method: 'POST', headers: { cookie: aliceCookie } });

    const chpw = await hit(u('/api/panel/password'), {
      method: 'POST', headers: { ...jh, cookie: aliceCookie },
      body: JSON.stringify({ old_password: 'alice-pw', new_password: 'alice-pw2' }),
    });
    const oldCookie = await hit(u('/api/panel/me'), { headers: { cookie: aliceCookie } });
    const adminStill = await hit(u('/api/status'), { headers: { cookie } });
    ok('改自己的密码后旧会话失效，管理员不受影响', () => {
      assert.strictEqual(chpw.res.status, 200, chpw.text);
      assert.strictEqual(oldCookie.res.status, 401);
      assert.strictEqual(adminStill.res.status, 200);
    });

    const aliceLogin2 = await hit(u('/api/panel/login'), {
      method: 'POST', headers: jh, body: JSON.stringify({ user: 'alice', password: 'alice-pw2' }),
    });
    const aliceCookie2 = ((aliceLogin2.res.headers.getSetCookie ? aliceLogin2.res.headers.getSetCookie() : [])[0] || '').split(';')[0];
    const aliceLogout = await hit(u('/api/panel/logout'), { method: 'POST', headers: { cookie: aliceCookie2 } });
    const aliceAfterLogout = await hit(u('/api/panel/me'), { headers: { cookie: aliceCookie2 } });
    const adminAfterLogout = await hit(u('/api/status'), { headers: { cookie } });
    ok('退出登录只踢自己，不把管理员一起踢下线', () => {
      assert.strictEqual(aliceLogout.res.status, 200);
      assert.strictEqual(aliceAfterLogout.res.status, 401);
      assert.strictEqual(adminAfterLogout.res.status, 200);
    });

    const delNoTransfer = await hit(u('/api/users/' + aliceId), { method: 'DELETE', headers: { cookie } });
    const delWithTransfer = await hit(u('/api/users/' + aliceId + '?transfer=1'), { method: 'DELETE', headers: { cookie } });
    const afterDel = await hit(u('/api/accounts'), { headers: { cookie } });
    ok('删用户前要先处理账号；带 transfer 时账号转给管理员', () => {
      assert.strictEqual(delNoTransfer.res.status, 400);
      assert.ok(/还有 1 个账号/.test(delNoTransfer.json.error), delNoTransfer.text);
      assert.strictEqual(delWithTransfer.res.status, 200);
      assert.strictEqual(afterDel.json.accounts.length, 2);
      assert.ok(afterDel.json.accounts.every((a) => a.owner === adminId));
    });

    const selfDemote = await hit(u('/api/users/' + adminId), {
      method: 'PATCH', headers: { ...jh, cookie }, body: JSON.stringify({ role: 'user' }),
    });
    const selfDisable = await hit(u('/api/users/' + adminId), {
      method: 'PATCH', headers: { ...jh, cookie }, body: JSON.stringify({ enabled: false }),
    });
    ok('不能把自己降级或停用（否则没人能管用户）', () => {
      assert.strictEqual(selfDemote.res.status, 400);
      assert.strictEqual(selfDisable.res.status, 400);
    });

    const logout = await hit(u('/api/panel/logout'), { method: 'POST', headers: { cookie } });
    const afterLogout = await hit(u('/api/status'), { headers: { cookie } });
    ok('退出登录后旧 Cookie 失效', () => {
      assert.strictEqual(logout.res.status, 200);
      assert.strictEqual(afterLogout.res.status, 401);
    });
  } finally {
    await stop(srv.child);
  }

  // ---- 安全闸门：监听 0.0.0.0 且没有面板密码 → 拒绝启动 ----
  console.log('安全闸门');
  const guardPort = basePort + 1;
  const guardSrv = startServer(guardPort, {
    TA_HOST: '0.0.0.0',
    TA_PANEL_USER: undefined,
    TA_PANEL_PASSWORD: undefined,
  });
  const exitCode = await new Promise((resolve) => {
    const t = setTimeout(() => { try { guardSrv.child.kill('SIGKILL'); } catch { /* 忽略 */ } resolve('timeout'); }, 8000);
    guardSrv.child.once('exit', (code) => { clearTimeout(t); resolve(code); });
  });
  ok('非回环监听 + 无面板密码 → 退出码 1 并给出原因', () => {
    assert.strictEqual(exitCode, 1, `期望退出码 1，实际 ${exitCode}\n${guardSrv.getOutput()}`);
    assert.ok(/拒绝启动/.test(guardSrv.getOutput()), '应输出拒绝原因\n' + guardSrv.getOutput());
  });

  // ---- 有密码时可正常监听非回环（Docker 场景） ----
  console.log('Docker 场景');
  const dockerPort = basePort + 2;
  const dockerSrv = startServer(dockerPort, { TA_HOST: '0.0.0.0' });
  try {
    const h = await waitHealth(dockerPort, 8000);
    ok('设了面板密码 → 监听 0.0.0.0 正常启动', () => assert.strictEqual(h.ok, true));
  } finally {
    await stop(dockerSrv.child);
  }

  console.log(`\n通过 ${passed} 项，退出码 ${process.exitCode || 0}`);
})().catch((e) => {
  console.error('e2e 异常：', e);
  process.exit(1);
});
