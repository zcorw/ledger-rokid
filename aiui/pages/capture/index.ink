<script def>
{"navigationBarTitleText":"账单拍摄"}
</script>
<script setup>
import wx from 'wx';
import { createViewfinderController } from '../../lib/viewfinder.js';
import { encodeFrameToJpeg, readImageBlob } from '../../lib/receipt-image.js';
import { createPhotoDisplayController } from '../../lib/photo-display.js';
import { createReceiptRecognitionController } from '../../lib/receipt-recognition.js';
import { createReceiptApi } from '../../lib/receipt-api.js';
import { createReceiptCredentialStore } from '../../lib/receipt-credential-store.js';
import { presentBill } from '../../lib/bill-presentation.js';
import { createVoiceReview } from '../../lib/voice-review.js';
import { scopeFieldResult } from '../../lib/field-review.js';
import { createDraftSaver } from '../../lib/receipt-draft.js';
const AUTO_CONFIRM_SECONDS = 10;
const RETURN_TO_PREVIEW_MS = 1200;
const normalizeReviewValues = (values = {}) => ({
  amount: typeof values.amount === 'string' ? values.amount : '',
  expenseDate: typeof values.expenseDate === 'string' ? values.expenseDate : '',
  currencyCode: typeof values.currencyCode === 'string' ? values.currencyCode : '',
  merchant: typeof values.merchant === 'string' ? values.merchant.slice(0, 150) : '',
  category: typeof values.category === 'string' ? values.category : '',
  accountId: typeof values.accountId === 'string' ? values.accountId : '',
  accountName: typeof values.accountName === 'string' ? values.accountName.slice(0, 150) : '',
  note: typeof values.note === 'string' ? values.note.slice(0, 2000) : '',
});
export default {
  data: { busy: false, bindingState: 'checking', captureState: 'idle', recognitionState: 'idle', previewUrl: '', previewSession: 0, previewStatus: '', photoVisible: false, photoMessage: '', billVisible: false, bill: {}, receiptId: '', selectedAction: 'confirm', resultState: 'idle', resultCountdown: 0, resultMessage: '', resultNotice: '', voiceState: 'idle', voiceActive: false, voiceTranscript: '', voiceScrollTop: 0, authorizationVisible: false, authorizationCode: '', authorizationUrl: '', message: '正在检查绑定…', canRetry: false, entryHint: '距票面约50cm平放，单击拍照' },
  onLoad() {
    this.lastResultSwipe = null; this.lastPreviewSwipe = null; this.previewSettleTimer = null; this.previewSettledSession = 0;
    this.resultCountdownTimer = null; this.resultReturnTimer = null; this.discardAbort = null; this.resultRun = 0;
    this.resultValues = null; this.noteDirty = false; this.lastDraftError = '';
    this.pageHidden = false; this.pageClosed = false; this.pageReady = false;
    this.wantsPreview = false; this.previewStarting = false; this.captureActionBusy = false; this.captureRun = 0;
    this.bindingReady = false; this.bindingRun = 0; this.bindingAbort = null;
    this.lastCaptureInput = null; this.keySequence = 0; this.pendingKeyAction = null;
    this.photoDisplay = createPhotoDisplayController({
      decode: photo => {
        if (typeof globalThis.Blob !== 'function' || typeof globalThis.createImageBitmap !== 'function') throw new Error('当前运行时不支持照片解码');
        return globalThis.createImageBitmap(new globalThis.Blob([photo.data], { type: photo.mimeType }));
      },
      contextFactory: () => wx.createCanvasContext?.('captured-photo'),
      notify: ({ state, error }) => {
        if (!this.pageClosed) this.setData({ photoVisible: state === 'loading' || state === 'visible', photoMessage: state === 'failed' ? '照片显示失败：' + error : '' });
      },
    });
    this.receiptApi = createReceiptApi({
      credentialStore: createReceiptCredentialStore({ wx }),
      notifyAuthorization: ({ state, userCode, verificationUri }) => {
        if (!this.pageClosed && !this.pageHidden) this.setData({ ...(state === 'pending' && !this.bindingReady ? { bindingState: 'binding' } : {}), authorizationVisible: state === 'pending', authorizationCode: userCode || '', authorizationUrl: verificationUri ? verificationUri.replace('https://', '') : '' });
      },
    });
    this.drafts = createDraftSaver({
      save: (payload, options) => this.receiptApi.saveDraft(payload, options),
      load: (id, options) => this.receiptApi.getDraft(id, options),
      notify: ({ state, error }) => {
        this.lastDraftError = state === 'failed' ? (error || 'DRAFT_FAILED') : '';
      },
    });
    const resolveSpeechRecognition = () => typeof SpeechRecognition === 'function'
      ? SpeechRecognition
      : (typeof globalThis.SpeechRecognition === 'function' ? globalThis.SpeechRecognition : null);
    this.voice = createVoiceReview({
      speechFactory: () => {
        const SpeechCtor = resolveSpeechRecognition();
        if (!SpeechCtor) throw new Error('SPEECH_UNSUPPORTED');
        return new SpeechCtor();
      },
      correct: async (values, transcript, options) => {
        const reply = await this.receiptApi.correct(values, transcript, { ...options, targetField: 'note' });
        return scopeFieldResult(values, 'note', reply);
      },
      notify: ({ state, busy, transcript, result, error }) => {
        if (this.pageHidden || this.pageClosed) return;
        const messages = {
          SPEECH_UNSUPPORTED: '当前眼镜不支持语音输入，请在知产网站补充备注',
          SPEECH_PERMISSION: '未获得麦克风权限，账单已保留',
          SPEECH_EMPTY: '没有听清，请重新点击备注收音',
          SPEECH_TIMEOUT: '等待最终转写超时，尚未修改备注，请重试',
          SPEECH_ENDED: '收音意外结束，尚未整理备注，请重试',
          SPEECH_INCOMPLETE: '未取得完整最终转写，请重试',
          SPEECH_TOO_LONG: '语音文字超过1000字，请精简后重试',
          SPEECH_MICROPHONE: '无法打开麦克风，账单已保留',
          SPEECH_NETWORK: '语音识别网络异常，请重试',
          SPEECH_LANGUAGE: '当前语音服务不支持中文识别',
          AUTH_REQUIRED: '设备授权已失效，请重新绑定',
        };
        if (busy) {
          const message = state === 'listening' ? '说完后点击「结束收音」' : state === 'stopping' ? '正在结束收音并等待最终文字…' : '正在由AI整理备注…';
          this.setData({ voiceActive: true, voiceState: state, voiceTranscript: transcript || '', voiceScrollTop: (transcript?.length || 0) * 30, selectedAction: state === 'listening' ? 'stop' : 'cancel', resultMessage: message });
          return;
        }
        if (state === 'corrected' && result) {
          if (['matched', 'unchanged'].includes(result.fieldOutcome)) {
            this.resultValues = normalizeReviewValues({ ...(this.resultValues || {}), note: result.values.note || '' });
            this.noteDirty = true;
            this.setData({ voiceActive: false, voiceState: 'idle', voiceTranscript: transcript || '', voiceScrollTop: 0, bill: presentBill(this.resultValues) });
            this.persistVoiceNote();
            return;
          }
          const message = result.warnings?.length ? result.warnings.join('；') : '未能整理出明确备注，请重试';
          this.setData({ voiceActive: false, voiceState: 'idle', voiceTranscript: transcript || '', voiceScrollTop: 0, resultState: 'failed', selectedAction: 'note', resultMessage: message });
          return;
        }
        if (error === 'AUTH_REQUIRED') {
          this.discard('authorization-expired');
          this.setData({ bindingState: 'failed', busy: false, canRetry: true, message: '设备绑定已失效，请重新绑定' });
          return;
        }
        const message = state === 'cancelled' ? '已取消语音备注，账单未改变' : messages[error] || '备注整理失败，原账单已保留，请重试';
        this.setData({ voiceActive: false, voiceState: 'idle', voiceTranscript: transcript || '', voiceScrollTop: 0, resultState: 'failed', selectedAction: 'note', resultMessage: message });
      },
    });
    this.recognition = createReceiptRecognitionController({
      recognize: (photo, options) => this.receiptApi.recognize(photo, options),
      notify: ({ state, busy, result, error }) => {
        if (this.pageClosed) return;
        if (state !== 'recognized') {
          this.clearResultTimers();
          this.voice?.cancel();
          this.drafts?.cancel();
          this.resultValues = null; this.noteDirty = false;
        }
        const messages = { AUTH_STORAGE_UNAVAILABLE: '当前运行时不支持保存设备授权，请升级运行时', AUTH_STORAGE_FAILED: '设备授权存储失败，请重试', RECEIPT_ARCHIVE_FAILED: '原图保存失败，请重试', AUTH_REQUIRED: '设备授权已失效，请重试并在手机授权', DEVICE_ACCESS_DENIED: '已拒绝授权，可重试重新申请', DEVICE_CODE_EXPIRED: '授权码已过期，请重试', DEVICE_CODE_USED: '授权码已使用，请重试', DEVICE_RATE_LIMIT: '授权请求过于频繁，请稍后重试', DEVICE_ENDPOINT_UNAVAILABLE: '后端尚未部署设备授权接口', RATE_LIMITED: '识别请求过于频繁，请稍后重试', TIMEOUT: '识别超时，请重试', INVALID_RESULT: '识别结果无效，请重试', NETWORK_ERROR: '连接失败，请检查网络后重试', BACKEND_UNAVAILABLE: '识别服务暂不可用，请稍后重试', BACKEND_NOT_CONFIGURED: '后端尚未配置识别服务', RECEIPT_PROVIDER_CONFIG: 'AI密钥或模型配置不可用，请检查后端配置', RECEIPT_PROVIDER_LIMIT: 'AI服务额度或速率受限，请稍后重试', RECEIPT_PROVIDER_ERROR: 'AI服务商返回错误，原图已保存，请稍后重试', RECEIPT_CONNECTION: '后端无法连接AI服务，请检查服务器网络', RECEIPT_TIMEOUT: 'AI识别超时，原图已保存，可稍后重试', RECEIPT_INVALID_RESULT: 'AI识别结果格式无效，原图已保存', RECEIPT_INCOMPLETE: 'AI识别结果不完整，请重试或手工录入', RECEIPT_REFUSED: 'AI无法处理此图片，请重新拍摄或手工录入', BACKEND_REDIRECT: '后端地址发生跳转，请检查 HTTPS 配置', BACKEND_CONFIG: '后端 HTTPS 地址配置无效', RUNTIME_UNSUPPORTED: '当前运行时不支持识别网络接口', IMAGE_TOO_LARGE: '照片过大，请重新拍摄', IMAGE_ENCODING_UNSUPPORTED: '当前运行时不支持照片格式转换', IMAGE_ENCODING_FAILED: '照片转换失败，请重新拍摄', RECEIPT_NOT_FOUND: '未识别到账单，请重新拍摄', RECOGNITION_FAILED: '识别失败，请重试' };
        const recognized = state === 'recognized' && !!result;
        if (recognized) {
          this.lastResultSwipe = null;
          this.resultValues = normalizeReviewValues(result.values);
          this.noteDirty = false;
          const resultNotice = (result.warnings || []).filter(note => typeof note === 'string' && (note.includes('已参考过往') || note.includes('补全'))).join('；');
          this.setData({ recognitionState: state, authorizationVisible: false, authorizationCode: '', authorizationUrl: '', billVisible: true, receiptId: result.receiptId || '', bill: presentBill(this.resultValues), selectedAction: 'confirm', resultState: 'pending', resultCountdown: AUTO_CONFIRM_SECONDS, resultMessage: AUTO_CONFIRM_SECONDS + '秒后自动记为未入账单据', resultNotice, voiceActive: false, voiceState: 'idle', voiceTranscript: '', voiceScrollTop: 0, busy: false, canRetry: false, message: '' });
          this.startAutoConfirmCountdown();
          return;
        }
        this.setData({ recognitionState: state, ...(!busy ? { authorizationVisible: false, authorizationCode: '', authorizationUrl: '' } : {}), billVisible: false, receiptId: '', bill: {}, resultState: 'idle', resultCountdown: 0, resultMessage: '', resultNotice: '', voiceActive: false, voiceState: 'idle', voiceTranscript: '', voiceScrollTop: 0, busy: busy || !!this.controller?.snapshot().busy || this.captureActionBusy, canRetry: state === 'failed', ...(state === 'recognizing' ? { message: '正在识别账单…' } : state === 'failed' ? { message: messages[error] || messages.RECOGNITION_FAILED } : {}) });
      },
    });
    const resolveImageCapture = () => typeof ImageCapture === 'function' ? ImageCapture : (typeof globalThis.ImageCapture === 'function' ? globalThis.ImageCapture : null);
    this.controller = createViewfinderController({
      requestStream: constraints => {
        if (typeof globalThis.navigator?.mediaDevices?.getUserMedia !== 'function') throw Object.assign(new Error('运行时未提供 getUserMedia'), { code: 'PREVIEW_UNSUPPORTED' });
        return globalThis.navigator.mediaDevices.getUserMedia(constraints);
      },
      createPreviewURL: stream => {
        if (typeof globalThis.URL?.createObjectURL !== 'function' || typeof globalThis.URL?.revokeObjectURL !== 'function') throw Object.assign(new Error('运行时未提供 MediaStream 预览地址接口'), { code: 'PREVIEW_UNSUPPORTED' });
        return globalThis.URL.createObjectURL(stream);
      },
      revokePreviewURL: url => globalThis.URL.revokeObjectURL(url),
      cameraFactory: () => wx.media?.createCameraContext?.(),
      aeWarmupMs: 800,
      canTakeLivePhoto: () => {
        const ImageCaptureCtor = resolveImageCapture();
        if (!ImageCaptureCtor) return false;
        const proto = ImageCaptureCtor.prototype;
        return typeof proto?.takePhoto === 'function' || !proto || typeof proto.grabFrame !== 'function';
      },
      takeLivePhoto: async track => {
        const ImageCaptureCtor = resolveImageCapture();
        if (!ImageCaptureCtor) throw Object.assign(new Error('运行时未提供 ImageCapture 接口'), { code: 'CAPTURE_UNSUPPORTED' });
        const imageCapture = new ImageCaptureCtor(track);
        if (typeof imageCapture?.takePhoto !== 'function') throw Object.assign(new Error('运行时不支持 ImageCapture.takePhoto'), { code: 'CAPTURE_UNSUPPORTED' });
        const blob = await imageCapture.takePhoto();
        return readImageBlob(blob);
      },
      canGrabFrame: () => {
        const ImageCaptureCtor = resolveImageCapture();
        const hasEncoder = typeof globalThis.Canvas === 'function' || typeof globalThis.OffscreenCanvas === 'function';
        return Boolean(ImageCaptureCtor && hasEncoder);
      },
      grabFrame: track => {
        const ImageCaptureCtor = resolveImageCapture();
        if (!ImageCaptureCtor) throw Object.assign(new Error('运行时未提供 ImageCapture 接口'), { code: 'CAPTURE_UNSUPPORTED' });
        const imageCapture = new ImageCaptureCtor(track);
        if (typeof imageCapture?.grabFrame !== 'function') throw Object.assign(new Error('运行时不支持 ImageCapture.grabFrame'), { code: 'CAPTURE_UNSUPPORTED' });
        return imageCapture.grabFrame();
      },
      encodeFrame: bitmap => encodeFrameToJpeg(bitmap, { runtime: globalThis, quality: 0.9 }),
      runtimeInfo: () => globalThis.navigator?.userAgent || '未知运行时',
      notify: ({ state, busy, photo, failure, preview }) => {
        const recognition = this.recognition.snapshot();
        const labels = { idle: '', opening: '正在打开相机…', previewing: '', capturing: '正在拍照…', captured: '正在识别账单…', unsupported: '当前运行时不支持相机', failed: '相机操作未成功' };
        let message = labels[state] || '';
        if (failure) {
          const stages = { preview: '实时取景', takeLivePhoto: '实时拍照', grabFrame: '截取画面', encode: 'JPG编码', camera: '创建相机', takePhoto: '拍摄接口', validate: '照片返回值校验' };
          const detail = failure.stage === 'validate'
            ? `data=${failure.dataType}，字节=${failure.byteLength ?? '未知'}，MIME=${failure.mimeType}`
            : [failure.step, failure.code, failure.message, failure.runtime].filter(Boolean).join(' / ');
          message += `。阶段：${stages[failure.stage] || failure.stage} / ${detail}`;
          this.logDiagnostic('[capture]', failure);
        }
        if (recognition.state === 'recognized') message = '';
        if (!preview || preview.playing) this.clearPreviewSettle();
        if (!preview) this.previewSettledSession = 0;
        const previewStatus = preview ? (preview.playing ? '实时取景播放中' : this.previewSettledSession === preview.id ? '实时取景中，滑动可重开' : '') : '';
        this.setData({ captureState: state, previewUrl: preview?.src || '', previewSession: preview?.id || 0, previewStatus, busy: busy || recognition.busy || this.captureActionBusy || !!this.bindingAbort, ...(this.bindingReady ? { canRetry: !!failure || recognition.state === 'failed', message } : {}) }, () => {
          if (preview) {
            this.mountPreview(preview.id);
            this.schedulePreviewSettle(preview.id);
          }
        });
        if (photo && !this.data.billVisible) this.photoDisplay.show(photo);
        else if (!photo) this.photoDisplay.clear();
        this.maybeOpenPreview();
      },
    });
  },
  onShow() {
    this.pageHidden = false; this.wantsPreview = true;
    if (this.pageReady) return this.maybeOpenPreview();
  },
  onReady() { this.pageReady = true; this.wantsPreview = true; return this.maybeOpenPreview(); },
  bindingError(code) {
    const messages = { AUTH_STORAGE_UNAVAILABLE: '当前运行时不支持保存设备绑定，请升级运行时', AUTH_STORAGE_FAILED: '设备绑定存储失败，请重试', DEVICE_ACCESS_DENIED: '已拒绝绑定，请重新绑定', DEVICE_CODE_EXPIRED: '绑定码已过期，请重新绑定', DEVICE_CODE_USED: '绑定码已使用，请重新绑定', DEVICE_RATE_LIMIT: '绑定请求过于频繁，请稍后重试', DEVICE_ENDPOINT_UNAVAILABLE: '后端尚未部署设备绑定接口', TIMEOUT: '绑定请求超时，请重试', NETWORK_ERROR: '连接失败，请检查网络后重试', BACKEND_UNAVAILABLE: '绑定服务暂不可用，请稍后重试', INVALID_RESULT: '绑定返回结果无效，请重试' };
    return messages[code] || '设备绑定未完成，请重试';
  },
  async ensureBinding() {
    if (!this.pageReady || !this.allowCameraAction() || this.bindingAbort || this.bindingReady) return false;
    if (this.receiptApi.hasSavedAuthorization?.()) {
      this.bindingReady = true;
      this.setData({ bindingState: 'bound', busy: false, canRetry: false, message: '', authorizationVisible: false, authorizationCode: '', authorizationUrl: '' });
      return await this.maybeOpenPreview();
    }
    const current = ++this.bindingRun, request = new AbortController(); this.bindingAbort = request;
    this.setData({ bindingState: 'checking', busy: true, canRetry: false, message: '正在检查绑定…' });
    try {
      await this.receiptApi.authorize({ signal: request.signal });
      if (!this.allowCameraAction() || current !== this.bindingRun) return false;
      this.bindingReady = true; this.bindingAbort = null;
      this.setData({ bindingState: 'bound', busy: false, canRetry: false, message: '', authorizationVisible: false, authorizationCode: '', authorizationUrl: '' });
      return await this.maybeOpenPreview();
    } catch (failure) {
      if (this.allowCameraAction() && current === this.bindingRun) {
        this.wantsPreview = false;
        this.setData({ bindingState: 'failed', busy: false, canRetry: true, authorizationVisible: false, authorizationCode: '', authorizationUrl: '', message: this.bindingError(failure?.message) });
      }
      return false;
    } finally { if (this.bindingAbort === request) this.bindingAbort = null; }
  },
  cancelBinding() {
    this.bindingRun++; this.bindingReady = false;
    this.bindingAbort?.abort(); this.bindingAbort = null;
  },
  maybeOpenPreview() {
    if (!this.pageReady || this.pageHidden || this.pageClosed || !this.wantsPreview || this.previewStarting || this.captureActionBusy || this.data.billVisible) return false;
    if (!this.bindingReady) return this.ensureBinding();
    const current = this.controller?.snapshot();
    if (!current || current.busy || current.state !== 'idle' || this.recognition.snapshot().busy) return false;
    return this.startPreview();
  },
  async startPreview() {
    if (!this.allowCameraAction() || !this.bindingReady || this.previewStarting) return false;
    this.previewStarting = true;
    try {
      this.recognition.cancel();
      return await this.controller.start();
    } catch (error) { this.reportActionFailure('打开预览', error); return false; }
    finally { this.previewStarting = false; this.maybeOpenPreview(); }
  },
  clearResultTimers() {
    if (this.resultCountdownTimer != null) clearTimeout(this.resultCountdownTimer);
    if (this.resultReturnTimer != null) clearTimeout(this.resultReturnTimer);
    this.resultCountdownTimer = null; this.resultReturnTimer = null;
    this.resultRun++;
    this.discardAbort?.abort(); this.discardAbort = null;
  },
  startAutoConfirmCountdown() {
    if (this.resultCountdownTimer != null) clearTimeout(this.resultCountdownTimer);
    this.resultCountdownTimer = null;
    if (!this.allowCameraAction() || !this.data.billVisible || this.data.voiceActive || this.data.resultState !== 'pending') return;
    let remaining = AUTO_CONFIRM_SECONDS;
    const run = this.resultRun;
    this.setData({ resultCountdown: remaining, resultMessage: remaining + '秒后自动记为未入账单据' });
    const tick = () => {
      this.resultCountdownTimer = null;
      if (!this.allowCameraAction() || run !== this.resultRun || !this.data.billVisible || this.data.voiceActive || this.data.resultState !== 'pending') return;
      remaining -= 1;
      if (remaining <= 0) {
        this.confirmResult(null, { auto: true });
        return;
      }
      this.setData({ resultCountdown: remaining, resultMessage: remaining + '秒后自动记为未入账单据' });
      this.resultCountdownTimer = setTimeout(tick, 1000);
      this.resultCountdownTimer?.unref?.();
    };
    this.resultCountdownTimer = setTimeout(tick, 1000);
    this.resultCountdownTimer?.unref?.();
  },
  scheduleReturnToPreview() {
    if (this.resultReturnTimer != null) clearTimeout(this.resultReturnTimer);
    const run = this.resultRun;
    this.resultReturnTimer = setTimeout(() => {
      this.resultReturnTimer = null;
      if (!this.allowCameraAction() || run !== this.resultRun) return;
      this.recognition.cancel();
      this.resultValues = null; this.noteDirty = false;
      this.setData({ billVisible: false, bill: {}, receiptId: '', resultState: 'idle', resultCountdown: 0, resultMessage: '', resultNotice: '', voiceActive: false, voiceState: 'idle', voiceTranscript: '', voiceScrollTop: 0, selectedAction: 'confirm', message: '' });
      this.wantsPreview = true;
      this.maybeOpenPreview();
    }, RETURN_TO_PREVIEW_MS);
    this.resultReturnTimer?.unref?.();
  },
  async persistVoiceNote({ finishAfterSave = false } = {}) {
    if (!this.allowCameraAction() || !this.data.billVisible) return false;
    this.clearResultTimers();
    const run = this.resultRun;
    this.lastDraftError = '';
    this.setData({ resultState: 'saving', resultCountdown: 0, resultMessage: '正在写入知产备注…' });
    const saved = await this.drafts.run(this.data.receiptId, this.resultValues || {});
    if (!this.allowCameraAction() || run !== this.resultRun) return false;
    if (saved) {
      this.noteDirty = false;
      const noteText = this.resultValues?.note || '';
      if (finishAfterSave) {
        this.setData({ selectedAction: 'confirm', resultState: 'confirmed', resultCountdown: 0, resultMessage: '备注已保存并记为未入账单据，即将返回取景…' });
        this.scheduleReturnToPreview();
        return true;
      }
      const notice = noteText ? '备注已写入：' + noteText : '备注已清空并同步知产';
      this.setData({ resultState: 'pending', selectedAction: 'confirm', resultNotice: notice });
      this.startAutoConfirmCountdown();
      return true;
    }
    if (this.lastDraftError === 'AUTH_REQUIRED') {
      this.discard('authorization-expired');
      this.setData({ bindingState: 'failed', busy: false, canRetry: true, message: '设备绑定已失效，请重新绑定' });
      return false;
    }
    const messages = {
      RECEIPT_ID_REQUIRED: '未取得单据标识，无法写入知产备注',
      DRAFT_VERSION_CONFLICT: '单据草稿已有更新，请在知产网站核对',
      RECEIPT_ALREADY_LINKED: '该单据已入账，不能修改备注',
    };
    this.setData({ resultState: 'failed', selectedAction: 'confirm', resultCountdown: 0, resultMessage: messages[this.lastDraftError] || '备注已整理但写入知产失败，可点确定重试保存' });
    return false;
  },
  startVoiceNote(event) {
    event?.preventDefault?.(); event?.stopPropagation?.();
    if (!this.allowCameraAction() || !this.data.billVisible || this.data.voiceActive || !['pending', 'failed'].includes(this.data.resultState)) return false;
    if (!this.acceptCaptureInput(event, 'result-note')) return false;
    this.clearResultTimers();
    this.setData({ selectedAction: 'stop', resultCountdown: 0 });
    return this.voice.run(this.resultValues || normalizeReviewValues(), { targetField: 'note' });
  },
  stopVoiceNote(event) {
    event?.preventDefault?.(); event?.stopPropagation?.();
    if (!this.allowCameraAction() || !this.data.billVisible || !this.data.voiceActive || this.data.voiceState !== 'listening') return false;
    if (!this.acceptCaptureInput(event, 'voice-stop')) return false;
    return this.voice.stop();
  },
  cancelVoiceNote(event) {
    event?.preventDefault?.(); event?.stopPropagation?.();
    if (!this.allowCameraAction() || !this.data.billVisible || !this.data.voiceActive) return false;
    if (!this.acceptCaptureInput(event, 'voice-cancel')) return false;
    this.voice.cancel();
    return true;
  },
  confirmResult(event, { auto = false } = {}) {
    if (!auto) { event?.preventDefault?.(); event?.stopPropagation?.(); }
    if (!this.allowCameraAction() || !this.data.billVisible || this.data.voiceActive || !['pending', 'failed'].includes(this.data.resultState)) return false;
    if (!auto && !this.acceptCaptureInput(event, 'result-confirm')) return false;
    if (this.noteDirty) return this.persistVoiceNote({ finishAfterSave: true });
    this.clearResultTimers();
    this.setData({ selectedAction: 'confirm', resultState: 'confirmed', resultCountdown: 0, resultMessage: auto ? '已自动记为未入账单据，即将返回取景…' : '已记为未入账单据，即将返回取景…' });
    this.scheduleReturnToPreview();
    return true;
  },
  async discardResult(event) {
    event?.preventDefault?.(); event?.stopPropagation?.();
    if (!this.allowCameraAction() || !this.data.billVisible || this.data.voiceActive || !['pending', 'failed'].includes(this.data.resultState)) return false;
    if (!this.acceptCaptureInput(event, 'result-discard')) return false;
    this.clearResultTimers();
    this.drafts?.cancel();
    if (!this.data.receiptId) {
      this.setData({ selectedAction: 'discard', resultState: 'failed', resultCountdown: 0, resultMessage: '未取得单据标识，无法从知产删除' });
      return false;
    }
    const request = new AbortController(), run = ++this.resultRun;
    this.discardAbort = request;
    this.setData({ selectedAction: 'discard', resultState: 'discarding', resultCountdown: 0, resultMessage: '正在放弃并从知产删除…' });
    try {
      await this.receiptApi.discardReceipt(this.data.receiptId, { signal: request.signal });
      if (!this.allowCameraAction() || run !== this.resultRun) return false;
      this.discardAbort = null;
      this.noteDirty = false;
      this.setData({ resultState: 'discarded', resultCountdown: 0, resultMessage: '已放弃，未记录到知产，即将返回取景…' });
      this.scheduleReturnToPreview();
      return true;
    } catch (error) {
      if (this.discardAbort === request) this.discardAbort = null;
      if (!this.allowCameraAction() || run !== this.resultRun || error?.message === 'CANCELLED') return false;
      if (error?.message === 'AUTH_REQUIRED') {
        this.discard('authorization-expired');
        this.setData({ bindingState: 'failed', busy: false, canRetry: true, message: '设备绑定已失效，请重新绑定' });
        return false;
      }
      const messages = {
        DISCARD_ENDPOINT_UNAVAILABLE: '后端尚未部署放弃接口，请更新后端后重试',
        RECEIPT_ALREADY_LINKED: '该单据已入账，不能放弃',
        RECEIPT_ID_REQUIRED: '未取得单据标识，无法从知产删除',
        TIMEOUT: '放弃超时，尚未确认删除，请重试',
        NETWORK_ERROR: '连接失败，尚未删除，请重试',
        BACKEND_UNAVAILABLE: '服务暂不可用，尚未删除，请重试',
      };
      this.setData({ resultState: 'failed', resultCountdown: 0, resultMessage: messages[error?.message] || '放弃失败，尚未删除，请重试' });
      return false;
    }
  },
  clearPreviewSettle() {
    if (this.previewSettleTimer != null) clearTimeout(this.previewSettleTimer);
    this.previewSettleTimer = null;
  },
  schedulePreviewSettle(id) {
    if (!this.allowCameraAction() || this.data.billVisible || this.data.photoVisible || this.data.authorizationVisible) return;
    const current = this.controller?.snapshot().preview;
    if (!current || current.id !== id || current.playing || this.previewSettledSession === id || this.previewSettleTimer != null) return;
    this.previewSettleTimer = setTimeout(() => {
      this.previewSettleTimer = null;
      const active = this.controller?.snapshot();
      if (!this.allowCameraAction() || this.data.billVisible || this.data.photoVisible || this.data.authorizationVisible) return;
      if (active?.state !== 'previewing' || active.preview?.id !== id || active.preview.playing) return;
      this.previewSettledSession = id;
      this.setData({ previewStatus: '实时取景中，滑动可重开' }, () => {
        if (!this.allowCameraAction() || this.data.billVisible || this.data.photoVisible || this.data.authorizationVisible) return;
        const latest = this.controller?.snapshot();
        if (latest?.state !== 'previewing' || latest.preview?.id !== id || latest.preview.playing) return;
        try { wx.createVideoContext?.('receipt-viewfinder')?.play?.(); } catch {}
      });
    }, 100);
    this.previewSettleTimer?.unref?.();
  },
  mountPreview(id) {
    if (!this.allowCameraAction() || this.data.billVisible || this.data.photoVisible || this.data.authorizationVisible) return false;
    return this.controller?.activatePreview(id, () => {
      const video = wx.createVideoContext?.('receipt-viewfinder');
      if (!video || typeof video.play !== 'function') return false;
      video.play(); return true;
    });
  },
  restartPreview(event) {
    event?.preventDefault?.(); event?.stopPropagation?.();
    if (!this.allowCameraAction() || !this.bindingReady || this.data.billVisible || this.data.photoVisible || this.data.authorizationVisible || this.recognition.snapshot().busy || this.controller.snapshot().busy || this.controller.snapshot().state !== 'previewing') return false;
    if (!this.acceptCaptureInput(event, 'restart-preview')) return false;
    this.wantsPreview = false;
    this.controller.discard('preview-retry');
    this.wantsPreview = true;
    return this.maybeOpenPreview();
  },
  previewEventSession(event) {
    const raw = event?.currentTarget?.dataset?.session ?? event?.target?.dataset?.session;
    if (raw !== undefined && raw !== null && raw !== '') return Number(raw);
    return this.data.previewUrl && this.data.previewSession ? this.data.previewSession : NaN;
  },
  previewPlaying(event) {
    if (this.pageHidden || this.pageClosed) return false;
    return this.controller?.markPlaying(this.previewEventSession(event));
  },
  previewError(event) {
    if (this.pageClosed) return false;
    return this.controller?.videoError(this.previewEventSession(event), new Error(event?.detail?.message || '原生视频组件无法播放摄像头流'));
  },
  logDiagnostic(tag, value) { try { console.log(tag, JSON.stringify(value)); } catch {} },
  reportActionFailure(action, error) {
    if (this.pageClosed) return;
    this.wantsPreview = false;
    try { this.controller?.discard('action-error'); } catch {}
    this.setData({ busy: false, captureState: 'failed', canRetry: true, message: action + '失败：' + String(error?.errMsg || error?.message || error).slice(0, 160) });
  },
  allowCameraAction() { return !this.pageClosed && !this.pageHidden; },
  onHide() {
    this.pageHidden = true;
    this.clearResultTimers();
    this.voice?.cancel(); this.drafts?.cancel();
    this.resultValues = null; this.noteDirty = false;
    this.setData({ voiceActive: false, voiceState: 'idle', voiceTranscript: '', voiceScrollTop: 0 });
    this.wantsPreview = false; this.pendingKeyAction = null; this.lastCaptureInput = null; this.lastPreviewSwipe = null; this.lastResultSwipe = null; this.clearPreviewSettle(); this.previewSettledSession = 0; this.captureRun++; this.captureActionBusy = false;
    this.cancelBinding(); this.recognition?.cancel(); this.controller?.discard('hidden'); this.photoDisplay?.clear();
  },
  onUnload() {
    this.pageHidden = true; this.pageClosed = true;
    this.clearResultTimers();
    this.voice?.close(); this.drafts?.cancel();
    this.resultValues = null; this.noteDirty = false;
    this.setData({ voiceActive: false, voiceState: 'idle', voiceTranscript: '', voiceScrollTop: 0 });
    this.wantsPreview = false; this.pendingKeyAction = null; this.lastCaptureInput = null; this.lastPreviewSwipe = null; this.lastResultSwipe = null; this.clearPreviewSettle(); this.previewSettledSession = 0; this.captureRun++; this.captureActionBusy = false;
    this.cancelBinding(); this.recognition?.close(); this.receiptApi?.close(); this.controller?.close('unload'); this.photoDisplay?.close();
  },
  keyboardAction() {
    if (this.data.billVisible && this.data.voiceActive) {
      if (this.data.selectedAction === 'cancel') return 'voice-cancel';
      return this.data.voiceState === 'listening' ? 'voice-stop' : null;
    }
    if (this.data.billVisible) return ['pending', 'failed'].includes(this.data.resultState) ? 'result-' + this.data.selectedAction : null;
    if (this.captureActionBusy || this.recognition?.snapshot().busy) return null;
    if (this.data.canRetry) return 'retry';
    return this.controller?.snapshot().state === 'previewing' ? 'confirm-photo' : null;
  },
  onKeyDown(event) {
    if (!this.allowCameraAction() || event.repeat || event.code !== 'Enter') return;
    this.keySequence++;
    // A press begun before preview is ready must not become a shutter on release.
    this.pendingKeyAction = this.keyboardAction() || (this.data.billVisible ? null : 'ignore');
  },
  onKeyUp(event) {
    if (!this.allowCameraAction() || event.repeat) return;
    if (event.code === 'Backspace' || event.code === 'Escape') {
      if (this.data.billVisible && this.data.voiceActive) { event.preventDefault(); return this.cancelVoiceNote(event); }
      this.discard('return'); return;
    }
    if (!this.data.billVisible && !this.data.photoVisible && !this.data.authorizationVisible && this.data.captureState === 'previewing' && ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.code)) {
      const time = Date.now(), previous = this.lastPreviewSwipe;
      if (previous && previous.code !== event.code && time >= previous.time && time - previous.time < 200) { event.preventDefault(); return false; }
      this.lastPreviewSwipe = { time, code: event.code };
      if (this.pendingKeyAction) this.pendingKeyAction = 'ignore';
      return this.restartPreview(event);
    }
    if (this.data.billVisible && ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.code)) {
      event.preventDefault();
      if (this.data.voiceActive || ['pending', 'failed'].includes(this.data.resultState)) {
        const delta = ['ArrowLeft', 'ArrowUp'].includes(event.code) ? -1 : 1, time = Date.now(), previous = this.lastResultSwipe;
        // Some hosts deliver both axis aliases for a single temple swipe.
        if (previous && previous.delta === delta && previous.code !== event.code && time >= previous.time && time - previous.time < 200) return;
        this.lastResultSwipe = { delta, time, code: event.code };
        if (this.pendingKeyAction) this.pendingKeyAction = 'ignore';
        const actions = this.data.voiceActive
          ? (this.data.voiceState === 'listening' ? ['stop', 'cancel'] : ['cancel'])
          : ['confirm', 'note', 'discard'];
        const index = Math.max(0, actions.indexOf(this.data.selectedAction));
        const next = actions[(index + delta + actions.length) % actions.length];
        this.setData({ selectedAction: next });
        if (!this.data.voiceActive && this.data.resultState === 'pending') this.startAutoConfirmCountdown();
      }
      return;
    }
    if (event.code !== 'Enter') return;
    let action = this.pendingKeyAction || this.keyboardAction();
    const previous = this.lastCaptureInput, elapsed = previous ? Date.now() - previous.time : -1;
    if (!this.pendingKeyAction && previous?.source === 'tap' && previous.keySequence === this.keySequence && elapsed >= 0 && elapsed < 750) action = previous.action;
    this.pendingKeyAction = null;
    if (!action) return;
    event.preventDefault();
    if (action === 'ignore') return false;
    if (action === 'voice-stop') return this.stopVoiceNote(event);
    if (action === 'voice-cancel') return this.cancelVoiceNote(event);
    if (action === 'result-confirm') return this.confirmResult(event);
    if (action === 'result-note') return this.startVoiceNote(event);
    if (action === 'result-discard') return this.discardResult(event);
    return action === 'retry' ? this.retry(event) : action === 'open-preview' ? this.openPreview(event) : action === 'restart-preview' ? this.restartPreview(event) : this.confirmCapture(event);
  },
  acceptCaptureInput(event, action) {
    const source = event?.code === 'Enter' ? 'key' : 'tap', time = Date.now(), previous = this.lastCaptureInput;
    const freshKey = source === 'key' && this.keySequence > (previous?.keySequence ?? -1);
    const sameNoteControl = ['result-note', 'voice-stop'].includes(previous?.action) && ['result-note', 'voice-stop'].includes(action);
    const sameCancelControl = ['result-discard', 'voice-cancel'].includes(previous?.action) && ['result-discard', 'voice-cancel'].includes(action);
    if (previous && (previous.action === action || sameNoteControl || sameCancelControl) && previous.source !== source && !freshKey && time >= previous.time && time - previous.time < 750) return false;
    this.lastCaptureInput = { source, time, action, keySequence: this.keySequence }; return true;
  },
  openPreview(event) {
    if (!this.allowCameraAction() || this.captureActionBusy || this.recognition.snapshot().busy || this.controller.snapshot().busy) return Promise.resolve(false);
    if (!this.acceptCaptureInput(event, 'open-preview')) return Promise.resolve(false);
    this.wantsPreview = true; return this.bindingReady ? this.startPreview() : this.ensureBinding();
  },
  async confirmCapture(event) {
    event?.preventDefault?.(); event?.stopPropagation?.();
    if (!this.allowCameraAction() || !this.bindingReady || this.data.billVisible || this.captureActionBusy || this.recognition.snapshot().busy || this.controller.snapshot().busy || this.controller.snapshot().state !== 'previewing') return false;
    if (!this.acceptCaptureInput(event, 'confirm-photo')) return false;
    this.wantsPreview = false; this.captureActionBusy = true; const current = ++this.captureRun;
    try {
      if (!await this.controller.confirm() || !this.allowCameraAction() || current !== this.captureRun) return false;
      this.captureActionBusy = false;
      return await this.runRecognition(this.controller.snapshot().photo);
    } catch (error) { this.reportActionFailure('拍摄', error); return false; }
    finally {
      if (current === this.captureRun) {
        this.captureActionBusy = false;
        if (!this.pageClosed) this.setData({ busy: this.controller.snapshot().busy || this.recognition.snapshot().busy });
        this.maybeOpenPreview();
      }
    }
  },
  async runRecognition(photo) {
    const current = this.captureRun;
    const ok = await this.recognition.run(photo);
    if (ok && this.allowCameraAction() && current === this.captureRun && this.recognition.snapshot().state === 'recognized') {
      this.wantsPreview = false; this.photoDisplay.clear(); this.controller.discard('recognized');
      return true;
    }
    if (this.allowCameraAction() && current === this.captureRun && this.recognition.snapshot().error === 'AUTH_REQUIRED') {
      this.discard('authorization-expired');
      this.setData({ bindingState: 'failed', busy: false, canRetry: true, message: '设备绑定已失效，请重新绑定' });
    }
    return false;
  },
  retry(event) {
    if (!this.allowCameraAction() || this.data.billVisible || this.captureActionBusy || this.recognition.snapshot().busy) return Promise.resolve(false);
    if (!this.acceptCaptureInput(event, 'retry')) return Promise.resolve(false);
    if (!this.bindingReady) { this.wantsPreview = true; return this.ensureBinding(); }
    const photo = this.controller.snapshot().photo;
    return photo ? this.runRecognition(photo) : this.openPreview(event);
  },
  retake() {
    if (!this.allowCameraAction() || this.captureActionBusy || this.recognition.snapshot().busy || this.data.voiceActive || ['discarding', 'saving'].includes(this.data.resultState)) return false;
    this.discard('retake'); this.wantsPreview = true; return this.maybeOpenPreview();
  },
  capture(event) { return this.data.canRetry ? this.retry(event) : this.confirmCapture(event); },
  discard(reason = 'cancel') {
    this.clearResultTimers();
    this.voice?.cancel(); this.drafts?.cancel();
    this.resultValues = null; this.noteDirty = false;
    this.setData({ voiceActive: false, voiceState: 'idle', voiceTranscript: '', voiceScrollTop: 0 });
    this.wantsPreview = false; this.pendingKeyAction = null; this.lastCaptureInput = null; this.lastPreviewSwipe = null; this.lastResultSwipe = null; this.clearPreviewSettle(); this.previewSettledSession = 0; this.captureRun++; this.captureActionBusy = false;
    this.cancelBinding(); this.recognition?.cancel(); this.controller?.discard(reason); this.photoDisplay?.clear();
  },
};
</script>
<page>
<view class="bill-screen" ink:if="{{billVisible}}">
<view class="bill-fields" ink:if="{{!voiceActive}}">
  <view class="bill-row merchant-row"><text class="field-label">商户：</text><scroll-view class="field-value merchant-value" scroll-y="true"><text class="field-text merchant-text">{{bill.merchant}}</text></scroll-view></view>
  <view class="bill-row amount-row"><view class="amount-field"><text class="field-label">金额：</text><scroll-view class="field-value" scroll-x="true"><view class="total"><text class="currency">{{bill.currencySymbol}}</text><text class="amount">{{bill.amountText}}</text><text class="currency-code" ink:if="{{bill.currencyCode}}">({{bill.currencyCode}})</text><text class="currency-notice" ink:if="{{bill.currencyNotice}}">{{bill.currencyNotice}}</text></view></scroll-view></view><view class="category-field"><text class="field-label">分类：</text><scroll-view class="field-value" scroll-x="true"><text class="field-text">{{bill.category}}</text></scroll-view></view></view>
  <view class="bill-row date-row"><view class="date-field"><text class="field-label">时间：</text><scroll-view class="field-value" scroll-x="true"><text class="field-text">{{bill.expenseDate}}</text></scroll-view></view><view class="code-field"><text class="field-label">币种：</text><scroll-view class="field-value" scroll-x="true"><text class="field-text">{{bill.currencyCode}}</text></scroll-view></view></view>
  <view class="bill-row account-row"><view class="account-field"><text class="field-label">账户：</text><scroll-view class="field-value" scroll-x="true"><text class="field-text">{{bill.account}}</text></scroll-view></view><view class="note-field"><text class="field-label">备注：</text><scroll-view class="field-value" scroll-x="true"><text class="field-text">{{bill.note}}</text></scroll-view></view></view>
