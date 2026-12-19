const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { buildRecord } = require("../src/araneta/buildRecord");

// 2026-11-25 Manila: 09:00, 10:00, 11:00, 12:00
const T = (h) => String(1795536000 + h * 3600);
const item = (extra) => ({ title: "X", quantity: 1, _defaultVatType: "vatable", ...extra });
const DAY = [
  { key: T(9), val: { receiptNo: 11, paymentType: "Cash", payments: { Cash: 1120 }, total: 1120, items: [item({ price: 1120 })] } },
  { key: T(10), val: { receiptNo: 12, paymentType: "MasterCard", payments: { MasterCard: 448 }, total: 448, items: [item({ price: 560, discountSubtotal: 20, transactionDiscountType: "regular" })] } },
  { key: T(11), val: { receiptNo: 13, paymentType: "Cash", payments: { Cash: 2142.86 }, total: 2142.86, items: [item({ price: 3000, transactionDiscountType: "senior" })] } },
  { key: T(12), val: { receiptNo: 14, paymentType: "GCash", payments: { GCash: 0 }, total: 0, items: [item({ price: 200, voided: true })] } },
];
const fields = (rec) => rec.content.replace(/\r\n$/, "").split(",");
const f = (arr, n) => arr[n - 1];

test("record has 66 fields, CRLF, MMDDYYYY name and Araneta's field 65/66 order", () => {
  const rec = buildRecord({ day: "261125", txns: DAY, config: { mallCode: "GW", contractNumber: "1010000001160" }, oldGrandTotal: 1000, zCount: 3 });
  const a = fields(rec);
  assert.strictEqual(a.length, 66);
  assert.ok(rec.content.endsWith("\r\n"));
  assert.strictEqual(rec.filename, "11252026.txt");
  assert.strictEqual(rec.flagFilename, "Z11252026.FLG");
  assert.match(f(a, 65), /^\d{6}$/);
  assert.strictEqual(f(a, 66), "11252026");
  assert.deepStrictEqual([f(a, 1), f(a, 2), f(a, 3), f(a, 4), f(a, 5), f(a, 8)], ["GW", "1010000001160", "1", "OF2", "0", "0010"]);
});

test("formulas tie like Araneta's sample", () => {
  const a = fields(buildRecord({ day: "261125", txns: DAY, oldGrandTotal: 1000, zCount: 3 }));
  const n = (i) => Number(f(a, i));
  const TD = [10, 11, 12, 13, 14, 15].reduce((s, i) => s + n(i), 0);
  assert.strictEqual(n(12), 535.71); // senior: 20% of 3000 / 1.12
  assert.strictEqual(n(10), 112); // regular 20% of 560
  assert.strictEqual(n(29), +(n(35) + n(34) + TD).toFixed(2)); // GS = CaP + ChP + TD
  assert.strictEqual(n(6), +(n(7) + n(35) + n(34)).toFixed(2)); // NGT = OGT + CaP + ChP
  assert.strictEqual(n(22), +((n(32) / 1.12) * 0.12).toFixed(2)); // VAT
  assert.strictEqual(n(9), +(n(29) - n(22) - TD - n(45) - n(46) - n(23)).toFixed(2)); // NS
  assert.strictEqual(n(21), +(n(29) - TD - n(45) - n(46)).toFixed(2)); // TS
  assert.strictEqual(n(30), 200); // void kept out of sales
  assert.strictEqual(n(39), 448); // Mastercard
  assert.deepStrictEqual([n(47), n(48), n(49)], [11, 14, 4]);
  assert.deepStrictEqual([n(52), n(56)], [2, 1]); // cash / Mastercard transactions
  assert.strictEqual(n(64), 3);
});

test("store rewrites the file per sale, flags on close, carries the grand total", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "araneta-"));
  process.env.ARANETA_FOLDER = path.join(dir, "ARANETA");
  const { AranetaStore } = require("../src/services/aranetaStore.service");
  const store = new AranetaStore(path.join(dir, "state"));
  store.setConfig({ mallCode: "GW", startingGrandTotal: 500 });
  for (const d of store.putTxns([DAY[0]])) store.write(d);
  const file = path.join(process.env.ARANETA_FOLDER, "11252026.txt");
  assert.strictEqual(fields({ content: fs.readFileSync(file, "utf8") })[5], "1620.00");
  for (const d of store.putTxns([DAY[1]])) store.write(d);
  assert.strictEqual(fields({ content: fs.readFileSync(file, "utf8") })[5], "2068.00");
  assert.ok(!fs.existsSync(path.join(process.env.ARANETA_FOLDER, "Z11252026.FLG")));
  store.close("261125", { zCount: 7 });
  assert.ok(fs.existsSync(path.join(process.env.ARANETA_FOLDER, "Z11252026.FLG")));
  // Next day starts from the closed day's NGT and the next Z-count.
  assert.strictEqual(store.oldGrandTotalFor("261126"), 2068);
  assert.strictEqual(store.zCountFor("261126"), 8);
  fs.rmSync(dir, { recursive: true, force: true });
});

