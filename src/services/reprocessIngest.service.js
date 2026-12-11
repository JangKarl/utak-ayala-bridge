const fs = require("fs");
const path = require("path");
const log = require("electron-log");
const ayalaService = require("./ayala.service");
const eodLockService = require("./eodLock.service");
const terminalRegistryService = require("./terminalRegistry.service");
const reprocessStateService = require("./reprocessState.service");
const eodConsolidationService = require("./eodConsolidation.service");
const { UPLOADS_DIR, STAGING_DIR } = require("../constants/ayala");
const { mmddyy: toMmddyy } = require("../utils");

// The EOD, hourly and reprocess steps behind the POS routes, kept free of
// Express so the cloud reprocess job can run the very same code. Each entry
// point returns { status, body }: the HTTP status and JSON the route sends.

/** Live consolidated EOD file path for a store/day. */
function liveEodPath(ccode, mmddyy) {
  return path.join(UPLOADS_DIR, `EOD${ccode}${mmddyy}.csv`);
}

/**
 * Staging EOD path used while a clean rebuild is in progress. Kept under
 * STAGING_DIR (a TEMP_DIR subdir), NOT UPLOADS_DIR, so it is never seen by the
 * mall pickup or by listEodFilesForCcode.
 */
function stagingEodPath(ccode, mmddyy) {
  return path.join(STAGING_DIR, `EOD${ccode}${mmddyy}.csv`);
}

/**
 * Swaps a completed staging rebuild over the live EOD file (atomic) and
 * cascades each re-submitted terminal's grand-total chain forward. Terminals
 * that never re-submitted keep their carried-forward columns, because the
 * staging file started as a copy of the live file.
 */
function finalizeReprocess(ccode, mmddyy) {
  const state = reprocessStateService.getState({ ccode, mmddyy });
  const livePath = liveEodPath(ccode, mmddyy);
  const stagingPath = stagingEodPath(ccode, mmddyy);
  try {
    if (fs.existsSync(stagingPath)) {
      const content = fs.readFileSync(stagingPath, "utf-8");
      eodConsolidationService.atomicWriteFile(livePath, content);
      fs.rmSync(stagingPath, { force: true });
      log.info(`[Reprocess] Swapped staging -> live for ${ccode} ${mmddyy}`);
    } else {
      log.warn(
        `[Reprocess] No staging file to finalize for ${ccode} ${mmddyy}`,
      );
    }
    for (const ter of state.doneTerNos) {
      eodConsolidationService.normalizeTerminalGrandTotal({
        ccode,
        terNo: ter,
        mmddyy,
      });
      const { adjusted } = eodConsolidationService.cascadeTerminalForward({
        ccode,
        terNo: ter,
        afterMmddyy: mmddyy,
      });
      if (adjusted.length) {
        log.info(
          `[Reprocess] Cascaded TER ${ter}: ${adjusted.length} later day(s) adjusted`,
        );
      }
    }
    try {
      eodLockService.refresh({ ccode, mmddyy });
    } catch (_) {
      /* non-fatal */
    }
  } catch (err) {
    log.error(`[Reprocess] Finalize failed for ${ccode} ${mmddyy}:`, err);
  } finally {
    reprocessStateService.clear({ ccode, mmddyy });
  }
}

/**
 * Finalizes every pending reprocess whose carry-forward window has elapsed.
 * This covers offline terminals: staging was seeded from the live file, so
 * terminals that did not re-submit keep their existing day columns.
 */
function finalizeDueReprocesses() {
  const pending = reprocessStateService.listPending();
  const finalized = [];

  for (const entry of pending) {
    if (!reprocessStateService.shouldFinalize(entry)) continue;

    finalizeReprocess(entry.ccode, entry.mmddyy);
    finalized.push({
      ccode: entry.ccode,
      mmddyy: entry.mmddyy,
      doneTerNos: entry.doneTerNos,
      carriedForwardTerNos: entry.pendingTerNos,
    });
  }

  return finalized;
}

/**
 * Opens (or refreshes) a cross-terminal reprocess of one day. Expected
 * terminals are the registry's plus every column already in the live file.
 */
