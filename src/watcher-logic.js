const fs = require('fs');
const path = require('path');

const ACTIVE_LOG_PATTERNS = [
  '已进入同会话等待验证码模式',
  '已从文件读取验证码',
  'phoneLogin 结果',
  'phoneLogin ok=',
  '进入验卡阶段',
  '等待到 09:15:00',
  '开始 Booking 主流程',
  '登录完成，准备继续 booking',
  '同会话续跑完成',
];

const TERMINAL_SUCCESS_PATTERNS = [
  '预定成功',
  'booking_runner_finished',
  'booking_done',
];

const TERMINAL_FAILURE_PATTERNS = [
  'booking_all_failed',
  '所有酒店预定均失败',
  '业务结果:',
  '浏览器已关闭',
  'Booking 主流程结束',
];

const WAITING_SMS_PATTERNS = [
  '请输入验证码',
  '等待短信验证码',
  '请把 6 位验证码写入',
  'login_sms_pending',
];

const INTERMEDIATE_PHASES = new Set([
  'login_error',
  'login_sms_pending',
  'grab_waiting_sms',
  'waiting_sms',
  'resuming',
  'login_resume_running',
  'login_done',
  'booking_running',
  'booking_fallback',
]);

function readJson(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return {};
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (_) {
    return {};
  }
}

function readText(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return '';
  return fs.readFileSync(filePath, 'utf8');
}

function latestLogFile(logDir, preferredGlob = /login-bootstrap.*\.(log|out)$/) {
  if (!fs.existsSync(logDir)) return null;
  const candidates = fs.readdirSync(logDir)
    .filter(name => preferredGlob.test(name) || /\.(log|out)$/.test(name))
    .map(name => path.join(logDir, name))
    .filter(file => fs.statSync(file).isFile())
    .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
  return candidates[0] || null;
}

function lastIndexOfAny(text, patterns) {
  let best = -1;
  let pattern = null;
  for (const p of patterns) {
    const idx = text.lastIndexOf(p);
    if (idx > best) {
      best = idx;
      pattern = p;
    }
  }
  return { index: best, pattern };
}

function classifyLog(text) {
  const active = lastIndexOfAny(text, ACTIVE_LOG_PATTERNS);
  const success = lastIndexOfAny(text, TERMINAL_SUCCESS_PATTERNS);
  const failure = lastIndexOfAny(text, TERMINAL_FAILURE_PATTERNS);
  const waitingSms = lastIndexOfAny(text, WAITING_SMS_PATTERNS);
  const terminal = success.index >= 0 || failure.index >= 0;
  const terminalKind = success.index > failure.index ? 'success' : (failure.index >= 0 ? 'failure' : null);
  let terminalPattern = terminalKind === 'success' ? success.pattern : failure.pattern;
  // A browser close after an explicit booking failure is just cleanup; keep the business outcome as reason.
  if (terminalKind === 'failure') {
    if (text.includes('booking_all_failed')) terminalPattern = 'booking_all_failed';
    else if (text.includes('所有酒店预定均失败')) terminalPattern = '所有酒店预定均失败';
  }

  return {
    hasActiveMarker: active.index >= 0,
    activeMarker: active.pattern,
    hasWaitingSmsMarker: waitingSms.index >= 0,
    waitingSmsMarker: waitingSms.pattern,
    hasTerminalMarker: terminal,
    terminalKind,
    terminalMarker: terminalPattern,
    activeAfterTerminal: active.index > Math.max(success.index, failure.index),
    terminalAfterActive: Math.max(success.index, failure.index) > active.index,
  };
}

function terminalFromState(state) {
  const phase = String(state.phase || '');
  const status = String(state.status || '');
  if (phase === 'booking_all_failed') return { kind: 'failure', reason: 'booking_all_failed' };
  if (phase === 'booking_runner_finished' || phase === 'booking_business_result') return { kind: 'success', reason: phase };
  if (status === 'completed' || phase === 'completed' || phase === 'booking_done') return { kind: 'success', reason: phase || status };
  if ((status === 'error' || phase.endsWith('_error')) && !INTERMEDIATE_PHASES.has(phase)) {
    return { kind: 'failure', reason: phase || status };
  }
  return null;
}

function classifyWatcherState({ state = {}, logText = '', now = new Date() } = {}) {
  const phase = String(state.phase || '');
  const status = String(state.status || '');
  const log = classifyLog(logText);
  const stateTerminal = terminalFromState(state);

  if (log.hasTerminalMarker && log.terminalAfterActive) {
    if (log.terminalKind === 'failure') {
      return { action: 'terminal_failure', reason: log.terminalMarker, phase, status, log };
    }
    return { action: 'terminal_success', reason: log.terminalMarker, phase, status, log };
  }

  if (log.hasActiveMarker && !log.terminalAfterActive) {
    return { action: 'continue_monitoring', reason: `live_log:${log.activeMarker}`, phase, status, log };
  }

  if (status === 'waiting_sms' || phase === 'login_sms_pending' || log.hasWaitingSmsMarker) {
    return { action: 'waiting_sms', reason: log.waitingSmsMarker || phase || status, phase, status, log };
  }

  if (stateTerminal) {
    return { action: stateTerminal.kind === 'success' ? 'terminal_success' : 'terminal_failure', reason: stateTerminal.reason, phase, status, log };
  }

  if (INTERMEDIATE_PHASES.has(phase) || ['resuming', 'running', 'ready_for_booking'].includes(status)) {
    return { action: 'continue_monitoring', reason: `intermediate_state:${phase || status}`, phase, status, log };
  }

  return { action: 'continue_monitoring', reason: 'insufficient_evidence', phase, status, log };
}

module.exports = {
  ACTIVE_LOG_PATTERNS,
  TERMINAL_SUCCESS_PATTERNS,
  TERMINAL_FAILURE_PATTERNS,
  WAITING_SMS_PATTERNS,
  readJson,
  readText,
  latestLogFile,
  classifyLog,
  classifyWatcherState,
};
