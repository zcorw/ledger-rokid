import test from 'node:test';
import assert from 'node:assert/strict';
import { createReceiptApi, receiptApiConfig } from '../aiui/lib/receipt-api.js';
const origin = 'https://ledger.zcorw.xyz', prefix = origin + '/api/v1/receipt-devices';
const photo = { data: new Uint8Array([1, 2, 3]).buffer, mimeType: 'image/jpeg' };
const candidate = { amount: '19.88', expenseDate: '2026-11-16', currencyCode: 'CNY', merchant: '真实返回商户', warnings: [] };
const json = (value, status = 200, headers = {}) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json', ...headers } });
function memoryStore(initial = null) {
  let value = initial;
  return { read: () => value, write: (resource, next) => { value = next; }, remove: () => { value = null; } };
}
const saved = (extra = {}) => JSON.stringify({ version: 1, resource: prefix, accessToken: 's'.repeat(43), scope: 'receipt:recognize', expiresAt: null, ...extra });

test('known provider error codes survive transport without exposing raw messages or automatic retries', async () => {
  for (const [status, code] of [[503, 'RECEIPT_PROVIDER_CONFIG'], [429, 'RECEIPT_PROVIDER_LIMIT'], [502, 'RECEIPT_PROVIDER_ERROR'], [502, 'RECEIPT_CONNECTION'], [504, 'RECEIPT_TIMEOUT'], [502, 'RECEIPT_INVALID_RESULT'], [502, 'RECEIPT_INCOMPLETE'], [422, 'RECEIPT_REFUSED']]) {
    let calls = 0;
    const api = createReceiptApi({ credentialStore: memoryStore(saved()), fetchImpl: async () => {
      calls++; return json({ error: { code, message: 'private provider detail' } }, status);
    } });
    await assert.rejects(api.recognize({ data: new ArrayBuffer(3), mimeType: 'image/webp' }), failure => failure.message === code);
    assert.equal(calls, 1); api.close();
  }
});
test('native WebP bytes are uploaded unchanged and the archive identifier stays outside the candidate', async () => {
  const raw = new Uint8Array([82, 73, 70, 70, 1, 2, 3]).buffer;
  const id = 'e4f82d1a-00d4-40d3-a25c-302f55d1f331';
  let upload;
  const api = createReceiptApi({ credentialStore: memoryStore(saved()), fetchImpl: async (url, options) => {
    upload = options; return json(candidate, 200, { 'X-Receipt-Id': id });
  } });
  const response = await api.recognize({ data: raw, mimeType: 'image/webp' });
  assert.equal(upload.body, raw); assert.equal(upload.headers['Content-Type'], 'image/webp');
  assert.equal(response.receiptId, id); assert.deepEqual(response.body, candidate);
});
function fixture(overrides = {}) {
  let clock = Date.parse('2026-11-16T00:00:00Z'), pending = 1, starts = 0;
  const calls = [], states = [], encoded = [];
  const defaultReceiptId = 'e4f82d1a-00d4-40d3-a25c-302f55d1f331';
  let jobPolls = 0;
  const api = createReceiptApi({
    credentialStore: overrides.store || memoryStore(),
    now: () => clock, sleep: async (ms, signal) => { if (signal?.aborted) throw new Error('CANCELLED'); clock += ms; },
    notifyAuthorization: state => states.push(state),
    encodePhoto: async source => { encoded.push(source); return source; },
    fetchImpl: async (url, options) => {
      calls.push({ url, ...options });
      const custom = await overrides.fetch?.(url, options); if (custom) return custom;
      if (url.endsWith('/pairings')) { starts++; return json({ deviceCode: 'd'.repeat(43), userCode: 'ABCD-EFGH', verificationUri: origin + '/receipt-devices', expiresAt: new Date(clock + 600_000).toISOString(), interval: 3 }, 201); }
      if (url.endsWith('/pairings/token')) return pending-- > 0 ? json({ status: 'authorization_pending' }, 202) : json({ accessToken: 's'.repeat(43), tokenType: 'Bearer', scope: 'receipt:recognize', expiresAt: null });
      if (url === prefix + '/receipt-recognition/jobs') {
        jobPolls = 0;
        return json({ receiptId: defaultReceiptId, status: 'recognizing', stage: 'queued', stageLabel: '后端已收到照片，等待AI识别…', progress: 30, pollIntervalMs: 1000, elapsedMs: 0 }, 202, { 'X-Receipt-Id': defaultReceiptId });
      }
      if (url === prefix + '/receipt-recognition/jobs/' + defaultReceiptId) {
        jobPolls++;
        if (jobPolls === 1) return json({ receiptId: defaultReceiptId, status: 'recognizing', stage: 'recognizing', stageLabel: 'AI正在识别票据…', progress: 65, pollIntervalMs: 1000, elapsedMs: 1000 }, 202, { 'X-Receipt-Id': defaultReceiptId });
        return json({ receiptId: defaultReceiptId, status: 'recognized', stage: 'recognized', stageLabel: '识别完成', progress: 100, pollIntervalMs: 0, elapsedMs: 2000, candidate }, 200, { 'X-Receipt-Id': defaultReceiptId });
      }
      assert.equal(url, prefix + '/receipt-recognition'); return json(candidate);
    }, ...overrides.api,
  });
  return { api, calls, states, encoded, advance: ms => { clock += ms; }, starts: () => starts, receiptId: defaultReceiptId };
}
test('entry binding saves authorization without a photo, encoding or recognition upload', async () => {
  const store = memoryStore(), f = fixture({ store });
  assert.equal(await f.api.authorize(), true); assert.ok(store.read()); assert.equal(f.encoded.length, 0);
  assert.deepEqual(f.calls.map(call => call.url), ['/pairings', '/pairings/token', '/pairings/token'].map(path => prefix + path));
  assert.deepEqual(f.states.map(state => state.state), ['pending', 'idle']);
  await f.api.recognize(photo); assert.equal(f.starts(), 1);
  assert.equal(f.calls[3].url, prefix + '/receipt-recognition/jobs');
  assert.equal(f.calls.at(-1).url, prefix + '/receipt-recognition/jobs/' + f.receiptId);
});

