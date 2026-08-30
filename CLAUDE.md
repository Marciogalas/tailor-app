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
Developer account. The TensorFlow.js route is staler still.

**Why `react-native-mediapipe` is not usable here — re-verified Aug 2026, against
the shipped source, not the docs.** An earlier version of this file said it had
"no documented still-image API". That was wrong: `PoseDetectionOnImage(imagePath,
model, options)` exists and returns landmarks plus image dimensions. The real
blocker is different and much harder:

- **Segmentation masks are never serialised across the bridge.** Android
  hardcodes `resultMap.putArray("segmentationMask", WritableNativeArray())` — an
  empty array, under a singular key that does not even match the plural
  `segmentationMasks` its own TypeScript declares. iOS has the mask mapping
  commented out with "this is typically a float for every frame. Too much. It can
  never go over the boundary", returning `"segmentationMasks": []`. The native
  side really does compute them (`.setOutputSegmentationMasks` is plumbed
  through); they are dropped at the JS boundary. The declared type `Mask[]` is
  always empty in practice.
- That kills this project specifically, because **torso width and depth come from
  the mask**, not from landmarks. No mask means no chest/waist/hip circumference —
  the entire reason the side photo exists.
- The maintained-looking fork `react-native-mediapipe-posedetection` (RN 0.81,
  TurboModule) fixes landmark `visibility`, which upstream also omits, but carries
  the identical empty-mask stub.
- Version drift compounds it: upstream is pinned at 0.6.0 (Dec 2024, RN 0.73,
  Vision Camera ^4.5.3, worklets-core ^1.3.3), while Vision Camera 5.x moved to
  Nitro modules and dropped worklets-core, so RNMP cannot run on current VC.

Do not re-attempt this migration without first confirming a library actually
returns mask pixel data to JS. The WASM/WebView path is not preferred on merit —
it is the only option found so far that supplies masks at all.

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

**Any handler that sets a busy/loading flag must release it in a `finally`, and
race the await against a deadline.** A `try/finally` alone is not enough — it
cannot rescue a promise that never settles, only a `Promise.race` can. The save
handler has both (`SAVE_DEADLINE_MS`), because a straight line of awaits with the
flag cleared only at the end left "Saving..." on screen permanently.

**Every wait must be bounded.** The ready gate (`READY_TIMEOUT_MS`), each request
(`REQUEST_TIMEOUT_MS`), and all work per photo including retries
(`PHOTO_ANALYSIS_TIMEOUT_MS`) each have a timeout. An untimed `await` on the
ready gate once hung the whole save flow on "Saving..." forever with no error.
Recovery reloads are capped by `MAX_RECOVERIES` and guarded by a `recovering`
flag, or a failing init re-fires fatal in an endless reload loop.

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

**Height is a PRECONDITION checked before camera access, not just at analysis
time.** Both entry points enforce it: the HomeScreen card shows an alert instead
of navigating, and CameraMeasurementScreen returns a gate screen ahead of the
permission checks — so no camera permission is requested and no preview opens
without a height on file. Both offer one tap to
`CustomerProfile { focusHeight: true }`, which focuses the height field. The gate
covers photo and live-scan modes alike, since both need calibration. The store is
reactive, so saving a height and navigating back clears the gate with no extra
steps. The post-analysis "Add your height in your profile first" failure is kept
as a safety net for height being cleared mid-flow, but should now be rare.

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

### Turn scan (EXPERIMENTAL — alongside the photo flow, not replacing it)
A second measurement pipeline that fuses many viewing angles instead of two fixed
photos. `source: "camera-turn-scan"`, labelled "Turn scan (beta)" in history.
The two-photo flow is untouched and remains the default; nothing is retired until
this is proven on real devices.

**Only the maths exists so far.** Both modules are pure and unit-tested
(src/services/turnScan/), with NO capture layer wired up yet — see the blocker
below.

