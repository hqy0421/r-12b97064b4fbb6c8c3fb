/**
 * Alias entry point for the device endpoint feature. The implementation lives
 * in ./device-timing.ts (domain + board + single-endpoint command) and
 * ../journal/device-import.ts (batch replay); this module re-exports both under
 * the resource name used by the HTTP API (`device-readings`).
 */
export * from "./device-timing.ts";
export {
  deviceBoard as listDeviceReadings,
  buildDeviceGroups as pairDeviceReadings,
  recordDeviceEndpoint as recordDeviceReading,
  previewDeviceBatch as previewDeviceReadings,
} from "./device-timing.ts";
export { importDeviceReadings as ingestDeviceReadings } from "../journal/device-import.ts";
