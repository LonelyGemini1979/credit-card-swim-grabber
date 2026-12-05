#!/bin/zsh
set -euo pipefail
cd /Users/jiake/workspace/venue
CODE="${1:-}"
if [[ ! "$CODE" =~ ^[0-9]{6}$ ]]; then
  echo "usage: ./scripts/send-sms-code.sh 123456" >&2
  exit 1
fi
printf "%s\n" "$CODE" > state/sms-code-input.txt
echo "sms code written"
