// 登录模块：TeleAgent（天翼星辰）账号密码登录 → 换取 operationToken（JWT）
// 移植自社区逆向 teleagent-keepalive v1.3.0（2026-11 抓包复原）：
//   1. GET  /upms/public/auth/getRsaPublicKey   取 RSA 公钥 + keyId
//   2. POST /upms/public/captcha/get            blockPuzzle 滑块图（本地解码识别缺口，自动通过）
//   3. POST /upms/public/auth/accountNameLogin  密码装在 AES-128-GCM 密文里（密钥经 RSA-OAEP 封装）
//   4. GET  登录返回的 redirectUri（带 code）  → Set-Cookie: operationToken
// 密码本地加密存储：AES-256-GCM（密钥 = data/.secret，随机生成，data/ 不入库）
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const API = 'https://www.teleai.com.cn/teleai-api';
const SUPER_CLIENT_ID = 'Z2veLLEHhZfq3hb5hWIwqJuPajIuasYi';
const SUPER_REDIRECT = 'https://agent.teleai.com.cn/superCowork/sapi/cowork/auth?source=4&state=https://agent.teleai.com.cn/teleagent';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/137.0.0.0';
const REFERER = 'https://www.teleai.com.cn/master-auth';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const b64 = (b) => Buffer.from(b).toString('base64');

class Login {
  constructor(dataDir, log) {
    this.dataDir = dataDir;
    this.log = log;
    this._secret = null; // 密码加密密钥缓存（避免每轮 scrypt）
  }

  jwtPath() { return path.join(this.dataDir, 'jwt.txt'); }

  // ---------- HTTP ----------
  async req(url, { method = 'POST', body, headers = {}, redirect } = {}) {
    const h = { 'User-Agent': UA, Origin: 'https://www.teleai.com.cn', Referer: REFERER, ...headers };
    if (body !== undefined) h['Content-Type'] = 'application/json';
    try {
      return await fetch(url, {
        method,
        headers: h,
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: redirect || 'follow',
        signal: AbortSignal.timeout(20000),
      });
    } catch (e) {
      if (e.name === 'TimeoutError' || e.name === 'AbortError') {
        throw new Error(`请求超时（20s）：${new URL(url).host}，部署机到该域名网络不通或过慢`);
      }
      if (e.cause && e.cause.code) throw new Error(`网络错误 ${e.cause.code}: ${new URL(url).host}`);
      throw e;
    }
  }

  async postJson(p, body) {
    const res = await this.req(API + p, { body });
    const text = await res.text();
    try {
      return JSON.parse(text);
    } catch (e) {
      throw new Error(`${p} 响应非 JSON（HTTP ${res.status}）`);
    }
  }

