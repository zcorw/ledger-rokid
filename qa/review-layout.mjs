import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import { readFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { presentBill } from '../aiui/lib/bill-presentation.js';
import { KEYPAD_KEYS, formatKeypadDisplay } from '../aiui/lib/amount-keypad.js';
import { buildMonthGrid, buildDayGrid } from '../aiui/lib/date-picker.js';
import { buildChoicePage } from '../aiui/lib/result-pointer.js';

// Render the registered native page, including real ink:if / ink:for nodes and
// head-pointer targets across viewports. Browser geometry is a local check, not native acceptance.
const source = await readFile(new URL('../aiui/pages/capture/index.ink', import.meta.url), 'utf8');
const template = source.slice(source.indexOf('<view id="bill-screen"'), source.indexOf('<view class="{{billVisible'));
const cameraTemplate = source.slice(source.indexOf('<view class="{{billVisible'), source.indexOf('</page>'));
assert.ok(template.length > 0, 'the registered capture page must contain the result screen');
const styles = source.match(/<style>([\s\S]*?)<\/style>/)[1];
const escape = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const browser = await chromium.launch({ executablePath: process.env.REVIEW_CHROMIUM_PATH || undefined });
const page = await browser.newPage();
const output = process.env.REVIEW_SCREENSHOT_DIR;
let renderedCases = 0;

const normal = { amount: '972', currencyCode: 'JPY', merchant: 'SEIYU', expenseDate: '2026-11-17', category: 'food', accountName: '常用支付卡', note: '午餐' };
const summaryCases = [
  { name: 'summary-normal', values: normal, pointerFocus: 'field-amount', pointerArmed: true, pointerProgressPct: 60 },
  { name: 'summary-idle', values: normal, pointerFocus: '', pointerArmed: false, pointerProgressPct: 0 },
  { name: 'summary-empty', values: {}, pointerFocus: 'action-confirm', pointerArmed: true, pointerProgressPct: 20 },
  { name: 'summary-long', values: { amount: '99999999999999.123456', currencyCode: 'CAD', merchant: '很长的测试商户'.repeat(15), expenseDate: '2026-11-17', category: 'food', accountName: '很长的测试账户名称'.repeat(8), note: '很长的测试备注内容'.repeat(8) }, pointerFocus: 'field-merchant', pointerArmed: true, pointerProgressPct: 80, resultNotice: '已参考过往近似单据补全，请核对' },
  { name: 'summary-confirming', values: normal, resultState: 'confirmed', pointerFocus: '', pointerArmed: false, pointerProgressPct: 0 },
  { name: 'summary-discarding', values: normal, resultState: 'discarding', pointerFocus: '', pointerArmed: false, pointerProgressPct: 0 },
];

const sampleCategories = [
  { value: 'food', label: '餐饮' }, { value: 'groceries', label: '日用' }, { value: 'transport', label: '交通' },
  { value: 'housing', label: '住房' }, { value: 'utilities', label: '水电' }, { value: 'shopping', label: '购物' },
  { value: 'health', label: '医疗' }, { value: 'entertainment', label: '娱乐' }, { value: 'education', label: '教育' },
  { value: 'travel', label: '旅行' },
];
const choiceModel = buildChoicePage(sampleCategories, 'food', 0, { allowClear: true });
const monthGrid = buildMonthGrid(12);
const dayGrid = buildDayGrid(2026, 12, 25, 1);

const editorCases = [
  { name: 'amount-keypad', resultView: 'amount', keypadRaw: '1234.50', keypadDisplay: formatKeypadDisplay('1234.50'), keypadKeys: KEYPAD_KEYS, pointerFocus: 'num-5', pointerArmed: true, pointerProgressPct: 50, expectedTargets: 16 },
  { name: 'date-main', resultView: 'date', dateMode: 'main', dateYear: 2026, dateMonth: 12, dateDay: 25, dateIso: '2026-12-25', dateWeekday: '周五', pointerFocus: 'date-d-inc', pointerArmed: true, pointerProgressPct: 40, expectedTargets: 12 },
  { name: 'date-month', resultView: 'date', dateMode: 'month', dateYear: 2026, dateMonth: 12, dateDay: 25, dateMonthItems: monthGrid, pointerFocus: 'date-m-12', pointerArmed: true, pointerProgressPct: 70, expectedTargets: 13 },
  { name: 'date-day', resultView: 'date', dateMode: 'day', dateYear: 2026, dateMonth: 12, dateDay: 25, dateDayItems: dayGrid.items, dateDayRange: dayGrid.rangeLabel, dateDayToggle: dayGrid.toggleLabel, dateDayHasSecond: dayGrid.hasSecondPage, pointerFocus: 'date-d-25', pointerArmed: true, pointerProgressPct: 30, expectedTargets: dayGrid.items.length + 2 },
  { name: 'choice-picker', resultView: 'choice', choiceTitle: '选择分类', choiceCurrent: '餐饮', choiceLoading: false, choiceError: '', choicePage: 0, choiceTotalPages: 2, choiceCards: choiceModel.cards, choiceFooter: choiceModel.footer, pointerFocus: 'choice-0', pointerArmed: true, pointerProgressPct: 55, expectedTargets: choiceModel.cards.length + choiceModel.footer.length },
  { name: 'voice-listening', resultView: 'voice', voiceTitle: '语音修改商户', voiceCurrent: 'SEIYU', voiceState: 'listening', voiceListening: true, voiceTranscript: '改成西友本八幡店', resultMessage: '说完后指向「结束收音」停留1秒', pointerFocus: 'voice-stop', pointerArmed: true, pointerProgressPct: 45, expectedTargets: 2 },
  { name: 'voice-correcting', resultView: 'voice', voiceTitle: '语音修改备注', voiceCurrent: '空', voiceState: 'correcting', voiceListening: false, voiceTranscript: '和同事一起吃的团队聚餐报销'.repeat(3), resultMessage: '正在由AI整理备注…', pointerFocus: 'voice-cancel', pointerArmed: true, pointerProgressPct: 20, expectedTargets: 1 },
];

const inside = async locator => {
  const box = await locator.boundingBox(), viewport = page.viewportSize();
  assert.ok(box && box.width > 0 && box.height > 0, 'element must have non-zero box');
  assert.ok(box.x >= -0.5 && box.y >= -0.5 && box.x + box.width <= viewport.width + 0.5 && box.y + box.height <= viewport.height + 0.5, await locator.getAttribute('id') || await locator.getAttribute('class'));
  return box;
};

function expandInkFor(rawTemplate, context) {
  return rawTemplate.replace(/<view\s+ink:for="{{([^}]+)}}"\s+ink:key="[^"]+"([^>]*)>([\s\S]*?)<\/view>/g, (_, listExpr, attrs, inner) => {
    const list = new Function(...Object.keys(context), 'return (' + listExpr + ');')(...Object.values(context)) || [];
    return list.map(item => {
      const local = { ...context, item };
      const evalExpr = expr => escape(new Function(...Object.keys(local), 'return (' + expr + ');')(...Object.values(local)));
      const renderedAttrs = attrs.replace(/{{([^}]+)}}/g, (__, e) => evalExpr(e));
      const renderedInner = inner.replace(/{{([^}]+)}}/g, (__, e) => evalExpr(e));
      return '<view' + renderedAttrs + '>' + renderedInner + '</view>';
    }).join('');
  });
}

