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
import { scopeFieldResult } from '../aiui/lib/field-review.js';
import { createDraftSaver } from '../aiui/lib/receipt-draft.js';
const source = await readFile(new URL('../aiui/pages/capture/index.ink', import.meta.url), 'utf8');
const script = source.match(/<script setup>([\s\S]*?)<\/script>/)[1].replace(/^import .*;$/gm, '').replace('export default', 'return');
const deferred = () => { let resolve; const promise = new Promise(yes => { resolve = yes; }); return { promise, resolve }; };
const DEFAULT_RECEIPT_ID = 'e4f82d1a-00d4-40d3-a25c-302f55d1f331';
const result = (receiptId = DEFAULT_RECEIPT_ID) => ({ status: 200, receiptId, body: { amount: '1234.25', expenseDate: '2026-11-13', currencyCode: 'JPY', merchant: '测试商户', warnings: [] } });
const flush = () => new Promise(resolve => setImmediate(resolve));
function key(code, repeat = false) { return { code, repeat, prevented: false, preventDefault() { this.prevented = true; } }; }
function page(overrides = {}) {
  let requests = 0, shots = 0, grabShots = 0, nativeShots = 0, recognitions = 0, discards = 0, corrections = 0, draftSaves = 0, stops = 0, updates = 0, urlCount = 0, time = 1000, videoPlays = 0;
  let configuredAeWarmupMs = null;
  const events = [], revoked = [], decoded = [], canvasCalls = [], streams = [], nativeOptions = [], streamConstraints = [], discardedIds = [], correctionCalls = [], savedDraftPayloads = [];
  function stream() {
    const track = { readyState: 'live', stop() { stops++; this.readyState = 'ended'; events.push('stop'); } };
    const value = { getTracks: () => [track], getVideoTracks: () => [track] }; streams.push(value); return value;
  }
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
    return { values: { ...values, note: '整理后：' + transcript }, changedFields: ['note'], warnings: [], fieldOutcome: 'matched' };
  };
  const saveDraft = async (payload, options) => {
    draftSaves++; savedDraftPayloads.push(payload);
    if (overrides.saveDraft) return overrides.saveDraft(payload, options);
    return { receiptId: payload.receiptId, revision: payload.expectedRevision + 1, values: payload.values, requestKey: payload.requestKey, saved: true };
  };
  const getDraft = async (receiptId, options) => overrides.getDraft ? overrides.getDraft(receiptId, options) : { receiptId, revision: 0, values: null, requestKey: null, saved: false };
  const apiFactory = options => ({
    authorize: callOptions => { overrides.authorization?.(options.notifyAuthorization); return overrides.authorize ? overrides.authorize(callOptions) : Promise.resolve(true); },
    recognize, discardReceipt, correct, saveDraft, getDraft, close: () => overrides.close?.(), ...overrides.api,
  });
  const p = new Function('wx', 'createViewfinderController', 'encodeFrameToJpeg', 'readImageBlob', 'createPhotoDisplayController', 'createReceiptRecognitionController', 'createReceiptApi', 'createReceiptCredentialStore', 'presentBill', 'createVoiceReview', 'scopeFieldResult', 'createDraftSaver', 'ImageCapture', 'SpeechRecognition', 'globalThis', 'Date', 'console', script)(wx, options => { configuredAeWarmupMs = options.aeWarmupMs; return createViewfinderController({ ...options, now: () => time, aeWarmupMs: overrides.aeWarmupMs ?? 0 }); }, encodeFrameToJpeg, readImageBlob, createPhotoDisplayController, createReceiptRecognitionController, apiFactory, createReceiptCredentialStore, presentBill, createVoiceReview, scopeFieldResult, createDraftSaver, lexicalImageCapture, lexicalSpeech, environment, { now: () => time }, overrides.hostConsole || { log() {} });
  p.setData = function(value, callback) { const apply = () => { updates++; Object.assign(this.data, value); callback?.call(this); }; if ((overrides.deferBill && value.billVisible === true) || (overrides.deferPreview && Object.hasOwn(value, 'previewUrl'))) queueMicrotask(apply); else apply(); };
  p.onLoad();
  return { p, events, revoked, decoded, canvasCalls, stream, nativeOptions, streamConstraints, discardedIds, correctionCalls, savedDraftPayloads, configuredAeWarmupMs: () => configuredAeWarmupMs, videoPlays: () => videoPlays, advance(ms) { time += ms; }, counts: () => ({ requests, shots, grabShots, nativeShots, recognitions, discards, corrections, draftSaves, stops, updates }) };
}

