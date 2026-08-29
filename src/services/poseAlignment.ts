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
 * This is a GATE, not a suggestion. A capture that reaches analysis out of frame
 * does not fail cleanly: calibration falls back to an assumed body depth and
 * saves a plausible-looking record built on a guess. Blocking here is the only
 * point in the pipeline where the customer can still fix the problem, so the
 * checks below are deliberately strict.
 *
 * "unknown" is a real state, not a placeholder: alignment feedback depends on
 * sampling the preview, which can fail or simply not have run yet. It means
 * "not judged", never "bad" — the screen blocks on it but always leaves the
 * documented escape hatch reachable, so the capture button can never be
 * permanently dead.
 */

export type AlignmentState = "unknown" | "red" | "yellow" | "green";

/**
 * What KIND of problem this is. The colour says how far off the pose is; this
 * says what sort of thing is wrong, so the screen can present "the room is too
 * dark" as a visibly different problem from "you are cut off at the edge of the
 * frame". Both come back red, both need a completely different action, and
 * conflating them sends someone walking backwards in an already dark room.
 */
export type AlignmentReason =
  | "none"
  | "no-person"
  | "lighting"
  | "framing"
  | "distance"
  | "facing"
  | "centring"
  | "posture"
  | "arms";

export interface AlignmentResult {
  state: AlignmentState;
  reason: AlignmentReason;
  /** Two or three words naming the problem, shown as a heading. */
  title: string;
  /** Short, actionable, and readable at arm's length. */
  hint: string;
}

/** Before any sample has landed. Not a failure — see the note above. */
export const UNKNOWN_ALIGNMENT: AlignmentResult = {
  state: "unknown",
  reason: "none",
  title: "",
  hint: "",
};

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

/**
 * Confidence demanded of the landmarks that define the body's EXTENT — the nose
 * and the ankles. Higher than MIN_LANDMARK_CONFIDENCE (0.5) because these three
 * set the scale factor every measurement is derived from: a shaky ankle does not
 * just lose the ankle, it mis-sizes the whole body.
 *
 * Tunable. Raise it if bad captures still get through; lower it if a correctly
 * framed person struggles to go green.
 */
const EXTENT_CONFIDENCE = 0.6;

/**
 * Mean confidence across the body below this reads as a lighting problem rather
 * than a positioning one.
 *
 * The model degrades gradually in poor light — every landmark loses confidence
 * together, well before any single one disappears. That is the signal: not one
 * missing joint, but the whole body coming back uncertain at once.
 */
const MIN_MEAN_CONFIDENCE = 0.55;

/**
 * Dead zone at each frame edge, as a fraction of the image.
 *
 * MediaPipe EXTRAPOLATES landmarks it cannot see — an ankle below the bottom of
 * the photo is still reported, with coordinates outside the image and a
 * visibility score that can stay respectable. "Detected" therefore does not mean
 * "in the picture", which is exactly how a body cut off at the shins reached
 * analysis. Anything inside this margin is treated as cropped.
 */
const FRAME_EDGE_MARGIN = 0.02;

/**
 * The crown of the head sits roughly this fraction of the nose-to-ankle span
 * above the nose.
 *
 * BlazePose has no top-of-head landmark, so the top of the head is inferred.
 * Without this a photo that cuts the skull off above the eyebrows passes — the
 * nose is comfortably in frame and nothing else objects.
 */
const CROWN_ABOVE_NOSE_RATIO = 0.11;

/** Feet extend below the ankle joint by about this fraction of the same span. */
const SOLE_BELOW_ANKLE_RATIO = 0.04;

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

/**
 * Confidence for a left/right pair, taken as the BETTER of the two.
 *
 * Deliberately not an average. In a correct side profile the far shoulder, hip
 * and ankle are genuinely hidden behind the near ones and score low — averaging
 * would report every good side pose as a lighting failure.
 */
function pairConfidence(landmarks: PoseLandmarks, a: LandmarkName, b: LandmarkName): number {
  return Math.max(landmarks[a]?.visibility ?? 0, landmarks[b]?.visibility ?? 0);
}