async function render(overrides = {}) {
  renderedCases++;
  const viewport = page.viewportSize();
  const bill = presentBill(overrides.values ?? normal);
  const context = {
    bill, billVisible: true, resultView: 'summary', resultState: 'pending',
    resultMessage: '指向字段修改，指向底部确认', resultNotice: '',
    pointerX: Math.round(viewport.width / 2), pointerY: Math.round(viewport.height / 2),
    pointerFocus: '', pointerProgressPct: 0, pointerArmed: false, pointerPaused: false, pointerError: '',
    keypadKeys: KEYPAD_KEYS, keypadRaw: '', keypadDisplay: '0', keypadError: '',
    dateMode: 'main', dateYear: 2026, dateMonth: 12, dateDay: 25, dateIso: '2026-12-25', dateWeekday: '周五',
    dateMonthItems: monthGrid, dateDayItems: dayGrid.items, dateDayPage: 1, dateDayRange: dayGrid.rangeLabel, dateDayToggle: dayGrid.toggleLabel, dateDayHasSecond: true,
    choiceField: 'category', choiceTitle: '选择分类', choiceCurrent: '餐饮', choiceLoading: false, choiceError: '', choicePage: 0, choiceTotalPages: 1, choiceCards: [], choiceFooter: [],
    voiceField: 'note', voiceTitle: '语音修改备注', voiceCurrent: '空', voiceState: 'idle', voiceActive: false, voiceTranscript: '', voiceScrollTop: 0, voiceListening: false,
    ...overrides,
  };
  const expanded = expandInkFor(template, context);
  const evaluate = expression => new Function(...Object.keys(context), 'return (' + expression + ');')(...Object.values(context));
  const html = expanded.replace(/{{([^}]+)}}/g, (_, expression) => escape(evaluate(expression)))
    .replace(/<(\/?)(?:view|scroll-view)\b/g, '<$1div').replace(/<(\/?)(?:text)\b/g, '<$1span');
  await page.setContent('<html lang="zh-CN"><meta charset="utf-8"><style>html,body{margin:0;width:100%;height:100%;font-family:sans-serif}*{box-sizing:border-box}button{font-family:inherit}div[scroll-x]{scrollbar-width:none}' + styles + '</style>' + html + '</html>');
  await page.evaluate(() => {
    for (const element of document.querySelectorAll('[ink\\:if]')) {
      if (['false', ''].includes(element.getAttribute('ink:if'))) element.remove();
    }
  });
  return bill;
}

