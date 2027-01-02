const fs = require("fs");
const path = require("path");
const moment = require("moment-timezone");
const log = require("electron-log");
const { TEMP_DIR, TIMEZONE } = require("../constants/ayala");
const { atomicWriteFile } = require("../utils");
const { buildRecord } = require("../araneta/buildRecord");

const DEFAULT_FOLDER = "C:\\ARANETA";
const KEEP_DAYS = 45;
const refundMarks = (val) =>
  Object.values(val?.items || {}).filter((i) => i && (i.refunded || i.refund || i.voided)).length;

// The day's sales on this PC; every sale rewrites MMDDYYYY.txt in COIN's folder
// and the close adds Z<MMDDYYYY>.FLG. state.json: { config, days: { YYMMDD: {...} } }
class AranetaStore {
  constructor(dir = process.env.ARANETA_STATE_DIR || path.join(TEMP_DIR, "araneta"), now = () => Date.now()) {
    this.now = now;
    this.txnDir = path.join(dir, "txns");
    this.statePath = path.join(dir, "state.json");
    fs.mkdirSync(this.txnDir, { recursive: true });
    this.state = { config: {}, days: {} };
    try {
      Object.assign(this.state, JSON.parse(fs.readFileSync(this.statePath, "utf8")));
    } catch (_) {
      /* first run */
    }
  }

  folder() {
    return process.env.ARANETA_FOLDER || DEFAULT_FOLDER;
  }

  save() {
    atomicWriteFile(this.statePath, JSON.stringify(this.state, null, 2));
  }

  day(d) {
    if (!this.state.days[d]) this.state.days[d] = {};
    return this.state.days[d];
  }

  static dayOf(txnKey) {
    return moment.unix(Number(txnKey)).tz(TIMEZONE).format("YYMMDD");
  }

  /** The sender always sends every set value, so one missing here was cleared in the back office. */
  setConfig(config) {
    if (!config || typeof config !== "object" || !Object.keys(config).length) return;
    this.state.config = { ...config };
    this.save();
  }

  /** Appends sales; the latest copy of a transaction wins (refunds, voids). */
  putTxns(txns, d) {
    const byDay = {};
    for (const { key, val } of txns) {
      const day = d || AranetaStore.dayOf(key);
      byDay[day] = (byDay[day] || "") + JSON.stringify({ key: String(key), val }) + "\n";
    }
    // Flushed because the POS drops its copy on our OK; the leading newline ends a line torn by a power cut.
    for (const [day, lines] of Object.entries(byDay))
      fs.appendFileSync(path.join(this.txnDir, `${day}.jsonl`), "\n" + lines, { flush: true });
    return Object.keys(byDay);
  }

  txnList(d) {
    let raw = "";
    try {
      raw = fs.readFileSync(path.join(this.txnDir, `${d}.jsonl`), "utf8");
    } catch (_) {
      return [];
    }
    const byKey = new Map();
    for (const line of raw.split("\n")) {
      if (!line) continue;
      try {
        const t = JSON.parse(line);
        // An offline tablet can re-send its copy from before another tablet's refund.
        if (refundMarks(t.val) >= refundMarks(byKey.get(t.key))) byKey.set(t.key, t.val);
      } catch (_) {
        /* torn last line after a power cut */
      }
    }
    return [...byKey].map(([key, val]) => ({ key, val }));
  }

  /** UTAK's own total plus the starting one; otherwise carry the previous day's new grand total. */
  oldGrandTotalFor(d) {
    const starting = Number(this.state.config.startingGrandTotal) || 0;
    const own = this.state.days[d]?.oldGrandTotal;
    if (typeof own === "number") return own + starting;
    const prev = Object.keys(this.state.days)
      .filter((k) => k < d && typeof this.state.days[k].newGrandTotal === "number")
      .sort()
      .pop();
    if (prev) return this.state.days[prev].newGrandTotal;
    return starting;
  }