test('opening the agent automatically previews after ready, without exposing a photo', async t => {
  const r = page(); t.after(() => r.p.onUnload()); r.p.onShow(); assert.equal(r.counts().requests, 0);
  r.p.onKeyUp(key('Enter')); assert.equal(r.counts().shots, 0);
  assert.equal(await r.p.onReady(), true); assert.equal(r.counts().requests, 1); assert.equal(r.p.data.captureState, 'previewing');
  assert.equal(r.p.data.entryHint, '距票面约50cm平放，单击拍照'); assert.equal(r.p.data.message, ''); assert.equal(r.p.data.busy, false);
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

test('the agent launches into capture and declares CAMERA and RECORD_AUDIO permissions for voice notes', async () => {
  const config = JSON.parse(await readFile(new URL('../aiui/app.json', import.meta.url), 'utf8'));
  assert.deepEqual(config.pages, ['pages/capture/index']); assert.deepEqual(config.permissions, ['CAMERA', 'RECORD_AUDIO']);
  assert.doesNotMatch(source, /语音修改|headNavigation|submitBill/);
});

test('one explicit activation captures, recognizes and displays read-only bill with confirm/discard actions', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const r = page(); t.after(() => r.p.onUnload()); await r.p.onReady();
  r.p.onKeyDown(key('Enter')); const tap = r.p.capture(); const duplicate = r.p.onKeyUp(key('Enter'));
  assert.equal(await tap, true); await duplicate;
  assert.deepEqual(r.events.slice(0, 3), [{ livePhotoTrackState: 'live' }, 'stop', 'revoke']);
  assert.equal(r.counts().shots, 1); assert.equal(r.counts().grabShots, 0); assert.equal(r.counts().nativeShots, 0); assert.equal(r.counts().recognitions, 1); assert.equal(r.counts().requests, 1);
  assert.equal(r.p.data.billVisible, true); assert.equal(r.p.data.bill.amountText, '1,234.25'); assert.equal(r.p.data.bill.currencySymbol, '¥');
  assert.equal(r.p.data.bill.merchant, '测试商户'); assert.equal(r.p.data.bill.expenseDate, '2026-11-13'); assert.equal(r.p.data.bill.currencyCode, 'JPY');
  assert.equal(r.p.data.selectedAction, 'confirm');
  assert.equal(r.p.data.resultState, 'pending');
  assert.equal(r.p.data.resultCountdown, 10);
  assert.equal(r.p.data.resultMessage, '10秒后自动记为未入账单据');
  assert.equal(r.p.controller.snapshot().photo, null); assert.equal(r.p.data.previewUrl, ''); assert.equal(r.p.data.photoVisible, false);
  assert.equal(await r.p.capture(), false);
  assert.equal(r.counts().shots, 1);
});

test('confirming keeps the recognized receipt in Flow Ledger without deleting and reopens preview after brief feedback', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const r = page(); t.after(() => r.p.onUnload()); await r.p.onReady(); await r.p.capture();
  r.p.onKeyDown(key('Enter'));
  assert.equal(r.p.onKeyUp(key('Enter')), true);
  assert.equal(r.counts().discards, 0);
  assert.equal(r.p.data.resultState, 'confirmed');
  assert.equal(r.p.data.resultCountdown, 0);
  assert.equal(r.p.data.resultMessage, '已记为未入账单据，即将返回取景…');
  // Duplicate presses while transitioning are ignored.
  assert.equal(r.p.confirmResult(), false);
  assert.equal(await r.p.discardResult(), false);
  t.mock.timers.tick(1200);
  await flush();
  assert.equal(r.p.data.billVisible, false);
  assert.equal(r.p.data.captureState, 'previewing');
  assert.equal(r.counts().requests, 2);
});

