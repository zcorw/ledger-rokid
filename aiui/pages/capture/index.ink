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
import { fieldLabels, fieldValue, parseReviewOptions, choicesFor, scopeFieldResult, fieldFeedback } from '../../lib/field-review.js';
import { createDraftSaver } from '../../lib/receipt-draft.js';
import { createHeadPointer } from '../../lib/head-pointer.js';
import { KEYPAD_KEYS, sanitizeInitialAmount, applyAmountKey, formatKeypadDisplay, commitAmountValue } from '../../lib/amount-keypad.js';
import { parseDateParts, todayParts, offsetDateParts, stepDateField, formatIsoDate, weekdayLabel, buildMonthGrid, buildDayGrid } from '../../lib/date-picker.js';
import { DWELL_MS, MOTION_ARM_PX, DEFAULT_STAGE, SUMMARY_TARGETS, DATE_MAIN_TARGETS, DATE_MONTH_BACK, DATE_DAY_FOOTER, buildVoiceTargets, buildChoicePage, projectTargetRects, createMotionGate } from '../../lib/result-pointer.js';
const RETURN_TO_PREVIEW_MS = 1200;
const POINTER_INSET = 6;
const POINTER_FRAME_INTERVAL_MS = 33;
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
  data: {
    busy: false, bindingState: 'checking', captureState: 'idle', recognitionState: 'idle',
    recognitionStageText: '', recognitionProgressPct: 0, recognitionMetaText: '', recognitionHasPendingJob: false,
    previewUrl: '', previewSession: 0, previewStatus: '',
    photoVisible: false, photoMessage: '',
    billVisible: false, bill: {}, receiptId: '',
    resultView: 'summary', resultState: 'idle', resultMessage: '', resultNotice: '',
    pointerX: 240, pointerY: 176, pointerFocus: '', pointerProgressPct: 0, pointerArmed: false, pointerPaused: false, pointerError: '',
    keypadKeys: [], keypadRaw: '', keypadDisplay: '0', keypadError: '',
    dateMode: 'main', dateYear: 2026, dateMonth: 1, dateDay: 1, dateIso: '', dateWeekday: '',
    dateMonthItems: [], dateDayItems: [], dateDayPage: 0, dateDayRange: '1-16日', dateDayToggle: '17-31日', dateDayHasSecond: true,
    choiceField: '', choiceTitle: '', choiceCurrent: '', choiceLoading: false, choiceError: '', choicePage: 0, choiceTotalPages: 1, choiceCards: [], choiceFooter: [],
    voiceField: 'note', voiceTitle: '语音修改备注', voiceCurrent: '', voiceState: 'idle', voiceActive: false, voiceTranscript: '', voiceScrollTop: 0, voiceListening: false,
    authorizationVisible: false, authorizationCode: '', authorizationUrl: '',
    message: '正在检查绑定…', canRetry: false, entryHint: '距票面约50cm平放，单击拍照',
  },
  onLoad() {
    this.lastPreviewSwipe = null; this.previewSettleTimer = null; this.previewSettledSession = 0;
    this.resultReturnTimer = null; this.discardAbort = null; this.resultRun = 0;
    this.resultValues = null; this.draftDirty = false; this.lastDraftError = '';
    this.reviewOptionsCache = null; this.reviewOptionsPromise = null; this.reviewOptionsAbort = null;
    this.pageHidden = false; this.pageClosed = false; this.pageReady = false;
    this.wantsPreview = false; this.previewStarting = false; this.captureActionBusy = false; this.captureRun = 0;
    this.bindingReady = false; this.bindingRun = 0; this.bindingAbort = null;
    this.lastCaptureInput = null; this.keySequence = 0; this.pendingKeyAction = null;
    this.pointer = null; this.pointerStage = { ...DEFAULT_STAGE }; this.pointerRunning = false; this.pointerTargetIds = []; this.pointerViewToken = 0;
    this.suppressPointerFrames = false; this.lastPointerFrameAt = 0; this.lastPublishedFrame = null;
    this.motionGate = createMotionGate({ thresholdPx: MOTION_ARM_PX });
    this.initPointer(DEFAULT_STAGE);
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
        const activeField = options?.targetField || this.data.voiceField || 'note';
        const reply = await this.receiptApi.correct(values, transcript, { ...options, targetField: activeField });
        return scopeFieldResult(values, activeField, reply);
      },
      notify: ({ state, busy, transcript, result, error }) => {
        if (this.pageHidden || this.pageClosed) return;
        const activeField = this.data.voiceField || 'note';
        const label = fieldLabels[activeField] || '内容';
        const messages = {
          SPEECH_UNSUPPORTED: '当前眼镜不支持语音输入，请在知产网站修改' + label,
          SPEECH_PERMISSION: '未获得麦克风权限，账单已保留',
          SPEECH_EMPTY: '没有听清，请重新指向' + label + '收音',
          SPEECH_TIMEOUT: '等待最终转写超时，尚未修改' + label + '，请重试',
          SPEECH_ENDED: '收音意外结束，尚未整理' + label + '，请重试',
          SPEECH_INCOMPLETE: '未取得完整最终转写，请重试',
          SPEECH_TOO_LONG: '语音文字超过1000字，请精简后重试',
          SPEECH_MICROPHONE: '无法打开麦克风，账单已保留',
          SPEECH_NETWORK: '语音识别网络异常，请重试',
          SPEECH_LANGUAGE: '当前语音服务不支持中文识别',
          AUTH_REQUIRED: '设备授权已失效，请重新绑定',
        };
        if (busy) {
          const wasListening = this.data.voiceListening;
          const nowListening = state === 'listening';
          const message = nowListening ? '说完后指向「结束收音」停留1秒或按确认' : state === 'stopping' ? '正在结束收音并等待最终文字…' : '正在由AI整理' + label + '…';
          const shouldSwitchVoiceTargets = this.data.resultView !== 'voice' || wasListening !== nowListening;
          if (shouldSwitchVoiceTargets) {
            this.enterResultView('voice', {
              voiceActive: true, voiceState: state, voiceListening: nowListening,
              voiceTranscript: transcript || '', voiceScrollTop: (transcript?.length || 0) * 30,
              resultMessage: message,
            });
          } else {
            this.setData({ voiceActive: true, voiceState: state, voiceListening: nowListening, voiceTranscript: transcript || '', voiceScrollTop: (transcript?.length || 0) * 30, resultMessage: message });
          }
          return;
        }
        if (state === 'corrected' && result) {
          if (['matched', 'unchanged'].includes(result.fieldOutcome)) {
            const nextValue = result.values[activeField] || '';
            const changed = result.changedFields.length > 0;
            this.resultValues = normalizeReviewValues({ ...(this.resultValues || {}), [activeField]: nextValue });
            if (changed) {
              this.applyFieldUpdate({ [activeField]: nextValue }, label, nextValue, {
                voiceActive: false, voiceState: 'idle', voiceListening: false, voiceTranscript: transcript || '', voiceScrollTop: 0,
              });
              return;
            }
            const feedback = fieldFeedback(result, activeField);
            this.enterResultView('summary', {
              voiceActive: false, voiceState: 'idle', voiceListening: false, voiceTranscript: transcript || '', voiceScrollTop: 0,
              bill: presentBill(this.resultValues), resultState: this.draftDirty ? 'failed' : 'pending', resultMessage: feedback,
            });
            return;
          }
          const message = result.warnings?.length ? result.warnings.join('；') : '未能整理出明确' + label + '，请重试';
          this.enterResultView('summary', {
            voiceActive: false, voiceState: 'idle', voiceListening: false, voiceTranscript: transcript || '', voiceScrollTop: 0,
            resultState: 'failed', resultMessage: message,
          });
          return;
        }
        if (error === 'AUTH_REQUIRED') {
          this.discard('authorization-expired');
          this.setData({ bindingState: 'failed', busy: false, canRetry: true, message: '设备绑定已失效，请重新绑定' });
          return;
        }
        const message = state === 'cancelled' ? '已取消语音修改' + label + '，原内容未改变' : messages[error] || label + '整理失败，原账单已保留，请重试';
        this.enterResultView('summary', {
          voiceActive: false, voiceState: 'idle', voiceListening: false, voiceTranscript: transcript || '', voiceScrollTop: 0,
          resultState: this.draftDirty ? 'failed' : 'pending', resultMessage: message,
        });
      },
    });
    this.recognition = createReceiptRecognitionController({
      recognize: (photo, options) => this.receiptApi.recognize(photo, options),
      notify: ({ state, busy, result, error, progress, pendingReceiptId }) => {
        if (this.pageClosed) return;
        if (state !== 'recognized') {
          this.clearResultTimers();
          this.stopPointerSensor();
          this.voice?.cancel();
          this.drafts?.cancel();
          this.cancelReviewOptions();
          this.resultValues = null; this.draftDirty = false;
        }
        const messages = { AUTH_STORAGE_UNAVAILABLE: '当前运行时不支持保存设备授权，请升级运行时', AUTH_STORAGE_FAILED: '设备授权存储失败，请重试', RECEIPT_ARCHIVE_FAILED: '原图保存失败，请重试', AUTH_REQUIRED: '设备授权已失效，请重试并在手机授权', DEVICE_ACCESS_DENIED: '已拒绝授权，可重试重新申请', DEVICE_CODE_EXPIRED: '授权码已过期，请重试', DEVICE_CODE_USED: '授权码已使用，请重试', DEVICE_RATE_LIMIT: '授权请求过于频繁，请稍后重试', DEVICE_ENDPOINT_UNAVAILABLE: '后端尚未部署设备授权接口', RATE_LIMITED: '识别请求过于频繁，请稍后重试', TIMEOUT: '识别超时，请重试', INVALID_RESULT: '识别结果无效，请重试', NETWORK_ERROR: '连接失败，请检查网络后重试', BACKEND_UNAVAILABLE: '识别服务暂不可用，请稍后重试', BACKEND_NOT_CONFIGURED: '后端尚未配置识别服务', RECEIPT_PROVIDER_CONFIG: 'AI密钥或模型配置不可用，请检查后端配置', RECEIPT_PROVIDER_LIMIT: 'AI服务额度或速率受限，请稍后重试', RECEIPT_PROVIDER_ERROR: 'AI服务商返回错误，原图已保存，请稍后重试', RECEIPT_CONNECTION: '后端无法连接AI服务，请检查服务器网络', RECEIPT_TIMEOUT: 'AI识别超时，原图已保存，可稍后重试', RECEIPT_INVALID_RESULT: 'AI识别结果格式无效，原图已保存', RECEIPT_INCOMPLETE: 'AI识别结果不完整，请重试或手工录入', RECEIPT_REFUSED: 'AI无法处理此图片，请重新拍摄或手工录入', RECEIPT_INTERRUPTED: '后端识别任务已中断，请重试', BACKEND_REDIRECT: '后端地址发生跳转，请检查 HTTPS 配置', BACKEND_CONFIG: '后端 HTTPS 地址配置无效', RUNTIME_UNSUPPORTED: '当前运行时不支持识别网络接口', IMAGE_TOO_LARGE: '照片过大，请重新拍摄', IMAGE_ENCODING_UNSUPPORTED: '当前运行时不支持照片格式转换', IMAGE_ENCODING_FAILED: '照片转换失败，请重新拍摄', RECEIPT_NOT_FOUND: '未识别到账单，请重新拍摄', RECOGNITION_FAILED: '识别失败，请重试' };
        const hasPendingJob = Boolean(pendingReceiptId);
        const recognized = state === 'recognized' && !!result;
        if (recognized) {
          this.resultValues = normalizeReviewValues(result.values);
          this.draftDirty = false;
          const resultNotice = (result.warnings || []).filter(note => typeof note === 'string' && (note.includes('已参考过往') || note.includes('补全'))).join('；');
          this.preloadReviewOptions();
          this.enterResultView('summary', {
            recognitionState: state, recognitionStageText: '', recognitionProgressPct: 100, recognitionMetaText: '', recognitionHasPendingJob: false,
            authorizationVisible: false, authorizationCode: '', authorizationUrl: '',
            billVisible: true, receiptId: result.receiptId || '', bill: presentBill(this.resultValues),
            resultState: 'pending', resultMessage: '转动头部移动指针，停留1秒自动确认', resultNotice,
            voiceActive: false, voiceState: 'idle', voiceListening: false, voiceTranscript: '', voiceScrollTop: 0,
            busy: false, canRetry: false, message: '',
          });
          return;
        }
        const stageText = state === 'recognizing' ? (progress?.label || '正在识别账单…') : '';
        const progressPct = state === 'recognizing' ? (Number.isFinite(progress?.progress) ? progress.progress : 5) : 0;
        let metaText = '';
        if (state === 'recognizing' && progress) {
          const secs = Math.max(0, Math.floor((progress.elapsedMs || 0) / 1000));
          const parts = [];
          if (secs > 0) parts.push(`已用 ${secs}s`);
          if (progress.pollCount > 0) parts.push(`状态同步 #${progress.pollCount}`);
          else if (progress.phase === 'uploading') parts.push('上传照片中');
          metaText = parts.join(' · ');
        }
        let failureMessage = messages[error] || messages.RECOGNITION_FAILED;
        if (state === 'failed' && hasPendingJob) {
          failureMessage = error === 'TIMEOUT'
            ? '同步等待超时，后端可能已识别完成，点击「继续同步」查看'
            : '网络中断，后端已收到照片，点击「继续同步」同步结果';
        }
        this.setData({
          recognitionState: state, recognitionStageText: stageText, recognitionProgressPct: progressPct, recognitionMetaText: metaText, recognitionHasPendingJob: state === 'failed' && hasPendingJob,
          ...(!busy ? { authorizationVisible: false, authorizationCode: '', authorizationUrl: '' } : {}),
          billVisible: false, receiptId: '', bill: {}, resultView: 'summary', resultState: 'idle', resultMessage: '', resultNotice: '',
          voiceActive: false, voiceState: 'idle', voiceListening: false, voiceTranscript: '', voiceScrollTop: 0,
          pointerFocus: '', pointerProgressPct: 0, pointerArmed: false,
          busy: busy || !!this.controller?.snapshot().busy || this.captureActionBusy,
          canRetry: state === 'failed',
          ...(state === 'recognizing' ? { message: stageText } : state === 'failed' ? { message: failureMessage } : {}),
        });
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
  initPointer(stage = DEFAULT_STAGE) {
    if (this.pointer) {
      try { this.pointer.destroy(); } catch {}
      this.pointer = null;
      this.pointerRunning = false;
      this.pointerTargetIds = [];
    }
    const width = stage?.width > 0 ? stage.width : DEFAULT_STAGE.width;
    const height = stage?.height > 0 ? stage.height : DEFAULT_STAGE.height;
    this.pointerStage = { width, height };
    this.pointer = createHeadPointer({
      root: this,
      pagePath: 'pages/capture/index',
      bounds: { left: POINTER_INSET, top: POINTER_INSET, width: Math.max(20, width - POINTER_INSET * 2), height: Math.max(20, height - POINTER_INSET * 2) },
      activationDelayMs: 0,
      autoClick: false,
      dwellMs: DWELL_MS,
      onActivate: id => {
        if (this.suppressPointerFrames || this.pageClosed || this.pageHidden || !this.data.billVisible) return;
        const focus = String(id);
        if (this.data.pointerFocus !== focus) this.setData({ pointerFocus: focus });
      },
      onDeactivate: () => {
        if (this.suppressPointerFrames || this.pageClosed || this.pageHidden || !this.data.billVisible) return;
        if (this.data.pointerFocus || this.data.pointerProgressPct) this.setData({ pointerFocus: '', pointerProgressPct: 0 });
      },
      onClick: (id, event) => {
        this.logDiagnostic('[pointer]', { event: 'click', id: String(id), source: event?.source || 'dwell', view: this.data.resultView });
        this.handlePointerTarget(String(id), { source: event?.source || 'dwell' });
      },
      onFrame: state => {
        if (this.suppressPointerFrames || this.pageClosed || this.pageHidden || !this.data.billVisible) return;
        const gate = this.motionGate.observe(state.x, state.y);
        if (gate.justArmed && this.pointer) {
          this.logDiagnostic('[pointer]', { event: 'armed', view: this.data.resultView, x: state.x, y: state.y });
          this.suppressPointerFrames = true;
          try { this.pointer.configure({ autoClick: true, dwellMs: DWELL_MS }); }
          finally { this.suppressPointerFrames = false; }
        }
        const progressPct = gate.armed ? Math.round((state.progress || 0) * 100) : 0;
        const now = Date.now();
        const prev = this.lastPublishedFrame;
        const urgent = gate.justArmed || !prev || prev.armed !== gate.armed || (prev.progressPct > 0 && progressPct === 0);
        if (!urgent && prev && prev.x === state.x && prev.y === state.y && prev.progressPct === progressPct) return;
        if (!urgent && now >= this.lastPointerFrameAt && now - this.lastPointerFrameAt < POINTER_FRAME_INTERVAL_MS) return;
        this.lastPointerFrameAt = now;
        this.lastPublishedFrame = { x: state.x, y: state.y, armed: gate.armed, progressPct };
        this.setData({ pointerX: state.x, pointerY: state.y, pointerArmed: gate.armed, pointerProgressPct: progressPct });
      },
      onError: error => {
        this.pointerRunning = false;
        this.logDiagnostic('[pointer]', { event: 'error', message: String(error?.message || error) });
        if (!this.pageClosed && !this.pageHidden) {
          this.setData({ pointerPaused: true, pointerError: String(error?.message || '陀螺仪不可用').slice(0, 48), pointerProgressPct: 0 });
        }
      },
    });
    return this.pointer;
  },
  measureStage() {
    const node = typeof this.querySelector === 'function' ? this.querySelector('#bill-screen') : null;
    const width = node?.clientWidth > 0 ? node.clientWidth : DEFAULT_STAGE.width;
    const height = node?.clientHeight > 0 ? node.clientHeight : DEFAULT_STAGE.height;
    return { width, height };
  },
  clearPointerTargets() {
    if (!this.pointer) return;
    for (const id of this.pointerTargetIds) this.pointer.removeTarget(id);
    this.pointerTargetIds = [];
  },
  currentViewTargets(view = this.data.resultView, state = this.data) {
    if (!state.billVisible) return [];
    if (view === 'summary') {
      if (!['pending', 'failed'].includes(state.resultState)) return [];
      return SUMMARY_TARGETS;
    }
    if (view === 'amount') return KEYPAD_KEYS;
    if (view === 'date') {
      if (state.dateMode === 'month') return [...(state.dateMonthItems || []), DATE_MONTH_BACK];
      if (state.dateMode === 'day') return [...(state.dateDayItems || []), ...(state.dateDayHasSecond ? DATE_DAY_FOOTER : [DATE_MONTH_BACK])];
      return DATE_MAIN_TARGETS;
    }
    if (view === 'choice') return [...(state.choiceCards || []), ...(state.choiceFooter || [])];
    if (view === 'voice') return buildVoiceTargets(state.voiceListening);
    return [];
  },
  syncPointerTargets({ resetMotion = true, view = this.data.resultView, state = this.data } = {}) {
    if (!this.allowCameraAction() || !state.billVisible) return null;
    if (!this.pointer) this.initPointer(this.pointerStage);
    const targets = this.currentViewTargets(view, state);
    const rects = projectTargetRects(targets, this.pointerStage);
    let snap = null;
    this.suppressPointerFrames = true;
    try {
      // Use deterministic stage-projected manual rects so 60Hz gyroscope readings
      // never hammer Ink Entity querySelector / parentNode / setInterval polling.
      this.pointer.setTargets(rects);
      this.pointerTargetIds = rects.map(rect => rect.id);
      if (resetMotion) {
        this.pointer.configure({ autoClick: false, dwellMs: DWELL_MS });
        this.pointer.center();
        snap = this.pointer.snapshot();
        this.motionGate.reset(snap.x, snap.y);
        this.lastPointerFrameAt = 0;
        this.lastPublishedFrame = { x: snap.x, y: snap.y, armed: false, progressPct: 0 };
      }
    } finally {
      this.suppressPointerFrames = false;
    }
    return snap;
  },
  startPointerSensor() {
    if (!this.allowCameraAction() || !this.data.billVisible || !this.pointer) return false;
    if (this.pointerRunning) return true;
    const sensor = this.pointer.start();
    if (sensor) {
      this.pointerRunning = true;
      this.logDiagnostic('[pointer]', { event: 'sensor-started', stage: this.pointerStage });
      if (this.data.pointerPaused || this.data.pointerError) this.setData({ pointerPaused: false, pointerError: '' });
      return true;
    }
    this.pointerRunning = false;
    return false;
  },
  stopPointerSensor() {
    this.pointerRunning = false;
    this.lastPointerFrameAt = 0;
    this.lastPublishedFrame = null;
    this.suppressPointerFrames = true;
    try {
      this.clearPointerTargets();
      if (this.pointer) {
        try { this.pointer.stop(); } catch {}
      }
      this.motionGate?.reset();
    } finally {
      this.suppressPointerFrames = false;
    }
  },
  enterResultView(view, extraData = {}, { resetMotion = true } = {}) {
    const token = ++this.pointerViewToken;
    const nextState = { ...this.data, ...extraData, resultView: view };
    const snap = this.syncPointerTargets({ resetMotion, view, state: nextState });
    const payload = {
      resultView: view,
      pointerFocus: snap?.hoverId ? String(snap.hoverId) : '',
      pointerProgressPct: 0,
      ...(resetMotion ? { pointerArmed: false } : {}),
      ...(snap ? { pointerX: snap.x, pointerY: snap.y } : {}),
      ...extraData,
    };
    this.logDiagnostic('[pointer]', { event: 'view', view, state: nextState.resultState, targets: this.pointerTargetIds.length, resetMotion });
    this.setData(payload, () => {
      if (token !== this.pointerViewToken || !this.allowCameraAction() || !this.data.billVisible) return;
      if (!this.pointerRunning && !this.data.pointerPaused) {
        const measured = this.measureStage();
        if (measured.width !== this.pointerStage.width || measured.height !== this.pointerStage.height) {
          this.initPointer(measured);
          const reSnap = this.syncPointerTargets({ resetMotion: true, view: this.data.resultView, state: this.data });
          if (reSnap) this.setData({ pointerX: reSnap.x, pointerY: reSnap.y, pointerFocus: reSnap.hoverId ? String(reSnap.hoverId) : '', pointerArmed: false, pointerProgressPct: 0 });
        }
        this.startPointerSensor();
      }
    });
  },
  onShow() {
    this.pageHidden = false;
    if (this.data.billVisible) return;
    this.wantsPreview = true;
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
    if (this.resultReturnTimer != null) clearTimeout(this.resultReturnTimer);
    this.resultReturnTimer = null;
    this.resultRun++;
    this.discardAbort?.abort(); this.discardAbort = null;
  },
  cancelReviewOptions() {
    this.reviewOptionsAbort?.abort();
    this.reviewOptionsAbort = null;
    this.reviewOptionsPromise = null;
    this.reviewOptionsCache = null;
  },
  preloadReviewOptions() {
    if (this.reviewOptionsCache) return Promise.resolve(this.reviewOptionsCache);
    if (this.reviewOptionsPromise) return this.reviewOptionsPromise;
    if (typeof this.receiptApi?.reviewOptions !== 'function') return Promise.resolve(null);
    const controller = new AbortController();
    this.reviewOptionsAbort = controller;
    const promise = this.receiptApi.reviewOptions({ signal: controller.signal })
      .then(raw => {
        if (controller.signal.aborted || this.pageClosed || this.pageHidden) return null;
        this.reviewOptionsCache = parseReviewOptions(raw);
        return this.reviewOptionsCache;
      })
      .catch(() => null)
      .finally(() => {
        if (this.reviewOptionsAbort === controller) this.reviewOptionsAbort = null;
        if (this.reviewOptionsPromise === promise) this.reviewOptionsPromise = null;
      });
    this.reviewOptionsPromise = promise;
    return promise;
  },
  scheduleReturnToPreview() {
    if (this.resultReturnTimer != null) clearTimeout(this.resultReturnTimer);
    const run = this.resultRun;
    this.resultReturnTimer = setTimeout(() => {
      this.resultReturnTimer = null;
      if (!this.allowCameraAction() || run !== this.resultRun) return;
      this.stopPointerSensor();
      this.recognition.cancel();
      this.cancelReviewOptions();
      this.resultValues = null; this.draftDirty = false;
      this.setData({ billVisible: false, bill: {}, receiptId: '', resultView: 'summary', resultState: 'idle', resultMessage: '', resultNotice: '', voiceActive: false, voiceState: 'idle', voiceListening: false, voiceTranscript: '', voiceScrollTop: 0, pointerFocus: '', pointerProgressPct: 0, pointerArmed: false, message: '' });
      this.wantsPreview = true;
      this.maybeOpenPreview();
    }, RETURN_TO_PREVIEW_MS);
    this.resultReturnTimer?.unref?.();
  },
  applyFieldUpdate(patch, label, summaryValue, extraData = {}) {
    this.resultValues = normalizeReviewValues({ ...(this.resultValues || {}), ...patch });
    this.draftDirty = true;
    const notice = '已修改' + label + '：' + (summaryValue || '已清空');
    return this.persistDraftChanges({
      extraData: {
        bill: presentBill(this.resultValues),
        resultNotice: notice,
        ...extraData,
      },
    });
  },
  async persistDraftChanges({ finishAfterSave = false, extraData = {} } = {}) {
    if (!this.allowCameraAction() || !this.data.billVisible) return false;
    this.clearResultTimers();
    const run = this.resultRun;
    this.lastDraftError = '';
    this.enterResultView('summary', { ...extraData, resultState: 'saving', resultMessage: '正在同步修改到知产…' }, { resetMotion: true });
    const saved = await this.drafts.run(this.data.receiptId, this.resultValues || {});
    if (!this.allowCameraAction() || run !== this.resultRun) return false;
    if (saved) {
      this.draftDirty = false;
      if (finishAfterSave) {
        this.stopPointerSensor();
        this.setData({ resultState: 'confirmed', resultMessage: '修改已保存并记为未入账单据，即将返回取景…', pointerFocus: '', pointerProgressPct: 0 });
        this.scheduleReturnToPreview();
        return true;
      }
      this.enterResultView('summary', { resultState: 'pending', resultMessage: '已同步至知产草稿，指向「确定」完成确认' });
      return true;
    }
    if (this.lastDraftError === 'AUTH_REQUIRED') {
      this.discard('authorization-expired');
      this.setData({ bindingState: 'failed', busy: false, canRetry: true, message: '设备绑定已失效，请重新绑定' });
      return false;
    }
    const messages = {
      RECEIPT_ID_REQUIRED: '未取得单据标识，无法写入知产草稿',
      DRAFT_VERSION_CONFLICT: '单据草稿已有更新，请在知产网站核对',
      RECEIPT_ALREADY_LINKED: '该单据已入账，不能继续修改',
    };
    this.enterResultView('summary', { resultState: 'failed', resultMessage: messages[this.lastDraftError] || '修改已暂存但写入知产失败，指向「确定」可重试保存' });
    return false;
  },
  openAmountEditor() {
    if (!this.allowCameraAction() || !this.data.billVisible || !['pending', 'failed'].includes(this.data.resultState)) return false;
    const raw = sanitizeInitialAmount(this.resultValues?.amount || '');
    this.enterResultView('amount', {
      keypadKeys: KEYPAD_KEYS,
      keypadRaw: raw,
      keypadDisplay: formatKeypadDisplay(raw),
      keypadError: '',
      resultMessage: '转动头部选择数字，停留1秒自动输入',
    });
    return true;
  },
  handleAmountKey(action) {
    if (action === 'cancel') {
      this.enterResultView('summary', { resultMessage: '已取消金额修改，原金额未改变' });
      return true;
    }
    if (action === 'ok') {
      const committed = commitAmountValue(this.data.keypadRaw);
      if (!committed.ok) {
        this.setData({ keypadError: committed.error });
        return false;
      }
      this.applyFieldUpdate({ amount: committed.value }, '金额', committed.value);
      return true;
    }
    const next = applyAmountKey(this.data.keypadRaw, action);
    this.setData({ keypadRaw: next, keypadDisplay: formatKeypadDisplay(next), keypadError: '' });
    return true;
  },
  dateStatePayload(parts, mode = 'main', dayPage) {
    const iso = formatIsoDate(parts);
    const weekday = weekdayLabel(parts);
    const nextDayPage = dayPage !== undefined ? dayPage : (parts.day > 16 ? 1 : 0);
    const dayGrid = buildDayGrid(parts.year, parts.month, parts.day, nextDayPage);
    return {
      dateMode: mode,
      dateYear: parts.year,
      dateMonth: parts.month,
      dateDay: parts.day,
      dateIso: iso,
      dateWeekday: weekday,
      dateMonthItems: buildMonthGrid(parts.month),
      dateDayItems: dayGrid.items,
      dateDayPage: dayGrid.page,
      dateDayRange: dayGrid.rangeLabel,
      dateDayToggle: dayGrid.toggleLabel,
      dateDayHasSecond: dayGrid.hasSecondPage,
    };
  },
  openDateEditor() {
    if (!this.allowCameraAction() || !this.data.billVisible || !['pending', 'failed'].includes(this.data.resultState)) return false;
    const parts = parseDateParts(this.resultValues?.expenseDate || '', new Date(Date.now()));
    this.enterResultView('date', {
      ...this.dateStatePayload(parts, 'main'),
      resultMessage: '转动头部调整年月日，点月/日可展开网格',
    });
    return true;
  },
  handleDateTarget(id) {
    const current = { year: this.data.dateYear, month: this.data.dateMonth, day: this.data.dateDay };
    if (id === 'date-cancel') {
      this.enterResultView('summary', { resultMessage: '已取消日期修改，原日期未改变' });
      return true;
    }
    if (id === 'date-ok') {
      const iso = formatIsoDate(current);
      this.applyFieldUpdate({ expenseDate: iso }, '时间', iso);
      return true;
    }
    if (id === 'date-today') {
      this.setData(this.dateStatePayload(todayParts(new Date(Date.now())), 'main'));
      return true;
    }
    if (id === 'date-yesterday') {
      this.setData(this.dateStatePayload(offsetDateParts(todayParts(new Date(Date.now())), -1), 'main'));
      return true;
    }
    const stepMap = { 'date-y-inc': ['year', 1], 'date-y-dec': ['year', -1], 'date-m-inc': ['month', 1], 'date-m-dec': ['month', -1], 'date-d-inc': ['day', 1], 'date-d-dec': ['day', -1] };
    if (stepMap[id]) {
      const [unit, delta] = stepMap[id];
      this.setData(this.dateStatePayload(stepDateField(current, unit, delta), 'main'));
      return true;
    }
    if (id === 'date-pick-month') {
      this.enterResultView('date', this.dateStatePayload(current, 'month'));
      return true;
    }
    if (id === 'date-pick-day') {
      this.enterResultView('date', this.dateStatePayload(current, 'day', current.day > 16 ? 1 : 0));
      return true;
    }
    if (id === 'date-day-page') {
      const nextPage = this.data.dateDayPage === 0 ? 1 : 0;
      this.enterResultView('date', this.dateStatePayload(current, 'day', nextPage));
      return true;
    }
    if (id === 'date-sub-back') {
      this.enterResultView('date', this.dateStatePayload(current, 'main'));
      return true;
    }
    if (id.startsWith('date-m-')) {
      const month = Number(id.slice(7));
      if (month >= 1 && month <= 12) {
        const next = stepDateField({ ...current, month }, 'year', 0);
        this.enterResultView('date', this.dateStatePayload(next, 'main'));
        return true;
      }
    }
    if (id.startsWith('date-d-')) {
      const day = Number(id.slice(7));
      if (day >= 1 && day <= 31) {
        const next = { ...current, day };
        this.enterResultView('date', this.dateStatePayload(next, 'main'));
        return true;
      }
    }
    return false;
  },
  async openChoiceEditor(field, page = 0) {
    if (!this.allowCameraAction() || !this.data.billVisible || !['pending', 'failed'].includes(this.data.resultState)) return false;
    const title = '选择' + (fieldLabels[field] || '');
    const currentLabel = fieldValue(this.resultValues || {}, field) || '未设置';
    const currentValue = field === 'account' ? (this.resultValues?.accountId || '') : (this.resultValues?.[field] || '');
    const allowClear = field === 'account';
    if (this.reviewOptionsCache) {
      const list = choicesFor(this.reviewOptionsCache, field);
      const model = buildChoicePage(list, currentValue, page, { allowClear, failed: false });
      this.enterResultView('choice', {
        choiceField: field, choiceTitle: title, choiceCurrent: currentLabel, choiceLoading: false,
        choiceError: list.length ? '' : '暂无可用选项，请先在知产配置',
        choicePage: model.page, choiceTotalPages: model.totalPages, choiceCards: model.cards, choiceFooter: model.footer,
        resultMessage: '转动头部选择' + (fieldLabels[field] || '选项') + '，停留1秒确认',
      });
      return true;
    }
    const loadingModel = buildChoicePage([], '', 0, { allowClear: false, failed: false });
    this.enterResultView('choice', {
      choiceField: field, choiceTitle: title, choiceCurrent: currentLabel, choiceLoading: true, choiceError: '',
      choicePage: 0, choiceTotalPages: 1, choiceCards: [], choiceFooter: loadingModel.footer,
      resultMessage: '正在加载可选' + (fieldLabels[field] || '列表') + '…',
    });
    const options = await this.preloadReviewOptions();
    if (!this.allowCameraAction() || !this.data.billVisible || this.data.resultView !== 'choice' || this.data.choiceField !== field) return false;
    if (!options) {
      const failModel = buildChoicePage([], '', 0, { allowClear: false, failed: true });
      this.enterResultView('choice', {
        choiceLoading: false, choiceError: '备选列表加载失败，可重试或返回',
        choicePage: 0, choiceTotalPages: 1, choiceCards: [], choiceFooter: failModel.footer,
        resultMessage: '备选列表加载失败，可重试或返回',
      });
      return false;
    }
    const list = choicesFor(options, field);
    const model = buildChoicePage(list, currentValue, page, { allowClear, failed: false });
    this.enterResultView('choice', {
      choiceLoading: false, choiceError: list.length ? '' : '暂无可用选项，请先在知产配置',
      choicePage: model.page, choiceTotalPages: model.totalPages, choiceCards: model.cards, choiceFooter: model.footer,
      resultMessage: '转动头部选择' + (fieldLabels[field] || '选项') + '，停留1秒确认',
    });
    return true;
  },
  handleChoiceTarget(id) {
    const field = this.data.choiceField;
    if (id === 'choice-cancel') {
      this.enterResultView('summary', { resultMessage: '已返回订单确认页' });
      return true;
    }
    if (id === 'choice-retry') {
      this.reviewOptionsCache = null;
      this.openChoiceEditor(field, 0);
      return true;
    }
    if (id === 'choice-prev') {
      this.openChoiceEditor(field, Math.max(0, this.data.choicePage - 1));
      return true;
    }
    if (id === 'choice-next') {
      this.openChoiceEditor(field, Math.min(this.data.choiceTotalPages - 1, this.data.choicePage + 1));
      return true;
    }
    if (id === 'choice-clear' && field === 'account') {
      this.applyFieldUpdate({ accountId: '', accountName: '' }, '账户', '');
      return true;
    }
    const chosen = this.data.choiceCards.find(item => item.id === id);
    if (!chosen) return false;
    if (field === 'account') {
      this.applyFieldUpdate({ accountId: chosen.value, accountName: chosen.label }, '账户', chosen.label);
    } else {
      this.applyFieldUpdate({ [field]: chosen.value }, fieldLabels[field] || field, chosen.label);
    }
    return true;
  },
  startVoiceField(field) {
    if (!this.allowCameraAction() || !this.data.billVisible || this.data.voiceActive || !['pending', 'failed'].includes(this.data.resultState)) return false;
    const label = fieldLabels[field] || '内容';
    const current = fieldValue(this.resultValues || {}, field) || '空';
    this.setData({ voiceField: field, voiceTitle: '语音修改' + label, voiceCurrent: current });
    return this.voice.run(this.resultValues || normalizeReviewValues(), { targetField: field });
  },
  startVoiceNote(event) {
    event?.preventDefault?.(); event?.stopPropagation?.();
    if (!this.acceptCaptureInput(event, 'result-note')) return false;
    return this.startVoiceField('note');
  },
  stopVoiceNote(event) {
    event?.preventDefault?.(); event?.stopPropagation?.();
    if (!this.allowCameraAction() || !this.data.billVisible || !this.data.voiceActive || this.data.voiceState !== 'listening') return false;
    if (event && !this.acceptCaptureInput(event, 'voice-stop')) return false;
    return this.voice.stop();
  },
  cancelVoiceNote(event) {
    event?.preventDefault?.(); event?.stopPropagation?.();
    if (!this.allowCameraAction() || !this.data.billVisible || !this.data.voiceActive) return false;
    if (event && !this.acceptCaptureInput(event, 'voice-cancel')) return false;
    this.voice.cancel();
    return true;
  },
  onTargetTap(event) {
    event?.preventDefault?.(); event?.stopPropagation?.();
    const id = event?.currentTarget?.dataset?.target || event?.target?.dataset?.target;
    if (!id) return false;
    if (!this.acceptCaptureInput(event, 'target:' + id)) return false;
    return this.handlePointerTarget(String(id), { source: 'tap' });
  },
  handlePointerTarget(id, event = {}) {
    if (!this.allowCameraAction() || !this.data.billVisible || !id) return false;
    const view = this.data.resultView;
    if (view === 'summary') {
      if (!['pending', 'failed'].includes(this.data.resultState)) return false;
      if (id === 'action-confirm') return this.confirmResult();
      if (id === 'action-discard') return this.discardResult();
      if (id === 'field-merchant') return this.startVoiceField('merchant');
      if (id === 'field-note') return this.startVoiceField('note');
      if (id === 'field-amount') return this.openAmountEditor();
      if (id === 'field-expenseDate') return this.openDateEditor();
      if (id === 'field-category') return this.openChoiceEditor('category');
      if (id === 'field-currencyCode') return this.openChoiceEditor('currencyCode');
      if (id === 'field-account') return this.openChoiceEditor('account');
      return false;
    }
    if (view === 'amount') {
      const key = KEYPAD_KEYS.find(item => item.id === id);
      return key ? this.handleAmountKey(key.action) : false;
    }
    if (view === 'date') return this.handleDateTarget(id);
    if (view === 'choice') return this.handleChoiceTarget(id);
    if (view === 'voice') {
      if (id === 'voice-stop') return this.stopVoiceNote();
      if (id === 'voice-cancel') return this.cancelVoiceNote();
      return false;
    }
    return false;
  },
  confirmResult(event) {
    if (event) {
      event?.preventDefault?.(); event?.stopPropagation?.();
      if (!this.acceptCaptureInput(event, 'target:action-confirm')) return false;
    }
    if (!this.allowCameraAction() || !this.data.billVisible || this.data.voiceActive || this.data.resultView !== 'summary' || !['pending', 'failed'].includes(this.data.resultState)) return false;
    if (this.draftDirty) return this.persistDraftChanges({ finishAfterSave: true });
    this.clearResultTimers();
    this.stopPointerSensor();
    this.setData({ resultState: 'confirmed', resultMessage: '已记为未入账单据，即将返回取景…', pointerFocus: '', pointerProgressPct: 0 });
    this.scheduleReturnToPreview();
    return true;
  },
  async discardResult(event) {
    if (event) {
      event?.preventDefault?.(); event?.stopPropagation?.();
      if (!this.acceptCaptureInput(event, 'target:action-discard')) return false;
    }
    if (!this.allowCameraAction() || !this.data.billVisible || this.data.voiceActive || this.data.resultView !== 'summary' || !['pending', 'failed'].includes(this.data.resultState)) return false;
    this.clearResultTimers();
    this.drafts?.cancel();
    if (!this.data.receiptId) {
      this.setData({ resultState: 'failed', resultMessage: '未取得单据标识，无法从知产删除' });
      return false;
    }
    this.stopPointerSensor();
    const request = new AbortController(), run = ++this.resultRun;
    this.discardAbort = request;
    this.setData({ resultState: 'discarding', resultMessage: '正在放弃并从知产删除…', pointerFocus: '', pointerProgressPct: 0 });
    try {
      await this.receiptApi.discardReceipt(this.data.receiptId, { signal: request.signal });
      if (!this.allowCameraAction() || run !== this.resultRun) return false;
      this.discardAbort = null;
      this.draftDirty = false;
      this.setData({ resultState: 'discarded', resultMessage: '已放弃，未记录到知产，即将返回取景…' });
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
      this.enterResultView('summary', { resultState: 'failed', resultMessage: messages[error?.message] || '放弃失败，尚未删除，请重试' });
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
    this.pointerViewToken++;
    this.clearResultTimers();
    this.stopPointerSensor();
    this.voice?.cancel(); this.drafts?.cancel(); this.cancelReviewOptions();
    this.resultValues = null; this.draftDirty = false;
    this.setData({ voiceActive: false, voiceState: 'idle', voiceListening: false, voiceTranscript: '', voiceScrollTop: 0, pointerFocus: '', pointerProgressPct: 0, pointerArmed: false });
    this.wantsPreview = false; this.pendingKeyAction = null; this.lastCaptureInput = null; this.lastPreviewSwipe = null; this.clearPreviewSettle(); this.previewSettledSession = 0; this.captureRun++; this.captureActionBusy = false;
    this.cancelBinding(); this.recognition?.cancel(); this.controller?.discard('hidden'); this.photoDisplay?.clear();
  },
  onUnload() {
    this.pageHidden = true; this.pageClosed = true;
    this.pointerViewToken++;
    this.clearResultTimers();
    this.pointerRunning = false;
    this.pointerTargetIds = [];
    try { this.pointer?.destroy(); } catch {}
    this.pointer = null;
    this.voice?.close(); this.drafts?.cancel(); this.cancelReviewOptions();
    this.resultValues = null; this.draftDirty = false;
    this.setData({ voiceActive: false, voiceState: 'idle', voiceListening: false, voiceTranscript: '', voiceScrollTop: 0, pointerFocus: '', pointerProgressPct: 0, pointerArmed: false });
    this.wantsPreview = false; this.pendingKeyAction = null; this.lastCaptureInput = null; this.lastPreviewSwipe = null; this.clearPreviewSettle(); this.previewSettledSession = 0; this.captureRun++; this.captureActionBusy = false;
    this.cancelBinding(); this.recognition?.close(); this.receiptApi?.close(); this.controller?.close('unload'); this.photoDisplay?.close();
  },
  keyboardAction() {
    if (this.data.billVisible) return 'pointer-confirm';
    if (this.captureActionBusy || this.recognition?.snapshot().busy) return null;
    if (this.data.canRetry) return 'retry';
    return this.controller?.snapshot().state === 'previewing' ? 'confirm-photo' : null;
  },
  onKeyDown(event) {
    if (!this.allowCameraAction() || event.repeat || event.code !== 'Enter') return;
    this.keySequence++;
    this.pendingKeyAction = this.keyboardAction() || (this.data.billVisible ? null : 'ignore');
  },
  onKeyUp(event) {
    if (!this.allowCameraAction() || event.repeat) return;
    if (event.code === 'Backspace' || event.code === 'Escape') {
      if (this.data.billVisible && this.data.resultView !== 'summary') {
        event.preventDefault();
        if (this.data.resultView === 'voice') return this.cancelVoiceNote(event);
        if (this.data.resultView === 'date' && this.data.dateMode !== 'main') return this.handleDateTarget('date-sub-back');
        this.enterResultView('summary', { resultMessage: '已取消本次修改，原内容未改变' });
        return true;
      }
      this.discard('return'); return;
    }
    if (!this.data.billVisible && !this.data.photoVisible && !this.data.authorizationVisible && this.data.captureState === 'previewing' && ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.code)) {
      const time = Date.now(), previous = this.lastPreviewSwipe;
      if (previous && previous.code !== event.code && time >= previous.time && time - previous.time < 200) { event.preventDefault(); return false; }
      this.lastPreviewSwipe = { time, code: event.code };
      if (this.pendingKeyAction) this.pendingKeyAction = 'ignore';
      return this.restartPreview(event);
    }
    if (this.data.billVisible && event.code === 'ArrowUp') {
      event.preventDefault();
      if (this.pointer) {
        this.suppressPointerFrames = true;
        let snap;
        try {
          this.pointer.configure({ autoClick: false, dwellMs: DWELL_MS });
          this.pointer.center();
          snap = this.pointer.snapshot();
          this.motionGate.reset(snap.x, snap.y);
          this.lastPointerFrameAt = 0;
          this.lastPublishedFrame = { x: snap.x, y: snap.y, armed: false, progressPct: 0 };
        } finally {
          this.suppressPointerFrames = false;
        }
        this.setData({ pointerX: snap.x, pointerY: snap.y, pointerFocus: snap.hoverId ? String(snap.hoverId) : '', pointerArmed: false, pointerProgressPct: 0 });
      }
      return true;
    }
    if (event.code !== 'Enter') return;
    let action = this.pendingKeyAction || this.keyboardAction();
    const previous = this.lastCaptureInput, elapsed = previous ? Date.now() - previous.time : -1;
    if (!this.pendingKeyAction && previous?.source === 'tap' && previous.keySequence === this.keySequence && elapsed >= 0 && elapsed < 750) action = previous.action;
    this.pendingKeyAction = null;
    if (!action) return;
    event.preventDefault();
    if (action === 'ignore') return false;
    if (action === 'pointer-confirm') {
      if (this.data.pointerPaused && !this.pointerRunning) return this.startPointerSensor();
      return this.pointer?.confirm() ?? null;
    }
    return action === 'retry' ? this.retry(event) : action === 'open-preview' ? this.openPreview(event) : action === 'restart-preview' ? this.restartPreview(event) : this.confirmCapture(event);
  },
  acceptCaptureInput(event, action) {
    const source = event?.code === 'Enter' ? 'key' : 'tap', time = Date.now(), previous = this.lastCaptureInput;
    const freshKey = source === 'key' && this.keySequence > (previous?.keySequence ?? -1);
    if (previous && previous.action === action && previous.source !== source && !freshKey && time >= previous.time && time - previous.time < 750) return false;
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
    this.pointerViewToken++;
    this.clearResultTimers();
    this.stopPointerSensor();
    this.voice?.cancel(); this.drafts?.cancel(); this.cancelReviewOptions();
    this.resultValues = null; this.draftDirty = false;
    this.setData({ voiceActive: false, voiceState: 'idle', voiceListening: false, voiceTranscript: '', voiceScrollTop: 0, pointerFocus: '', pointerProgressPct: 0, pointerArmed: false });
    this.wantsPreview = false; this.pendingKeyAction = null; this.lastCaptureInput = null; this.lastPreviewSwipe = null; this.clearPreviewSettle(); this.previewSettledSession = 0; this.captureRun++; this.captureActionBusy = false;
    this.cancelBinding(); this.recognition?.cancel(); this.controller?.discard(reason); this.photoDisplay?.clear();
  },
};
</script>
<page>
<view id="bill-screen" class="bill-screen" ink:if="{{billVisible}}">
  <view class="stage-layer" ink:if="{{resultView === 'summary'}}">
    <view class="top-bar pt-abs" style="left:2%;top:1%;width:96%;height:9%;">
      <text class="top-status">{{pointerError ? '指针暂不可用：' + pointerError : (!pointerArmed ? '转动头部激活指针，停留1秒确认' : (resultNotice || resultMessage || '指向字段修改，指向底部确认'))}}</text>
      <view class="dwell-track"><view class="dwell-fill" style="width:{{pointerProgressPct}}%;"></view></view>
    </view>
    <view id="field-merchant" class="pt-abs pt-card field-card {{pointerFocus === 'field-merchant' ? 'pt-active' : ''}}" style="left:2%;top:11%;width:96%;height:16%;" data-target="field-merchant" bindtap="onTargetTap">
      <text class="field-label">商户：</text><scroll-view class="field-value merchant-value" scroll-y="true"><text class="field-text merchant-text">{{bill.merchant}}</text></scroll-view><text class="field-badge">语音</text>
    </view>
    <view id="field-amount" class="pt-abs pt-card field-card {{pointerFocus === 'field-amount' ? 'pt-active' : ''}}" style="left:2%;top:29%;width:55%;height:16%;" data-target="field-amount" bindtap="onTargetTap">
      <text class="field-label">金额：</text><scroll-view class="field-value" scroll-x="true"><view class="total"><text class="currency">{{bill.currencySymbol}}</text><text class="amount">{{bill.amountText}}</text><text class="currency-code" ink:if="{{bill.currencyCode}}">({{bill.currencyCode}})</text><text class="currency-notice" ink:if="{{bill.currencyNotice}}">{{bill.currencyNotice}}</text></view></scroll-view>
    </view>
    <view id="field-category" class="pt-abs pt-card field-card {{pointerFocus === 'field-category' ? 'pt-active' : ''}}" style="left:59%;top:29%;width:39%;height:16%;" data-target="field-category" bindtap="onTargetTap">
      <text class="field-label">分类：</text><scroll-view class="field-value" scroll-x="true"><text class="field-text">{{bill.category}}</text></scroll-view>
    </view>
    <view id="field-expenseDate" class="pt-abs pt-card field-card {{pointerFocus === 'field-expenseDate' ? 'pt-active' : ''}}" style="left:2%;top:47%;width:57%;height:16%;" data-target="field-expenseDate" bindtap="onTargetTap">
      <text class="field-label">时间：</text><text class="field-plain">{{bill.expenseDate}}</text>
    </view>
    <view id="field-currencyCode" class="pt-abs pt-card field-card {{pointerFocus === 'field-currencyCode' ? 'pt-active' : ''}}" style="left:61%;top:47%;width:37%;height:16%;" data-target="field-currencyCode" bindtap="onTargetTap">
      <text class="field-label">币种：</text><text class="field-plain">{{bill.currencyCode}}</text>
    </view>
    <view id="field-account" class="pt-abs pt-card field-card {{pointerFocus === 'field-account' ? 'pt-active' : ''}}" style="left:2%;top:65%;width:49%;height:16%;" data-target="field-account" bindtap="onTargetTap">
      <text class="field-label">账户：</text><scroll-view class="field-value" scroll-x="true"><text class="field-text">{{bill.account}}</text></scroll-view>
    </view>
    <view id="field-note" class="pt-abs pt-card field-card {{pointerFocus === 'field-note' ? 'pt-active' : ''}}" style="left:53%;top:65%;width:45%;height:16%;" data-target="field-note" bindtap="onTargetTap">
      <text class="field-label">备注：</text><scroll-view class="field-value" scroll-x="true"><text class="field-text">{{bill.note}}</text></scroll-view><text class="field-badge">语音</text>
    </view>
    <view id="action-confirm" class="pt-abs pt-btn pt-primary {{pointerFocus === 'action-confirm' ? 'pt-active' : ''}} {{resultState !== 'pending' && resultState !== 'failed' ? 'pt-disabled' : ''}}" style="left:2%;top:83%;width:47%;height:15%;" data-target="action-confirm" bindtap="onTargetTap"><text class="btn-label">{{resultState === 'saving' ? '保存中…' : resultState === 'confirmed' ? '已确认' : '确定'}}</text></view>
    <view id="action-discard" class="pt-abs pt-btn pt-danger {{pointerFocus === 'action-discard' ? 'pt-active' : ''}} {{resultState !== 'pending' && resultState !== 'failed' ? 'pt-disabled' : ''}}" style="left:51%;top:83%;width:47%;height:15%;" data-target="action-discard" bindtap="onTargetTap"><text class="btn-label">{{resultState === 'discarding' ? '删除中…' : resultState === 'discarded' ? '已放弃' : '放弃'}}</text></view>
  </view>
  <view class="stage-layer" ink:if="{{resultView === 'amount'}}">
    <view class="editor-header pt-abs" style="left:2%;top:2%;width:96%;height:18%;">
      <view class="editor-meta"><text class="editor-title">修改金额 {{bill.currencyCode ? '(' + bill.currencyCode + ')' : ''}}</text><text class="editor-error" ink:if="{{keypadError}}">{{keypadError}}</text><text class="editor-sub" ink:if="{{!keypadError}}">{{!pointerArmed ? '动头激活指针' : '停留1秒输入'}}</text></view>
      <view class="keypad-readout"><text class="currency">{{bill.currencySymbol}}</text><text class="keypad-value">{{keypadDisplay}}</text></view>
      <view class="dwell-track"><view class="dwell-fill" style="width:{{pointerProgressPct}}%;"></view></view>
    </view>
    <view ink:for="{{keypadKeys}}" ink:key="id" id="{{item.id}}" class="pt-abs pt-btn pt-{{item.kind}} {{pointerFocus === item.id ? 'pt-active' : ''}}" style="left:{{item.left}}%;top:{{item.top}}%;width:{{item.width}}%;height:{{item.height}}%;" data-target="{{item.id}}" bindtap="onTargetTap"><text class="btn-label">{{item.label}}</text></view>
  </view>
  <view class="stage-layer" ink:if="{{resultView === 'date' && dateMode === 'main'}}">
    <view class="date-header pt-abs" style="left:2%;top:2%;width:54%;height:15%;">
      <text class="date-readout">{{dateIso}} {{dateWeekday}}</text>
      <view class="dwell-track"><view class="dwell-fill" style="width:{{pointerProgressPct}}%;"></view></view>
    </view>
    <view id="date-today" class="pt-abs pt-btn pt-util {{pointerFocus === 'date-today' ? 'pt-active' : ''}}" style="left:58%;top:2%;width:19%;height:15%;" data-target="date-today" bindtap="onTargetTap"><text class="btn-label">今天</text></view>
    <view id="date-yesterday" class="pt-abs pt-btn pt-util {{pointerFocus === 'date-yesterday' ? 'pt-active' : ''}}" style="left:79%;top:2%;width:19%;height:15%;" data-target="date-yesterday" bindtap="onTargetTap"><text class="btn-label">昨天</text></view>
    <view id="date-y-inc" class="pt-abs pt-btn pt-digit {{pointerFocus === 'date-y-inc' ? 'pt-active' : ''}}" style="left:2%;top:20%;width:30%;height:18%;" data-target="date-y-inc" bindtap="onTargetTap"><text class="btn-label">年 +</text></view>
    <view id="date-m-inc" class="pt-abs pt-btn pt-digit {{pointerFocus === 'date-m-inc' ? 'pt-active' : ''}}" style="left:35%;top:20%;width:30%;height:18%;" data-target="date-m-inc" bindtap="onTargetTap"><text class="btn-label">月 +</text></view>
    <view id="date-d-inc" class="pt-abs pt-btn pt-digit {{pointerFocus === 'date-d-inc' ? 'pt-active' : ''}}" style="left:68%;top:20%;width:30%;height:18%;" data-target="date-d-inc" bindtap="onTargetTap"><text class="btn-label">日 +</text></view>
    <view class="pt-abs date-value-box" style="left:2%;top:40%;width:30%;height:18%;"><text class="date-col-val">{{dateYear}}年</text></view>
    <view id="date-pick-month" class="pt-abs pt-btn pt-util {{pointerFocus === 'date-pick-month' ? 'pt-active' : ''}}" style="left:35%;top:40%;width:30%;height:18%;" data-target="date-pick-month" bindtap="onTargetTap"><text class="date-col-val">{{dateMonth}}月 ▾</text></view>
    <view id="date-pick-day" class="pt-abs pt-btn pt-util {{pointerFocus === 'date-pick-day' ? 'pt-active' : ''}}" style="left:68%;top:40%;width:30%;height:18%;" data-target="date-pick-day" bindtap="onTargetTap"><text class="date-col-val">{{dateDay}}日 ▾</text></view>
    <view id="date-y-dec" class="pt-abs pt-btn pt-digit {{pointerFocus === 'date-y-dec' ? 'pt-active' : ''}}" style="left:2%;top:60%;width:30%;height:18%;" data-target="date-y-dec" bindtap="onTargetTap"><text class="btn-label">年 -</text></view>
    <view id="date-m-dec" class="pt-abs pt-btn pt-digit {{pointerFocus === 'date-m-dec' ? 'pt-active' : ''}}" style="left:35%;top:60%;width:30%;height:18%;" data-target="date-m-dec" bindtap="onTargetTap"><text class="btn-label">月 -</text></view>
    <view id="date-d-dec" class="pt-abs pt-btn pt-digit {{pointerFocus === 'date-d-dec' ? 'pt-active' : ''}}" style="left:68%;top:60%;width:30%;height:18%;" data-target="date-d-dec" bindtap="onTargetTap"><text class="btn-label">日 -</text></view>
    <view id="date-ok" class="pt-abs pt-btn pt-primary {{pointerFocus === 'date-ok' ? 'pt-active' : ''}}" style="left:2%;top:81%;width:47%;height:17%;" data-target="date-ok" bindtap="onTargetTap"><text class="btn-label">确定</text></view>
    <view id="date-cancel" class="pt-abs pt-btn pt-danger {{pointerFocus === 'date-cancel' ? 'pt-active' : ''}}" style="left:51%;top:81%;width:47%;height:17%;" data-target="date-cancel" bindtap="onTargetTap"><text class="btn-label">取消</text></view>
  </view>
  <view class="stage-layer" ink:if="{{resultView === 'date' && dateMode === 'month'}}">
    <view class="top-bar pt-abs" style="left:2%;top:2%;width:96%;height:12%;">
      <text class="top-status">选择月份（{{dateYear}}年）</text>
      <view class="dwell-track"><view class="dwell-fill" style="width:{{pointerProgressPct}}%;"></view></view>
    </view>
    <view ink:for="{{dateMonthItems}}" ink:key="id" id="{{item.id}}" class="pt-abs pt-btn {{item.selected ? 'pt-selected' : 'pt-digit'}} {{pointerFocus === item.id ? 'pt-active' : ''}}" style="left:{{item.left}}%;top:{{item.top}}%;width:{{item.width}}%;height:{{item.height}}%;" data-target="{{item.id}}" bindtap="onTargetTap"><text class="btn-label">{{item.label}}</text></view>
    <view id="date-sub-back" class="pt-abs pt-btn pt-danger {{pointerFocus === 'date-sub-back' ? 'pt-active' : ''}}" style="left:26%;top:81%;width:48%;height:17%;" data-target="date-sub-back" bindtap="onTargetTap"><text class="btn-label">返回日期</text></view>
  </view>
  <view class="stage-layer" ink:if="{{resultView === 'date' && dateMode === 'day'}}">
    <view class="top-bar pt-abs" style="left:2%;top:2%;width:96%;height:12%;">
      <text class="top-status">选择日期（{{dateYear}}年{{dateMonth}}月 {{dateDayRange}}）</text>
      <view class="dwell-track"><view class="dwell-fill" style="width:{{pointerProgressPct}}%;"></view></view>
    </view>
    <view ink:for="{{dateDayItems}}" ink:key="id" id="{{item.id}}" class="pt-abs pt-btn {{item.selected ? 'pt-selected' : 'pt-digit'}} {{pointerFocus === item.id ? 'pt-active' : ''}}" style="left:{{item.left}}%;top:{{item.top}}%;width:{{item.width}}%;height:{{item.height}}%;" data-target="{{item.id}}" bindtap="onTargetTap"><text class="btn-label">{{item.label}}</text></view>
    <view id="date-day-page" ink:if="{{dateDayHasSecond}}" class="pt-abs pt-btn pt-util {{pointerFocus === 'date-day-page' ? 'pt-active' : ''}}" style="left:2%;top:81%;width:47%;height:17%;" data-target="date-day-page" bindtap="onTargetTap"><text class="btn-label">{{dateDayToggle}}</text></view>
    <view id="date-sub-back" class="pt-abs pt-btn pt-danger {{pointerFocus === 'date-sub-back' ? 'pt-active' : ''}}" style="left:{{dateDayHasSecond ? 51 : 26}}%;top:81%;width:{{dateDayHasSecond ? 47 : 48}}%;height:17%;" data-target="date-sub-back" bindtap="onTargetTap"><text class="btn-label">返回日期</text></view>
  </view>
  <view class="stage-layer" ink:if="{{resultView === 'choice'}}">
    <view class="top-bar pt-abs" style="left:2%;top:2%;width:96%;height:14%;">
      <text class="top-status">{{choiceTitle}}{{choiceTotalPages > 1 ? ' (' + (choicePage + 1) + '/' + choiceTotalPages + ')' : ''}} · 当前：{{choiceCurrent}}</text>
      <view class="dwell-track"><view class="dwell-fill" style="width:{{pointerProgressPct}}%;"></view></view>
    </view>
    <view class="choice-empty pt-abs" ink:if="{{choiceLoading || choiceError}}" style="left:2%;top:24%;width:96%;height:48%;"><text class="choice-empty-text">{{choiceLoading ? '正在加载选项…' : choiceError}}</text></view>
    <view ink:for="{{choiceCards}}" ink:key="id" id="{{item.id}}" class="pt-abs pt-btn choice-btn {{item.selected ? 'pt-selected' : 'pt-digit'}} {{pointerFocus === item.id ? 'pt-active' : ''}}" style="left:{{item.left}}%;top:{{item.top}}%;width:{{item.width}}%;height:{{item.height}}%;" data-target="{{item.id}}" bindtap="onTargetTap"><text class="choice-label">{{item.label}}</text></view>
    <view ink:for="{{choiceFooter}}" ink:key="id" id="{{item.id}}" class="pt-abs pt-btn pt-{{item.kind}} {{pointerFocus === item.id ? 'pt-active' : ''}}" style="left:{{item.left}}%;top:{{item.top}}%;width:{{item.width}}%;height:{{item.height}}%;" data-target="{{item.id}}" bindtap="onTargetTap"><text class="btn-label">{{item.label}}</text></view>
  </view>
  <view class="stage-layer" ink:if="{{resultView === 'voice'}}">
    <view class="voice-header pt-abs" style="left:2%;top:2%;width:96%;height:22%;">
      <text class="voice-title">{{voiceTitle}} · {{voiceState === 'listening' ? '正在收音' : voiceState === 'stopping' ? '结束中…' : 'AI整理中…'}}</text>
      <text class="voice-hint">当前：{{voiceCurrent}} ｜ {{!pointerArmed ? '动头激活指针' : resultMessage}}</text>
      <view class="dwell-track"><view class="dwell-fill" style="width:{{pointerProgressPct}}%;"></view></view>
    </view>
    <scroll-view class="voice-transcript pt-abs" style="left:2%;top:26%;width:96%;height:51%;" scroll-y="true" scroll-top="{{voiceScrollTop}}"><text class="voice-text">{{voiceTranscript || '请直接说出新内容…'}}</text></scroll-view>
    <view id="voice-stop" ink:if="{{voiceListening}}" class="pt-abs pt-btn pt-primary {{pointerFocus === 'voice-stop' ? 'pt-active' : ''}}" style="left:2%;top:81%;width:47%;height:17%;" data-target="voice-stop" bindtap="onTargetTap"><text class="btn-label">结束收音</text></view>
    <view id="voice-cancel" class="pt-abs pt-btn pt-danger {{pointerFocus === 'voice-cancel' ? 'pt-active' : ''}}" style="left:{{voiceListening ? 51 : 26}}%;top:81%;width:{{voiceListening ? 47 : 48}}%;height:17%;" data-target="voice-cancel" bindtap="onTargetTap"><text class="btn-label">取消</text></view>
  </view>
  <view class="pointer-cursor {{pointerArmed ? 'pointer-armed' : 'pointer-idle'}}" ink:if="{{!pointerPaused}}" style="left:{{pointerX}}px;top:{{pointerY}}px;"></view>
</view>
<view class="{{billVisible ? 'screen capture-screen screen-hidden' : 'screen capture-screen'}}">
<view class="authorization" ink:if="{{authorizationVisible}}"><text class="hint">请先绑定知产</text><text class="authorization-url">{{authorizationUrl}}</text><text class="authorization-code">{{authorizationCode}}</text><text class="hint">手机核对绑定码，允许识别并保存原图</text></view>
<view class="preview-frame" ink:if="{{bindingState === 'bound' && !billVisible && !photoVisible && !authorizationVisible}}" bindtap="capture"><video id="receipt-viewfinder" ink:if="{{previewUrl}}" data-session="{{previewSession}}" src="{{previewUrl}}" class="viewfinder" autoplay="true" muted="true" object-fit="contain" bindplaying="previewPlaying" binderror="previewError"></video></view>
<canvas id="captured-photo" width="400" height="180" class="{{photoVisible && !billVisible && !authorizationVisible ? 'photo-canvas' : 'photo-canvas photo-hidden'}}"></canvas>
<text class="preview-status" ink:if="{{previewStatus && previewUrl && !billVisible && !photoVisible && !authorizationVisible}}">{{previewStatus}}</text>
<view class="recognition-progress" ink:if="{{!billVisible && !authorizationVisible && recognitionState === 'recognizing'}}">
  <view class="recognition-progress-head"><text class="recognition-stage">{{recognitionStageText || message || '正在识别账单…'}}</text><text class="recognition-pct">{{recognitionProgressPct}}%</text></view>
  <view class="recognition-track"><view class="recognition-fill" style="width:{{recognitionProgressPct}}%;"></view></view>
  <text class="recognition-meta" ink:if="{{recognitionMetaText}}">{{recognitionMetaText}}</text>
</view>
<text class="hint" ink:if="{{!billVisible && !authorizationVisible && recognitionState !== 'recognizing'}}">{{message || entryHint}}</text>
<text class="hint" ink:if="{{!billVisible && !authorizationVisible && photoMessage}}">{{photoMessage}}</text>
<button class="retry" ink:if="{{!billVisible && canRetry}}" bindtap="retry" disabled="{{busy}}">{{bindingState === 'failed' ? '重新绑定' : (recognitionHasPendingJob ? '继续同步' : '重试')}}</button>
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
.recognition-progress { flex-shrink:0; width:100%; box-sizing:border-box; margin-top:6px; padding:6px 10px; border:1px solid #1b632d; border-radius:8px; background-color:#031208; display:flex; flex-direction:column; }
.recognition-progress-head { display:flex; flex-direction:row; justify-content:space-between; align-items:center; }
.recognition-stage { flex:1; min-width:0; font-size:15px; line-height:20px; color:#afffc7; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; padding-right:8px; }
.recognition-pct { flex-shrink:0; font-size:15px; line-height:20px; font-weight:700; color:#00ff66; }
.recognition-track { width:100%; height:6px; margin-top:5px; background-color:#0b2b14; border-radius:3px; overflow:hidden; }
.recognition-fill { height:100%; background-color:#00ff66; }
.recognition-meta { margin-top:4px; font-size:12px; line-height:16px; color:#70ed98; text-align:center; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.hint { font-size:16px; text-align:center; margin-top:8px; }
.retry { font-size:16px; margin-top:8px; }
.authorization { display:flex; flex-direction:column; align-items:center; }
.authorization-url { font-size:16px; text-align:center; margin-top:4px; overflow-wrap:anywhere; }
.authorization-code { font-size:40px; font-weight:700; margin-top:8px; }
.bill-screen { position:relative; width:100%; height:100%; box-sizing:border-box; background-color:#000; color:#40ff5e; overflow:hidden; }
.stage-layer { position:absolute; left:0; top:0; width:100%; height:100%; }
.pt-abs { position:absolute; box-sizing:border-box; }
.top-bar { display:flex; flex-direction:column; justify-content:center; }
.top-status { display:block; font-size:13px; line-height:16px; color:#70ed98; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.dwell-track { width:100%; height:4px; background-color:#0b2b14; margin-top:2px; border-radius:2px; overflow:hidden; }
.dwell-fill { height:100%; background-color:#00ff66; }
.pt-card { display:flex; flex-direction:row; align-items:center; padding:0 8px; border:2px solid #1b632d; border-radius:8px; background-color:#031208; overflow:hidden; }
.pt-btn { display:flex; align-items:center; justify-content:center; border:2px solid #1f7334; border-radius:8px; background-color:#031409; overflow:hidden; }
.pt-primary { border-color:#299444; background-color:#04200e; }
.pt-danger { border-color:#5b7334; background-color:#0b1204; }
.pt-util { border-color:#1f7334; background-color:#041a0d; }
.pt-selected { border-color:#40ff5e; background-color:#093318; }
.pt-active { border-width:4px; border-color:#00ff66; background-color:#003d1d; }
.pt-disabled { opacity:0.4; }
.field-label { flex-shrink:0; width:46px; font-size:15px; line-height:22px; color:#70ed98; }
.field-value { flex:1; min-width:0; height:24px; overflow-x:auto; overflow-y:hidden; }
.field-text { display:inline-block; min-width:100%; box-sizing:border-box; padding-right:12px; font-size:16px; line-height:24px; white-space:nowrap; color:#afffc7; }
.field-plain { flex:1; min-width:0; box-sizing:border-box; padding-right:12px; font-size:16px; line-height:24px; white-space:nowrap; color:#afffc7; }
.field-badge { flex-shrink:0; margin-left:4px; font-size:11px; line-height:16px; padding:0 4px; border:1px solid #27834a; border-radius:4px; color:#70ed98; }
/* Bound both the viewport and text leaf; do not depend on intrinsic glyph width. */
.merchant-value { width:0; height:auto; max-height:100%; overflow-x:hidden; overflow-y:auto; }
.merchant-text { display:block; width:100%; box-sizing:border-box; padding-right:12px; white-space:pre-wrap; overflow-wrap:anywhere; word-break:break-all; }
.total { display:flex; flex-direction:row; align-items:baseline; height:24px; padding-right:12px; white-space:nowrap; }
.currency { flex-shrink:0; font-size:18px; line-height:24px; font-weight:600; color:#afffc7; }
.amount { flex-shrink:0; font-size:20px; line-height:24px; font-weight:700; color:#afffc7; }
.currency-code, .currency-notice { flex-shrink:0; margin-left:4px; font-size:12px; line-height:24px; color:#70ed98; }
.btn-label { font-size:18px; line-height:22px; font-weight:600; color:#afffc7; text-align:center; }
.editor-header { display:flex; flex-direction:column; justify-content:space-between; }
.editor-meta { display:flex; flex-direction:row; justify-content:space-between; align-items:center; }
.editor-title { font-size:14px; line-height:18px; color:#70ed98; }
.editor-sub { font-size:12px; line-height:16px; color:#70ed98; }
.editor-error { font-size:12px; line-height:16px; color:#afffc7; font-weight:700; }
.keypad-readout { display:flex; flex-direction:row; align-items:baseline; justify-content:flex-end; padding:0 6px; }
.keypad-value { font-size:26px; line-height:30px; font-weight:700; color:#00ff66; margin-left:4px; }
.date-header { display:flex; flex-direction:column; justify-content:center; }
.date-readout { font-size:18px; line-height:22px; font-weight:700; color:#afffc7; white-space:nowrap; }
.date-value-box { display:flex; align-items:center; justify-content:center; border:1px dashed #27834a; border-radius:8px; background-color:#020d05; }
.date-col-val { font-size:20px; line-height:24px; font-weight:700; color:#afffc7; text-align:center; }
.choice-btn { padding:4px; }
.choice-label { font-size:16px; line-height:20px; color:#afffc7; text-align:center; overflow-wrap:anywhere; }
.choice-empty { display:flex; align-items:center; justify-content:center; }
.choice-empty-text { font-size:16px; line-height:22px; color:#70ed98; text-align:center; }
.voice-header { display:flex; flex-direction:column; justify-content:center; }
.voice-title { font-size:17px; line-height:22px; font-weight:700; color:#afffc7; }
.voice-hint { font-size:13px; line-height:18px; color:#70ed98; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.voice-transcript { border:1px solid #1b632d; border-radius:8px; padding:6px 8px; overflow-y:auto; background-color:#020d05; }
.voice-text { display:block; font-size:17px; line-height:24px; color:#afffc7; white-space:pre-wrap; overflow-wrap:anywhere; }
.pointer-cursor { position:absolute; margin-left:-7px; margin-top:-7px; width:14px; height:14px; border-radius:7px; border:2px solid #afffc7; pointer-events:none; z-index:99; }
.pointer-armed { background-color:rgba(0,255,102,0.75); }
.pointer-idle { background-color:transparent; border-color:#70ed98; }
@media (max-height:200px) {
  .recognition-progress { margin-top:3px; padding:3px 6px; border-radius:4px; }
  .recognition-stage, .recognition-pct { font-size:11px; line-height:14px; }
  .recognition-track { height:4px; margin-top:3px; }
  .recognition-meta { margin-top:2px; font-size:10px; line-height:12px; }
  .top-status { font-size:10px; line-height:12px; }
  .dwell-track { height:2px; margin-top:1px; }
  .pt-card { padding:0 4px; border-width:1px; border-radius:4px; }
  .pt-btn { border-width:1px; border-radius:4px; }
  .pt-active { border-width:2px; }
  .field-label { width:36px; font-size:11px; line-height:16px; }
  .field-value { height:16px; }
  .field-text, .field-plain { font-size:12px; line-height:16px; }
  .field-badge { font-size:9px; line-height:12px; padding:0 2px; }
  .total { height:16px; }
  .currency { font-size:12px; line-height:16px; }
  .amount { font-size:14px; line-height:16px; }
  .currency-code, .currency-notice { font-size:10px; line-height:16px; }
  .btn-label { font-size:12px; line-height:14px; }
  .editor-title, .editor-sub, .editor-error { font-size:10px; line-height:12px; }
  .keypad-value { font-size:15px; line-height:16px; }
  .date-readout { font-size:12px; line-height:14px; }
  .date-col-val { font-size:12px; line-height:14px; }
  .choice-label { font-size:11px; line-height:13px; }
  .voice-title { font-size:12px; line-height:14px; }
  .voice-hint { font-size:10px; line-height:12px; }
  .voice-transcript { padding:2px 4px; }
  .voice-text { font-size:12px; line-height:16px; }
}
</style>
