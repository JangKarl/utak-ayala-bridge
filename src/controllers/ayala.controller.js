const log = require("electron-log");
const ayalaService = require("../services/ayala.service");
const eodLockService = require("../services/eodLock.service");
const terminalRegistryService = require("../services/terminalRegistry.service");
const reprocessStateService = require("../services/reprocessState.service");
const reprocessIngest = require("../services/reprocessIngest.service");
const { validationResult } = require("express-validator");
const { version: BRIDGE_VERSION } = require("../../package.json");

function readDeviceIdentity(req) {
  const src = req.method === "GET" ? req.query || {} : req.body || {};
  return {
    ccode: src.ccode,
    terNo: src.ter_no,
    deviceId: src.device_id,
    uid: src.uid || null,
    deviceName: src.device_name || null,
  };
}

function touchDevice(req, context) {
  const { ccode, terNo, deviceId, uid, deviceName } = readDeviceIdentity(req);
  if (!ccode || !terNo || !deviceId) return null;

  try {
    const result = terminalRegistryService.touch({
      ccode,
      terNo,
      deviceId,
      uid,
      deviceName,
    });
    if (!result.ok && result.conflict) {
      log.warn(
        `[${context}] TER_NO ${terNo} conflict on ccode=${ccode}: requested by device=${deviceId}, owned by device=${result.owner && result.owner.deviceId}.`,
      );
    }
    return result;
  } catch (err) {
    log.warn(`[${context}] Device presence update failed: ${err.message}`);
    return null;
  }
}

/**
 * Controller for handling Ayala API requests.
 */
class AyalaController {
  finalizeDueReprocesses() {
    return reprocessIngest.finalizeDueReprocesses();
  }

  /**
   * Returns the status of the server.
   *
   * @param {import('express').Request} req - Express request object.
   * @param {import('express').Response} res - Express response object.
   */
  getStatus(req, res) {
    res.json({
      status: "Server is running",
      bridge: "ayala-bridge",
      version: BRIDGE_VERSION,
      devices: terminalRegistryService.listDevices({ ccode: req.bridgeGrant?.ccode || null }),
    });
  }

  /**
   * Returns registered POS devices with online state and latest connection time.
   */
  getDevices(req, res) {
    const { ccode } = req.query || {};
    res.json({
      devices: terminalRegistryService.listDevices({ ccode: ccode || null }),
    });
  }

  /**
   * Processes the End of Day report request.
   *
   * @param {import('express').Request} req - Express request object.
   * @param {import('express').Response} res - Express response object.
   */
  handleEndOfDay(req, res) {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      log.error(`[EndOfDay] Validation failed:`, errors.array());
      return res.status(400).json({ errors: errors.array() });
    }

