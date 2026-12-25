import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createViewfinderController } from '../aiui/lib/viewfinder.js';
import { encodeFrameToJpeg, readImageBlob } from '../aiui/lib/receipt-image.js';
import { createPhotoDisplayController } from '../aiui/lib/photo-display.js';
import { createReceiptRecognitionController } from '../aiui/lib/receipt-recognition.js';
import { createReceiptCredentialStore } from '../aiui/lib/receipt-credential-store.js';
import { presentBill } from '../aiui/lib/bill-presentation.js';
import { createVoiceReview } from '../aiui/lib/voice-review.js';
import { fieldLabels, fieldValue, parseReviewOptions, choicesFor, scopeFieldResult, fieldFeedback } from '../aiui/lib/field-review.js';
import { createDraftSaver } from '../aiui/lib/receipt-draft.js';
import { createHeadPointer } from '../aiui/lib/head-pointer.js';
import { KEYPAD_KEYS, sanitizeInitialAmount, applyAmountKey, formatKeypadDisplay, commitAmountValue } from '../aiui/lib/amount-keypad.js';
import { parseDateParts, todayParts, offsetDateParts, stepDateField, formatIsoDate, weekdayLabel, buildMonthGrid, buildDayGrid } from '../aiui/lib/date-picker.js';
import { DWELL_MS, MOTION_ARM_PX, DEFAULT_STAGE, SUMMARY_TARGETS, DATE_MAIN_TARGETS, DATE_MONTH_BACK, DATE_DAY_FOOTER, buildVoiceTargets, buildChoicePage, projectTargetRects, createMotionGate } from '../aiui/lib/result-pointer.js';

const source = await readFile(new URL('../aiui/pages/capture/index.ink', import.meta.url), 'utf8');
const script = source.match(/<script setup>([\s\S]*?)<\/script>/)[1].replace(/^import .*;$/gm, '').replace('export default', 'return');
const deferred = () => { let resolve; const promise = new Promise(yes => { resolve = yes; }); return { promise, resolve }; };
const DEFAULT_RECEIPT_ID = 'e4f82d1a-00d4-40d3-a25c-302f55d1f331';
const ACCOUNT_1 = '550e8400-e29b-41d4-a716-446655440000';
const ACCOUNT_2 = '660e8400-e29b-41d4-a716-446655440001';
const DEFAULT_OPTIONS = {
  version: 1,
  categories: [
    { value: 'food', label: '餐饮' }, { value: 'groceries', label: '日用' }, { value: 'transport', label: '交通' },
    { value: 'housing', label: '住房' }, { value: 'utilities', label: '水电' }, { value: 'shopping', label: '购物' },
    { value: 'health', label: '医疗' }, { value: 'entertainment', label: '娱乐' }, { value: 'education', label: '教育' },
    { value: 'travel', label: '旅行' }, { value: 'other', label: '其他' }, { value: 'uncategorized', label: '未分类' },
  ],
  currencies: [
    { value: 'JPY', label: 'JPY 日元' }, { value: 'CNY', label: 'CNY 人民币' },
    { value: 'USD', label: 'USD 美元' }, { value: 'EUR', label: 'EUR 欧元' },
  ],
  accounts: [
    { value: ACCOUNT_1, label: '常用支付卡' }, { value: ACCOUNT_2, label: '现金钱包' },
  ],
};
const result = (receiptId = DEFAULT_RECEIPT_ID) => ({ status: 200, receiptId, body: { amount: '1234.25', expenseDate: '2026-11-13', currencyCode: 'JPY', merchant: '测试商户', warnings: [] } });
const flush = () => new Promise(resolve => setImmediate(resolve));
function key(code, repeat = false) { return { code, repeat, prevented: false, preventDefault() { this.prevented = true; } }; }
function tapTarget(id) { return { currentTarget: { dataset: { target: id } }, prevented: false, preventDefault() { this.prevented = true; }, stopPropagation() {} }; }

