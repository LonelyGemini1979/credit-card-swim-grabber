const { NINE_AM_BUFFER_MS, RELEASE_TIME } = require('../config');
const { sleep } = require('../utils');

// 放号时刻统一从 config.RELEASE_TIME 读取（2026-09-07 起为 09:15）
// 保留 waitUntilNineAM 旧名以兼容既有引用，内部按 RELEASE_TIME 守时
async function waitUntilNineAM(logger, { bufferMs = NINE_AM_BUFFER_MS } = {}) {
  const { hour, minute } = RELEASE_TIME;
  const now = new Date();
  const target = new Date(now);
  target.setHours(hour, minute, 0, bufferMs);
  const label = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00.${String(bufferMs).padStart(3, '0')}`;
  if (now >= target) {
    if (logger) logger.log(`当前已过 ${label},立即继续。`);
    return;
  }
  const remainSec = Math.round((target.getTime() - now.getTime()) / 1000);
  if (logger) logger.log(`等待到 ${label},再执行关键点击（还有 ${remainSec} 秒）。`);
  while (Date.now() < target.getTime()) {
    const remain = target.getTime() - Date.now();
    await sleep(remain > 1000 ? Math.min(30000, Math.max(200, remain - 1000)) : 30);
  }
  if (logger) logger.log(`🎯 ${label} 到了。`);
}

module.exports = { waitUntilNineAM };
