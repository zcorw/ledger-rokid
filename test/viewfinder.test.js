import test from 'node:test';
import assert from 'node:assert/strict';
import { createViewfinderController } from '../aiui/lib/viewfinder.js';
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const flush = () => new Promise(resolve => setImmediate(resolve));
function rig(overrides = {}) {
  const tracks = [], events = [], revoked = [], states = [], closedBitmaps = [], seenConstraints = [];
  let requests = 0, liveShots = 0, shots = 0, encodes = 0, urls = 0;
  function stream() {
    const listeners = new Map();
    const track = { stops: 0, readyState: 'live', stop() { this.stops++; this.readyState = 'ended'; events.push('stop'); }, addEventListener(name, fn) { listeners.set(name, fn); }, removeEventListener(name) { listeners.delete(name); }, end() { this.readyState = 'ended'; listeners.get('ended')?.(); } };
    tracks.push(track); return { getTracks: () => [track], getVideoTracks: () => [track] };
  }
  const c = createViewfinderController({
    requestStream: async constraints => { requests++; seenConstraints.push(constraints); assert.equal(constraints.audio, false); return stream(); },
    createPreviewURL: () => 'blob:preview-' + ++urls,
    revokePreviewURL: url => { revoked.push(url); events.push('revoke'); },
    takeLivePhoto: async track => {
      liveShots++; events.push({ livePhotoTrackState: track.readyState });
      return { data: new Uint8Array([1, 2, 3]).buffer, mimeType: 'image/jpeg' };
    },
    grabFrame: async track => {
      shots++; events.push({ grabTrackState: track.readyState });
      const bitmap = { width: 1440, height: 1080, close() { closedBitmaps.push(this); } };
      return bitmap;
    },
    encodeFrame: async bitmap => {
      encodes++; events.push({ encodeSize: [bitmap.width, bitmap.height] });
      return { data: new Uint8Array([1, 2, 3]).buffer, mimeType: 'image/jpeg' };
    },
    aeWarmupMs: 0,
    runtimeInfo: () => 'test-runtime/0.21', notify: value => states.push(value),
    ...overrides,
  });
  return { c, tracks, events, revoked, states, closedBitmaps, seenConstraints, stream, counts: () => ({ requests, liveShots, shots, encodes }), async ready() { assert.equal(await c.start(), true); assert.equal(c.snapshot().state, 'previewing'); } };
}

test('live preview without any video playback event remains available for manual confirmation', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const r = rig(); t.after(() => r.c.close());
  assert.equal(await r.c.start(), true);
  t.mock.timers.tick(11000);
  assert.equal(r.c.snapshot().state, 'previewing'); assert.equal(r.c.snapshot().busy, false);
  assert.equal(r.counts().liveShots, 0); assert.equal(r.tracks[0].stops, 0);
  assert.equal(await r.c.confirm(), true); assert.equal(r.counts().liveShots, 1);
});

test('playing is an optional diagnostic and is accepted only once for the current video', async t => {
  const r = rig(); t.after(() => r.c.close());
  assert.equal(await r.c.confirm(), false);
  assert.equal(await r.c.start(), true); assert.equal(r.c.snapshot().state, 'previewing'); assert.equal(r.c.snapshot().busy, false);
  assert.equal(r.counts().shots, 0);
  const preview = r.c.snapshot().preview; assert.equal(preview.src, 'blob:preview-1');
  assert.equal(r.c.markPlaying(preview.id), true); assert.equal(r.c.snapshot().state, 'previewing');
  assert.equal(r.c.snapshot().busy, false); assert.equal(r.counts().shots, 0);
  assert.equal(r.c.markPlaying(preview.id), false);
});

test('confirmation prefers live ImageCapture.takePhoto on 4:3 preview before releasing stream', async () => {
  const r = rig(); await r.ready();
  assert.deepEqual(r.seenConstraints[0], { audio: false, video: { width: { ideal: 2688 }, height: { ideal: 2016 }, frameRate: { ideal: 15 } } });
  assert.deepEqual(await Promise.all([r.c.confirm(), r.c.confirm()]), [true, false]);
  assert.deepEqual(r.events, [{ livePhotoTrackState: 'live' }, 'stop', 'revoke']);
  assert.equal(r.counts().liveShots, 1); assert.equal(r.counts().shots, 0); assert.equal(r.counts().encodes, 0);
  assert.equal(r.c.snapshot().photo.mimeType, 'image/jpeg');
  assert.deepEqual([...new Uint8Array(r.c.snapshot().photo.data)], [1, 2, 3]);
  assert.equal(r.c.snapshot().preview, null); assert.equal(r.tracks[0].stops, 1); assert.deepEqual(r.revoked, ['blob:preview-1']); r.c.close();
});

