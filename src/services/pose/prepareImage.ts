import { ImageManipulator, SaveFormat } from "expo-image-manipulator";

/**
 * Downscales an image and encodes it as a data URI for the pose WebView.
 *
 * This is not an optimisation — it is required. A phone camera photo is around
 * 12 megapixels; decoded that is ~48MB of RGBA, and MediaPipe copies it into the
 * WASM heap alongside the segmentation mask. That overruns the heap and aborts
 * the module with "RuntimeError: Aborted()".
 *
 * expo-camera's `scale` option does NOT help here: it is annotated
 * `@platform web` and is ignored on iOS and Android, so photos arrive at full
 * sensor resolution regardless of what is passed to takePictureAsync.
 *
 * Resolution costs nothing in accuracy either way — the pose model runs at
 * 256x256 internally, and the segmentation mask comes back at model resolution,
 * so anything past ~1024px is thrown away after being paid for.
 */

/**
 * Long edge for final measurement analysis.
 *
 * 512, walked down from 1024 -> 768 -> 512. The model runs at 256x256 internally
 * and the mask returns at model resolution, so larger inputs buy no accuracy —
 * they only cost heap and preprocessing time. On an older phone (WASM, possibly
 * without SIMD) that preprocessing is the difference between a detect that fits
 * in the time budget and one that does not.
 */
export const ANALYSIS_MAX_WIDTH = 512;

/**
 * Long edge for live alignment sampling.
 *
 * Smaller than analysis: it runs every ~1.5s, needs no silhouette, and on an
 * older phone a heavy poll loop steals CPU from the analysis detect that follows
 * it. Lower resolution here is invisible in the red/yellow/green indicator.
 */
export const ALIGNMENT_MAX_WIDTH = 384;

export async function toAnalysisDataUri(uri: string, maxWidth: number): Promise<string> {
  const context = ImageManipulator.manipulate(uri).resize({ width: maxWidth });
  let rendered: Awaited<ReturnType<typeof context.renderAsync>> | null = null;

  try {
    rendered = await context.renderAsync();
    const saved = await rendered.saveAsync({
      base64: true,
      compress: 0.7,
      format: SaveFormat.JPEG,
    });

    if (!saved.base64) {
      throw new Error("Could not encode the image for pose detection.");
    }
    return `data:image/jpeg;base64,${saved.base64}`;
  } finally {
    // Both are SharedObjects backed by native bitmaps. Without an explicit
    // release they survive until GC gets round to them — and this runs once per
    // analysis AND once per alignment sample, so the native heap grows steadily
    // across a session. Release eagerly instead of hoping.
    try {
      rendered?.release();
    } catch {
      // Already released or unsupported; nothing useful to do.
    }
    try {
      context.release();
    } catch {
      // Same.
    }
  }
}
