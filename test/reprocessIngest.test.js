const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

/**
 * The reprocess path the POS routes and the cloud job share: raise, the
 * hourly-before-EOD gate, then the EOD that rebuilds and swaps the live file.
 */

// Swap TEMP_DIR/UPLOADS_DIR to scratch, as in test/tempDraftScan.test.js.
const constPath = require.resolve("../src/constants/ayala");
const realConstants = require(constPath);
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "ayala-ingest-"));
const TEMP_DIR = path.join(ROOT, "temp");
const UPLOADS_DIR = path.join(ROOT, "uploads");
fs.mkdirSync(TEMP_DIR, { recursive: true });
fs.mkdirSync(UPLOADS_DIR, { recursive: true });
require.cache[constPath].exports = {
  ...realConstants,
  TEMP_DIR,
  UPLOADS_DIR,
  STAGING_DIR: path.join(TEMP_DIR, ".staging"),
};

const ingest = require("../src/services/reprocessIngest.service");
const reprocessStateService = require("../src/services/reprocessState.service");

const CCCODE = "84106000000001070";
const MMDDYY = "080426";

function eod(over = {}) {
  return {
    CCCODE,
    MERCHANT_NAME: "MAMONAKU KOHI",
    TER_NO: "001",
    TRN_DATE: "2026-08-04",
    NO_TRN: "1",
    GROSS_SLS: "100.00",
    OLD_GRNTOT: "0.00",
    NEW_GRNTOT: "100.00",
    ...over,
  };
}

function sale(over = {}) {
  return {
    CCCODE,
    MERCHANT_NAME: "MAMONAKU KOHI",
    TRN_DATE: "2026-08-04",
    CDATE: "2026-08-04",
    TRN_TIME: "20:45",
    TER_NO: "001",
    TRANSACTION_NO: "7904",
    GROSS_SLS: "378.00",
    SLS_FLAG: "S",
    ...over,
  };
}

const liveGross = () =>
  fs
    .readFileSync(ingest.liveEodPath(CCCODE, MMDDYY), "utf-8")
    .split(/\r?\n/)
    .find((l) => l.startsWith("GROSS_SLS,"));

test("a reprocess rebuilds the day and swaps it into the live file", () => {
  assert.strictEqual(ingest.ingestEndOfDay([eod()]).status, 200);
  assert.match(liveGross(), /^GROSS_SLS,100\.00/);

  const raised = ingest.raiseReprocess({ ccode: CCCODE, mmddyy: MMDDYY, byTerNo: "001" });
  assert.strictEqual(raised.status, 200);
  assert.deepStrictEqual(raised.body.pendingTerNos, ["001"]);
  assert.ok(fs.existsSync(ingest.stagingEodPath(CCCODE, MMDDYY)));

  // EOD with sales but no regenerated hourly is refused; live stays as it was.
  const gated = ingest.ingestEndOfDay([eod({ GROSS_SLS: "378.00" })]);
  assert.strictEqual(gated.status, 409);
  assert.match(liveGross(), /^GROSS_SLS,100\.00/);

  assert.strictEqual(ingest.ingestHourly({ date: "260804", hour: "20", data: [sale()] }).status, 200);
  const done = ingest.ingestEndOfDay([eod({ GROSS_SLS: "378.00", NEW_GRNTOT: "378.00" })]);
  assert.strictEqual(done.status, 200);

  assert.match(liveGross(), /^GROSS_SLS,378\.00/);
  assert.strictEqual(reprocessStateService.getState({ ccode: CCCODE, mmddyy: MMDDYY }).inProgress, false);
  assert.ok(!fs.existsSync(ingest.stagingEodPath(CCCODE, MMDDYY)));
});

test("bad EOD input comes back as a 400, not a throw", () => {
  assert.strictEqual(ingest.ingestEndOfDay([{ TER_NO: "001" }]).status, 400);
  assert.strictEqual(ingest.ingestEndOfDay([eod({ TRN_DATE: "nope" })]).status, 400);
});
