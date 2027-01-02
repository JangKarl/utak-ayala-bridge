const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

/** The cloud reprocess poll against a fake fun: rebuild, shadow diff, and the refusals. */

// Swap TEMP_DIR/UPLOADS_DIR to scratch, as in test/tempDraftScan.test.js.
const constPath = require.resolve("../src/constants/ayala");
const realConstants = require(constPath);
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "ayala-cloud-"));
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
const { runOnce } = require("../src/jobs/ayalaCloudReprocess.job");

const CCCODE = "84106000000001070";
const MMDDYY = "080426";
const SHIFT = "260804";
const cred = { uid: "U1", key: "k".repeat(64), ccode: CCCODE };
const rejected = [];
const security = { cloudKeys: () => [cred], rejectCloudKey: (uid) => rejected.push(uid) };

const eod = (over = {}) => ({
  CCCODE, MERCHANT_NAME: "MAMONAKU KOHI", TER_NO: "001", TRN_DATE: "2026-08-04",
  NO_TRN: "1", GROSS_SLS: "378.00", OLD_GRNTOT: "0.00", NEW_GRNTOT: "378.00", ...over,
});
const sale = {
  CCCODE, MERCHANT_NAME: "MAMONAKU KOHI", TRN_DATE: "2026-08-04", CDATE: "2026-08-04",
  TRN_TIME: "20:45", TER_NO: "001", TRANSACTION_NO: "7904", GROSS_SLS: "378.00", SLS_FLAG: "S",
  items: [{ QTY: 1, ITEMCODE: "LATTE", PRICE: "378.00", LDISC: "0.00" }],
};

function fakeCloud(day) {
  const acks = [];
  return {
    acks,
    pending: async () => ({ jobs: [{ id: "J1", days: [SHIFT] }] }),
    download: async () => day,
    ack: async (_c, a) => acks.push(a),
  };
}
const liveGross = () =>
  fs.readFileSync(ingest.liveEodPath(CCCODE, MMDDYY), "utf-8").split(/\r?\n/).find((l) => l.startsWith("GROSS_SLS,"));
const day = (over = {}) => ({
  hourly: [{ date: SHIFT, hour: "20", ter_no: "001", data: [sale] }],
  eod: { data: [eod()] },
  missingCounter: [],
  ...over,
});

test("off mode never calls the cloud", async () => {
  delete process.env.AYALA_CLOUD_REPROCESS;
  const cloud = fakeCloud(day());
  cloud.pending = async () => assert.fail("polled while off");
  await runOnce(security, cloud);
});

test("shadow reports the difference against live and writes nothing", async () => {
  assert.strictEqual(ingest.ingestEndOfDay([eod({ GROSS_SLS: "100.00", NEW_GRNTOT: "100.00" })]).status, 200);
  process.env.AYALA_CLOUD_REPROCESS = "shadow";
  const cloud = fakeCloud(day());
  await runOnce(security, cloud);
  assert.deepStrictEqual(cloud.acks, [
    {
      job: "J1",
      shift: SHIFT,
      status: "shadow",
      diff: [
        { ter: "001", field: "GROSS_SLS", live: "100.00", cloud: "378.00" },
        { ter: "001", trn: "7904", field: "*", live: null, cloud: "missing from live" },
      ],
    },
  ]);
  assert.match(liveGross(), /^GROSS_SLS,100\.00/);
});

test("on rebuilds the day into the live file and acks done", async () => {
  process.env.AYALA_CLOUD_REPROCESS = "on";
  const cloud = fakeCloud(day());
  await runOnce(security, cloud);
  assert.deepStrictEqual(cloud.acks, [{ job: "J1", shift: SHIFT, status: "done" }]);
  assert.match(liveGross(), /^GROSS_SLS,378\.00/);
  assert.ok(!fs.existsSync(ingest.stagingEodPath(CCCODE, MMDDYY)));
});

test("per-transaction shadow: zero diff against what on wrote, then field, item and extra-row diffs", async () => {
  process.env.AYALA_CLOUD_REPROCESS = "shadow";
  const same = fakeCloud(day());
  await runOnce(security, same);
  assert.deepStrictEqual(same.acks[0].diff, []);

  const changed = { ...sale, CASH_SLS: "378.00", items: [{ ...sale.items[0], QTY: 2 }] };
  const other = { ...sale, TRANSACTION_NO: "7905" };
  const cloud = fakeCloud(day({ hourly: [{ date: SHIFT, hour: "20", data: [changed, other] }] }));
  await runOnce(security, cloud);
  assert.deepStrictEqual(cloud.acks[0].diff, [
    { ter: "001", trn: "7904", field: "CASH_SLS", live: "0.00", cloud: "378.00" },
    { ter: "001", trn: "7904", field: "items", live: "1.000|LATTE|378.00|0.00", cloud: "2.000|LATTE|378.00|0.00" },
    { ter: "001", trn: "7905", field: "*", live: null, cloud: "missing from live" },
  ]);

  const none = fakeCloud(day({ hourly: [] }));
  await runOnce(security, none);
  assert.deepStrictEqual(none.acks[0].diff, [{ ter: "001", trn: "7904", field: "*", live: "not in cloud", cloud: null }]);
});

test("two terminals in the same hour land in their own per-transaction files", async () => {
  process.env.AYALA_CLOUD_REPROCESS = "on";
  const t2 = { ...sale, TER_NO: "002", TRANSACTION_NO: "12" };
  const two = day({
    hourly: [
      { date: SHIFT, hour: "20", data: [sale] },
      { date: SHIFT, hour: "20", data: [t2] },
    ],
    eod: { data: [eod(), eod({ TER_NO: "002" })] },
  });
  const cloud = fakeCloud(two);
  await runOnce(security, cloud);
  assert.strictEqual(cloud.acks[0].status, "done");
  const files = fs.readdirSync(UPLOADS_DIR).filter((n) => n.startsWith(CCCODE + MMDDYY)).sort();
  assert.deepStrictEqual(files, [`${CCCODE}${MMDDYY}001_007904.csv`, `${CCCODE}${MMDDYY}002_000012.csv`]);

  process.env.AYALA_CLOUD_REPROCESS = "shadow";
  const check = fakeCloud(two);
  await runOnce(security, check);
  assert.deepStrictEqual(check.acks[0].diff, []);
});

test("a day with unnumbered sales or another store's data fails without touching live", async () => {
  process.env.AYALA_CLOUD_REPROCESS = "on";
  for (const bad of [day({ missingCounter: ["-Nabc"] }), day({ eod: { data: [eod({ CCCODE: "999", GROSS_SLS: "1.00" })] } })]) {
    const cloud = fakeCloud(bad);
    await runOnce(security, cloud);
    assert.strictEqual(cloud.acks[0].status, "failed");
  }
  assert.match(liveGross(), /^GROSS_SLS,378\.00/);
});

test("a key the cloud refuses is flagged so the POS hands over a new one", async () => {
  process.env.AYALA_CLOUD_REPROCESS = "on";
  const cloud = fakeCloud(day());
  cloud.pending = async () => { throw Object.assign(new Error("pending: HTTP 401"), { status: 401 }); };
  await runOnce(security, cloud);
  assert.deepStrictEqual(rejected, ["U1"]);
});