test('10 seconds of inactivity automatically records as unposted receipt and returns to live preview', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const r = page(); t.after(() => r.p.onUnload()); await r.p.onReady(); await r.p.capture();
  assert.equal(r.p.data.resultCountdown, 10);
  for (let i = 0; i < 5; i++) t.mock.timers.tick(1000);
  assert.equal(r.p.data.resultState, 'pending');
  assert.equal(r.p.data.resultCountdown, 5);
  assert.equal(r.p.data.resultMessage, '5秒后自动记为未入账单据');
  for (let i = 0; i < 4; i++) t.mock.timers.tick(1000);
  assert.equal(r.p.data.resultState, 'pending');
  assert.equal(r.p.data.resultCountdown, 1);
  t.mock.timers.tick(1000);
  assert.equal(r.p.data.resultState, 'confirmed');
  assert.equal(r.p.data.resultMessage, '已自动记为未入账单据，即将返回取景…');
  assert.equal(r.counts().discards, 0);
  t.mock.timers.tick(1200);
  await flush();
  assert.equal(r.p.data.billVisible, false);
  assert.equal(r.p.data.captureState, 'previewing');
  assert.equal(r.counts().requests, 2);
});

test('temple swipe cycles confirm, note and discard, deduplicates axis aliases and resets 10s inactivity timer', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const r = page(); t.after(() => r.p.onUnload()); await r.p.onReady(); await r.p.capture();
  for (let i = 0; i < 7; i++) t.mock.timers.tick(1000);
  assert.equal(r.p.data.resultCountdown, 3);
  const swipe = key('ArrowRight');
  r.p.onKeyUp(swipe);
  assert.equal(swipe.prevented, true);
  assert.equal(r.p.data.selectedAction, 'note');
  assert.equal(r.p.data.resultCountdown, 10);
  // Axis alias within 200ms is ignored.
  r.advance(20);
  r.p.onKeyUp(key('ArrowDown'));
  assert.equal(r.p.data.selectedAction, 'note');
  // Next swipe moves to discard.
  r.advance(250);
  r.p.onKeyUp(key('ArrowRight'));
  assert.equal(r.p.data.selectedAction, 'discard');
  // Swiping left returns to note, then confirm.
  r.advance(250);
  r.p.onKeyUp(key('ArrowLeft'));
  assert.equal(r.p.data.selectedAction, 'note');
  r.advance(250);
  r.p.onKeyUp(key('ArrowLeft'));
  assert.equal(r.p.data.selectedAction, 'confirm');
});

test('discarding deletes the receipt from Flow Ledger, stops auto-confirm and reopens preview', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const r = page(); t.after(() => r.p.onUnload()); await r.p.onReady(); await r.p.capture();
  r.p.onKeyUp(key('ArrowLeft'));
  assert.equal(r.p.data.selectedAction, 'discard');
  r.p.onKeyDown(key('Enter'));
  assert.equal(await r.p.onKeyUp(key('Enter')), true);
  assert.equal(r.counts().discards, 1);
  assert.deepEqual(r.discardedIds, [DEFAULT_RECEIPT_ID]);
  assert.equal(r.p.data.resultState, 'discarded');
  assert.equal(r.p.data.resultMessage, '已放弃，未记录到知产，即将返回取景…');
  t.mock.timers.tick(1200);
  await flush();
  assert.equal(r.p.data.billVisible, false);
  assert.equal(r.p.data.captureState, 'previewing');
  assert.equal(r.counts().requests, 2);
});