function raiseReprocess({ ccode, mmddyy, byTerNo = null }) {
  try {
    const livePath = liveEodPath(ccode, mmddyy);
    const expectedTerNos = new Set(terminalRegistryService.listTerNos(ccode));

    if (fs.existsSync(livePath)) {
      try {
        for (const ter of eodConsolidationService.parseEodColumns(livePath)
          .terNos) {
          expectedTerNos.add(ter);
        }
        // Seed the staging rebuild with a copy of the live file so terminals
        // that don't re-submit are carried forward unchanged — but ONLY on the
        // FIRST raise for this (ccode, mmddyy). If a staging file already
        // exists a reprocess is mid-flight and staging holds another
        // terminal's already-applied correction; re-seeding from the (still
        // uncorrected) live file would silently discard that correction, which
        // finalize would then commit as a revert. finalizeReprocess removes the
        // staging file, so the next raise re-seeds fresh.
        const stagingPath = stagingEodPath(ccode, mmddyy);
        fs.mkdirSync(path.dirname(stagingPath), { recursive: true });
        if (!fs.existsSync(stagingPath)) {
          fs.copyFileSync(livePath, stagingPath);
        } else {
          log.info(
            `[Reprocess] Staging already in progress for ${ccode} ${mmddyy}; preserving applied corrections (not re-seeding from live).`,
          );
        }
      } catch (snapErr) {
        log.warn(
          `[Reprocess] Could not snapshot live EOD for ${ccode} ${mmddyy}: ${snapErr.message}`,
        );
      }
    } else {
      log.warn(
        `[Reprocess] No existing EOD for ${ccode} ${mmddyy}; rebuild starts empty.`,
      );
    }

    const expected = Array.from(expectedTerNos).sort();
    const state = reprocessStateService.markDirty({
      ccode,
      mmddyy,
      byTerNo,
      expectedTerNos: expected,
    });
    log.info(
      `[Reprocess] Raised for ${ccode} ${mmddyy} by TER ${byTerNo}; expected=[${expected.join(
        ",",
      )}]`,
    );
    return { status: 200, body: state };
  } catch (error) {
    log.error("[Reprocess] Critical Error:", error);
    return { status: 500, body: { error: "Internal Server Error" } };
  }
}

/** Appends one hour of per-transaction rows to that hour's draft file. */
function ingestHourly({ date, hour, data }) {
  try {
    log.info(
      `[Hourly] Processing ${data.length} transactions for date: ${date}, hour: ${hour}`,
    );

    const filename = ayalaService.appendHourlyTransactions(date, hour, data);
    log.info(`[Hourly] Success: Appended to ${filename}`);

    return {
      status: 200,
      body: { message: "Hourly transactions recorded", file: filename },
    };
  } catch (error) {
    if (error.code === "TRN_NO_COLLISION") {
      log.error(`[Hourly] TRANSACTION_NO collision: ${error.message}`);
      return { status: 409, body: { error: error.message, code: error.code } };
    }
    log.error("[Hourly] Critical Error:", error);
    return { status: 500, body: { error: "Internal Server Error" } };
  }
}

/**
 * Writes the day's EOD column(s): into the staging rebuild while a reprocess
 * is open for the day, otherwise into the live file with the grand-total
 * chain cascaded forward.
 */