async function renderCamera(fixture) {
  renderedCases++;
  const context = { billVisible: false, bindingState: 'bound', recognitionState: 'idle', recognitionStageText: '', recognitionProgressPct: 0, recognitionMetaText: '', recognitionHasPendingJob: false, photoVisible: false, authorizationVisible: false, authorizationUrl: '', authorizationCode: '', previewUrl: '', previewSession: 1, previewStatus: '', message: '', entryHint: '距票面约50cm平放，单击拍照', photoMessage: '', canRetry: false, busy: false, ...fixture };
  const evaluate = expression => new Function(...Object.keys(context), 'return (' + expression + ');')(...Object.values(context));
  const html = cameraTemplate.replace(/{{([^}]+)}}/g, (_, expression) => escape(evaluate(expression)))
    .replace(/<(\/?)(?:view)\b/g, '<$1div').replace(/<(\/?)(?:text)\b/g, '<$1span');
  await page.setContent('<html lang="zh-CN"><meta charset="utf-8"><style>html,body{margin:0;width:100%;height:100%;font-family:sans-serif}*{box-sizing:border-box}button{font-family:inherit}' + styles + '</style>' + html + '</html>');
  await page.evaluate(() => {
    for (const element of document.querySelectorAll('[ink\\:if]')) {
      if (['false', ''].includes(element.getAttribute('ink:if'))) element.remove();
    }
    for (const element of document.querySelectorAll('[disabled="false"]')) element.removeAttribute('disabled');
  });
}

function assertNonOverlapping(boxes, label) {
  for (let i = 0; i < boxes.length; i++) {
    for (let j = i + 1; j < boxes.length; j++) {
      const a = boxes[i], b = boxes[j];
      const overlaps = a.x < b.x + b.width - 0.5 && a.x + a.width > b.x + 0.5 && a.y < b.y + b.height - 0.5 && a.y + a.height > b.y + 0.5;
      assert.equal(overlaps, false, `${label}: target ${a.id} overlaps ${b.id}`);
    }
  }
}

