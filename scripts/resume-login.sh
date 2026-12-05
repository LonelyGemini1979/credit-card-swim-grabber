#!/bin/zsh
set -euo pipefail
cd /Users/jiake/workspace/venue
node src/login-bootstrap.js --resume "$@"
