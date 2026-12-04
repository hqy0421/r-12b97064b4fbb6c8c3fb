/**
 * Compatibility entry point for the device endpoint feature under the shorter
 * resource name `device`. The implementation lives in ./device-timing.ts and
 * the batch importer in ../journal/device-import.ts; ./device-readings.ts
 * already re-exports both under the `device-readings` resource name.
 */
export * from "./device-readings.ts";
