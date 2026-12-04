import { requireRule, RuleError, stageFor } from "../tournament/model.ts";
import type {
  DeviceEndpointKind,
  DeviceReading,
  Observation,
  Stage,
  State,
} from "../tournament/model.ts";
import { integer, label } from "./timing.ts";
import { verifyObservation } from "./timing.ts";
import { effectiveBasis } from "../scoring/race.ts";
import { readCSV } from "./timing-sheet.ts";

/** Milliseconds in one local day. Midnight crossing adds at most one day. */
export const DAY_MS = 24 * 60 * 60 * 1000;
/** Same lap-time ceiling as manual observations (2h30m). */
export const MAX_DEVICE_LAP_MS = 9_000_000;
export const MAX_DEVICE_BATCH_ROWS = 500;

export type DeviceGroupStatus = "complete" | "incomplete" | "conflict";

export type NormalizedDeviceRow = {
  index?: number;
  line?: number;
  entrant: string;
  lap: number;
  device: string;
  record: string;
  endpoint: DeviceEndpointKind;
  clock: string;
  clockMs: number;
  source?: string;
  batch?: string;
};

export type DeviceBatchIssue = { index?: number; line?: number; message: string };

export type DeviceEndpointView = {
  id: string;
  clock: string;
  clockMs: number;
  actor: string;
  version: number;
  batch?: string;
};

export type DeviceGroupView = {
  key: string;
  stage: string;
  entrant: string;
  lap: number;
  record: string;
  device: string | null;
  devices: string[];
  status: DeviceGroupStatus;
  issues: string[];
  missing: DeviceEndpointKind[];
  start: DeviceEndpointView | null;
  end: DeviceEndpointView | null;
  startCount: number;
  endCount: number;
  ms: number | null;
  midnightCrossed: boolean;
  observationId: string | null;
  verifiedBy?: string;
  effective: boolean;
  usedInEditions: number[];
};

export type DeviceBoard = {
  stage: string;
  version: number;
  publication: number | null;
  groups: DeviceGroupView[];
  pending: DeviceGroupView[];
  complete: DeviceGroupView[];
  counts: {
    records: number;
    complete: number;
    incomplete: number;
    conflict: number;
    promoted: number;
    verified: number;
    effective: number;
    used: number;
  };
};

/* ------------------------------------------------------------------ */
/* Local clock parsing and midnight-aware duration                    */
/* ------------------------------------------------------------------ */

/**
 * Parse a device's local intra-day clock reading. Accepted forms:
 *  - an integer number of milliseconds since local midnight (number or digits)
 *  - `HH:MM`, `HH:MM:SS` or `HH:MM:SS[.,]fff` (fraction may be 1-3 digits)
 *  - any string containing such a time (e.g. a local ISO timestamp whose date
 *    part is irrelevant because the rule works on the clock-of-day only).
 * The original text is returned as `text` so raw endpoint values stay traceable.
 */
export function parseClock(value: unknown): { ms: number; text: string } {
  if (typeof value === "number" && Number.isInteger(value)) {
    requireRule(value >= 0 && value < DAY_MS, "Device clock must be within one local day");
    return { ms: value, text: String(value) };
  }
  const text = label(value, "Device clock", 48);
  if (/^\d+$/.test(text)) {
    const ms = Number(text);
    requireRule(ms >= 0 && ms < DAY_MS, "Device clock milliseconds must be within one local day");
    return { ms, text };
  }
  const match = text.match(/(\d{1,2}):(\d{2})(?::(\d{2})(?:[.,](\d{1,3}))?)?/);
  requireRule(match, "Device clock must be HH:MM:SS (local time of day) or milliseconds since midnight");
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  const second = match[3] === undefined ? 0 : Number(match[3]);
  const fraction = (match[4] ?? "0").padEnd(3, "0").slice(0, 3);
  requireRule(hour <= 23 && minute <= 59 && second <= 59, "Device clock time is out of range");
  const ms = hour * 3_600_000 + minute * 60_000 + second * 1000 + Number(fraction);
  return { ms, text };
}

