import { createCaptureController } from './capture.js';

function logTrace(value) { try { console.log('[viewfinder]', value); } catch {} }
function errorMessage(error) { return String(error?.errMsg || error?.message || error || '未提供错误详情').replace(/[\r\n\t]+/g, ' ').slice(0, 160); }
function errorCode(error) { return typeof error?.code === 'string' || typeof error?.code === 'number' ? String(error.code) : ''; }

// Preview uses the live MediaStream video renderer (4:3 2688x2016 @ 15fps when
// ImageCapture is available, giving 3.5x pixel area over 1440x1080 so receipts
// held at the fixed-focus 45-60cm sweet spot stay sharp). Shutter prefers
// ImageCapture.takePhoto() directly on the active live track (returning an
// image/jpeg Blob with 100% FOV match and no Canvas dependency), falls back to
// grabFrame() + JPEG encoding only if takeLivePhoto is unavailable while an
// offscreen Canvas exists, and falls back to wx.media.createCameraContext().takePhoto()
// only when ImageCapture is absent.
export function createViewfinderController({
  requestStream,
  createPreviewURL,
  revokePreviewURL,
  cameraFactory,
  canTakeLivePhoto,
  takeLivePhoto,
  canGrabFrame,
  grabFrame,
  encodeFrame,
  aeWarmupMs = 800,
  now = () => Date.now(),
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = id => clearTimeout(id),
  runtimeInfo = () => '',
  notify = () => {},
}) {
  let session = null, acquiring = false, capturing = false, nativeCaptureActive = false, closed = false, nextSession = 0, captureGeneration = 0;
  let state = 'idle', stage = 'idle', stopReason = '', lastTrace = '';
  let capturedPhoto = null, previewFailure = null, cancelWarmup = null;
  const capture = createCaptureController({
    cameraFactory: () => {
      const camera = cameraFactory?.();
      if (!camera || typeof camera.takePhoto !== 'function') return undefined;
      return { takePhoto: options => camera.takePhoto({ ...options, enableSystemPreview: false }) };
    },
    notify: ({ state: next }) => {
      if (!nativeCaptureActive || closed) return;
      state = next;
      if (next === 'capturing') stage = 'take-photo';
      if (next === 'captured') { stage = 'photo-result'; stopReason = 'photo-complete'; }
      emit();
    },
  });
  function supportsLivePhoto() {
    if (typeof canTakeLivePhoto === 'function') return Boolean(canTakeLivePhoto());
    return typeof takeLivePhoto === 'function';
  }
  function supportsGrabFrame() {
    if (typeof canGrabFrame === 'function') return Boolean(canGrabFrame());
    return typeof grabFrame === 'function' && typeof encodeFrame === 'function';
  }
  function snapshot() {
    const result = capture.snapshot();
    return { state, stage, stopReason, busy: acquiring || capturing || state === 'opening' || result.busy, photo: capturedPhoto || result.photo, failure: previewFailure ? { ...previewFailure } : result.failure, preview: session?.url ? { id: session.id, src: session.url, playing: session.playing } : null };
  }
  function emit() {
    if (closed) return;
    const value = snapshot();
    const trace = JSON.stringify({ state, stage, stopReason, busy: value.busy });
    if (trace !== lastTrace) { logTrace(trace); lastTrace = trace; }
    notify(value);
  }
  function stopTracks(stream) {
    for (const track of stream?.getTracks?.() || []) {
      try { track.stop(); }
      catch (error) { logTrace(JSON.stringify({ stage: 'release-track', message: errorMessage(error) })); }
    }
  }
  function release(current, reason) {
    if (!current || current.closed) return;
    current.closed = true;
    current.track?.removeEventListener?.('ended', current.onEnded);
    stopTracks(current.stream);
    current.stream = null;
    current.track = null;
    if (current.url) {
      try { revokePreviewURL(current.url); }
      catch (error) { logTrace(JSON.stringify({ stage: 'revoke-preview', message: errorMessage(error) })); }
      current.url = '';
    }
    if (session === current) { session = null; if (reason) stopReason = reason; }
  }
  function fail(current, error) {
    if (closed || capturing || nativeCaptureActive || current.closed || session !== current) return false;
    const failedStep = stage;
    release(current, 'preview-error');
    stage = 'stopped';
    state = error?.code === 'PREVIEW_UNSUPPORTED' ? 'unsupported' : 'failed';
    let runtime = '';
    try { runtime = errorMessage(runtimeInfo() || '未知运行时').slice(0, 160); } catch {}
    previewFailure = { stage: 'preview', step: failedStep, code: errorCode(error), message: errorMessage(error), runtime };
    emit(); return true;
  }
  function waitForAeWarmup(current, run) {
    if (!(aeWarmupMs > 0) || typeof current.startedAt !== 'number') return Promise.resolve(true);
    const remaining = aeWarmupMs - Math.max(0, now() - current.startedAt);
    if (remaining <= 0) return Promise.resolve(true);
    return new Promise(resolve => {
      let done = false;
      const finish = ok => {
        if (done) return;
        done = true;
        if (cancelWarmup === abort) cancelWarmup = null;
        resolve(ok);
      };
      const timer = setTimer(() => finish(!closed && run === captureGeneration && !current.closed && current.track?.readyState !== 'ended'), remaining);
      const abort = () => { clearTimer(timer); finish(false); };
      cancelWarmup = abort;
    });
  }
  async function start() {
    if (closed || acquiring || capturing || capture.snapshot().busy || state === 'opening') return false;
    if (session && state === 'previewing') return true;
    stopReason = ''; stage = 'idle'; previewFailure = null; capturedPhoto = null; nativeCaptureActive = false;
    capture.discard();
    const current = { id: ++nextSession, closed: false, stream: null, url: '', playing: false, track: null, startedAt: null };
    session = current; acquiring = true; state = 'opening'; stage = 'request-stream'; emit();
    try {
      const video = (supportsLivePhoto() || supportsGrabFrame())
        ? { width: { ideal: 2688 }, height: { ideal: 2016 }, frameRate: { ideal: 15 } }
        : { width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 10 } };
      const stream = await requestStream({ audio: false, video });
      if (closed || current.closed || session !== current) { stopTracks(stream); return false; }
      current.stream = stream;
      current.track = stream.getVideoTracks()[0];
      if (!current.track || current.track.readyState === 'ended') throw new Error('没有可用的视频轨道');
      current.onEnded = () => {
        if (cancelWarmup) cancelWarmup();
        else fail(current, new Error('摄像头连接已结束，请重新打开预览'));
      };
      current.track.addEventListener?.('ended', current.onEnded);
      stage = 'create-preview-url';
      current.url = createPreviewURL(stream);
      if (typeof current.url !== 'string' || !current.url) throw new Error('运行时未返回有效的摄像头预览地址');
      // MediaStream video on Rokid glasses renders live frames without
      // necessarily emitting HTML5 media playback events. Clear acquiring
      // before emitting so the page mounts <video> in a single setData pass.
      acquiring = false;
      current.startedAt = now();
      state = 'previewing'; stage = 'preview-attached';
      emit(); return true;
    } catch (error) {
      acquiring = false;
      fail(current, error); return false;
    } finally {
      if (acquiring) { acquiring = false; emit(); }
    }
  }
  function activatePreview(id, play) {
    const current = session;
    if (closed || current?.closed || !current?.url || current.id !== Number(id) || state !== 'previewing' || current.playRequested || current.playing) return false;
    current.playRequested = true;
    const previousStage = stage; stage = 'preview-play-requested';
    try {
      // Called only after the page has mounted the stable native video element.
      // Old hosts may lack VideoContext; retain their autoplay path.
      if (play() === false) { current.playRequested = false; stage = previousStage; return false; }
      emit(); return true;
    } catch (error) { fail(current, error); return false; }
  }
  function markPlaying(id) {
    const current = session;
    if (closed || !current?.url || current.closed || current.id !== Number(id) || state !== 'previewing' || current.playing) return false;
    current.playing = true; stage = 'preview-playing'; emit(); return true;
  }
  async function runNativeCapture(run) {
    if (closed || run !== captureGeneration) return false;
    previewFailure = null;
    capturedPhoto = null;
    nativeCaptureActive = true;
    try {
      return await capture.capture();
    } finally {
      if (run === captureGeneration) nativeCaptureActive = false;
    }
  }
  async function confirm() {
    if (closed || snapshot().busy || state !== 'previewing' || !session?.track) return false;
    const current = session, run = ++captureGeneration;
    const useLivePhoto = supportsLivePhoto();
    const useGrabFrame = !useLivePhoto && supportsGrabFrame();
    if (!useLivePhoto && !useGrabFrame) {
      // Release the live preview before acquiring the native still-photo camera.
      release(current, 'confirmed');
      return runNativeCapture(run);
    }
    capturing = true; capturedPhoto = null; previewFailure = null; nativeCaptureActive = false;
    capture.discard();
    const needsWarmup = aeWarmupMs > 0 && typeof current.startedAt === 'number' && Math.max(0, now() - current.startedAt) < aeWarmupMs;
    state = 'capturing';
    stage = needsWarmup ? 'ae-warmup' : (useLivePhoto ? 'take-live-photo' : 'grab-frame');
    emit();
    let bitmap = null, fallbackToNative = false, succeeded = false;
    try {
      if (needsWarmup) {
        const warmed = await waitForAeWarmup(current, run);
        if (closed || run !== captureGeneration) return false;
        if (!warmed || current.closed || !current.track || current.track.readyState === 'ended') {
          throw new Error('没有可用的视频轨道');
        }
        stage = useLivePhoto ? 'take-live-photo' : 'grab-frame';
        emit();
      }
      if (current.closed || !current.track || current.track.readyState === 'ended') throw new Error('没有可用的视频轨道');
      if (useLivePhoto) {
        if (typeof takeLivePhoto !== 'function') throw Object.assign(new Error('运行时未提供 ImageCapture.takePhoto'), { code: 'CAPTURE_UNSUPPORTED' });
        // Capture directly on the active live preview track before stopping it
        // so the framing matches the 4:3 viewfinder 100% without Camera2 handoff.
        const result = await takeLivePhoto(current.track);
        release(current, 'confirmed');
        if (closed || run !== captureGeneration) return false;
        if (!(result?.data instanceof ArrayBuffer) || result.data.byteLength === 0 || !['image/jpeg', 'image/png', 'image/webp'].includes(result.mimeType)) {
          throw new Error('拍照返回值无效');
        }
        capturedPhoto = { data: result.data, mimeType: result.mimeType };
        state = 'captured'; stage = 'photo-result'; stopReason = 'photo-complete';
        succeeded = true;
      } else {
        if (typeof grabFrame !== 'function') throw Object.assign(new Error('运行时未提供 ImageCapture.grabFrame'), { code: 'CAPTURE_UNSUPPORTED' });
        // Grab the frame while the live preview track is still active so the
        // captured image matches the exact viewfinder field of view.
        bitmap = await grabFrame(current.track);
        release(current, 'confirmed');
        if (closed || run !== captureGeneration) return false;
        if (!Number.isFinite(bitmap?.width) || bitmap.width <= 0 || !Number.isFinite(bitmap?.height) || bitmap.height <= 0) {
          throw new Error('截取的视频帧无效');
        }
        stage = 'encode-jpeg';
        if (typeof encodeFrame !== 'function') throw Object.assign(new Error('运行时未提供图片编码接口'), { code: 'CAPTURE_UNSUPPORTED' });
        const encoded = await encodeFrame(bitmap);
        if (closed || run !== captureGeneration) return false;
        if (!(encoded?.data instanceof ArrayBuffer) || encoded.data.byteLength === 0 || !['image/jpeg', 'image/png', 'image/webp'].includes(encoded.mimeType)) {
          throw new Error('JPEG 编码返回值无效');
        }
        capturedPhoto = { data: encoded.data, mimeType: encoded.mimeType };
        state = 'captured'; stage = 'photo-result'; stopReason = 'photo-complete';
        succeeded = true;
      }
    } catch (error) {
      release(current, 'capture-error');
      const code = errorCode(error) || (['IMAGE_ENCODING_UNSUPPORTED', 'IMAGE_TOO_LARGE', 'IMAGE_ENCODING_FAILED', 'INVALID_FRAME', 'INVALID_PHOTO'].includes(error?.message) ? error.message : '');
      if (!closed && run === captureGeneration && ['CAPTURE_UNSUPPORTED', 'IMAGE_ENCODING_UNSUPPORTED'].includes(code) && typeof cameraFactory === 'function') {
        fallbackToNative = true;
      } else if (!closed && run === captureGeneration) {
        const failedStep = stage;
        stage = 'stopped';
        state = ['CAPTURE_UNSUPPORTED', 'IMAGE_ENCODING_UNSUPPORTED'].includes(code) ? 'unsupported' : 'failed';
        let runtime = '';
        try { runtime = errorMessage(runtimeInfo() || '未知运行时').slice(0, 160); } catch {}
        const failureStage = failedStep === 'encode-jpeg' ? 'encode' : failedStep === 'take-live-photo' ? 'takeLivePhoto' : 'grabFrame';
        previewFailure = { stage: failureStage, step: failedStep, code, message: errorMessage(error), runtime };
      }
    } finally {
      cancelWarmup = null;
      try { bitmap?.close?.(); } catch {}
      release(current, 'confirmed');
      capturing = false;
      if (!closed && !fallbackToNative) emit();
    }
    if (fallbackToNative) return runNativeCapture(run);
    return succeeded;
  }
  return {
    snapshot, start, activatePreview, markPlaying, confirm,
    videoError(id, error) { return session?.id === Number(id) ? fail(session, error) : false; },
    capture() { return state === 'previewing' ? confirm() : start(); },
    discard(reason = 'cancel') {
      captureGeneration++;
      cancelWarmup?.();
      nativeCaptureActive = false;
      release(session, reason);
      capturedPhoto = null; previewFailure = null;
      capture.discard();
      stopReason = reason; stage = 'stopped'; state = 'idle';
      emit();
    },
    close(reason = 'unload') {
      closed = true; captureGeneration++;
      cancelWarmup?.();
      nativeCaptureActive = false;
      release(session, reason);
      capturedPhoto = null; previewFailure = null;
      capture.close();
      stopReason = reason; stage = 'stopped'; state = 'closed';
      logTrace(JSON.stringify({ state, stage, stopReason }));
    },
  };
}
