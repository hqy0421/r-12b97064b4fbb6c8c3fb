import { make, table } from "./report-view.js";

const form = document.querySelector("#device-batch");
const stageSelect = form.elements.stage;
const actorInput = form.elements.actor;
const payloadInput = form.elements.payload;
const notice = document.querySelector("#import-status");
const previewBox = document.querySelector("#preview-results");
const summary = document.querySelector("#board-summary");
const pendingBox = document.querySelector("#pending-board");
const allBox = document.querySelector("#all-board");
const filter = document.querySelector("#board-filter");
const lapsLink = document.querySelector("#board-laps-link");
const headerLapsLink = document.querySelector("#header-laps-link");
const backlogLink = document.querySelector("#backlog-link");
const recordButton = document.querySelector("#record-checked");
const refreshButton = document.querySelector("#refresh-board");

let meet;
let reviewed = null;
let previewRequest = 0;
let boardRequest = 0;
let latestBoard = null;

const STATUS_LABEL = { complete: "Complete", incomplete: "Awaiting endpoints", conflict: "Conflict" };
const yesNo = (value) => value ? "Yes" : "No";
const seconds = (ms) => ms == null ? "—" : `${(ms / 1000).toFixed(3)} s`;
const list = (items) => (items && items.length ? items.join(", ") : "—");

async function api(path, body) {
  const response = await fetch(path, body === undefined ? undefined : {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const value = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(value.error ?? `Request failed (${response.status})`);
    error.status = response.status;
    throw error;
  }
  return value;
}

function parsePayload(text) {
  const trimmed = text.trim();
  if (!trimmed) throw new Error("Paste device readings (JSON) or a CSV sheet first.");
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch (error) {
      throw new Error(`JSON could not be parsed: ${error.message}`);
    }
    if (Array.isArray(parsed)) return { readings: parsed };
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    throw new Error("JSON payload must be an array of endpoint rows or an object containing them.");
  }
  return { sheet: text };
}

function groupRow(group) {
  return [
    group.entrant, group.lap, group.record,
    group.device ?? list(group.devices), STATUS_LABEL[group.status] ?? group.status,
    list(group.missing), group.start?.clock ?? "—", group.end?.clock ?? "—",
    group.issues.length ? group.issues.join(" · ") : "—",
  ];
}

function renderBoard(board) {
  latestBoard = board;
  const c = board.counts;
  summary.textContent = `Meet version ${board.version} · ${c.records} lap record(s): `
    + `${c.complete} complete · ${c.incomplete} incomplete · ${c.conflict} conflict · `
    + `${c.promoted} promoted observations · ${c.verified} verified · ${c.effective} effective · `
    + `${c.used} used in editions${board.publication ? ` · latest edition ${board.publication}` : ""}`;

  pendingBox.replaceChildren(make("h3", "Pending supplementation (kept per lap record, never cross-paired)"));
  if (board.pending.length) {
    pendingBox.append(table("Backlog",
      ["Driver", "Lap", "Record", "Device(s)", "Status", "Missing endpoint", "Start raw clock", "End raw clock", "Problem"],
      board.pending.map(groupRow)));
  } else {
    pendingBox.append(make("p", "No incomplete or conflicting lap records at this stage."));
  }

  const wanted = filter.value;
  const groups = wanted ? board.groups.filter((group) => group.status === wanted) : board.groups;
  allBox.replaceChildren(make("h3", "All lap records (publication cross-check)"));
  allBox.append(table("Device groups",
    ["Driver", "Lap", "Record", "Device(s)", "Status", "Start clock", "End clock", "Lap time",
      "Crossed midnight", "Observation", "Verified by", "Effective", "Used in editions"],
    groups.map((group) => [
      group.entrant, group.lap, group.record, group.device ?? list(group.devices),
      STATUS_LABEL[group.status] ?? group.status,
      group.start?.clock ?? "—", group.end?.clock ?? "—", seconds(group.ms),
      yesNo(group.midnightCrossed), group.observationId ?? "—", group.verifiedBy ?? "—",
      yesNo(group.effective), list(group.usedInEditions.map((edition) => `#${edition}`)),
    ])));

  if (c.promoted > c.verified) {
    notice.textContent = `${c.promoted - c.verified} promoted lap(s) still need independent verification `
      + "(a different operator) in Race control before they enter live times or publication.";
  }
}

