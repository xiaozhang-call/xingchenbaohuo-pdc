// 掉线时间线：记录实例「掉线（关机/排队）→ 自愈拉起」的事件，给出周期统计
// 落盘 data/timeline.json，最多保留 400 条；统计只看 down 事件之间的间隔
'use strict';

const fs = require('fs');
const path = require('path');

const MAX_EVENTS = 400;
const KEEP_DAYS = 30;

class Timeline {
  constructor(dataDir, log) {
    this.file = path.join(dataDir, 'timeline.json');
    this.log = log || null;
    this.events = [];
    this.load();
  }

  load() {
    try {
      const j = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      const list = Array.isArray(j && j.events) ? j.events : [];
      this.events = list
        .filter((e) => e && Number.isFinite(e.t) && (e.type === 'down' || e.type === 'up'))
        .slice(-MAX_EVENTS);
    } catch { /* 首次运行/文件损坏：从空开始 */ }
  }

  save() {
    try {
      fs.writeFileSync(this.file, JSON.stringify({ events: this.events }));
    } catch (e) {
      if (this.log) this.log.warn('Timeline', `时间线落盘失败: ${e.message}`);
    }
  }

  // type: 'down' | 'up'
  record(type, status) {
    const ev = { t: Date.now(), type, status: status === undefined || status === null ? null : Number(status) };
    this.events.push(ev);
    if (this.events.length > MAX_EVENTS) this.events = this.events.slice(-MAX_EVENTS);
    // 顺手清掉 30 天前的事件，避免文件无限增长
    const cutoff = Date.now() - KEEP_DAYS * 86400000;
    if (this.events.length && this.events[0].t < cutoff) {
      this.events = this.events.filter((e) => e.t >= cutoff);
    }
    this.save();
    return ev;
  }

  stats(days = 7) {
    const now = Date.now();
    const downs = this.events.filter((e) => e.type === 'down');
    const ups = this.events.filter((e) => e.type === 'up');

    // 掉线间隔（相邻两次 down）
    const intervals = [];
    for (let i = 1; i < downs.length; i++) {
      const m = Math.round((downs[i].t - downs[i - 1].t) / 60000);
      if (m > 0) intervals.push(m);
    }
    const recentIntervals = intervals.slice(-30);

    // 每次掉线的恢复耗时：down 之后紧接着的 up
    const recovers = [];
    for (let i = 0; i < this.events.length; i++) {
      const e = this.events[i];
      if (e.type !== 'down') continue;
      const next = this.events.slice(i + 1).find((x) => x.type === 'up');
      if (next) recovers.push(Math.round((next.t - e.t) / 1000));
    }

    const todayKey = dayKey(now);
    const todayDown = downs.filter((e) => dayKey(e.t) === todayKey).length;

    const byDay = [];
    for (let i = days - 1; i >= 0; i--) {
      const t = now - i * 86400000;
      const key = dayKey(t);
      byDay.push({
        date: key,
        label: key.slice(5),
        count: downs.filter((e) => dayKey(e.t) === key).length,
      });
    }

    const recent = this.events.slice(-8).reverse().map((e) => ({
      t: e.t,
      type: e.type,
      status: e.status,
      time_text: fmtTime(e.t),
      ago_text: ago(e.t, now),
    }));

    return {
      today_down: todayDown,
      total_down: downs.length,
      last_down_at: downs.length ? downs[downs.length - 1].t : null,
      last_down_ago: downs.length ? ago(downs[downs.length - 1].t, now) : null,
      last_up_at: ups.length ? ups[ups.length - 1].t : null,
      last_up_ago: ups.length ? ago(ups[ups.length - 1].t, now) : null,
      intervals_min: recentIntervals,
      avg_interval_min: recentIntervals.length ? Math.round(recentIntervals.reduce((a, b) => a + b, 0) / recentIntervals.length) : null,
      min_interval_min: recentIntervals.length ? Math.min(...recentIntervals) : null,
      max_interval_min: recentIntervals.length ? Math.max(...recentIntervals) : null,
      avg_recover_sec: recovers.length ? Math.round(recovers.reduce((a, b) => a + b, 0) / recovers.length) : null,
      by_day: byDay,
      recent,
      events: this.events.slice(-60),
    };
  }
}

function dayKey(t) {
  const d = new Date(t);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
function fmtTime(t) {
  const d = new Date(t);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
function ago(t, now) {
  const s = Math.max(0, Math.floor((now - t) / 1000));
  if (s < 60) return `${s} 秒前`;
  if (s < 3600) return `${Math.floor(s / 60)} 分钟前`;
  if (s < 86400) return `${Math.floor(s / 3600)} 小时前`;
  return `${Math.floor(s / 86400)} 天前`;
}

module.exports = Timeline;