/** Canonical `HH:MM:SS.mmm` rendering of milliseconds since local midnight. */
export function formatClock(ms: number): string {
  const hour = Math.floor(ms / 3_600_000);
  const minute = Math.floor((ms % 3_600_000) / 60_000);
  const second = Math.floor((ms % 60_000) / 1000);
  const fraction = ms % 1000;
  const pad = (n: number, width = 2) => String(n).padStart(width, "0");
  return `${pad(hour)}:${pad(minute)}:${pad(second)}.${pad(fraction, 3)}`;
}

/**
 * Compute a lap duration from two local clock readings. When the end clock is
 * earlier than the start clock the lap crossed exactly one midnight, so one
 * day is added. Two midnights (or an implausible span) are rejected instead of
 * silently producing a wrong lap time.
 */
export function durationAcrossMidnight(startClockMs: number, endClockMs: number): {
  ms: number;
  midnightCrossed: boolean;
} {
  let ms = endClockMs - startClockMs;
  let midnightCrossed = false;
  if (ms < 0) {
    ms += DAY_MS;
    midnightCrossed = true;
  }
  requireRule(ms >= 1 && ms <= MAX_DEVICE_LAP_MS,
    "The paired endpoints do not yield a valid lap duration (1 ms to 2h30m; at most one midnight)");
  return { ms, midnightCrossed };
}

const ENDPOINT_ALIASES: Record<string, DeviceEndpointKind> = {
  start: "start",
  starts: "start",
  "start-reading": "start",
  "lap-start": "start",
  begin: "start",
  beginning: "start",
  in: "start",
  end: "end",
  ends: "end",
  "end-reading": "end",
  "lap-end": "end",
  finish: "end",
  finished: "end",
  stop: "end",
  out: "end",
};

export function normalizeEndpoint(value: unknown): DeviceEndpointKind {
  const key = String(value ?? "").trim().toLowerCase().replace(/[\s_]+/g, "-");
  const kind = ENDPOINT_ALIASES[key];
  requireRule(kind, "Device endpoint must be 'start' or 'end'");
  return kind;
}

function pick(row: Record<string, unknown>, ...keys: string[]): unknown {
  for (const key of keys) {
    const value = row[key];
    if (value !== undefined && value !== null && String(value).trim() !== "") return value;
  }
  return undefined;
}

function lapNumber(value: unknown, laps: number): number {
  if (typeof value === "number" && Number.isInteger(value)) {
    return integer(value, "Lap", 1, laps);
  }
  requireRule(typeof value === "string" && /^\d+$/.test(value.trim()), "Lap must be an integer");
  return integer(Number(value.trim()), "Lap", 1, laps);
}

/** Validate and canonicalize one device endpoint row (JSON object or CSV row). */
export function normalizeDeviceRow(
  input: Record<string, unknown>,
  laps: number,
  position?: { index?: number; line?: number },
): NormalizedDeviceRow {
  const entrant = label(pick(input, "entrant", "driver", "bib", "entrantId"), "Entrant");
  const lap = lapNumber(pick(input, "lap", "lapNumber", "lapNo", "lapNumber_"), laps);
  const device = label(pick(input, "device", "deviceId", "device_id", "timingDevice", "reader", "unit"),
    "Timing device", 90);
  const record = label(pick(input, "record", "recordId", "record_id", "lapRecord", "lapRecordId",
    "lap_record", "timingRecord", "lapRecordId_"), "Lap record", 120);
  const endpoint = normalizeEndpoint(pick(input, "endpoint", "kind", "side", "phase", "direction"));
  const clock = parseClock(pick(input, "clock", "time", "reading", "clockMs", "timestamp", "at", "value"));
  const sourceValue = pick(input, "source");
  const batchValue = pick(input, "batch", "batchId", "upload", "uploadId", "feed");
  return {
    ...position,
    entrant,
    lap,
    device,
    record,
    endpoint,
    clock: clock.text,
    clockMs: clock.ms,
    ...(sourceValue === undefined ? {} : { source: label(sourceValue, "Source", 90) }),
    ...(batchValue === undefined ? {} : { batch: label(batchValue, "Batch", 90) }),
  };
}

/* ------------------------------------------------------------------ */
/* Batch parsing (JSON arrays/objects and the documented CSV shape)    */
/* ------------------------------------------------------------------ */

const DEVICE_CSV_COLUMNS = ["entrant", "lap", "device", "record", "endpoint", "clock"];

