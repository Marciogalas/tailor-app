import type { MeasurementValues } from "../types/measurement";
import {
  MIN_LANDMARK_CONFIDENCE,
  type Landmark,
  type LandmarkName,
  type PoseDetectionResult,
  type PoseLandmarks,
  type SilhouetteRow,
} from "./poseDetection";

/**
 * Converts pose landmarks and body silhouettes into body measurements (cm).
 *
 * Pure functions, no native dependencies — this is the part of the pipeline
 * that can be reasoned about and tested without a device.
 *
 * ACCURACY: every value here is an ESTIMATE. With a front photo only, torso
 * circumferences rest on an assumed body depth and can be several centimetres
 * out. With a front + side pair, depth is actually measured and circumference
 * gets substantially better — but a torso cross-section still isn't a true
 * ellipse, so it remains an estimate. Manual entry is the ground truth.
 */

/**
 * Nose sits at roughly 0.92 of stature above the floor and the lateral ankle at
 * roughly 0.039, so a nose-to-ankle span is about 0.881 of true height. A
 * population average: unusual proportions scale everything slightly wrong,
 * because this one factor calibrates every other measurement.
 */
const NOSE_TO_ANKLE_FRACTION = 0.881;

/**
 * Fallback torso depth as a fraction of width, used ONLY when no side photo
 * exists. This is a guess, and it is the dominant error source in single-photo
 * mode — which is the entire reason the side photo was added.
 */
const ASSUMED_DEPTH_RATIO = 0.72;

/**
 * Heights at which torso cross-sections are measured, expressed as a fraction
 * of the way from the hip landmark up to the shoulder landmark (0 = hip line,
 * 1 = shoulder line).
 *
 * These are tunable anthropometric approximations, not landmarks:
 *  - Chest is measured near armpit level, just below the shoulder joints.
 *  - Natural waist is the narrowest point, roughly midway but nearer the hip.
 *  - Hip girth is measured at the widest point of the seat, BELOW the hip
 *    landmark, hence the negative value.
 */
export const CHEST_HEIGHT_RATIO = 0.82;
export const WAIST_HEIGHT_RATIO = 0.42;
export const HIP_HEIGHT_RATIO = -0.08;

/** Shoulder span below this fraction of body height means the torso is turned. */
const MIN_SHOULDER_TO_HEIGHT_RATIO = 0.13;
/** The body must fill at least this fraction of the frame height. */
const MIN_BODY_FRAME_FRACTION = 0.4;

const REQUIRED: LandmarkName[] = [
  "nose",
  "leftShoulder",
  "rightShoulder",
  "leftHip",
  "rightHip",
  "leftAnkle",
  "rightAnkle",
];

export interface ComputedMeasurements {
  ok: true;
  values: MeasurementValues;
  /** Human-readable caveats to surface alongside the numbers. */
  warnings: string[];
  /** Mean visibility of the landmarks used, 0..1. */
  confidence: number;
  /** True when depth came from a real side photo rather than an assumption. */
  depthMeasured: boolean;
}

export interface ComputationFailure {
  ok: false;
  /** User-facing, actionable. Shown directly in the app. */
  reason: string;
}

export function distance(a: Landmark, b: Landmark): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

export function midpoint(a: Landmark, b: Landmark): Landmark {
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, visibility: Math.min(a.visibility, b.visibility) };
}

export function visible(landmarks: PoseLandmarks, name: LandmarkName): Landmark | null {
  const landmark = landmarks[name];
  if (!landmark || landmark.visibility < MIN_LANDMARK_CONFIDENCE) return null;
  return landmark;
}

export function round(value: number): number {
  return Math.round(value * 10) / 10;
}

/**
 * Ramanujan's approximation for the perimeter of an ellipse with semi-axes
 * a and b:
 *
 *   P ≈ π * [ 3(a+b) − sqrt((3a+b)(a+3b)) ]
 *
 * Exact ellipse perimeter has no closed form (it needs an elliptic integral);
 * this approximation is accurate to far better than a millimetre at body
 * proportions, so it is not a meaningful error source.
 *
 * The REAL approximation is upstream: a human torso cross-section is not an
 * ellipse. It is flatter at the back and asymmetric front-to-back, so this
 * tends to run slightly small on the chest and slightly large on the waist.
 */
export function ellipsePerimeter(a: number, b: number): number {
  return Math.PI * (3 * (a + b) - Math.sqrt((3 * a + b) * (a + 3 * b)));
}

/**
 * Body extent on the scan line nearest `y`, linearly interpolated between the
 * two bracketing rows. In a front photo this is width; in a side photo, depth.
 */
