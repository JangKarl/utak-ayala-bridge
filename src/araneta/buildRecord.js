const moment = require("moment-timezone");
const Transaction = require("../acc-core/models/Transaction");

const MP = 100; // amounts in the models are centavos
const TZ = "Asia/Manila";

const r2 = (n) => Math.round(n * 100) / 100;
const money = (n) => r2(n).toFixed(2);
// The record is comma-delimited and must not carry blanks or stray commas (unset = 0, manual 5.3).
const text = (v, dflt) => {
  const s = String(v ?? "").replace(/,/g, " ").trim();
  return s || String(dflt);
};

// COIN's record structure ACI66 (Araneta's CoinClient.ser): COIN rejects the whole file on any miss.
const COIN_STRUCTURE = ["string10", "string20", "long10", "string10", "long10", "float16", "float16", "string6",
  ...Array(38).fill("float16"), ...Array(15).fill("long10"), "string5", "string30", "long10", "time", "date"];
const COIN_FIELDS = { 1: "Mall Code", 2: "Contract Number", 3: "Open Field 3", 4: "Open Field 4", 5: "Outlet Number", 8: "Sales Type", 62: "POS Number", 63: "Serial Number" };

/** What COIN's validator would reject in this record, one line per field. */
function coinProblems(fields) {
  return fields.flatMap((raw, i) => {
    const v = String(raw);
    const [, type, len] = COIN_STRUCTURE[i].match(/^([a-z]+)(\d*)/);
    const ok = type === "string" ? v.length <= len
      : type === "long" ? /^-?\d+$/.test(v) && v.length <= len
      : type === "float" ? Number.isFinite(Number(v)) && v.length <= len
      : true;
    const kind = type === "string" ? `at most ${len} characters` : `a number of at most ${len} digits`;
    return ok ? [] : [`Field ${i + 1}${COIN_FIELDS[i + 1] ? ` (${COIN_FIELDS[i + 1]})` : ""} must be ${kind}: "${v}"`];
  });
}

const DISCOUNT_FIELDS = ["RD", "ED", "SCD", "VD", "PWD", "OD"];
const TENDERS = ["GC", "DEBIT", "OTHER", "MC", "VISA", "AMEX", "DINERS", "JCB", "CARD"];

/** POS discount type → Araneta field (fields 10-15). Lessee-initiated = RD. */
function discountField(type, map = {}) {
  const t = String(type || "").toLowerCase().replace(/[\s_-]/g, "");
  if (map[t]) return map[t];
  if (t === "senior") return "SCD";
  if (t === "pwd") return "PWD";
  if (t === "employee" || t === "staff") return "ED";
  if (t === "vip") return "VD";
  if (["naac", "soloparent", "diplomat", "medalofvalor", "mallpromo", "malldiscount", "malldisc", "coupon"].includes(t)) {
    return "OD";
  }
  return "RD";
}

/** POS payment type → Araneta tender (fields 35-44). Unknown non-cash = Other Tender. */
function tenderField(type, map = {}) {
  const t = String(type || "").toLowerCase().replace(/\s+/g, "");
  if (map[t]) return map[t];
  if (t === "cash") return "CASH";
  if (t === "gcexcess") return null; // overpayment kept by the store, not a sale
  if (t === "giftcard" || t === "giftcheck" || t === "gc") return "GC";
  if (["debit", "masterdebit", "visadebit", "debitcard"].includes(t)) return "DEBIT";
  if (t === "mastercard" || t === "mastercredit") return "MC";
  if (t === "visa" || t === "visacredit") return "VISA";
  if (t === "amex" || t === "americanexpress") return "AMEX";
  if (t === "diners" || t === "dinersclub") return "DINERS";
  if (t === "jcb") return "JCB";
  if (t === "card" || t === "credit" || t === "creditcard") return "CARD";
  return "OTHER";
}

