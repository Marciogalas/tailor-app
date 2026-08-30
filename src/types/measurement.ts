export type GarmentType = "thobe" | "abaya" | "suit" | "custom";

/**
 * How a measurement set was produced.
 *  - "manual"       : typed in by hand on NewMeasurementScreen
 *  - "camera-photo" : a single still captured in CameraMeasurementScreen
 *  - "camera-video" : a short multi-angle clip captured in "Live scan" mode
 *  - "camera-turn-scan" : EXPERIMENTAL. Many samples taken while the customer
 *    rotates through a full circle, fused across angles. Exists alongside the
 *    two-photo flow, not in place of it — see CLAUDE.md.
 */
export type MeasurementSource =
  | "manual"
  | "camera-photo"
  | "camera-video"
  | "camera-turn-scan";

/**
 * Lifecycle of a measurement set.
 *  - "complete"         : `values` are trustworthy and can be sent to a tailor
 *  - "pending-analysis" : media captured, but no measurements extracted yet
 *  - "analysis-failed"  : extraction was attempted and did not succeed
 *
 * Camera captures always start as "pending-analysis" with empty `values`,
 * because measurement extraction is a separate milestone — see
 * src/services/measurementAnalysis.ts.
 */
export type MeasurementStatus = "complete" | "pending-analysis" | "analysis-failed";

export interface MeasurementValues {
  chestCm?: number;
  waistCm?: number;
  shoulderCm?: number;
  sleeveLengthCm?: number;
  garmentLengthCm?: number;
  neckCm?: number;
  [customField: string]: number | undefined;
}

export interface MeasurementSet {
  id: string;
  customerId: string;
  garmentType: GarmentType;
  takenAt: string; // ISO date string
  source: MeasurementSource;
  status: MeasurementStatus;
  values: MeasurementValues;
  /**
   * Local file path of the front-facing capture (or of the video, for a live
   * scan). Absent on manual entries.
   */
  frontMediaUri?: string;
  /**
   * Local file path of the side-profile photo. Only present for two-photo
   * camera captures — it is what supplies body DEPTH, and without it chest and
   * hip circumference fall back to an assumed depth ratio.
   */
  sideMediaUri?: string;
  notes?: string;
}

export interface CustomerProfile {
  id: string;
  name: string;
  phone?: string;
  preferredGarment: GarmentType;
  createdAt: string;
  /**
   * Standing height in cm. This is the calibration reference for camera
   * measurement: pose landmarks are pixel positions, so a known real-world
   * length is required to convert any other landmark distance into cm.
   * Without it, camera analysis cannot run.
   */
  heightCm?: number;
}