- `rotationTracking.ts` — estimates how far someone has turned from the apparent
  shoulder span alone: a shoulder line of true width S projects to S*|cos phi|.
  That gives |phi| but NOT its sign, and cannot tell facing-toward from
  facing-away; our Landmark has no z, so there is no depth cue to break the tie.
  Both ambiguities are resolved by CONTINUITY — start from a known front-facing
  pose, assume one direction of turn, match each sample to the nearest candidate.
  **Direction must filter candidates, then take the nearest — never maximise the
  forward step.** Maximising looks right and is wrong: crossing profile the
  candidates sit ~30 and ~180 degrees ahead, so it picks the half-turn every
  time, then trips the implausible-step guard and rejects the sample. That bug
  tracked 105 degrees of a full turn before it was caught by the tests.
  Samples within a few degrees of profile are rejected outright: the span
  collapses there and acos() amplifies pixel noise into tens of degrees.
- `turnScanFusion.ts` — fits an ellipse per torso section across all angles.
  h(phi)^2 = a^2 cos^2(phi-theta) + b^2 sin^2(phi-theta) expands to
  h^2 = A + B cos 2phi + C sin 2phi, which is LINEAR in (A,B,C), so plain least
  squares recovers the axes and orientation. Rejects blurred samples on landmark
  confidence and requires angular COVERAGE, not just a sample count — twenty
  views of one quadrant fit far worse than eight spread evenly.

**Be accurate about why this is better.** The wins, in true order of size: noise
averaging across many samples; and the fit residual as a genuine quality signal
(two views determine an ellipse exactly, so front+side can never detect that the
model is straining). Recovering the axis orientation is a real but MINOR gain —
h(phi)^2 + h(phi+90)^2 = a^2 + b^2 exactly for any phi, so two perpendicular
views always recover a^2+b^2 however the body is turned. A 20-degree misalignment
costs front+side only 0.42cm on an 89cm chest; the worst case at 45 degrees costs
0.98cm. An earlier version of this file oversold that point. None of this fixes
the elliptical assumption itself, which remains the dominant error.

**BLOCKER — the capture layer cannot be built as originally specified.**
expo-camera exposes only takePictureAsync / recordAsync / stopRecording; there is
no frame processor (verified against the installed .d.ts), and takePictureAsync
cannot run while recordAsync holds the capture session. So there is no way to
sample pose DURING a recording, and no video frame extraction exists in the
dependency tree to do it afterwards. Sampling stills in a burst while the person
turns is the only mechanism available without leaving Expo Go.

**Capture is deliberately NOT built yet, and this is the order of work:**
1. Confirm pose detection actually works on a real device. A turn scan needs
   roughly 18 successful detects where a photo pair needs 2, so it cannot be
   tested even once — let alone tuned for motion blur — until a single detect is
   reliable. Building the capture choreography before that is writing blind.
2. Then build it as a timed still burst (a photo every ~1.5s while the customer
   turns, roughly 30s for a full circle), reusing the alignment gate to get them
   positioned, the auto-start debounce to begin, and prepareImage.ts to downscale.
3. When it lands it REPLACES "Live scan" rather than sitting beside it. That mode
   records a clip nothing can analyse and its own comment calls it a placeholder
   for "a future multi-angle pipeline" — this is that pipeline. Two similar
   video-ish modes side by side would just be confusing. The two-photo flow is
   untouched by any of this and stays the default.

**Expected reliability is LOW on a first pass — do not oversell it.** The fusion
maths is exact on synthetic data and fails closed, but rotation tracking is
structurally fragile: with no z on our landmarks, continuity is the only thing
resolving the angle ambiguities, so a pause, a reversal, or too fast a quarter
turn breaks it and every later sample inherits the error. Motion blur is entirely
unassessed without a device.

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
  failed". It is not a failure verdict, but capture IS blocked on it — see the
  gate below. What must never happen is `unknown` leaving the button permanently
  dead; the escape hatch is what makes blocking on it safe.
- `AlignmentResult` also carries `reason` (`lighting` / `framing` / `distance` /
  `facing` / ...) and a short `title`. The colour says how bad the pose is; the
  reason says what KIND of problem it is, so "Lighting is too low" can be
  presented as a different problem from "Feet are cut off". They are both red and
  need opposite actions — telling someone in a dim room to step back just sends
  them further into the dark. Add new checks with a reason, never a bare hint.

