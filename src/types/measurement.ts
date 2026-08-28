export type GarmentType = "thobe" | "abaya" | "suit" | "custom";

export interface MeasurementSet {
  id: string;
  customerId: string;
  garmentType: GarmentType;
  takenAt: string; // ISO date string
  source: "manual" | "camera-ai";
  values: {
    chestCm?: number;
    waistCm?: number;
    shoulderCm?: number;
    sleeveLengthCm?: number;
    garmentLengthCm?: number;
    neckCm?: number;
    [customField: string]: number | undefined;
  };
  notes?: string;
}

export interface CustomerProfile {
  id: string;
  name: string;
  phone?: string;
  preferredGarment: GarmentType;
  createdAt: string;
}
