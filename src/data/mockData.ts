import { CustomerProfile, MeasurementSet } from "../types/measurement";

export const mockCustomer: CustomerProfile = {
  id: "cust-1",
  name: "name",
  phone: "+966 5x xxx xxxx",
  preferredGarment: "thobe",
  createdAt: "2026-01-15T00:00:00.000Z",
};

// Roughly 6 measurement events across the year, matching the
// "tailors ~6x/year" pattern this app is designed around.
export const mockMeasurementHistory: MeasurementSet[] = [
  {
    id: "m-1",
    customerId: "cust-1",
    garmentType: "thobe",
    takenAt: "2026-01-15T00:00:00.000Z",
    source: "manual",
    status: "complete",
    values: { chestCm: 104, waistCm: 96, shoulderCm: 47, sleeveLengthCm: 62, garmentLengthCm: 142, neckCm: 40 },
  },
  {
    id: "m-2",
    customerId: "cust-1",
    garmentType: "thobe",
    takenAt: "2026-03-02T00:00:00.000Z",
    source: "manual",
    status: "complete",
    values: { chestCm: 105, waistCm: 97, shoulderCm: 47, sleeveLengthCm: 62, garmentLengthCm: 142, neckCm: 40 },
  },
  {
    id: "m-3",
    customerId: "cust-1",
    garmentType: "thobe",
    takenAt: "2026-05-10T00:00:00.000Z",
    source: "manual",
    status: "complete",
    values: { chestCm: 106, waistCm: 98, shoulderCm: 47, sleeveLengthCm: 63, garmentLengthCm: 142, neckCm: 40 },
    notes: "Confirmed by tailor at fitting",
  },
];
