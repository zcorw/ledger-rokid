// Pure calendar & date picker model for editing receipt dates via head pointer.
export const MIN_YEAR = 2000;
export const MAX_YEAR = 2099;
const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
const pad2 = n => String(n).padStart(2, '0');

export function daysInMonth(year, month) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

export function formatIsoDate({ year, month, day }) {
  return `${String(year).padStart(4, '0')}-${pad2(month)}-${pad2(day)}`;
}

export function weekdayLabel({ year, month, day }) {
  return WEEKDAYS[new Date(Date.UTC(year, month - 1, day)).getUTCDay()];
}

export function todayParts(now = new Date()) {
  const date = now instanceof Date ? now : new Date(now);
  const year = Math.min(MAX_YEAR, Math.max(MIN_YEAR, date.getFullYear()));
  const month = date.getMonth() + 1;
  const day = Math.min(daysInMonth(year, month), date.getDate());
  return { year, month, day };
}

export function offsetDateParts(parts, deltaDays) {
  const utc = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + deltaDays));
  const year = Math.min(MAX_YEAR, Math.max(MIN_YEAR, utc.getUTCFullYear()));
  const month = utc.getUTCMonth() + 1;
  const day = Math.min(daysInMonth(year, month), utc.getUTCDate());
  return { year, month, day };
}

export function parseDateParts(iso, fallbackNow = new Date()) {
  if (typeof iso === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(iso)) {
    const [y, m, d] = iso.split('-').map(Number);
    if (y >= MIN_YEAR && y <= MAX_YEAR && m >= 1 && m <= 12 && d >= 1 && d <= daysInMonth(y, m)) {
      return { year: y, month: m, day: d };
    }
  }
  return todayParts(fallbackNow);
}

export function stepDateField(parts, unit, delta) {
  let { year, month, day } = parts;
  if (unit === 'year') {
    year = Math.min(MAX_YEAR, Math.max(MIN_YEAR, year + delta));
    day = Math.min(day, daysInMonth(year, month));
  } else if (unit === 'month') {
    month = ((month - 1 + delta) % 12 + 12) % 12 + 1;
    day = Math.min(day, daysInMonth(year, month));
  } else if (unit === 'day') {
    const maxDay = daysInMonth(year, month);
    day = ((day - 1 + delta) % maxDay + maxDay) % maxDay + 1;
  }
  return { year, month, day };
}

const GRID_COLS = [2, 26.5, 51, 75.5];

export function buildMonthGrid(selectedMonth) {
  const tops = [16, 37, 58];
  const items = [];
  for (let m = 1; m <= 12; m++) {
    const r = Math.floor((m - 1) / 4), c = (m - 1) % 4;
    items.push({
      id: 'date-m-' + m,
      value: m,
      label: m + '月',
      selected: m === selectedMonth,
      left: GRID_COLS[c],
      top: tops[r],
      width: 22.5,
      height: 19,
    });
  }
  return items;
}

export function buildDayGrid(year, month, selectedDay, page = 0) {
  const maxDay = daysInMonth(year, month);
  const safePage = page === 1 && maxDay > 16 ? 1 : 0;
  const start = safePage === 0 ? 1 : 17;
  const end = safePage === 0 ? Math.min(16, maxDay) : maxDay;
  const tops = [15, 31, 47, 63];
  const items = [];
  for (let d = start; d <= end; d++) {
    const idx = d - start;
    const r = Math.floor(idx / 4), c = idx % 4;
    items.push({
      id: 'date-d-' + d,
      value: d,
      label: String(d),
      selected: d === selectedDay,
      left: GRID_COLS[c],
      top: tops[r],
      width: 22.5,
      height: 14,
    });
  }
  return {
    page: safePage,
    hasSecondPage: maxDay > 16,
    rangeLabel: `${start}-${end}日`,
    toggleLabel: safePage === 0 ? `17-${maxDay}日` : '1-16日',
    items,
  };
}
