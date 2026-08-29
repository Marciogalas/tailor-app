import { useSyncExternalStore } from "react";
import type { MeasurementSet } from "../types/measurement";
import { mockMeasurementHistory } from "./mockData";

/**
 * In-memory measurement store.
 *
 * This exists so a capture made on CameraMeasurementScreen actually appears in
 * MeasurementHistoryScreen. It is deliberately minimal and NOT persistent —
 * everything resets on app reload, and captured media files outlive their
 * records. Replace this module with the real backend (Supabase/Firebase) or a
 * local database; the component-facing API below is what screens depend on.
 */

let measurements: MeasurementSet[] = [...mockMeasurementHistory];
const listeners = new Set<() => void>();

function emit() {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Returns the current array by reference. The array is replaced (never mutated)
 * on every write, which is what useSyncExternalStore needs to detect changes.
 */
function getSnapshot() {
  return measurements;
}

export function addMeasurement(set: MeasurementSet) {
  measurements = [...measurements, set];
  emit();
}

export function updateMeasurement(id: string, patch: Partial<MeasurementSet>) {
  measurements = measurements.map((m) => (m.id === id ? { ...m, ...patch } : m));
  emit();
}

/**
 * Removes a record. Returns the removed record so the caller can clean up any
 * media file it owned — the store deliberately doesn't touch the filesystem.
 */
export function deleteMeasurement(id: string): MeasurementSet | undefined {
  const removed = measurements.find((m) => m.id === id);
  if (!removed) return undefined;
  measurements = measurements.filter((m) => m.id !== id);
  emit();
  return removed;
}

export function useMeasurements(): MeasurementSet[] {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
