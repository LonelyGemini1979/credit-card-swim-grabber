const fs = require('fs');
const { SMS_CODE_FILE, PHONE_NUMBER } = require('../config');
const { sleep } = require('../utils');

function readSmsCodeFromFile(filePath = SMS_CODE_FILE) {
  try {
    const content = fs.readFileSync(filePath, 'utf8').trim();
    if (!content) return '';
    const lines = content.split('\n').map(v => v.trim()).filter(Boolean);
    const code = lines.find(v => /^\d{6}$/.test(v));
    if (!code) return '';
    const remaining = lines.filter(v => v !== code);
    fs.writeFileSync(filePath, remaining.length ? `${remaining.join('\n')}\n` : '', 'utf8');
    return code;
  } catch {
    return '';
  }
}

async function waitForSmsCode(logger, { timeoutMs = 600000, filePath = SMS_CODE_FILE, sessionChecker, message } = {}) {
  const started = Date.now();
  if (message) {
    logger.log(message);
  } else {
    logger.log(`等待验证码，请写入: ${filePath}`);
  }
  while (Date.now() - started < timeoutMs) {
    if (sessionChecker && !sessionChecker()) {
      throw new Error('waiting-session-closed');
    }
    const code = readSmsCodeFromFile(filePath);
    if (code) {
      logger.log(`已读取验证码 (${code.length} 位)`);
      return code;
    }
    await sleep(1000);
  }
  throw new Error(`等待验证码超时 (${Math.round(timeoutMs / 1000)}s)`);
}

module.exports = { readSmsCodeFromFile, waitForSmsCode, waitSmsFromMessages };

// 从 Message App 数据库读验证码，按手机号尾号 + 时间窗口匹配，不强依赖短信签名
// filterText: 可选优先级过滤（传给 Python 脚本做 Pass 1 匹配），不匹配不会丢弃候选验证码
async function waitSmsFromMessages(phone, logger, { timeoutMs = 600000, sessionChecker, filterText } = {}) {
  const requestTime = Math.floor(Date.now() / 1000);
  const started = Date.now();
  const phoneSuffix = phone.slice(-8);
  const seenCodes = new Set();
  // filterText 去掉 SQL LIKE 通配符后作为优先级关键字传给脚本；为空时脚本走纯 fallback
  const filterKeyword = filterText ? filterText.replace(/%/g, '').replace(/_/g, '') : '';
  const scriptPath = '/Users/jiake/workspace/venue/scripts/extract_sms_code.py';
  logger.log(`等待验证码（从 Message App 自动读取，手机号尾号 ${phoneSuffix.slice(-4)}）`);

  while (Date.now() - started < timeoutMs) {
    if (sessionChecker && !sessionChecker()) {
      throw new Error('waiting-session-closed');
    }
    try {
      const { execFileSync, execSync } = require('child_process');
      const { existsSync } = require('fs');
      if (existsSync(scriptPath)) {
        // Python script handles two-pass: filter_text priority + phone+time fallback
        // Args: <phone_suffix> [filter_text] <since_unix_ts>
        const args = [scriptPath, phoneSuffix];
        if (filterKeyword) args.push(filterKeyword);
        // extract_sms_code.py intentionally allows since_ts-120s for delayed watcher jobs.
        // In this live same-session path we start watching before requesting/receiving SMS,
        // so pass requestTime+120 to make the effective lower bound exactly requestTime;
        // otherwise a previous run's still-valid-looking code can be picked up immediately.
        args.push(String(requestTime + 120));
        const result = execFileSync('python3', args, { encoding: 'utf8', timeout: 5000 }).trim();
        if (result && /^\d{6}$/.test(result) && !seenCodes.has(result)) {
          seenCodes.add(result);
          logger.log(`从 Message App 读取到验证码（${result.length} 位）`);
          return result;
        }
      } else {
        // Fallback: use sqlite3 directly — phone tail + time window, no filter gate
        const phoneTail = phoneSuffix.slice(-4);
        const query = `SELECT text FROM message WHERE destination_caller_id LIKE '%${phoneTail}%' AND (date/1000000000 + 978307200) > ${requestTime - 120} ORDER BY date DESC LIMIT 5;`;
        const result = execSync(`sqlite3 ~/Library/Messages/chat.db "${query.replace(/"/g, '\\"')}"`, { encoding: 'utf8', timeout: 5000 });
        if (result && result.trim()) {
          const match = result.match(/(?<!\d)(\d{6})(?!\d)/);
          if (match && !seenCodes.has(match[1])) {
            seenCodes.add(match[1]);
            logger.log(`从 Message App 读取到验证码（${match[1].length} 位）`);
            return match[1];
          }
        }
      }
    } catch (e) {
      // DB 可能正在被其他进程读，重试即可
    }

    // Also check the SMS code file as fallback (allows manual override even in --read-messages mode)
    const fileCode = readSmsCodeFromFile();
    if (fileCode) {
      logger.log(`从文件读取到验证码（fallback，${fileCode.length} 位）`);
      return fileCode;
    }

    await sleep(2000);
  }
  throw new Error(`等待验证码超时（Message App）`);
}