function rowsFromDeviceCsv(sheet: string): { rows: NormalizedDeviceRow[]; issues: DeviceBatchIssue[] } {
  const records = readCSV(sheet);
  const [header, ...data] = records;
  requireRule(header, "Provide a header and one or more device endpoint rows");
  const columns = header.values.map((value) => value.trim().toLowerCase());
  requireRule(DEVICE_CSV_COLUMNS.every((name) => columns.includes(name)),
    "Required CSV columns: entrant, lap, device, record, endpoint, clock");
  const at = (name: string) => columns.indexOf(name);
  const rows: NormalizedDeviceRow[] = [];
  const issues: DeviceBatchIssue[] = [];
  data.forEach((record, offset) => {
    const object: Record<string, unknown> = {};
    columns.forEach((column, i) => { object[column] = record.values[i] ?? ""; });
    try {
      requireRule(record.values.length === columns.length, "Wrong number of fields");
      rows.push(normalizeDeviceRow(object, 99, { line: record.line, index: offset + 1 }));
    } catch (error) {
      if (!(error instanceof RuleError)) throw error;
      issues.push({ line: record.line, index: offset + 1, message: error.message });
    }
  });
  return { rows, issues };
}

/**
 * Parse a device batch payload. Accepts a bare array of endpoint rows, an
 * object with `readings`/`rows`/`endpoints`/`items`/`records`/`batch`, or a
 * `sheet` CSV string with columns entrant,lap,device,record,endpoint,clock.
 * Row-level problems are returned as issues instead of throwing so a batch can
 * be previewed and repaired line by line.
 */
export function parseDeviceBatch(input: unknown, laps: number): ParsedDeviceBatch {
  if (Array.isArray(input)) {
    return parseJsonRows(input, laps);
  }
  const body = input && typeof input === "object" ? input as Record<string, unknown> : {};
  for (const key of ["readings", "rows", "endpoints", "items", "records", "batch"]) {
    if (Array.isArray(body[key])) return parseJsonRows(body[key] as unknown[], laps);
  }
  if (typeof body.sheet === "string") {
    const parsed = rowsFromDeviceCsv(body.sheet);
    // CSV lap bounds are checked against the real stage here.
    const rows: NormalizedDeviceRow[] = [];
    const issues = [...parsed.issues];
    for (const row of parsed.rows) {
      try {
        rows.push(normalizeDeviceRow({
          entrant: row.entrant, lap: row.lap, device: row.device, record: row.record,
          endpoint: row.endpoint, clock: row.clock,
        }, laps, { line: row.line, index: row.index }));
      } catch (error) {
        if (!(error instanceof RuleError)) throw error;
        issues.push({ line: row.line, index: row.index, message: error.message });
      }
    }
    issues.sort((a, b) => (a.line ?? a.index ?? 0) - (b.line ?? b.index ?? 0));
    return { rows, issues };
  }
  requireRule(false,
    "Provide device endpoint readings as a readings array or a CSV sheet with entrant,lap,device,record,endpoint,clock");
}

export type ParsedDeviceBatch = { rows: NormalizedDeviceRow[]; issues: DeviceBatchIssue[] };

function parseJsonRows(rawRows: unknown[], laps: number): ParsedDeviceBatch {
  requireRule(rawRows.length > 0, "No device endpoint readings were found");
  requireRule(rawRows.length <= MAX_DEVICE_BATCH_ROWS, `A device batch can contain at most ${MAX_DEVICE_BATCH_ROWS} rows`);
  const rows: NormalizedDeviceRow[] = [];
  const issues: DeviceBatchIssue[] = [];
  rawRows.forEach((raw, offset) => {
    const index = offset + 1;
    try {
      requireRule(raw && typeof raw === "object" && !Array.isArray(raw), "Each reading must be an object");
      rows.push(normalizeDeviceRow(raw as Record<string, unknown>, laps, { index }));
    } catch (error) {
      if (!(error instanceof RuleError)) throw error;
      issues.push({ index, message: error.message });
    }
  });
  issues.sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
  return { rows, issues };
}

/* ------------------------------------------------------------------ */
/* Grouping, strict pairing rules and the pending-evidence board       */
/* ------------------------------------------------------------------ */