export function extentAtY(silhouette: SilhouetteRow[] | undefined, y: number): number | null {
  if (!silhouette || silhouette.length === 0) return null;

  let below: SilhouetteRow | null = null;
  let above: SilhouetteRow | null = null;
  for (const row of silhouette) {
    if (row.y <= y && (!below || row.y > below.y)) below = row;
    if (row.y >= y && (!above || row.y < above.y)) above = row;
  }

  if (below && above && above.y !== below.y) {
    const t = (y - below.y) / (above.y - below.y);
    const lo = below.xMax - below.xMin;
    const hi = above.xMax - above.xMin;
    return lo + (hi - lo) * t;
  }
  const single = below ?? above;
  return single ? single.xMax - single.xMin : null;
}

/** Interpolates a y between the hip line and the shoulder line. */
export function torsoY(hipY: number, shoulderY: number, ratio: number): number {
  return hipY + (shoulderY - hipY) * ratio;
}

export interface Calibrated {
  cmPerPixel: number;
  hipY: number;
  shoulderY: number;
}

/**
 * Derives the pixel->cm scale for one photo from the person's known height.
 *
 * Deliberately recomputed per photo: the subject's distance from the camera
 * will differ slightly between the front and side shots, so reusing the front
 * photo's scale on the side photo would bake that difference into the depths.
 */
export function calibrate(result: PoseDetectionResult, heightCm: number): Calibrated | ComputationFailure {
  const { landmarks, imageHeight } = result;

  const missing = REQUIRED.filter((name) => !visible(landmarks, name));
  if (missing.length > 0) {
    return {
      ok: false,
      reason:
        "Couldn't see the whole body clearly. Stand so your head and both feet " +
        "are inside the frame, with even lighting, then retake.",
    };
  }

  const nose = visible(landmarks, "nose")!;
  const leftAnkle = visible(landmarks, "leftAnkle")!;
  const rightAnkle = visible(landmarks, "rightAnkle")!;
  const leftShoulder = visible(landmarks, "leftShoulder")!;
  const rightShoulder = visible(landmarks, "rightShoulder")!;
  const leftHip = visible(landmarks, "leftHip")!;
  const rightHip = visible(landmarks, "rightHip")!;

  const ankleMid = midpoint(leftAnkle, rightAnkle);
  const bodyPixelSpan = Math.abs(ankleMid.y - nose.y);
  if (bodyPixelSpan <= 0) {
    return { ok: false, reason: "The pose came back malformed. Please retake the photo." };
  }
  if (imageHeight > 0 && bodyPixelSpan / imageHeight < MIN_BODY_FRAME_FRACTION) {
    return {
      ok: false,
      reason: "You're too small in the frame to measure accurately. Move closer and retake.",
    };
  }

  return {
    cmPerPixel: (heightCm * NOSE_TO_ANKLE_FRACTION) / bodyPixelSpan,
    hipY: midpoint(leftHip, rightHip).y,
    shoulderY: midpoint(leftShoulder, rightShoulder).y,
  };
}

/**
 * Computes measurements from a front photo, optionally refined by a side photo.
 *
 * Widths come from the front silhouette, depths from the side silhouette, and
 * the two combine into a circumference. Without a side photo, depth falls back
 * to ASSUMED_DEPTH_RATIO and the results are flagged accordingly.
 */
