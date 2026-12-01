'use strict';
// 推送渠道：企微 / 钉钉 / 飞书 / Telegram / Bark / Server酱 / PushPlus / 自定义 Webhook
// 渠道对象是 { id, type, name, enabled, config }，发送统一走 sendOne()，都用 fetch，不加依赖。

const crypto = require('crypto');

const TIMEOUT_MS = 10000;
const RETRY_DELAY_MS = 1200;

const TYPES = {
  wecom: {
    label: '企业微信机器人',
    hint: '群设置 → 群机器人 → 添加机器人，复制 Webhook 地址',
    fields: [
      { key: 'webhook', label: 'Webhook 地址', required: true, placeholder: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=...' },
    ],
  },
  dingtalk: {
    label: '钉钉机器人',
    hint: '群设置 → 智能群助手 → 添加机器人 → 自定义（有加签就填密钥）',
    fields: [
      { key: 'webhook', label: 'Webhook 地址', required: true, placeholder: 'https://oapi.dingtalk.com/robot/send?access_token=...' },
      { key: 'secret', label: '加签密钥（可选）', sensitive: true, placeholder: 'SEC...' },
    ],
  },
  feishu: {
    label: '飞书机器人',
    hint: '群设置 → 群机器人 → 添加自定义机器人（开启签名校验时填密钥）',
    fields: [
      { key: 'webhook', label: 'Webhook 地址', required: true, placeholder: 'https://open.feishu.cn/open-apis/bot/v2/hook/...' },
      { key: 'secret', label: '签名密钥（可选）', sensitive: true },
    ],
  },
  telegram: {
    label: 'Telegram Bot',
    hint: '找 @BotFather 建 bot 拿 Token；Chat ID 可用 @userinfobot 查（群组是负数）',
    fields: [
      { key: 'token', label: 'Bot Token', required: true, sensitive: true, placeholder: '123456:ABC...' },
      { key: 'chatId', label: 'Chat ID', required: true, placeholder: '123456789' },
    ],
  },
  bark: {
    label: 'Bark（iOS）',
    hint: '填 App 首页显示的推送地址，例如 https://api.day.app/你的Key',
    fields: [
      { key: 'url', label: '推送地址', required: true, placeholder: 'https://api.day.app/你的Key' },
    ],
  },
  serverchan: {
    label: 'Server酱',
    hint: '在 sct.ftqq.com 绑定微信后复制 SendKey',
    fields: [
      { key: 'sendKey', label: 'SendKey', required: true, sensitive: true, placeholder: 'SCT...' },
    ],
  },
  pushplus: {
    label: 'PushPlus',
    hint: '在 pushplus.plus 关注公众号后复制 Token',
    fields: [
      { key: 'token', label: 'Token', required: true, sensitive: true },
      { key: 'topic', label: '群组编码（可选）', placeholder: '一对多推送时填' },
    ],
  },
  webhook: {
    label: '自定义 Webhook',
    hint: 'POST JSON：{title, content, text, time, source}，可加自定义请求头',
    fields: [
      { key: 'url', label: 'URL', required: true, placeholder: 'https://example.com/hook' },
      { key: 'headers', label: '额外请求头（JSON，可选）', placeholder: '{"Authorization":"Bearer xxx"}' },
    ],
  },
};

function newId() { return crypto.randomBytes(4).toString('hex'); }
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function typeMeta(type) {
  const t = TYPES[type];
  return t ? { label: t.label, hint: t.hint || '', fields: t.fields.map((f) => ({ ...f })) } : null;
}

function types() {
  const out = {};
  for (const k of Object.keys(TYPES)) out[k] = typeMeta(k);
  return out;
}

// 只保留当前类型认识的字段，避免把界面上的临时字段写进配置
function normalizeChannel(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const type = String(raw.type || '');
  if (!TYPES[type]) return null;
  const config = {};
  for (const f of TYPES[type].fields) {
    const v = raw.config && raw.config[f.key];
    config[f.key] = typeof v === 'string' ? v.trim() : (v == null ? '' : String(v));
  }
  const id = String(raw.id || '');
  return {
    id: /^[0-9a-z]{4,32}$/.test(id) ? id : newId(),
    type,
    name: String(raw.name || '').trim().slice(0, 40) || TYPES[type].label,
    enabled: raw.enabled !== false,
    config,
  };
}

function normalizeList(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const raw of list) {
    const ch = normalizeChannel(raw);
    if (!ch) continue;
    if (seen.has(ch.id)) ch.id = newId();
    seen.add(ch.id);
    out.push(ch);
  }
  return out;
}