test('voice correction sends only the transcript and candidate through the authenticated JSON API', async () => {
  const values = { amount: '614' }, reply = { values, changedFields: [], warnings: [] };
  const f = fixture({ fetch: async url => url.endsWith('/review-correction') ? json(reply) : null });
  assert.deepEqual(await f.api.correct(values, '金额改为614'), reply);
  const call = f.calls.at(-1); assert.equal(call.headers.Authorization, 'Bearer ' + 's'.repeat(43));
  assert.deepEqual(JSON.parse(call.body), { values, transcript: '金额改为614' });
  assert.equal(call.credentials, 'omit'); assert.equal(f.encoded.length, 0);
});

test('scoped requests preserve the target and all choices use the same receipt grant', async () => {
  const accounts = Array.from({ length: 180 }, (_, i) => ({ value: '11111111-1111-4111-8111-' + i.toString().padStart(12, '0'), label: '完整合成账户名称'.repeat(10) + i }));
  const options = { version: 1, categories: [], currencies: [], accounts };
  const f = fixture({ store: memoryStore(saved()), fetch: async url => url.endsWith('/review-options') ? json(options) : url.endsWith('/review-correction') ? json({ values: {}, changedFields: [], warnings: [] }) : null });
  assert.deepEqual(await f.api.reviewOptions(), options); assert.equal(f.calls.at(-1).headers.Authorization, 'Bearer ' + 's'.repeat(43)); assert.equal(f.calls.at(-1).maxResponseBytes, undefined); assert.equal(f.starts(), 0);
  await f.api.correct({ amount: '972' }, '七百', { targetField: 'amount' });
  assert.deepEqual(JSON.parse(f.calls.at(-1).body), { values: { amount: '972' }, transcript: '七百', targetField: 'amount' });
});
test('a missing options endpoint fails explicitly without clearing valid authorization', async () => {
  const store = memoryStore(saved()), f = fixture({ store, fetch: () => json({ error: { code: 'NOT_FOUND' } }, 404) });
  await assert.rejects(f.api.reviewOptions(), /REVIEW_OPTIONS_UNAVAILABLE/); assert.ok(store.read());
});