  // ---------- 极简 PNG 解码（8bit；支持 RGB/RGBA/调色板/灰度，不隔行——够用于滑块图） ----------
  decodePng(buf) {
    if (buf.length < 8 || buf.readUInt32BE(0) !== 0x89504e47) throw new Error('不是 PNG');
    let off = 8;
    let width = 0, height = 0, bitDepth = 0, colorType = 0, interlace = 0;
    let palette = null;
    const idat = [];
    while (off + 8 <= buf.length) {
      const len = buf.readUInt32BE(off);
      const type = buf.toString('ascii', off + 4, off + 8);
      const data = buf.slice(off + 8, off + 8 + len);
      if (type === 'IHDR' && data.length >= 13) {
        width = data.readUInt32BE(0); height = data.readUInt32BE(4);
        bitDepth = data[8]; colorType = data[9]; interlace = data[12];
      } else if (type === 'PLTE') {
        palette = data;
      } else if (type === 'IDAT') {
        idat.push(data);
      } else if (type === 'IEND') break;
      off += 12 + len;
    }
    if (!width || !height) throw new Error('PNG 尺寸无效');
    if (width * height > 4e6) throw new Error('PNG 过大');
    if (interlace !== 0) throw new Error('不支持隔行 PNG');
    if (bitDepth !== 8) throw new Error(`不支持的位深 ${bitDepth}（仅 8bit）`);
    // 每像素源通道数：0=灰度 2=RGB 3=调色板 6=RGBA
    const srcCh = { 0: 1, 2: 3, 3: 1, 6: 4 }[colorType];
    if (srcCh === undefined) throw new Error(`不支持的 PNG 颜色类型 ${colorType}`);
    if (colorType === 3 && !palette) throw new Error('调色板 PNG 缺少 PLTE');
    const raw = zlib.inflateSync(Buffer.concat(idat));
    const stride = width * srcCh;
    if (raw.length < height * (stride + 1)) throw new Error('PNG 数据不完整');
    const out = Buffer.alloc(height * stride);
    let pos = 0;
    for (let y = 0; y < height; y++) {
      const filter = raw[pos++];
      const line = raw.slice(pos, pos + stride); pos += stride;
      const cur = out.slice(y * stride, (y + 1) * stride);
      const prev = y > 0 ? out.slice((y - 1) * stride, y * stride) : Buffer.alloc(stride);
      for (let x = 0; x < stride; x++) {
        const a = x >= srcCh ? cur[x - srcCh] : 0;
        const b = prev[x];
        const c = x >= srcCh ? prev[x - srcCh] : 0;
        let v = line[x];
        if (filter === 1) v += a;
        else if (filter === 2) v += b;
        else if (filter === 3) v += (a + b) >> 1;
        else if (filter === 4) {
          const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
          v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
        }
        cur[x] = v & 0xff;
      }
    }
    // 统一展开为 3 通道 RGB，solveOffset 只依赖 ch/data
    if (colorType === 2) return { width, height, ch: 3, data: out };
    const rgb = Buffer.alloc(width * height * 3);
    if (colorType === 6) {
      for (let i = 0, j = 0; i < out.length; i += 4, j += 3) {
        rgb[j] = out[i]; rgb[j + 1] = out[i + 1]; rgb[j + 2] = out[i + 2];
      }
    } else if (colorType === 3) {
      const colors = Math.floor(palette.length / 3);
      if (colors < 1) throw new Error('调色板 PNG 的 PLTE 为空');
      for (let i = 0, j = 0; i < out.length; i++, j += 3) {
        const pi = (out[i] < colors ? out[i] : colors - 1) * 3;
        rgb[j] = palette[pi]; rgb[j + 1] = palette[pi + 1]; rgb[j + 2] = palette[pi + 2];
      }
    } else {
      for (let i = 0, j = 0; i < out.length; i++, j += 3) {
        rgb[j] = out[i]; rgb[j + 1] = out[i]; rgb[j + 2] = out[i];
      }
    }
    return { width, height, ch: 3, data: rgb };
  }

