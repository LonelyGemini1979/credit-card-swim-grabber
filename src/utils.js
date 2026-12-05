const fs = require('fs');
const path = require('path');

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function normalizeText(text) {
  return String(text || '').replace(/\s+/g, ' ').trim();
}

function now() {
  return new Date();
}

function pad(n) {
  return String(n).padStart(2, '0');
}

function timestamp(date = now()) {
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function humanTime(date = now()) {
  const ms = String(date.getMilliseconds()).padStart(3, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${ms}+08:00`;
}

function createLogger(logFile) {
  ensureDir(path.dirname(logFile));
  return {
    log(message) {
      const line = `[${humanTime()}] ${message}`;
      console.log(line);
      fs.appendFileSync(logFile, `${line}\n`, 'utf8');
    },
  };
}

function formatChineseWeekday(date) {
  return ['日', '一', '二', '三', '四', '五', '六'][date.getDay()];
}

function formatTargetDateLabel(date) {
  return `星期${formatChineseWeekday(date)} ${pad(date.getMonth() + 1)}月${pad(date.getDate())}日`;
}

// 目标日期的紧凑 key（MM月DD日，补零），与时间选择器日期节点文本可对齐
function targetDateKey(date) {
  return `${pad(date.getMonth() + 1)}月${pad(date.getDate())}日`;
}

// 从时间选择器 dateDebug（pickDateAndTime 返回的 [{text, tag, visible}]）解析
// 每个可见日期的可约状态。页面日期节点文本形如（compact 无空格）：
//   "星期日09月13日已约满星期一09月14日可约..."（DIV/LI 长文本同样适用，全局扫描）
// 返回普通对象: { '09月13日': { label: '星期日09月13日', status: '已约满' } }
// status ∈ {'可约','已约满'}；无状态后缀或不可识别的日期被忽略。
function parseDateStatusFromDebug(dateDebug) {
  const result = {};
  if (!Array.isArray(dateDebug)) return result;
  const re = /(星期[日一二三四五六])(\d{1,2}月\d{1,2}日)(已约满|可约)/g;
  for (const entry of dateDebug) {
    const text = String((entry && entry.text) || '').replace(/\s+/g, '');
    if (!text) continue;
    let m;
    re.lastIndex = 0;
    while ((m = re.exec(text)) !== null) {
      const padded = m[2].replace(/(\d{1,2})月(\d{1,2})日/, (_, a, b) => `${pad(a)}月${pad(b)}日`);
      result[padded] = { label: `${m[1]}${padded}`, status: m[3] };
    }
  }
  return result;
}

// 把 parseDateStatusFromDebug 的结果格式化为单行日志，如：
//   "星期日09月13日=已约满 星期一09月14日=可约"
function formatDateStatusLine(statusMap) {
  return Object.keys(statusMap)
    .sort()
    .map(key => `${statusMap[key].label}=${statusMap[key].status}`)
    .join(' ');
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function readJsonFile(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (_) {
    return fallback;
  }
}

function writeJsonFile(file, value) {
  ensureDir(path.dirname(file));
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function getTargetBookingDate(date = now()) {
  const d = new Date(date.getTime());
  const weekday = d.getDay(); // 0 sun 1 mon 6 sat
  if (weekday === 1) {
    // 周一 → 本周五
    d.setDate(d.getDate() + 4);
    return d;
  }
  if (weekday === 6) {
    // 周六 → 下周一
    d.setDate(d.getDate() + 2);
    return d;
  }
  // 非周一/周六（测试模式）：选下一天
  d.setDate(d.getDate() + 1);
  return d;
}

function getFallbackBookingDate(date = now()) {
  const d = new Date(date.getTime());
  const weekday = d.getDay();
  if (weekday === 1) {
    // 周一 → 本周四
    d.setDate(d.getDate() + 3);
    return d;
  }
  if (weekday === 6) {
    // 周六 → 下周日（按最新业务规则）
    d.setDate(d.getDate() + 1);
    return d;
  }
  // 非周一/周六（测试模式）：选下一天
  d.setDate(d.getDate() + 1);
  return d;
}

module.exports = {
  ensureDir,
  normalizeText,
  timestamp,
  humanTime,
  createLogger,
  getTargetBookingDate,
  getFallbackBookingDate,
  formatTargetDateLabel,
  targetDateKey,
  parseDateStatusFromDebug,
  formatDateStatusLine,
  sleep,
  readJsonFile,
  writeJsonFile,
};