test('confirmation uses grabFrame and JPEG encoding when takeLivePhoto is unavailable but Canvas exists', async () => {
  const r = rig({ takeLivePhoto: undefined, canTakeLivePhoto: () => false }); await r.ready();
  assert.deepEqual(r.seenConstraints[0], { audio: false, video: { width: { ideal: 2688 }, height: { ideal: 2016 }, frameRate: { ideal: 15 } } });
  assert.deepEqual(await Promise.all([r.c.confirm(), r.c.confirm()]), [true, false]);
  assert.deepEqual(r.events, [{ grabTrackState: 'live' }, 'stop', 'revoke', { encodeSize: [1440, 1080] }]);
  assert.equal(r.counts().shots, 1); assert.equal(r.counts().encodes, 1); assert.equal(r.closedBitmaps.length, 1);
  assert.equal(r.c.snapshot().photo.mimeType, 'image/jpeg');
  assert.deepEqual([...new Uint8Array(r.c.snapshot().photo.data)], [1, 2, 3]);
  assert.equal(r.c.snapshot().preview, null); assert.equal(r.tracks[0].stops, 1); assert.deepEqual(r.revoked, ['blob:preview-1']); r.c.close();
});

test('cancel and unload during acquisition immediately stop any late stream without creating a URL', async () => {
  for (const method of ['discard', 'close']) {
    const acquisition = deferred(); let urls = 0;
    const r = rig({ requestStream: () => acquisition.promise, createPreviewURL: () => { urls++; return 'blob:late'; } });
    const pending = r.c.start(); r.c[method](); const before = r.states.length;
    assert.equal(await r.c.start(), false); acquisition.resolve(r.stream()); assert.equal(await pending, false);
    assert.equal(r.tracks[0].stops, 1); assert.equal(urls, 0);
    if (method === 'close') assert.equal(r.states.length, before);
    r.c.close();
  }
});

test('cancelled video events cannot unlock or fail a later preview session', async () => {
  const r = rig(); await r.c.start(); const old = r.c.snapshot().preview;
  r.c.discard(); assert.equal(r.tracks[0].stops, 1);
  await r.c.start(); const current = r.c.snapshot().preview;
  assert.notEqual(current.id, old.id); assert.equal(r.c.markPlaying(old.id), false);
  assert.equal(r.c.videoError(old.id, new Error('stale')), false); assert.equal(r.c.snapshot().state, 'previewing');
  assert.equal(r.c.markPlaying(current.id), true); assert.equal(r.counts().shots, 0); r.c.close();
  assert.ok(r.tracks.every(track => track.stops === 1)); assert.equal(r.revoked.length, 2);
});

test('native playback errors release the URL and track and report the failed step and runtime', async () => {
  const r = rig(); await r.c.start(); const id = r.c.snapshot().preview.id;
  assert.equal(r.c.videoError(id, new Error('stream playback unsupported')), true);
  assert.equal(r.c.snapshot().failure.step, 'preview-attached'); assert.equal(r.c.snapshot().failure.runtime, 'test-runtime/0.21');
  assert.equal(r.c.snapshot().preview, null); assert.equal(r.tracks[0].stops, 1); assert.equal(r.revoked.length, 1); r.c.close();
});

test('late video callbacks after confirmation cannot clear a successfully captured photo', async () => {
  const r = rig(); await r.c.start(); const id = r.c.snapshot().preview.id;
  assert.equal(await r.c.confirm(), true); const photo = r.c.snapshot().photo;
  assert.equal(r.c.markPlaying(id), false); assert.equal(r.c.videoError(id, new Error('late')), false);
  assert.equal(r.c.snapshot().photo, photo); assert.equal(r.c.snapshot().state, 'captured');
  assert.equal(r.tracks[0].stops, 1); assert.equal(r.revoked.length, 1); r.c.close();
});

test('unsupported stream URL creation releases the already acquired camera', async () => {
  const r = rig({ createPreviewURL() { throw new TypeError('MediaStream URLs unavailable'); } });
  assert.equal(await r.c.start(), false); assert.equal(r.c.snapshot().failure.step, 'create-preview-url');
  assert.equal(r.tracks[0].stops, 1); assert.equal(r.revoked.length, 0); assert.equal(r.counts().shots, 0); r.c.close();
});