function ingestEndOfDay(data) {
  const stagedTransactionFiles = [];
  let finalizedFiles = [];

  try {
    const incoming = Array.isArray(data) ? data : [data];
    const first = incoming[0];
    const ccode = first.CCCODE;
    const trnDate = first.TRN_DATE;

    if (!ccode || !trnDate) {
      log.error("[EndOfDay] Missing CCCODE or TRN_DATE");
      return {
        status: 400,
        body: { error: "CCCODE and TRN_DATE are required" },
      };
    }

    const mmddyy = toMmddyy(trnDate);
    if (!mmddyy) {
      log.error(`[EndOfDay] Invalid TRN_DATE: ${trnDate}`);
      return { status: 400, body: { error: "Invalid TRN_DATE format" } };
    }

    log.info(
      `[EndOfDay] Request received for CCCODE: ${ccode} Date: ${trnDate}`,
    );

    const reproState = reprocessStateService.getState({ ccode, mmddyy });
    const incomingTerNos = incoming.map((t) =>
      String(t.TER_NO || "").padStart(3, "0"),
    );

    if (reproState.inProgress) {
      const pending = new Set(reproState.pendingTerNos);
      for (const ter of new Set(incomingTerNos)) {
        if (!pending.has(ter)) continue;
        stagedTransactionFiles.push(
          ayalaService.stageOfficialTransactionFilesForReprocess({
            ccode,
            mmddyy,
            terNo: ter,
          }),
        );
      }
    }

    // Finalize any pending temp files before generating EOD
    try {
      finalizedFiles = ayalaService.finalizeAllTempFilesForDate(trnDate);
      if (finalizedFiles.length > 0) {
        log.info(
          `[EndOfDay] Finalized ${finalizedFiles.length} pending temp file(s)`,
        );
      }
    } catch (finalizationError) {
      log.error(`[EndOfDay] Temp file finalization failed:`, finalizationError);
      for (const staged of stagedTransactionFiles) {
        ayalaService.restoreStagedTransactionFiles(staged);
      }
      return {
        status: 500,
        body: {
          error: "Failed to finalize pending transaction files",
          details: finalizationError.message,
        },
      };
    }

    if (reproState.inProgress) {
      // Only gate terminals that are ACTUALLY pending in this reprocess. A
      // bystander terminal (already done, or never expected) re-sending a
      // normal EOD with NO_TRN>0 must not be rejected just because another
      // terminal's reprocess is in flight.
      const pendingTerNos = new Set(
        (reproState.pendingTerNos || []).map((t) => String(t).padStart(3, "0")),
      );
      for (const terminalData of incoming) {
        const ter = String(terminalData.TER_NO || "").padStart(3, "0");
        if (!pendingTerNos.has(ter)) continue;
        const noTrn = Number(terminalData.NO_TRN || 0);
        const prefix = `${ccode}${mmddyy}${ter}_`;
        const hasRegeneratedHourly = finalizedFiles.some((file) =>
          file.startsWith(prefix),
        );

        if (noTrn > 0 && !hasRegeneratedHourly) {
          for (const staged of stagedTransactionFiles) {
            ayalaService.restoreStagedTransactionFiles(staged);
          }
          log.error(
            `[EndOfDay] Reprocess rejected for ${ccode} ${mmddyy} TER ${ter}: EOD has NO_TRN=${noTrn} but no regenerated hourly/per-transaction file was finalized.`,
          );
          return {
            status: 409,
            body: {
              error:
                "Reprocess requires regenerated hourly/per-transaction files before EOD",
              ccode,
              mmddyy,
              ter_no: ter,
            },
          };
        }
      }
    }

    let filename;

    if (reproState.inProgress) {
      // A cross-terminal reprocess is active for this day: write into the
      // staging rebuild (never the live file) and mark this terminal done.
      // The live file is only replaced once the rebuild finalizes.
      const stagingPath = stagingEodPath(ccode, mmddyy);
      filename = ayalaService.generateEodFile(data, {
        targetPath: stagingPath,
      });
      const doneNow = incomingTerNos;
      for (const ter of doneNow) {
        reprocessStateService.markTerminalDone({ ccode, mmddyy, terNo: ter });
      }
      log.info(
        `[EndOfDay] Reprocess staging: terminal(s) ${doneNow.join(
          ",",
        )} for ${ccode} ${mmddyy}`,
      );
      if (reprocessStateService.shouldFinalize({ ccode, mmddyy })) {
        finalizeReprocess(ccode, mmddyy);
      }
    } else {
      filename = ayalaService.generateEodFile(data);
      for (const ter of new Set(incomingTerNos)) {
        eodConsolidationService.normalizeTerminalGrandTotal({
          ccode,
          terNo: ter,
          mmddyy,
        });
        eodConsolidationService.cascadeTerminalForward({
          ccode,
          terNo: ter,
          afterMmddyy: mmddyy,
        });
      }
      log.info(`[EndOfDay] Success: Generated ${filename}`);

      // Refresh the cross-terminal lock so polling siblings continue to see
      // "EOD in progress" until the natural day rollover. The CSV file's
      // existence is the authoritative "EOD has happened" signal.
      try {
        eodLockService.refresh({ ccode, mmddyy });
      } catch (lockErr) {
        log.warn(`[EndOfDay] Lock refresh failed (non-fatal):`, lockErr);
      }
    }

    for (const staged of stagedTransactionFiles) {
      ayalaService.discardStagedTransactionFiles(staged);
    }

    return {
      status: 200,
      body: { message: "End of Day report generated", file: filename },
    };
  } catch (error) {
    for (const staged of stagedTransactionFiles) {
      ayalaService.restoreStagedTransactionFiles(staged);
    }
    log.error("[EndOfDay] Critical Error:", error);
    return { status: 500, body: { error: "Internal Server Error" } };
  }
}

module.exports = {
  liveEodPath,
  stagingEodPath,
  finalizeReprocess,
  finalizeDueReprocesses,
  raiseReprocess,
  ingestHourly,
  ingestEndOfDay,
};