const spoken = (...parts) => ({ results: parts.map(([transcript, isFinal = true]) => Object.assign([{ transcript }], { isFinal })) });

test('voice note button records via lexical SpeechRecognition, pauses countdown, organizes note via AI and saves draft to Flow Ledger', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const speech = { starts: 0, stops: 0, aborts: 0, start() { this.starts++; }, stop() { this.stops++; }, abort() { this.aborts++; } };
  const r = page({
    lexicalSpeechOnly: true,
    speechFactory: () => speech,
    correct: async values => ({
      values: { ...values, amount: '9999', note: '团队聚餐报销' },
      changedFields: ['amount', 'note'],
      warnings: [],
      fieldOutcome: 'matched',
    }),
  });
  t.after(() => r.p.onUnload());
  await r.p.onReady(); await r.p.capture();
  // Move focus from confirm -> note and press Enter.
  r.p.onKeyUp(key('ArrowRight'));
  assert.equal(r.p.data.selectedAction, 'note');
  r.p.onKeyDown(key('Enter'));
  const voiceRun = r.p.onKeyUp(key('Enter'));
  assert.equal(speech.starts, 1);
  assert.equal(r.p.data.voiceActive, true);
  assert.equal(r.p.data.voiceState, 'listening');
  assert.equal(r.p.data.selectedAction, 'stop');
  // Countdown is paused while recording: advancing 15s must not auto-confirm.
  for (let i = 0; i < 15; i++) t.mock.timers.tick(1000);
  assert.equal(r.p.data.billVisible, true);
  assert.equal(r.p.data.voiceActive, true);
  // Live interim + final speech updates transcript without submitting early.
  speech.onresult(spoken(['和同事一起吃的团队聚餐', false]));
  assert.equal(r.p.data.voiceTranscript, '和同事一起吃的团队聚餐');
  assert.equal(r.counts().corrections, 0);
  // Manual stop flushes final transcript.
  r.advance(1000);
  r.p.onKeyDown(key('Enter'));
  assert.equal(r.p.onKeyUp(key('Enter')), true);
  assert.equal(speech.stops, 1);
  assert.equal(r.p.data.voiceState, 'stopping');
  speech.onresult(spoken(['和同事一起吃的团队聚餐，要走报销', true]));
  speech.onend();
  await voiceRun;
  await flush();
  // AI correction is scoped strictly to note (amount tampering ignored) and persisted via saveDraft.
  assert.equal(r.counts().corrections, 1);
  assert.equal(r.correctionCalls[0].targetField, 'note');
  assert.equal(r.counts().draftSaves, 1);
  assert.equal(r.savedDraftPayloads[0].receiptId, DEFAULT_RECEIPT_ID);
  assert.equal(r.savedDraftPayloads[0].values.note, '团队聚餐报销');
  assert.equal(r.savedDraftPayloads[0].values.amount, '1234.25');
  assert.equal(r.p.data.voiceActive, false);
  assert.equal(r.p.data.bill.note, '团队聚餐报销');
  assert.equal(r.p.data.bill.amountText, '1,234.25');
  assert.equal(r.p.data.resultNotice, '备注已写入：团队聚餐报销');
  assert.equal(r.p.data.resultState, 'pending');
  assert.equal(r.p.data.selectedAction, 'confirm');
  assert.equal(r.p.data.resultCountdown, 10);
});