test('cancel during frame grab blocks another camera request until settled and closes the late bitmap', async () => {
  const exposure = deferred(); let closed = 0;
  const r = rig({ takeLivePhoto: undefined, canTakeLivePhoto: () => false, grabFrame: () => exposure.promise });
  await r.ready(); const pending = r.c.confirm(); await flush(); r.c.discard('hidden');
  assert.equal(await r.c.start(), false); exposure.resolve({ width: 1440, height: 1080, close() { closed++; } });
  assert.equal(await pending, false); assert.equal(closed, 1); assert.equal(r.counts().encodes, 0);
  assert.equal(r.c.snapshot().photo, null); assert.equal(r.c.snapshot().stopReason, 'hidden');
  assert.equal(r.c.snapshot().busy, false); assert.equal(r.tracks[0].stops, 1); assert.equal(r.revoked.length, 1); r.c.close();
});

test('cancellation stops every acquired track and revokes the preview URL exactly once', async () => {
  const stops = [0, 0];
  const tracks = stops.map((_, index) => ({ readyState: 'live', stop() { stops[index]++; } }));
  const r = rig({ requestStream: async () => ({ getTracks: () => tracks, getVideoTracks: () => [tracks[0]] }) });
  await r.ready(); r.c.discard(); r.c.discard(); r.c.close();
  assert.deepEqual(stops, [1, 1]); assert.equal(r.revoked.length, 1);
});

test('a camera disconnect during preview clears playback and all resources', async () => {
  const r = rig(); await r.ready(); r.tracks[0].end();
  assert.equal(r.c.snapshot().state, 'failed'); assert.equal(r.c.snapshot().preview, null);
  assert.equal(r.tracks[0].stops, 1); assert.equal(r.revoked.length, 1); assert.equal(r.counts().shots, 0); r.c.close();
});

test('diagnostic and URL cleanup failures do not interrupt track release', async () => {
  const original = console.log; const r = rig({ revokePreviewURL() { throw new Error('URL cleanup failed'); } });
  try { console.log = () => { throw new Error('logger unavailable'); }; await r.ready(); assert.doesNotThrow(() => r.c.discard()); assert.equal(r.tracks[0].stops, 1); assert.equal(r.c.snapshot().state, 'idle'); }
  finally { console.log = original; r.c.close(); }
});

test('mounted native playback starts once and cannot activate a released or replaced session', async () => {
  const r = rig(); await r.ready(); let plays = 0;
  const old = r.c.snapshot().preview.id;
  assert.equal(r.c.activatePreview(old, () => { plays++; }), true);
  assert.equal(r.c.activatePreview(old, () => { plays++; }), false);
  assert.equal(plays, 1); assert.equal(r.counts().shots, 0);
  r.c.discard(); await r.c.start();
  assert.equal(r.c.activatePreview(old, () => { plays++; }), false);
  assert.equal(r.c.activatePreview(r.c.snapshot().preview.id, () => { plays++; }), true);
  assert.equal(plays, 2); r.c.close();
  assert.equal(r.c.activatePreview(old, () => { plays++; }), false);
});

test('live preview stays active without playback events and accepts late playing confirmation', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const r = rig(); await r.ready();
  assert.equal(r.c.snapshot().preview.playing, false);
  assert.equal(Object.hasOwn(r.c.snapshot().preview, 'unconfirmed'), false);
  t.mock.timers.tick(10000);
  assert.equal(r.c.snapshot().state, 'previewing');
  assert.equal(r.c.snapshot().stage, 'preview-attached');
  assert.equal(r.counts().shots, 0); assert.equal(r.tracks[0].stops, 0);
  assert.equal(r.c.markPlaying(r.c.snapshot().preview.id), true);
  assert.equal(r.c.snapshot().preview.playing, true);
  assert.equal(r.c.snapshot().stage, 'preview-playing');
  r.c.close(); const count = r.states.length; t.mock.timers.tick(10000);
  assert.equal(r.states.length, count);
});

test('explicit native playback failure releases the stream and exposes the failed stage', async () => {
  const r = rig(); await r.ready();
  assert.equal(r.c.activatePreview(r.c.snapshot().preview.id, () => { throw new Error('native play rejected'); }), false);
  assert.equal(r.c.snapshot().state, 'failed');
  assert.equal(r.c.snapshot().failure.step, 'preview-play-requested');
  assert.equal(r.tracks[0].stops, 1); assert.equal(r.counts().shots, 0); r.c.close();
});

test('autoplay hosts without VideoContext and synchronous playing events remain compatible', async () => {
  const r = rig(); await r.ready(); const id = r.c.snapshot().preview.id;
  assert.equal(r.c.activatePreview(id, () => false), false);
  assert.equal(r.c.snapshot().state, 'previewing');
  assert.equal(r.c.activatePreview(id, () => r.c.markPlaying(id)), true);
  assert.equal(r.c.snapshot().stage, 'preview-playing');
  assert.equal(r.c.snapshot().preview.playing, true); r.c.close();
});

