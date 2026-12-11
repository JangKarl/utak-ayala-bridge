const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

/** The Araneta cloud reprocess poll against a fake fun: rebuild, refusals, and retries. */
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "araneta-cloud-"));
process.env.ARANETA_FOLDER = path.join(ROOT, "ARANETA");
const { AranetaStore } = require("../src/services/aranetaStore.service");
const { runOnce } = require("../src/jobs/aranetaCloudReprocess.job");

const T = (h) => String(1795536000 + h * 3600); // 2026-11-25 Manila
const sale = (h, total) => ({ key: T(h), val: { receiptNo: h, paymentType: "Cash", payments: { Cash: total }, total,
  items: [{ title: "X", quantity: 1, price: total, _defaultVatType: "vatable" }] } });
const config = { mallCode: "GW", contractNumber: "1010000001223", outletNumber: "0", posNumber: "1", serialNumber: "SN1" };
const cred = { uid: "U1", key: "k".repeat(64) };
const security = { cloudKeys: () => [cred], rejected: [], rejectCloudKey(uid) { this.rejected.push(uid); } };

function fakeCloud(days, { failDownload } = {}) {
  const acks = [];
  return {
    acks,
    pending: async () => ({ jobs: [{ id: "J1", days: Object.keys(days) }] }),
    download: async (_c, shift) => {
      if (failDownload) throw Object.assign(new Error("download: boom"), { status: failDownload });
      return days[shift];
    },
    ack: async (_c, a) => acks.push(a),
  };
}

test("rebuilds each day's file and Z flag from the cloud, then acks done", async () => {
  const store = new AranetaStore(fs.mkdtempSync(path.join(ROOT, "s-")));
  const cloud = fakeCloud({ 261125: { shift: "261125", txns: [sale(9, 1120), sale(10, 448)], oldGrandTotal: 1000, zCount: 7, config } });
  await runOnce(security, cloud, store);
  assert.deepStrictEqual(cloud.acks, [{ job: "J1", shift: "261125", status: "done" }]);
  const line = fs.readFileSync(path.join(process.env.ARANETA_FOLDER, "11252026.txt"), "utf8").split(",");
  const f = (n) => line[n - 1]; // fields 1, 2, 6 NGT, 7 OGT, 64 Z-count
  assert.deepStrictEqual([f(1), f(2), Number(f(6)), Number(f(7)), Number(f(64))], ["GW", "1010000001223", 2568, 1000, 7]);
  assert.ok(fs.existsSync(path.join(process.env.ARANETA_FOLDER, "Z11252026.FLG")));
});

test("a day COIN would reject is acked failed with the field", async () => {
  const store = new AranetaStore(fs.mkdtempSync(path.join(ROOT, "s-")));
  const cloud = fakeCloud({ 261125: { shift: "261125", txns: [sale(9, 100)], config: { ...config, posNumber: "POS-0001" } } });
  await runOnce(security, cloud, store);
  assert.strictEqual(cloud.acks[0].status, "failed");
  assert.match(cloud.acks[0].error, /Field 62 \(POS Number\)/);
});

test("a cloud 5xx leaves the day queued; a 4xx fails it", async () => {
  const store = new AranetaStore(fs.mkdtempSync(path.join(ROOT, "s-")));
  const busy = fakeCloud({ 261125: null }, { failDownload: 503 });
  await runOnce(security, busy, store);
  assert.deepStrictEqual(busy.acks, []);
  const gone = fakeCloud({ 261125: null }, { failDownload: 403 });
  await runOnce(security, gone, store);
  assert.strictEqual(gone.acks[0].status, "failed");
});