test('cancelling voice note via Backspace or Cancel returns to result screen without modifying note or leaving page', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const speech = { starts: 0, stops: 0, aborts: 0, start() { this.starts++; }, stop() { this.stops++; }, abort() { this.aborts++; } };
  const r = page({ speechFactory: () => speech });
  t.after(() => r.p.onUnload());
  await r.p.onReady(); await r.p.capture();
  const voiceRun = r.p.startVoiceNote();
  assert.equal(r.p.data.voiceActive, true);
  const back = key('Backspace');
  r.p.onKeyUp(back);
  assert.equal(back.prevented, true);
  await voiceRun;
  assert.equal(speech.aborts, 1);
  assert.equal(r.p.data.billVisible, true);
  assert.equal(r.p.data.voiceActive, false);
  assert.equal(r.p.data.bill.note, '');
  assert.equal(r.counts().corrections, 0);
  assert.equal(r.counts().draftSaves, 0);
  assert.match(r.p.data.resultMessage, /已取消语音备注/);
});

test('if saving the AI-organized note fails, clicking confirm retries saving before returning to preview', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let saveAttempts = 0;
  const speech = { start() {}, stop() {}, abort() {} };
  const r = page({
    speechFactory: () => speech,
    saveDraft: async payload => {
      if (++saveAttempts === 1) throw new Error('NETWORK_ERROR');
      return { receiptId: payload.receiptId, revision: 1, values: payload.values, requestKey: payload.requestKey, saved: true };
    },
  });
  t.after(() => r.p.onUnload());
  await r.p.onReady(); await r.p.capture();
  const voiceRun = r.p.startVoiceNote();
  r.advance(1000);
  r.p.stopVoiceNote();
  speech.onresult(spoken(['买咖啡', true]));
  speech.onend();
  await voiceRun;
  await flush();
  assert.equal(r.p.data.bill.note, '整理后：买咖啡');
  assert.equal(r.p.data.resultState, 'failed');
  assert.match(r.p.data.resultMessage, /写入知产失败/);
  // Auto-confirm stays paused while failed.
  for (let i = 0; i < 15; i++) t.mock.timers.tick(1000);
  assert.equal(r.p.data.billVisible, true);
  // Clicking confirm retries saveDraft and succeeds.
  r.advance(1000);
  assert.equal(await r.p.confirmResult(), true);
  assert.equal(saveAttempts, 2);
  assert.equal(r.p.data.resultState, 'confirmed');
  assert.match(r.p.data.resultMessage, /备注已保存/);
  t.mock.timers.tick(1200);
  await flush();
  assert.equal(r.p.data.captureState, 'previewing');
});

test('discard failure pauses auto-confirm, displays actionable error and allows retry or confirm', async t => {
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
  // Countdown must stay paused so failed discard never silently auto-confirms.
  t.mock.timers.tick(15000);
  assert.equal(r.p.data.billVisible, true);
  assert.equal(r.p.data.resultState, 'failed');
  // Retrying discard succeeds and returns to preview.
  r.advance(1000);
  assert.equal(await r.p.discardResult(), true);
  assert.equal(r.p.data.resultState, 'discarded');
  t.mock.timers.tick(1200);
  await flush();
  assert.equal(r.p.data.captureState, 'previewing');
});

test('hiding or unloading cancels countdown, return timer and in-flight discard cleanly', async t => {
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
  const run = r.p.discardResult();
  r.p.onUnload();
  assert.equal(aborted, true);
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

test('history-autofilled recognition response displays Chinese category label, account name and autofill warning on read-only result screen', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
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
        accountId: '550e8400-e29b-41d4-a716-446655440000',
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
  assert.equal(r.p.data.selectedAction, 'confirm');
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

test('host return clears the camera and bill while leaving the host back action available and keeping recognized receipt intact', async () => {
  for (const phase of ['preview', 'bill']) {
    const r = page(); await r.p.onReady(); if (phase === 'bill') await r.p.capture();
    const event = key('Backspace'); r.p.onKeyUp(event); assert.equal(event.prevented, false);
    assert.equal(r.p.data.billVisible, false); assert.equal(r.p.recognition.snapshot().result, null); assert.equal(r.counts().stops, 1);
    assert.equal(r.counts().discards, 0);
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
