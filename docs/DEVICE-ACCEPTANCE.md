# Camera and agent flow acceptance

The owner confirmed the previous package's developed functions on 2026-11-17. Historical results/checklists below retain their original scope. The new review/voice/draft/confirmation increment has separate [target-device checks](REVIEW-WORKFLOW.md), which are not completed by the previous confirmation or by local automated tests.

## Reported device results

The glasses returned an ArrayBuffer of 965298 bytes with MIME type image/webp.
The original JPEG/PNG-only allowlist rejected that result; accepting WebP fixed
the still-photo path. The user later reported that the camera tests passed.
Device model, firmware and complete AIUI version were not recorded.

The device reported create-image-capture/unsupported, so live preview uses
getUserMedia, a MediaStream object URL and a native video component. It does not
require ImageCapture or Canvas. The user saw moving video followed by our former
wait-video timeout: a missing or unrecognized playing event was not evidence of
failed playback. That callback is now optional diagnostic information, and no
playback-callback timeout closes a working preview.

These reports cover the earlier camera/display work. The new automatic entry
and real recognition/persistent authorization flow still needs target-device verification.

## Current flow

Opening the agent goes directly to the capture page and checks its saved binding.
An unbound device shows the phone binding URL and code before requesting the
camera. After approval, or when a saved binding exists, a live viewfinder opens
automatically. The only normal caption below it
is `单击拍照，自动识别账单`. There is no open-preview button, test heading,
action selector or separate synthetic-review shortcut. A tap or Enter activation
captures once, displays the photo while recognition runs, and then shows only
the bill content with a large amount and currency symbol.
The result uses a separate full-height scroll view matching preview/index.html,
without the camera container's flex sizing. Unknown fields, including amount,
remain empty. A candidate containing only an amount legitimately shows only that
amount; device acceptance must also check a candidate with known merchant/date.

Recognition uses the real Flow Ledger 2 HTTPS API after explicit phone approval.
New receipt-only grants remain valid until revoked or the account password changes;
the credential is stored in Agent-isolated native storage and restored after exit
or device restart. Photos and bill contents are never persisted. Voice editing
and accounting submission remain deferred. See [agent flow](AGENT-FLOW.md).

## Native contract and resource handling

Official references:

- [Media capture](https://open.rokid.com/aiui/api/media/media-capture?lang=zh-CN&version=0.19.0)
- [Native stream preview example](https://github.com/yodaos-project/AIUI/blob/c490609a5018152aef52ebcee912e4534e4f4bca/samples/capabilities/pages/scanner/index.ink)
- [Photo decoding example](https://github.com/yodaos-project/AIUI/blob/c490609a5018152aef52ebcee912e4534e4f4bca/samples/capabilities/pages/image_apis/index.ink)

The app declares CAMERA permission. The manifest does not grant operating-system
consent. AIUI documents media access after entering `_blank`, disables media
capture for `app.config.lifetime === 'cut'`, and may omit the wx camera factory
on unsupported runtimes. This device experiment has no hostTarget gate; removing
that gate alone does not establish card/full-screen camera support.

Automatic preview is restricted to a ready, visible page with a saved binding.
Leaving during binding aborts the request; a late approval cannot open the camera.
Binding failures keep the camera closed and offer a retry. Exposure still requires
an explicit activation. Direction, system back and voice wakeup stay with the
host; Backspace and Escape clear resources before the normal return action.
Repeated key events and duplicate activation callbacks do not cause another
exposure. Stale playing/error events cannot affect a later preview session.

Shutter confirmation stops all preview tracks and revokes the stream URL before
acquiring the wx still-photo camera, with enableSystemPreview disabled. JPEG,
PNG and WebP bytes and their MIME type are preserved in memory. Native exposure
is not abortable: cancellation invalidates its result, and another physical
capture waits for the original call to settle. A stream arriving after a cancelled
permission request is stopped immediately.

The frozen photo is decoded through Blob/createImageBitmap and drawn into the
mounted 400 by 180 canvas using wx.createCanvasContext('captured-photo'), followed
by flush(). It is centered and scaled to fit without cropping. Each decoded bitmap
is closed after drawing. A display failure does not turn a successful exposure
into a camera failure. The original photo and canvas are cleared after the bill
appears. Cancel, hide and unload invalidate pending recognition and decoding;
late results never restore an old bill or photo. Returning opens a fresh preview.

Camera failures retain the failing stage and native code/message in the display
and diagnostic logs. Logs never include image bytes. Recognition failure displays
an error and allows retry with the same photo, without an extra exposure.

## Target-device checklist

1. On an unbound device, open from the card and full-screen entry separately.
   Verify the binding URL/code appears first with no camera access. Approve on
   the phone, then verify preview opens automatically and the short caption fits
   below it without scrolling. Reopen with a saved binding: no new code is shown.
2. Leave preview open beyond 10 seconds. Verify moving frames remain visible
   and no exposure occurs until a separate tap/confirmation.
3. Tap once. Verify one exposure, the frozen photo and recognition status, then
   the actual returned bill with a large amount
   and currency symbol. Confirm amount, date, merchant and currency against the receipt.
4. Repeat taps and key callbacks during exposure and recognition. Verify one
   exposure and one recognition operation. On `AIUI/0.21 (YodaOS Sprite; arm64-v8a) Ink/0.21.0-rc.20261126072026`,
   lexical `ImageCapture` is available while `globalThis.ImageCapture`, `Canvas`
   and `OffscreenCanvas` are undefined; shutter calls `new ImageCapture(track).takePhoto()`
   directly on the active 4:3 (`1440×1080 @ 15fps`) live track after an 800ms AE
   warmup guard, returning an `image/jpeg` Blob with 100% preview FOV alignment
   and falling back to `wx.media.createCameraContext().takePhoto({ quality: 'high', mode: 'default', enableSystemPreview: false })`
   only when `ImageCapture` is absent. Compare all four preview/photo edges and
   check that the complete receipt remains visible and readable on the glasses.
5. Exit/background during binding, permission acquisition, exposure and recognition. Return
   and verify a fresh preview with no stale image or bill. Camera privacy
   indicators must turn off on exit.
6. Deny permission and test unavailable camera/video APIs. Verify a visible error,
   retry behavior and no unconfirmed exposure or fake success on a failure path.
7. Repeat exit/reopen at least 20 times and inspect camera locks and memory growth.
   Verify HTTPS traffic goes only to the configured backend; no photo or receipt
   persists locally. The saved credential must survive Agent exit and device restart
   without another code. Test binding denial/expiry and retry before camera access.
   Test phone revocation: a rejected recognition clears the photo and requires
   binding again before reopening the camera. Exit must cancel a pending
   authorization/upload. Deploy both sides and run migration first.
8. Record device, firmware, AIUI version and actual key callbacks. Rebuild and sync
   the latest resource package before comparing results.

## Local checks

Use Node.js 22 or newer: `npm run check && npm test`. Tests run the real page
callbacks and controllers with mocked camera/stream/decoder/recognition APIs.
They cover automatic start, duplicate activation, permission/camera errors,
recognition retries, cancellation, late results, image cleanup and bill fields.
They do not compile Ink, grant permission or prove native rendering and input.
The independent browser review/chain tests are not AIUI emulators.