test('confirmation uses the existing grant, checks capabilities and queries an operation by key', async () => {
  const id = '11111111-1111-4111-8111-111111111111';
  const f = fixture({ fetch: async url => {
    if (url.endsWith('/capabilities')) return json({ deviceId: id, canCreateExpenses: true, authorizationUri: origin + '/receipt-devices?device=' + id });
    if (url.includes('/receipt-confirmations/')) return json({ status: 'not_found' });
    if (url.endsWith('/receipt-confirmations')) return json({ status: 'recorded' }, 201);
  } });
  assert.equal((await f.api.capabilities()).canCreateExpenses, true);
  assert.equal((await f.api.getConfirmation(id, id)).status, 'not_found');
  assert.equal((await f.api.confirmReceipt({ receiptId: id, requestKey: id, revision: 1, confirmed: true })).status, 201);
  assert.ok(f.calls.at(-2).url.endsWith('/' + id + '?receiptId=' + id));
  assert.equal(f.calls.at(-1).headers.Authorization, 'Bearer ' + 's'.repeat(43));
});
test('entry binding restores a saved grant without a pairing request or phone code', async () => {
  const f = fixture({ store: memoryStore(saved()) });
  assert.equal(f.api.hasSavedAuthorization(), true);
  assert.equal(await f.api.authorize(), true); assert.equal(f.calls.length, 0); assert.deepEqual(f.states, []); assert.equal(f.encoded.length, 0);
  assert.equal(fixture().api.hasSavedAuthorization(), false);
  f.api.close(); assert.equal(f.api.hasSavedAuthorization(), false);
});
test('cancelling entry binding stops polling without saving a credential or uploading', async () => {
  const controller = new AbortController(), store = memoryStore();
  const f = fixture({ store, api: { sleep: async () => controller.abort() } });
  await assert.rejects(f.api.authorize({ signal: controller.signal }), /CANCELLED/);
  assert.equal(store.read(), null); assert.equal(f.encoded.length, 0); assert.equal(f.calls.length, 1); assert.equal(f.states.at(-1).state, 'idle');
});
test('real HTTPS flow waits for approval before encoding or uploading and polls progress cleanly', async () => {
  assert.equal(receiptApiConfig.baseUrl, origin);
  const progressEvents = [];
  const f = fixture();
  const result = await f.api.recognize(photo, { onProgress: event => progressEvents.push(event) });
  assert.deepEqual(result, { status: 200, body: candidate, receiptId: f.receiptId });
  assert.deepEqual(f.calls.map(call => call.url), [
    '/pairings', '/pairings/token', '/pairings/token',
    '/receipt-recognition/jobs',
    '/receipt-recognition/jobs/' + f.receiptId,
    '/receipt-recognition/jobs/' + f.receiptId,
  ].map(path => prefix + path));
  const upload = f.calls[3];
  assert.equal(upload.body, photo.data);
  assert.equal(upload.headers.Authorization, 'Bearer ' + 's'.repeat(43));
  assert.equal(upload.headers['Content-Type'], 'image/jpeg');
  assert.equal(upload.headers['X-Receipt-Upload'], '1');
  assert.match(upload.headers['X-Receipt-Request-Key'], /^[0-9a-f-]{36}$/i);
  for (const call of f.calls) { assert.equal(call.credentials, 'omit'); assert.equal(call.redirect, 'error'); assert.ok(call.signal); }
  assert.deepEqual(f.states.map(state => state.state), ['pending', 'idle']);
  assert.equal(JSON.stringify(f.states).includes('d'.repeat(43)), false); assert.equal(JSON.stringify(f.states).includes('s'.repeat(43)), false);
  assert.deepEqual(f.encoded, [photo]);
  assert.deepEqual(progressEvents.map(e => e.stage), ['authorizing', 'preparing', 'uploading', 'queued', 'recognizing', 'recognized']);
  assert.equal(progressEvents.at(-1).progress, 100);
  assert.equal(progressEvents.at(-1).pollCount, 2);
});
test('long-lived grant is reused without time-based reauthorization and cleared only explicitly or when unauthorized', async () => {
  const f = fixture(); await f.api.recognize(photo); await f.api.recognize(photo); assert.equal(f.starts(), 1);
  f.advance(10 * 365 * 86400_000); await f.api.recognize(photo); assert.equal(f.starts(), 1);
  f.api.clear(); await f.api.recognize(photo); assert.equal(f.starts(), 2);
  let rejected = true;
  const g = fixture({ fetch: url => url.endsWith('/receipt-recognition/jobs') && rejected ? json({ error: { code: 'DEVICE_UNAUTHORIZED' } }, 401) : null });
  assert.equal((await g.api.recognize(photo)).status, 401); rejected = false; await g.api.recognize(photo); assert.equal(g.starts(), 2);
});
test('denied, expired, missing endpoint and unconfigured provider never upload or fabricate results', async () => {
  for (const [status, code] of [[403, 'DEVICE_ACCESS_DENIED'], [410, 'DEVICE_CODE_EXPIRED'], [404, 'DEVICE_ENDPOINT_UNAVAILABLE']]) {
    const f = fixture({ fetch: url => url.endsWith('/pairings/token') ? json({ error: { code } }, status) : null });
    await assert.rejects(f.api.recognize(photo), new RegExp(code)); assert.equal(f.encoded.length, 0); assert.equal(f.calls.some(call => call.url.includes('/receipt-recognition')), false);
  }
  const f = fixture({ fetch: url => url.endsWith('/receipt-recognition/jobs') ? json({ error: { code: 'RECEIPT_NOT_CONFIGURED' } }, 503) : null });
  await assert.rejects(f.api.recognize(photo), /BACKEND_NOT_CONFIGURED/);
});
test('malformed or oversized responses and redirects are rejected', async () => {
  for (const response of [json({}, 201), json({}, 201, { 'Content-Length': '17000' }), json({ value: 'x'.repeat(17000) }, 201), new Response('<html>login</html>', { headers: { 'Content-Type': 'text/html' } }), { ...json({}), redirected: true }]) {
    const f = fixture({ api: { fetchImpl: async () => response } });
    await assert.rejects(f.api.recognize(photo), /INVALID_RESULT|BACKEND_REDIRECT/); assert.equal(f.encoded.length, 0);
  }
  assert.throws(() => createReceiptApi({ config: { baseUrl: 'http://ledger.zcorw.xyz', prefix: '/api' } }), /BACKEND_CONFIG/);
});
test('aborting pending polling or an in-flight request stops the operation before upload', async () => {
  const controller = new AbortController();
  const f = fixture({ api: { sleep: async () => controller.abort() } });
  await assert.rejects(f.api.recognize(photo, { signal: controller.signal }), /CANCELLED/); assert.equal(f.encoded.length, 0); assert.equal(f.states.at(-1).state, 'idle');
  const c = new AbortController(); let requestSignal;
  const g = fixture({ api: { fetchImpl: (url, options) => new Promise((resolve, reject) => { requestSignal = options.signal; options.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }); }) } });
  const run = g.api.recognize(photo, { signal: c.signal }); c.abort(); await assert.rejects(run, /CANCELLED/); assert.equal(requestSignal.aborted, true); assert.equal(g.encoded.length, 0);
});
test('transport timeout and network failures remain failures', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture({ api: { fetchImpl: (url, options) => new Promise((resolve, reject) => options.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })) } });
  const run = f.api.recognize(photo); t.mock.timers.tick(15_001); await assert.rejects(run, /TIMEOUT/);
  const g = fixture({ api: { fetchImpl: async () => { throw new Error('offline'); } } }); await assert.rejects(g.api.recognize(photo), /NETWORK_ERROR/);
});

