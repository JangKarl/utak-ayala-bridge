const express = require("express");
const { body } = require("express-validator");
const { validationResult } = require("express-validator");
const log = require("electron-log");
const { aranetaStore } = require("../services/aranetaStore.service");
const { version: BRIDGE_VERSION } = require("../../package.json");

const router = express.Router();

const invalid = (req, res) => {
  const errors = validationResult(req);
  if (errors.isEmpty()) return false;
  res.status(400).json({ errors: errors.array() });
  return true;
};

const status = (req, res) => {
  const store = aranetaStore();
  res.json({
    status: "Server is running",
    bridge: "ayala-bridge",
    mall: "araneta",
    version: BRIDGE_VERSION,
    araneta: { folder: store.folder(), days: store.days(7) },
  });
};

router.get("/status", status);
router.get("/araneta/status", status);

// POST /araneta/transaction { day?, txns: [{ key, val }], config? }: a re-send
// replaces the earlier copy, and each call rewrites that day's file.
router.post(
  "/araneta/transaction",
  [
    body("day").optional().matches(/^\d{6}$/),
    body("txns").isArray({ min: 1 }),
    body("txns.*.key").matches(/^\d{9,11}$/),
    body("txns.*.val").isObject(),
    body("config").optional().isObject(),
  ],
  (req, res) => {
    if (invalid(req, res)) return;
    try {
      const store = aranetaStore();
      store.setConfig(req.body.config);
      const days = store.putTxns(req.body.txns, req.body.day);
      const problems = days.flatMap((d) => store.write(d).problems);
      res.json({ ok: true, saved: req.body.txns.length, days, problems });
    } catch (err) {
      log.error(`[Araneta] transaction failed: ${err.message}`);
      res.status(500).json({ error: "Could not save transaction" });
    }
  },
);

// POST /araneta/open { day, config? }: writes the day's file if it has none yet.
router.post(
  "/araneta/open",
  [body("day").matches(/^\d{6}$/), body("zCount").optional().isInt({ min: 1 }), body("config").optional().isObject()],
  (req, res) => {
    if (invalid(req, res)) return;
    try {
      const store = aranetaStore();
      store.setConfig(req.body.config);
      const rec = store.open(req.body.day, { zCount: req.body.zCount == null ? undefined : Number(req.body.zCount) });
      res.json({ ok: true, wrote: rec?.filename || null, problems: rec?.problems || [] });
    } catch (err) {
      log.error(`[Araneta] open failed: ${err.message}`);
      res.status(500).json({ error: "Could not open the day" });
    }
  },
);

// POST /araneta/close { day, oldGrandTotal?, zCount?, txns?, config? }: the full
// day's sales and the Z-reading's figures, then the final file and the Z flag.
router.post(
  "/araneta/close",
  [
    body("day").matches(/^\d{6}$/),
    body("oldGrandTotal").optional().isFloat(),
    body("zCount").optional().isInt({ min: 1 }),
    body("txns").optional().isArray(),
    body("txns.*.key").matches(/^\d{9,11}$/),
    body("txns.*.val").isObject(),
    body("config").optional().isObject(),
  ],
  (req, res) => {
    if (invalid(req, res)) return;
    try {
      const { day, oldGrandTotal, zCount, txns, config } = req.body;
      const store = aranetaStore();
      store.setConfig(config);
      if (txns?.length) store.putTxns(txns, day);
      const rec = store.close(day, {
        oldGrandTotal: oldGrandTotal == null ? undefined : Number(oldGrandTotal),
        zCount: zCount == null ? undefined : Number(zCount),
      });
      log.info(`[Araneta] close ${day}: ${rec.filename} + ${rec.flagFilename}`);
      res.json({ ok: true, file: rec.filename, flag: rec.flagFilename, newGrandTotal: rec.newGrandTotal, problems: rec.problems });
    } catch (err) {
      log.error(`[Araneta] close failed: ${err.message}`);
      res.status(500).json({ error: "Could not close the day" });
    }
  },
);

module.exports = router;
