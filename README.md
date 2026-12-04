# ScoreAppeal

ScoreAppeal is a local race-control workbench for a synthetic circuit meet. It uses TypeScript on Node.js 22.18+ (native type stripping), browser JavaScript and no external dependencies.

```sh
npm run check:syntax
npm test
npm start
```

Open http://127.0.0.1:4100 in a current browser. The server binds to loopback. The workbench uses operator labels for simulated separation of duties. Set `PORT` to choose another port and `SCOREAPPEAL_DB` to choose a snapshot file. The default is `var/meet.json`. Point the server at a new path to open an independent copy of the synthetic meet. Run one server per snapshot path.

## Race control walkthrough

1. In East Pier Heat, record lap 1 for K02 with source Loop 1 and recorder Timing C. Verify the new record as Timing D. The live table shows only lap 2 missing. A reading entered by the same verifier as recorder is not accepted.
2. In Breakwater Semi-final, try a 9-second unsafe release penalty for B07. The trial qualifiers become A12 and C21. The official qualifiers remain B07 and A12.
3. In Breakwater Semi-final, note C21's track-limit penalty ID. Record a supplemental lap 2 reading for C21 (50200 ms, source Review camera) and verify it with a different operator label. File a penalty appeal referencing that penalty and the new evidence, requesting 0 ms. Accept as a separate adjudicator. The live qualifiers become C21 and B07. Publish to update Beacon Final's eligibility. The first result stays in publication history.
4. In Harbor Heat, note D05's official lap 1 evidence ID. Add and independently verify a 49000 ms supplemental lap 1 reading for D05. File a lap appeal referencing those two IDs, accept it, and publish. The Semi-final shows D05 as newly eligible and C21 as a recorded starter no longer eligible. Its actual starters and published results remain reviewable. The Final continues to source its field from the Semi-final's current official publication.

## Operations views

- **Reports and evidence** shows live and official lap splits, source pathways, appeal and penalty provenance, changes between editions and an operator-filtered chronology. Export a displayed table as CSV.
- **Steward desk** records and retires stage briefings, lists work still outstanding, compares published and live readiness, and inspects references in the local ledger. Look up a driver or print an exact official edition.
- **Penalty scenarios** compares independent penalty changes against the same live state. Running a scenario changes no timing, penalties or published results.
- **Timing sheet** checks pasted CSV with header entrant,lap,ms,source,role. Rows that pass can be recorded together against the checked meet version, then verified independently in Race control.
- **Device endpoints** (`/device-timing`) accepts a timing device's local day start/end clocks as JSON arrays/objects or CSV, previews every row against a cloned meet, records a clean batch atomically, and shows the live lap-record board: pending supplementation, cross-device conflicts, computed lap times, midnight flags, promoted observations, verifiers and the editions that use each record. The Steward desk has the matching **Device backlog** view (`/stewards?view=device-backlog`), and **Lap splits → Device endpoints** report (`/reports?report=device`) cross-checks the same board; each lap's split table lists its own device groups separately.
- **Official results** follows protected published editions, with a linkable stage and edition selector and a gap view. Select an earlier edition to inspect its original results.

## Device endpoint batches

Devices report local time-of-day readings (raw clock text is preserved alongside resolved milliseconds since midnight). Pairing rules are deliberately strict:

- A start and an end form one lap **only when they share both the same timing `device` and the same lap `record`**. Endpoints from two devices, or from two different lap records, stay separate (a cross-device group is marked `conflict`; orphan endpoints remain `incomplete` and are never paired even when the assembled duration looks plausible).
- If the end clock is earlier than the start clock, exactly one midnight crossing is allowed: `duration = endMs - startMs + 86_400_000`. The resulting span must be between 1 ms and 2 h 30 m; anything else is a conflict.
- Batches may arrive in any order and in repeated reconnect catch-up uploads. Pairing is derived per record, so an end-first batch completes the same group. Exact duplicate endpoints are idempotent.
- A complete pair promotes to an **unverified primary observation** carrying `device` provenance (device, record, both reading IDs, both raw clock texts, clock milliseconds and the midnight flag). It enters live scoring and publication only after the existing `verify` command by a **different operator label** (separation of duties). Fastest lap and total time then use the actual paired lap times; the evidence trail still reaches both original endpoint readings.
- Publication still requires every starter to have every lap effective; nothing about the device path changes the scoring or edition pipeline.

Worked East Pier walkthrough (stage `plate`, entrants K02/L14/M09, two laps, advance two):

1. Upload a reconnect batch containing only K02 record `EP-K02-1` start `23:59:50.000` (device `EP-D1`) and K02 record `EP-K02-2` end `00:00:40.000`. The board shows **two** incomplete groups missing `end` and `start` respectively; the lap split page lists K02 laps 1 and 2 as missing and keeps the records apart. Pairing the two orphans across records would yield a tempting 50 000 ms but is impossible by rule.
2. Upload the catch-up rows out of order: `EP-K02-1` end `00:00:08.000` (lap 1 = 18 000 ms across midnight) and `EP-K02-2` start `00:00:20.000` (lap 2 = 20 000 ms), plus complete pairs for L14 and M09. All six records become complete and promote six unverified observations.
3. Verify each promoted observation as `Timing D` (the gateway recorded them as `Device Gateway`; verifying with the same label is rejected). K02's live row becomes raw 38 000 ms / best 18 000 ms; publish as `Results Desk`. Edition 1 advances K02 and L14 and its rows cite the promoted observation IDs.
4. Open the evidence trail for K02 lap 1: the observation carries `EP-K02-1` provenance with raw clocks `23:59:50.000` and `00:00:08.000`, and `deviceReadings` lists both endpoint IDs. The board marks `EP-K02-1` as used in edition 1.

## Rules and local HTTP

Verified primary lap readings determine raw time. A verified supplemental reading affects scoring only through an accepted decision. Finished entrants sort by raw time plus penalties, then fastest lap, then entrant ID. Missing laps bar publication. Track limits add 4000 ms and unsafe release adds 9000 ms. Pending or denied decisions have no score effect. Accepted decisions change the live projection; downstream eligibility only follows publications. Once started, a stage's actual grid and source edition references are frozen.

- `GET /api/meet` returns the latest version, timing evidence, live projection, docket, official results and historical editions.
- `GET /api/trial?stage=semi&entrant=B07&code=unsafe-release` returns a read-only trial with its originating stage and version.
- `POST /api/commands` accepts a JSON object with `kind`, `stage`, `actor`, `baseVersion` and action fields. Commands are `start`, `observe`, `verify`, `penalize`, `appeal`, `decide` and `publish`, plus device commands `device-endpoint` (one raw endpoint), `verify-device` (verify a promoted device lap by observation/reading/record id) and the batch kinds `device-readings` / `device-batch` / `device-import`. HTTP 409 asks the caller to reload before retrying. The workbench forms use the same endpoint.
- Device API: `GET /api/device-readings/board?stage=plate` (also `/api/device-laps`, `/api/device-backlog`, `/api/device`), `POST /api/device-readings/preview` and `POST /api/device-readings/import` (body: `{stage, actor, baseVersion?, readings:[…]}` or `{sheet:"<csv>"}`; the import response is `{stage, before, after, records, board}`). Report/backlog variants: `GET /api/reports/device?stage=plate&status=pending&entrant=K02` (alias `/api/reports/device-laps`) and `GET /api/operations/device-backlog`. Preview returns per-row `issues` and a simulated board; import refuses a batch with any issue (HTTP 422) and rejects a stale `baseVersion` (HTTP 409).