const groupKey = (reading: Pick<DeviceReading, "entrant" | "lap" | "record">) =>
  `${reading.entrant}\u0000${reading.lap}\u0000${reading.record}`;

function endpointView(row: DeviceReading): DeviceEndpointView {
  return { id: row.id, clock: row.clock, clockMs: row.clockMs, actor: row.actor, version: row.version,
    ...(row.batch ? { batch: row.batch } : {}) };
}

/**
 * Build the device board for a stage. Endpoints are grouped by the lap record
 * (entrant + lap + device record). Pairing is strictly inside one group and
 * additionally requires a single common device: endpoints from two devices,
 * two distinct readings for one side, or an impossible span become conflicts;
 * a group missing either side stays incomplete and is listed separately as
 * awaiting supplementation. No cross-record or cross-device pairing is ever
 * attempted, even when the arithmetic would look plausible.
 */
export function buildDeviceGroups(state: State, stageId: string): DeviceGroupView[] {
  const stage = stageFor(state, stageId);
  const basis = effectiveBasis(state, stage);
  const readings = (state.deviceReadings ?? []).filter((row) => row.stage === stageId);
  const grouped = new Map<string, DeviceReading[]>();
  for (const reading of readings) {
    const key = groupKey(reading);
    const bucket = grouped.get(key);
    if (bucket) bucket.push(reading);
    else grouped.set(key, [reading]);
  }
  const groups: DeviceGroupView[] = [];
  for (const [key, rows] of grouped) {
    const anchor = rows[0];
    const devices = [...new Set(rows.map((row) => row.device))].sort((a, b) => a.localeCompare(b));
    const starts = rows.filter((row) => row.endpoint === "start");
    const ends = rows.filter((row) => row.endpoint === "end");
    const distinctStartClocks = new Set(starts.map((row) => row.clockMs));
    const distinctEndClocks = new Set(ends.map((row) => row.clockMs));
    const issues: string[] = [];
    let status: DeviceGroupStatus = "complete";

    if (devices.length > 1) {
      status = "conflict";
      issues.push(`Endpoints reference ${devices.length} timing devices (${devices.join(", ")}); start and end must come from the same device and the same lap record.`);
    }
    const missing: DeviceEndpointKind[] = [];
    if (starts.length === 0) {
      missing.push("start");
      if (status === "complete") status = "incomplete";
      issues.push("Missing the start endpoint for this lap record");
    }
    if (ends.length === 0) {
      missing.push("end");
      if (status === "complete") status = "incomplete";
      issues.push("Missing the end endpoint for this lap record");
    }
    if (starts.length > 1 && distinctStartClocks.size > 1) {
      status = "conflict";
      issues.push("Several distinct start readings were reported for the same lap record");
    }
    if (ends.length > 1 && distinctEndClocks.size > 1) {
      status = "conflict";
      issues.push("Several distinct end readings were reported for the same lap record");
    }

    const start = starts[0] ? endpointView(starts[0]) : null;
    const end = ends[0] ? endpointView(ends[0]) : null;
    let ms: number | null = null;
    let midnightCrossed = false;
    if (status !== "conflict" && start && end) {
      try {
        const pair = durationAcrossMidnight(start.clockMs, end.clockMs);
        ms = pair.ms;
        midnightCrossed = pair.midnightCrossed;
      } catch (error) {
        if (!(error instanceof RuleError)) throw error;
        status = "conflict";
        issues.push(error.message);
      }
    }

    const observation = state.observations.find((item) =>
      item.stage === stageId && item.entrant === anchor.entrant && item.lap === anchor.lap
      && item.device?.record === anchor.record) ?? null;
    const effective = observation
      ? basis.laps.get(`${observation.entrant}/${observation.lap}`)?.id === observation.id
      : false;
    const usedInEditions = stage.history
      .filter((edition) => observation
        && edition.rows.some((row) => row.entrant === anchor.entrant && row.evidence.includes(observation.id)))
      .map((edition) => edition.number);

    groups.push({
      key,
      stage: stageId,
      entrant: anchor.entrant,
      lap: anchor.lap,
      record: anchor.record,
      device: devices.length === 1 ? devices[0] : null,
      devices,
      status,
      issues,
      missing,
      start,
      end,
      startCount: starts.length,
      endCount: ends.length,
      ms,
      midnightCrossed,
      observationId: observation?.id ?? anchor.promotedObservation ?? null,
      ...(observation?.verifier ? { verifiedBy: observation.verifier } : {}),
      effective,
      usedInEditions,
    });
  }
  groups.sort((a, b) => a.entrant.localeCompare(b.entrant, "en")
    || a.lap - b.lap || a.record.localeCompare(b.record));
  return groups;
}

