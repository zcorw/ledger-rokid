// Pure numeric keypad model for editing receipt amounts via head pointer.
const MAX_INTEGER_DIGITS = 14;
const MAX_DECIMAL_DIGITS = 6;

const KEY_GRID = [
  [['num-7', '7', '7'], ['num-8', '8', '8'], ['num-9', '9', '9'], ['num-back', '退格', 'back']],
  [['num-4', '4', '4'], ['num-5', '5', '5'], ['num-6', '6', '6'], ['num-clear', '清空', 'clear']],
  [['num-1', '1', '1'], ['num-2', '2', '2'], ['num-3', '3', '3'], ['num-ok', '确定', 'ok']],
  [['num-0', '0', '0'], ['num-00', '00', '00'], ['num-dot', '.', '.'], ['num-cancel', '取消', 'cancel']],
];

const COL_LEFTS = [2, 26.5, 51, 75.5];
const ROW_TOPS = [22, 41, 60, 79];

export const KEYPAD_KEYS = Object.freeze(
  KEY_GRID.flatMap((row, r) => row.map(([id, label, action], c) => Object.freeze({
    id, label, action,
    left: COL_LEFTS[c], top: ROW_TOPS[r], width: 22.5, height: 17,
    kind: action === 'ok' ? 'primary' : action === 'cancel' ? 'danger' : ['back', 'clear'].includes(action) ? 'util' : 'digit',
  })))
);

export function sanitizeInitialAmount(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!/^\d+(?:\.\d*)?$/.test(trimmed)) return '';
  const [rawInt, rawDec] = trimmed.split('.');
  const integer = rawInt.replace(/^0+(?=\d)/, '').slice(0, MAX_INTEGER_DIGITS);
  if (rawDec === undefined) return integer;
  return integer + '.' + rawDec.slice(0, MAX_DECIMAL_DIGITS);
}

export function applyAmountKey(current, action) {
  const value = typeof current === 'string' ? current : '';
  if (action === 'clear') return '';
  if (action === 'back') return value.slice(0, -1);
  if (action === '.') {
    if (value.includes('.')) return value;
    return value ? value + '.' : '0.';
  }
  if (!/^(?:\d|00)$/.test(action)) return value;
  let next = value;
  for (const digit of action) {
    if (next.includes('.')) {
      const decimals = next.split('.')[1] || '';
      if (decimals.length >= MAX_DECIMAL_DIGITS) break;
      next += digit;
    } else if (next === '0') {
      if (digit !== '0') next = digit;
    } else {
      if (next.length >= MAX_INTEGER_DIGITS) break;
      next += digit;
    }
  }
  return next;
}

export function formatKeypadDisplay(raw) {
  if (!raw) return '0';
  const [integer, decimals] = raw.split('.');
  const grouped = (integer || '0').replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return decimals === undefined ? grouped : grouped + '.' + decimals;
}

export function commitAmountValue(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return { ok: false, error: '请输入有效金额' };
  let normalized = raw.trim();
  if (normalized.startsWith('.')) normalized = '0' + normalized;
  if (normalized.endsWith('.')) normalized = normalized.slice(0, -1);
  const [rawInt, rawDec] = normalized.split('.');
  const integer = (rawInt || '0').replace(/^0+(?=\d)/, '');
  normalized = rawDec !== undefined && rawDec.length ? integer + '.' + rawDec : integer;
  if (!/^\d{1,14}(?:\.\d{1,6})?$/.test(normalized)) return { ok: false, error: '金额格式无效，最多14位整数与6位小数' };
  const numeric = Number(normalized);
  if (!Number.isFinite(numeric) || numeric <= 0) return { ok: false, error: '金额须大于 0' };
  return { ok: true, value: normalized };
}