try {
  if (output) await mkdir(output, { recursive: true });
  for (const viewport of [{ width: 448, height: 150 }, { width: 480, height: 168 }, { width: 480, height: 352 }, { width: 320, height: 240 }, { width: 640, height: 360 }]) {
    await page.setViewportSize(viewport);
    for (const fixture of [
      { name: 'preview-initial', previewUrl: 'blob:synthetic-live-preview', previewStatus: '' },
      { name: 'preview-ready', previewUrl: 'blob:synthetic-live-preview', previewStatus: '实时取景中，滑动可重开' },
      { name: 'photo-recognizing', photoVisible: true, recognitionState: 'recognizing', recognitionStageText: 'AI正在识别票据…', recognitionProgressPct: 68, recognitionMetaText: '已用 9s · 状态同步 #8', message: 'AI正在识别票据…', busy: true },
      { name: 'photo-provider-error', photoVisible: true, recognitionState: 'failed', message: 'AI服务商返回错误，原图已保存，请稍后重试', canRetry: true },
      { name: 'photo-sync-retry', photoVisible: true, recognitionState: 'failed', recognitionHasPendingJob: true, message: '同步等待超时，后端可能已识别完成，点击「继续同步」查看', canRetry: true },
    ]) {
      await renderCamera(fixture);
      const surface = await inside(page.locator(fixture.photoVisible ? '.photo-canvas' : '.viewfinder'));
      assert.ok(surface.height >= 24, fixture.name + ': camera/photo must remain visible on compact cards');
      if (fixture.recognitionState === 'recognizing') {
        await inside(page.locator('.recognition-progress'));
        await inside(page.locator('.recognition-track'));
      } else {
        await inside(page.locator('.hint'));
      }
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth && document.documentElement.scrollHeight <= innerHeight), true, fixture.name + ': camera controls must fit');
    }

    for (const fixture of summaryCases) {
      await render(fixture);
      assert.deepEqual(await page.locator('.field-label').allTextContents(), ['商户：', '金额：', '分类：', '时间：', '币种：', '账户：', '备注：']);
      const targetLocators = await page.locator('[data-target]').all();
      assert.equal(targetLocators.length, 9, fixture.name + ': summary must expose 7 editable fields + confirm + discard');
      const boxes = [];
      for (const loc of targetLocators) {
        const box = await inside(loc);
        boxes.push({ id: await loc.getAttribute('id'), ...box });
      }
      assertNonOverlapping(boxes, fixture.name);
      await inside(page.locator('.pointer-cursor'));
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth && document.documentElement.scrollHeight <= innerHeight), true, fixture.name + ': summary must fit viewport');
      if (output && viewport.width === 480 && viewport.height === 352 && fixture.name === 'summary-normal') {
        await page.screenshot({ path: join(output, `${fixture.name}-${viewport.width}x${viewport.height}.png`) });
      }
    }

    for (const fixture of editorCases) {
      await render(fixture);
      const targetLocators = await page.locator('[data-target]').all();
      assert.equal(targetLocators.length, fixture.expectedTargets, fixture.name + ': target count');
      const boxes = [];
      for (const loc of targetLocators) {
        const box = await inside(loc);
        boxes.push({ id: await loc.getAttribute('id'), ...box });
      }
      assertNonOverlapping(boxes, fixture.name);
      await inside(page.locator('.pointer-cursor'));
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth && document.documentElement.scrollHeight <= innerHeight), true, fixture.name + ': editor must fit viewport');
      if (output && viewport.width === 480 && viewport.height === 352) {
        await page.screenshot({ path: join(output, `${fixture.name}-${viewport.width}x${viewport.height}.png`) });
      }
    }
  }
  console.log(`Native capture/result: ${renderedCases} geometry cases passed, including head-pointer summary, numeric keypad, date picker (main/month/day), choice picker and voice panels across all viewports.`);
} finally {
  await browser.close();
}
