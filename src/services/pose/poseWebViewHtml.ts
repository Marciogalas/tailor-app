/**
 * The document that runs inside the hidden pose WebView.
 *
 * MediaPipe Tasks Vision is a JS/WASM library — it has no React Native binding,
 * but it runs perfectly well in a WebView. That keeps pose detection a pure-JS
 * concern: no native module, so Expo Go still works and no dev client or Apple
 * Developer account is needed.
 *
 * Protocol (both directions are JSON strings):
 *   RN  -> web:  window.__detectPose(requestId, dataUri, wantSilhouette)
 *   web -> RN:   { type: "ready" }
 *                { type: "error", requestId?, message, fatal? }
 *                { type: "result", requestId, landmarks, silhouette, imageWidth, imageHeight }
 *
 * `fatal: true` means the WASM module aborted and is unusable. It cannot be
 * recovered in-page — the host must reload this WebView to get a fresh module.
 */

/** Pinned deliberately — "latest" would let a CDN update change model behaviour. */
export const TASKS_VISION_VERSION = "1.0.1";

const CDN = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${TASKS_VISION_VERSION}`;

/**
 * "lite" is the smallest of the three pose models. "full" and "heavy" are more
 * accurate but markedly slower in WASM; given the measurements are estimates
 * either way, the extra latency doesn't buy much here.
 */
const MODEL_URL =
  "https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task";

/**
 * BlazePose's 33 landmarks are positional. We only name the ones the
 * measurement maths consumes; the rest are ignored.
 * Note "left"/"right" are the SUBJECT's sides, so they appear mirrored in the
 * image — irrelevant for distances between points.
 */
const LANDMARK_INDICES: Record<string, number> = {
  nose: 0,
  leftShoulder: 11,
  rightShoulder: 12,
  leftElbow: 13,
  rightElbow: 14,
  leftWrist: 15,
  rightWrist: 16,
  leftHip: 23,
  rightHip: 24,
  leftKnee: 25,
  rightKnee: 26,
  leftAnkle: 27,
  rightAnkle: 28,
};

export const POSE_HTML = `<!doctype html>
<html>
<head><meta charset="utf-8" /><meta name="viewport" content="width=device-width,initial-scale=1" /></head>
<body>
<!--
  Classic script, deliberately BEFORE the module below.

  If the module script fails to fetch or parse — no network, CDN blocked, ESM
  unsupported — its own try/catch never runs, no message is ever sent, and the
  host waits on a gate that will never resolve. That failure was completely
  silent. These handlers run regardless and report it.
-->
<script>
  window.__poseSend = function (payload) {
    try {
      window.ReactNativeWebView.postMessage(JSON.stringify(payload));
    } catch (e) {}
  };

  window.__poseSend({ type: "log", message: "page loaded, fetching model" });

  // Capture phase catches resource failures (a <script> that 404s or times out).
  window.addEventListener(
    "error",
    function (event) {
      var detail = event && event.message ? event.message : "resource failed to load";
      var where = event && event.filename ? " @ " + event.filename : "";
      var target = event && event.target && event.target.src ? " src=" + event.target.src : "";
      window.__poseSend({ type: "error", message: "Page error: " + detail + where + target });
    },
    true
  );

  window.addEventListener("unhandledrejection", function (event) {
    window.__poseSend({
      type: "error",
      message: "Unhandled rejection: " + String(event && event.reason),
    });
  });
</script>
<script type="module">
const INDICES = ${JSON.stringify(LANDMARK_INDICES)};

const send = window.__poseSend;

let landmarker = null;

/**
 * Whether the landmarker is currently configured to emit segmentation masks.
 *
 * This is toggled per request rather than left on. Masks are only needed for
 * final measurement analysis; leaving them enabled means every alignment poll
 * (one every ~1.5s) also allocates a mask, which is how the heap ran out.
 */
let segmentationEnabled = false;

async function init() {
  try {
    send({ type: "log", message: "importing tasks-vision" });
    const { FilesetResolver, PoseLandmarker } = await import("${CDN}");
    send({ type: "log", message: "fetching wasm runtime (~11MB)" });
    const fileset = await FilesetResolver.forVisionTasks("${CDN}/wasm");
    send({ type: "log", message: "fetching pose model (~5MB)" });
    landmarker = await PoseLandmarker.createFromOptions(fileset, {
      baseOptions: { modelAssetPath: "${MODEL_URL}" },
      runningMode: "IMAGE",
      numPoses: 1,
      outputSegmentationMasks: false,
    });
    segmentationEnabled = false;
    send({ type: "log", message: "model loaded" });
    send({ type: "ready" });
  } catch (error) {
    send({ type: "error", message: "Pose model failed to load: " + String(error), fatal: true });
  }
}

/**
 * Hard ceiling on what reaches MediaPipe. Images are already downscaled on the
 * React Native side (prepareImage.ts); this is the backstop.
 */
const MAX_ANALYSIS_DIM = 1280;

/**
 * Returns a source no larger than MAX_ANALYSIS_DIM. Landmarks come back
 * normalised (0..1) and the silhouette is derived in the same space, so every
 * downstream measurement is a ratio — the absolute pixel size is irrelevant as
 * long as it is used consistently.
 */
function capSize(img) {
  const longest = Math.max(img.naturalWidth, img.naturalHeight);
  if (longest <= MAX_ANALYSIS_DIM) {
    return { source: img, width: img.naturalWidth, height: img.naturalHeight };
  }
  const ratio = MAX_ANALYSIS_DIM / longest;
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(img.naturalWidth * ratio);
  canvas.height = Math.round(img.naturalHeight * ratio);
  canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
  return { source: canvas, width: canvas.width, height: canvas.height };
}

