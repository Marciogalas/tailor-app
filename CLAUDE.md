# Tailor App — Project Rules

## What this is
A React Native (Expo, TypeScript) mobile app for Saudi Arabia customers to
save clothing measurements and hand them to a tailor instead of
re-measuring by hand. Customers typically get garments tailored ~6 times a
year, so measurement history over time is a core feature, not an
afterthought.

## Stack & conventions
- Expo SDK 54, TypeScript, React Navigation v7 (native-stack).
- Plain `StyleSheet.create` for styling — no styled-components, no NativeWind,
  no external UI kit. Match the existing visual style already in
  src/screens/*.tsx (rounded cards, minimal color palette, system fonts).
- Shared types live in src/types/measurement.ts — always update types there
  first when a feature needs new fields, don't inline ad-hoc shapes.
- Mock/local data lives in src/data/mockData.ts until a real backend exists.
  Don't wire up a backend unless explicitly asked.
- Runtime measurement records live in src/data/measurementStore.ts (in-memory,
  resets on reload). mockData.ts holds only the seed data the store starts from.
  Read/write records via useMeasurements() / addMeasurement() / updateMeasurement().
- Keep components in src/screens/, shared logic in src/services/,
  navigation config only in src/navigation/AppNavigator.tsx.

## Camera / measurement scanning feature (important)
This app includes photo capture and live video scanning for tailor
measurements:
- **Photo capture mode**: a TWO-photo sequence — front-facing (step 1 of 2)
  then side profile (step 2 of 2), each with the alignment guide and timer.
  Nothing is written to history until both are captured; the front shot is
  persisted and held in `frontUri` while step 2 runs. The side photo exists to
  supply body DEPTH, which is what turns a width into a real circumference.
- **Live scan mode**: same camera preview + overlay guide, but records a
  short video instead of a single photo, for a future multi-angle
  measurement pipeline.
- Both modes save a MeasurementSet with `source: "camera-photo" |
  "camera-video"`, `status: "pending-analysis"`, and a `mediaUri` pointing
  to the captured file — NOT filled-in measurement values.
### Photo -> measurements pipeline
The decision is made: **free, on-device pose detection**, calibrated by the
customer's known height. No paid per-scan API. The pipeline is built in three
layers, and they must stay separated:
- `src/services/poseDetection.ts` — the ONLY seam to a native pose library.
  Defines `PoseProvider` (`detectFromImage(uri)`) and `registerPoseProvider()`.
  Nothing downstream knows which library is in use.
- `src/services/bodyMeasurements.ts` — pure TypeScript. Landmark pixels ->
  cm via a height-derived scale factor. No native deps, so it is testable
  without a device. Put all measurement maths here.
- `src/services/measurementAnalysis.ts` — `analyzeMeasurement()` orchestrates
  the two above and returns `success` / `failed` / `not-implemented`.

**Backend: MediaPipe Tasks Vision (JS/WASM) running in a hidden WebView** —
`src/services/pose/PoseBridge.tsx`, mounted once in App.tsx. Deliberately NOT a
native module: this keeps the project in Expo Go with no dev client and no Apple
Developer account. `react-native-mediapipe` was rejected (last published Dec 2024,
built against Vision Camera 3.x frame processors, no documented still-image API);
the TensorFlow.js route is staler still.

Rules for this bridge: keep PoseBridge mounted at the root — unmounting drops the
loaded model. Images cross into the WebView as base64 data URIs, which is fine per
photo but must never be done per video frame.

**Segmentation masks MUST be closed on every path.** `closeMasks()` runs in a
`finally` in the WebView. A mask holds heap/GPU buffers that GC does not reclaim
in time, and leaking one per detect call exhausts the WASM heap and aborts the
module. Related: `outputSegmentationMasks` is toggled per request via
`setOptions()`, NOT left enabled — otherwise every alignment poll (one per ~1.5s)
allocates a mask nobody reads.

**Release every native bitmap.** `toAnalysisDataUri()` releases its
`ImageManipulatorContext` and `ImageRef` in a `finally` — they are SharedObjects
backed by native bitmaps, and this runs once per analysis AND once per alignment
sample, so leaving them to GC grows the native heap across a session.

**Retry only on runtime failures.** `detectWithRetry()` in measurementAnalysis.ts
retries up to 3 attempts with 700ms/2000ms backoff, calling `provider.restart()`
first. It gates on `isPoseRuntimeError()` — OOM, abort, timeout. "No person
detected" returns null rather than throwing and must fall straight through to the
retake prompt; retrying a photo with no clear pose only fails slower.

**An aborted WASM module is dead permanently and needs a WebView reload.**
PoseBridge is mounted at the app root and never unmounts, so without
`recoverFromFatal()` a single abort would break pose detection for the entire app
session. The page flags aborts with `fatal: true`; the bridge then rejects
pending requests, resets the ready gate, and reloads the WebView.

**ALWAYS downscale images before pose detection** (src/services/pose/prepareImage.ts,
via expo-image-manipulator). A full-resolution phone photo is ~12MP; decoded and
copied into the WASM heap alongside the segmentation mask it overruns the heap and
kills the module with "RuntimeError: Aborted()". Note that expo-camera's `scale`
option does NOT do this — it is `@platform web` and silently ignored on iOS and
Android, so takePictureAsync always returns full sensor resolution. Resolution buys
no accuracy anyway: the model runs at 256x256 internally. 1024px for analysis,
512px for alignment sampling, with a 1280px backstop inside the WebView. The `@mediapipe/tasks-vision` CDN
version is pinned in poseWebViewHtml.ts; don't float it to `latest`, since a model
change would silently move every measurement. The model is fetched from a CDN on
first use and served from the WebView cache after — so first run needs a network
connection. Bundling the ~17MB of WASM + model for true cold-start offline use is
still an open follow-up.

Calibration: pose landmarks are pixels, so `CustomerProfile.heightCm` (set on
CustomerProfileScreen) is required. Nose-to-ankle pixel span maps to ~0.881 of
stature; that ratio calibrates every other distance.

**Torso width/depth come from the SEGMENTATION MASK, not landmarks.** Landmarks
sit at joints inside the body and can never describe its outline, which is what
width and depth are. `outputSegmentationMasks: true` is set on the landmarker,
and the WebView reduces the mask to left/right body edges on scan lines
(`SilhouetteRow[]`). In a front photo an extent is WIDTH; in a side photo the
same number is DEPTH. Silhouettes are requested only for final analysis
(`{ silhouette: true }`), never for alignment polling — they are expensive.

Circumference = Ramanujan's ellipse perimeter over (width/2, depth/2). Chest,
waist and hip heights are proportions between the hip and shoulder landmarks
(`CHEST_HEIGHT_RATIO` etc. in bodyMeasurements.ts) — tunable constants, not
detected landmarks. Each photo is calibrated separately, since the subject's
distance from the camera differs between shots.

**Accuracy — never oversell this.** Estimates, not tailor-grade measurements.
Shoulder width and garment length are the most reliable. With a side photo,
chest/waist/hip depth is measured and circumferences are much better; without
one they fall back to `ASSUMED_DEPTH_RATIO` and are rough. A torso
cross-section is not really an ellipse, so it stays an approximation either way.
Neck is not derivable from photos at all and is left unset — never fabricate it.
Every camera-derived record must be labelled an estimate to be verified.

- Pending-analysis records must show clearly as "pending" (not silently as
  complete/zero measurements) in MeasurementHistoryScreen. Camera records that
  do complete show an "Estimate — verify" badge; analysis-failed records show
  the failure reason plus a retake prompt.

### Turn demo (between step 1 and step 2)
- src/components/TurnDemo3D.tsx renders a figure rotating 0° -> 90° via expo-gl
  + three.js + expo-three, shown on a transition overlay after the front photo.
  Self-contained and purely decorative — it knows nothing about the camera or
  pose pipeline, and must NEVER be able to block a measurement.
- Falls back to a static two-shape diagram plus "Turn 90° so your side is facing
  the camera" if GL fails to initialise or doesn't produce a context within 4s.
- By default it draws a PROCEDURAL figure from primitives, so no asset is
  required. To use a real model: download "Mini Characters 1" (CC0) from
  https://kenney.nl/assets/mini-characters-1, save a character as
  assets/models/person.glb, and enable the require in
  src/components/personModel.ts. CC0 = public domain, no attribution, no
  licensing ambiguity. The require is behind that indirection because Metro
  resolves require() at BUILD time — pointing it at a missing file breaks the
  build, and no try/catch can save it.
- `three` is pinned to 0.166.x: expo-three's peer is `^0.166.0`, and on a 0.x
  version caret pins the MINOR, so newer three will not install.
- package.json has `overrides` for `expo-font` and `react`. expo-three pulls
  expo-asset-utils, which drags in expo-font@57 (wrong major for SDK 54) and a
  nested react@17. Don't remove those overrides.
- three.js costs roughly 3MB of JS bundle. Keep it out of any startup path.

### Capture aids (self-timer + alignment feedback)
- **Alignment feedback**: the silhouette outline is red/yellow/green with a text
  hint, judged by `evaluateAlignment()` in src/services/poseAlignment.ts (pure
  function — keep all positioning rules there, not in the screen).
- **Important**: expo-camera has NO frame processor. Alignment is sampled by
  taking a small low-quality still every ~1.5s and running it through the same
  WebView pose model, so feedback lags about a second. Do not try to raise this
  to frame rates — base64-ing every frame into WASM will not sustain it. Real
  per-frame analysis would require Vision Camera + a native module, which means
  leaving Expo Go.
- `AlignmentState` includes `"unknown"`, which means "not sampled yet / sampling
  failed" and must never be treated as a failure — gating capture on it would
  make the button permanently dead.
- **Self-timer**: 15s countdown for solo capture, with expo-haptics pulses at
  3-2-1 and at capture (the person is metres from the screen). Tapping cancels;
  leaving green mid-countdown cancels and says why. Works for both photo and
  live scan.
- **CameraView must stay mounted for the whole flow** (idle -> countdown ->
  capture -> review). Review is an overlay on top of it, NOT an early return.
  Unmounting it mid-capture throws "Camera unmounted during taking photo
  process". Never wrap CameraView in a conditional render or early-return
  around it.
- Alignment sampling pauses for the last `SAMPLING_QUIET_SECONDS` (3s) of a
  countdown. Sampling and capture both call `takePictureAsync`, and overlapping
  calls tear down the capture session — so the final seconds must stay free of
  contention. Don't remove that quiet window.
- expo-haptics needs NO app.json entry — it declares `android.permission.VIBRATE`
  in its own manifest, merged at build time.

## Things to always do
- Update src/types/measurement.ts before adding new fields anywhere else.
- Confirm before any destructive action. There is no undo and no backend to
  restore from, so deletes must go through an Alert with a Cancel and a
  `style: "destructive"` confirm — that alert is the only thing standing between
  a stray tap and permanent data loss, so it is never optional. When a deleted
  record owns a file in the document directory, delete that file too — the store
  returns the removed record so the caller can clean up.
- Keep camera/video permission handling explicit and user-friendly (show a
  clear message + retry button if permission is denied, don't just fail
  silently).
- After any change to app.json (e.g. new permissions), say so clearly so
  the user knows a rebuild/restart of Expo may be needed.

## Things to never do
- Don't add a backend, auth, or third-party API integration without being
  asked — this is still a local-only prototype.
- Don't implement real photo-to-measurement AI without an explicit go-ahead
  on which approach (API vs on-device model) to use.
- Don't rewrite existing screens' styling conventions wholesale — match
  what's already there.
- Don't upgrade the Expo SDK past 54 — the user's device caps Expo Go at 54.x.
  Newer SDKs require an EAS development build.

## Target market notes
- Arabic + RTL layout support is planned but not yet implemented — keep
  this in mind when structuring layouts (avoid assumptions that break
  easily when mirrored).
- Measurement units default to centimeters.
