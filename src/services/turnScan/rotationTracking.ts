import { MIN_LANDMARK_CONFIDENCE, type PoseDetectionResult } from "../poseDetection";

/**
 * Estimates how far a person has rotated, from pose landmarks alone.
 *
 * EXPERIMENTAL, and the weakest link in the turn-scan pipeline. Read the
 * limitations below before trusting anything this produces.
 *
 * The signal is the apparent shoulder span. A shoulder line of true width S,
 * viewed from an angle phi off head-on, projects to S*|cos phi|: widest facing
 * the camera, collapsing to nearly nothing in profile, widest again from behind.
 * So |cos phi| is directly measurable, which gives |phi| within a quadrant.
 *
 * WHAT THIS CANNOT DO from a single frame:
 *  - Distinguish facing-toward from facing-away (both are maximal span).
 *  - Distinguish +45 from -45 (both are the same span).
 * Our Landmark carries x, y and visibility only — no z — so there is no depth
 * cue to break the tie, and the two ambiguities are genuine.
 *
 * They are resolved instead by CONTINUITY across the sequence: the scan starts
 * from a known front-facing pose (the alignment gate guarantees it), the person
 * is asked to turn one way, and each new sample is matched to whichever
 * candidate angle is nearest the previous one. That works while sampling keeps
 * up with the turn, and fails if they turn far between two samples — see
 * MAX_STEP_DEG. It is a proxy, not a measurement.
 */

/**
 * Largest believable rotation between consecutive samples.
 *
 * Continuity is the only thing resolving the front/back and left/right
 * ambiguities, and it holds only while the person turns less than a quadrant
 * between samples. Beyond that the nearest candidate is no longer necessarily
 * the right one, so the step is flagged rather than silently accepted.
 */
export const MAX_STEP_DEG = 70;

/** Below this the shoulder landmarks are too weak to derive an angle from. */
const MIN_SHOULDER_CONFIDENCE = 0.5;

/**
 * Allowance for small backward jitter before a step is treated as contradicting
 * the established turn direction. Landmark noise easily produces a degree or two
 * of apparent reversal in someone turning steadily.
 */
const DIRECTION_TOLERANCE_DEG = 5;

/**
 * Smallest shoulder span, as a fraction of the reference span, that still
 * yields a usable angle. Near true profile the span collapses towards zero and
 * acos() becomes violently sensitive to noise — a couple of pixels of landmark
 * jitter swings the estimate by tens of degrees.
 */
const MIN_USABLE_SPAN_FRACTION = 0.08;

export interface RotationState {
  /** Head-on shoulder span in pixels, measured at scan start. The reference. */
  referenceSpan: number;
  /** Unwrapped rotation since the scan began, in degrees. Grows past 360. */
  totalDeg: number;
  /** Direction the person is turning: +1 or -1, locked in after the first move. */
  direction: 1 | -1 | 0;
  /** Samples that could not be interpreted, for quality reporting. */
  rejected: number;
}

export interface RotationStep {
  state: RotationState;
  /** Absolute facing angle for this sample, 0 = head-on, in [0, 360). */
  facingDeg: number;
  /** False when this sample was unusable and totalDeg did not advance. */
  accepted: boolean;
  reason?: "low-confidence" | "near-profile" | "implausible-step";
}

/** Shoulder span in pixels, or null when the landmarks are not trustworthy. */
function shoulderSpan(detection: PoseDetectionResult): number | null {
  const left = detection.landmarks.leftShoulder;
  const right = detection.landmarks.rightShoulder;
  if (!left || !right) return null;
  if (left.visibility < MIN_SHOULDER_CONFIDENCE) return null;
  if (right.visibility < MIN_SHOULDER_CONFIDENCE) return null;
  return Math.hypot(left.x - right.x, left.y - right.y);
}

/**
 * Which way round the shoulders appear, which flips when the person turns past
 * profile. Combined with |cos phi| this separates the front hemisphere from the
 * back one — the ambiguity that pure span cannot resolve.
 *
 * Not reliable exactly at profile, where the two shoulders coincide; near there
 * the sample is rejected anyway.
 */