test('authorization survives Agent restart and years of inactivity without another pairing', async () => {
  const store = memoryStore(), first = fixture({ store }); await first.api.recognize(photo);
  assert.equal(JSON.parse(store.read()).expiresAt, null); first.api.close(); assert.ok(store.read());
  const restarted = fixture({ store }); restarted.advance(20 * 365 * 86400_000);
  assert.equal((await restarted.api.recognize(photo)).status, 200); assert.equal(restarted.starts(), 0);
  assert.deepEqual(restarted.calls.map(call => call.url), [
    prefix + '/receipt-recognition/jobs',
    prefix + '/receipt-recognition/jobs/' + restarted.receiptId,
    prefix + '/receipt-recognition/jobs/' + restarted.receiptId,
  ]);
  assert.deepEqual(restarted.states, []);
});

test('revocation clears the saved grant while offline errors preserve it for the next launch', async () => {
  const store = memoryStore(saved());
  const revoked = fixture({ store, fetch: () => json({ error: { code: 'DEVICE_UNAUTHORIZED' } }, 401) });
  assert.equal((await revoked.api.recognize(photo)).status, 401); assert.equal(store.read(), null);
  const fresh = fixture({ store }); await fresh.api.recognize(photo); assert.equal(fresh.starts(), 1);
  const offline = fixture({ store, api: { fetchImpl: async () => { throw new Error('offline'); } } });
  await assert.rejects(offline.api.recognize(photo), /NETWORK_ERROR/); offline.api.close(); assert.ok(store.read());
  const returned = fixture({ store }); await returned.api.recognize(photo); assert.equal(returned.starts(), 0);
});

