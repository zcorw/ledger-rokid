import { adaptReceiptResponse } from './receipt-candidate.js';

const KNOWN_ERROR_CODES = [
  'RECEIPT_ARCHIVE_FAILED', 'AUTH_REQUIRED', 'AUTH_STORAGE_UNAVAILABLE', 'AUTH_STORAGE_FAILED',
  'RATE_LIMITED', 'TIMEOUT', 'INVALID_RESULT', 'NETWORK_ERROR', 'BACKEND_UNAVAILABLE',
  'BACKEND_REDIRECT', 'BACKEND_CONFIG', 'BACKEND_NOT_CONFIGURED', 'RUNTIME_UNSUPPORTED',
  'DEVICE_ENDPOINT_UNAVAILABLE', 'DEVICE_ACCESS_DENIED', 'DEVICE_CODE_EXPIRED', 'DEVICE_CODE_USED',
  'DEVICE_RATE_LIMIT', 'IMAGE_TOO_LARGE', 'IMAGE_ENCODING_UNSUPPORTED', 'IMAGE_ENCODING_FAILED',
  'RECEIPT_NOT_FOUND', 'RECEIPT_PROVIDER_CONFIG', 'RECEIPT_PROVIDER_LIMIT', 'RECEIPT_PROVIDER_ERROR',
  'RECEIPT_CONNECTION', 'RECEIPT_TIMEOUT', 'RECEIPT_INVALID_RESULT', 'RECEIPT_INCOMPLETE',
  'RECEIPT_REFUSED', 'RECEIPT_INTERRUPTED',
];
const RECOVERABLE_SYNC_ERRORS = ['TIMEOUT', 'NETWORK_ERROR', 'BACKEND_UNAVAILABLE'];
const UUID_PATTERN = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

const makeKey = () => {
  if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID();
  const hex = () => Math.floor(Math.random() * 0x10000).toString(16).padStart(4, '0');
  return `${hex()}${hex()}-${hex()}-4${hex().slice(1)}-${((8 + Math.floor(Math.random() * 4)).toString(16))}${hex().slice(1)}-${hex()}${hex()}${hex()}`;
};

export function createReceiptRecognitionController({ recognize, notify = () => {} } = {}) {
  if (typeof recognize !== 'function') throw new Error('RECOGNIZER_REQUIRED');
  let generation = 0, closed = false, busy = false, active = null;
  let state = 'idle', result = null, error = '', progress = null;
  let pendingSync = null;
  const snapshot = () => ({
    state,
    busy,
    error,
    progress: progress ? { ...progress } : null,
    pendingReceiptId: pendingSync?.receiptId || '',
    result: result ? { ...result, values: { ...result.values }, missingFields: [...result.missingFields], warnings: [...result.warnings] } : null,
  });
  const emit = () => { if (!closed) notify(snapshot()); };
  return {
    snapshot,
    async run(photo) {
      if (closed || busy || !(photo?.data instanceof ArrayBuffer) || !photo.data.byteLength) return false;
      const current = ++generation;
      const controller = new AbortController(); active = controller;
      const samePhoto = pendingSync && (pendingSync.photo === photo || pendingSync.data === photo.data);
      const requestKey = samePhoto ? pendingSync.requestKey : makeKey();
      const resumeReceiptId = samePhoto && UUID_PATTERN.test(pendingSync.receiptId || '') ? pendingSync.receiptId : '';
      pendingSync = { photo, data: photo.data, requestKey, receiptId: resumeReceiptId };
      busy = true; state = 'recognizing'; result = null; error = '';
      progress = {
        phase: resumeReceiptId ? 'polling' : 'starting',
        stage: resumeReceiptId ? 'resuming' : 'starting',
        label: resumeReceiptId ? '正在同步后端识别进度…' : '正在识别账单…',
        progress: resumeReceiptId ? 35 : 5,
        elapsedMs: 0,
        pollCount: 0,
        receiptId: resumeReceiptId,
      };
      emit();
      try {
        const response = await recognize(photo, {
          signal: controller.signal,
          requestKey,
          ...(resumeReceiptId ? { resumeReceiptId } : {}),
          onProgress: next => {
            if (closed || current !== generation || !next || typeof next !== 'object') return;
            const receiptId = UUID_PATTERN.test(next.receiptId || '') ? next.receiptId : (pendingSync?.receiptId || '');
            if (receiptId && pendingSync) pendingSync.receiptId = receiptId;
            progress = {
              phase: String(next.phase || 'recognizing'),
              stage: String(next.stage || 'recognizing'),
              label: String(next.label || '正在识别账单…'),
              progress: Number.isFinite(next.progress) ? Math.max(0, Math.min(100, Math.round(next.progress))) : (progress?.progress ?? 0),
              elapsedMs: Number.isFinite(next.elapsedMs) ? Math.max(0, Math.round(next.elapsedMs)) : 0,
              pollCount: Number.isFinite(next.pollCount) ? Math.max(0, Math.round(next.pollCount)) : 0,
              receiptId,
            };
            emit();
          },
        });
        if (closed || current !== generation) return false;
        const candidate = adaptReceiptResponse(response?.status, response?.body);
        if (!candidate.ok) throw new Error(candidate.code);
        const receiptId = UUID_PATTERN.test(response.receiptId || '') ? response.receiptId : (pendingSync?.receiptId || '');
        pendingSync = null;
        result = { ...candidate, ...(receiptId ? { receiptId } : {}) };
        progress = { ...(progress || {}), phase: 'recognized', stage: 'recognized', label: '识别完成', progress: 100, receiptId };
        state = 'recognized';
        return true;
      } catch (failure) {
        if (!closed && current === generation) {
          state = 'failed';
          error = KNOWN_ERROR_CODES.includes(failure?.message) ? failure.message : 'RECOGNITION_FAILED';
          const failedReceiptId = UUID_PATTERN.test(failure?.receiptId || '') ? failure.receiptId : (pendingSync?.receiptId || '');
          if (RECOVERABLE_SYNC_ERRORS.includes(error) && pendingSync) {
            pendingSync.receiptId = failedReceiptId;
          } else {
            pendingSync = null;
          }
          progress = null;
        }
        return false;
      } finally {
        if (!closed && current === generation) { active = null; busy = false; emit(); }
      }
    },
    cancel() {
      if (closed) return;
      generation++; busy = false; state = 'idle'; result = null; error = ''; progress = null; pendingSync = null; emit();
      active?.abort(); active = null;
    },
    close() { closed = true; generation++; active?.abort(); active = null; busy = false; state = 'closed'; result = null; error = ''; progress = null; pendingSync = null; },
  };
}