function shoulderOrder(detection: PoseDetectionResult): number {
  const left = detection.landmarks.leftShoulder;
  const right = detection.landmarks.rightShoulder;
  if (!left || !right) return 0;
  return Math.sign(left.x - right.x);
}

export function beginRotation(reference: PoseDetectionResult): RotationState | null {
  const span = shoulderSpan(reference);
  if (span === null || span <= 0) return null;
  return { referenceSpan: span, totalDeg: 0, direction: 0, rejected: 0 };
}

/** Smallest signed difference between two angles, in degrees. */
function angleDelta(from: number, to: number): number {
  return ((((to - from) % 360) + 540) % 360) - 180;
}

/**
 * Folds one new detection into the running rotation estimate.
 *
 * Pure: takes the previous state and returns the next one, so the whole
 * sequence can be replayed and tested without a camera.
 */
export function advanceRotation(
  state: RotationState,
  detection: PoseDetectionResult
): RotationStep {
  const span = shoulderSpan(detection);
  if (span === null) {
    return {
      state: { ...state, rejected: state.rejected + 1 },
      facingDeg: normalise(state.totalDeg),
      accepted: false,
      reason: "low-confidence",
    };
  }

  const ratio = span / state.referenceSpan;
  if (ratio < MIN_USABLE_SPAN_FRACTION) {
    // Near profile: acos is too sensitive here to be worth trusting.
    return {
      state: { ...state, rejected: state.rejected + 1 },
      facingDeg: normalise(state.totalDeg),
      accepted: false,
      reason: "near-profile",
    };
  }

  // |cos phi| from the projected span, clamped because the reference span is
  // itself a noisy measurement and ratios slightly above 1 do occur.
  const magnitude = (Math.acos(Math.min(1, Math.max(0, ratio))) * 180) / Math.PI;

  // Four candidates share this |cos phi|; the shoulder order rules out half of
  // them, and continuity picks between the two that remain.
  const facingFront = shoulderOrder(detection) >= 0;
  const candidates = facingFront
    ? [magnitude, -magnitude]
    : [180 - magnitude, 180 + magnitude];

  const previous = normalise(state.totalDeg);
  const scored = candidates.map((candidate) => ({
    candidate,
    delta: angleDelta(previous, candidate),
  }));

  // Direction is a FILTER, not something to maximise. Maximising the forward
  // delta looks reasonable and is badly wrong: crossing profile, the two
  // candidates sit roughly 30 and 180 degrees ahead, and "most forward" picks
  // the half-turn every time — which then trips the implausible-step guard and
  // rejects the sample. So: discard candidates that contradict the established
  // direction, then take the NEAREST of what remains.
  const consistent =
    state.direction === 0
      ? scored
      : scored.filter((entry) => entry.delta * state.direction >= -DIRECTION_TOLERANCE_DEG);
  const pool = consistent.length > 0 ? consistent : scored;

  let chosen = pool[0];
  for (const entry of pool) {
    if (Math.abs(entry.delta) < Math.abs(chosen.delta)) chosen = entry;
  }
  const best = chosen.candidate;
  const bestDelta = chosen.delta;

  if (Math.abs(bestDelta) > MAX_STEP_DEG) {
    // Too big a jump to attribute to turning; continuity has been lost, so
    // advancing on it would corrupt every later sample too.
    return {
      state: { ...state, rejected: state.rejected + 1 },
      facingDeg: normalise(best),
      accepted: false,
      reason: "implausible-step",
    };
  }

  const direction: 1 | -1 | 0 =
    state.direction !== 0 ? state.direction : bestDelta > 2 ? 1 : bestDelta < -2 ? -1 : 0;

  return {
    state: { ...state, totalDeg: state.totalDeg + bestDelta, direction },
    facingDeg: normalise(state.totalDeg + bestDelta),
    accepted: true,
  };
}

/** Wraps any angle into [0, 360). */
export function normalise(deg: number): number {
  return ((deg % 360) + 360) % 360;
}

/** Whether a full turn has been completed, in either direction. */
export function isFullRotation(state: RotationState): boolean {
  return Math.abs(state.totalDeg) >= 360;
}

/** Progress through the turn, 0..1, for the on-screen indicator. */
export function rotationProgress(state: RotationState): number {
  return Math.min(1, Math.abs(state.totalDeg) / 360);
}
