import type { MeasurementValues } from "../../types/measurement";
import {
  MIN_LANDMARK_CONFIDENCE,
  type PoseDetectionResult,
  type PoseLandmarks,
} from "../poseDetection";
import {
  CHEST_HEIGHT_RATIO,
  HIP_HEIGHT_RATIO,
  WAIST_HEIGHT_RATIO,
  calibrate,
  distance,
  ellipsePerimeter,
  extentAtY,
  midpoint,
  round,
  torsoY,
  visible,
  type Calibrated,
  type ComputationFailure,
  type ComputedMeasurements,
} from "../bodyMeasurements";

/**
 * Fuses many angles of one person into a single set of measurements.
 *
 * WHY THIS SHOULD BEAT THE TWO-PHOTO FLOW
 *
 * The front+side flow measures a torso's width once and its depth once, then
 * assumes the cross-section is an ellipse whose axes happen to line up with the
 * camera. Two numbers, two assumptions, no way to check either.
 *
 * A turn scan measures the same cross-section from many directions, and that
 * turns out to be a well-posed fitting problem rather than a guess. For an
 * ellipse with semi-axes a and b, rotated by theta, the projected SEMI-WIDTH
 * seen from viewing angle phi is:
 *
 *     h(phi)^2 = a^2 cos^2(phi - theta) + b^2 sin^2(phi - theta)
 *
 * Expanding the double angle makes it linear in three unknowns:
 *
 *     h(phi)^2 = A + B cos(2 phi) + C sin(2 phi)
 *
 * where A = (a^2 + b^2)/2, B = (a^2 - b^2)/2 cos(2 theta),
 *       C = (a^2 - b^2)/2 sin(2 theta).
 *
 * So an ordinary least-squares fit over all samples recovers A, B, C, and then
 *
 *     a^2 = A + sqrt(B^2 + C^2),   b^2 = A - sqrt(B^2 + C^2),
 *     theta = atan2(C, B) / 2.
 *
 * The gains over front+side, in honest order of size:
 *
 *  1. NOISE AVERAGING — the real win. Every sample contributes to a
 *     least-squares fit, so silhouette and landmark noise averages down instead
 *     of landing entirely on one of only two numbers. With two views, one bad
 *     edge detection goes straight into the answer with nothing to contradict it.
 *
 *  2. THE RESIDUAL IS A QUALITY SIGNAL — the unique win. A torso is not truly
 *     elliptical, and with many views we can measure how badly it departs from
 *     the model. Front+side can NEVER detect this: two measurements determine
 *     an ellipse exactly, so the fit is always perfect and always uninformative.
 *     This is what lets a turn scan tell the customer its own result is poor.
 *
 *  3. AXIS ORIENTATION — real, but small, and it was overestimated when this was
 *     first written. `theta` is recovered rather than assumed, so a person stood
 *     off-axis is handled correctly. But the error this avoids is bounded and
 *     minor, because for any ellipse
 *
 *         h(phi)^2 + h(phi + 90)^2 = a^2 + b^2   (exactly, for every phi)
 *
 *     so two perpendicular views always recover a^2 + b^2 no matter how the body
 *     is turned. Only the split between a and b is distorted, and the perimeter
 *     is weakly sensitive to that. Measured against this module's own maths: a
 *     20-degree misalignment costs front+side 0.42cm on an 89cm chest (0.5%),
 *     and even the worst case at 45 degrees costs only 0.98cm (1.1%). Worth
 *     having, not worth claiming as a headline.
 *
 * WHAT IT DOES NOT FIX: a cross-section still is not an ellipse. Fitting more
 * data to the wrong model buys precision, not correctness — the systematic error
 * from the elliptical assumption is unchanged and is larger than anything above.
 * Girths remain estimates and the disclaimer stays.
 */

/** Minimum usable samples after quality filtering. Below this, give up. */
export const MIN_GOOD_SAMPLES = 8;

/**
 * The circle is split into this many bins for coverage checking.
 *
 * Count alone is not enough: twenty samples clustered in one quadrant fit an
 * ellipse far worse than eight spread evenly, because B and C are only
 * identifiable when the samples actually span a range of 2*phi.
 */
export const COVERAGE_BINS = 12;

/** How many of those bins must contain at least one good sample. */
export const MIN_COVERED_BINS = 7;

