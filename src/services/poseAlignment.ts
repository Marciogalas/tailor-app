import {
  MIN_LANDMARK_CONFIDENCE,
  type Landmark,
  type LandmarkName,
  type PoseDetectionResult,
  type PoseLandmarks,
} from "./poseDetection";

/**
 * Judges whether someone is standing correctly for a measurement photo, and
 * says what to fix if not.
 *
 * Pure function, no React and no native deps — the screen only renders what
 * this returns, and both photo and live-scan modes share it.
 *
 * "unknown" is a real state, not a placeholder: alignment feedback depends on
 * sampling the preview, which can fail or simply not have run yet. Callers must
 * not treat unknown as "bad", or the capture button would be dead on arrival.
 */

export type AlignmentState = "unknown" | "red" | "yellow" | "green";

export interface AlignmentResult {
  state: AlignmentState;
  /** Short, actionable, and readable at arm's length. */
  hint: string;
}

/** Body must fill at least this much of the frame height, or detail is too coarse. */
const MIN_BODY_FRAME_FRACTION = 0.4;
/** Above this the extremities are usually cropped or about to be. */
const MAX_BODY_FRAME_FRACTION = 0.95;
/** Horizontal drift of the body's centre from frame centre, as a fraction of width. */
const MAX_CENTRE_OFFSET = 0.12;
/** Shoulder tilt from horizontal, in degrees, before it reads as leaning. */
const MAX_SHOULDER_TILT_DEG = 10;
/** Shoulder span below this fraction of body height means the torso is turned. */
const MIN_SHOULDER_TO_HEIGHT_RATIO = 0.13;
/** Wrist-to-hip horizontal gap, as a fraction of shoulder width, for "arms clear". */
const MIN_ARM_CLEARANCE_RATIO = 0.18;
/**
 * In profile the shoulders sit almost on top of each other, so their apparent
 * span collapses. Above this fraction of body height they are still too square
 * to the camera to be a true side view.
 */
const MAX_SHOULDER_RATIO_IN_PROFILE = 0.09;

const CORE: LandmarkName[] = [
  "nose",
  "leftShoulder",
  "rightShoulder",
  "leftHip",
  "rightHip",
  "leftAnkle",
  "rightAnkle",
];

function visible(landmarks: PoseLandmarks, name: LandmarkName): Landmark | null {
  const landmark = landmarks[name];
  if (!landmark || landmark.visibility < MIN_LANDMARK_CONFIDENCE) return null;
  return landmark;
}

/** Which shot is being framed: the two have opposite "facing" requirements. */
export type CaptureFacing = "front" | "side";

