#!/usr/bin/env python3
"""Extract 6-digit SMS verification code from macOS Messages app (chat.db).
Handles macOS 26+ where SMS body may be stored in attributedBody (binary plist) instead of text column.

Usage: python3 extract_sms_code.py <phone_suffix> [filter_text] <since_unix_ts>

Matching strategy (two-pass):
  Pass 1 (priority): messages matching phone tail + time window + filter_text + 6-digit code
  Pass 2 (fallback): messages matching phone tail + time window + 6-digit code (ignores filter_text)

This ensures we don't miss a code just because the SMS sender signature changed.
"""
import sqlite3
import os
import re
import sys

phone_suffix = sys.argv[1] if len(sys.argv) > 1 else ''
# filter_text is optional priority filter, not a hard gate.
# Backward compatible forms:
#   extract_sms_code.py <phone_suffix> <filter_text> <since_unix_ts>
#   extract_sms_code.py <phone_suffix> <since_unix_ts>
filter_text = ''
since_ts = 0
if len(sys.argv) > 3:
    filter_text = sys.argv[2]
    since_ts = int(sys.argv[3])
elif len(sys.argv) > 2:
    if re.fullmatch(r'\d+', sys.argv[2]):
        since_ts = int(sys.argv[2])
    else:
        filter_text = sys.argv[2]

db_path = os.environ.get('SMS_DB_PATH', '/Users/jiake/Library/Messages/chat.db')
conn = sqlite3.connect(f'file:{db_path}?mode=ro', uri=True)

# macOS 26+ masks destination_caller_id (e.g. +861****3030), so we match by last 4 digits
phone_tail = phone_suffix[-4:] if len(phone_suffix) >= 4 else phone_suffix

# Query messages matching phone suffix and time window, most recent first
rows = conn.execute(
    """SELECT m.text, m.attributedBody
       FROM message m JOIN handle h ON m.handle_id = h.ROWID
       WHERE m.destination_caller_id LIKE ?
       AND (m.date / 1000000000 + 978307200) > ?
       ORDER BY m.date DESC LIMIT 10""",
    (f'%{phone_tail}%', since_ts - 120)
).fetchall()
conn.close()


def extract_code_from_text(text):
    """Extract first 6-digit code from text. Returns code string or None."""
    if not text:
        return None
    codes = re.findall(r'(?<!\d)(\d{6})(?!\d)', text)
    return codes[0] if codes else None


def get_text_candidates(text_col, attr_body):
    """Build list of text candidates from DB columns."""
    candidates = []
    if text_col:
        candidates.append(text_col)
    if attr_body:
        if isinstance(attr_body, bytes):
            candidates.append(attr_body.decode('utf-8', errors='ignore'))
        elif isinstance(attr_body, str):
            candidates.append(attr_body)
    return candidates


# Pass 1: priority — match filter_text if provided
if filter_text:
    for text_col, attr_body in rows:
        for text in get_text_candidates(text_col, attr_body):
            if filter_text in text:
                code = extract_code_from_text(text)
                if code:
                    print(code)
                    sys.exit(0)

# Pass 2: fallback — any message with 6-digit code in same phone+time window
for text_col, attr_body in rows:
    for text in get_text_candidates(text_col, attr_body):
        code = extract_code_from_text(text)
        if code:
            print(code)
            sys.exit(0)

# No code found
print('')