export function deviceBoard(state: State, stageId: string): DeviceBoard {
  const stage = stageFor(state, stageId);
  const groups = buildDeviceGroups(state, stageId);
  const pending = groups.filter((group) => group.status !== "complete");
  const complete = groups.filter((group) => group.status === "complete");
  return {
    stage: stageId,
    version: state.version,
    publication: stage.history.at(-1)?.number ?? null,
    groups,
    pending,
    complete,
    counts: {
      records: groups.length,
      complete: complete.length,
      incomplete: groups.filter((group) => group.status === "incomplete").length,
      conflict: groups.filter((group) => group.status === "conflict").length,
      promoted: groups.filter((group) => group.observationId).length,
      verified: groups.filter((group) => group.verifiedBy).length,
      effective: groups.filter((group) => group.effective).length,
      used: groups.filter((group) => group.usedInEditions.length > 0).length,
    },
  };
}

/** Pair two endpoints directly; used by tests and any external caller. */
export function pairDeviceEndpoints(start: DeviceReading, end: DeviceReading): {
  ms: number;
  midnightCrossed: boolean;
  device: string;
  record: string;
} {
  requireRule(start.stage === end.stage && start.entrant === end.entrant && start.lap === end.lap,
    "Endpoints belong to different laps");
  requireRule(start.record === end.record,
    "Start and end belong to different lap records; each lap must be completed from its own endpoints");
  requireRule(start.device === end.device,
    "Start and end readings come from different timing devices; they cannot be assembled into one lap");
  requireRule(start.endpoint === "start" && end.endpoint === "end", "One start and one end endpoint are required");
  const pair = durationAcrossMidnight(start.clockMs, end.clockMs);
  return { ...pair, device: start.device, record: start.record };
}

/* ------------------------------------------------------------------ */
/* Ingestion command (one endpoint per command; batches replay it)    */
/* ------------------------------------------------------------------ */

function nextReadingId(readings: DeviceReading[]): string {
  const max = readings.reduce((highest, row) => {
    const match = /^DR(\d+)$/.exec(row.id);
    return match ? Math.max(highest, Number(match[1])) : highest;
  }, 0);
  return `DR${max + 1}`;
}

/**
 * Store one raw device endpoint. When its lap record already has a matching
 * opposite endpoint from the same device/record and the span is valid, the
 * pair is promoted to an unverified primary `Observation` carrying full
 * endpoint provenance. The observation then follows the normal independent
 * verification, scoring, appeal and publication pipeline.
 */
export function recordDeviceEndpoint(
  state: State,
  stage: Stage,
  input: Record<string, unknown>,
  actor: string,
): DeviceReading {
  requireRule(stage.state !== "scheduled", "Stage has not started");
  const row = normalizeDeviceRow(input, stage.rule.laps);
  requireRule(stage.starters.includes(row.entrant), "Entrant did not start this stage");
  const readings = (state.deviceReadings ??= []);
  const duplicate = readings.find((item) =>
    item.stage === stage.rule.id && item.entrant === row.entrant && item.lap === row.lap
    && item.device === row.device && item.record === row.record && item.endpoint === row.endpoint
    && item.clockMs === row.clockMs);
  if (duplicate) return duplicate;

  const reading: DeviceReading = {
    id: nextReadingId(readings),
    stage: stage.rule.id,
    entrant: row.entrant,
    lap: row.lap,
    device: row.device,
    record: row.record,
    endpoint: row.endpoint,
    clock: row.clock,
    clockMs: row.clockMs,
    actor,
    version: state.version + 1,
    ...(row.batch ? { batch: row.batch } : {}),
  };
  readings.push(reading);
  promoteCompletedPair(state, stage, row, actor);
  return reading;
}

