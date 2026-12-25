// Shared head-pointer target geometry and motion-arming dwell gate for result review views.
export const DWELL_MS = 1000;
export const MOTION_ARM_PX = 16;
export const DEFAULT_STAGE = Object.freeze({ width: 480, height: 352 });

export const SUMMARY_TARGETS = Object.freeze([
  Object.freeze({ id: 'field-merchant', field: 'merchant', left: 2, top: 11, width: 96, height: 16 }),
  Object.freeze({ id: 'field-amount', field: 'amount', left: 2, top: 29, width: 55, height: 16 }),
  Object.freeze({ id: 'field-category', field: 'category', left: 59, top: 29, width: 39, height: 16 }),
  Object.freeze({ id: 'field-expenseDate', field: 'expenseDate', left: 2, top: 47, width: 55, height: 16 }),
  Object.freeze({ id: 'field-currencyCode', field: 'currencyCode', left: 59, top: 47, width: 39, height: 16 }),
  Object.freeze({ id: 'field-account', field: 'account', left: 2, top: 65, width: 49, height: 16 }),
  Object.freeze({ id: 'field-note', field: 'note', left: 53, top: 65, width: 45, height: 16 }),
  Object.freeze({ id: 'action-confirm', action: 'confirm', left: 2, top: 83, width: 47, height: 15 }),
  Object.freeze({ id: 'action-discard', action: 'discard', left: 51, top: 83, width: 47, height: 15 }),
]);

export const DATE_MAIN_TARGETS = Object.freeze([
  Object.freeze({ id: 'date-today', left: 58, top: 2, width: 19, height: 15 }),
  Object.freeze({ id: 'date-yesterday', left: 79, top: 2, width: 19, height: 15 }),
  Object.freeze({ id: 'date-y-inc', left: 2, top: 20, width: 30, height: 18 }),
  Object.freeze({ id: 'date-m-inc', left: 35, top: 20, width: 30, height: 18 }),
  Object.freeze({ id: 'date-d-inc', left: 68, top: 20, width: 30, height: 18 }),
  Object.freeze({ id: 'date-pick-month', left: 35, top: 40, width: 30, height: 18 }),
  Object.freeze({ id: 'date-pick-day', left: 68, top: 40, width: 30, height: 18 }),
  Object.freeze({ id: 'date-y-dec', left: 2, top: 60, width: 30, height: 18 }),
  Object.freeze({ id: 'date-m-dec', left: 35, top: 60, width: 30, height: 18 }),
  Object.freeze({ id: 'date-d-dec', left: 68, top: 60, width: 30, height: 18 }),
  Object.freeze({ id: 'date-ok', left: 2, top: 81, width: 47, height: 17 }),
  Object.freeze({ id: 'date-cancel', left: 51, top: 81, width: 47, height: 17 }),
]);

export const DATE_MONTH_BACK = Object.freeze({ id: 'date-sub-back', left: 26, top: 81, width: 48, height: 17 });
export const DATE_DAY_FOOTER = Object.freeze([
  Object.freeze({ id: 'date-day-page', left: 2, top: 81, width: 47, height: 17 }),
  Object.freeze({ id: 'date-sub-back', left: 51, top: 81, width: 47, height: 17 }),
]);

export function buildVoiceTargets(listening) {
  if (listening) {
    return [
      { id: 'voice-stop', left: 2, top: 81, width: 47, height: 17 },
      { id: 'voice-cancel', left: 51, top: 81, width: 47, height: 17 },
    ];
  }
  return [{ id: 'voice-cancel', left: 26, top: 81, width: 48, height: 17 }];
}

const CHOICE_COLS = [2, 26.5, 51, 75.5];
const CHOICE_ROWS = [18, 49];
const CHOICE_PAGE_SIZE = 8;

export function buildChoicePage(items = [], selectedValue = '', page = 0, { allowClear = false, failed = false } = {}) {
  const list = Array.isArray(items) ? items : [];
  const totalPages = Math.max(1, Math.ceil(list.length / CHOICE_PAGE_SIZE));
  const safePage = Math.max(0, Math.min(totalPages - 1, page));
  const slice = list.slice(safePage * CHOICE_PAGE_SIZE, (safePage + 1) * CHOICE_PAGE_SIZE);
  const cards = slice.map((item, idx) => {
    const r = Math.floor(idx / 4), c = idx % 4;
    return {
      id: 'choice-' + idx,
      value: item.value,
      label: item.label,
      selected: item.value === selectedValue,
      left: CHOICE_COLS[c],
      top: CHOICE_ROWS[r],
      width: 22.5,
      height: 28,
    };
  });
  const footerDefs = [];
  if (failed) footerDefs.push({ id: 'choice-retry', label: '重试', kind: 'primary' });
  if (totalPages > 1 && safePage > 0) footerDefs.push({ id: 'choice-prev', label: '上一页', kind: 'util' });
  if (totalPages > 1 && safePage < totalPages - 1) footerDefs.push({ id: 'choice-next', label: '下一页', kind: 'util' });
  if (allowClear && !failed) footerDefs.push({ id: 'choice-clear', label: '清空', kind: 'util' });
  footerDefs.push({ id: 'choice-cancel', label: '返回', kind: 'danger' });

  const gap = 2;
  const totalGap = gap * (footerDefs.length - 1);
  const itemWidth = Number(((96 - totalGap) / footerDefs.length).toFixed(2));
  const footer = footerDefs.map((btn, i) => ({
    ...btn,
    left: Number((2 + i * (itemWidth + gap)).toFixed(2)),
    top: 81,
    width: itemWidth,
    height: 17,
  }));
  return { page: safePage, totalPages, cards, footer };
}

export function projectTargetRects(targets, stage = DEFAULT_STAGE) {
  const w = stage?.width > 0 ? stage.width : DEFAULT_STAGE.width;
  const h = stage?.height > 0 ? stage.height : DEFAULT_STAGE.height;
  return targets.map(t => ({
    id: t.id,
    x: Math.round(t.left * w / 100),
    y: Math.round(t.top * h / 100),
    width: Math.max(1, Math.round(t.width * w / 100)),
    height: Math.max(1, Math.round(t.height * h / 100)),
  }));
}

// Entering any new functional view disarms 1s dwell until the user deliberately
// moves their head by at least thresholdPx pixels from the entry pointer anchor.
export function createMotionGate({ thresholdPx = MOTION_ARM_PX } = {}) {
  let armed = false;
  let anchor = null;
  return {
    reset(x, y) {
      armed = false;
      anchor = Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null;
    },
    observe(x, y) {
      if (armed) return { armed: true, justArmed: false };
      if (!Number.isFinite(x) || !Number.isFinite(y)) return { armed: false, justArmed: false };
      if (!anchor) {
        anchor = { x, y };
        return { armed: false, justArmed: false };
      }
      if (Math.hypot(x - anchor.x, y - anchor.y) >= thresholdPx) {
        armed = true;
        return { armed: true, justArmed: true };
      }
      return { armed: false, justArmed: false };
    },
    isArmed() { return armed; },
  };
}
