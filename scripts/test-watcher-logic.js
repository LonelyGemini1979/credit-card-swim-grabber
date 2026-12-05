#!/usr/bin/env node
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { classifyWatcherState } = require('../src/watcher-logic');

const realLogPath = '/Users/jiake/workspace/venue/logs/20260615-085553-login-bootstrap.log';
const realLog = fs.readFileSync(realLogPath, 'utf8');

function linesThrough(marker) {
  const idx = realLog.indexOf(marker);
  assert(idx >= 0, `marker missing: ${marker}`);
  return realLog.slice(0, idx + marker.length);
}

function testLoginErrorDoesNotWinOverLiveLog() {
  const state = { status: 'error', phase: 'login_error', error: '登录失败' };
  const logText = linesThrough('已进入同会话等待验证码模式');
  const result = classifyWatcherState({ state, logText });
  assert.strictEqual(result.action, 'continue_monitoring');
  assert.match(result.reason, /live_log/);
}

function testResumingAndBookingActive() {
  const state = { status: 'resuming', phase: 'login_resume_running' };
  const logText = linesThrough('开始 Booking 主流程');
  const result = classifyWatcherState({ state, logText });
  assert.strictEqual(result.action, 'continue_monitoring');
  assert.match(result.reason, /开始 Booking 主流程/);
}

function testFinalBookingAllFailed() {
  const state = { status: 'booking_done', phase: 'booking_all_failed' };
  const result = classifyWatcherState({ state, logText: realLog });
  assert.strictEqual(result.action, 'terminal_failure');
  assert.match(result.reason, /所有酒店预定均失败|Booking 主流程结束|浏览器已关闭/);
}

function testWaitingSmsIsNotTerminal() {
  const state = { status: 'waiting_sms', phase: 'login_sms_pending', promptUser: '请输入验证码' };
  const logText = linesThrough('等待短信验证码阶段');
  const result = classifyWatcherState({ state, logText });
  assert.strictEqual(result.action, 'waiting_sms');
}

testLoginErrorDoesNotWinOverLiveLog();
testResumingAndBookingActive();
testFinalBookingAllFailed();
testWaitingSmsIsNotTerminal();
console.log('watcher logic tests passed');