function page(overrides = {}) {
  let requests = 0, shots = 0, grabShots = 0, nativeShots = 0, recognitions = 0, discards = 0, corrections = 0, draftSaves = 0, optionLoads = 0, stops = 0, updates = 0, urlCount = 0, time = overrides.startTime ?? Date.parse('2026-12-25T03:00:00Z'), videoPlays = 0;
  let configuredAeWarmupMs = null, gyroStarts = 0, gyroStops = 0, activeGyro = null;
  const events = [], revoked = [], decoded = [], canvasCalls = [], streams = [], nativeOptions = [], streamConstraints = [], discardedIds = [], correctionCalls = [], savedDraftPayloads = [];
  function stream() {
    const track = { readyState: 'live', stop() { stops++; this.readyState = 'ended'; events.push('stop'); } };
    const value = { getTracks: () => [track], getVideoTracks: () => [track] }; streams.push(value); return value;
  }
  const MockGyroscope = overrides.missingGyro ? undefined : class {
    constructor(opts) { this.opts = opts; this.timestamp = null; this.x = 0; this.y = 0; this.hasReading = true; this.listeners = { reading: new Set(), error: new Set() }; activeGyro = this; }
    addEventListener(name, fn) { this.listeners[name]?.add(fn); }
    removeEventListener(name, fn) { this.listeners[name]?.delete(fn); }
    start() { gyroStarts++; if (overrides.gyroStartError) throw new Error(overrides.gyroStartError); }
    stop() { gyroStops++; }
    emit(ms, pitch, yaw) {
      this.timestamp = ms; this.x = pitch; this.y = yaw;
      for (const fn of [...this.listeners.reading]) fn();
    }
  };
  const MockImageCapture = overrides.missingImageCapture ? undefined : overrides.grabFrameOnly ? class {
    constructor(track) { this.track = track; }
    async grabFrame() {
      grabShots++; events.push({ grabTrackState: this.track.readyState });
      return overrides.grabFrame ? overrides.grabFrame(this.track) : { width: 1440, height: 1080, close() { events.push('bitmap-close'); } };
    }
  } : class {
    constructor(track) { this.track = track; }
    async takePhoto() {
      shots++; events.push({ livePhotoTrackState: this.track.readyState });
      if (overrides.liveTakePhoto) return overrides.liveTakePhoto(this.track);
      return new Blob([new Uint8Array([10, 20, 30])], { type: 'image/jpeg' });
    }
    async grabFrame() {
      grabShots++; events.push({ grabTrackState: this.track.readyState });
      return overrides.grabFrame ? overrides.grabFrame(this.track) : { width: 1440, height: 1080, close() { events.push('bitmap-close'); } };
    }
  };
  const environment = {
    navigator: { userAgent: 'AIUI/0.21 (YodaOS Sprite; arm64-v8a) Ink/0.21.0-rc.20261126072026', mediaDevices: { getUserMedia: async constraints => { requests++; streamConstraints.push(constraints); return overrides.requestStream ? overrides.requestStream(constraints) : stream(); } } },
    URL: { createObjectURL(value) { assert.ok(streams.includes(value)); return 'blob:preview-' + ++urlCount; }, revokeObjectURL(value) { revoked.push(value); events.push('revoke'); } },
    ImageCapture: overrides.lexicalImageCaptureOnly ? undefined : MockImageCapture,
    Canvas: overrides.missingCanvas ? undefined : class {
      constructor(w, h) { this.w = w; this.h = h; }
      getContext() { return { fillRect() {}, drawImage() {} }; }
      async convertToBlob(options) {
        events.push({ encode: options });
        if (overrides.encodeBlob) return overrides.encodeBlob(options);
        return new Blob([new Uint8Array([10, 20, 30])], { type: 'image/jpeg' });
      }
    },
    Blob, createImageBitmap: async blob => { decoded.push(blob); return overrides.decode ? overrides.decode(blob) : { width: 1080, height: 1440, close() {} }; },
  };
  const lexicalImageCapture = overrides.lexicalImageCaptureOnly ? MockImageCapture : undefined;
  const MockSpeech = overrides.speechFactory ? class { constructor() { return overrides.speechFactory(); } } : undefined;
  const lexicalSpeech = overrides.lexicalSpeechOnly ? MockSpeech : undefined;
  if (!overrides.lexicalSpeechOnly && MockSpeech) environment.SpeechRecognition = MockSpeech;
  if (overrides.missingURL) environment.URL = {};
  const wx = {
    media: overrides.missingCamera ? {} : {
      createCameraContext: () => ({
        async takePhoto(options) {
          nativeShots++; nativeOptions.push(options); events.push({ nativeTakePhoto: options });
          return overrides.takePhoto ? overrides.takePhoto(options) : { data: new Uint8Array([40, 50, 60]).buffer, mimeType: 'image/webp' };
        },
      }),
    },
    createVideoContext: id => { assert.equal(id, 'receipt-viewfinder'); return overrides.videoContext ? overrides.videoContext(id) : { play() { videoPlays++; } }; },
    getStorageSync: key => overrides.storage?.get(key) ?? null,
    setStorageSync: (key, value) => overrides.storage?.set(key, value),
    removeStorageSync: key => overrides.storage?.delete(key),
    createCanvasContext(id) { assert.equal(id, 'captured-photo'); return { clearRect: (...args) => canvasCalls.push(['clear', ...args]), drawImage: (...args) => canvasCalls.push(['draw', ...args]), flush: () => canvasCalls.push(['flush']) }; },
  };
  const recognize = async (photo, options) => { recognitions++; return overrides.recognize ? overrides.recognize(photo, options) : result(); };
  const discardReceipt = async (receiptId, options) => {
    discards++; discardedIds.push(receiptId);
    return overrides.discardReceipt ? overrides.discardReceipt(receiptId, options) : { discarded: true };
  };
  const correct = async (values, transcript, options) => {
    corrections++; correctionCalls.push({ values, transcript, targetField: options?.targetField });
    if (overrides.correct) return overrides.correct(values, transcript, options);
    const field = options?.targetField || 'note';
    return { values: { ...values, [field]: '整理后：' + transcript }, changedFields: [field], warnings: [], fieldOutcome: 'matched' };
  };
  const saveDraft = async (payload, options) => {
    draftSaves++; savedDraftPayloads.push(payload);
    if (overrides.saveDraft) return overrides.saveDraft(payload, options);
    return { receiptId: payload.receiptId, revision: payload.expectedRevision + 1, values: payload.values, requestKey: payload.requestKey, saved: true };
  };
  const getDraft = async (receiptId, options) => overrides.getDraft ? overrides.getDraft(receiptId, options) : { receiptId, revision: 0, values: null, requestKey: null, saved: false };
  const reviewOptions = async options => {
    optionLoads++;
    if (overrides.reviewOptions) return overrides.reviewOptions(options);
    return DEFAULT_OPTIONS;
  };
  const apiFactory = options => ({
    authorize: callOptions => { overrides.authorization?.(options.notifyAuthorization); return overrides.authorize ? overrides.authorize(callOptions) : Promise.resolve(true); },
    recognize, discardReceipt, correct, saveDraft, getDraft, reviewOptions, close: () => overrides.close?.(), ...overrides.api,
  });
  const headPointerFactory = opts => createHeadPointer({
    ...opts,
    sensorFactory: overrides.missingGyro ? () => { throw new Error('Gyroscope unavailable'); } : o => new MockGyroscope(o),
  });
  class FakeDate extends Date {
    constructor(...args) { super(...(args.length ? args : [time])); }
    static now() { return time; }
  }
  const p = new Function(
    'wx', 'createViewfinderController', 'encodeFrameToJpeg', 'readImageBlob',
    'createPhotoDisplayController', 'createReceiptRecognitionController', 'createReceiptApi',
    'createReceiptCredentialStore', 'presentBill', 'createVoiceReview',
    'fieldLabels', 'fieldValue', 'parseReviewOptions', 'choicesFor', 'scopeFieldResult', 'fieldFeedback',
    'createDraftSaver', 'createHeadPointer',
    'KEYPAD_KEYS', 'sanitizeInitialAmount', 'applyAmountKey', 'formatKeypadDisplay', 'commitAmountValue',
    'parseDateParts', 'todayParts', 'offsetDateParts', 'stepDateField', 'formatIsoDate', 'weekdayLabel', 'buildMonthGrid', 'buildDayGrid',
    'DWELL_MS', 'MOTION_ARM_PX', 'DEFAULT_STAGE', 'SUMMARY_TARGETS', 'DATE_MAIN_TARGETS', 'DATE_MONTH_BACK', 'DATE_DAY_FOOTER', 'buildVoiceTargets', 'buildChoicePage', 'projectTargetRects', 'createMotionGate',
    'ImageCapture', 'SpeechRecognition', 'globalThis', 'Date', 'console', script
  )(
    wx,
    options => { configuredAeWarmupMs = options.aeWarmupMs; return createViewfinderController({ ...options, now: () => time, aeWarmupMs: overrides.aeWarmupMs ?? 0 }); },
    encodeFrameToJpeg, readImageBlob, createPhotoDisplayController, createReceiptRecognitionController,
    apiFactory, createReceiptCredentialStore, presentBill, createVoiceReview,
    fieldLabels, fieldValue, parseReviewOptions, choicesFor, scopeFieldResult, fieldFeedback,
    createDraftSaver, headPointerFactory,
    KEYPAD_KEYS, sanitizeInitialAmount, applyAmountKey, formatKeypadDisplay, commitAmountValue,
    parseDateParts, todayParts, offsetDateParts, stepDateField, formatIsoDate, weekdayLabel, buildMonthGrid, buildDayGrid,
    DWELL_MS, MOTION_ARM_PX, DEFAULT_STAGE, SUMMARY_TARGETS, DATE_MAIN_TARGETS, DATE_MONTH_BACK, DATE_DAY_FOOTER, buildVoiceTargets, buildChoicePage, projectTargetRects, createMotionGate,
    lexicalImageCapture, lexicalSpeech, environment, FakeDate, overrides.hostConsole || { log() {} }
  );
  p.setData = function(value, callback) { const apply = () => { updates++; Object.assign(this.data, value); callback?.call(this); }; if ((overrides.deferBill && value.billVisible === true) || (overrides.deferPreview && Object.hasOwn(value, 'previewUrl'))) queueMicrotask(apply); else apply(); };
  p.onLoad();

  let gyroClock = 1000;
  function movePointerTo(targetX, targetY) {
    assert.ok(activeGyro, 'Gyroscope must be active');
    // Step smoothly in 50ms increments (within maxGapMs=100) until cursor lands near (targetX, targetY).
    for (let step = 0; step < 80; step++) {
      const snap = p.pointer.snapshot();
      const dx = targetX - snap.x, dy = targetY - snap.y;
      if (Math.abs(dx) <= 4 && Math.abs(dy) <= 4) break;
      const yaw = Math.max(-2, Math.min(2, -dx / (468 * 1.5 * 0.05)));
      const pitch = Math.max(-2, Math.min(2, -dy / (340 * 2 * 0.05)));
      gyroClock += 50;
      time += 50;
      activeGyro.emit(gyroClock, pitch, yaw);
    }
  }
  function dwellStill(ms) {
    assert.ok(activeGyro, 'Gyroscope must be active');
    const steps = Math.ceil(ms / 50);
    for (let i = 0; i < steps; i++) {
      gyroClock += 50;
      time += 50;
      activeGyro.emit(gyroClock, 0, 0);
    }
  }

  return {
    p, events, revoked, decoded, canvasCalls, stream, nativeOptions, streamConstraints, discardedIds, correctionCalls, savedDraftPayloads,
    configuredAeWarmupMs: () => configuredAeWarmupMs, videoPlays: () => videoPlays,
    gyro: () => activeGyro, movePointerTo, dwellStill,
    advance(ms) { time += ms; },
    counts: () => ({ requests, shots, grabShots, nativeShots, recognitions, discards, corrections, draftSaves, optionLoads, stops, updates, gyroStarts, gyroStops }),
  };
}

