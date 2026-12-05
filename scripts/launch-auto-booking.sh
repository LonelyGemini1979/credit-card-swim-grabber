#!/bin/zsh
# launch-auto-booking.sh — 启动 venue 自动预订流程（cron 用）
#
# 2026-09-19 修复：与 mastercard fastpath 同源问题——原 `nohup ... &` 只挡 SIGHUP，
# 挡不住 cron/terminal 结束时 SIGKILL 整个进程组。改用 fork+setsid 把 node 拉进
# 独立会话，彻底脱离 cron 进程组。
set -euo pipefail
cd /Users/jiake/workspace/venue
LOG_DIR="/Users/jiake/workspace/venue/logs"
mkdir -p "$LOG_DIR"
STAMP=$(date +%Y%m%d-%H%M%S)

/usr/bin/python3 - "$STAMP" <<'PYEOF'
import os, sys
stamp = sys.argv[1]
pid = os.fork()
if pid > 0:
    sys.exit(0)  # 父进程立即退出
os.setsid()  # 新会话，脱离进程组

logfd = os.open(f"logs/{stamp}-auto-start.out", os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o644)
devnull = os.open(os.devnull, os.O_RDONLY)
os.dup2(devnull, 0)
os.dup2(logfd, 1)
os.dup2(logfd, 2)
os.close(devnull)
os.close(logfd)

# 直接 exec node，跳过 auto-start-booking.sh 这一层（保持参数一致）
os.execvp("node", ["node", "src/login-bootstrap.js", "--prepare", "--keep-open",
                   "--run-booking", "--force-chromium", "--read-messages",
                   "--target-time=7:00"])
PYEOF

sleep 2
if pgrep -f 'login-bootstrap.js' >/dev/null 2>&1; then
  echo "venue 预订 agent 已后台启动（独立会话）"
else
  echo "venue 启动失败，见 logs/${STAMP}-auto-start.out" >&2
  exit 1
fi
