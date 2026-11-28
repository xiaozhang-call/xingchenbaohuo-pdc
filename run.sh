#!/usr/bin/env bash
# 手机本机后台启动 teleagent-dashboard（面板密码来自 data/config.json 的 pass_hash）
set -u
cd "$(dirname "$0")" || exit 1
mkdir -p data
PORT="${PORT:-8590}"
up() {
  node -e "fetch('http://127.0.0.1:${PORT}/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" 2>/dev/null
}
if up; then
  echo "已在运行: http://127.0.0.1:${PORT}"
  exit 0
fi
setsid nohup node server.js >> data/dashboard.out 2>&1 &
sleep 1
if up; then
  echo "已启动: http://127.0.0.1:${PORT}"
  echo "日志: 面板「活动日志」，或 $(pwd)/data/logs/ 下的 jsonl"
else
  echo "启动失败，最近日志："
  tail -n 20 data/logs/*.jsonl 2>/dev/null
  exit 1
fi