test('corrupt, wrong-origin or expired saved credentials are not sent and can authorize again', async () => {
  for (const raw of ['{bad json', 'x'.repeat(1025), saved({ resource: 'https://other.example/api' }), saved({ scope: 'expense:create' }), saved({ expiresAt: '2000-01-01T00:00:00Z' }), saved({ expiresAt: undefined })]) {
    const store = memoryStore(raw), f = fixture({ store }); await f.api.recognize(photo); assert.equal(f.starts(), 1);
    assert.equal(f.calls[0].headers.Authorization, undefined);
  }
  const store = memoryStore(saved({ expiresAt: '2026-11-16T00:15:00Z' })), f = fixture({ store });
  f.advance(14.5 * 60_000); await f.api.recognize(photo); assert.equal(f.starts(), 0);
  f.advance(60_000); await f.api.recognize(photo); assert.equal(f.starts(), 1);
});

test('storage read errors prevent pairing and a failed save retries without another phone approval', async () => {
  const broken = fixture({ store: { read() { throw new Error('AUTH_STORAGE_FAILED'); } } });
  await assert.rejects(broken.api.recognize(photo), /AUTH_STORAGE_FAILED/); assert.equal(broken.calls.length, 0);
  const store = memoryStore(), write = store.write; let fail = true;
  store.write = (...args) => { if (fail) throw new Error('AUTH_STORAGE_FAILED'); write(...args); };
  const f = fixture({ store }); await assert.rejects(f.api.recognize(photo), /AUTH_STORAGE_FAILED/); assert.equal(f.encoded.length, 0);
  fail = false; await f.api.recognize(photo); assert.equal(f.starts(), 1); assert.ok(store.read());
});

