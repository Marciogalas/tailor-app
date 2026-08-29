import type { MeasurementSource, MeasurementValues } from "../types/measurement";
import { getPoseProvider, isPoseRuntimeError, type PoseProvider } from "./poseDetection";
import { computeMeasurements } from "./bodyMeasurements";

/**
 * Photo -> measurements.
 *
 * Pipeline: captured image -> pose landmarks (pixels) -> height-based scale
 * factor -> body measurements (cm).
 *
 * The backend is MediaPipe Tasks Vision running as JS/WASM inside a hidden
 * WebView (src/services/pose/PoseBridge.tsx), registered as a PoseProvider. It
 * was chosen so the project stays in Expo Go — no native module, no dev client.
 *
 * That sandbox has a finite heap, which is the source of the out-of-memory
 * aborts this retry logic exists to absorb. Three defences, in order:
 *   1. Images are downscaled before they ever reach it (prepareImage.ts).
 *   2. Masks and native bitmaps are released on every path, not left to GC.
 *   3. detectWithRetry below rebuilds the runtime and retries, but ONLY for
 *      runtime failures — never for "no person in the photo".
 *
 * ACCURACY, PLAINLY: this approach yields estimates, not tailor-grade numbers.
 * Expect errors of a few centimetres. Shoulder width and garment length are the
 * most reliable; chest/waist/hip circumference is measured properly only when a
 * side photo supplies depth, and is an assumed ratio otherwise; neck is not
 * derivable at all and is left unset. Every camera-derived record must be
 * presented as an estimate to be verified, never as a finished measurement.
 */

export interface AnalysisInput {
  /** Local file URI of the front-facing photo (or the video, for a live scan). */
  frontMediaUri: string;
  /**
   * Local file URI of the side-profile photo. Optional: without it, torso depth
   * is assumed rather than measured and circumferences are much rougher.
   */
  sideMediaUri?: string;
  source: MeasurementSource;
  /** Standing height in cm — the calibration reference. Required. */
  customerHeightCm?: number;
}

export type AnalysisOutcome =
  /** No pose backend registered; caller should stay "pending-analysis". */
  | { kind: "not-implemented"; message: string }
  /** Extraction succeeded; caller should move to "complete" with these values. */
  | { kind: "success"; values: MeasurementValues; confidence: number; warnings: string[] }
  /** Extraction ran and failed; caller should move to "analysis-failed". */
  | { kind: "failed"; reason: string };

/** Total attempts per photo: the first try plus two retries. */
const MAX_ATTEMPTS = 3;
/** Backoff before each retry. Gives the reloaded WebView time to come up. */
const RETRY_DELAY_MS = [700, 2000];

function delay(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Runs detection, retrying ONLY when the runtime itself failed.
 *
 * An out-of-memory abort or a crashed WebView is worth retrying: the module is
 * rebuilt and the same photo usually goes through. "No person detected" is not
 * — that comes back as null rather than a throw, so it falls straight through
 * to the retake prompt instead of burning attempts on a photo that will never
 * succeed.
 */
async function detectWithRetry(provider: PoseProvider, imageUri: string) {
  let lastError: unknown = null;

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    try {
      return await provider.detectFromImage(imageUri, { silhouette: true });
    } catch (error) {
      lastError = error;

      // A genuine analysis failure (bad image, unreadable file) won't be cured
      // by trying again — surface it immediately.
      if (!isPoseRuntimeError(error)) throw error;

      if (attempt === MAX_ATTEMPTS - 1) break;

      // Force a clean runtime, then wait for it to finish coming back up.
      provider.restart();
      await delay(RETRY_DELAY_MS[attempt] ?? 2000);
    }
  }

  throw lastError;
}

export async function analyzeMeasurement(input: AnalysisInput): Promise<AnalysisOutcome> {
  // Video is captured for a future multi-angle pipeline; nothing consumes it yet.
  if (input.source === "camera-video") {
    return {
      kind: "not-implemented",
      message:
        "Live scans are saved for future multi-angle analysis, which isn't " +
        "available yet. Use Photo mode for measurement estimates.",
    };
  }

  const provider = getPoseProvider();
  if (!provider) {
    return {
      kind: "not-implemented",
      message:
        "Automatic measurement needs on-device pose detection, which isn't " +
        "installed yet. Your photo is saved and will be processed once it is.",
    };
  }

  if (!input.customerHeightCm) {
    return {
      kind: "failed",
      reason:
        "Add your height in your profile first — it's what converts the photo " +
        "into real measurements.",
    };
  }

  // Silhouettes are required here: torso width and depth come from the body
  // outline, which landmarks cannot describe.
  let front;
  let side = null;
  try {
    front = await detectWithRetry(provider, input.frontMediaUri);
    if (input.sideMediaUri) {
      side = await detectWithRetry(provider, input.sideMediaUri);
    }
  } catch (error) {
    return { kind: "failed", reason: `Pose detection failed (${provider.name}): ${String(error)}` };
  }

  if (!front) {
    return {
      kind: "failed",
      reason:
        "No person was detected in the front photo. Stand fully in frame against " +
        "a plain background with even lighting, then retake it.",
    };
  }

  const computed = computeMeasurements(front, input.customerHeightCm, side);
  if (!computed.ok) {
    return { kind: "failed", reason: computed.reason };
  }

  return {
    kind: "success",
    values: computed.values,
    confidence: computed.confidence,
    warnings: computed.warnings,
  };
}
