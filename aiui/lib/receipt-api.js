import { createReceiptCredentialStore } from './receipt-credential-store.js';

export const receiptApiConfig = Object.freeze({ baseUrl: 'https://ledger.zcorw.xyz', prefix: '/api/v1/receipt-devices' });
const MAX_RESPONSE_BYTES = 16_384;
const UUID_PATTERN = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const PROVIDER_ERROR_CODES = ['RECEIPT_PROVIDER_CONFIG', 'RECEIPT_PROVIDER_LIMIT', 'RECEIPT_PROVIDER_ERROR', 'RECEIPT_CONNECTION', 'RECEIPT_TIMEOUT', 'RECEIPT_INVALID_RESULT', 'RECEIPT_INCOMPLETE', 'RECEIPT_REFUSED', 'RECEIPT_INTERRUPTED'];
const POLL_BUDGET_MS = 150_000;
const MAX_TRANSIENT_POLL_ERRORS = 6;
const error = code => new Error(code);
const isUuid = value => UUID_PATTERN.test(value || '');
const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
const makeRequestKey = () => {
  if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID();
  const hex = () => Math.floor(Math.random() * 0x10000).toString(16).padStart(4, '0');
  return `${hex()}${hex()}-${hex()}-4${hex().slice(1)}-${((8 + Math.floor(Math.random() * 4)).toString(16))}${hex().slice(1)}-${hex()}${hex()}${hex()}`;
};
const check = signal => { if (signal?.aborted) throw error('CANCELLED'); };
const originalImage = async photo => {
  if (!(photo?.data instanceof ArrayBuffer) || !photo.data.byteLength) throw error('IMAGE_ENCODING_FAILED');
  if (photo.data.byteLength > 8 * 1024 * 1024) throw error('IMAGE_TOO_LARGE');
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(photo.mimeType)) throw error('IMAGE_ENCODING_UNSUPPORTED');
  return photo;
};