test('a closed or cancelled client cannot persist a late grant or upload after image encoding', async () => {
  const store = memoryStore(); let resolve, requested;
  const blocked = new Promise(yes => { resolve = yes; });
  const f = fixture({ store, fetch: url => { if (url.endsWith('/pairings/token')) { requested = true; return blocked; } } });
  const run = f.api.recognize(photo);
  while (!requested) await new Promise(yes => setImmediate(yes));
  f.api.close(); resolve(json({ accessToken: 's'.repeat(43), tokenType: 'Bearer', scope: 'receipt:recognize', expiresAt: null }));
  await assert.rejects(run, /CANCELLED/); assert.equal(store.read(), null); assert.equal(f.encoded.length, 0);
  let imageReady; const encoding = new Promise(yes => { imageReady = yes; });
  const g = fixture({ store: memoryStore(saved()), api: { encodePhoto: () => encoding } });
  const upload = g.api.recognize(photo); await new Promise(yes => setImmediate(yes)); g.api.close(); imageReady(photo);
  await assert.rejects(upload, /CANCELLED/); assert.equal(g.calls.length, 0);
});

test('closing during a late unauthorized response does not erase authorization saved for restart', async () => {
  const store = memoryStore(saved()); let body, requested = false;
  const f = fixture({ store, api: { fetchImpl: async () => {
    requested = true;
    return new Response(new ReadableStream({ start(controller) { body = controller; } }), { status: 401, headers: { 'Content-Type': 'application/json' } });
  } } });
  const run = f.api.recognize(photo);
  while (!requested) await new Promise(resolve => setImmediate(resolve));
  f.api.close(); body.enqueue(new TextEncoder().encode('{"error":{"code":"DEVICE_UNAUTHORIZED"}}')); body.close();
  await assert.rejects(run, /CANCELLED/); assert.ok(store.read());
});

test('discardReceipt calls DELETE /receipts/{id}, handles 204/404/409/401 and rejects invalid IDs', async () => {
  const id = 'e4f82d1a-00d4-40d3-a25c-302f55d1f331';
  const store = memoryStore(saved());
  let mode = '204';
  const f = fixture({
    store,
    fetch: async (url, options) => {
      assert.equal(options.method, 'DELETE');
      assert.equal(url, prefix + '/receipts/' + id);
      assert.equal(options.headers.Authorization, 'Bearer ' + 's'.repeat(43));
      if (mode === '204') return new Response(null, { status: 204 });
      if (mode === 'already-gone') return json({ error: { code: 'RECEIPT_NOT_FOUND', message: '单据不存在' } }, 404);
      if (mode === 'missing-route') return json({ detail: 'Not Found' }, 404);
      if (mode === 'linked') return json({ error: { code: 'RECEIPT_ALREADY_LINKED', message: '已入账' } }, 409);
      if (mode === '401') return json({ error: { code: 'DEVICE_UNAUTHORIZED' } }, 401);
      return json({ error: { code: 'SERVER_ERROR' } }, 500);
    },
  });
  await assert.rejects(f.api.discardReceipt(''), /RECEIPT_ID_REQUIRED/);
  await assert.rejects(f.api.discardReceipt('not-a-uuid'), /RECEIPT_ID_REQUIRED/);
  assert.deepEqual(await f.api.discardReceipt(id), { discarded: true });
  mode = 'already-gone';
  assert.deepEqual(await f.api.discardReceipt(id), { discarded: true });
  mode = 'missing-route';
  await assert.rejects(f.api.discardReceipt(id), /DISCARD_ENDPOINT_UNAVAILABLE/);
  mode = 'linked';
  await assert.rejects(f.api.discardReceipt(id), /RECEIPT_ALREADY_LINKED/);
  assert.ok(store.read());
  mode = '401';
  await assert.rejects(f.api.discardReceipt(id), /AUTH_REQUIRED/);
  assert.equal(store.read(), null);
});