    // Record terminal presence and surface any TER_NO conflict at the point
    // the EOD column is written (generateEodFile upserts by TER_NO). No-op
    // unless the client sends device identity in the body; never hard-blocks
    // a compliance-critical EOD — it logs the conflict like heartbeat does.
    touchDevice(req, "EndOfDay");
    const { status, body } = reprocessIngest.ingestEndOfDay(req.body.data);
    res.status(status).json(body);
  }

  /**
   * Checks for previous EOD files.
   *
   * @param {import('express').Request} req - Express request object.
   * @param {import('express').Response} res - Express response object.
   */
  handleCheckPreviousEOD(req, res) {
    const { ccode, mmddyy } = req.body;

    if (!ccode || !mmddyy || mmddyy.length !== 6) {
      log.error("[CheckPreviousEOD] Missing or invalid CCCODE or MMDDYY");
      return res
        .status(400)
        .json({ error: "CCCODE and valid MMDDYY are required" });
    }

    try {
      log.info(
        `[CheckPreviousEOD] Checking for CCCODE: ${ccode} MMDDYY: ${mmddyy}`,
      );
      const matchingFiles = ayalaService.checkPreviousEOD(ccode, mmddyy);

      if (matchingFiles.length > 0) {
        log.info(`[CheckPreviousEOD] Found files: ${matchingFiles.join(", ")}`);
        return res.status(200).json({ exists: true, files: matchingFiles });
      } else {
        log.info(`[CheckPreviousEOD] No files found.`);
        return res.status(200).json({ exists: false, files: [] });
      }
    } catch (error) {
      log.error("[CheckPreviousEOD] Critical Error:", error);
      res.status(500).json({ error: "Internal Server Error" });
    }
  }

  /**
   * Processes an individual transaction request.
   *
   * @param {import('express').Request} req - Express request object.
   * @param {import('express').Response} res - Express response object.
   */
  handleTransaction(req, res) {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      log.error(`[Transaction] Validation failed:`, errors.array());
      return res.status(400).json({ errors: errors.array() });
    }

    try {
      touchDevice(req, "Transaction");
      const { data } = req.body;
      const trnNo = data.TRANSACTION_NO || "UNKNOWN_TRN";
      const grossSales = data.GROSS_SLS || "0.00";
      const itemsCount = data.items?.length || 0;

      log.info(
        `[Transaction] Processing TRN: ${trnNo} | Gross: ${grossSales} | Items: ${itemsCount}`,
      );

      const filename = ayalaService.appendTransaction(data);
      log.info(`[Transaction] Success: TRN ${trnNo} appended to ${filename}`);

      res.status(200).json({ message: "Transaction recorded", file: filename });
    } catch (error) {
      if (error.code === "TRN_NO_COLLISION") {
        // Not queueable: resending the identical payload collides identically.
        log.error(`[Transaction] TRANSACTION_NO collision: ${error.message}`);
        return res.status(409).json({ error: error.message, code: error.code });
      }
      log.error("[Transaction] Critical Error:", error);
      res.status(500).json({ error: "Internal Server Error" });
    }
  }

  /**
   * Processes consolidated hourly transactions.
   *
   * @param {import('express').Request} req - Express request object.
   * @param {import('express').Response} res - Express response object.
   */
  handleHourly(req, res) {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      log.error(`[Hourly] Validation failed:`, errors.array());
      return res.status(400).json({ errors: errors.array() });
    }

    touchDevice(req, "Hourly");
    const { date, hour, data } = req.body;
    const { status, body } = reprocessIngest.ingestHourly({ date, hour, data });
    res.status(status).json(body);
  }

  /**
   * Returns heartbeat response for passive health monitoring.
   * Devices should call this endpoint to verify connectivity to the bridge.
   *
   * @param {import('express').Request} req - Express request object.
   * @param {import('express').Response} res - Express response object.
   */
  heartbeat(req, res) {
    touchDevice(req, "Heartbeat");
    res.json({
      status: "alive",
      timestamp: new Date().toISOString(),
      devices: terminalRegistryService.listDevices({ ccode: req.bridgeGrant?.ccode || null }),
    });
  }

  /**
   * Claims the EOD lock for (CCCODE, MMDDYY). Idempotent for the same TER_NO.
   * If a different terminal already holds the lock, returns acquired:false
   * with that terminal's TER_NO so the caller can display "leader" info.
   *
   * @param {import('express').Request} req - Express request object.
   * @param {import('express').Response} res - Express response object.
   */
  startEod(req, res) {
    try {
      const { ccode, mmddyy, ter_no, device_id, uid, device_name } =
        req.body || {};
      if (!ccode || !mmddyy || mmddyy.length !== 6 || !ter_no) {
        log.error("[EodStart] Missing or invalid ccode/mmddyy/ter_no");
        return res
          .status(400)
          .json({ error: "ccode, mmddyy (6 chars), and ter_no are required" });
      }

      // Best-effort registry backfill so terminals provisioned before the
      // collision guard existed still get an owner recorded. A conflict is
      // logged but does NOT block the upload — rejecting /eod/start would
      // strand that terminal's sales. Hard enforcement lives at
      // /terminal/register (the POS setup modal).
      let terminalConflict = null;
      if (device_id) {
        try {
          const reg = terminalRegistryService.register({
            ccode,
            terNo: ter_no,
            deviceId: device_id,
            uid: uid || null,
          });
          if (!reg.ok && reg.conflict) {
            // Returned as well as logged: a duplicate TER_NO overwrites
            // another terminal's EOD column, and nobody reads the store PC.
            terminalConflict = {
              terNo: String(ter_no).trim().padStart(3, "0"),
              requestedBy: device_id,
              ownedBy: (reg.owner && reg.owner.deviceId) || null,
              ownerName: (reg.owner && reg.owner.deviceName) || null,
            };
            log.warn(
              `[EodStart] TER_NO ${ter_no} conflict on ccode=${ccode}: requested by device=${device_id}, owned by device=${reg.owner && reg.owner.deviceId}. Proceeding with upload anyway.`,
            );
          }
        } catch (regErr) {
          log.warn(
            `[EodStart] Registry backfill failed (non-fatal): ${regErr.message}`,
          );
        }
      }

      const result = eodLockService.claim({ ccode, mmddyy, terNo: ter_no });
      log.info(
        `[EodStart] ccode=${ccode} mmddyy=${mmddyy} terNo=${ter_no} -> acquired=${result.acquired} leader=${result.startedBy}`,
      );
      // Additive: older clients ignore it, the upload is never blocked by it.
      return res
        .status(200)
        .json(terminalConflict ? { ...result, terminalConflict } : result);
    } catch (error) {
      log.error("[EodStart] Critical Error:", error);
      return res.status(500).json({ error: "Internal Server Error" });
    }
  }

  /**
   * Returns lock + upload state for (CCCODE, MMDDYY) as seen by the calling
   * TER_NO. Terminals poll this to decide whether to block transactions.
   *
   * @param {import('express').Request} req - Express request object.
   * @param {import('express').Response} res - Express response object.
   */
  getEodStatus(req, res) {
    try {
      const { ccode, mmddyy, ter_no, device_id, uid, device_name } =
        req.query || {};
      if (!ccode) {
        return res.status(400).json({ error: "ccode is required" });
      }
      if (device_id && ter_no) {
        try {
          terminalRegistryService.register({
            ccode,
            terNo: ter_no,
            deviceId: device_id,
            uid: uid || null,
            deviceName: device_name || null,
          });
        } catch (regErr) {
          log.warn(
            `[EodStatus] Registry backfill failed (non-fatal): ${regErr.message}`,
          );
        }
      }
      if (!mmddyy) {
        const ter = ter_no ? String(ter_no).trim().padStart(3, "0") : null;
        const reprocessPending = reprocessStateService
          .listPending()
          .filter((entry) => entry.ccode === ccode)
          .map((entry) => ({
            ...entry,
            selfPending: ter ? entry.pendingTerNos.includes(ter) : false,
          }))
          .filter((entry) => !ter || entry.selfPending);

        return res.status(200).json({ reprocessPending });
      }
      if (String(mmddyy).length !== 6) {
        return res.status(400).json({ error: "mmddyy must be 6 chars" });
      }
      const result = eodLockService.status({ ccode, mmddyy, terNo: ter_no });
      const reprocess = reprocessStateService.getState({
        ccode,
        mmddyy,
        terNo: ter_no,
      });
      return res.status(200).json({ ...result, reprocess });
    } catch (error) {
      log.error("[EodStatus] Critical Error:", error);
      return res.status(500).json({ error: "Internal Server Error" });
    }
  }

  /**
   * Claims a store-wide-unique terminal number for a device. Hard-rejects with
   * HTTP 409 when a different device already owns the requested TER_NO for the
   * CCCODE, preventing the silent EOD-column overwrite that a duplicate TER_NO
   * would cause.
   *
   * @param {import('express').Request} req - Express request object.
   * @param {import('express').Response} res - Express response object.
   */
  registerTerminal(req, res) {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      log.error(`[TerminalRegister] Validation failed:`, errors.array());
      return res.status(400).json({ errors: errors.array() });
    }

    try {
      const { ccode, ter_no, device_id, uid, device_name, force } =
        req.body || {};
      const result = terminalRegistryService.register({
        ccode,
        terNo: ter_no,
        deviceId: device_id,
        uid: uid || null,
        deviceName: device_name || null,
        force: !!force,
      });

      if (!result.ok && result.conflict) {
        log.warn(
          `[TerminalRegister] CONFLICT ccode=${ccode} ter_no=${ter_no} requested by device=${device_id}, owned by device=${result.owner && result.owner.deviceId}`,
        );
        return res.status(409).json(result);
      }

      if (result.tookOverFrom) {
        log.warn(
          `[TerminalRegister] TAKEOVER ccode=${ccode} ter_no=${ter_no} device=${device_id} reassigned from device=${result.tookOverFrom.deviceId}`,
        );
      }

      log.info(
        `[TerminalRegister] ccode=${ccode} ter_no=${ter_no} device=${device_id} -> ok${
          result.tookOverFrom ? " (takeover)" : ""
        }`,
      );
      return res.status(200).json(result);
    } catch (error) {
      log.error("[TerminalRegister] Critical Error:", error);
      return res.status(500).json({ error: "Internal Server Error" });
    }
  }

  /**
   * Read-only check of whether a terminal number is free for a store. Used by
   * the POS setup modal to pre-validate before saving (no mutation).
   *
   * @param {import('express').Request} req - Express request object.
   * @param {import('express').Response} res - Express response object.
   */
  checkTerminal(req, res) {
    try {
      const { ccode, ter_no, device_id } = req.query || {};
      if (!ccode || !ter_no) {
        return res.status(400).json({ error: "ccode and ter_no are required" });
      }
      const result = terminalRegistryService.check({
        ccode,
        terNo: ter_no,
        deviceId: device_id || null,
      });
      return res.status(200).json(result);
    } catch (error) {
      log.error("[TerminalCheck] Critical Error:", error);
      return res.status(500).json({ error: "Internal Server Error" });
    }
  }

  /**
   * Raises a cross-terminal reprocess for (CCCODE, MMDDYY): snapshots the live
   * EOD file (so non-resubmitting terminals can be carried forward), opens a
   * staging rebuild, and records which terminals are expected to re-submit.
   * Terminals re-submit through /endOfDay; the bridge swaps the rebuild in and
   * cascades the per-terminal grand-total chain forward once all expected
   * terminals are done (or the finalize window elapses).
   *
   * @param {import('express').Request} req - Express request object.
   * @param {import('express').Response} res - Express response object.
   */
  handleReprocess(req, res) {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      log.error(`[Reprocess] Validation failed:`, errors.array());
      return res.status(400).json({ errors: errors.array() });
    }

    const { ccode, mmddyy, ter_no, device_id, uid, device_name } =
      req.body || {};

    if (device_id && ter_no) {
      try {
        terminalRegistryService.register({
          ccode,
          terNo: ter_no,
          deviceId: device_id,
          uid: uid || null,
          deviceName: device_name || null,
        });
      } catch (regErr) {
        log.warn(
          `[Reprocess] Registry backfill failed (non-fatal): ${regErr.message}`,
        );
      }
    }

    const { status, body } = reprocessIngest.raiseReprocess({
      ccode,
      mmddyy,
      byTerNo: ter_no,
    });
    return res.status(status).json(body);
  }
}

module.exports = new AyalaController();