function missingFields(ch) {
  const t = TYPES[ch.type];
  if (!t) return ['未知渠道类型'];
  return t.fields.filter((f) => f.required && !String((ch.config && ch.config[f.key]) || '').trim()).map((f) => f.label);
}

function isComplete(ch) {
  return missingFields(ch).length === 0;
}

// 只校验启用中的渠道；停用的可以先存着不填
function validateList(list) {
  const arr = Array.isArray(list) ? list : [];
  for (let i = 0; i < arr.length; i++) {
    const ch = arr[i];
    if (!TYPES[ch.type]) return `第 ${i + 1} 个渠道类型不对`;
    if (ch.enabled === false) continue;
    const miss = missingFields(ch);
    if (miss.length) return `「${ch.name || TYPES[ch.type].label}」缺少：${miss.join('、')}`;
  }
  return '';
}

function textOf(title, content) {
  return `【TeleAgent面板】${title}\n${content}`;
}

function errText(e) {
  // Windows 上 fetch failed 基本是 DNS/连接层面，把 cause 的 code 带出来才有意义
  const code = (e && e.cause && (e.cause.code || e.cause.errno)) || (e && e.name) || '';
  const msg = (e && e.message) || String(e);
  return code && !msg.includes(String(code)) ? `${msg}（${code}）` : msg;
}

async function request(url, opts) {
  const res = await fetch(url, Object.assign({ signal: AbortSignal.timeout(TIMEOUT_MS) }, opts || {}));
  const text = await res.text().catch(() => '');
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* 有些渠道返回纯文本 */ }
  return { res, text, json };
}

function httpError(r) {
  const j = r.json || {};
  const detail = j.errmsg || j.message || j.msg || j.description || (r.text || '').slice(0, 120);
  return `HTTP ${r.res.status}${detail ? '：' + detail : ''}`;
}

function providerError(type, r) {
  const j = r.json || {};
  switch (type) {
    case 'wecom':
    case 'dingtalk':
      if (j.errcode === undefined) return null;
      return j.errcode === 0 ? null : `errcode ${j.errcode}：${j.errmsg || ''}`;
    case 'feishu':
      if (j.code !== undefined && j.code !== 0) return `code ${j.code}：${j.msg || ''}`;
      if (j.StatusCode !== undefined && j.StatusCode !== 0) return `StatusCode ${j.StatusCode}：${j.StatusMessage || ''}`;
      return null;
    case 'telegram':
      return j.ok === true ? null : `Telegram：${j.description || '返回 ok=false'}`;
    case 'bark':
      if (j.code === undefined) return null;
      return Number(j.code) === 200 ? null : `Bark code ${j.code}：${j.message || ''}`;
    case 'serverchan':
      if (j.code === undefined) return null;
      return Number(j.code) === 0 ? null : `Server酱 code ${j.code}：${j.message || j.info || ''}`;
    case 'pushplus':
      if (j.code === undefined) return null;
      return Number(j.code) === 200 ? null : `PushPlus code ${j.code}：${j.msg || ''}`;
    default:
      return null;
  }
}

function dingtalkUrl(webhook, secret) {
  if (!secret) return webhook;
  const ts = Date.now();
  const sign = crypto.createHmac('sha256', secret).update(`${ts}\n${secret}`).digest('base64');
  const u = new URL(webhook);
  u.searchParams.set('timestamp', String(ts));
  u.searchParams.set('sign', sign);
  return u.toString();
}

function feishuBody(title, content, secret) {
  const text = textOf(title, content);
  if (!secret) return { msg_type: 'text', content: { text } };
  const ts = String(Math.floor(Date.now() / 1000));
  // 飞书签名：以 "timestamp\nsecret" 为 key，对空串做 HmacSHA256 再 base64
  const sign = crypto.createHmac('sha256', `${ts}\n${secret}`).update('').digest('base64');
  return { timestamp: ts, sign, msg_type: 'text', content: { text } };
}