async function loadBoard() {
  const stage = stageSelect.value;
  if (!stage) return;
  const request = ++boardRequest;
  summary.textContent = "Loading board…";
  try {
    const board = await api(`/api/device-readings/board?stage=${encodeURIComponent(stage)}`);
    if (request === boardRequest) renderBoard(board);
    const reportsHref = `/reports?stage=${encodeURIComponent(stage)}`;
    lapsLink.href = reportsHref;
    headerLapsLink.href = reportsHref;
    backlogLink.href = `/stewards?view=device-backlog&stage=${encodeURIComponent(stage)}`;
  } catch (error) {
    if (request === boardRequest) summary.textContent = error.message;
  }
}

function invalidatePreview() {
  reviewed = null;
  previewBox.replaceChildren();
  recordButton.disabled = true;
}

async function checkBatch(event) {
  event.preventDefault();
  if (!stageSelect.value || !actorInput.value.trim() || !payloadInput.value.trim()) {
    notice.textContent = "Choose a stage, enter the gateway operator and paste the batch.";
    return;
  }
  let payload;
  try {
    payload = parsePayload(payloadInput.value);
  } catch (error) {
    notice.textContent = error.message;
    return;
  }
  const request = ++previewRequest;
  invalidatePreview();
  notice.textContent = "Checking batch against the current meet…";
  try {
    const report = await api("/api/device-readings/preview", {
      ...payload, stage: stageSelect.value, actor: actorInput.value.trim(),
    });
    if (request !== previewRequest) return;
    previewBox.replaceChildren(make("h2", `Preview at meet version ${report.version}`));
    if (report.issues.length) {
      previewBox.append(table("Rows needing repair", ["Row", "Issue"],
        report.issues.map((issue) => [issue.line ?? issue.index ?? "—", issue.message])));
    }
    previewBox.append(table("Accepted endpoint rows",
      ["Row", "Driver", "Lap", "Device", "Record", "Endpoint", "Raw clock"],
      report.rows.map((row) => [row.line ?? row.index ?? "—", row.entrant, row.lap, row.device,
        row.record, row.endpoint, row.clock])));
    previewBox.append(make("p", `Simulated board: ${report.board.counts.complete} complete · `
      + `${report.board.counts.incomplete} incomplete · ${report.board.counts.conflict} conflict.`));
    renderBoard(report.board);
    if (!report.issues.length && report.rows.length) {
      reviewed = { ...payload, stage: stageSelect.value, actor: actorInput.value.trim(), baseVersion: report.version };
      recordButton.disabled = false;
      notice.textContent = `${report.rows.length} endpoint row(s) pass all rules. Record the checked batch.`;
    } else {
      notice.textContent = report.issues.length
        ? `Resolve ${report.issues.length} issue(s) and check again; nothing is recorded yet.`
        : "No endpoint rows were accepted.";
    }
  } catch (error) {
    if (request === previewRequest) notice.textContent = error.message;
  }
}

async function recordChecked() {
  if (!reviewed) return;
  recordButton.disabled = true;
  notice.textContent = "Recording checked batch…";
  try {
    const result = await api("/api/device-readings/import", reviewed);
    reviewed = null;
    payloadInput.value = "";
    previewBox.replaceChildren();
    renderBoard(result.board);
    notice.textContent = `Recorded ${result.records.length} endpoint command(s); meet version ${result.after}. `
      + "Complete pairs are now unverified lap observations — approve each with a different operator.";
  } catch (error) {
    notice.textContent = error.message;
    recordButton.disabled = false;
  }
}

form.addEventListener("input", invalidatePreview);
form.addEventListener("change", invalidatePreview);
form.addEventListener("submit", checkBatch);
recordButton.addEventListener("click", () => void recordChecked());
refreshButton.addEventListener("click", () => void loadBoard());
filter.addEventListener("change", () => {
  if (latestBoard) renderBoard(latestBoard);
});
stageSelect.addEventListener("change", () => { invalidatePreview(); void loadBoard(); });

api("/api/meet").then((document) => {
  meet = document;
  const wanted = new URL(window.location.href).searchParams.get("stage");
  stageSelect.replaceChildren(...meet.stages.filter((item) => item.state !== "scheduled").map((item) => {
    const option = make("option", item.rule.name);
    option.value = item.rule.id;
    return option;
  }));
  if (meet.stages.some((item) => item.rule.id === wanted)) stageSelect.value = wanted;
  if (!stageSelect.options.length) notice.textContent = "Start a stage before importing device readings.";
  void loadBoard();
}).catch((error) => { notice.textContent = error.message; });
