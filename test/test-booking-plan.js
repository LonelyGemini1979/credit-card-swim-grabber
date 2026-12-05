'use strict';

const assert = require('assert');
const { buildBookingPlan, summarizeRemainingDateStatuses } = require('../src/core/booking-plan');

function localDate(value) {
  return new Date(`${value}T00:00:00+08:00`);
}

function isoDate(date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function compact(plan) {
  return plan.attempts.map(item => [item.hotelKey, isoDate(item.targetDate)]);
}

const saturday = buildBookingPlan({ baseDate: localDate('2026-10-17') });
assert.deepStrictEqual(compact(saturday), [
  ['shangriLa', '2026-10-19'],
  ['shangriLa', '2026-10-20'],
  ['shangriLa', '2026-10-18'],
  ['intercontinentalExpo', '2026-10-19'],
  ['intercontinentalExpo', '2026-10-20'],
  ['regent', '2026-10-20'],
]);
assert.strictEqual(saturday.targetTime, '7:00');

const monday = buildBookingPlan({ baseDate: localDate('2026-10-19') });
assert.deepStrictEqual(compact(monday), [
  ['shangriLa', '2026-10-23'],
  ['shangriLa', '2026-10-22'],
  ['shangriLa', '2026-10-21'],
  ['shangriLa', '2026-10-20'],
  ['intercontinentalExpo', '2026-10-23'],
  ['regent', '2026-10-22'],
  ['regent', '2026-10-21'],
]);

assert.deepStrictEqual(compact(buildBookingPlan({ baseDate: localDate('2026-01-31') })), [
  ['shangriLa', '2026-02-02'],
  ['shangriLa', '2026-02-03'],
  ['shangriLa', '2026-02-01'],
  ['intercontinentalExpo', '2026-02-02'],
  ['intercontinentalExpo', '2026-02-03'],
  ['regent', '2026-02-03'],
]);
assert.deepStrictEqual(compact(buildBookingPlan({ baseDate: localDate('2026-12-28') })), [
  ['shangriLa', '2027-01-01'],
  ['shangriLa', '2026-12-31'],
  ['shangriLa', '2026-12-30'],
  ['shangriLa', '2026-12-29'],
  ['intercontinentalExpo', '2027-01-01'],
  ['regent', '2026-12-31'],
  ['regent', '2026-12-30'],
]);

const explicit = localDate('2027-01-02');
const override = buildBookingPlan({ baseDate: localDate('2026-10-17'), targetDate: explicit, targetTime: '8:00' });
assert.strictEqual(override.attempts.length, 1);
assert.strictEqual(override.attempts[0].hotelKey, 'shangriLa');
assert.strictEqual(override.attempts[0].targetDate, explicit);
assert.strictEqual(override.targetTime, '8:00');

const ordinary = buildBookingPlan({
  baseDate: localDate('2026-10-20'),
  getDefaultTargetDate: () => localDate('2026-10-25'),
  getDefaultFallbackDate: () => localDate('2026-10-24'),
});
assert.deepStrictEqual(compact(ordinary), [
  ['shangriLa', '2026-10-25'],
  ['regent', '2026-10-24'],
]);

const key = date => `${String(date.getMonth() + 1).padStart(2, '0')}月${String(date.getDate()).padStart(2, '0')}日`;
const expoTargets = ['2026-10-18', '2026-10-19', '2026-10-20'].map(localDate);
const partial = summarizeRemainingDateStatuses(expoTargets, {
  '10月18日': { label: '星期日10月18日', status: '已约满' },
}, key);
assert.strictEqual(partial.allFull, false);
assert.deepStrictEqual(partial.unknownKeys, ['10月19日', '10月20日']);

const mixed = summarizeRemainingDateStatuses(expoTargets, {
  '10月18日': { label: '星期日10月18日', status: '已约满' },
  '10月19日': { label: '星期一10月19日', status: '可约' },
  '10月20日': { label: '星期二10月20日', status: '可约' },
}, key);
assert.strictEqual(mixed.allFull, false);

const allFull = summarizeRemainingDateStatuses(expoTargets, {
  '10月18日': { label: '星期日10月18日', status: '已约满' },
  '10月19日': { label: '星期一10月19日', status: '已约满' },
  '10月20日': { label: '星期二10月20日', status: '已约满' },
}, key);
assert.strictEqual(allFull.allFull, true);

console.log('booking-plan: all assertions passed');