function wait(ms, signal) {
  return new Promise((resolve, reject) => {
    check(signal);
    const stop = () => { clearTimeout(timer); signal?.removeEventListener('abort', stop); reject(error('CANCELLED')); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', stop); resolve(); }, ms);
    signal?.addEventListener('abort', stop, { once: true });
  });
}

async function boundedJson(response, signal, maxBytes = MAX_RESPONSE_BYTES) {
  const declared = Number(response.headers?.get?.('content-length'));
  if (declared > maxBytes || !String(response.headers?.get?.('content-type') || '').toLowerCase().includes('application/json')) {
    try { await response.body?.cancel?.(); } catch {}
    throw error(declared > maxBytes || response.status < 400 ? 'INVALID_RESULT' : 'BACKEND_UNAVAILABLE');
  }
  if (typeof response.body?.getReader !== 'function' || typeof TextDecoder !== 'function') throw error('RUNTIME_UNSUPPORTED');
  const reader = response.body.getReader(), decoder = new TextDecoder('utf-8', { fatal: true });
  let length = 0, text = '';
  try {
    while (true) {
      check(signal); const { done, value } = await reader.read(); check(signal);
      if (done) break;
      if (!(value instanceof Uint8Array) || (length += value.byteLength) > maxBytes) throw error('INVALID_RESULT');
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    const value = JSON.parse(text);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw error('INVALID_RESULT');
    return value;
  } catch (failure) {
    try { await reader.cancel(); } catch {}
    if (failure?.message === 'CANCELLED') throw failure;
    throw error('INVALID_RESULT');
  } finally { reader.releaseLock?.(); }
}

export function createReceiptApi({ fetchImpl = (...args) => globalThis.fetch(...args), encodePhoto = originalImage, notifyAuthorization = () => {}, now = Date.now, sleep = wait, config = receiptApiConfig, credentialStore = createReceiptCredentialStore() } = {}) {
  const origin = new URL(config.baseUrl);
  if (origin.protocol !== 'https:' || origin.username || origin.password || origin.search || origin.hash || !['', '/'].includes(origin.pathname)) throw error('BACKEND_CONFIG');
  const base = origin.origin + config.prefix;
  let credential = null, loaded = false, authorizationRun = 0, closed = false;
  const active = signal => { check(signal); if (closed) throw error('CANCELLED'); };
  const valid = value => value && value.version === 1 && value.resource === base && value.scope === 'receipt:recognize' && /^[A-Za-z0-9_-]{43}$/.test(value.accessToken) && (value.expiresAt === null || (typeof value.expiresAt === 'string' && Number.isFinite(Date.parse(value.expiresAt)) && Date.parse(value.expiresAt) > now()));
  let needsSave = false;
  function persist() {
    if (needsSave) { credentialStore.write(base, JSON.stringify(credential)); needsSave = false; }
  }
  function forget() {
    credential = null; needsSave = false; loaded = false;
    credentialStore.remove(base); loaded = true;
  }
  function restore() {
    if (loaded) return;
    const raw = credentialStore.read(base);
    if (raw === null || raw === undefined || raw === '') { loaded = true; return; }
    let saved;
    try { if (typeof raw === 'string' && raw.length <= 1024) saved = JSON.parse(raw); } catch {}
    if (valid(saved)) { credential = saved; loaded = true; }
    else forget();
  }

  async function request(path, { signal, timeout = 15_000, maxResponseBytes = MAX_RESPONSE_BYTES, ...options } = {}) {
    active(signal);
    if (typeof globalThis.AbortController !== 'function') throw error('RUNTIME_UNSUPPORTED');
    const controller = new AbortController(); let timedOut = false;
    const abort = () => controller.abort(); signal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeout);
    try {
      const response = await fetchImpl(base + path, { ...options, credentials: 'omit', redirect: 'error', cache: 'no-store', timeout, signal: controller.signal });
      active(signal);
      if (response.redirected || (response.url && new URL(response.url).href !== base + path)) throw error('BACKEND_REDIRECT');
      const body = response.status === 204 ? null : await boundedJson(response, controller.signal, maxResponseBytes);
      active(signal);
      const receiptId = response.headers?.get?.('X-Receipt-Id');
      return { status: response.status, body, ...(/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(receiptId || '') ? { receiptId } : {}) };
    } catch (failure) {
      if (closed || signal?.aborted) throw error('CANCELLED');
      if (timedOut) throw error('TIMEOUT');
      if (['INVALID_RESULT', 'RUNTIME_UNSUPPORTED', 'BACKEND_REDIRECT', 'BACKEND_UNAVAILABLE'].includes(failure?.message)) throw failure;
      throw error('NETWORK_ERROR');
    } finally { clearTimeout(timer); signal?.removeEventListener('abort', abort); }
  }

  const json = (value, signal) => ({ method: 'POST', signal, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value) });
  function authorizationError(response) {
    const code = response.body?.error?.code;
    if (['DEVICE_ACCESS_DENIED', 'DEVICE_CODE_EXPIRED', 'DEVICE_RATE_LIMIT', 'DEVICE_CODE_USED'].includes(code)) return error(code);
    return error(response.status === 404 ? 'DEVICE_ENDPOINT_UNAVAILABLE' : response.status === 429 ? 'RATE_LIMITED' : 'AUTH_REQUIRED');
  }

  async function authorized(signal) {
    active(signal); restore();
    if (valid(credential)) { persist(); return credential.accessToken; }
    if (credential) forget();
    const current = ++authorizationRun;
    try {
      const started = await request('/pairings', json({ deviceName: 'Rokid' }, signal));
      if (started.status !== 201) throw authorizationError(started);
      const pairing = started.body, expiresAt = Date.parse(pairing.expiresAt);
      let verification;
      try { verification = new URL(pairing.verificationUri); } catch { throw error('INVALID_RESULT'); }
      if (!/^[A-Za-z0-9_-]{43}$/.test(pairing.deviceCode) || !/^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/.test(pairing.userCode) || verification.origin !== origin.origin || verification.username || verification.password || verification.pathname !== '/receipt-devices' || verification.search || verification.hash || !Number.isFinite(expiresAt) || expiresAt <= now() || expiresAt > now() + 11 * 60_000) throw error('INVALID_RESULT');
      let interval = Number(pairing.interval);
      if (!Number.isFinite(interval) || interval < 3 || interval > 30) throw error('INVALID_RESULT');
      if (current === authorizationRun) notifyAuthorization({ state: 'pending', userCode: pairing.userCode, verificationUri: verification.href, expiresAt: pairing.expiresAt });
      while (now() < expiresAt) {
        await sleep(interval * 1000, signal); check(signal);
        if (current !== authorizationRun) throw error('CANCELLED');
        const response = await request('/pairings/token', json({ deviceCode: pairing.deviceCode }, signal));
        if (response.status === 202 && response.body.status === 'authorization_pending') continue;
        if (response.status === 429) { interval = Math.min(30, interval + 2); continue; }
        if (response.status !== 200) throw authorizationError(response);
        const grant = response.body;
        const saved = { version: 1, resource: base, accessToken: grant.accessToken, scope: grant.scope, expiresAt: grant.expiresAt };
        if (grant.tokenType !== 'Bearer' || !valid(saved)) throw error('INVALID_RESULT');
        active(signal); if (current !== authorizationRun) throw error('CANCELLED');
        credential = saved; needsSave = true; persist();
        return credential.accessToken;
      }
      throw error('DEVICE_CODE_EXPIRED');
    } finally { if (current === authorizationRun) notifyAuthorization({ state: 'idle' }); }
  }

  return {
    async capabilities({ signal } = {}) {
      const token = await authorized(signal); active(signal);
      const response = await request('/capabilities', { signal, headers: { Authorization: 'Bearer ' + token } });
      if (response.status === 401) { forget(); throw error('AUTH_REQUIRED'); }
      if (response.status !== 200 || typeof response.body.canCreateExpenses !== 'boolean') throw error('INVALID_RESULT');
      const uri = new URL(response.body.authorizationUri);
      if (uri.origin !== origin.origin || uri.username || uri.password || uri.hash || uri.pathname !== '/receipt-devices' || uri.search !== '?device=' + response.body.deviceId || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(response.body.deviceId || '')) throw error('INVALID_RESULT');
      return response.body;
    },
    async confirmReceipt(payload, { signal } = {}) {
      const token = await authorized(signal); active(signal);
      const response = await request('/receipt-confirmations', { ...json(payload, signal), headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token } });
      if (response.status === 401) { forget(); throw error('AUTH_REQUIRED'); }
      return response;
    },
    async getConfirmation(requestKey, receiptId, { signal } = {}) {
      const token = await authorized(signal); active(signal);
      const response = await request('/receipt-confirmations/' + encodeURIComponent(requestKey) + '?receiptId=' + encodeURIComponent(receiptId), { signal, headers: { Authorization: 'Bearer ' + token } });
      if (response.status === 401) { forget(); throw error('AUTH_REQUIRED'); }
      if (response.status !== 200) throw error(response.body?.error?.code || 'CONFIRMATION_UNKNOWN');
      return response.body;
    },
    async saveDraft(payload, { signal } = {}) {
      const token = await authorized(signal); active(signal);
      const response = await request('/receipt-drafts', { ...json(payload, signal), headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token } });
      if (response.status === 401) { forget(); throw error('AUTH_REQUIRED'); }
      if (response.status !== 200) throw error(response.body?.error?.code || 'DRAFT_FAILED');
      return response.body;
    },
    async getDraft(receiptId, { signal } = {}) {
      const token = await authorized(signal); active(signal);
      const response = await request('/receipt-drafts/' + encodeURIComponent(receiptId), { signal, headers: { Authorization: 'Bearer ' + token } });
      if (response.status === 401) { forget(); throw error('AUTH_REQUIRED'); }
      if (response.status !== 200) throw error(response.body?.error?.code || 'DRAFT_FAILED');
      return response.body;
    },
    async reviewOptions({ signal } = {}) {
      const token = await authorized(signal); active(signal);
      const response = await request('/review-options', { signal, maxResponseBytes: 1_048_576, headers: { Authorization: 'Bearer ' + token } });
      if (response.status === 401) { forget(); throw error('AUTH_REQUIRED'); }
      if (response.status === 404) throw error('REVIEW_OPTIONS_UNAVAILABLE');
      if (response.status !== 200) throw error(response.body?.error?.code || 'REVIEW_OPTIONS_UNAVAILABLE');
      return response.body;
    },
    async correct(values, transcript, { signal, targetField } = {}) {
      const token = await authorized(signal); active(signal);
      const response = await request('/review-correction', { ...json({ values, transcript, ...(targetField ? { targetField } : {}) }, signal), timeout: 55_000, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token } });
      if (response.status === 401) { forget(); throw error('AUTH_REQUIRED'); }
      if (response.status !== 200) throw error(response.body?.error?.code || 'CORRECTION_FAILED');
      return response.body;
    },
    hasSavedAuthorization() {
      if (closed) return false;
      try {
        restore();
        if (!valid(credential)) return false;
        persist();
        return true;
      } catch {
        return false;
      }
    },
    async authorize({ signal } = {}) {
      await authorized(signal); active(signal);
      return true;
    },
    async discardReceipt(receiptId, { signal } = {}) {
      if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(receiptId || '')) throw error('RECEIPT_ID_REQUIRED');
      const token = await authorized(signal); active(signal);
      const response = await request('/receipts/' + encodeURIComponent(receiptId), { method: 'DELETE', signal, headers: { Authorization: 'Bearer ' + token } });
      if (response.status === 401 || response.status === 403) { forget(); throw error('AUTH_REQUIRED'); }
      if (response.status === 204) return { discarded: true };
      const code = response.body?.error?.code;
      if (response.status === 404 && code === 'RECEIPT_NOT_FOUND') return { discarded: true };
      if (response.status === 404) throw error('DISCARD_ENDPOINT_UNAVAILABLE');
      if (response.status === 409 && code === 'RECEIPT_ALREADY_LINKED') throw error('RECEIPT_ALREADY_LINKED');
      throw error(code || 'DISCARD_FAILED');
    },
    async recognize(photo, { signal, onProgress, requestKey, resumeReceiptId } = {}) {
      const startedAt = now();
      let lastProgress = 5;
      const report = patch => {
        if (typeof onProgress !== 'function') return;
        const pct = Number.isFinite(patch.progress) ? clamp(Math.round(patch.progress), 0, 100) : lastProgress;
        lastProgress = pct;
        try {
          onProgress({
            phase: patch.phase || 'recognizing',
            stage: patch.stage || 'recognizing',
            label: patch.label || '正在识别账单…',
            progress: pct,
            elapsedMs: Math.max(0, Number.isFinite(patch.elapsedMs) ? Math.round(patch.elapsedMs) : Math.round(now() - startedAt)),
            pollCount: Number.isFinite(patch.pollCount) ? patch.pollCount : 0,
            receiptId: patch.receiptId || '',
          });
        } catch {}
      };
      const mapRecognizeError = (status, body) => {
        const code = body?.error?.code;
        if (code === 'RECEIPT_ARCHIVE_FAILED') return error('RECEIPT_ARCHIVE_FAILED');
        if (status === 503 && code === 'RECEIPT_NOT_CONFIGURED') return error('BACKEND_NOT_CONFIGURED');
        if (PROVIDER_ERROR_CODES.includes(code)) return error(code);
        if (status === 429 || code === 'RECEIPT_RATE_LIMIT' || code === 'RECEIPT_BUSY') return error('RATE_LIMITED');
        if (status === 413) return error('IMAGE_TOO_LARGE');
        if (status === 415 || code === 'RECEIPT_IMAGE_INVALID') return error('IMAGE_ENCODING_FAILED');
        if (code === 'RECEIPT_NOT_FOUND') return error('RECEIPT_NOT_FOUND');
        return null;
      };
      const pollJob = async (token, receiptId, initialJob = null) => {
        const pollStartedAt = now();
        let pollCount = 0;
        let consecutiveErrors = 0;
        let intervalMs = clamp(Number(initialJob?.pollIntervalMs) || 1000, 500, 5000);
        if (initialJob?.status === 'recognized' && initialJob.candidate) {
          report({ phase: 'recognized', stage: 'recognized', label: '识别完成', progress: 100, elapsedMs: initialJob.elapsedMs, pollCount: 0, receiptId });
          return { status: 200, body: initialJob.candidate, receiptId };
        }
        if (initialJob?.status === 'failed') {
          const mapped = mapRecognizeError(200, { error: initialJob.error });
          throw mapped || error('RECOGNITION_FAILED');
        }
        report({
          phase: 'recognizing',
          stage: initialJob?.stage || 'queued',
          label: initialJob?.stageLabel || '后端已收到照片，等待AI识别…',
          progress: Math.max(lastProgress, clamp(Number(initialJob?.progress) || 30, 25, 95)),
          elapsedMs: initialJob?.elapsedMs,
          pollCount: 0,
          receiptId,
        });
        while (now() - pollStartedAt < POLL_BUDGET_MS) {
          await sleep(intervalMs, signal);
          active(signal);
          pollCount++;
          let pollResponse;
          try {
            pollResponse = await request('/receipt-recognition/jobs/' + encodeURIComponent(receiptId), {
              signal,
              timeout: 12_000,
              headers: { Authorization: 'Bearer ' + token },
            });
          } catch (failure) {
            if (['TIMEOUT', 'NETWORK_ERROR', 'BACKEND_UNAVAILABLE'].includes(failure?.message)) {
              consecutiveErrors++;
              if (consecutiveErrors > MAX_TRANSIENT_POLL_ERRORS) {
                failure.receiptId = receiptId;
                throw failure;
              }
              report({
                phase: 'polling',
                stage: 'reconnecting',
                label: `网络波动，正在重新同步状态…（第 ${consecutiveErrors} 次）`,
                progress: lastProgress,
                pollCount,
                receiptId,
              });
              intervalMs = Math.min(3000, 1000 * consecutiveErrors);
              continue;
            }
            throw failure;
          }
          if (pollResponse.status === 401 || pollResponse.status === 403) {
            forget();
            return pollResponse;
          }
          if ([502, 503, 504].includes(pollResponse.status)) {
            consecutiveErrors++;
            if (consecutiveErrors > MAX_TRANSIENT_POLL_ERRORS) {
              const failure = error('BACKEND_UNAVAILABLE');
              failure.receiptId = receiptId;
              throw failure;
            }
            report({
              phase: 'polling',
              stage: 'reconnecting',
              label: `服务繁忙，正在重新同步状态…（第 ${consecutiveErrors} 次）`,
              progress: lastProgress,
              pollCount,
              receiptId,
            });
            intervalMs = Math.min(3000, 1000 * consecutiveErrors);
            continue;
          }
          if (pollResponse.status === 404) {
            throw error(pollResponse.body?.error?.code || 'RECEIPT_NOT_FOUND');
          }
          const job = pollResponse.body;
          if (!job || typeof job !== 'object') throw error('INVALID_RESULT');
          consecutiveErrors = 0;
          if (pollResponse.status === 202 || job.status === 'recognizing') {
            const nextProgress = Math.max(lastProgress, clamp(Number(job.progress) || 35, 30, 95));
            intervalMs = clamp(Number(job.pollIntervalMs) || 1000, 500, 5000);
            report({
              phase: 'recognizing',
              stage: job.stage || 'recognizing',
              label: job.stageLabel || 'AI正在识别票据…',
              progress: nextProgress,
              elapsedMs: Number(job.elapsedMs),
              pollCount,
              receiptId,
            });
            continue;
          }
          if (pollResponse.status === 200 && job.status === 'recognized' && job.candidate && typeof job.candidate === 'object') {
            report({
              phase: 'recognized',
              stage: 'recognized',
              label: '识别完成',
              progress: 100,
              elapsedMs: Number(job.elapsedMs),
              pollCount,
              receiptId,
            });
            return { status: 200, body: job.candidate, receiptId };
          }
          if (pollResponse.status === 200 && job.status === 'failed') {
            const mapped = mapRecognizeError(200, { error: job.error });
            throw mapped || error('RECOGNITION_FAILED');
          }
          throw error('INVALID_RESULT');
        }
        const timedOut = error('TIMEOUT');
        timedOut.receiptId = receiptId;
        throw timedOut;
      };

      report({ phase: 'authorizing', stage: 'authorizing', label: '正在校验设备授权…', progress: 5 });
      const token = await authorized(signal); active(signal);
      if (isUuid(resumeReceiptId)) {
        report({ phase: 'polling', stage: 'resuming', label: '正在同步后端识别进度…', progress: 35, receiptId: resumeReceiptId });
        return await pollJob(token, resumeReceiptId, { stage: 'recognizing', stageLabel: '正在同步后端识别进度…', progress: 35, pollIntervalMs: 500 });
      }
      report({ phase: 'preparing', stage: 'preparing', label: '正在整理照片…', progress: 12 });
      const image = await encodePhoto(photo, { signal }); active(signal);
      const uploadKey = isUuid(requestKey) ? requestKey : makeRequestKey();
      report({ phase: 'uploading', stage: 'uploading', label: '正在上传照片到知产…', progress: 22 });

      const submitJob = () => request('/receipt-recognition/jobs', {
        method: 'POST',
        signal,
        timeout: 30_000,
        headers: {
          Authorization: 'Bearer ' + token,
          'Content-Type': image.mimeType,
          'X-Receipt-Upload': '1',
          'X-Receipt-Request-Key': uploadKey,
        },
        body: image.data,
      });

      let response;
      try {
        response = await submitJob();
      } catch (failure) {
        if (['TIMEOUT', 'NETWORK_ERROR'].includes(failure?.message)) {
          report({ phase: 'uploading', stage: 'uploading-retry', label: '上传响应延迟，正在确认接收状态…', progress: 26 });
          response = await submitJob();
        } else {
          throw failure;
        }
      }

      if (response.status === 404 && !response.body?.error?.code) {
        report({ phase: 'recognizing', stage: 'recognizing', label: 'AI正在识别票据…', progress: 45 });
        const legacy = await request('/receipt-recognition', {
          method: 'POST',
          signal,
          timeout: 55_000,
          headers: { Authorization: 'Bearer ' + token, 'Content-Type': image.mimeType, 'X-Receipt-Upload': '1' },
          body: image.data,
        });
        if (legacy.status === 401 || legacy.status === 403) forget();
        const legacyError = mapRecognizeError(legacy.status, legacy.body);
        if (legacyError) throw legacyError;
        if (legacy.status === 200) report({ phase: 'recognized', stage: 'recognized', label: '识别完成', progress: 100, receiptId: legacy.receiptId || '' });
        return legacy;
      }

      if (response.status === 401 || response.status === 403) {
        forget();
        return response;
      }
      const submitError = mapRecognizeError(response.status, response.body);
      if (submitError) throw submitError;
      const isJobEnvelope = response.status === 202 || ['recognizing', 'recognized', 'failed'].includes(response.body?.status);
      if (isJobEnvelope && isUuid(response.body?.receiptId || response.receiptId)) {
        const receiptId = isUuid(response.body?.receiptId) ? response.body.receiptId : response.receiptId;
        return await pollJob(token, receiptId, response.body);
      }
      return response;
    },
    clear() { authorizationRun++; forget(); notifyAuthorization({ state: 'idle' }); },
    close() { closed = true; credential = null; needsSave = false; authorizationRun++; notifyAuthorization({ state: 'idle' }); },
  };
}
