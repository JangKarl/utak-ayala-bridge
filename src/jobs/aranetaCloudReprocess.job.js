const cron = require("node-cron");
const log = require("electron-log");
const { aranetaStore } = require("../services/aranetaStore.service");
const { cloudService } = require("../services/ayalaCloud.service");
const { version } = require("../../package.json");

/** Rebuilds one day from the cloud's copy, as if the POS had just closed it. Returns the ack fields. */
function rebuildDay(store, shift, day) {
  if (day.shift !== shift || !Array.isArray(day.txns)) return { status: "failed", error: "Cloud data is for another day" };
  store.setConfig(day.config);
  if (day.txns.length) store.putTxns(day.txns, shift);
  const rec = store.close(shift, { oldGrandTotal: day.oldGrandTotal, zCount: day.zCount });
  if (rec.problems.length) return { status: "failed", error: `COIN will reject the file: ${rec.problems[0]}` };
  log.info(`[AranetaCloud] Rebuilt ${rec.filename} (${rec.txnCount} sales)`);
  return { status: "done" };
}

async function runDay(cloud, cred, job, shift, store) {
  const ack = (fields) => cloud.ack(cred, { job: job.id, shift, ...fields });
  try {
    return await ack(rebuildDay(store, shift, await cloud.download(cred, shift)));
  } catch (err) {
    log.error(`[AranetaCloud] ${shift} failed:`, err);
    // Network trouble or a cloud 5xx: leave the day queued for the next poll.
    if (!err.status || err.status >= 500) return;
    return ack({ status: "failed", error: String(err.message || err) }).catch(() => {});
  }
}

let running = false;
/** One poll: every paired account, every pending job day, oldest first, one at a time. */
async function runOnce(security, cloud = cloudService("araneta"), store = aranetaStore()) {
  if (running) return;
  running = true;
  try {
    for (const cred of security.cloudKeys()) {
      let jobs;
      try {
        ({ jobs } = await cloud.pending(cred, version));
      } catch (err) {
        log.warn(`[AranetaCloud] pending failed for uid ${cred.uid}: ${err.message}`);
        if (err.status === 401) security.rejectCloudKey(cred.uid);
        continue;
      }
      for (const job of jobs || []) {
        for (const shift of [...job.days].sort()) await runDay(cloud, cred, job, shift, store);
      }
    }
  } finally {
    running = false;
  }
}

let task = null;
function startAranetaCloudJob(security) {
  if (task) task.stop();
  task = cron.schedule("* * * * *", () => runOnce(security).catch((e) => log.error("[AranetaCloud]", e)));
  log.info("[AranetaCloud] Poll scheduled");
}

module.exports = { startAranetaCloudJob, runOnce };