test('opening the agent automatically previews after ready, without exposing a photo or starting gyroscope', async t => {
  const r = page(); t.after(() => r.p.onUnload()); r.p.onShow(); assert.equal(r.counts().requests, 0);
  r.p.onKeyUp(key('Enter')); assert.equal(r.counts().shots, 0);
  assert.equal(await r.p.onReady(), true); assert.equal(r.counts().requests, 1); assert.equal(r.p.data.captureState, 'previewing');
  assert.equal(r.p.data.entryHint, '距票面约50cm平放，单击拍照'); assert.equal(r.p.data.message, ''); assert.equal(r.p.data.busy, false);
  assert.equal(r.counts().gyroStarts, 0);
  r.p.onReady(); r.p.onShow(); assert.equal(r.counts().requests, 1); assert.equal(r.counts().shots, 0);
  assert.equal(r.videoPlays(), 1);
});

test('native VideoContext is resolved after preview state has rendered, including deferred views', async t => {
  let mounted = 0, plays = 0, r;
  r = page({ deferPreview: true, videoContext: () => {
    mounted++; assert.ok(r.p.data.previewUrl); assert.ok(r.p.data.previewSession);
    return { play() { plays++; } };
  } }); t.after(() => r.p.onUnload());
  await r.p.onReady(); await flush();
  assert.equal(mounted, 1); assert.equal(plays, 1); assert.equal(r.counts().shots, 0);
  assert.equal(r.p.data.previewStatus, '');
  const id = r.p.data.previewSession;
  assert.equal(r.p.previewPlaying({ currentTarget: { dataset: { session: id } } }), true);
  await flush();
  assert.equal(r.p.data.previewStatus, '实时取景播放中');
  r.p.onHide(); assert.equal(r.p.mountPreview(id), false); assert.equal(plays, 1);
});

test('post-mount settle triggers one relayout and play nudge without raising a missing-feedback alarm', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  assert.ok(source.includes('bindplaying="previewPlaying" binderror="previewError"'));
  assert.doesNotMatch(source, /bindloadedmetadata=|bindcanplay=|bindplay=|bindtimeupdate=/);
  const r = page(); t.after(() => r.p.onUnload()); await r.p.onReady();
  assert.equal(r.p.data.previewStatus, ''); assert.equal(r.videoPlays(), 1);
  t.mock.timers.tick(100);
  assert.equal(r.p.data.previewStatus, '实时取景中，滑动可重开'); assert.equal(r.videoPlays(), 2);
  t.mock.timers.tick(10000);
  assert.equal(r.p.data.captureState, 'previewing');
  assert.equal(r.p.data.previewStatus, '实时取景中，滑动可重开');
  assert.equal(r.videoPlays(), 2);
  assert.doesNotMatch(r.p.data.previewStatus, /未收到视频播放反馈/);
  assert.equal(r.p.previewPlaying({}), true);
  assert.equal(r.p.data.previewStatus, '实时取景播放中');
  assert.equal(r.p.previewError({ detail: { message: 'decoder lost' } }), true);
  assert.equal(r.p.data.captureState, 'failed'); assert.equal(r.p.data.canRetry, true);
  assert.equal(r.p.previewPlaying({}), false);
  assert.equal(r.p.previewError({ detail: { message: 'after close' } }), false);
});

test('hiding before post-mount settle cancels the delayed play nudge and status update', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const r = page(); t.after(() => r.p.onUnload()); await r.p.onReady();
  assert.equal(r.videoPlays(), 1);
  r.p.onHide(); const updates = r.counts().updates;
  t.mock.timers.tick(1000);
  assert.equal(r.videoPlays(), 1); assert.equal(r.counts().updates, updates);
});

test('reopening only the live viewfinder releases the old camera and does not capture or recognize', async t => {
  const r = page(); t.after(() => r.p.onUnload()); await r.p.onReady();
  const id = r.p.data.previewSession;
  assert.equal(await r.p.restartPreview(), true);
  assert.notEqual(r.p.data.previewSession, id);
  assert.equal(r.counts().requests, 2); assert.equal(r.counts().stops, 1);
  assert.equal(r.counts().shots, 0); assert.equal(r.counts().recognitions, 0);
  assert.equal(r.videoPlays(), 2);
});

test('a temple swipe can restart live preview once without a stray shutter on keyup', async t => {
  const r = page(); t.after(() => r.p.onUnload()); await r.p.onReady();
  const swipe = key('ArrowRight'); await r.p.onKeyUp(swipe);
  assert.equal(swipe.prevented, true); assert.equal(r.counts().requests, 2);
  r.advance(15); const alias = key('ArrowDown'); assert.equal(await r.p.onKeyUp(alias), false);
  assert.equal(alias.prevented, true); assert.equal(r.counts().requests, 2);
  await r.p.onKeyUp(key('Enter'));
  assert.equal(r.counts().shots, 0); assert.equal(r.counts().recognitions, 0);
  r.p.onKeyDown(key('Enter')); await r.p.onKeyUp(key('Enter'));
  assert.equal(r.counts().shots, 1); assert.equal(r.counts().recognitions, 1);
});

test('provider failures are distinguished from missing configuration and retain the captured photo', async t => {
  const r = page({ recognize: async () => { throw new Error('RECEIPT_PROVIDER_ERROR'); } });
  t.after(() => r.p.onUnload()); await r.p.onReady(); await r.p.capture();
  assert.equal(r.p.data.recognitionState, 'failed');
  assert.equal(r.p.data.message, 'AI服务商返回错误，原图已保存，请稍后重试');
  assert.equal(r.p.data.billVisible, false); assert.equal(r.p.data.canRetry, true);
  assert.ok(r.p.controller.snapshot().photo);
});

test('the agent launches into capture and declares CAMERA and RECORD_AUDIO permissions', async () => {
  const config = JSON.parse(await readFile(new URL('../aiui/app.json', import.meta.url), 'utf8'));
  assert.deepEqual(config.pages, ['pages/capture/index']); assert.deepEqual(config.permissions, ['CAMERA', 'RECORD_AUDIO']);
  assert.doesNotMatch(source, /AUTO_CONFIRM_SECONDS|startAutoConfirmCountdown/);
});

test('confirmation screen disables old 10s page auto-confirm and requires head movement before 1s dwell triggers', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const r = page(); t.after(() => r.p.onUnload()); await r.p.onReady();
  r.p.onKeyDown(key('Enter')); const tap = r.p.capture(); const duplicate = r.p.onKeyUp(key('Enter'));
  assert.equal(await tap, true); await duplicate;
  assert.deepEqual(r.events.slice(0, 3), [{ livePhotoTrackState: 'live' }, 'stop', 'revoke']);
  assert.equal(r.p.data.billVisible, true);
  assert.equal(r.p.data.resultView, 'summary');
  assert.equal(r.p.data.resultState, 'pending');
  assert.equal(r.p.data.pointerArmed, false);
  assert.equal(r.counts().gyroStarts, 1);

  // Even 60 seconds of wall time + 3 seconds of stationary gyro readings must NEVER auto-confirm or trigger any field!
  t.mock.timers.tick(60_000);
  r.dwellStill(3000);
  assert.equal(r.p.data.billVisible, true);
  assert.equal(r.p.data.resultView, 'summary');
  assert.equal(r.p.data.resultState, 'pending');
  assert.equal(r.p.data.pointerArmed, false);
  assert.equal(r.p.data.pointerProgressPct, 0);

  // Moving head to action-confirm (left: 2%..49%, top: 83%..98% => center ~(122, 318)) arms dwell.
  r.movePointerTo(122, 318);
  assert.equal(r.p.data.pointerArmed, true);
  assert.equal(r.p.data.pointerFocus, 'action-confirm');
  // Halfway through 1s dwell: still pending with visible progress.
  r.dwellStill(500);
  assert.equal(r.p.data.resultState, 'pending');
  assert.ok(r.p.data.pointerProgressPct > 30 && r.p.data.pointerProgressPct < 90);
  // Complete 1s dwell -> triggers confirm and stops gyroscope!
  r.dwellStill(600);
  assert.equal(r.p.data.resultState, 'confirmed');
  assert.equal(r.counts().discards, 0);
  assert.equal(r.counts().gyroStops, 1);
  t.mock.timers.tick(1200);
  await flush();
  assert.equal(r.p.data.billVisible, false);
  assert.equal(r.p.data.captureState, 'previewing');
  assert.equal(r.counts().requests, 2);
});