  // 找原图里白色描边的拼图缺口，返回拖拽距离（缺口左上角 x - 2）
  solveOffset(origPng) {
    const img = this.decodePng(origPng);
    const { width, height, ch, data } = img;
    const isWhite = (x, y) => {
      const i = (y * width + x) * ch;
      const r = data[i], g = data[i + 1], b = data[i + 2];
      return Math.min(r, g, b) > 225 && Math.max(r, g, b) - Math.min(r, g, b) < 18;
    };
    const seen = new Uint8Array(width * height);
    let best = null;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        if (seen[y * width + x] || !isWhite(x, y)) continue;
        const stack = [[x, y]];
        seen[y * width + x] = 1;
        let n = 0, minX = x, minY = y;
        while (stack.length) {
          const [cx, cy] = stack.pop();
          n++;
          if (cx < minX) minX = cx;
          if (cy < minY) minY = cy;
          for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
              const nx = cx + dx, ny = cy + dy;
              if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
              if (seen[ny * width + nx]) continue;
              if (!isWhite(nx, ny)) continue;
              seen[ny * width + nx] = 1;
              stack.push([nx, ny]);
            }
          }
        }
        if (n > 60 && (!best || n > best.n)) best = { n, x: minX, y: minY };
      }
    }
    if (!best) throw new Error('滑块图未识别到缺口');
    return Math.max(0, best.x - 2);
  }

  aesEcbBase64(key, plain) {
    const c = crypto.createCipheriv('aes-128-ecb', Buffer.from(key, 'utf8'), null);
    return b64(Buffer.concat([c.update(plain, 'utf8'), c.final()]));
  }

  // ---------- 滑块（最多 6 轮；间隔 2s 避免触发风控） ----------
  async solveCaptcha() {
    for (let i = 0; i < 6; i++) {
      if (i > 0) await sleep(2000);
      const r = await this.postJson('/upms/public/captcha/get', { captchaType: 'blockPuzzle' });
      const d = r && r.repData;
      if (!d || !d.originalImageBase64) throw new Error('验证码图获取失败');
      let x;
      try {
        x = this.solveOffset(Buffer.from(d.originalImageBase64, 'base64'));
      } catch (e) {
        this.log.warn('Login', `滑块图识别失败（第 ${i + 1} 次）：${e.message}，换一张`);
        continue;
      }
      const pointJson = JSON.stringify({ x, y: 5 });
      const check = await this.postJson('/upms/public/captcha/check', {
        captchaType: 'blockPuzzle',
        pointJson: this.aesEcbBase64(d.secretKey, pointJson),
        token: d.token,
      });
      if (check && check.repCode === '0000') {
        this.log.info('Login', `滑块已自动通过（x=${x}，第 ${i + 1} 次）`);
        return { captchaVerification: this.aesEcbBase64(d.secretKey, `${d.token}---${pointJson}`) };
      }
      this.log.warn('Login', `滑块校验未通过（x=${x}），换一张重试（第 ${i + 1} 次）`);
    }
    throw new Error('滑块连续 6 次未通过');
  }

  // ---------- 账号密码登录 → operationToken ----------
  // 参数组合（实测逆向）：redirectUri 指向 agent 域 superCowork，登录成功后回跳该地址时
  // 服务端 Set-Cookie: operationToken（agent JWT）；回跳官网只会种 operToken（官网会话，非目标）
  async loginByPassword(account, password) {
    if (!account || !password) throw new Error('账号或密码为空');
    account = String(account).trim().toLowerCase();  // AAD 绑定：服务端按小写账号解密

    const keyRes = await this.req(`${API}/upms/public/auth/getRsaPublicKey`, { method: 'GET' }).then((r) => r.json());
    if (!keyRes || keyRes.code !== '10980001') throw new Error(`获取公钥失败: ${keyRes && keyRes.message}`);
    const { publicKey, keyId } = keyRes.data;

    const captcha = await this.solveCaptcha();

    const aesKey = crypto.randomBytes(16);
    const iv = crypto.randomBytes(12);
    const timestamp = Date.now();
    const requestId = crypto.randomUUID();
    const aad = `loginName=${account}&keyId=${keyId}&timestamp=${timestamp}&requestId=${requestId}&clientId=${SUPER_CLIENT_ID}`;

    const gcm = crypto.createCipheriv('aes-128-gcm', aesKey, iv);
    gcm.setAAD(Buffer.from(aad, 'utf8'));
    const ct = Buffer.concat([gcm.update(password, 'utf8'), gcm.final()]);
    const tag = gcm.getAuthTag();

    const pub = crypto.createPublicKey({ key: Buffer.from(publicKey, 'base64'), format: 'der', type: 'spki' });
    const encryptedKeyIv = crypto.publicEncrypt(
      { key: pub, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
      Buffer.concat([aesKey, iv]),
    );

    const body = {
      loginName: account,
      keyId,
      timestamp,
      requestId,
      redirectUri: SUPER_REDIRECT,
      clientId: SUPER_CLIENT_ID,
      encryptedKeyIv: b64(encryptedKeyIv),
      ciphertext: b64(ct),
      tag: b64(tag),
      invitationCode: '',
      captchaCheckResult: captcha,
      publicKey,
    };

    // 登录请求改用原生 fetch：需要捕获响应 Set-Cookie（凭据 operToken 种在 cookie 里）
    const loginRes = await this.req(`${API}/upms/public/auth/accountNameLogin`, {
      method: 'POST',
      body,
      headers: { Origin: 'https://www.teleai.com.cn', Referer: REFERER },
    });
    const login = await loginRes.json().catch(() => null);
    if (!login || login.code !== '10980001') {
      const msg = (login && login.message) || '登录失败';
      const code = login && login.code;
      const err = new Error(code ? `${msg}（code=${code}）` : msg);
      err.code = code;
      throw err;
    }
    const data = login.data || {};
    this.log.info('Login', `密码校验通过，账号 ${account}`);

    // ---------- 用回跳里的 code 换 operationToken ----------
    // 平台 2026-11 改版后的两条通道：
    //   A) 回跳地址是 /meter/teleagent-login/middle?code=...（登录中间页）→ code 只能给
    //      GET /superCowork/sapi/api/v1/auth/session?code= 换（前端 SPA 就是这么干的）
    //   B) 回跳地址是 /superCowork/sapi/cowork/auth?code=... → 直接 GET 它，响应里 Set-Cookie
    //      operationToken（这是老通道；code 是「一次性」的，必须带上登录响应下发的 Cookie）
    const loginCookies = cookiesFromRes(loginRes);
    if (Object.keys(loginCookies).length) {
      this.log.info('Login', `登录响应下发 Cookie：${Object.keys(loginCookies).join(', ')}`);
    }
    const redirect = data.redirectUri || SUPER_REDIRECT;
    this.log.info('Login', '回跳地址类型：' + (isLoginAppUrl(redirect) ? '登录中间页（meter/teleagent-login）' : safePath(redirect))
      + (parseCode(redirect) ? '（含 code）' : '（无 code）'));
    let token;
    try {
      token = await this.exchangeForToken(redirect, data, loginRes);
    } catch (e) {
      // 密码这关已经过了，标记出来让 Auth 仍保存账号密码，后续可自动重试（不用再手输）
      e.credentialsOk = true;
      throw e;
    }
    return { operationToken: token, expiresAt: data.expiresAt || 0, refreshToken: data.refreshToken || '' };
  }

  // 兑换登录态：按回跳地址的类型选通道，cowork 的 code 不能拿去打 auth/session
  async exchangeForToken(redirect, data, loginRes) {
    if (looksLikeToken(data && data.operationToken)) {
      this.log.info('Login', '登录响应直接带回 operationToken');
      return data.operationToken;
    }
    const url = String(redirect || '');
    if (!url.includes('agent.teleai.com.cn')) {
      throw new Error('服务端返回的回跳地址不是 agent 域（' + url.slice(0, 60) + '），superCowork 通道可能已变更');
    }
    const jar = cookiesFromRes(loginRes);
    const code = parseCode(url);
    if (code && isLoginAppUrl(url)) {
      this.log.info('Login', '回跳是登录中间页且带 code，调用 auth/session 换取');
      return await this.getTokenFromSession(code, jar);
    }
    if (code) {
      this.log.info('Login', `回跳 ${safePath(url)} 带 code，携带 ${Object.keys(jar).length} 个 Cookie 走兑换`);
    }
    return await this.followRedirectForToken(url, jar);
  }

  // GET /superCowork/sapi/api/v1/auth/session?code=xxx → data.operationToken
  async getTokenFromSession(code, jar = {}) {
    const url = `https://agent.teleai.com.cn/superCowork/sapi/api/v1/auth/session?code=${encodeURIComponent(code)}`;
    const headers = Object.assign({ Accept: 'application/json' }, agentHeaders(url));
    if (Object.keys(jar).length) headers.Cookie = cookieStr(jar);
    const res = await this.req(url, { method: 'GET', headers });
    const text = await res.text();
    const j = tryJson(text);
    if (j && j.data && looksLikeToken(j.data.operationToken)) {
      this.log.info('Login', 'auth/session 已返回 operationToken');
      return j.data.operationToken;
    }
    const ck = cookiesFromRes(res).operationToken;
    if (looksLikeToken(ck)) {
      this.log.info('Login', 'auth/session 以 Set-Cookie 返回 operationToken');
      return ck;
    }
    const msg = (j && (j.message || j.msg)) || `HTTP ${res.status}`;
    const err = new Error(`auth/session 未返回登录态：${msg}${j && j.code ? '（code=' + j.code + '）' : ''}`);
    err.code = j && j.code;
    throw err;
  }

  // 回跳链兜底：带着登录 Cookie 跟 302，每跳检查 Set-Cookie / JSON / code
  async followRedirectForToken(startUrl, jarInit = {}) {
    let current = startUrl;
    const jar = Object.assign({}, jarInit);
    const hops = [];
    const tried = new Set();
    for (let hop = 0; hop < 10 && current; hop++) {
      // 地址栏里直接带 token（少数通道会这么回）
      const urlToken = tokenFromUrl(current);
      if (urlToken) {
        this.log.info('Login', `回跳地址参数里带 operationToken（第 ${hop + 1} 跳）`);
        return urlToken;
      }
      // 非 cowork/auth 的地址如果带 code，说明是会话码，先试 auth/session
      const hopCode = parseCode(current);
      if (hopCode && !isCoworkExchangeUrl(current) && !tried.has(hopCode)) {
        tried.add(hopCode);
        try {
          this.log.info('Login', `第 ${hop + 1} 跳地址带 code，尝试 auth/session`);
          return await this.getTokenFromSession(hopCode, jar);
        } catch (e) {
          this.log.warn('Login', `auth/session 未成功：${e.message}，继续跟跳转链`);
        }
      }
      const hopHeaders = Object.assign({ Accept: 'text/html,application/json;q=0.9,*/*;q=0.8' }, agentHeaders(current));
      if (Object.keys(jar).length) hopHeaders.Cookie = cookieStr(jar);
      let res;
      try {
        res = await this.req(current, { method: 'GET', redirect: 'manual', headers: hopHeaders });
      } catch (e) {
        throw new Error(`回跳第 ${hop + 1} 跳请求失败（${safePath(current)}）: ${e.message}`);
      }
      const got = cookiesFromRes(res);
      Object.assign(jar, got);
      const loc = res.headers.get('location') || '';
      const nextUrl = loc ? new URL(loc, current).toString() : '';
      hops.push(`${safePath(current)} → HTTP ${res.status}${nextUrl ? ' → ' + maskedUrl(nextUrl) : ''}`);
      this.log.info('Login', `回跳第 ${hop + 1} 跳：HTTP ${res.status} ${maskedUrl(current)}`
        + `${Object.keys(got).length ? ' [cookie:' + Object.keys(got).map((k) => k + '(' + String(got[k]).length + ')').join(',') + ']' : ''}`
        + `${nextUrl ? ' → ' + maskedUrl(nextUrl) : ''}`);
      if (jar.operationToken) {
        this.log.info('Login', `已从 Cookie 取得 operationToken（第 ${hop + 1} 跳）`);
        return jar.operationToken;
      }
      // 兜底：cookie 改了名字（operation_token / agentToken…）但仍是登录态
      for (const [name, val] of Object.entries(got)) {
        if (/operation/i.test(name) && val) {
          this.log.info('Login', `从 Cookie ${name} 取得登录态（第 ${hop + 1} 跳）`);
          return val;
        }
      }
      if (nextUrl) {
        const t = tokenFromUrl(nextUrl);
        if (t) {
          this.log.info('Login', `跳转地址参数里带 operationToken（第 ${hop + 1} 跳）`);
          return t;
        }
        const c = parseCode(nextUrl);
        if (c && !isCoworkExchangeUrl(nextUrl) && !tried.has(c)) {
          tried.add(c);
          try {
            this.log.info('Login', `跳转地址带 code，尝试 auth/session（第 ${hop + 1} 跳）`);
            return await this.getTokenFromSession(c, jar);
          } catch (e) {
            this.log.warn('Login', `auth/session 未成功：${e.message}，继续跟跳转链`);
          }
        }
      }
      if (!nextUrl) {
        let text = '';
        try { text = await res.text(); } catch { /* 读不到无所谓 */ }
        const j = tryJson(text);
        if (j && j.data && looksLikeToken(j.data.operationToken)) {
          this.log.info('Login', '回跳响应体里带 operationToken');
          return j.data.operationToken;
        }
        if (isLoginAppUrl(current)) {
          const c = parseCode(current) || parseCodeInText(text);
          if (c) {
            this.log.info('Login', '登录中间页带 code，调用 auth/session 换取');
            return await this.getTokenFromSession(c, jar);
          }
        }
        if (j && (j.error || j.message)) {
          throw new Error(`登录兑换失败：${j.error || j.message}（${safePath(current)}）`);
        }
        const m = text.match(/(?:window\.)?location(?:\.href)?\s*=\s*['"]([^'"]+)['"]/)
          || text.match(/location\.replace\(\s*['"]([^'"]+)['"]\s*\)/);
        if (!m) break;
        current = new URL(m[1], current).toString();
        continue;
      }
      if (isLoginAppUrl(nextUrl)) {
        const c = parseCode(nextUrl);
        if (c) {
          this.log.info('Login', '中间页带 code，调用 auth/session 换取');
          return await this.getTokenFromSession(c, jar);
        }
      }
      if (/upms\/public\/auth\/authorize/.test(nextUrl)) {
        throw new Error(`登录 code 被平台拒绝，回跳被打回登录页（${safePath(nextUrl)}）`);
      }
      current = nextUrl;
    }
    throw new Error(`登录回跳未拿到 operationToken（${hops.slice(-3).join(' | ')}）`);
  }

  // ---------- 本地密码加密存储（AES-256-GCM） ----------
  // 密钥优先级：env TA_SECRET_KEY（64 位 hex 或口令 scrypt，不落盘）> data/.secret（首次生成）
  loadSecret() {
    if (this._secret) return this._secret;
    const env = String(process.env.TA_SECRET_KEY || '').trim();
    if (env) {
      this._secret = /^[0-9a-f]{64}$/i.test(env)
        ? Buffer.from(env, 'hex')
        : crypto.scryptSync(env, 'teleagent-dashboard-secret-v1', 32);
      if (this.log) this.log.info('Login', '密码加密密钥来自 TA_SECRET_KEY（不落盘）');
      return this._secret;
    }
    const f = path.join(this.dataDir, '.secret');
    try {
      const hex = fs.readFileSync(f, 'utf8').trim();
      if (/^[0-9a-f]{64}$/i.test(hex)) return (this._secret = Buffer.from(hex, 'hex'));
      if (this.log) this.log.warn('Login', 'data/.secret 内容异常，已重新生成（已保存的密码将无法解密，需重新登录）');
    } catch { /* 首次运行 */ }
    const k = crypto.randomBytes(32);
    fs.mkdirSync(this.dataDir, { recursive: true });
    fs.writeFileSync(f, k.toString('hex'), { mode: 0o600 });
    this._secret = k;
    return k;
  }

  encryptPassword(plain) {
    if (!plain) return '';
    const key = this.loadSecret();
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', key, iv);
    const ct = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
    return ['v1', b64(iv), b64(ct), b64(c.getAuthTag())].join(':');
  }

  decryptPassword(blob) {
    if (!blob) return '';
    try {
      const [ver, ivB, ctB, tagB] = String(blob).split(':');
      if (ver !== 'v1' || !ivB || !ctB || !tagB) return '';
      const d = crypto.createDecipheriv('aes-256-gcm', this.loadSecret(), Buffer.from(ivB, 'base64'));
      d.setAuthTag(Buffer.from(tagB, 'base64'));
      return Buffer.concat([d.update(Buffer.from(ctB, 'base64')), d.final()]).toString('utf8');
    } catch {
      throw new Error('本地保存的密码无法解密（TA_SECRET_KEY / data/.secret 变了？请在页面重新登录一次）');
    }
  }

}

