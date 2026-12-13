import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import { readFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { presentBill } from '../aiui/lib/bill-presentation.js';

// Render the registered native page, including its real conditional nodes and
// selected action. Browser geometry is a local check, not native acceptance.
const source = await readFile(new URL('../aiui/pages/capture/index.ink', import.meta.url), 'utf8');
const template = source.slice(source.indexOf('<view class="bill-screen"'), source.indexOf('<view class="{{billVisible'));
const cameraTemplate = source.slice(source.indexOf('<view class="{{billVisible'), source.indexOf('</page>'));
assert.ok(template.length > 0, 'the registered capture page must contain the result screen');
const styles = source.match(/<style>([\s\S]*?)<\/style>/)[1];
const escape = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const browser = await chromium.launch({ executablePath: process.env.REVIEW_CHROMIUM_PATH || undefined });
const page = await browser.newPage();
const output = process.env.REVIEW_SCREENSHOT_DIR;
let renderedCases = 0;
const normal = { amount: '972', currencyCode: 'JPY', merchant: 'SEIYU', expenseDate: '2026-11-17', category: '', accountName: '', note: '' };
const cases = [
  { name: 'normal', values: normal, selectedAction: 'confirm', resultState: 'pending', resultMessage: '10秒后自动记为未入账单据', resultNotice: '' },
  { name: 'autofill-with-note', values: { amount: '880', currencyCode: 'JPY', merchant: 'LAWSON 渋谷店', expenseDate: '2026-11-18', category: 'groceries', accountName: '常用支付卡', note: '团队聚餐报销' }, selectedAction: 'note', resultState: 'pending', resultMessage: '10秒后自动记为未入账单据', resultNotice: '备注已写入：团队聚餐报销' },
  { name: 'discard-selected', values: normal, selectedAction: 'discard', resultState: 'pending', resultMessage: '8秒后自动记为未入账单据', resultNotice: '' },
  { name: 'empty', values: {}, selectedAction: 'confirm', resultState: 'pending', resultMessage: '10秒后自动记为未入账单据', resultNotice: '' },
  { name: 'amount-only', values: { amount: '972' }, selectedAction: 'confirm', resultState: 'pending', resultMessage: '10秒后自动记为未入账单据', resultNotice: '' },
  { name: 'long', values: { amount: '99999999999999.123456', currencyCode: 'CAD', merchant: '很长的测试商户'.repeat(15), expenseDate: '2026-11-17', category: 'food', accountName: '很长的测试账户名称'.repeat(8), note: '很长的测试备注内容'.repeat(8) }, selectedAction: 'confirm', resultState: 'pending', resultMessage: '10秒后自动记为未入账单据', resultNotice: '已参考过往近似单据（很长的测试商户）补全币种、分类、支付账户，请对照原图核对。' },
  { name: 'merchant-cjk', values: { ...normal, merchant: '西友東京店' }, selectedAction: 'confirm', resultState: 'pending', resultMessage: '10秒后自动记为未入账单据', resultNotice: '' },
  { name: 'merchant-mixed', values: { ...normal, merchant: 'SEIYU 西友・東京店' }, selectedAction: 'confirm', resultState: 'pending', resultMessage: '10秒后自动记为未入账单据', resultNotice: '' },
  { name: 'merchant-latin-long', values: { ...normal, merchant: 'W'.repeat(149) + 'U' }, selectedAction: 'confirm', resultState: 'pending', resultMessage: '10秒后自动记为未入账单据', resultNotice: '' },
  { name: 'confirmed', values: normal, selectedAction: 'confirm', resultState: 'confirmed', resultMessage: '已记为未入账单据，即将返回取景…', resultNotice: '' },
  { name: 'discarding', values: normal, selectedAction: 'discard', resultState: 'discarding', resultMessage: '正在放弃并从知产删除…', resultNotice: '' },
  { name: 'discard-error', values: normal, selectedAction: 'discard', resultState: 'failed', resultMessage: '后端尚未部署放弃接口，请更新后端后重试', resultNotice: '' },
];
const voiceCases = [
  { name: 'voice-listening', voiceState: 'listening', selectedAction: 'stop', resultMessage: '说完后点击「结束收音」', voiceTranscript: '和同事一起吃的午饭，明天走报销' },
  { name: 'voice-correcting', voiceState: 'correcting', selectedAction: 'cancel', resultMessage: '正在由AI整理备注…', voiceTranscript: '和同事一起吃的午饭，明天走报销，额外再补充一段很长的语音说明'.repeat(3) },
];
const inside = async locator => {
  const box = await locator.boundingBox(), viewport = page.viewportSize();
  assert.ok(box && box.width > 0 && box.height > 0);
  assert.ok(box.x >= 0 && box.y >= 0 && box.x + box.width <= viewport.width + 0.5 && box.y + box.height <= viewport.height + 0.5, await locator.getAttribute('class'));
  return box;
};
async function render({ values = normal, selectedAction = 'confirm', resultState = 'pending', resultMessage = '10秒后自动记为未入账单据', resultNotice = '', voiceActive = false, voiceState = 'idle', voiceTranscript = '' }) {
  renderedCases++;
  const bill = presentBill(values);
  const context = { bill, billVisible: true, selectedAction, resultState, resultMessage, resultNotice, voiceActive, voiceState, voiceTranscript, voiceScrollTop: voiceTranscript.length * 30 };
  const evaluate = expression => new Function(...Object.keys(context), 'return (' + expression + ');')(...Object.values(context));
  const html = template.replace(/{{([^}]+)}}/g, (_, expression) => escape(evaluate(expression)))
    .replace(/<(\/?)(?:view|scroll-view)\b/g, '<$1div').replace(/<(\/?)(?:text)\b/g, '<$1span');
  await page.setContent('<html lang="zh-CN"><meta charset="utf-8"><style>html,body{margin:0;width:100%;height:100%;font-family:sans-serif}*{box-sizing:border-box}button{font-family:inherit}div[scroll-x]{scrollbar-width:none}' + styles + '</style>' + html + '</html>');
  await page.evaluate(() => {
    for (const element of document.querySelectorAll('*')) {
      if (element.hasAttribute('ink:if') && ['false', ''].includes(element.getAttribute('ink:if'))) element.remove();
      if (element.getAttribute('disabled') === 'false') element.removeAttribute('disabled');
    }
  });
  return bill;
}
async function renderCamera(fixture) {
  renderedCases++;
  const context = { billVisible: false, bindingState: 'bound', photoVisible: false, authorizationVisible: false, authorizationUrl: '', authorizationCode: '', previewUrl: '', previewSession: 1, previewStatus: '', message: '', entryHint: '距票面约50cm平放，单击拍照', photoMessage: '', canRetry: false, busy: false, ...fixture };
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
try {
  if (output) await mkdir(output, { recursive: true });
  for (const viewport of [{ width: 448, height: 150 }, { width: 480, height: 168 }, { width: 320, height: 240 }, { width: 480, height: 320 }, { width: 640, height: 360 }]) {
    await page.setViewportSize(viewport);
    for (const fixture of [
      { name: 'preview-initial', previewUrl: 'blob:synthetic-live-preview', previewStatus: '' },
      { name: 'preview-ready', previewUrl: 'blob:synthetic-live-preview', previewStatus: '实时取景中，滑动可重开' },
      { name: 'preview-playing', previewUrl: 'blob:synthetic-live-preview', previewStatus: '实时取景播放中' },
      { name: 'photo-recognizing', photoVisible: true, message: '正在识别账单…', busy: true },
      { name: 'photo-provider-error', photoVisible: true, message: 'AI服务商返回错误，原图已保存，请稍后重试', canRetry: true },
    ]) {
      await renderCamera(fixture);
      const surface = await inside(page.locator(fixture.photoVisible ? '.photo-canvas' : '.viewfinder'));
      assert.ok(surface.height >= 24, fixture.name + ': camera/photo must remain visible on compact cards');
      if (!fixture.photoVisible) {
        await inside(page.locator('.preview-frame'));
        if (fixture.previewStatus) await inside(page.locator('.preview-status'));
        else assert.equal(await page.locator('.preview-status').count(), 0);
        assert.equal(await page.locator('video').getAttribute('id'), 'receipt-viewfinder');
        assert.equal(await page.locator('video').getAttribute('object-fit'), 'contain');
        assert.equal(await page.getByRole('button').count(), 0, fixture.name + ': live preview should not render an extra restart button');
      }
      await inside(page.locator('.hint'));
      for (const button of await page.getByRole('button').all()) await inside(button);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth && document.documentElement.scrollHeight <= innerHeight), true, fixture.name + ': camera controls must fit');
      if (output && ['preview-ready', 'preview-playing', 'photo-provider-error'].includes(fixture.name)) await page.screenshot({ path: join(output, fixture.name + '-' + viewport.width + 'x' + viewport.height + '.png') });
    }
    for (const fixture of cases) {
      const bill = await render(fixture);
      assert.deepEqual(await page.locator('.field-label').allTextContents(), ['商户：', '金额：', '分类：', '时间：', '币种：', '账户：', '备注：']);
      for (const label of await page.locator('.field-label').all()) await inside(label);
      const rows = ['.merchant-row', '.amount-row', '.date-row', '.account-row'];
      let previousBottom = 0;
      for (const row of rows) {
        const box = await inside(page.locator(row));
        assert.ok(box.y >= previousBottom - 0.5, 'four non-overlapping rows must remain visible');
        previousBottom = box.y + box.height;
      }
      for (const field of ['.merchant-row', '.amount-field', '.category-field', '.date-field', '.code-field', '.account-field', '.note-field']) {
        const label = await inside(page.locator(field + ' > .field-label'));
        const value = await inside(page.locator(field + ' > .field-value'));
        assert.ok(Math.abs(label.y - value.y) < 1, 'labels and values must be inline');
        assert.ok(value.x >= label.x + label.width - 0.5);
      }
      await inside(page.locator('.result-status'));
      assert.deepEqual(await page.getByRole('button').allTextContents(), ['确定', '备注', '放弃']);
      const buttons = [];
      for (const button of await page.getByRole('button').all()) buttons.push(await inside(button));
      assert.ok(buttons.every(box => Math.abs(box.y - buttons[0].y) < 1 && box.y >= previousBottom));
      assert.ok(buttons[1].x > buttons[0].x + buttons[0].width && buttons[2].x > buttons[1].x + buttons[1].width);
      assert.ok(Math.abs(buttons[0].y + buttons[0].height - (viewport.height - (viewport.height <= 200 ? 4 : 12))) < 1, 'actions must stay at the bottom');
      const selected = await page.locator('.selected').allTextContents();
      const labelMap = { confirm: '确定', note: '备注', discard: '放弃' };
      assert.deepEqual(selected, [labelMap[fixture.selectedAction] || '确定']);
      const disabledExpected = !['pending', 'failed'].includes(fixture.resultState);
      for (const button of await page.getByRole('button').all()) assert.equal(await button.isDisabled(), disabledExpected);
      assert.equal(await page.locator('.currency-code').count(), bill.currencyCode ? 1 : 0);
      assert.equal(await page.locator('.currency-notice').count(), bill.currencyCode ? 0 : 1);
      if (bill.currencyCode) assert.equal(await page.locator('.currency-code').innerText(), '(' + bill.currencyCode + ')');
      for (const [selector, value] of [['.merchant-row .field-text', bill.merchant], ['.amount', bill.amountText], ['.category-field .field-text', bill.category], ['.date-field .field-text', bill.expenseDate], ['.code-field .field-text', bill.currencyCode], ['.account-field .field-text', bill.account], ['.note-field .field-text', bill.note]]) assert.equal(await page.locator(selector).textContent(), value);
      if (bill.merchant) {
        const geometry = await page.locator('.merchant-text').evaluate(element => {
          const viewport = element.parentElement, text = element.firstChild;
          const glyph = index => {
            const range = document.createRange(); range.setStart(text, index); range.setEnd(text, index + 1);
            return range.getBoundingClientRect();
          };
          const fits = rect => {
            const box = viewport.getBoundingClientRect();
            return rect.left >= box.left - 0.5 && rect.right <= box.left + viewport.clientWidth - 7.5
              && rect.top >= box.top - 0.5 && rect.bottom <= box.top + viewport.clientHeight + 0.5;
          };
          const firstVisible = fits(glyph(0));
          const wraps = viewport.scrollHeight > viewport.clientHeight;
          if (wraps) viewport.scrollTop = viewport.scrollHeight;
          const lastVisible = fits(glyph(text.length - 1));
          return { firstVisible, lastVisible, wraps, horizontalOverflow: viewport.scrollWidth > viewport.clientWidth };
        });
        assert.equal(geometry.firstVisible, true, fixture.name + ': first merchant character must be visible');
        assert.equal(geometry.lastVisible, true, fixture.name + ': final merchant character must fit, including after scrolling');
        assert.equal(geometry.horizontalOverflow, false, 'merchant wraps inside its definite width with a trailing gutter');
        if (fixture.name === 'long' || fixture.name === 'merchant-latin-long') assert.equal(geometry.wraps, true);
        else assert.equal(geometry.wraps, false, 'short merchant names must be visible in full without scrolling');
        await page.locator('.merchant-value').evaluate(element => { element.scrollTop = 0; });
      }
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth && document.documentElement.scrollHeight <= innerHeight), true, fixture.name + ': document must fit viewport');
      if (output && ['normal', 'long', 'discard-error'].includes(fixture.name)) await page.screenshot({ path: join(output, fixture.name + '-' + viewport.width + 'x' + viewport.height + '.png') });
    }
    for (const fixture of voiceCases) {
      await render({ ...fixture, voiceActive: true });
      await inside(page.locator('.voice-title'));
      await inside(page.locator('.voice-hint'));
      await inside(page.locator('.voice-transcript'));
      const buttons = [];
      for (const button of await page.getByRole('button').all()) buttons.push(await inside(button));
      assert.equal(buttons.length, 2);
      assert.ok(buttons[1].x > buttons[0].x + buttons[0].width);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth && document.documentElement.scrollHeight <= innerHeight), true, fixture.name + ': voice note panel must fit viewport');
    }
  }
  console.log(`Native capture/result: ${renderedCases} geometry cases passed, including live preview, read-only bill result, voice note panel, 10s countdown and confirm/note/discard actions on compact cards.`);
} finally {
  await browser.close();
}