test('entering amount keypad disarms dwell until head moves, edits via pointer keypad and saves draft', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const r = page(); t.after(() => r.p.onUnload()); await r.p.onReady(); await r.p.capture();
  // Move pointer to field-amount (left: 2%..57%, top: 29%..45% => center ~(142, 130)) and dwell 1s.
  r.movePointerTo(142, 130);
  r.dwellStill(1100);
  assert.equal(r.p.data.resultView, 'amount');
  assert.equal(r.p.data.keypadRaw, '1234.25');
  assert.equal(r.p.data.pointerArmed, false);

  // Staying still for 2.5s right after entering keypad must NOT press any key under center!
  r.dwellStill(2500);
  assert.equal(r.p.data.keypadRaw, '1234.25');
  assert.equal(r.p.data.pointerArmed, false);

  // Move to Clear (#num-clear: col 3 left=75.5%..98% => 416, row 1 top=41%..58% => 174) and dwell 1s.
  r.movePointerTo(416, 174);
  assert.equal(r.p.data.pointerArmed, true);
  r.dwellStill(1100);
  assert.equal(r.p.data.keypadRaw, '');
  // Enter 8, 8, 0 via pointer manual confirm / dwell.
  r.movePointerTo(181, 107); // #num-8 (col 1: 26.5..49% => 181, row 0: 22..39% => 107)
  r.p.onKeyDown(key('Enter')); r.p.onKeyUp(key('Enter'));
  r.p.onKeyDown(key('Enter')); r.p.onKeyUp(key('Enter'));
  r.movePointerTo(64, 308); // #num-0 (col 0: 2..24.5% => 64, row 3: 79..96% => 308)
  r.dwellStill(1100);
  assert.equal(r.p.data.keypadRaw, '880');
  // Dwell on OK (#num-ok: col 3 => 416, row 2: 60..77% => 241).
  r.movePointerTo(416, 241);
  r.dwellStill(1100);
  await flush();
  assert.equal(r.p.data.resultView, 'summary');
  assert.equal(r.p.data.pointerArmed, false); // Returned to summary -> disarmed again!
  assert.equal(r.p.data.bill.amountText, '880');
  assert.equal(r.counts().draftSaves, 1);
  assert.equal(r.savedDraftPayloads[0].values.amount, '880');
});

test('date picker supports stepper, quick today/yesterday, month & day grid selection with motion-arming on each view switch', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const r = page(); t.after(() => r.p.onUnload()); await r.p.onReady(); await r.p.capture();
  // Open date picker via tap/target.
  r.p.onTargetTap(tapTarget('field-expenseDate'));
  assert.equal(r.p.data.resultView, 'date');
  assert.equal(r.p.data.dateMode, 'main');
  assert.equal(r.p.data.dateIso, '2026-11-13');
  assert.equal(r.p.data.pointerArmed, false);
  // Staying still never triggers any button.
  r.dwellStill(2000);
  assert.equal(r.p.data.dateIso, '2026-11-13');

  // Quick yesterday (clock is 2026-12-25 -> 2026-12-24).
  r.p.handlePointerTarget('date-yesterday');
  assert.equal(r.p.data.dateIso, '2026-12-24');
  // Open month grid -> disarms dwell!
  r.movePointerTo(240, 172); // arm first
  r.movePointerTo(300, 172);
  assert.equal(r.p.data.pointerArmed, true);
  r.p.handlePointerTarget('date-pick-month');
  assert.equal(r.p.data.dateMode, 'month');
  assert.equal(r.p.data.pointerArmed, false);
  r.p.handlePointerTarget('date-m-2');
  assert.equal(r.p.data.dateMode, 'main');
  assert.equal(r.p.data.dateIso, '2026-02-24');

  // Open day grid -> page 1 (17-28日) -> switch to page 0 (1-16日) -> pick day 8.
  r.p.handlePointerTarget('date-pick-day');
  assert.equal(r.p.data.dateMode, 'day');
  assert.equal(r.p.data.dateDayPage, 1);
  assert.equal(r.p.data.pointerArmed, false);
  r.p.handlePointerTarget('date-day-page');
  assert.equal(r.p.data.dateDayPage, 0);
  r.p.handlePointerTarget('date-d-8');
  assert.equal(r.p.data.dateMode, 'main');
  assert.equal(r.p.data.dateIso, '2026-02-08');

  // Commit date -> saves draft and returns to summary.
  r.p.handlePointerTarget('date-ok');
  await flush();
  assert.equal(r.p.data.resultView, 'summary');
  assert.equal(r.p.data.bill.expenseDate, '2026-02-08');
  assert.equal(r.counts().draftSaves, 1);
  assert.equal(r.savedDraftPayloads[0].values.expenseDate, '2026-02-08');
});

test('category, currency and account pickers load reviewOptions, paginate, allow clearing account and persist drafts', async t => {
  const r = page(); t.after(() => r.p.onUnload()); await r.p.onReady(); await r.p.capture();
  await flush(); // let preloaded reviewOptions resolve
  assert.equal(r.counts().optionLoads, 1);

  // Category: 12 items -> 2 pages. Turn to page 2 and pick '旅行' (travel).
  await r.p.handlePointerTarget('field-category');
  assert.equal(r.p.data.resultView, 'choice');
  assert.equal(r.p.data.choiceTotalPages, 2);
  assert.equal(r.p.data.pointerArmed, false);
  r.p.handlePointerTarget('choice-next');
  assert.equal(r.p.data.choicePage, 1);
  assert.equal(r.p.data.pointerArmed, false);
  const travelCard = r.p.data.choiceCards.find(c => c.value === 'travel');
  assert.ok(travelCard);
  r.p.handlePointerTarget(travelCard.id);
  await flush();
  assert.equal(r.p.data.resultView, 'summary');
  assert.equal(r.p.data.bill.category, '旅行');

  // Currency: pick USD.
  await r.p.handlePointerTarget('field-currencyCode');
  const usdCard = r.p.data.choiceCards.find(c => c.value === 'USD');
  r.p.handlePointerTarget(usdCard.id);
  await flush();
  assert.equal(r.p.data.bill.currencyCode, 'USD');

  // Account: pick ACCOUNT_1, then reopen and clear it.
  await r.p.handlePointerTarget('field-account');
  assert.ok(r.p.data.choiceFooter.some(f => f.id === 'choice-clear'));
  r.p.handlePointerTarget(r.p.data.choiceCards[0].id);
  await flush();
  assert.equal(r.p.data.bill.account, '常用支付卡');
  assert.equal(r.savedDraftPayloads.at(-1).values.accountId, ACCOUNT_1);

  await r.p.handlePointerTarget('field-account');
  r.p.handlePointerTarget('choice-clear');
  await flush();
  assert.equal(r.p.data.bill.account, '');
  assert.equal(r.savedDraftPayloads.at(-1).values.accountId, '');
});

test('pointer stays responsive across consecutive dwell edits and confirm without re-querying Ink nodes at 60Hz', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const r = page(); t.after(() => r.p.onUnload());
  let queryCalls = 0;
  r.p.querySelector = sel => {
    queryCalls++;
    if (sel === '#bill-screen') return { clientWidth: 480, clientHeight: 352 };
    return null;
  };
  await r.p.onReady(); await r.p.capture();
  await flush();
  // First dwell edit: category -> food (餐饮).
  r.movePointerTo(376, 130); // #field-category
  r.dwellStill(1100);
  assert.equal(r.p.data.resultView, 'choice');
  assert.equal(r.p.data.pointerArmed, false);
  r.movePointerTo(64, 112); // #choice-0 (餐饮)
  r.dwellStill(1100);
  await flush();
  assert.equal(r.p.data.resultView, 'summary');
  assert.equal(r.p.data.resultState, 'pending');
  assert.equal(r.p.data.bill.category, '餐饮');
  assert.equal(r.p.data.pointerArmed, false);
  const queriesAfterFirstEdit = queryCalls;

  // Second consecutive dwell action: move head to confirm (#action-confirm) and dwell 1s.
  r.movePointerTo(122, 318);
  assert.equal(r.p.data.pointerArmed, true);
  assert.equal(r.p.data.pointerFocus, 'action-confirm');
  r.dwellStill(1100);
  assert.equal(r.p.data.resultState, 'confirmed');
  // 60Hz gyroscope readings must never query Ink DOM nodes.
  assert.equal(queryCalls, queriesAfterFirstEdit);
});