function parseHeaders(s) {
  const raw = String(s || '').trim();
  if (!raw) return {};
  const j = JSON.parse(raw);
  if (!j || typeof j !== 'object' || Array.isArray(j)) throw new Error('请求头要是一个 JSON 对象');
  const out = {};
  for (const k of Object.keys(j)) {
    if (typeof j[k] === 'string' || typeof j[k] === 'number') out[k] = String(j[k]);
  }
  return out;
}

async function deliver(ch, title, content) {
  const c = ch.config || {};
  const text = textOf(title, content);

  if (ch.type === 'wecom') {
    const r = await request(c.webhook, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ msgtype: 'text', text: { content: text } }),
    });
    return finish(ch, r);
  }

  if (ch.type === 'dingtalk') {
    const r = await request(dingtalkUrl(c.webhook, c.secret), {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ msgtype: 'text', text: { content: text } }),
    });
    return finish(ch, r);
  }

  if (ch.type === 'feishu') {
    const r = await request(c.webhook, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(feishuBody(title, content, c.secret)),
    });
    return finish(ch, r);
  }

  if (ch.type === 'telegram') {
    const url = `https://api.telegram.org/bot${c.token}/sendMessage`;
    const r = await request(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: c.chatId, text: text.slice(0, 3900), disable_web_page_preview: true }),
    });
    return finish(ch, r);
  }

  if (ch.type === 'bark') {
    const base = c.url.replace(/\/+$/, '');
    const r = await request(base, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: `TeleAgent：${title}`, body: String(content || '').slice(0, 1000), group: 'teleagent' }),
    });
    return finish(ch, r);
  }

  if (ch.type === 'serverchan') {
    const url = `https://sctapi.ftqq.com/${c.sendKey}.send`;
    const r = await request(url, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ title: `TeleAgent：${title}`, desp: text }).toString(),
    });
    return finish(ch, r);
  }

  if (ch.type === 'pushplus') {
    const body = { token: c.token, title: `TeleAgent：${title}`, content: text, template: 'txt' };
    if (c.topic) body.topic = c.topic;
    const r = await request('https://www.pushplus.plus/send', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return finish(ch, r);
  }

  if (ch.type === 'webhook') {
    const r = await request(c.url, {
      method: 'POST',
      headers: Object.assign({ 'Content-Type': 'application/json' }, parseHeaders(c.headers)),
      body: JSON.stringify({
        title, content, text,
        time: new Date().toISOString(),
        source: 'teleagent-dashboard',
      }),
    });
    return finish(ch, r);
  }

  return { ok: false, error: `不支持的渠道类型：${ch.type}`, channel: brief(ch) };
}

function brief(ch) { return { id: ch.id, type: ch.type, name: ch.name || ch.type }; }

function finish(ch, r) {
  if (!r.res.ok) return { ok: false, error: httpError(r), channel: brief(ch) };
  const err = providerError(ch.type, r);
  if (err) return { ok: false, error: err, channel: brief(ch) };
  return { ok: true, channel: brief(ch) };
}

async function sendOne(ch, title, content, attempt = 1) {
  if (!ch || !TYPES[ch.type]) return { ok: false, error: '渠道类型不对', channel: ch ? brief(ch) : null };
  const miss = missingFields(ch);
  if (miss.length) return { ok: false, error: `配置不完整：缺少 ${miss.join('、')}`, channel: brief(ch) };
  try {
    return await deliver(ch, title, content);
  } catch (e) {
    if (attempt < 2) {
      await sleep(RETRY_DELAY_MS);
      return sendOne(ch, title, content, attempt + 1);
    }
    return { ok: false, error: errText(e), channel: brief(ch) };
  }
}

function summarize(results) {
  const list = Array.isArray(results) ? results : [];
  const ok = list.filter((r) => r.ok).length;
  const bad = list.filter((r) => !r.ok);
  return {
    ok: ok > 0,
    total: list.length,
    sent: ok,
    error: bad.length ? bad.map((r) => `${(r.channel && (r.channel.name || r.channel.type)) || '渠道'}：${r.error || '失败'}`).join('；') : undefined,
  };
}

module.exports = {
  TYPES,
  types,
  typeMeta,
  newId,
  normalizeChannel,
  normalizeList,
  missingFields,
  isComplete,
  validateList,
  sendOne,
  summarize,
  textOf,
};