// utak-dev 2026-12-01, as stored: a cash Tea fully refunded, then a GCash Coffee; 10% service.
const REFUND_DAY = [
  { key: "1796110248", val: { items: [
    { _defaultVatType: "vatable", price: 80, quantity: 1, refundReason: "test", refunded: true, service: 10, serviceBasis: "vatExclusive", title: "Tea" },
    { _defaultVatType: "vatable", index: 0, price: 80, quantity: -1, refund: 1796110529, service: 10, serviceBasis: "vatExclusive", title: "Tea" },
  ], paymentReceived: 1000, paymentType: "Cash", receiptNo: 21, total: 0 } },
  { key: "1796110474", val: { items: [
    { _defaultVatType: "vatable", price: 100, quantity: 1, service: 10, serviceBasis: "vatExclusive", title: "Coffee" },
  ], paymentType: "gcash", receiptNo: 22, total: 108.93 } },
];

test("a refund nets out of tenders, sales and the grand total, like the POS Z", () => {
  const a = fields(buildRecord({ day: "261201", txns: REFUND_DAY, oldGrandTotal: 1881.33 }));
  const n = (i) => Number(f(a, i));
  assert.strictEqual(n(35), 0); // cash: the Tea's payment was refunded
  assert.strictEqual(n(38), 108.93); // GCash → other tender
  assert.strictEqual(n(6), 1990.26); // NGT = POS grand total (1881.33 + 0 + 108.93)
  assert.strictEqual(n(32), 100); // VAT-inclusive sales: Coffee only
  assert.strictEqual(n(45), 8.93); // service: Coffee only
  assert.strictEqual(n(29), 108.93); // GS
  assert.strictEqual(n(31), 87.14); // refund still reported
  assert.strictEqual(n(9), +(n(29) - n(22) - n(45)).toFixed(2)); // NS ties
  assert.deepStrictEqual([n(47), n(48), n(49), n(52)], [21, 22, 2, 0]);
});

test("Z-count counts up across days when the POS sends none", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "araneta-"));
  process.env.ARANETA_FOLDER = path.join(dir, "ARANETA");
  const { AranetaStore } = require("../src/services/aranetaStore.service");
  const store = new AranetaStore(path.join(dir, "state"));
  store.setConfig({ startingZCount: 5 });
  const z = ["261125", "261126", "261127"].map((d) => {
    store.putTxns([DAY[0]], d);
    return f(fields(store.close(d)), 64);
  });
  assert.deepStrictEqual(z, ["5", "6", "7"]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("no field is blank when the settings are missing", () => {
  const a = fields(buildRecord({ day: "261125", txns: DAY }));
  assert.deepStrictEqual(a.map((v, i) => (v === "" ? i + 1 : 0)).filter(Boolean), []);
  assert.deepStrictEqual([f(a, 1), f(a, 2), f(a, 63)], ["0", "0", "0"]);
});

// COIN rejected exactly these settings in a run of its own validator (ACI66, 2026-12-11).
test("flags the settings COIN's validator rejects", () => {
  const good = buildRecord({ day: "261125", txns: DAY, config: { mallCode: "GW", contractNumber: "1010000001223", outletNumber: 1, posNumber: 1, serialNumber: "41958DD312D2" } });
  assert.deepStrictEqual(good.problems, []);
  const bad = buildRecord({ day: "261125", txns: DAY, config: { outletNumber: "A1", posNumber: "POS-0001", serialNumber: "X".repeat(31) } });
  assert.deepStrictEqual(bad.problems.map((p) => p.split(" (")[0]), ["Field 5", "Field 62", "Field 63"]);
});

test("open writes the day's file before any sale, and never over the sales", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "araneta-"));
  process.env.ARANETA_FOLDER = path.join(dir, "ARANETA");
  const { AranetaStore } = require("../src/services/aranetaStore.service");
  const store = new AranetaStore(path.join(dir, "state"));
  store.setConfig({ mallCode: "GW", startingGrandTotal: 500 });
  const file = path.join(process.env.ARANETA_FOLDER, "11252026.txt");
  assert.strictEqual(store.open("261125").problems.length, 0);
  assert.strictEqual(fields({ content: fs.readFileSync(file, "utf8") })[5], "500.00");
  for (const d of store.putTxns([DAY[0]])) store.write(d);
  assert.strictEqual(store.open("261125"), null);
  assert.strictEqual(fields(store.open("261125", { zCount: 35 }))[63], "35");
  assert.strictEqual(fields({ content: fs.readFileSync(file, "utf8") })[5], "1620.00");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("an unreadable sale is skipped, and the rest of the day still builds", () => {
  const good = buildRecord({ day: "261125", txns: DAY });
  const rec = buildRecord({ day: "261125", txns: [...DAY, { key: T(5), val: "x" }] });
  assert.deepStrictEqual(rec.skipped, [T(5)]);
  assert.strictEqual(f(fields(rec), 29), f(fields(good), 29));
});