function promoteCompletedPair(
  state: State,
  stage: Stage,
  row: NormalizedDeviceRow,
  actor: string,
): Observation | null {
  const groups = buildDeviceGroups(state, stage.rule.id);
  const group = groups.find((item) =>
    item.entrant === row.entrant && item.lap === row.lap && item.record === row.record);
  if (!group || group.status !== "complete" || !group.start || !group.end || group.ms === null) return null;
  if (group.observationId) return null;
  const hasPrimary = state.observations.some((item) =>
    item.stage === stage.rule.id && item.entrant === row.entrant && item.lap === row.lap
    && item.role === "primary");
  if (hasPrimary) return null;

  const observation: Observation = {
    id: `E${state.version + 1}`,
    stage: stage.rule.id,
    entrant: row.entrant,
    lap: row.lap,
    ms: group.ms,
    source: row.source || `Device ${group.device}`,
    recorder: actor,
    role: "primary",
    device: {
      device: group.device!,
      record: group.record,
      startReading: group.start.id,
      endReading: group.end.id,
      startClock: group.start.clock,
      endClock: group.end.clock,
      startClockMs: group.start.clockMs,
      endClockMs: group.end.clockMs,
      midnightCrossed: group.midnightCrossed,
    },
  };
  state.observations.push(observation);
  for (const item of state.deviceReadings ?? []) {
    if (item.stage === stage.rule.id && item.entrant === row.entrant && item.lap === row.lap
      && item.record === row.record) {
      item.promotedObservation = observation.id;
    }
  }
  return observation;
}

/** Preview a whole batch against a throwaway clone; never mutates state. */
export function previewDeviceBatch(
  state: State,
  stageId: string,
  actor: unknown,
  input: unknown,
): {
  stage: string;
  version: number;
  rows: NormalizedDeviceRow[];
  issues: DeviceBatchIssue[];
  board: DeviceBoard;
} {
  const startingPoint = state.version;
  const prepared = structuredClone(state);
  const stage = stageFor(prepared, stageId);
  const author = label(actor, "Recorder");
  const parsed = parseDeviceBatch(input, stage.rule.laps);
  const accepted: NormalizedDeviceRow[] = [];
  const issues: DeviceBatchIssue[] = [...parsed.issues];
  for (const row of parsed.rows) {
    try {
      recordDeviceEndpoint(prepared, stage, row as unknown as Record<string, unknown>, author);
      prepared.version++;
      accepted.push(row);
    } catch (error) {
      if (!(error instanceof RuleError)) throw error;
      issues.push({ index: row.index, line: row.line, message: error.message });
    }
  }
  issues.sort((a, b) => (a.line ?? a.index ?? 0) - (b.line ?? b.index ?? 0));
  return { stage: stageId, version: startingPoint, rows: accepted, issues,
    board: deviceBoard(prepared, stageId) };
}

/**
 * Resolve a `verify-device` reference: an observation id, a device group key
 * (`device\u0000record` is not URL-friendly; callers may pass `record` or the
 * endpoint reading id) or a raw device reading id, then run the normal
 * independent-verification rules.
 */
export function verifyDeviceReference(
  state: State,
  stage: Stage,
  reference: string,
  actor: string,
): Observation {
  const id = label(reference, "Device lap reference");
  const direct = state.observations.find((item) => item.stage === stage.rule.id && item.id === id);
  if (direct) return verifyObservation(state, stage, direct.id, actor);

  const reading = state.deviceReadings?.find((row) => row.id === id && row.stage === stage.rule.id);
  const byReading = reading
    ? state.observations.find((item) => item.stage === stage.rule.id && item.device?.record === reading.record
      && item.entrant === reading.entrant && item.lap === reading.lap)
    : undefined;
  const byRecord = state.observations.find((item) =>
    item.stage === stage.rule.id && item.device?.record === id);
  const target = byReading ?? byRecord;
  requireRule(target, "Unknown device lap or observation", 404);
  return verifyObservation(state, stage, target.id, actor);
}

/** Raw endpoint readings for the evidence trail of one driver/lap. */
export function deviceReadingsFor(
  state: State,
  stageId: string,
  entrant?: string,
  lap?: number,
): DeviceReading[] {
  return (state.deviceReadings ?? []).filter((row) =>
    row.stage === stageId
    && (!entrant || row.entrant === entrant)
    && (lap === undefined || row.lap === lap));
}