// One 66-field LSMS record for a day (YYMMDD). Gross and grand totals come from
// payments, VAT-inclusive and non-VAT sales from items, as in Araneta's sample.
function buildRecord({ day, txns, config = {}, oldGrandTotal = 0, zCount = 1 }) {
  const disc = Object.fromEntries(DISCOUNT_FIELDS.map((f) => [f, 0]));
  const tender = { CASH: 0, ...Object.fromEntries(TENDERS.map((f) => [f, 0])) };
  const tenderCount = { CASH: 0, ...Object.fromEntries(TENDERS.map((f) => [f, 0])) };
  let vs = 0;
  let nvs = 0;
  let svc = 0;
  let voidAmt = 0;
  let refundAmt = 0;
  let first = Infinity;
  let last = -Infinity;
  let lastKey = 0;
  const dMap = config.discountMap || {};
  const tMap = config.tenderMap || {};

  const skipped = [];
  for (const { key, val } of txns) {
    if (!val) continue;
    let $txn, items, pays;
    try {
      $txn = new Transaction({ key, val });
      items = $txn.items.filter(Boolean);
      pays = $txn.payments.filter((p) => p.value > 0);
    } catch (_) {
      // One unreadable sale must not stop the day's file; the store logs it.
      skipped.push(String(key));
      continue;
    }
    // Refund lines stay in, negative, so a refund nets out the way the POS Z does it.
    const sales = items.filter((i) => !i.original?.voided);
    for (const i of items) {
      if (i.original?.voided) voidAmt += Math.abs(i.total) / MP;
      else if (i.original?.refund) refundAmt += Math.abs(i.total) / MP;
    }

    const receiptNo = Number(val.receiptNo);
    if (Number.isFinite(receiptNo) && receiptNo > 0) {
      first = Math.min(first, receiptNo);
      last = Math.max(last, receiptNo);
    }
    lastKey = Math.max(lastKey, Number(key) || 0);
    if (!sales.length) continue;

    for (const i of sales) {
      const sign = i.original?.refund ? -1 : 1;
      for (const part of i._parts?.values ? Object.values(i._parts.values) : [i]) {
        svc += (sign * Math.abs(part.service ?? 0)) / MP;
        const net = (sign * Math.abs(part.netSales ?? 0)) / MP;
        if (part.vatType === "vatable") vs += net;
        else nvs += net; // vatExempt and zeroVat share field 33
      }
      if (i.itmDiscount && i.itmDiscType) disc[discountField(i.itmDiscType, dMap)] += (sign * Math.abs(i.itmDiscount)) / MP;
      if (i.txnDiscount && i.txnDiscType) disc[discountField(i.txnDiscType, dMap)] += (sign * Math.abs(i.txnDiscount)) / MP;
      if (i.original?.paxDiscount && i._parts?.values) {
        for (const [type, part] of Object.entries(i._parts.values)) {
          if (part.discount) disc[discountField(type, dMap)] += (sign * Math.abs(part.discount)) / MP;
        }
      }
    }

    // A refund or void zeroes the stored payments: credit kept items to the main tender.
    // ponytail: a split payment with a partial refund lands on one tender.
    const kept = sales.reduce((s, i) => s + i.total, 0) / MP;
    const touched = items.some((i) => i.original?.voided || i.original?.refund || i.original?.refunded);
    const lines = !touched && pays.length
      ? pays.map((p) => [p.type, p.value / MP])
      : [[pays[0]?.type || $txn.paymentType, kept]];
    const seen = new Set();
    for (const [type, amount] of lines) {
      const f = tenderField(type, tMap);
      if (!f || amount <= 0) continue;
      tender[f] += amount;
      if (!seen.has(f)) tenderCount[f]++;
      seen.add(f);
    }
  }

  const TD = r2(DISCOUNT_FIELDS.reduce((s, f) => s + r2(disc[f]), 0));
  const CaP = r2(tender.CASH);
  const ChP = r2(TENDERS.reduce((s, f) => s + r2(tender[f]), 0));
  const VS = r2(vs);
  const NVS = r2(nvs);
  const SC = r2(svc);
  const OC = 0;
  const OT = 0;
  const GS = r2(CaP + ChP + TD);
  const VAT = r2((VS / 1.12) * 0.12);
  const NS = r2(GS - VAT - TD - SC - OC - OT);
  const TS = r2(GS - TD - SC - OC);
  const OGT = r2(oldGrandTotal);
  const NGT = r2(OGT + CaP + ChP);
  const FT = first === Infinity ? 0 : first;
  const LT = last === -Infinity ? 0 : last;
  const date = moment.tz(day, "YYMMDD", TZ);
  const at = lastKey ? moment.unix(lastKey).tz(TZ) : date.clone().startOf("day");

  const fields = [
    text(config.mallCode, 0), // 1
    text(config.contractNumber, 0), // 2
    text(config.openField3, 1), // 3
    text(config.openField4, "OF2"), // 4
    text(config.outletNumber, 0), // 5
    money(NGT), // 6
    money(OGT), // 7
    text(config.salesType, "0010"), // 8
    money(NS), // 9
    ...DISCOUNT_FIELDS.map((f) => money(disc[f])), // 10-15
    money(0), money(0), money(0), money(0), money(0), // 16-20 open fields
    money(TS), // 21
    money(VAT), // 22
    money(OT), // 23
    money(0), money(0), money(0), money(0), money(0), // 24-28 adjustments
    money(GS), // 29
    money(voidAmt), // 30
    money(refundAmt), // 31
    money(VS), // 32
    money(NVS), // 33
    money(ChP), // 34
    money(CaP), // 35
    ...["GC", "DEBIT", "OTHER", "MC", "VISA", "AMEX", "DINERS", "JCB", "CARD"].map((f) => money(tender[f])), // 36-44
    money(SC), // 45
    money(OC), // 46
    FT, // 47
    LT, // 48
    FT ? LT - FT + 1 : 0, // 49
    FT, // 50 beginning invoice
    LT, // 51 ending invoice
    ...["CASH", "GC", "DEBIT", "OTHER", "MC", "VISA", "AMEX", "DINERS", "JCB", "CARD"].map((f) => tenderCount[f]), // 52-61
    text(config.posNumber, 1), // 62
    text(config.serialNumber, 0), // 63
    zCount, // 64
    at.format("HHmmss"), // 65 time (Araneta's sample: field 65 is the time)
    date.format("MMDDYYYY"), // 66 date
  ];

  return {
    filename: `${date.format("MMDDYYYY")}.txt`,
    flagFilename: `Z${date.format("MMDDYYYY")}.FLG`,
    content: fields.join(",") + "\r\n",
    newGrandTotal: NGT,
    zCount,
    txnCount: txns.length,
    skipped,
    problems: coinProblems(fields),
  };
}

module.exports = { buildRecord, coinProblems, discountField, tenderField };