const spoken = (...parts) => ({ results: parts.map(([transcript, isFinal = true]) => Object.assign([{ transcript }], { isFinal })) });

test('merchant and note fields both keep voice input via lexical SpeechRecognition with strict AI field scoping and draft save', async t => {
  const speech = { starts: 0, stops: 0, aborts: 0, start() { this.starts++; }, stop() { this.stops++; }, abort() { this.aborts++; } };
  const r = page({
    lexicalSpeechOnly: true,
    speechFactory: () => speech,
    correct: async (values, transcript, options) => ({
      values: { ...values, amount: '9999', [options.targetField]: options.targetField === 'merchant' ? '西友本八幡店' : '团队聚餐报销' },
      changedFields: ['amount', options.targetField],
      warnings: [],
      fieldOutcome: 'matched',
    }),
  });
  t.after(() => r.p.onUnload());
  await r.p.onReady(); await r.p.capture();

  // Edit merchant via voice.
  const merchantRun = r.p.handlePointerTarget('field-merchant');
  assert.equal(r.p.data.resultView, 'voice');
  assert.equal(r.p.data.voiceField, 'merchant');
  assert.equal(r.p.data.pointerArmed, false);
  // Staying still in voice view never triggers stop/cancel.
  r.dwellStill(2500);
  assert.equal(speech.stops, 0);
  assert.equal(speech.aborts, 0);
  speech.onresult(spoken(['西友本八幡店', true]));
  r.p.handlePointerTarget('voice-stop');
  speech.onend();
  await merchantRun;
  await flush();
  assert.equal(r.correctionCalls[0].targetField, 'merchant');
  assert.equal(r.p.data.bill.merchant, '西友本八幡店');
  assert.equal(r.p.data.bill.amountText, '1,234.25'); // amount tampering ignored

  // Edit note via voice.
  const noteRun = r.p.handlePointerTarget('field-note');
  assert.equal(r.p.data.resultView, 'voice');
  assert.equal(r.p.data.voiceField, 'note');
  speech.onresult(spoken(['团队聚餐要走报销', true]));
  r.p.handlePointerTarget('voice-stop');
  speech.onend();
  await noteRun;
  await flush();
  assert.equal(r.correctionCalls[1].targetField, 'note');
  assert.equal(r.p.data.bill.note, '团队聚餐报销');
  assert.equal(r.counts().draftSaves, 2);
});

test('Backspace cancels sub-editors back to summary without leaving page, and ArrowUp re-centers and disarms dwell', async t => {
  const speech = { starts: 0, stops: 0, aborts: 0, start() { this.starts++; }, stop() { this.stops++; }, abort() { this.aborts++; } };
  const r = page({ speechFactory: () => speech });
  t.after(() => r.p.onUnload());
  await r.p.onReady(); await r.p.capture();

  // Voice Backspace cancels back to summary.
  const voiceRun = r.p.handlePointerTarget('field-note');
  const back1 = key('Backspace');
  r.p.onKeyUp(back1);
  assert.equal(back1.prevented, true);
  await voiceRun;
  assert.equal(speech.aborts, 1);
  assert.equal(r.p.data.billVisible, true);
  assert.equal(r.p.data.resultView, 'summary');

  // Keypad Backspace cancels back to summary.
  r.p.handlePointerTarget('field-amount');
  const back2 = key('Backspace');
  r.p.onKeyUp(back2);
  assert.equal(back2.prevented, true);
  assert.equal(r.p.data.resultView, 'summary');

  // Arm pointer, then press ArrowUp -> re-centers and disarms dwell.
  r.movePointerTo(120, 120);
  assert.equal(r.p.data.pointerArmed, true);
  const up = key('ArrowUp');
  r.p.onKeyUp(up);
  assert.equal(up.prevented, true);
  assert.equal(r.p.data.pointerArmed, false);
});

test('long-pressing temple (touch wakeup clickAiAssist or held Enter/GlobalHook >= 500ms) re-centers pointer without confirming', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const r = page(); t.after(() => r.p.onUnload());
  await r.p.onReady();
  // During camera preview, touch wakeup is NOT intercepted.
  const previewWake = { keyword: 'clickAiAssist', prevented: false, preventDefault() { this.prevented = true; } };
  assert.equal(r.p.onVoiceWakeup(previewWake), false);
  assert.equal(previewWake.prevented, false);

  await r.p.capture();
  // Move pointer onto action-confirm (bottom left) so accidental confirm would be immediately visible.
  r.movePointerTo(122, 318);
  assert.equal(r.p.data.pointerArmed, true);
  assert.equal(r.p.data.pointerFocus, 'action-confirm');

  // 1) Rokid Glasses touch wakeup (clickAiAssist) intercepts default action and re-centers pointer.
  const touchWake = { keyword: 'clickAiAssist', prevented: false, preventDefault() { this.prevented = true; } };
  assert.equal(r.p.onVoiceWakeup(touchWake), true);
  assert.equal(touchWake.prevented, true);
  assert.equal(r.p.data.pointerX, 240);
  assert.equal(r.p.data.pointerY, 176);
  assert.equal(r.p.data.pointerArmed, false);
  assert.equal(r.p.data.resultState, 'pending');
  assert.match(r.p.data.resultMessage, /指针已回正/);

  // Voice wakeup keyword ("乐奇") is NOT intercepted.
  const voiceWake = { keyword: '乐奇', prevented: false, preventDefault() { this.prevented = true; } };
  assert.equal(r.p.onVoiceWakeup(voiceWake), false);
  assert.equal(voiceWake.prevented, false);

  // 2) Holding Enter >= 500ms re-centers pointer and releasing Enter does NOT trigger confirm.
  r.movePointerTo(122, 318);
  assert.equal(r.p.data.pointerArmed, true);
  assert.equal(r.p.data.pointerFocus, 'action-confirm');
  r.p.onKeyDown(key('Enter'));
  t.mock.timers.tick(500);
  assert.equal(r.p.data.pointerX, 240);
  assert.equal(r.p.data.pointerY, 176);
  assert.equal(r.p.data.pointerArmed, false);
  const upAfterLong = key('Enter');
  r.p.onKeyUp(upAfterLong);
  assert.equal(upAfterLong.prevented, true);
  assert.equal(r.p.data.resultState, 'pending');

  // 3) Holding GlobalHook >= 500ms also re-centers pointer; short GlobalHook does not confirm.
  r.movePointerTo(122, 318);
  r.p.onKeyDown(key('GlobalHook'));
  t.mock.timers.tick(200);
  r.p.onKeyUp(key('GlobalHook'));
  assert.equal(r.p.data.resultState, 'pending');
  assert.notEqual(r.p.data.pointerX, 240);
  r.p.onKeyDown(key('GlobalHook'));
  t.mock.timers.tick(500);
  assert.equal(r.p.data.pointerX, 240);
  assert.equal(r.p.data.pointerY, 176);
  assert.equal(r.p.data.pointerArmed, false);
  r.p.onKeyUp(key('GlobalHook'));
  assert.equal(r.p.data.resultState, 'pending');

  // 3b) Holding Enter when OS fires clickAiAssist before 500ms still swallows the trailing Enter keyup.
  r.movePointerTo(122, 318);
  r.p.onKeyDown(key('Enter'));
  t.mock.timers.tick(300);
  const midWake = { keyword: 'clickAiAssist', prevented: false, preventDefault() { this.prevented = true; } };
  assert.equal(r.p.onVoiceWakeup(midWake), true);
  assert.equal(midWake.prevented, true);
  assert.equal(r.p.data.pointerX, 240);
  const upAfterWake = key('Enter');
  r.p.onKeyUp(upAfterWake);
  assert.equal(upAfterWake.prevented, true);
  assert.equal(r.p.data.resultState, 'pending');

  // 4) Short tap Enter (< 500ms) still confirms hovered target normally.
  r.movePointerTo(122, 318);
  r.p.onKeyDown(key('Enter'));
  t.mock.timers.tick(100);
  r.p.onKeyUp(key('Enter'));
  assert.equal(r.p.data.resultState, 'confirmed');
});