### The pre-capture alignment gate (strictly enforced)
The gate is a BLOCK, not a suggestion, and it applies **identically to the front
photo and the side photo** — `captureFacing` changes what is demanded, never how
strictly. This matters because an out-of-frame capture does not fail loudly:
`calibrate()` in bodyMeasurements.ts falls back to `ASSUMED_DEPTH_RATIO` and
saves a plausible-looking record built on a guess. Pre-capture is the last point
where the customer can still fix it.

- **One choke point.** `handleTakePhoto` and `handleStartRecording` both check
  `gateRef.current.blocked` before doing anything. Shutter and self-timer both
  route through there, so neither can be gated separately or forgotten.
- **`gateRef` must stay a ref.** The countdown effect depends on
  `handleTakePhoto`; if gate state entered that callback's dependency list its
  identity would change on every alignment sample (~1.5s), tearing down and
  recreating the 1s countdown timer each time and stalling the countdown.
- **Full body in frame means IN THE FRAME.** MediaPipe extrapolates landmarks it
  cannot see, so an ankle below the photo is still reported with usable
  visibility — "detected" is not "in the picture". Nose and ankles are held to
  `EXTENT_CONFIDENCE` (above the general bar, since they set the scale factor for
  every measurement) and bounds-checked against `FRAME_EDGE_MARGIN`. The crown
  and soles have no landmarks, so they are inferred from the nose/ankle span via
  `CROWN_ABOVE_NOSE_RATIO` and `SOLE_BELOW_ANKLE_RATIO`.
- **Lighting is checked FIRST**, via mean landmark confidence, because poor light
  degrades every landmark at once and the positioning checks would otherwise
  blame the symptom. That mean uses the BETTER of each left/right pair — in a
  correct side profile the far shoulder, hip and ankle are legitimately occluded,
  and averaging them in would report every good side pose as a lighting failure.
- **Escape hatch.** After `MAX_BLOCKED_ATTEMPTS` (3) refusals a "Continue anyway
  with reduced accuracy" button appears, behind a confirm. It is opt-in only,
  never the result of just tapping capture while red. It persists across both
  photos of one session (a room too small to frame a body is too small for both
  shots) and resets when a new session starts. Records captured through it get an
  "Captured without full-body alignment" note prepended — that note is additive,
  so it survives changes to the disclaimer text it sits in front of.
- **The shutter is greyed but NOT `disabled`** while blocked. A disabled button
  swallows the tap, so it could neither explain the refusal nor count towards the
  escape hatch — which would strand anyone who genuinely cannot go green.
- **Live scan CANNOT be gated at all — alignment sampling does not work in video
  mode.** This is worse than "not during a recording", which is what this file
  used to say. `CameraView mode="video"` makes expo-camera add an
  `AVCaptureMovieFileOutput` and switch to a video preset
  (`CameraSessionManager.setCameraMode`), and `takePictureAsync` then fails
  inside AVFoundation on EVERY attempt with "Image could not be captured"
  (`CameraImageCaptureException`, the delegate-error path in
  `CameraPhotoCapture.swift`).
  Diagnosing this took several rounds, so note what the error is NOT: expo-camera
  raises a *different* exception for a concurrent capture and *another* for a
  camera that is not ready yet ("Camera is not ready yet. Wait for
  'onCameraReady'"). Getting `CameraImageCaptureException` specifically rules out
  both a race and a readiness problem — so do not "fix" this with a
  self-scheduling loop or an `onCameraReady` wait. There is already a re-entrancy
  guard (`isSampling`); overlap was never the problem.
  Consequences, all deliberate: sampling is skipped entirely when
  `mode === "video"`; `alignmentAvailable` is false there so the capture gate is
  inactive and cannot refuse a recording; and the overlay says position checking
  is unavailable in Live scan. `recordingStartedAligned` therefore never becomes
  meaningful for video — the save-time refusal is retained only as a backstop.
  Before it was guarded, this fired a failing `takePictureAsync` every 1.5s
  forever, each swallowed by an empty `catch`, which is why the gate sat on
  "unknown" and refused every recording with no log output at all.
- **Never leave the alignment sampler's `catch` empty.** It swallowed the above
  for an entire debugging cycle. A best-effort path still has to say why it
  failed.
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
