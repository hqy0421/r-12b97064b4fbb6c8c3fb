import { stageFor } from "../tournament/model.ts";
import type { Observation, State } from "../tournament/model.ts";
import { effectiveBasis } from "../scoring/race.ts";
import { deviceBoard } from "./device-timing.ts";

type ReadingsByLap = {
  lap: number;
  primary?: Observation;
  supplemental: string[];
  effective?: Observation;
  device?: {
    status: string;
    device: string | null;
    record: string;
    missing: string[];
    ms: number | null;
    midnightCrossed: boolean;
    observationId: string | null;
  } | null;
};

type EntrantCoverage = {
  entrant: string;
  ready: number;
  unverified: number;
  missing: number;
  laps: ReadingsByLap[];
};

export function stageCoverage(state: State, id: string) {
  const stage = stageFor(state, id);
  const active = effectiveBasis(state, stage);
  const devices = deviceBoard(state, id);
  const observations = state.observations.filter((item) => item.stage === id);
  const entrants = stage.starters.map((entrant): EntrantCoverage => {
    const laps: ReadingsByLap[] = [];
    let ready = 0;
    let unverified = 0;
    let missing = 0;
    for (let lap = 1; lap <= stage.rule.laps; lap++) {
      const all = observations.filter((item) => item.entrant === entrant && item.lap === lap);
      const primary = all.find((item) => item.role === "primary");
      const effective = active.laps.get(`${entrant}/${lap}`);
      const deviceGroup = devices.groups.find((group) => group.entrant === entrant && group.lap === lap);
      if (effective) ready++;
      else if (primary) unverified++;
      else missing++;
      laps.push({
        lap, primary, effective, supplemental: all.filter((item) => item.role === "supplement")
          .map((item) => item.id),
        device: deviceGroup ? {
          status: deviceGroup.status,
          device: deviceGroup.device,
          record: deviceGroup.record,
          missing: deviceGroup.missing,
          ms: deviceGroup.ms,
          midnightCrossed: deviceGroup.midnightCrossed,
          observationId: deviceGroup.observationId,
        } : null,
      });
    }
    return { entrant, ready, unverified, missing, laps };
  });
  const sourceReads = new Map<string, SourceUsage>();
  for (const row of observations) {
    const current = sourceReads.get(row.source) ?? {
      source: row.source, recordCount: 0, verified: 0, supplemental: 0, effective: 0,
      firstRecord: row.id, lastRecord: row.id,
    };
    current.recordCount++;
    current.lastRecord = row.id;
    if (row.verifier) current.verified++;
    if (row.role === "supplement") current.supplemental++;
    if (active.laps.get(`${row.entrant}/${row.lap}`)?.id === row.id) current.effective++;
    sourceReads.set(row.source, current);
  }
  const totals = entrants.reduce((sum, row) => ({
    desired: sum.desired + row.laps.length,
    ready: sum.ready + row.ready,
    unverified: sum.unverified + row.unverified,
    missing: sum.missing + row.missing,
  }), { desired: 0, ready: 0, unverified: 0, missing: 0 });
  return {
    stage: stage.rule.id,
    version: state.version,
    entrants,
    totals,
    device: { counts: devices.counts, pending: devices.pending },
    sources: [...sourceReads.values()].sort((a, b) => b.recordCount - a.recordCount || a.source.localeCompare(b.source)),
  };
}

type SourceUsage = {
  source: string;
  recordCount: number;
  verified: number;
  supplemental: number;
  effective: number;
  firstRecord: string;
  lastRecord: string;
};
