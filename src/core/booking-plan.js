'use strict';

const DEFAULT_TARGET_TIME = '7:00';

function addDays(baseDate, days) {
  const date = new Date(baseDate.getTime());
  date.setDate(date.getDate() + days);
  return date;
}

function buildBookingPlan({ baseDate = new Date(), targetDate = null, targetTime = '', getDefaultTargetDate, getDefaultFallbackDate } = {}) {
  const resolvedTargetTime = targetTime || DEFAULT_TARGET_TIME;
  if (targetDate) {
    return {
      targetTime: resolvedTargetTime,
      attempts: [{ hotelKey: 'shangriLa', targetDate }],
    };
  }

  const weekday = baseDate.getDay();
  let specs;
  if (weekday === 6) {
    // 2026-12-05 官方规则：周六 09:15 开放本周日(D+1)/下周一(D+2)/下周二(D+3)；
    // 实测 D+3 在 09:16:10 仍有存活名额（HotelB），故每家酒店补全 D+3
    specs = [
      ['shangriLa', 2],
      ['shangriLa', 3],
      ['shangriLa', 1],
      ['intercontinentalExpo', 2],
      ['intercontinentalExpo', 3],
      ['regent', 3],
    ];
  } else if (weekday === 1) {
    specs = [
      ['shangriLa', 4],
      ['shangriLa', 3],
      ['shangriLa', 2],
      ['shangriLa', 1],
      ['intercontinentalExpo', 4],
      ['regent', 3],
      ['regent', 2],
    ];
  } else {
    if (typeof getDefaultTargetDate !== 'function' || typeof getDefaultFallbackDate !== 'function') {
      throw new TypeError('非周六/周一计划需要默认日期计算函数');
    }
    return {
      targetTime: resolvedTargetTime,
      attempts: [
        { hotelKey: 'shangriLa', targetDate: getDefaultTargetDate(baseDate) },
        { hotelKey: 'regent', targetDate: getDefaultFallbackDate(baseDate) },
      ],
    };
  }

  return {
    targetTime: resolvedTargetTime,
    attempts: specs.map(([hotelKey, offset]) => ({ hotelKey, targetDate: addDays(baseDate, offset) })),
  };
}

function summarizeRemainingDateStatuses(targetDates, statusMap, targetDateKey) {
  const targetKeys = [...new Set(targetDates.map(targetDateKey))];
  const entries = targetKeys.map(key => ({ key, info: statusMap[key] || null }));
  const knownEntries = entries.filter(entry => entry.info);
  const fullEntries = knownEntries.filter(entry => entry.info.status === '已约满');
  const availableEntries = knownEntries.filter(entry => entry.info.status !== '已约满');
  const unknownKeys = entries.filter(entry => !entry.info).map(entry => entry.key);

  return {
    totalCount: targetKeys.length,
    knownCount: knownEntries.length,
    fullDates: fullEntries.map(entry => entry.info.label),
    availableDates: availableEntries.map(entry => entry.info.label),
    unknownKeys,
    allFull: targetKeys.length > 0 && unknownKeys.length === 0 && fullEntries.length === targetKeys.length,
  };
}

module.exports = {
  DEFAULT_TARGET_TIME,
  buildBookingPlan,
  summarizeRemainingDateStatuses,
};
