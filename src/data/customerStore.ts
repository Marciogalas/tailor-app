import { useSyncExternalStore } from "react";
import type { CustomerProfile } from "../types/measurement";
import { mockCustomer } from "./mockData";

/**
 * In-memory customer profile store, mirroring measurementStore.ts.
 *
 * Exists so the height entered on CustomerProfileScreen is readable by the
 * camera flow, which needs it to calibrate pixel distances into centimetres.
 * Not persistent — resets on reload, same as the measurement store.
 */

let customer: CustomerProfile = { ...mockCustomer };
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

function getSnapshot() {
  return customer;
}

export function updateCustomer(patch: Partial<CustomerProfile>) {
  customer = { ...customer, ...patch };
  emit();
}

/** Read outside React (e.g. inside an async capture handler). */
export function getCustomer(): CustomerProfile {
  return customer;
}

export function useCustomer(): CustomerProfile {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