  zCountFor(d) {
    const own = this.state.days[d]?.zCount;
    if (own && this.state.days[d].flaggedAt) return own; // already sent as final
    const prev = Object.keys(this.state.days)
      .filter((k) => k < d && this.state.days[k].zCount)
      .sort()
      .pop();
    if (!prev) return own || Number(this.state.config.startingZCount) || 1;
    // The POS counts shifts, so a day without one would repeat the last Z-count.
    return Math.max(own || 0, this.state.days[prev].zCount + 1);
  }

  /** COIN sends an unflagged day as a forced EOD once a later file exists, so flag those first. */
  closeEarlier(d) {
    for (const k of Object.keys(this.state.days).sort()) {
      const day = this.state.days[k];
      // flaggedAt, not closedAt: a write that failed partway must be tried again.
      if (k < d && (day?.writtenAt || day?.closedAt) && !day.flaggedAt) this.close(k);
    }
  }

  /** Rebuilds day d's file in the COIN folder; adds the Z flag once closed. */
  write(d) {
    this.closeEarlier(d);
    const rec = buildRecord({
      day: d,
      txns: this.txnList(d),
      config: this.state.config,
      oldGrandTotal: this.oldGrandTotalFor(d),
      zCount: this.zCountFor(d),
    });
    const folder = this.folder();
    fs.mkdirSync(folder, { recursive: true });
    atomicWriteFile(path.join(folder, rec.filename), rec.content);
    const day = this.day(d);
    if (day.closedAt) {
      // ponytail: empty flag file; the guide gives no content for it.
      atomicWriteFile(path.join(folder, rec.flagFilename), "");
      day.flaggedAt ??= this.now();
    }
    // Keep the Z-count used, so the next day counts up from it even if the POS never sends one.
    Object.assign(day, { newGrandTotal: rec.newGrandTotal, zCount: rec.zCount, writtenAt: this.now(), txnCount: rec.txnCount, problems: rec.problems });
    this.save();
    log.info(`[Araneta] wrote ${rec.filename} (${rec.txnCount} sales)${day.closedAt ? " + flag" : ""}`);
    if (rec.skipped.length) log.error(`[Araneta] ${rec.filename}: skipped unreadable sales ${rec.skipped.join(", ")}`);
    if (rec.problems.length) log.error(`[Araneta] COIN will reject ${rec.filename}: ${rec.problems.join("; ")}`);
    return rec;
  }

  /** POS opened: today's file exists from the start, so COIN has one to send every hour. */
  open(d, { zCount } = {}) {
    const day = this.day(d);
    if (zCount && !day.closedAt) day.zCount = zCount;
    return day.writtenAt && !zCount ? null : this.write(d);
  }

  close(d, { oldGrandTotal, zCount } = {}) {
    const day = this.day(d);
    if (typeof oldGrandTotal === "number") day.oldGrandTotal = oldGrandTotal;
    if (zCount && !day.flaggedAt) day.zCount = zCount;
    day.closedAt = this.now();
    this.save();
    const rec = this.write(d);
    this.prune();
    return rec;
  }

  /** Last n days for the window and /status. */
  days(n = 7) {
    return Object.entries(this.state.days)
      .sort(([a], [b]) => (a < b ? 1 : -1))
      .slice(0, n)
      .map(([d, v]) => ({ day: d, ...v }));
  }

  prune(now = this.now()) {
    const cutoff = moment(now).tz(TIMEZONE).subtract(KEEP_DAYS, "days").format("YYMMDD");
    for (const f of fs.readdirSync(this.txnDir)) {
      if (f.slice(0, 6) < cutoff) fs.rmSync(path.join(this.txnDir, f), { force: true });
    }
    // The newest day stays: it seeds the next Old Grand Total and Z-count.
    const keys = Object.keys(this.state.days).sort();
    for (const d of keys.slice(0, -1)) if (d < cutoff) delete this.state.days[d];
    this.save();
  }
}

let instance = null;
const aranetaStore = () => (instance ||= new AranetaStore());

module.exports = { AranetaStore, aranetaStore };
