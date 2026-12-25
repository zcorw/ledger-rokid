import test from 'node:test';
import assert from 'node:assert/strict';
import { createHeadPointer } from '../aiui/lib/head-pointer.js';
import { DWELL_MS, MOTION_ARM_PX, SUMMARY_TARGETS, DATE_MAIN_TARGETS, buildChoicePage, createMotionGate } from '../aiui/lib/result-pointer.js';

test('motion gate stays disarmed until pointer moves by threshold and disarms again on reset', () => {
  const gate = createMotionGate({ thresholdPx: MOTION_ARM_PX });
  gate.reset(240, 176);
  assert.equal(gate.isArmed(), false);
  assert.deepEqual(gate.observe(240, 176), { armed: false, justArmed: false });
  assert.deepEqual(gate.observe(250, 180), { armed: false, justArmed: false });
  assert.deepEqual(gate.observe(256, 176), { armed: true, justArmed: true });
  assert.deepEqual(gate.observe(270, 176), { armed: true, justArmed: false });

  gate.reset(240, 176);
  assert.equal(gate.isArmed(), false);
  assert.deepEqual(gate.observe(240, 176), { armed: false, justArmed: false });
});

test('choice pagination splits options into 8-card pages with valid non-overlapping footer buttons', () => {
  const items = Array.from({ length: 12 }, (_, i) => ({ value: 'cat_' + i, label: '分类' + (i + 1) }));
  const p0 = buildChoicePage(items, 'cat_2', 0, { allowClear: false });
  assert.equal(p0.totalPages, 2);
  assert.equal(p0.cards.length, 8);
  assert.equal(p0.cards[2].selected, true);
  assert.deepEqual(p0.footer.map(f => f.id), ['choice-next', 'choice-cancel']);

  const p1 = buildChoicePage(items, 'cat_10', 1, { allowClear: true });
  assert.equal(p1.cards.length, 4);
  assert.equal(p1.cards[2].selected, true);
  assert.deepEqual(p1.footer.map(f => f.id), ['choice-prev', 'choice-clear', 'choice-cancel']);
  for (const btn of p1.footer) assert.ok(btn.left >= 0 && btn.left + btn.width <= 100.1);
});

test('generated rokid-head-pointer resolves Ink absolute percentage targets on 480x352 without getBoundingClientRect', () => {
  const fragment = { tagName: 'fragment', clientWidth: 480, clientHeight: 352, attributes: {} };
  const billScreen = { entityId: 1, tagName: 'view', parentNode: fragment, clientWidth: 480, clientHeight: 352, attributes: { id: 'bill-screen', class: 'bill-screen' } };
  const stageLayer = { entityId: 2, tagName: 'view', parentNode: billScreen, clientWidth: 480, clientHeight: 352, attributes: { class: 'stage-layer' } };
  const nodes = new Map();
  let entityId = 10;
  for (const t of SUMMARY_TARGETS) {
    nodes.set('#' + t.id, {
      entityId: entityId++,
      tagName: 'view',
      parentNode: stageLayer,
      clientWidth: Math.round(t.width * 480 / 100),
      clientHeight: Math.round(t.height * 352 / 100),
      attributes: { id: t.id, class: 'pt-abs pt-card', style: `left:${t.left}%;top:${t.top}%;width:${t.width}%;height:${t.height}%;` },
    });
  }
  const root = { querySelector: sel => nodes.get(sel) || null };
  const clicked = [];
  const pointer = createHeadPointer({
    root,
    pagePath: 'pages/capture/index',
    bounds: { left: 6, top: 6, width: 468, height: 340 },
    autoClick: true,
    dwellMs: DWELL_MS,
    onClick: (id, event) => clicked.push({ id, source: event.source }),
  });
  for (const t of SUMMARY_TARGETS) pointer.addTarget('#' + t.id, { id: t.id });
  // Center is (240, 176) -> inside field-expenseDate (left: 2%..57% => 9.6..273.6, top: 47%..63% => 165.4..221.8).
  pointer.sample(100, 0, 0);
  assert.equal(pointer.snapshot().hoverId, 'field-expenseDate');
  for (let ms = 150; ms <= 1150; ms += 50) pointer.sample(ms, 0, 0);
  assert.deepEqual(clicked, [{ id: 'field-expenseDate', source: 'dwell' }]);
  pointer.destroy();
});

test('summary and date main target layouts have no overlapping hit boxes', () => {
  for (const group of [SUMMARY_TARGETS, DATE_MAIN_TARGETS]) {
    for (let i = 0; i < group.length; i++) {
      const a = group[i];
      assert.ok(a.left >= 0 && a.top >= 0 && a.left + a.width <= 100 && a.top + a.height <= 100, a.id);
      for (let j = i + 1; j < group.length; j++) {
        const b = group[j];
        const overlaps = a.left < b.left + b.width && a.left + a.width > b.left && a.top < b.top + b.height && a.top + a.height > b.top;
        assert.equal(overlaps, false, `${a.id} overlaps ${b.id}`);
      }
    }
  }
});