export function computeMeasurements(
  front: PoseDetectionResult,
  heightCm: number,
  side?: PoseDetectionResult | null
): ComputedMeasurements | ComputationFailure {
  if (!Number.isFinite(heightCm) || heightCm <= 0) {
    return { ok: false, reason: "No height on file, so the photos can't be scaled to real units." };
  }

  const frontCal = calibrate(front, heightCm);
  if ("ok" in frontCal && frontCal.ok === false) return frontCal;
  const fc = frontCal as Calibrated;

  const landmarks = front.landmarks;
  const leftShoulder = visible(landmarks, "leftShoulder")!;
  const rightShoulder = visible(landmarks, "rightShoulder")!;
  const leftHip = visible(landmarks, "leftHip")!;
  const rightHip = visible(landmarks, "rightHip")!;
  const leftAnkle = visible(landmarks, "leftAnkle")!;
  const rightAnkle = visible(landmarks, "rightAnkle")!;
  const nose = visible(landmarks, "nose")!;

  const shoulderPixels = distance(leftShoulder, rightShoulder);
  const bodyPixelSpan = Math.abs(midpoint(leftAnkle, rightAnkle).y - nose.y);
  if (shoulderPixels / bodyPixelSpan < MIN_SHOULDER_TO_HEIGHT_RATIO) {
    return {
      ok: false,
      reason: "The front photo looks turned sideways. Face the camera straight on and retake it.",
    };
  }

  const toCm = (pixels: number) => pixels * fc.cmPerPixel;

  const warnings: string[] = [];
  const values: MeasurementValues = {};

  // --- Shoulder, sleeve, length: genuine joint-to-joint distances -------

  values.shoulderCm = round(toCm(shoulderPixels));

  const leftElbow = visible(landmarks, "leftElbow");
  const leftWrist = visible(landmarks, "leftWrist");
  const rightElbow = visible(landmarks, "rightElbow");
  const rightWrist = visible(landmarks, "rightWrist");
  if (leftElbow && leftWrist) {
    values.sleeveLengthCm = round(
      toCm(distance(leftShoulder, leftElbow) + distance(leftElbow, leftWrist))
    );
  } else if (rightElbow && rightWrist) {
    values.sleeveLengthCm = round(
      toCm(distance(rightShoulder, rightElbow) + distance(rightElbow, rightWrist))
    );
  } else {
    warnings.push("Sleeve length skipped — an arm wasn't fully visible.");
  }

  values.garmentLengthCm = round(
    toCm(Math.abs(midpoint(leftAnkle, rightAnkle).y - midpoint(leftShoulder, rightShoulder).y))
  );

  // --- Torso circumferences ---------------------------------------------

  let sideCal: Calibrated | null = null;
  if (side) {
    const result = calibrate(side, heightCm);
    if ("ok" in result && result.ok === false) {
      warnings.push(`Side photo unusable (${result.reason}) — depth was assumed instead.`);
    } else {
      sideCal = result as Calibrated;
    }
  }

  const depthMeasured = Boolean(sideCal && side?.silhouette);

  /** Width, depth and circumference for one cross-section, all in cm. */
  function crossSection(ratio: number): { width: number; depth: number; circumference: number } | null {
    const frontY = torsoY(fc.hipY, fc.shoulderY, ratio);
    const widthPixels = extentAtY(front.silhouette, frontY);
    if (widthPixels === null) return null;
    const width = toCm(widthPixels);

    let depth: number;
    if (sideCal && side?.silhouette) {
      // The same anatomical height, located using the SIDE photo's own hip and
      // shoulder lines and its own scale — the subject's distance from the
      // camera differs between shots.
      const sideY = torsoY(sideCal.hipY, sideCal.shoulderY, ratio);
      const depthPixels = extentAtY(side.silhouette, sideY);
      depth = depthPixels === null ? width * ASSUMED_DEPTH_RATIO : depthPixels * sideCal.cmPerPixel;
    } else {
      depth = width * ASSUMED_DEPTH_RATIO;
    }

    return { width, depth, circumference: ellipsePerimeter(width / 2, depth / 2) };
  }

  const chest = crossSection(CHEST_HEIGHT_RATIO);
  const waist = crossSection(WAIST_HEIGHT_RATIO);
  const hip = crossSection(HIP_HEIGHT_RATIO);

  if (chest) {
    values.chestWidthCm = round(chest.width);
    values.chestDepthCm = round(chest.depth);
    values.chestCm = round(chest.circumference);
  }
  if (waist) {
    values.waistWidthCm = round(waist.width);
    values.waistDepthCm = round(waist.depth);
    values.waistCm = round(waist.circumference);
  }
  if (hip) {
    values.hipWidthCm = round(hip.width);
    values.hipDepthCm = round(hip.depth);
    values.hipCm = round(hip.circumference);
  }

  if (!chest && !waist && !hip) {
    // No silhouette at all: fall back to the shoulder-width proxy so the record
    // still carries something, but say plainly that it's the weak version.
    const width = toCm(shoulderPixels);
    values.chestWidthCm = round(width);
    values.chestCm = round(ellipsePerimeter(width / 2, (width * ASSUMED_DEPTH_RATIO) / 2));
    warnings.push(
      "Body outline unavailable, so chest was estimated from shoulder width with an assumed depth."
    );
  }

  if (!depthMeasured) {
    warnings.push(
      "No usable side photo, so body depth was assumed rather than measured. Chest, waist and " +
        "hip circumferences are rough — take a side photo for better accuracy."
    );
  } else {
    warnings.push(
      "Waist height is estimated as a proportion between hip and shoulder, not a detected landmark."
    );
  }

  warnings.push("Neck can't be measured from photos. Enter it manually if your tailor needs it.");

  const used = [nose, leftShoulder, rightShoulder, leftHip, rightHip, leftAnkle, rightAnkle];
  const confidence = used.reduce((sum, l) => sum + l.visibility, 0) / used.length;

  return { ok: true, values, warnings, confidence, depthMeasured };
}