test('runtimes without ImageCapture open lightweight preview and fall back to default native takePhoto', async t => {
  const seenConstraints = [], nativeCalls = [], events = [];
  const r = rig({
    canTakeLivePhoto: () => false,
    canGrabFrame: () => false,
    requestStream: async constraints => { seenConstraints.push(constraints); return r.stream(); },
    revokePreviewURL: url => { r.revoked.push(url); events.push('revoke'); },
    cameraFactory: () => ({
      async takePhoto(options) {
        nativeCalls.push(options); events.push('takePhoto');
        return { data: new Uint8Array([9, 8, 7]).buffer, mimeType: 'image/webp' };
      },
    }),
  });
  t.after(() => r.c.close());
  await r.ready();
  assert.deepEqual(seenConstraints[0], { audio: false, video: { width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 10 } } });
  assert.equal(await r.c.confirm(), true);
  assert.equal(r.counts().liveShots, 0); assert.equal(r.counts().shots, 0); assert.equal(r.counts().encodes, 0);
  assert.deepEqual(nativeCalls, [{ quality: 'high', mode: 'default', enableSystemPreview: false }]);
  assert.deepEqual(events, ['revoke', 'takePhoto']);
  assert.equal(r.tracks[0].stops, 1);
  assert.equal(r.c.snapshot().state, 'captured');
  assert.equal(r.c.snapshot().photo.mimeType, 'image/webp');
  assert.deepEqual([...new Uint8Array(r.c.snapshot().photo.data)], [9, 8, 7]);
});

test('runtime unsupported errors during live capture fall back to default native takePhoto while real errors fail explicitly', async t => {
  const nativeCalls = [];
  const r = rig({
    takeLivePhoto: async () => { throw Object.assign(new Error('ImageCapture unavailable'), { code: 'CAPTURE_UNSUPPORTED' }); },
    cameraFactory: () => ({
      async takePhoto(options) {
        nativeCalls.push(options);
        return { data: new Uint8Array([4, 5, 6]).buffer, mimeType: 'image/jpeg' };
      },
    }),
  });
  t.after(() => r.c.close());
  await r.ready();
  assert.equal(await r.c.confirm(), true);
  assert.equal(nativeCalls.length, 1); assert.equal(nativeCalls[0].mode, 'default');
  assert.equal(r.c.snapshot().state, 'captured');

  const failing = rig({
    takeLivePhoto: async () => { throw Object.assign(new Error('Camera busy'), { code: 'CAMERA_BUSY' }); },
    cameraFactory: () => ({ async takePhoto() { throw new Error('should not fall back on real error'); } }),
  });
  t.after(() => failing.c.close());
  await failing.ready();
  assert.equal(await failing.c.confirm(), false);
  assert.equal(failing.c.snapshot().state, 'failed');
  assert.equal(failing.c.snapshot().failure.stage, 'takeLivePhoto');
  assert.equal(failing.c.snapshot().failure.code, 'CAMERA_BUSY');
});

test('AE warmup delays immediate shutter until 800ms after stream open and cancels cleanly on hide', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let clock = 1000;
  const r = rig({ aeWarmupMs: 800, now: () => clock });
  t.after(() => r.c.close());
  await r.ready();
  clock = 1100;
  const pending = r.c.confirm();
  assert.equal(r.c.snapshot().state, 'capturing');
  assert.equal(r.c.snapshot().stage, 'ae-warmup');
  assert.equal(r.counts().liveShots, 0);
  assert.equal(r.tracks[0].stops, 0);
  t.mock.timers.tick(699);
  await flush();
  assert.equal(r.counts().liveShots, 0);
  clock = 1800;
  t.mock.timers.tick(1);
  assert.equal(await pending, true);
  assert.equal(r.counts().liveShots, 1);
  assert.equal(r.c.snapshot().state, 'captured');

  const cancelled = rig({ aeWarmupMs: 800, now: () => clock });
  t.after(() => cancelled.c.close());
  await cancelled.ready();
  const pendingCancel = cancelled.c.confirm();
  assert.equal(cancelled.c.snapshot().stage, 'ae-warmup');
  cancelled.c.discard('hidden');
  t.mock.timers.tick(1000);
  assert.equal(await pendingCancel, false);
  assert.equal(cancelled.counts().liveShots, 0);
  assert.equal(cancelled.tracks[0].stops, 1);
});

test('AE warmup adds zero delay once preview has been open for 800ms', async () => {
  let clock = 1000, scheduled = 0;
  const r = rig({ aeWarmupMs: 800, now: () => clock, setTimer: () => { scheduled++; return 1; } });
  await r.ready();
  clock = 1800;
  assert.equal(await r.c.confirm(), true);
  assert.equal(scheduled, 0);
  assert.equal(r.counts().liveShots, 1);
  r.c.close();
});
