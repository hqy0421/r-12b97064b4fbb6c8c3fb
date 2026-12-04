import { requireRule } from "../tournament/model.ts";
import { label } from "../evidence/timing.ts";
import { deviceBoard, previewDeviceBatch } from "../evidence/device-timing.ts";
import type { State } from "../tournament/model.ts";

type Apply = (state: State, input: Record<string, unknown>) => unknown;

/**
 * Atomic-ish batch replay for device endpoint uploads, mirroring the timing
 * sheet importer: the batch is previewed against the current draft first; any
 * row issue blocks the whole batch, then every accepted endpoint is replayed
 * through the command bus so version, journal and ID rules stay uniform.
 * Out-of-order arrival is irrelevant because pairing is derived per lap record.
 */
export function importDeviceReadings(draft: State, input: Record<string, unknown>, apply: Apply) {
  requireRule(input.baseVersion === draft.version,
    "State changed. Preview the device batch again.", 409);
  const stage = label(input.stage, "Stage");
  const actor = label(input.actor, "Recorder");
  const screen = previewDeviceBatch(draft, stage, actor, input);
  requireRule(screen.issues.length === 0,
    `Resolve all ${screen.issues.length} device reading issue(s) before recording the batch`);
  const records = [];
  const before = draft.version;
  for (const row of screen.rows) {
    records.push(apply(draft, {
      ...row, kind: "device-endpoint", stage, actor, baseVersion: draft.version,
    }));
  }
  return { stage, before, after: draft.version, records, board: deviceBoard(draft, stage) };
}