/**
 * Mean landmark confidence below which a sample is discarded as motion blur.
 *
 * Deliberately stricter than MIN_LANDMARK_CONFIDENCE. A person mid-turn is the
 * worst case for a pose model, and a blurred frame does not fail loudly — it
 * returns plausible landmarks in slightly wrong places, which is exactly the
 * kind of error that survives averaging.
 */
export const MIN_SAMPLE_CONFIDENCE = 0.6;

/** Normalised residual above which the ellipse fit is reported as poor. */
const POOR_FIT_RESIDUAL = 0.12;

export interface TurnScanSample {
  /** Facing angle for this sample in degrees, from rotationTracking. */
  facingDeg: number;
  detection: PoseDetectionResult;
}

/** Mean confidence over the landmarks that matter, using the better of each pair. */
function sampleConfidence(landmarks: PoseLandmarks): number {
  const pair = (a: keyof PoseLandmarks, b: keyof PoseLandmarks) =>
    Math.max(landmarks[a]?.visibility ?? 0, landmarks[b]?.visibility ?? 0);
  return (
    ((landmarks.nose?.visibility ?? 0) +
      pair("leftShoulder", "rightShoulder") +
      pair("leftHip", "rightHip") +
      pair("leftAnkle", "rightAnkle")) /
    4
  );
}

interface Fitted {
  /** Semi-axes in cm, a >= b. */
  a: number;
  b: number;
  /** Orientation of the major axis relative to the camera at phi = 0. */
  thetaDeg: number;
  /** RMS residual normalised by mean h^2. Lower is a better elliptical fit. */
  residual: number;
  samples: number;
}

/**
 * Least-squares fit of h(phi)^2 = A + B cos 2phi + C sin 2phi.
 *
 * Solved via the 3x3 normal equations. With COVERAGE_BINS worth of spread the
 * system is well conditioned; the determinant check catches the degenerate case
 * where samples are too clustered for B and C to be separable.
 */
function fitEllipse(points: { phiDeg: number; semiWidth: number }[]): Fitted | null {
  if (points.length < 3) return null;

  let s11 = 0, s12 = 0, s13 = 0, s22 = 0, s23 = 0, s33 = 0;
  let t1 = 0, t2 = 0, t3 = 0;
  let n = 0;

  for (const { phiDeg, semiWidth } of points) {
    const two = (2 * phiDeg * Math.PI) / 180;
    const x1 = 1;
    const x2 = Math.cos(two);
    const x3 = Math.sin(two);
    const y = semiWidth * semiWidth;
    s11 += x1 * x1; s12 += x1 * x2; s13 += x1 * x3;
    s22 += x2 * x2; s23 += x2 * x3; s33 += x3 * x3;
    t1 += x1 * y;  t2 += x2 * y;  t3 += x3 * y;
    n++;
  }

  // Cramer's rule on the symmetric 3x3 normal matrix.
  const det =
    s11 * (s22 * s33 - s23 * s23) -
    s12 * (s12 * s33 - s23 * s13) +
    s13 * (s12 * s23 - s22 * s13);
  if (!Number.isFinite(det) || Math.abs(det) < 1e-9) return null;

  const detA =
    t1 * (s22 * s33 - s23 * s23) - s12 * (t2 * s33 - s23 * t3) + s13 * (t2 * s23 - s22 * t3);
  const detB =
    s11 * (t2 * s33 - t3 * s23) - t1 * (s12 * s33 - s23 * s13) + s13 * (s12 * t3 - t2 * s13);
  const detC =
    s11 * (s22 * t3 - s23 * t2) - s12 * (s12 * t3 - t2 * s13) + t1 * (s12 * s23 - s22 * s13);

  const A = detA / det;
  const B = detB / det;
  const C = detC / det;

  const spread = Math.hypot(B, C);
  const aSq = A + spread;
  const bSq = A - spread;
  // A negative minor axis means the data cannot be an ellipse at all — badly
  // tracked angles, or a subject who moved towards the camera mid-turn.
  if (!(aSq > 0) || !(bSq > 0)) return null;

  let sumSq = 0;
  let meanY = 0;
  for (const { phiDeg, semiWidth } of points) {
    const two = (2 * phiDeg * Math.PI) / 180;
    const predicted = A + B * Math.cos(two) + C * Math.sin(two);
    const actual = semiWidth * semiWidth;
    sumSq += (predicted - actual) ** 2;
    meanY += actual;
  }
  meanY /= n;
  const residual = meanY > 0 ? Math.sqrt(sumSq / n) / meanY : Infinity;

  return {
    a: Math.sqrt(aSq),
    b: Math.sqrt(bSq),
    thetaDeg: (Math.atan2(C, B) * 180) / Math.PI / 2,
    residual,
    samples: n,
  };
}

