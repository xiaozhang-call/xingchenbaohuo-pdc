#!/usr/bin/env bash
# 停止本机后台实例
set -u
cd "$(dirname "$0")" || exit 1
if pkill -f "node server.js" 2>/dev/null; then
  echo "已停止"
else
  echo "没有在运行"
fi
