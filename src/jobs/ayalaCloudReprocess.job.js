const cron = require("node-cron");
const fs = require("fs");
const path = require("path");
const log = require("electron-log");
const ingest = require("../services/reprocessIngest.service");
const reprocessStateService = require("../services/reprocessState.service");
const { version } = require("../../package.json");
const { UPLOADS_DIR, TRANSACTION_FIELDS, ITEM_FIELDS } = require("../constants/ayala");
const { formatValue } = require("../utils");

// off: never poll. shadow: diff the cloud's EOD and per-transaction records against live, write nothing. on: rebuild.
const mode = () => process.env.AYALA_CLOUD_REPROCESS || "off";
// Grand totals are recomputed by the bridge cascade, so they are not part of the diff.
const NOT_DIFFED = new Set(["CCCODE", "MERCHANT_NAME", "TER_NO", "TRN_DATE", "OLD_GRNTOT", "NEW_GRNTOT"]);

const toMmddyy = (shift) => shift.slice(2, 4) + shift.slice(4, 6) + shift.slice(0, 2);
const ter = (v) => String(v || "").padStart(3, "0");

function readLiveColumns(file) {
  const rows = {};
  for (const line of fs.readFileSync(file, "utf-8").split(/\r?\n/)) {
    const [key, ...vals] = line.split(",");
    if (key) rows[key] = vals.map((v) => v.replace(/"/g, "").trim());
  }
  return rows;
}

/** Field-by-field differences between the cloud's EOD records and the live file. */
function diffAgainstLive(ccode, mmddyy, eodRecords) {
  const file = ingest.liveEodPath(ccode, mmddyy);
  if (!fs.existsSync(file)) return [{ field: "*", live: null, cloud: "no live EOD file" }];
  const live = readLiveColumns(file);
  const cols = (live.TER_NO || []).map(ter);
  const diff = [];
  for (const rec of eodRecords) {
    const col = cols.indexOf(ter(rec.TER_NO));
    if (col < 0) {
      diff.push({ ter: ter(rec.TER_NO), field: "*", live: null, cloud: "terminal missing from live" });
      continue;
    }
    for (const [field, value] of Object.entries(rec)) {
      if (NOT_DIFFED.has(field)) continue;
      const a = live[field]?.[col];
      const same = a !== undefined && (a === String(value) || Number(a) === Number(value));
      if (!same) diff.push({ ter: ter(rec.TER_NO), field, live: a ?? null, cloud: value });
    }
  }
  return diff;
}

const unquote = (v) => String(v ?? "").replace(/"/g, "").trim();
const trnKey = (r) => `${ter(r.TER_NO)}|${Number(r.TRANSACTION_NO)}`;
// One comparable string per record's item rows, as the file writes them.
const itemsText = (items) => items.map((it) => ITEM_FIELDS.map((f) => unquote(formatValue(f, it[f] ?? ""))).join("|")).join(";");

/** The day's live per-transaction records across every hourly file, keyed TER_NO|TRANSACTION_NO. */
function readLiveTxns(ccode, mmddyy, dir = UPLOADS_DIR) {
  const re = new RegExp(`^${ccode}${mmddyy}\\d{3}_\\d+\\.csv$`, "i");
  const out = new Map();
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((n) => re.test(n));
  } catch {
    return out;
  }
  for (const name of names) {
    let rec = null;
    const flush = () => rec && out.set(trnKey(rec), { ...rec, items: rec.items.map((it) => it.join("|")).join(";") });
    for (const line of fs.readFileSync(path.join(dir, name), "utf-8").split(/\r?\n/)) {
      const [k, ...rest] = line.split(",");
      const v = unquote(rest.join(","));
      if (k === "CDATE") {
        flush();
        rec = { items: [] };
      }
      if (!rec || !k) continue;
      if (k === ITEM_FIELDS[0]) rec.items.push([]);
      if (ITEM_FIELDS.includes(k)) rec.items[rec.items.length - 1]?.push(v);
      else rec[k] = v;
    }
    flush();
  }
  return out;
}

/** Field-by-field differences between the cloud's per-transaction records and the live hourly files. */
function diffTxnsAgainstLive(ccode, mmddyy, records, dir) {
  const live = readLiveTxns(ccode, mmddyy, dir);
  const diff = [];
  for (const rec of records) {
    const key = trnKey(rec);
    const [t, trn] = key.split("|");
    const row = live.get(key);
    live.delete(key);
    if (!row) {
      diff.push({ ter: t, trn, field: "*", live: null, cloud: "missing from live" });
      continue;
    }
    const cloud = { ...rec, items: itemsText(rec.items || []) };
    for (const field of [...TRANSACTION_FIELDS, "items"]) {
      const c = field === "items" ? cloud.items : unquote(formatValue(field, cloud[field] ?? ""));
      const l = row[field] ?? "";
      if (c !== l) diff.push({ ter: t, trn, field, live: l, cloud: c });
    }
  }
  for (const key of live.keys()) {
    const [t, trn] = key.split("|");
    diff.push({ ter: t, trn, field: "*", live: "not in cloud", cloud: null });
  }
  return diff;
}

/** Rebuilds one day through the same service the POS routes use. Returns the ack fields. */
function rebuildDay(ccode, mmddyy, day) {
  ingest.raiseReprocess({ ccode, mmddyy, byTerNo: "cloud" });
  for (const h of day.hourly) {
    const r = ingest.ingestHourly({ date: h.date, hour: h.hour, data: h.data });
    if (r.status !== 200) return { status: "failed", error: `hourly ${h.hour}: ${r.body?.error}` };
  }
  const r = ingest.ingestEndOfDay(day.eod.data);
  if (r.status !== 200) return { status: "failed", error: `eod: ${r.body?.error}` };
  // Every terminal with sales came in one go: finalize now instead of waiting out the window.
  if (reprocessStateService.getState({ ccode, mmddyy }).inProgress) ingest.finalizeReprocess(ccode, mmddyy);
  return { status: "done" };
}

async function runDay(cloud, cred, job, shift) {
  const ack = (fields) => cloud.ack(cred, { job: job.id, shift, ...fields });
  try {
    const day = await cloud.download(cred, shift);
    if (day.missingCounter?.length) {
      return ack({ status: "failed", error: `${day.missingCounter.length} sale(s) have no Ayala number yet; open the POS once` });
    }
    const records = [...day.hourly.flatMap((h) => h.data), ...day.eod.data];
    if (!day.eod.data.length || records.some((r) => r.CCCODE !== cred.ccode)) {
      return ack({ status: "failed", error: "cloud data is empty or for another store" });
    }
    const mmddyy = toMmddyy(shift);
    if (reprocessStateService.getState({ ccode: cred.ccode, mmddyy }).inProgress) {
      log.info(`[CloudReprocess] ${shift} already reprocessing on this bridge; retry next poll`);
      return;
    }
    if (mode() === "shadow") {
      const txns = day.hourly.flatMap((h) => h.data);
      const diff = [...diffAgainstLive(cred.ccode, mmddyy, day.eod.data), ...diffTxnsAgainstLive(cred.ccode, mmddyy, txns)];
      return ack({ status: "shadow", diff });
    }
    log.info(`[CloudReprocess] Rebuilding ${cred.ccode} ${shift} (uid ${cred.uid}); terminal ownership trusted from the cloud`);
    return ack(rebuildDay(cred.ccode, mmddyy, day));
  } catch (err) {
    log.error(`[CloudReprocess] ${shift} failed:`, err);
    // Network trouble or a cloud 5xx: leave the day queued for the next poll.
    if (!err.status || (err.status >= 500 && err.status !== 501)) return;
    return ack({ status: "failed", error: String(err.message || err) }).catch(() => {});
  }
}

let running = false;
/** One poll: every paired account, every pending job day, oldest first, one at a time. */
async function runOnce(security, cloud = require("../services/ayalaCloud.service")) {
  if (mode() === "off" || running) return;
  running = true;
  try {
    for (const cred of security.cloudKeys()) {
      let jobs;
      try {
        ({ jobs } = await cloud.pending(cred, version));
      } catch (err) {
        log.warn(`[CloudReprocess] pending failed for uid ${cred.uid}: ${err.message}`);
        if (err.status === 401) security.rejectCloudKey(cred.uid);
        continue;
      }
      for (const job of jobs || []) {
        for (const shift of [...job.days].sort()) await runDay(cloud, cred, job, shift);
      }
    }
  } finally {
    running = false;
  }
}

let task = null;
function startCloudReprocessJob(security) {
  if (task) task.stop();
  task = cron.schedule("* * * * *", () => runOnce(security).catch((e) => log.error("[CloudReprocess]", e)));
  log.info(`[CloudReprocess] Poll scheduled (mode=${mode()})`);
}

module.exports = { startCloudReprocessJob, runOnce, diffAgainstLive, diffTxnsAgainstLive };