export function evaluateAlignment(
  detection: PoseDetectionResult | null,
  facing: CaptureFacing = "front"
): AlignmentResult {
  if (!detection) {
    return { state: "red", hint: "Step into frame so the camera can see you" };
  }

  const { landmarks, imageWidth, imageHeight } = detection;

  // --- Is enough of the body visible at all? ----------------------------

  const missing = CORE.filter((name) => !visible(landmarks, name));
  if (missing.length > 0) {
    // Name the specific problem rather than a generic failure — the person is
    // several steps away from the phone and can't debug this themselves.
    if (missing.includes("leftAnkle") || missing.includes("rightAnkle")) {
      return { state: "red", hint: "Step back so your feet are visible" };
    }
    if (missing.includes("nose")) {
      return { state: "red", hint: "Move down so your head is in frame" };
    }
    return { state: "red", hint: "Make sure your whole body is visible" };
  }

  const nose = visible(landmarks, "nose")!;
  const leftShoulder = visible(landmarks, "leftShoulder")!;
  const rightShoulder = visible(landmarks, "rightShoulder")!;
  const leftHip = visible(landmarks, "leftHip")!;
  const rightHip = visible(landmarks, "rightHip")!;
  const leftAnkle = visible(landmarks, "leftAnkle")!;
  const rightAnkle = visible(landmarks, "rightAnkle")!;

  const ankleY = (leftAnkle.y + rightAnkle.y) / 2;
  const bodySpan = Math.abs(ankleY - nose.y);
  if (bodySpan <= 0 || imageHeight <= 0) {
    return { state: "red", hint: "Step into frame so the camera can see you" };
  }

  // --- Distance from camera ---------------------------------------------

  const frameFraction = bodySpan / imageHeight;
  if (frameFraction < MIN_BODY_FRAME_FRACTION) {
    return { state: "red", hint: "Move closer — you're too small in frame" };
  }
  if (frameFraction > MAX_BODY_FRAME_FRACTION) {
    return { state: "red", hint: "Step back — you're too close" };
  }

  // --- Facing the camera -------------------------------------------------

  const shoulderSpan = Math.hypot(
    leftShoulder.x - rightShoulder.x,
    leftShoulder.y - rightShoulder.y
  );
  const shoulderRatio = shoulderSpan / bodySpan;

  // The two shots want opposite things. Face-on needs a wide shoulder span;
  // in profile the shoulders overlap, so a WIDE span means they have not
  // actually turned.
  if (facing === "front") {
    if (shoulderRatio < MIN_SHOULDER_TO_HEIGHT_RATIO) {
      return { state: "yellow", hint: "Face the camera straight on" };
    }
  } else if (shoulderRatio > MAX_SHOULDER_RATIO_IN_PROFILE) {
    return { state: "yellow", hint: "Turn 90° so your side faces the camera" };
  }

  // --- Centred in frame --------------------------------------------------

  const bodyCentreX = (leftShoulder.x + rightShoulder.x + leftHip.x + rightHip.x) / 4;
  const offset = Math.abs(bodyCentreX - imageWidth / 2) / imageWidth;
  if (offset > MAX_CENTRE_OFFSET) {
    return { state: "yellow", hint: "Move to the centre of the frame" };
  }

  // --- Standing upright --------------------------------------------------

  const tiltDeg = Math.abs(
    (Math.atan2(leftShoulder.y - rightShoulder.y, leftShoulder.x - rightShoulder.x) * 180) / Math.PI
  );
  const normalisedTilt = tiltDeg > 90 ? 180 - tiltDeg : tiltDeg;
  if (normalisedTilt > MAX_SHOULDER_TILT_DEG) {
    return { state: "yellow", hint: "Stand up straight — level your shoulders" };
  }

  // --- Arms clear of the torso -------------------------------------------
  // Arms pressed against the body hide the torso edges the measurements need.

  // Arms-clear only applies face-on. In profile the arms are meant to hang
  // naturally, and one of them is hidden behind the torso by definition, so the
  // face-on rule would make a correct side pose permanently un-green.
  if (facing === "front") {
    const leftWrist = visible(landmarks, "leftWrist");
    const rightWrist = visible(landmarks, "rightWrist");
    if (!leftWrist || !rightWrist) {
      return { state: "yellow", hint: "Keep both arms visible, slightly away from your body" };
    }

    const leftClearance = Math.abs(leftWrist.x - leftHip.x) / shoulderSpan;
    const rightClearance = Math.abs(rightWrist.x - rightHip.x) / shoulderSpan;
    if (leftClearance < MIN_ARM_CLEARANCE_RATIO || rightClearance < MIN_ARM_CLEARANCE_RATIO) {
      return { state: "yellow", hint: "Move your arms away from your body" };
    }
  }

  return {
    state: "green",
    hint: facing === "front" ? "Great — hold still" : "Good side profile — hold still",
  };
}

/** Outline colour for each state. Kept here so the rule and its colour agree. */
export const ALIGNMENT_COLORS: Record<AlignmentState, string> = {
  unknown: "rgba(255,255,255,0.9)",
  red: "rgba(255,89,89,0.95)",
  yellow: "rgba(255,199,66,0.95)",
  green: "rgba(76,217,123,0.95)",
};