function decode(dataUri) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("Image could not be decoded"));
    img.src = dataUri;
  });
}

/** How many scan lines to sample down the body. */
const SILHOUETTE_ROWS = 180;
/** Mask values above this count as "this pixel is the person". */
const MASK_THRESHOLD = 0.5;

/**
 * Releases every mask on a result. MUST run on all paths — masks hold heap and
 * GPU buffers that garbage collection does not reclaim promptly enough.
 */
function closeMasks(result) {
  if (!result || !result.segmentationMasks) return;
  for (const mask of result.segmentationMasks) {
    try { mask.close(); } catch (e) {}
  }
}

/**
 * Reduces a segmentation mask to left/right body edges on SILHOUETTE_ROWS scan
 * lines, rescaled into source-image pixels (the mask is the model's own size,
 * not the photo's). Rows where no person is found are omitted.
 * Does NOT close the mask — the caller owns that, so it happens on every path.
 */
function extractSilhouette(masks, imageWidth, imageHeight) {
  if (!masks || masks.length === 0) return null;
  const mask = masks[0];

  // MPMask exposes several readers depending on how it was produced; try the
  // cheap integer one first and fall back to float.
  let data = null;
  let scale = 1;
  try {
    data = mask.getAsUint8Array();
    scale = 255;
  } catch (e) {
    try {
      data = mask.getAsFloat32Array();
      scale = 1;
    } catch (e2) {
      return null;
    }
  }
  if (!data) return null;

  const mw = mask.width;
  const mh = mask.height;
  if (!mw || !mh) return null;

  const xScale = imageWidth / mw;
  const yScale = imageHeight / mh;
  const rows = [];

  for (let i = 0; i < SILHOUETTE_ROWS; i++) {
    const my = Math.min(mh - 1, Math.floor((i / (SILHOUETTE_ROWS - 1)) * (mh - 1)));
    const base = my * mw;
    let xMin = -1;
    let xMax = -1;
    for (let mx = 0; mx < mw; mx++) {
      if (data[base + mx] / scale > MASK_THRESHOLD) {
        if (xMin < 0) xMin = mx;
        xMax = mx;
      }
    }
    if (xMin >= 0) {
      rows.push({ y: my * yScale, xMin: xMin * xScale, xMax: xMax * xScale });
    }
  }

  return rows.length > 0 ? rows : null;
}

/**
 * Detection queue.
 *
 * A PoseLandmarker is not re-entrant: two overlapping detect() calls on the same
 * instance can stall or corrupt its graph. An in-flight alignment sample can
 * still be running when the analysis request arrives, so requests are chained
 * rather than issued concurrently.
 */
let detectQueue = Promise.resolve();

window.__detectPose = function (requestId, dataUri, wantSilhouette) {
  detectQueue = detectQueue.then(function () {
    return runDetect(requestId, dataUri, wantSilhouette);
  }).catch(function () {});
  return detectQueue;
};

async function runDetect(requestId, dataUri, wantSilhouette) {
  let result = null;
  const startedAt = Date.now();
  try {
    if (!landmarker) {
      send({ type: "error", requestId, message: "Pose model is not ready yet." });
      return;
    }

    // Only pay for masks on the requests that actually consume them.
    if (wantSilhouette !== segmentationEnabled) {
      await landmarker.setOptions({ outputSegmentationMasks: !!wantSilhouette });
      segmentationEnabled = !!wantSilhouette;
    }

    const img = await decode(dataUri);
    const { source, width, height } = capSize(img);
    const detectStart = Date.now();
    result = landmarker.detect(source);
    send({
      type: "log",
      message: "detect(" + width + "x" + height + ", masks=" + (wantSilhouette ? "on" : "off") + ") took " + (Date.now() - detectStart) + "ms",
    });

    const poses = result && result.landmarks ? result.landmarks : [];
    if (poses.length === 0) {
      send({ type: "result", requestId, landmarks: null, silhouette: null, imageWidth: width, imageHeight: height });
      return;
    }

    // MediaPipe returns coordinates normalised to 0..1; scale into pixels.
    const pose = poses[0];
    const landmarks = {};
    for (const name of Object.keys(INDICES)) {
      const point = pose[INDICES[name]];
      if (!point) continue;
      landmarks[name] = {
        x: point.x * width,
        y: point.y * height,
        visibility: typeof point.visibility === "number" ? point.visibility : 1,
      };
    }

    const silhouette = wantSilhouette
      ? extractSilhouette(result.segmentationMasks, width, height)
      : null;

    send({
      type: "result",
      requestId,
      landmarks,
      silhouette,
      imageWidth: width,
      imageHeight: height,
    });
  } catch (error) {
    // An Emscripten abort means the WASM heap gave out. The module is dead and
    // cannot be revived in-page, so flag it fatal and let the host reload us.
    const raw = String(error);
    const aborted = raw.indexOf("Aborted") >= 0 || raw.indexOf("out of memory") >= 0;
    send({
      type: "error",
      requestId,
      fatal: aborted,
      message: aborted
        ? "The pose model ran out of memory. Reloading it — try the photo again in a moment."
        : raw,
    });
  } finally {
    // Runs on success, early return and error alike.
    closeMasks(result);
    send({ type: "log", message: "request " + requestId + " total " + (Date.now() - startedAt) + "ms" });
  }
}

init();
</script>
</body>
</html>`;
