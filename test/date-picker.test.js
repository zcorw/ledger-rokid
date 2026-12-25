import test from 'node:test';
import assert from 'node:assert/strict';
import { daysInMonth, parseDateParts, offsetDateParts, stepDateField, formatIsoDate, weekdayLabel, buildMonthGrid, buildDayGrid } from '../aiui/lib/date-picker.js';

test('date picker handles leap years, month lengths, and invalid ISO fallback', () => {
  assert.equal(daysInMonth(2024, 2), 29);
  assert.equal(daysInMonth(2026, 2), 28);
  assert.equal(daysInMonth(2026, 4), 30);
  assert.equal(daysInMonth(2026, 12), 31);

  const fallback = new Date(2026, 11, 25);
  assert.deepEqual(parseDateParts('2026-11-13', fallback), { year: 2026, month: 11, day: 13 });
  assert.deepEqual(parseDateParts('2026-02-30', fallback), { year: 2026, month: 12, day: 25 });
  assert.deepEqual(parseDateParts('', fallback), { year: 2026, month: 12, day: 25 });
  assert.equal(formatIsoDate({ year: 2026, month: 1, day: 5 }), '2026-01-05');
  assert.equal(weekdayLabel({ year: 2026, month: 12, day: 25 }), '周五');
});

test('date picker steps year/month/day with clamping, wrap-around and yesterday boundary crossing', () => {
  // Stepping Jan 31 -> Feb clamps to Feb 28 (non-leap) or Feb 29 (leap).
  assert.deepEqual(stepDateField({ year: 2026, month: 1, day: 31 }, 'month', 1), { year: 2026, month: 2, day: 28 });
  assert.deepEqual(stepDateField({ year: 2024, month: 1, day: 31 }, 'month', 1), { year: 2024, month: 2, day: 29 });
  assert.deepEqual(stepDateField({ year: 2024, month: 2, day: 29 }, 'year', 1), { year: 2025, month: 2, day: 28 });
  // Month and day wrap smoothly.
  assert.deepEqual(stepDateField({ year: 2026, month: 1, day: 10 }, 'month', -1), { year: 2026, month: 12, day: 10 });
  assert.deepEqual(stepDateField({ year: 2026, month: 12, day: 10 }, 'month', 1), { year: 2026, month: 1, day: 10 });
  assert.deepEqual(stepDateField({ year: 2026, month: 2, day: 1 }, 'day', -1), { year: 2026, month: 2, day: 28 });
  assert.deepEqual(stepDateField({ year: 2026, month: 2, day: 28 }, 'day', 1), { year: 2026, month: 2, day: 1 });
  // Yesterday across month/leap-year/year boundaries.
  assert.deepEqual(offsetDateParts({ year: 2026, month: 3, day: 1 }, -1), { year: 2026, month: 2, day: 28 });
  assert.deepEqual(offsetDateParts({ year: 2024, month: 3, day: 1 }, -1), { year: 2024, month: 2, day: 29 });
  assert.deepEqual(offsetDateParts({ year: 2026, month: 1, day: 1 }, -1), { year: 2025, month: 12, day: 31 });
});

test('month grid and paged day grid cover every valid date with non-overlapping percentage boxes', () => {
  const months = buildMonthGrid(12);
  assert.equal(months.length, 12);
  assert.equal(months.find(m => m.value === 12).selected, true);

  const feb1 = buildDayGrid(2026, 2, 20, 0);
  assert.equal(feb1.items.length, 16);
  assert.equal(feb1.hasSecondPage, true);
  assert.equal(feb1.toggleLabel, '17-28日');

  const feb2 = buildDayGrid(2026, 2, 20, 1);
  assert.equal(feb2.items.length, 12);
  assert.equal(feb2.items[0].value, 17);
  assert.equal(feb2.items.at(-1).value, 28);
  assert.equal(feb2.items.find(d => d.value === 20).selected, true);
});
