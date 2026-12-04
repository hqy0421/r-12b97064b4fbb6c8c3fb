import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createApp } from "../src/http/server.ts";
import { Journal } from "../src/journal/store.ts";
import { sample } from "../src/tournament/sample.ts";
import {
  deviceBoard,
  durationAcrossMidnight,
  pairDeviceEndpoints,
  parseClock,
} from "../src/evidence/device-timing.ts";
import { deviceBoard as boardFromDeviceShim } from "../src/evidence/device.ts";
import type { DeviceReading } from "../src/tournament/model.ts";

async function httpSession(context: any, journal = new Journal(sample())) {
  const app = createApp(journal);
  app.listen(0, "127.0.0.1");
  await once(app, "listening");
  context.after(() => new Promise<void>((resolve, reject) => app.close((error) => error ? reject(error) : resolve())));
  const address = app.address();
  assert(address && typeof address === "object");
  const root = `http://127.0.0.1:${address.port}`;
  async function load(path: string, expected = 200, body?: unknown) {
    const response = await fetch(root + path, body === undefined ? undefined : {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    const text = await response.text();
    assert.equal(response.status, expected, `${path} returned ${response.status}: ${text.slice(0, 800)}`);
    if (response.headers.get("content-type")?.includes("application/json")) return JSON.parse(text);
    return text;
  }
  return { journal, load };
}

function commandSession() {
  const journal = new Journal(sample());
  const send = (kind: string, actor: string, data: Record<string, unknown> = {}) =>
    journal.submit({ kind, stage: "plate", actor, baseVersion: journal.read().version, ...data }).result as any;
  return { journal, send };
}

function endpoint(over: Partial<DeviceReading> = {}): DeviceReading {
  return {
    id: "DR-T", stage: "plate", entrant: "K02", lap: 1, device: "EP-D1", record: "EP-R1",
    endpoint: "start", clock: "23:59:50.000", clockMs: 86_390_000, actor: "Gateway", version: 39, ...over,
  };
}

test("clock parsing and midnight duration follow the same-device one-crossing rule", () => {
  assert.equal(parseClock("23:59:58.500").ms, 86_398_500);
  assert.equal(parseClock("00:00:03.250").ms, 3_250);
  assert.equal(parseClock(86_399_999).ms, 86_399_999);
  assert.deepEqual(durationAcrossMidnight(86_398_500, 3_250), { ms: 4_750, midnightCrossed: true });
  assert.deepEqual(durationAcrossMidnight(36_000_000, 36_040_000), { ms: 40_000, midnightCrossed: false });
  assert.throws(() => durationAcrossMidnight(36_000_000, 0), /valid lap duration/);

  assert.deepEqual(
    pairDeviceEndpoints(endpoint(), endpoint({ endpoint: "end", clock: "00:00:40.000", clockMs: 40_000 })),
    { ms: 50_000, midnightCrossed: true, device: "EP-D1", record: "EP-R1" },
  );
  assert.throws(
    () => pairDeviceEndpoints(endpoint(), endpoint({ endpoint: "end", device: "EP-D2", clockMs: 40_000 })),
    /different timing devices/,
  );
  assert.throws(
    () => pairDeviceEndpoints(endpoint(), endpoint({ endpoint: "end", record: "EP-R2", clockMs: 40_000 })),
    /different lap records/,
  );
});

test("East Pier orphan endpoints stay split as pending evidence; supplements verify then score with traceable originals", async (context) => {
  const { journal, load } = await httpSession(context);

  // Reconnect batch 1: lap 1 only has its start, lap 2 only has its end.
  // Pairing the two orphans across records would give a plausible 50000 ms;
  // the rules must refuse that and keep both laps awaiting supplementation.
  const orphanBatch = {
    stage: "plate", actor: "Device Gateway",
    readings: [
      { entrant: "K02", lap: 1, device: "EP-D1", record: "EP-K02-1", endpoint: "start", clock: "23:59:50.000" },
      { entrant: "K02", lap: 2, device: "EP-D1", record: "EP-K02-2", endpoint: "end", clock: "00:00:40.000" },
    ],
  };
  const preview = await load("/api/device-readings/preview", 200, orphanBatch);
  assert.equal(preview.issues.length, 0);
  assert.equal(preview.rows.length, 2);
  assert.equal(preview.board.pending.length, 2);
  assert.equal(preview.board.counts.incomplete, 2);
  const imported = await load("/api/device-readings/import", 201, { ...orphanBatch, baseVersion: preview.version });
  assert.equal(imported.after, preview.version + 2);
  assert.equal(journal.read().observations.filter((item) => item.stage === "plate").length, 0);

  const board1 = await load("/api/reports/device-laps?stage=plate");
  const k1 = board1.groups.find((g: any) => g.record === "EP-K02-1");
  const k2 = board1.groups.find((g: any) => g.record === "EP-K02-2");
  assert.equal(k1.status, "incomplete");
  assert.deepEqual(k1.missing, ["end"]);
  assert.equal(k2.status, "incomplete");
  assert.deepEqual(k2.missing, ["start"]);
  assert.equal(board1.counts.complete, 0);

  const laps1 = await load("/api/reports/laps?stage=plate&mode=live");
  const lapOne = laps1.laps.find((l: any) => l.lap === 1);
  const lapTwo = laps1.laps.find((l: any) => l.lap === 2);
  assert.ok(lapOne.missing.includes("K02"));
  assert.ok(lapTwo.missing.includes("K02"));
  assert.ok(!lapOne.values.some((v: any) => v.entrant === "K02"));
  assert.ok(lapOne.deviceGroups.some((g: any) => g.record === "EP-K02-1" && g.status === "incomplete"));
  assert.ok(lapTwo.deviceGroups.some((g: any) => g.record === "EP-K02-2" && g.status === "incomplete"));
  const coverage = await load("/api/operations/coverage?stage=plate");
  assert.equal(coverage.totals.missing, 6);
  assert.equal(coverage.device.pending.length, 2);

  // Batch 2 arrives out of order and completes every record (plus the other
  // two starters so the stage can eventually be published).
  const catchUp = {
    stage: "plate", actor: "Device Gateway",
    readings: [
      { entrant: "M09", lap: 2, device: "EP-D9", record: "EP-M09-2", endpoint: "end", clock: "13:01:53.000" },
      { entrant: "K02", lap: 1, device: "EP-D1", record: "EP-K02-1", endpoint: "end", clock: "00:00:08.000" },
      { entrant: "L14", lap: 2, device: "EP-D4", record: "EP-L14-2", endpoint: "start", clock: "12:01:00.000" },
      { entrant: "K02", lap: 2, device: "EP-D1", record: "EP-K02-2", endpoint: "start", clock: "00:00:20.000" },
      { entrant: "M09", lap: 1, device: "EP-D9", record: "EP-M09-1", endpoint: "end", clock: "13:00:51.000" },
      { entrant: "L14", lap: 1, device: "EP-D4", record: "EP-L14-1", endpoint: "end", clock: "12:00:52.000" },
      { entrant: "M09", lap: 1, device: "EP-D9", record: "EP-M09-1", endpoint: "start", clock: "13:00:00.000" },
      { entrant: "M09", lap: 2, device: "EP-D9", record: "EP-M09-2", endpoint: "start", clock: "13:01:00.000" },
      { entrant: "L14", lap: 1, device: "EP-D4", record: "EP-L14-1", endpoint: "start", clock: "12:00:00.000" },
      { entrant: "L14", lap: 2, device: "EP-D4", record: "EP-L14-2", endpoint: "end", clock: "12:01:49.000" },
    ],
  };
  const preview2 = await load("/api/device-readings/preview", 200, catchUp);
  assert.equal(preview2.issues.length, 0, JSON.stringify(preview2.issues));
  await load("/api/device-readings/import", 201, { ...catchUp, baseVersion: preview2.version });

  const board2 = await load("/api/reports/device-laps?stage=plate");
  assert.equal(board2.counts.records, 6);
  assert.equal(board2.counts.complete, 6);
  const group = (record: string) => board2.groups.find((g: any) => g.record === record);
  assert.equal(group("EP-K02-1").ms, 18_000);
  assert.equal(group("EP-K02-1").midnightCrossed, true);
  assert.equal(group("EP-K02-2").ms, 20_000);
  assert.equal(group("EP-K02-2").midnightCrossed, false);
  assert.equal(group("EP-L14-1").ms, 52_000);
  assert.equal(group("EP-L14-2").ms, 49_000);
  assert.equal(group("EP-M09-1").ms, 51_000);
  assert.equal(group("EP-M09-2").ms, 53_000);
  const k1Obs = group("EP-K02-1").observationId;
  const k2Obs = group("EP-K02-2").observationId;
  assert.ok(k1Obs && k2Obs);
  // The tempting cross-record 50000 ms lap must never have become an observation.
  assert.equal(journal.read().observations.filter((o) => o.stage === "plate" && o.ms === 50_000).length, 0);

  // Before independent approval the live projection still misses the laps.
  let meet = await load("/api/meet");
  let plate = meet.stages.find((s: any) => s.rule.id === "plate");
  let kLive = plate.live.rows.find((r: any) => r.entrant === "K02");
  assert.deepEqual(kLive.missing, [1, 2]);
  assert.equal(kLive.rawMs, 0);

  // Same operator as recorder cannot approve; a different label verifies all.
  assert.throws(() => journal.submit({
    kind: "verify", stage: "plate", actor: "device gateway",
    baseVersion: journal.read().version, id: k1Obs,
  }), /independent/);
  for (const g of board2.groups) {
    journal.submit({
      kind: "verify", stage: "plate", actor: "Timing D",
      baseVersion: journal.read().version, id: g.observationId,
    });
  }

  meet = await load("/api/meet");
  plate = meet.stages.find((s: any) => s.rule.id === "plate");
  kLive = plate.live.rows.find((r: any) => r.entrant === "K02");
  assert.deepEqual(kLive.missing, []);
  assert.equal(kLive.rawMs, 38_000);
  assert.equal(kLive.bestMs, 18_000); // the midnight-crossing lap is the fastest
  const kRow = plate.live.rows.find((r: any) => r.entrant === "K02");
  assert.deepEqual(kRow.evidence.sort(), [k1Obs, k2Obs].sort());

  const published = await load("/api/commands", 200, {
    kind: "publish", stage: "plate", actor: "Results Desk",
    baseVersion: meet.version, reason: "Device endpoint batch reconciled",
  });
  assert.equal(published.result.number, 1);
  assert.deepEqual(published.result.advance, ["K02", "L14"]);

  // Official edition uses the same actual device lap times and evidence ids.
  const edition = await load("/api/operations/publication?stage=plate&edition=1");
  const kOfficial = edition.edition.rows.find((r: any) => r.entrant === "K02");
  assert.equal(kOfficial.rawMs, 38_000);
  assert.equal(kOfficial.bestMs, 18_000);
  assert.deepEqual(kOfficial.evidence.sort(), [k1Obs, k2Obs].sort());

  // Both raw endpoint values remain traceable through the evidence trail.
  const trail = await load("/api/reports/evidence?stage=plate&entrant=K02&lap=1");
  const trailRecord = trail.records.find((r: any) => r.item.id === k1Obs);
  assert.equal(trailRecord.role, "effective");
  assert.equal(trailRecord.item.device.startClock, "23:59:50.000");
  assert.equal(trailRecord.item.device.endClock, "00:00:08.000");
  assert.equal(trailRecord.item.device.midnightCrossed, true);
  assert.ok(trail.deviceReadings.some((d: any) => d.id === trailRecord.item.device.startReading && d.clock === "23:59:50.000"));
  assert.ok(trail.deviceReadings.some((d: any) => d.id === trailRecord.item.device.endReading && d.clock === "00:00:08.000"));

  const board3 = await load("/api/reports/device-laps?stage=plate");
  assert.deepEqual(board3.groups.find((g: any) => g.record === "EP-K02-1").usedInEditions, [1]);
  assert.equal(board3.counts.effective, 6);
  assert.equal(board3.counts.used, 6);

  const officialLaps = await load("/api/reports/laps?stage=plate&mode=official&edition=1");
  const officialK1 = officialLaps.laps.find((l: any) => l.lap === 1).values.find((v: any) => v.entrant === "K02");
  assert.equal(officialK1.timeMs, 18_000);
  assert.equal(officialK1.device.midnightCrossed, true);
  assert.equal(officialK1.record, k1Obs);

  // The workbench pages expose the new intake and report views.
  const page = await load("/device-timing", 200);
  assert.match(page, /Device endpoint/);
  const script = await load("/device-timing.js", 200);
  assert.match(script, /\/api\/device-readings/);
  const reportsPage = await load("/reports", 200);
  assert.match(reportsPage, /Device endpoints/);
  const deskPage = await load("/stewards", 200);
  assert.match(deskPage, /device-backlog/);
});

test("endpoints from two devices or different records can never form a lap", () => {
  const { journal, send } = commandSession();
  send("device-endpoint", "Gateway", {
    entrant: "L14", lap: 1, device: "DEV-A", record: "CROSS-1", endpoint: "start", clock: "12:00:00",
  });
  send("device-endpoint", "Gateway", {
    entrant: "L14", lap: 1, device: "DEV-B", record: "CROSS-1", endpoint: "end", clock: "12:00:50",
  });
  const board = deviceBoard(journal.read(), "plate");
  const group = board.groups.find((g) => g.record === "CROSS-1");
  assert.ok(group);
  assert.equal(group.status, "conflict");
  assert.deepEqual(group.devices, ["DEV-A", "DEV-B"]);
  assert.equal(group.observationId, null);
  assert.equal(journal.read().observations.filter((o) => o.stage === "plate").length, 0);

  // The command-bus batch kind ingests an out-of-order array in one submit.
  const batch = send("device-readings", "Gateway", {
    readings: [
      { entrant: "M09", lap: 1, device: "D9", record: "BATCH-1", endpoint: "end", clock: "13:00:30" },
      { entrant: "M09", lap: 1, device: "D9", record: "BATCH-1", endpoint: "start", clock: "13:00:00" },
    ],
  });
  assert.equal(batch.board.counts.complete, 1);
  const batched = deviceBoard(journal.read(), "plate").groups.find((g) => g.record === "BATCH-1");
  assert.equal(batched?.ms, 30_000);
  assert.ok(batched?.observationId);
});

test("device batch preview flags bad rows, import is atomic, replays dedupe and snapshot reload keeps evidence", async (context) => {
  const folder = mkdtempSync(join(tmpdir(), "scoreappeal-device-"));
  context.after(() => rmSync(folder, { recursive: true, force: true }));
  const target = join(folder, "meet.json");
  const { journal, load } = await httpSession(context, new Journal(sample(), target));
  const initialVersion = journal.read().version;

  const bad = {
    stage: "plate", actor: "Gateway",
    readings: [
      { entrant: "K02", lap: 1, device: "D1", record: "R1", endpoint: "start", clock: "not-a-clock" },
      { entrant: "K02", lap: 1, device: "D1", record: "R1", endpoint: "end", clock: "12:00:01" },
    ],
  };
  const preview = await load("/api/device-readings/preview", 200, bad);
  assert.equal(preview.rows.length, 1);
  assert.equal(preview.issues.length, 1);
  assert.match(preview.issues[0].message, /HH:MM/);
  await load("/api/device-readings/import", 422, { ...bad, baseVersion: initialVersion });
  assert.equal(journal.read().version, initialVersion);
  assert.equal((journal.read().deviceReadings ?? []).length, 0);

  const good = {
    stage: "plate", actor: "Gateway",
    readings: [
      { entrant: "K02", lap: 1, device: "D1", record: "R1", endpoint: "start", clock: "12:00:00" },
      { entrant: "K02", lap: 1, device: "D1", record: "R1", endpoint: "end", clock: "12:00:30" },
    ],
  };
  const goodPreview = await load("/api/device-readings/preview", 200, good);
  const saved = await load("/api/device-readings/import", 201, { ...good, baseVersion: goodPreview.version });
  assert.equal(saved.after, goodPreview.version + 2);
  const readingsCount = journal.read().deviceReadings!.length;
  const observationCount = journal.read().observations.filter((o) => o.stage === "plate").length;
  assert.equal(readingsCount, 2);
  assert.equal(observationCount, 1);

  // Reconnect replay of the same batch (new base version) is idempotent.
  const replayPreview = await load("/api/device-readings/preview", 200, good);
  await load("/api/device-readings/import", 201, { ...good, baseVersion: replayPreview.version });
  assert.equal(journal.read().deviceReadings!.length, readingsCount);
  assert.equal(journal.read().observations.filter((o) => o.stage === "plate").length, observationCount);

  // Stale base version is rejected with 409.
  await load("/api/device-readings/import", 409, { ...good, baseVersion: initialVersion });

  // Durable snapshot reload preserves raw endpoints and the paired lap.
  const reopened = new Journal(sample(), target);
  const board = deviceBoard(reopened.read(), "plate");
  const group = board.groups.find((g) => g.record === "R1");
  assert.equal(group?.status, "complete");
  assert.equal(group?.ms, 30_000);
  assert.equal(reopened.read().deviceReadings!.length, readingsCount);
  assert.ok(reopened.read().observations.find((o) => o.device?.record === "R1")?.device?.endClock === "12:00:30");
});

test("compatibility entry points: device shim, alternate routes and batch command aliases", async (context) => {
  assert.equal(boardFromDeviceShim, deviceBoard);
  const { journal, load } = await httpSession(context);

  const board = await load("/api/device-laps?stage=plate");
  assert.equal(board.stage, "plate");
  assert.equal(board.counts.records, 0);
  const backlog = await load("/api/device-backlog?stage=plate");
  assert.ok(Array.isArray(backlog.pending));

  const batch = {
    stage: "plate", actor: "Gateway",
    readings: [
      { entrant: "K02", lap: 1, device: "D1", record: "ALIAS-1", endpoint: "start", clock: "23:59:59" },
      { entrant: "K02", lap: 1, device: "D1", record: "ALIAS-1", endpoint: "end", clock: "00:00:01" },
    ],
  };
  const preview = await load("/api/device/preview", 200, batch);
  assert.equal(preview.issues.length, 0);
  assert.equal(preview.board.groups[0].ms, 2000);
  const saved = await load("/api/device/import", 201, { ...batch, baseVersion: preview.version });
  assert.equal(saved.board.groups.find((g: any) => g.record === "ALIAS-1").midnightCrossed, true);

  // The shorter resource POST behaves as the batch command bus.
  const viaResource = await load("/api/device", 200, {
    stage: "plate", actor: "Gateway", baseVersion: journal.read().version,
    readings: [
      { entrant: "L14", lap: 1, device: "D2", record: "ALIAS-2", endpoint: "start", clock: "12:00:00" },
      { entrant: "L14", lap: 1, device: "D2", record: "ALIAS-2", endpoint: "end", clock: "12:00:10" },
    ],
  });
  assert.equal(viaResource.result.board.counts.complete, 2);

  // Every batch command alias reaches the same importer.
  const { send } = commandSession();
  const aliasResult = send("device-import", "Gateway", {
    readings: [
      { entrant: "M09", lap: 1, device: "D3", record: "ALIAS-3", endpoint: "start", clock: "13:00:00" },
      { entrant: "M09", lap: 1, device: "D3", record: "ALIAS-3", endpoint: "end", clock: "13:00:05" },
    ],
  });
  assert.equal(aliasResult.board.groups.find((g: any) => g.record === "ALIAS-3").ms, 5000);
});

test("device CSV sheets preview line issues and import complete midnight pairs", async (context) => {
  const { load } = await httpSession(context);
  const csv = [
    "entrant,lap,device,record,endpoint,clock",
    "K02,1,CSV-D1,CSV-R1,start,23:59:50.000",
    "K02,1,CSV-D1,CSV-R1,end,00:00:10.000",
    "L14,9,CSV-D1,CSV-R2,start,12:00:00",
  ].join("\n");
  const preview = await load("/api/device-readings/preview", 200, { stage: "plate", actor: "Gateway", sheet: csv });
  assert.equal(preview.rows.length, 2);
  assert.equal(preview.issues.length, 1);
  assert.match(preview.issues[0].message, /Lap/);
  assert.equal(preview.board.groups.find((g: any) => g.record === "CSV-R1").ms, 20_000);
  assert.equal(preview.board.groups.find((g: any) => g.record === "CSV-R1").midnightCrossed, true);

  const cleanCsv = [
    "entrant,lap,device,record,endpoint,clock",
    "M09,2,CSV-D9,CSV-R9,start,13:01:00.000",
    "M09,2,CSV-D9,CSV-R9,end,13:01:40.500",
  ].join("\r\n");
  const clean = await load("/api/device-readings/preview", 200, { stage: "plate", actor: "Gateway", sheet: cleanCsv });
  assert.equal(clean.issues.length, 0, JSON.stringify(clean.issues));
  const saved = await load("/api/device-readings/import", 201,
    { stage: "plate", actor: "Gateway", sheet: cleanCsv, baseVersion: clean.version });
  const group = saved.board.groups.find((g: any) => g.record === "CSV-R9");
  assert.equal(group.ms, 40_500);
  assert.equal(group.midnightCrossed, false);
  assert.ok(group.observationId);
});
