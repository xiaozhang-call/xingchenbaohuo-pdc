// 通知模块：多渠道推送（企微/钉钉/飞书/Telegram/Bark/Server酱/PushPlus/自定义 Webhook）
// + 事件冷却去重（同一个 key 在冷却期内只推一次）
'use strict';

const Channels = require('./channels');

class Notifier {
  constructor(config, log) {
    this.config = config || {}; // { notify: { enabled, cooldownMin, channels: [...] } }
    this.log = log;
    this.lastSent = {};
  }

  // 当前生效的渠道：启用 + 配置完整
  cfg() {
    const n = this.config.notify || {};
    const all = Channels.normalizeList(n.channels);
    return {
      enabled: n.enabled !== false,
      cooldownMin: n.cooldownMin || 30,
      all,
      channels: all.filter((c) => c.enabled !== false && Channels.isComplete(c)),
    };
  }

  // 推给所有启用渠道；任何一个成功就算成功，失败的写进日志
  async send(title, content) {
    const c = this.cfg();
    if (!c.enabled) return { ok: false, skipped: true, results: [] };
    if (!c.channels.length) {
      const enabled = c.all.filter((x) => x.enabled !== false);
      const error = enabled.length
        ? `渠道配置不完整：${enabled.map((x) => `${x.name}（缺 ${Channels.missingFields(x).join('、')}）`).join('；')}`
        : '';
      if (error) this.log.warn('Notify', error);
      return { ok: false, skipped: true, error, results: [] };
    }
    const results = await Promise.all(c.channels.map((ch) => Channels.sendOne(ch, title, content)));
    const sum = Channels.summarize(results);
    if (!sum.ok) {
      this.log.warn('Notify', `推送失败：${sum.error}`);
    } else if (sum.sent < sum.total) {
      this.log.warn('Notify', `部分渠道失败：${sum.error}`);
    }
    return { ok: sum.ok, results, error: sum.error };
  }

  // 测试：不传 channel 就测全部启用渠道；传 channel_id 测一个；传 channel 对象测（未保存的）
  async test(channelId, title, content) {
    const c = this.cfg();
    let list;
    if (channelId) {
      list = c.all.filter((x) => x.id === channelId);
      if (!list.length) return { ok: false, error: '渠道不存在', results: [] };
    } else {
      list = c.all.filter((x) => x.enabled !== false);
      if (!list.length) return { ok: false, error: '还没有启用的推送渠道', results: [] };
    }
    const results = await Promise.all(list.map((ch) => Channels.sendOne(ch, title, content)));
    const sum = Channels.summarize(results);
    return { ok: sum.ok, results, error: sum.error };
  }

  async event(key, title, content, cooldownMin) {
    const c = this.cfg();
    const cd = (cooldownMin ?? c.cooldownMin) * 60000;
    const now = Date.now();
    if (this.lastSent[key] && now - this.lastSent[key] < cd) return { ok: false, throttled: true };
    this.lastSent[key] = now;
    const r = await this.send(title, content);
    if (r.ok) this.log.info('Notify', `已推送：${title}（${r.results.filter((x) => x.ok).length} 个渠道）`);
    return r;
  }

  reset(key) {
    if (key) delete this.lastSent[key];
    else this.lastSent = {};
  }
}

module.exports = Notifier;