</view>
<view class="voice-panel" ink:if="{{voiceActive}}">
  <text class="voice-title">{{voiceState === 'listening' ? '语音备注 · 正在收音' : voiceState === 'stopping' ? '正在结束收音' : '正在由AI整理备注'}}</text>
  <text class="voice-hint">{{resultMessage}}</text>
  <scroll-view class="voice-transcript" scroll-y="true" scroll-top="{{voiceScrollTop}}"><text class="voice-text">{{voiceTranscript || '请说出备注内容…'}}</text></scroll-view>
</view>
<scroll-view class="result-status" scroll-y="true" ink:if="{{!voiceActive && (resultMessage || resultNotice)}}"><text class="result-notice" ink:if="{{resultNotice}}">{{resultNotice}}</text><text class="result-message" ink:if="{{resultMessage}}">{{resultMessage}}</text></scroll-view>
<view class="result-actions" ink:if="{{!voiceActive}}"><button class="{{selectedAction === 'confirm' ? 'selected' : ''}}" bindtap="confirmResult" disabled="{{resultState !== 'pending' && resultState !== 'failed'}}">确定</button><button class="{{selectedAction === 'note' ? 'selected' : ''}}" bindtap="startVoiceNote" disabled="{{resultState !== 'pending' && resultState !== 'failed'}}">备注</button><button class="{{selectedAction === 'discard' ? 'selected' : ''}}" bindtap="discardResult" disabled="{{resultState !== 'pending' && resultState !== 'failed'}}">放弃</button></view>
<view class="result-actions" ink:if="{{voiceActive}}"><button class="{{selectedAction === 'stop' ? 'selected' : ''}}" bindtap="stopVoiceNote" disabled="{{voiceState !== 'listening'}}">{{voiceState === 'listening' ? '结束收音' : voiceState === 'stopping' ? '结束中…' : '整理中…'}}</button><button class="{{selectedAction === 'cancel' ? 'selected' : ''}}" bindtap="cancelVoiceNote">取消</button></view>
</view>
<view class="{{billVisible ? 'screen capture-screen screen-hidden' : 'screen capture-screen'}}">
<view class="authorization" ink:if="{{authorizationVisible}}"><text class="hint">请先绑定知产</text><text class="authorization-url">{{authorizationUrl}}</text><text class="authorization-code">{{authorizationCode}}</text><text class="hint">手机核对绑定码，允许识别并保存原图</text></view>
<view class="preview-frame" ink:if="{{bindingState === 'bound' && !billVisible && !photoVisible && !authorizationVisible}}" bindtap="capture"><video id="receipt-viewfinder" ink:if="{{previewUrl}}" data-session="{{previewSession}}" src="{{previewUrl}}" class="viewfinder" autoplay="true" muted="true" object-fit="contain" bindplaying="previewPlaying" binderror="previewError"></video></view>
<canvas id="captured-photo" width="400" height="180" class="{{photoVisible && !billVisible && !authorizationVisible ? 'photo-canvas' : 'photo-canvas photo-hidden'}}"></canvas>
<text class="preview-status" ink:if="{{previewStatus && previewUrl && !billVisible && !photoVisible && !authorizationVisible}}">{{previewStatus}}</text>
<text class="hint" ink:if="{{!billVisible && !authorizationVisible}}">{{message || entryHint}}</text>
<text class="hint" ink:if="{{!billVisible && !authorizationVisible && photoMessage}}">{{photoMessage}}</text>
<button class="retry" ink:if="{{!billVisible && canRetry}}" bindtap="retry" disabled="{{busy}}">{{bindingState === 'failed' ? '重新绑定' : '重试'}}</button>
<button class="retry" ink:if="{{!billVisible && canRetry && photoVisible}}" bindtap="retake" disabled="{{busy}}">重拍</button>
</view></page>
<style>
.screen { width:100%; height:100%; box-sizing:border-box; padding:12px; background-color:#000; color:#40ff5e; display:flex; flex-direction:column; justify-content:center; }
.capture-screen { padding:8px; justify-content:flex-start; }
.screen-hidden { height:0; padding:0; overflow:hidden; visibility:hidden; }
.preview-frame { width:100%; flex:1; min-height:0; display:flex; flex-direction:column; align-self:center; }
.viewfinder { width:100%; flex:1; min-height:0; height:100%; }
.photo-canvas { width:100%; height:0; flex:1; min-height:0; align-self:center; object-fit:contain; }
.photo-hidden { height:0; flex:0; visibility:hidden; }
.preview-status { flex-shrink:0; font-size:12px; line-height:16px; text-align:center; padding-top:4px; }
.hint { font-size:16px; text-align:center; margin-top:8px; }
.retry { font-size:16px; margin-top:8px; }
.authorization { display:flex; flex-direction:column; align-items:center; }
.authorization-url { font-size:16px; text-align:center; margin-top:4px; overflow-wrap:anywhere; }
.authorization-code { font-size:40px; font-weight:700; margin-top:8px; }
.bill-screen { width:100%; height:100%; box-sizing:border-box; padding:12px 16px; background-color:#000; color:#40ff5e; font-size:18px; display:flex; flex-direction:column; }
.bill-fields { flex:1; min-height:112px; width:100%; display:flex; flex-direction:column; }
.bill-row { flex:1; min-height:28px; width:100%; display:flex; flex-direction:row; align-items:center; }
.field-label { flex-shrink:0; width:54px; font-size:18px; line-height:28px; }
.field-value { flex:1; min-width:0; height:28px; overflow-x:auto; overflow-y:hidden; }
.field-text { display:block; font-size:18px; line-height:28px; white-space:nowrap; }
/* Bound both the viewport and text leaf; do not depend on intrinsic glyph width. */
.merchant-value { width:0; overflow-x:hidden; overflow-y:auto; }
.merchant-text { width:100%; box-sizing:border-box; padding-right:8px; white-space:pre-wrap; overflow-wrap:anywhere; word-break:break-all; }
.amount-field, .date-field, .account-field { width:62%; min-width:0; display:flex; flex-direction:row; align-items:center; }
.category-field, .code-field, .note-field { flex:1; min-width:0; margin-left:12px; display:flex; flex-direction:row; align-items:center; }
.total { display:flex; flex-direction:row; align-items:baseline; height:28px; white-space:nowrap; }
.currency { flex-shrink:0; font-size:22px; line-height:28px; font-weight:600; }
.amount { flex-shrink:0; font-size:24px; line-height:28px; font-weight:700; }
.currency-code, .currency-notice { flex-shrink:0; margin-left:4px; font-size:14px; line-height:28px; }
.voice-panel { flex:1; min-height:0; display:flex; flex-direction:column; }
.voice-title { flex-shrink:0; font-size:18px; line-height:24px; }
.voice-hint { flex-shrink:0; font-size:14px; line-height:20px; }
.voice-transcript { flex:1; min-height:24px; width:100%; overflow-y:auto; margin-top:4px; }
.voice-text { display:block; font-size:18px; line-height:26px; white-space:pre-wrap; overflow-wrap:anywhere; }
.result-status { height:38px; width:100%; flex-shrink:0; overflow-y:auto; margin-top:4px; }
.result-notice, .result-message { display:block; font-size:13px; line-height:18px; text-align:center; overflow-wrap:anywhere; }
.result-actions { display:flex; flex-direction:row; flex-shrink:0; padding-top:8px; }
.result-actions button { flex:1; min-width:0; height:36px; font-size:16px; padding:4px 0; border:2px solid #155c24; background-color:#000; color:#40ff5e; }
.result-actions button + button { margin-left:12px; }
.result-actions .selected { border-color:#40ff5e; }
.result-actions button:disabled { opacity:0.4; }
@media (max-height:200px) {
  .bill-screen { padding:4px 12px; }
  .bill-fields { min-height:80px; }
  .bill-row { min-height:20px; }
  .field-label { width:42px; font-size:14px; line-height:20px; }
  .field-value { height:20px; }
  .field-text { font-size:14px; line-height:20px; }
  .total { height:20px; }
  .currency { font-size:18px; line-height:20px; }
  .amount { font-size:20px; line-height:20px; }
  .currency-code, .currency-notice { font-size:12px; line-height:20px; }
  .voice-title { font-size:15px; line-height:20px; }
  .voice-hint { font-size:12px; line-height:16px; }
  .voice-transcript { min-height:20px; margin-top:2px; }
  .voice-text { font-size:14px; line-height:20px; }
  .result-status { height:22px; margin-top:2px; }
  .result-notice, .result-message { font-size:11px; line-height:16px; }
  .result-actions { padding-top:4px; }
  .result-actions button { height:26px; font-size:13px; padding:0; }
}
</style>