test('if saving a field edit fails, clicking confirm retries saving before returning to preview', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let saveAttempts = 0;
  const r = page({
    saveDraft: async payload => {
      if (++saveAttempts === 1) throw new Error('NETWORK_ERROR');
      return { receiptId: payload.receiptId, revision: 1, values: payload.values, requestKey: payload.requestKey, saved: true };
    },
  });
  t.after(() => r.p.onUnload());
  await r.p.onReady(); await r.p.capture();
  r.p.handlePointerTarget('field-amount');
  r.p.handlePointerTarget('num-clear');
  r.p.handlePointerTarget('num-5');
  r.p.handlePointerTarget('num-0');
  r.p.handlePointerTarget('num-ok');
  await flush();
  assert.equal(r.p.data.bill.amountText, '50');
  assert.equal(r.p.data.resultState, 'failed');
  assert.match(r.p.data.resultMessage, /写入知产失败/);
  assert.equal(await r.p.confirmResult(), true);
  assert.equal(saveAttempts, 2);
  assert.equal(r.p.data.resultState, 'confirmed');
  t.mock.timers.tick(1200);
  await flush();
  assert.equal(r.p.data.captureState, 'previewing');
});

test('discarding deletes receipt from Flow Ledger, stops gyroscope and reopens preview; failure stays retryable', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let attempts = 0;
  const r = page({
    discardReceipt: async () => {
      if (++attempts === 1) throw new Error('DISCARD_ENDPOINT_UNAVAILABLE');
      return { discarded: true };
    },
  });
  t.after(() => r.p.onUnload()); await r.p.onReady(); await r.p.capture();
  assert.equal(await r.p.discardResult(), false);
  assert.equal(r.p.data.resultState, 'failed');
  assert.equal(r.p.data.resultMessage, '后端尚未部署放弃接口，请更新后端后重试');
  assert.equal(await r.p.discardResult(), true);
  assert.equal(r.counts().discards, 2);
  assert.deepEqual(r.discardedIds, [DEFAULT_RECEIPT_ID, DEFAULT_RECEIPT_ID]);
  assert.equal(r.p.data.resultState, 'discarded');
  t.mock.timers.tick(1200);
  await flush();
  assert.equal(r.p.data.billVisible, false);
  assert.equal(r.p.data.captureState, 'previewing');
});

test('missing Gyroscope pauses pointer gracefully while direct tap editing and confirm remain usable', async t => {
  const r = page({ missingGyro: true });
  t.after(() => r.p.onUnload());
  await r.p.onReady(); await r.p.capture();
  assert.equal(r.p.data.pointerPaused, true);
  assert.ok(r.p.data.pointerError);
  r.p.onTargetTap(tapTarget('field-amount'));
  assert.equal(r.p.data.resultView, 'amount');
  r.p.onTargetTap(tapTarget('num-cancel'));
  assert.equal(r.p.data.resultView, 'summary');
  r.advance(1000);
  assert.equal(r.p.onTargetTap(tapTarget('action-confirm')), true);
  assert.equal(r.p.data.resultState, 'confirmed');
});

test('hiding or unloading stops gyroscope, cancels return timer and aborts in-flight discard cleanly', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pendingDelete = deferred();
  let aborted = false;
  const r = page({
    discardReceipt: (_, { signal }) => {
      signal.addEventListener('abort', () => { aborted = true; });
      return pendingDelete.promise;
    },
  });
  await r.p.onReady(); await r.p.capture();
  assert.equal(r.counts().gyroStarts, 1);
  const run = r.p.discardResult();
  r.p.onUnload();
  assert.equal(aborted, true);
  assert.ok(r.counts().gyroStops >= 1);
  const count = r.counts().updates;
  pendingDelete.resolve({ discarded: true });
  assert.equal(await run, false);
  t.mock.timers.tick(20000);
  assert.equal(r.counts().updates, count);
  assert.equal(r.counts().requests, 1);
});

test('the live ImageCapture.takePhoto JPEG stays visible during recognition with its bytes and MIME', async t => {
  const recognition = deferred(); const bytes = new Uint8Array([10, 20, 30]);
  const r = page({ liveTakePhoto: async () => new Blob([bytes], { type: 'image/jpeg' }), recognize: photo => { assert.equal(photo.mimeType, 'image/jpeg'); assert.deepEqual(new Uint8Array(photo.data), bytes); return recognition.promise; } });
  t.after(() => r.p.onUnload()); await r.p.onReady(); const pending = r.p.capture(); await flush();
  assert.equal(r.p.data.recognitionState, 'recognizing'); assert.equal(r.p.data.message, '正在识别账单…'); assert.equal(r.p.data.busy, true);
  assert.equal(r.p.data.photoVisible, true); assert.equal(r.decoded[0].type, 'image/jpeg');
  assert.deepEqual(new Uint8Array(await r.decoded[0].arrayBuffer()), bytes);
  recognition.resolve(result()); assert.equal(await pending, true); assert.equal(r.p.data.billVisible, true); assert.equal(r.p.data.photoVisible, false);
});

test('a real candidate with only an amount shows no synthetic date, merchant, currency, category or account', async t => {
  const r = page({ recognize: async () => ({ status: 200, receiptId: DEFAULT_RECEIPT_ID, body: { amount: '42.00', expenseDate: '', currencyCode: '', merchant: '', warnings: ['unconfirmed'] } }) });
  t.after(() => r.p.onUnload()); await r.p.onReady(); assert.equal(await r.p.capture(), true);
  assert.equal(r.p.data.billVisible, true); assert.equal(r.p.data.bill.amountText, '42.00');
  for (const field of ['currencySymbol', 'merchant', 'expenseDate', 'currencyCode', 'category', 'account']) assert.equal(r.p.data.bill[field], '');
  assert.equal(r.p.data.resultNotice, '');
});

test('history-autofilled recognition response displays Chinese category label, account name and autofill warning', async t => {
  const r = page({
    recognize: async () => ({
      status: 200,
      receiptId: DEFAULT_RECEIPT_ID,
      body: {
        amount: '880',
        expenseDate: '2026-11-18',
        currencyCode: 'JPY',
        merchant: 'LAWSON 渋谷店',
        category: 'groceries',
        accountId: ACCOUNT_1,
        accountName: '常用支付卡',
        warnings: [
          '请对照原图核对金额、日期、币种和商户，分类由你选择。',
          '已参考过往近似单据（lawson渋谷店）补全币种、分类、支付账户，请对照原图核对。',
        ],
      },
    }),
  });
  t.after(() => r.p.onUnload());
  await r.p.onReady();
  assert.equal(await r.p.capture(), true);
  assert.equal(r.p.data.billVisible, true);
  assert.equal(r.p.data.bill.merchant, 'LAWSON 渋谷店');
  assert.equal(r.p.data.bill.amountText, '880');
  assert.equal(r.p.data.bill.currencyCode, 'JPY');
  assert.equal(r.p.data.bill.category, '日用');
  assert.equal(r.p.data.bill.account, '常用支付卡');
  assert.equal(r.p.data.resultNotice, '已参考过往近似单据（lawson渋谷店）补全币种、分类、支付账户，请对照原图核对。');
  assert.equal(r.p.data.resultState, 'pending');
});

test('the recognized bill retains its private archive identifier and clears it when leaving', async t => {
  const r = page(); t.after(() => r.p.onUnload());
  await r.p.onReady(); assert.equal(await r.p.capture(), true); assert.equal(r.p.data.receiptId, DEFAULT_RECEIPT_ID);
  assert.equal(r.p.data.bill.merchant, '测试商户'); r.p.onHide(); assert.equal(r.p.data.receiptId, '');
});