/** Overall confidence in the detection, robust to one side being occluded. */
function meanConfidence(landmarks: PoseLandmarks): number {
  return (
    ((landmarks.nose?.visibility ?? 0) +
      pairConfidence(landmarks, "leftShoulder", "rightShoulder") +
      pairConfidence(landmarks, "leftHip", "rightHip") +
      pairConfidence(landmarks, "leftAnkle", "rightAnkle")) /
    4
  );
}

/** Which shot is being framed: the two have opposite "facing" requirements. */
export type CaptureFacing = "front" | "side";

export function evaluateAlignment(
  detection: PoseDetectionResult | null,
  facing: CaptureFacing = "front"
): AlignmentResult {
  if (!detection) {
    return {
      state: "red",
      reason: "no-person",
      title: "No one in frame",
      hint: "Step into frame so the camera can see you",
    };
  }

  const { landmarks, imageWidth, imageHeight } = detection;

  // --- Lighting ----------------------------------------------------------
  //
  // Checked FIRST. Poor light degrades every landmark at once, and the
  // positioning checks below would blame the symptom: telling someone standing
  // in a dim room to "step back so your feet are visible" is both useless and
  // wrong, and they will keep stepping back.

  if (meanConfidence(landmarks) < MIN_MEAN_CONFIDENCE) {
    return {
      state: "red",
      reason: "lighting",
      title: "Lighting is too low",
      hint: "Turn on a light or face a window — the camera can't make out your body clearly",
    };
  }

  // --- Is enough of the body visible at all? ----------------------------

  const missing = CORE.filter((name) => !visible(landmarks, name));
  if (missing.length > 0) {
    // Name the specific problem rather than a generic failure — the person is
    // several steps away from the phone and can't debug this themselves.
    if (missing.includes("leftAnkle") || missing.includes("rightAnkle")) {
      return {
        state: "red",
        reason: "framing",
        title: "Feet not visible",
        hint: "Step back so your feet are visible",
      };
    }
    if (missing.includes("nose")) {
      return {
        state: "red",
        reason: "framing",
        title: "Head not visible",
        hint: "Move down so your head is in frame",
      };
    }
    return {
      state: "red",
      reason: "framing",
      title: "Body not fully visible",
      hint: "Make sure your whole body is visible",
    };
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
  if (bodySpan <= 0 || imageHeight <= 0 || imageWidth <= 0) {
    return {
      state: "red",
      reason: "no-person",
      title: "Can't read the pose",
      hint: "Step into frame so the camera can see you",
    };
  }

  // --- Whole body actually INSIDE the frame ------------------------------
  //
  // The strict version of the check above. Passing that one only proves the
  // model reported a nose and two ankles somewhere; it says nothing about
  // whether they landed inside the photo. These landmarks set the scale factor
  // for every measurement, so they are held to a higher confidence bar than the
  // rest of the body, and their positions are bounds-checked with a margin.

  const strictAnkles =
    facing === "front"
      ? Math.min(leftAnkle.visibility, rightAnkle.visibility)
      : // In profile one ankle is legitimately behind the other; demand the near
        // one be solid and let the far one rest on MIN_LANDMARK_CONFIDENCE.
        Math.max(leftAnkle.visibility, rightAnkle.visibility);

  if (nose.visibility < EXTENT_CONFIDENCE || strictAnkles < EXTENT_CONFIDENCE) {
    return {
      state: "red",
      reason: "framing",
      title: "Head and feet unclear",
      hint: "Stand so your whole body is clearly in view, head and both feet included",
    };
  }

  const yMargin = imageHeight * FRAME_EDGE_MARGIN;
  const xMargin = imageWidth * FRAME_EDGE_MARGIN;

  // Inferred crown and soles, since neither has a landmark of its own.
  const crownY = nose.y - bodySpan * CROWN_ABOVE_NOSE_RATIO;
  const soleY = ankleY + bodySpan * SOLE_BELOW_ANKLE_RATIO;

  if (crownY < yMargin) {
    return {
      state: "red",
      reason: "framing",
      title: "Head is cut off",
      hint: "Tilt the phone down or step back — the top of your head is outside the frame",
    };
  }
  if (soleY > imageHeight - yMargin) {
    return {
      state: "red",
      reason: "framing",
      title: "Feet are cut off",
      hint: "Step back or tilt the phone up — your feet are outside the frame",
    };
  }

  const sides = [leftShoulder, rightShoulder, leftHip, rightHip];
  if (sides.some((point) => point.x < xMargin || point.x > imageWidth - xMargin)) {
    return {
      state: "red",
      reason: "framing",
      title: "Body is cut off",
      hint: "Move to the centre of the frame — your body reaches the edge of the picture",
    };
  }

  // --- Distance from camera ---------------------------------------------

  const frameFraction = bodySpan / imageHeight;
  if (frameFraction < MIN_BODY_FRAME_FRACTION) {
    return {
      state: "red",
      reason: "distance",
      title: "Too far away",
      hint: "Move closer — you're too small in frame",
    };
  }
  if (frameFraction > MAX_BODY_FRAME_FRACTION) {
    return {
      state: "red",
      reason: "distance",
      title: "Too close",
      hint: "Step back — you're too close",
    };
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
      return {
        state: "yellow",
        reason: "facing",
        title: "Turned away",
        hint: "Face the camera straight on",
      };
    }
  } else if (shoulderRatio > MAX_SHOULDER_RATIO_IN_PROFILE) {
    return {
      state: "yellow",
      reason: "facing",
      title: "Not side-on yet",
      hint: "Turn 90° so your side faces the camera",
    };
  }

  // --- Centred in frame --------------------------------------------------

  const bodyCentreX = (leftShoulder.x + rightShoulder.x + leftHip.x + rightHip.x) / 4;
  const offset = Math.abs(bodyCentreX - imageWidth / 2) / imageWidth;
  if (offset > MAX_CENTRE_OFFSET) {
    return {
      state: "yellow",
      reason: "centring",
      title: "Off centre",
      hint: "Move to the centre of the frame",
    };
  }

  // --- Standing upright --------------------------------------------------

  const tiltDeg = Math.abs(
    (Math.atan2(leftShoulder.y - rightShoulder.y, leftShoulder.x - rightShoulder.x) * 180) / Math.PI
  );
  const normalisedTilt = tiltDeg > 90 ? 180 - tiltDeg : tiltDeg;
  if (normalisedTilt > MAX_SHOULDER_TILT_DEG) {
    return {
      state: "yellow",
      reason: "posture",
      title: "Leaning",
      hint: "Stand up straight — level your shoulders",
    };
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
      return {
        state: "yellow",
        reason: "arms",
        title: "Arms not visible",
        hint: "Keep both arms visible, slightly away from your body",
      };
    }

    const leftClearance = Math.abs(leftWrist.x - leftHip.x) / shoulderSpan;
    const rightClearance = Math.abs(rightWrist.x - rightHip.x) / shoulderSpan;
    if (leftClearance < MIN_ARM_CLEARANCE_RATIO || rightClearance < MIN_ARM_CLEARANCE_RATIO) {
      return {
        state: "yellow",
        reason: "arms",
        title: "Arms too close",
        hint: "Move your arms away from your body",
      };
    }
  }

  return {
    state: "green",
    reason: "none",
    title: facing === "front" ? "Good position" : "Good side profile",
    hint: facing === "front" ? "Great — hold still" : "Good side profile — hold still",
  };
}

/**
 * Outline colour for each state. Kept here so the rule and its colour agree.
 *
 * Deliberately saturated and near-full opacity: this is drawn over a live camera
 * feed, which may be a bright wall or a dim cluttered room. Muted or translucent
 * strokes vanish against light clothing. Paired with a dark halo in the overlay,
 * so the outline reads on both light and dark backgrounds.
 */
export const ALIGNMENT_COLORS: Record<AlignmentState, string> = {
  // Bright cyan: no skin, clothing or wall tone competes with it.
  unknown: "rgb(34, 226, 255)",
  red: "rgb(255, 71, 87)",
  yellow: "rgb(255, 209, 41)",
  green: "rgb(46, 255, 137)",
};
