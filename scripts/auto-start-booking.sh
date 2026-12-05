#!/bin/zsh
set -euo pipefail
cd /Users/jiake/workspace/venue
node src/login-bootstrap.js --prepare --keep-open --run-booking --force-chromium --read-messages --target-time=7:00 "$@"