test('the shutter stays inactive while the automatic preview is still acquiring a stream', async t => {
  const acquisition = deferred(); const r = page({ requestStream: () => acquisition.promise }); t.after(() => r.p.onUnload());
  const opening = r.p.onReady(); assert.equal(await r.p.capture(), false); r.p.onKeyUp(key('Enter')); assert.equal(r.counts().shots, 0);
  r.p.onKeyDown(key('Enter')); acquisition.resolve(r.stream()); assert.equal(await opening, true);
  assert.equal(await r.p.onKeyUp(key('Enter')), false); assert.equal(r.counts().shots, 0);
  r.p.onKeyDown(key('Enter')); assert.equal(await r.p.onKeyUp(key('Enter')), true); assert.equal(r.counts().shots, 1);
});

test('returning while an old stream is pending opens a fresh preview after the stale stream is stopped', async t => {
  const acquisition = deferred(); let calls = 0;
  const r = page({ requestStream: () => ++calls === 1 ? acquisition.promise : r.stream() }); t.after(() => r.p.onUnload());
  const opening = r.p.onReady(); await flush(); r.p.onHide(); r.p.onShow(); acquisition.resolve(r.stream());
  assert.equal(await opening, false); await flush(); assert.equal(r.counts().requests, 2); assert.equal(r.counts().stops, 1);
  assert.equal(r.p.data.captureState, 'previewing'); assert.equal(r.counts().shots, 0);
});

test('unloading before permission resolves stops the late stream without updating the page', async () => {
  const acquisition = deferred(); const r = page({ requestStream: () => acquisition.promise });
  const pending = r.p.onReady(); await flush(); r.p.onUnload(); const count = r.counts().updates;
  acquisition.resolve(r.stream()); assert.equal(await pending, false); assert.equal(r.counts().stops, 1); assert.equal(r.counts().updates, count);
});

test('cancelled live capture cannot recognize a late photo and resumes preview on return', async t => {
  const exposure = deferred(); const r = page({ liveTakePhoto: () => exposure.promise }); t.after(() => r.p.onUnload());
  await r.p.onReady(); const pending = r.p.capture(); r.p.onHide(); r.p.onShow(); assert.equal(r.counts().requests, 1);
  exposure.resolve(new Blob([new Uint8Array([1, 2, 3])], { type: 'image/jpeg' })); assert.equal(await pending, false); await flush();
  assert.equal(r.counts().requests, 2); assert.equal(r.counts().recognitions, 0); assert.equal(r.p.data.billVisible, false);
});

test('a cancelled recognition cannot replace the fresh preview after returning', async t => {
  const recognition = deferred(); const r = page({ recognize: () => recognition.promise }); t.after(() => r.p.onUnload());
  await r.p.onReady(); const pending = r.p.capture(); await flush(); r.p.onHide(); await r.p.onShow();
  assert.equal(r.counts().requests, 2); recognition.resolve(result()); assert.equal(await pending, false);
  assert.equal(r.p.data.billVisible, false); assert.equal(r.p.data.captureState, 'previewing'); assert.equal(r.p.data.busy, false);
});

test('unloading during recognition closes late decoded pixels and produces no late UI updates', async () => {
  const recognition = deferred(), decode = deferred(); let closes = 0;
  const r = page({ recognize: () => recognition.promise, decode: () => decode.promise });
  await r.p.onReady(); const pending = r.p.capture(); await flush(); r.p.onUnload(); const count = r.counts().updates;
  decode.resolve({ width: 2016, height: 1512, close() { closes++; } }); recognition.resolve(result());
  assert.equal(await pending, false); await flush(); assert.equal(closes, 1); assert.equal(r.canvasCalls.length, 0); assert.equal(r.counts().updates, count);
});

test('recognition failure keeps the photo for retry and never substitutes a success bill', async t => {
  let calls = 0; const r = page({ recognize: async () => ++calls === 1 ? { status: 504 } : result() }); t.after(() => r.p.onUnload());
  await r.p.onReady(); assert.equal(await r.p.capture(), false); assert.equal(r.p.data.canRetry, true); assert.equal(r.p.data.billVisible, false);
  assert.match(r.p.data.message, /识别超时/); assert.ok(r.p.controller.snapshot().photo);
  assert.equal(await r.p.retry(), true); assert.equal(r.counts().shots, 1); assert.equal(r.counts().recognitions, 2); assert.equal(r.p.data.billVisible, true);
});

test('preview and live-capture failures are visible, retryable and never reach recognition', async () => {
  for (const overrides of [{ missingURL: true }, { requestStream: async () => { throw new Error('Permission denied'); } }, { missingImageCapture: true, missingCamera: true }, { grabFrameOnly: true, missingCanvas: true, missingCamera: true }, { liveTakePhoto: async () => { throw { code: 'CAMERA_BUSY', message: 'Camera busy' }; } }]) {
    const r = page(overrides); await r.p.onReady(); if (r.p.data.captureState === 'previewing') await r.p.capture();
    assert.equal(r.p.data.canRetry, true); assert.equal(r.p.data.billVisible, false); assert.equal(r.counts().recognitions, 0); assert.ok(r.p.data.message);
    r.p.onUnload();
  }
});

test('saved authorization fast-path opens live preview without an extra checking round-trip', async t => {
  let authorizeCalls = 0;
  const r = page({
    api: { hasSavedAuthorization: () => true },
    authorize: async () => { authorizeCalls++; return true; },
  });
  t.after(() => r.p.onUnload());
  assert.equal(await r.p.onReady(), true);
  assert.equal(authorizeCalls, 0);
  assert.equal(r.p.data.bindingState, 'bound');
  assert.equal(r.p.data.captureState, 'previewing');
  assert.equal(r.counts().requests, 1);
});

test('real Rokid glasses runtime (lexical ImageCapture without globalThis.ImageCapture or Canvas) uses live takePhoto with 4:3 2688x2016 preview and never falls back to wx.takePhoto', async t => {
  assert.ok(source.includes('object-fit="contain"'));
  let recognized = null;
  const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);
  const r = page({
    lexicalImageCaptureOnly: true,
    missingCanvas: true,
    liveTakePhoto: async () => new Blob([bytes], { type: 'image/jpeg' }),
    recognize: async photo => { recognized = photo; return result(); },
  });
  t.after(() => r.p.onUnload());
  assert.equal(r.configuredAeWarmupMs(), 800);
  await r.p.onReady();
  assert.deepEqual(r.streamConstraints[0], { audio: false, video: { width: { ideal: 2688 }, height: { ideal: 2016 }, frameRate: { ideal: 15 } } });
  assert.equal(await r.p.capture(), true);
  assert.equal(r.counts().shots, 1);
  assert.equal(r.counts().grabShots, 0);
  assert.equal(r.counts().nativeShots, 0);
  assert.equal(r.counts().recognitions, 1);
  assert.deepEqual(r.events.slice(0, 3), [{ livePhotoTrackState: 'live' }, 'stop', 'revoke']);
  assert.equal(recognized.mimeType, 'image/jpeg');
  assert.deepEqual(new Uint8Array(recognized.data), bytes);
  assert.equal(r.p.data.billVisible, true);
});

test('capture page configures 800ms AE warmup before triggering live ImageCapture.takePhoto', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const r = page({ lexicalImageCaptureOnly: true, missingCanvas: true, aeWarmupMs: 800 });
  t.after(() => r.p.onUnload());
  await r.p.onReady();
  r.advance(150);
  const pending = r.p.capture();
  assert.equal(r.counts().shots, 0);
  assert.equal(r.p.data.captureState, 'capturing');
  r.advance(650);
  t.mock.timers.tick(650);
  assert.equal(await pending, true);
  assert.equal(r.counts().shots, 1);
  assert.equal(r.counts().nativeShots, 0);
  assert.equal(r.p.data.billVisible, true);
});

