/**
 * Pose landmark source.
 *
 * This module defines the ONLY seam between the measurement maths and whatever
 * native pose-detection library ends up being used. Nothing below this file
 * knows about MediaPipe, TensorFlow, ExecuTorch or Vision Camera — swapping the
 * backend means registering a different provider, nothing else.
 *
 * The provider in use is src/services/pose/PoseBridge.tsx — MediaPipe Tasks
 * Vision as JS/WASM in a hidden WebView, registered at app start from App.tsx.
 */

/** The 33-point BlazePose/MediaPipe landmark names we actually consume. */
export type LandmarkName =
  | "nose"
  | "leftShoulder"
  | "rightShoulder"
  | "leftElbow"
  | "rightElbow"
  | "leftWrist"
  | "rightWrist"
  | "leftHip"
  | "rightHip"
  | "leftKnee"
  | "rightKnee"
  | "leftAnkle"
  | "rightAnkle";

export interface Landmark {
  /** Pixel X within the source image. */
  x: number;
  /** Pixel Y within the source image. */
  y: number;
  /**
   * Model confidence for this specific landmark, 0..1. Landmarks below
   * MIN_LANDMARK_CONFIDENCE are treated as not visible.
   */
  visibility: number;
}

export type PoseLandmarks = Partial<Record<LandmarkName, Landmark>>;

/**
 * Horizontal extent of the body silhouette on one scan line, in image pixels.
 *
 * This comes from the segmentation mask, NOT from landmarks. Landmarks sit at
 * joints inside the body, so they can never describe the body's outline — and
 * the outline is exactly what torso width and depth are. In a front photo
 * `xMax - xMin` is body WIDTH at that height; in a side photo the same number
 * is body DEPTH.
 */
export interface SilhouetteRow {
  y: number;
  xMin: number;
  xMax: number;
}

export interface PoseDetectionResult {
  landmarks: PoseLandmarks;
  /** Source image dimensions in pixels — needed to sanity-check framing. */
  imageWidth: number;
  imageHeight: number;
  /** Present only when requested via DetectOptions.silhouette. */
  silhouette?: SilhouetteRow[];
}

export interface DetectOptions {
  /**
   * Also return the body outline from the segmentation mask. Costs noticeably
   * more time and memory, so alignment polling leaves it off and only the final
   * measurement analysis turns it on.
   */
  silhouette?: boolean;
}

/**
 * Thrown when the pose runtime itself died — an out-of-memory abort, a crashed
 * WebView, a request that never came back.
 *
 * The distinction matters for retry policy: this class means "the engine
 * failed, the same photo might well succeed on a fresh instance". It is NOT
 * used when detection ran fine and simply found no person — that returns null,
 * and retrying it would just fail again more slowly.
 */
export class PoseRuntimeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PoseRuntimeError";
  }
}

export function isPoseRuntimeError(error: unknown): boolean {
  if (error instanceof PoseRuntimeError) return true;
  // The page may report an abort before the typed path is reached.
  const text = String((error as Error)?.message ?? error);
  return /aborted|out of memory|restarted|timed out/i.test(text);
}

export interface PoseProvider {
  /** Human-readable name, surfaced in errors so failures are traceable. */
  readonly name: string;
  /**
   * Tears down the runtime and builds a fresh one. Used by retry after a
   * runtime failure — a WASM module that has aborted cannot be revived.
   */
  restart(): void;
  /** Whether the model has finished loading. Callers use this to budget time. */
  isReady(): boolean;
  /** Run pose detection over a saved image file. */
  detectFromImage(imageUri: string, options?: DetectOptions): Promise<PoseDetectionResult | null>;
  /**
   * Run pose detection over an already-encoded `data:` URI.
   *
   * Used by live alignment polling, which gets base64 straight from the camera
   * and would otherwise write a file to disk and read it back several times a
   * second purely to throw it away.
   */
  detectFromDataUri(dataUri: string, options?: DetectOptions): Promise<PoseDetectionResult | null>;
}

let provider: PoseProvider | null = null;

/**
 * Install the pose backend. Call this once at app start, from App.tsx, after
 * a library is chosen.
 */
export function registerPoseProvider(next: PoseProvider) {
  provider = next;
}

export function getPoseProvider(): PoseProvider | null {
  return provider;
}

/** Landmarks below this confidence are discarded rather than trusted. */
export const MIN_LANDMARK_CONFIDENCE = 0.5;
