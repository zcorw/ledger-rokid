import test from 'node:test';
import assert from 'node:assert/strict';
import { KEYPAD_KEYS, sanitizeInitialAmount, applyAmountKey, formatKeypadDisplay, commitAmountValue } from '../aiui/lib/amount-keypad.js';

test('amount keypad handles digits, double zero, decimal point, backspace and clear cleanly', () => {
  let raw = sanitizeInitialAmount('00123.45');
  assert.equal(raw, '123.45');
  assert.equal(formatKeypadDisplay(raw), '123.45');

  raw = applyAmountKey('', '0');
  assert.equal(raw, '0');
  raw = applyAmountKey(raw, '00');
  assert.equal(raw, '0');
  raw = applyAmountKey(raw, '5');
  assert.equal(raw, '5');
  raw = applyAmountKey(raw, '00');
  assert.equal(raw, '500');
  assert.equal(formatKeypadDisplay(raw), '500');

  raw = applyAmountKey(raw, '.');
  assert.equal(raw, '500.');
  assert.equal(formatKeypadDisplay(raw), '500.');
  // Duplicate decimal point is ignored.
  assert.equal(applyAmountKey(raw, '.'), '500.');
  raw = applyAmountKey(raw, '2');
  raw = applyAmountKey(raw, '5');
  assert.equal(raw, '500.25');

  raw = applyAmountKey(raw, 'back');
  assert.equal(raw, '500.2');
  raw = applyAmountKey(raw, 'clear');
  assert.equal(raw, '');
  assert.equal(formatKeypadDisplay(raw), '0');
  assert.equal(applyAmountKey('', '.'), '0.');
});

test('amount keypad enforces 14 integer digits and 6 decimal digits and validates commits', () => {
  assert.equal(applyAmountKey('12345678901234', '5'), '12345678901234');
  assert.equal(applyAmountKey('1.123456', '7'), '1.123456');
  assert.equal(applyAmountKey('1.12345', '00'), '1.123450');

  assert.deepEqual(commitAmountValue('1234.'), { ok: true, value: '1234' });
  assert.deepEqual(commitAmountValue('007.50'), { ok: true, value: '7.50' });
  assert.deepEqual(commitAmountValue('.5'), { ok: true, value: '0.5' });
  assert.equal(commitAmountValue('').ok, false);
  assert.equal(commitAmountValue('0').ok, false);
  assert.equal(commitAmountValue('0.00').ok, false);
});

test('keypad layout has 16 unique non-overlapping keys inside 0..100% bounds', () => {
  assert.equal(KEYPAD_KEYS.length, 16);
  const ids = new Set(KEYPAD_KEYS.map(k => k.id));
  assert.equal(ids.size, 16);
  for (const key of KEYPAD_KEYS) {
    assert.ok(key.left >= 0 && key.top >= 0 && key.left + key.width <= 100 && key.top + key.height <= 100);
  }
  for (let i = 0; i < KEYPAD_KEYS.length; i++) {
    for (let j = i + 1; j < KEYPAD_KEYS.length; j++) {
      const a = KEYPAD_KEYS[i], b = KEYPAD_KEYS[j];
      const overlaps = a.left < b.left + b.width && a.left + a.width > b.left && a.top < b.top + b.height && a.top + a.height > b.top;
      assert.equal(overlaps, false, `${a.id} overlaps ${b.id}`);
    }
  }
});