test('glasses runtime without ImageCapture falls back to wx default takePhoto and recognizes the receipt', async t => {
  let recognizedMime = '';
  const r = page({
    missingImageCapture: true,
    recognize: async photo => { recognizedMime = photo.mimeType; return result(); },
  });
  t.after(() => r.p.onUnload());
  await r.p.onReady();
  assert.deepEqual(r.streamConstraints[0], { audio: false, video: { width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 10 } } });
  assert.equal(await r.p.capture(), true);
  assert.equal(r.counts().shots, 0); assert.equal(r.counts().nativeShots, 1); assert.equal(r.counts().recognitions, 1);
  assert.deepEqual(r.nativeOptions, [{ quality: 'high', mode: 'default', enableSystemPreview: false }]);
  assert.deepEqual(r.events.slice(0, 3), ['stop', 'revoke', { nativeTakePhoto: { quality: 'high', mode: 'default', enableSystemPreview: false } }]);
  assert.equal(recognizedMime, 'image/webp');
  assert.equal(r.p.data.billVisible, true);
});

test('a trailing keyup after a fast shutter failure cannot hide the error by reopening preview', async t => {
  const r = page({ liveTakePhoto: async () => { throw new Error('Camera busy'); } }); t.after(() => r.p.onUnload());
  await r.p.onReady(); assert.equal(await r.p.capture(), false); const message = r.p.data.message;
  await r.p.onKeyUp(key('Enter')); assert.equal(r.counts().requests, 1); assert.equal(r.p.data.message, message); assert.equal(r.p.data.canRetry, true);
});

test('old video callbacks cannot stop or relabel a new automatic preview', async t => {
  const r = page(); t.after(() => r.p.onUnload()); await r.p.onReady(); const old = r.p.data.previewSession;
  r.p.onHide(); await r.p.onShow(); assert.equal(r.p.previewPlaying({ target: { dataset: { session: old } } }), false);
  assert.equal(r.p.previewError({ target: { dataset: { session: old } }, detail: { message: 'stale' } }), false);
  assert.equal(r.p.data.captureState, 'previewing');
});

test('host return clears the camera, gyroscope and bill while leaving the host back action available and keeping recognized receipt intact', async () => {
  for (const phase of ['preview', 'bill']) {
    const r = page(); await r.p.onReady(); if (phase === 'bill') await r.p.capture();
    const event = key('Backspace'); r.p.onKeyUp(event); assert.equal(event.prevented, false);
    assert.equal(r.p.data.billVisible, false); assert.equal(r.p.recognition.snapshot().result, null); assert.equal(r.counts().stops, 1);
    assert.equal(r.counts().discards, 0);
    if (phase === 'bill') assert.ok(r.counts().gyroStops >= 1);
    r.p.onUnload();
  }
});

test('unbound entry shows the phone code before camera access and cancels binding when hidden', async () => {
  let notify, signal, closes = 0; const pending = deferred();
  const r = page({ authorization: callback => { notify = callback; }, authorize: options => { signal = options.signal; return pending.promise; }, close: () => closes++ });
  const run = r.p.onReady();
  await flush();
  notify({ state: 'pending', userCode: 'ABCD-EFGH', verificationUri: 'https://ledger.zcorw.xyz/receipt-devices' });
  assert.equal(r.p.data.authorizationVisible, true); assert.equal(r.p.data.authorizationCode, 'ABCD-EFGH'); assert.equal(r.p.data.bindingState, 'binding');
  assert.equal(r.counts().requests, 0); assert.equal(await r.p.capture(), false); assert.equal(r.counts().shots, 0); assert.equal(r.counts().recognitions, 0);
  r.p.onHide(); assert.equal(signal.aborted, true); assert.equal(r.p.data.authorizationVisible, false); assert.equal(r.p.data.authorizationCode, '');
  notify({ state: 'pending', userCode: 'LATE-CODE', verificationUri: 'https://ledger.zcorw.xyz/receipt-devices' }); assert.equal(r.p.data.authorizationVisible, false);
  pending.resolve(true); assert.equal(await run, false); assert.equal(r.counts().requests, 0); r.p.onUnload(); assert.equal(closes, 1);
});

test('approval opens preview once and a press begun during binding cannot take a photo', async t => {
  let notify, bindings = 0; const approval = deferred();
  const r = page({ authorization: callback => { notify = callback; }, authorize: () => { bindings++; return approval.promise; } }); t.after(() => r.p.onUnload());
  r.p.onShow(); const run = r.p.onReady(); r.p.onReady(); r.p.onShow(); await flush(); assert.equal(bindings, 1);
  notify({ state: 'pending', userCode: 'ABCD-EFGH', verificationUri: 'https://ledger.zcorw.xyz/receipt-devices' }); r.p.onKeyDown(key('Enter'));
  approval.resolve(true); assert.equal(await run, true); assert.equal(r.p.data.bindingState, 'bound'); assert.equal(r.p.data.authorizationVisible, false); assert.equal(r.p.data.authorizationCode, '');
  assert.equal(r.counts().requests, 1); assert.equal(await r.p.onKeyUp(key('Enter')), false); assert.equal(r.counts().shots, 0);
  r.p.onKeyDown(key('Enter')); assert.equal(await r.p.onKeyUp(key('Enter')), true); assert.equal(r.counts().shots, 1);
});

test('returning during binding ignores old completion and waits for the new approval', async t => {
  const first = deferred(), second = deferred(); const signals = [];
  const r = page({ authorize: options => { signals.push(options.signal); return signals.length === 1 ? first.promise : second.promise; } }); t.after(() => r.p.onUnload());
  const old = r.p.onReady(); await flush(); r.p.onHide(); const current = r.p.onShow(); await flush(); assert.equal(signals[0].aborted, true);
  first.resolve(true); assert.equal(await old, false); assert.equal(r.counts().requests, 0); assert.equal(r.p.data.bindingState, 'checking');
  second.resolve(true); assert.equal(await current, true); assert.equal(r.counts().requests, 1);
});

test('unloading during binding aborts and ignores a late approval without page updates', async () => {
  const approval = deferred(); let signal;
  const r = page({ authorize: options => { signal = options.signal; return approval.promise; } });
  const run = r.p.onReady(); await flush(); r.p.onUnload(); const updates = r.counts().updates; assert.equal(signal.aborted, true);
  approval.resolve(true); assert.equal(await run, false); assert.equal(r.counts().updates, updates); assert.equal(r.counts().requests, 0);
});

test('binding failures keep the camera closed and retry binding before preview', async () => {
  for (const code of ['DEVICE_ACCESS_DENIED', 'DEVICE_CODE_EXPIRED', 'NETWORK_ERROR', 'AUTH_STORAGE_FAILED']) {
    let calls = 0; const r = page({ authorize: async () => { if (++calls === 1) throw new Error(code); return true; } });
    assert.equal(await r.p.onReady(), false); assert.equal(r.p.data.bindingState, 'failed'); assert.equal(r.p.data.canRetry, true); assert.ok(r.p.data.message);
    assert.equal(r.counts().requests, 0); assert.equal(r.counts().shots, 0); assert.equal(await r.p.retry(), true);
    assert.equal(calls, 2); assert.equal(r.p.data.bindingState, 'bound'); assert.equal(r.counts().requests, 1); r.p.onUnload();
  }
});

test('a revoked grant discards the photo and requires binding again before reopening camera', async t => {
  let bindings = 0; const r = page({ authorize: async () => { bindings++; return true; }, recognize: async () => ({ status: 401 }) }); t.after(() => r.p.onUnload());
  await r.p.onReady(); assert.equal(await r.p.capture(), false); assert.equal(r.p.data.bindingState, 'failed'); assert.match(r.p.data.message, /绑定已失效/);
  assert.equal(r.p.controller.snapshot().photo, null); assert.equal(r.p.data.photoVisible, false); assert.equal(r.p.data.canRetry, true);
  assert.equal(await r.p.retry(), true); assert.equal(bindings, 2); assert.equal(r.counts().requests, 2); assert.equal(r.counts().shots, 1);
});

test('retaking after recognition failure releases the old photo and opens a fresh preview', async t => {
  const r = page({ recognize: async () => { throw new Error('RECEIPT_NOT_FOUND'); } }); t.after(() => r.p.onUnload());
  await r.p.onReady(); assert.equal(await r.p.capture(), false); assert.match(r.p.data.message, /未识别到账单/);
  assert.equal(await r.p.retake(), true); assert.equal(r.p.controller.snapshot().photo, null); assert.equal(r.p.data.captureState, 'previewing'); assert.equal(r.counts().requests, 2);
});