// ---------- 小工具（模块级，供上面登录流程用） ----------
function looksLikeToken(t) {
  return typeof t === 'string' && t.length > 20 && t.split('.').length === 3; // 云电脑 JWT 三段式
}
function parseCode(u) {
  if (!u) return '';
  try {
    const x = new URL(String(u), 'https://agent.teleai.com.cn');
    return x.searchParams.get('code') || '';
  } catch { return ''; }
}
function parseCodeInText(text) {
  if (!text) return '';
  const m = /[?&]code=([A-Za-z0-9._-]{6,})/.exec(text)
    || /"code"\s*:\s*"([A-Za-z0-9._-]{6,})"/.exec(text);
  return m ? m[1] : '';
}
function cookiesFromRes(res) {
  const out = {};
  if (!res || !res.headers) return out;
  const all = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  for (const c of all) {
    const nv = String(c).split(';')[0];
    const i = nv.indexOf('=');
    if (i <= 0) continue;
    const name = nv.slice(0, i).trim();
    let val = nv.slice(i + 1).trim();
    if (val.startsWith('"') && val.endsWith('"')) val = val.slice(1, -1);
    // 平台实测：一次响应里会连发多个同名 Cookie —— 「真 JWT + 两个空值（删 Cookie）」。
    // 规则：只认非空值，且以「第一个非空」为准（后面的空值不能覆盖前面的真值）。
    if (!val) continue;
    if (!(name in out)) out[name] = val;
  }
  return out;
}
function cookieStr(jar) {
  return Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
}
function agentHeaders(url) {
  try {
    const u = new URL(String(url));
    return { Origin: `https://${u.hostname}`, Referer: `https://${u.hostname}/teleagent` };
  } catch { return {}; }
}
function isCoworkExchangeUrl(u) {
  return /\/cowork\/auth(?:[?#]|$)/.test(String(u || ''));
}
function tokenFromUrl(u) {
  try {
    const x = new URL(String(u));
    const from = (params) => {
      for (const k of ['operationToken', 'operation_token', 'token', 'access_token', 'jwt', 'sso_token']) {
        const v = params.get(k);
        if (looksLikeToken(v)) return v;
      }
      return '';
    };
    const a = from(x.searchParams);
    if (a) return a;
    if (x.hash && x.hash.length > 1) {
      const b = from(new URLSearchParams(x.hash.replace(/^#/, '')));
      if (b) return b;
    }
  } catch { /* 忽略 */ }
  return '';
}
function maskedUrl(u) {
  try {
    const x = new URL(String(u));
    const q = [];
    for (const [k, v] of x.searchParams.entries()) {
      q.push(`${k}=${/code|token|ticket|state|secret/i.test(k) ? '***' : (v.length > 24 ? v.slice(0, 24) + '…' : v)}`);
    }
    return x.host + x.pathname + (q.length ? '?' + q.join('&') : '');
  } catch { return String(u).slice(0, 80); }
}
function isLoginAppUrl(u) {
  return /\/meter\/teleagent-login\//.test(String(u || ''));
}
function safePath(u) {
  try {
    const x = new URL(String(u));
    return x.host + x.pathname;
  } catch { return String(u).slice(0, 60); }
}
function safeHost(u) {
  try { return new URL(String(u)).host; } catch { return String(u).slice(0, 40); }
}
function tryJson(text) {
  if (!text) return null;
  try { return JSON.parse(text); } catch { return null; }
}

module.exports = Login;