/** Median, used instead of the mean wherever one bad sample could dominate. */
function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((x, y) => x - y);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** High percentile, for quantities whose true value is their maximum over angle. */
function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((x, y) => x - y);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.round(p * (sorted.length - 1))));
  return sorted[index];
}

export interface FusedResult extends ComputedMeasurements {
  /** Per-section ellipse diagnostics, surfaced so a poor fit can be reported. */
  fits: { section: string; residual: number; samples: number }[];
}

export function fuseTurnScan(
  samples: TurnScanSample[],
  heightCm: number
): FusedResult | ComputationFailure {
  if (!Number.isFinite(heightCm) || heightCm <= 0) {
    return { ok: false, reason: "No height on file, so the scan can't be scaled to real units." };
  }

  // --- Quality filtering -------------------------------------------------
  // Motion blur is the expected failure mode here, and it is quiet: a blurred
  // frame yields confident-looking landmarks in slightly wrong places.

  const good = samples.filter(
    (sample) => sampleConfidence(sample.detection.landmarks) >= MIN_SAMPLE_CONFIDENCE
  );

  if (good.length < MIN_GOOD_SAMPLES) {
    return {
      ok: false,
      reason:
        `Scan incomplete — only ${good.length} of ${samples.length} views were sharp ` +
        "enough to use. Try turning more slowly, in better lighting.",
    };
  }

  const bins = new Set(
    good.map((sample) => Math.floor((((sample.facingDeg % 360) + 360) % 360) / (360 / COVERAGE_BINS)))
  );
  if (bins.size < MIN_COVERED_BINS) {
    return {
      ok: false,
      reason:
        `Scan incomplete — usable views covered only ${bins.size} of ${COVERAGE_BINS} ` +
        "directions around you. Turn all the way around, slowly and evenly, then try again.",
    };
  }

  // --- Per-sample calibration -------------------------------------------
  // Recomputed per sample exactly as the photo flow does per photo: someone
  // turning on the spot drifts towards and away from the camera, and reusing
  // one scale factor would bake that drift into every width.

  const calibrated: { sample: TurnScanSample; cal: Calibrated }[] = [];
  for (const sample of good) {
    const result = calibrate(sample.detection, heightCm);
    if ("ok" in result && result.ok === false) continue;
    calibrated.push({ sample, cal: result as Calibrated });
  }

  if (calibrated.length < MIN_GOOD_SAMPLES) {
    return {
      ok: false,
      reason:
        "Scan incomplete — your whole body wasn't in frame for enough of the turn. " +
        "Move further from the camera and try again.",
    };
  }

  const warnings: string[] = [];
  const values: MeasurementValues = {};
  const fits: FusedResult["fits"] = [];

  // --- Torso girths by ellipse fit over all angles -----------------------

  function fitSection(name: string, ratio: number): Fitted | null {
    const points: { phiDeg: number; semiWidth: number }[] = [];
    for (const { sample, cal } of calibrated) {
      const y = torsoY(cal.hipY, cal.shoulderY, ratio);
      const widthPixels = extentAtY(sample.detection.silhouette, y);
      if (widthPixels === null) continue;
      // Half the projected width: the fit is expressed in semi-axes.
      points.push({ phiDeg: sample.facingDeg, semiWidth: (widthPixels * cal.cmPerPixel) / 2 });
    }
    const fitted = fitEllipse(points);
    if (fitted) fits.push({ section: name, residual: fitted.residual, samples: fitted.samples });
    return fitted;
  }

  const chest = fitSection("chest", CHEST_HEIGHT_RATIO);
  const waist = fitSection("waist", WAIST_HEIGHT_RATIO);
  const hip = fitSection("hip", HIP_HEIGHT_RATIO);

  const assign = (fitted: Fitted | null, keys: { w: string; d: string; c: string }) => {
    if (!fitted) return;
    // The major axis is the body's width and the minor its depth for any normal
    // torso; theta says how far that axis sat off the camera, which front+side
    // has to assume is zero.
    values[keys.w] = round(fitted.a * 2);
    values[keys.d] = round(fitted.b * 2);
    values[keys.c] = round(ellipsePerimeter(fitted.a, fitted.b));
  };

  assign(chest, { w: "chestWidthCm", d: "chestDepthCm", c: "chestCm" });
  assign(waist, { w: "waistWidthCm", d: "waistDepthCm", c: "waistCm" });
  assign(hip, { w: "hipWidthCm", d: "hipDepthCm", c: "hipCm" });

  if (!chest && !waist && !hip) {
    return {
      ok: false,
      reason:
        "Scan incomplete — no usable body outline was recovered from the turn. " +
        "Stand against a plainer background with even lighting and try again.",
    };
  }

  // --- Linear measurements ----------------------------------------------
  // These are true joint-to-joint distances, so their real value is their
  // MAXIMUM over the turn: any angle other than head-on foreshortens them.
  // A high percentile rather than the outright max, so one bad sample cannot
  // set the answer on its own.

  const shoulders: number[] = [];
  const sleeves: number[] = [];
  const lengths: number[] = [];

  for (const { sample, cal } of calibrated) {
    const marks = sample.detection.landmarks;
    const leftShoulder = visible(marks, "leftShoulder");
    const rightShoulder = visible(marks, "rightShoulder");
    if (leftShoulder && rightShoulder) {
      shoulders.push(distance(leftShoulder, rightShoulder) * cal.cmPerPixel);
    }

    const leftElbow = visible(marks, "leftElbow");
    const leftWrist = visible(marks, "leftWrist");
    if (leftShoulder && leftElbow && leftWrist) {
      sleeves.push(
        (distance(leftShoulder, leftElbow) + distance(leftElbow, leftWrist)) * cal.cmPerPixel
      );
    }

    const leftAnkle = visible(marks, "leftAnkle");
    const rightAnkle = visible(marks, "rightAnkle");
    if (leftShoulder && rightShoulder && leftAnkle && rightAnkle) {
      lengths.push(
        Math.abs(midpoint(leftAnkle, rightAnkle).y - midpoint(leftShoulder, rightShoulder).y) *
          cal.cmPerPixel
      );
    }
  }

  const shoulderCm = percentile(shoulders, 0.9);
  if (shoulderCm !== null) values.shoulderCm = round(shoulderCm);
  else warnings.push("Shoulder width skipped — shoulders were never clearly visible.");

  const sleeveCm = percentile(sleeves, 0.9);
  if (sleeveCm !== null) values.sleeveLengthCm = round(sleeveCm);
  else warnings.push("Sleeve length skipped — an arm was never fully visible.");

  // Vertical, so it is barely foreshortened by rotation: the median is the
  // steadier estimator here, where the girths and spans want extremes.
  const lengthCm = median(lengths);
  if (lengthCm !== null) values.garmentLengthCm = round(lengthCm);

  // --- Honest confidence -------------------------------------------------
  // More data is not automatically more accurate, and the residual is the one
  // piece of evidence that can say which way it went.

  const worstResidual = fits.length > 0 ? Math.max(...fits.map((f) => f.residual)) : Infinity;
  const coverage = bins.size / COVERAGE_BINS;

  let confidence: number;
  if (worstResidual <= POOR_FIT_RESIDUAL) {
    confidence = Math.min(0.75, 0.45 + coverage * 0.3);
    warnings.push(
      `Fused from ${calibrated.length} views around ${bins.size}/${COVERAGE_BINS} of a full turn. ` +
        "Cross-sections fitted the elliptical model closely, so chest, waist and hip " +
        "should be better than the two-photo estimate, which assumes depth from a single side view."
    );
  } else {
    // Deliberately NOT dressed up as an improvement. A poor fit means the body
    // did not behave like an ellipse from these angles — either genuine shape,
    // or mis-tracked rotation. Either way, do not claim more than front+side.
    confidence = 0.4;
    warnings.push(
      `Fused from ${calibrated.length} views, but the cross-sections fitted the elliptical ` +
        `model poorly (residual ${worstResidual.toFixed(2)}). That can mean the rotation was ` +
        "mis-tracked or your shape simply isn't elliptical — either way these girths are no " +
        "more reliable than the two-photo estimate. Verify with a tape measure."
    );
  }

  if (samples.length - good.length > 0) {
    warnings.push(`${samples.length - good.length} blurred or unclear views were discarded.`);
  }

  // Depth is genuinely measured here, from the minor axis of the fit, rather
  // than assumed from a ratio as it is in single-photo mode.
  return { ok: true, values, confidence, warnings, fits, depthMeasured: true };
}