test('polling recovers from transient upload & poll errors, supports resumeReceiptId, and falls back on 404', async () => {
  const id = 'e4f82d1a-00d4-40d3-a25c-302f55d1f331';
  // 1) Transient upload error retries once with identical X-Receipt-Request-Key, and transient poll errors recover.
  let submitAttempt = 0, pollAttempt = 0;
  const keys = [], progress = [];
  const f = fixture({
    store: memoryStore(saved()),
    fetch: async (url, options) => {
      if (url.endsWith('/receipt-recognition/jobs')) {
        submitAttempt++;
        keys.push(options.headers['X-Receipt-Request-Key']);
        if (submitAttempt === 1) throw new Error('dropped');
        return json({ receiptId: id, status: 'recognizing', stage: 'queued', stageLabel: '后端已收到照片，等待AI识别…', progress: 30, pollIntervalMs: 1000, elapsedMs: 0 }, 202, { 'X-Receipt-Id': id });
      }
      if (url.endsWith('/receipt-recognition/jobs/' + id)) {
        pollAttempt++;
        if (pollAttempt === 1) throw new Error('wifi-blip');
        if (pollAttempt === 2) return json({ error: { code: 'GATEWAY' } }, 503);
        if (pollAttempt === 3) return json({ receiptId: id, status: 'recognizing', stage: 'autofilling', stageLabel: '正在参考历史单据补全…', progress: 93, pollIntervalMs: 1000, elapsedMs: 5000 }, 202);
        return json({ receiptId: id, status: 'recognized', stage: 'recognized', stageLabel: '识别完成', progress: 100, pollIntervalMs: 0, elapsedMs: 6000, candidate }, 200);
      }
    },
  });
  const res = await f.api.recognize(photo, { onProgress: event => progress.push(event) });
  assert.deepEqual(res, { status: 200, body: candidate, receiptId: id });
  assert.equal(submitAttempt, 2);
  assert.equal(keys[0], keys[1]);
  assert.equal(pollAttempt, 4);
  assert.ok(progress.some(p => p.stage === 'uploading-retry'));
  assert.ok(progress.some(p => p.stage === 'reconnecting'));
  assert.ok(progress.some(p => p.stage === 'autofilling' && p.progress === 93));

  // 2) resumeReceiptId skips upload and polls directly.
  const g = fixture({
    store: memoryStore(saved()),
    fetch: async url => {
      assert.equal(url, prefix + '/receipt-recognition/jobs/' + id);
      return json({ receiptId: id, status: 'recognized', stage: 'recognized', stageLabel: '识别完成', progress: 100, pollIntervalMs: 0, elapsedMs: 9000, candidate }, 200);
    },
  });
  const resumed = await g.api.recognize(photo, { resumeReceiptId: id });
  assert.deepEqual(resumed, { status: 200, body: candidate, receiptId: id });
  assert.equal(g.encoded.length, 0);

  // 3) Terminal backend failure surfaces domain code.
  const h = fixture({
    store: memoryStore(saved()),
    fetch: async url => {
      if (url.endsWith('/receipt-recognition/jobs')) return json({ receiptId: id, status: 'recognizing', stage: 'queued', stageLabel: '排队', progress: 30, pollIntervalMs: 1000, elapsedMs: 0 }, 202);
      return json({ receiptId: id, status: 'failed', stage: 'failed', stageLabel: '识别失败', progress: 100, pollIntervalMs: 0, elapsedMs: 4000, error: { code: 'RECEIPT_TIMEOUT', message: 'timeout' } }, 200);
    },
  });
  await assert.rejects(h.api.recognize(photo), /RECEIPT_TIMEOUT/);

  // 4) Legacy backend returning 404 on /jobs falls back to /receipt-recognition.
  const legacy = fixture({
    store: memoryStore(saved()),
    fetch: async url => {
      if (url.endsWith('/receipt-recognition/jobs')) return json({ detail: 'Not Found' }, 404);
      if (url.endsWith('/receipt-recognition')) return json(candidate, 200, { 'X-Receipt-Id': id });
    },
  });
  const legacyRes = await legacy.api.recognize(photo);
  assert.deepEqual(legacyRes, { status: 200, body: candidate, receiptId: id });
});
