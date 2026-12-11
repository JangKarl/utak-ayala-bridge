const https = require("node:https");
const { createSecureApp } = require("./src/security/secureApp");
const { HTTPS_PORT } = require("./src/security/bridgeSecurity");
const { startLegacyHttp, LEGACY_HTTP_PORT } = require("./src/security/legacyHttp");
const fs = require("fs");
const path = require("path");
const log = require("electron-log");

// Use __dirname so .env resolves from the project root in both dev (standalone)
// and production (where main.js has already loaded it — this becomes a no-op
// since dotenv skips vars that are already set).
require("dotenv").config({ path: path.join(__dirname, ".env") });

const { UPLOADS_DIR } = require("./src/constants/ayala");
const { getLocalIPAddress, listLocalIPv4Addresses } = require("./src/utils");
const { startTimeWatcher } = require("./src/jobs/timeWatcher");

// Which mall this PC serves; main.js sets it from config.json. Unset means
// Ayala, so every PC installed before the selector existed keeps working.
const MALL = ["acc", "araneta"].includes(process.env.BRIDGE_MALL)
  ? process.env.BRIDGE_MALL
  : "ayala";

// Only the selected mall's modules load: Ayala's services hydrate state and
// create C:\AYALA folders at require time, which an ACC PC has no use for.
let mall;
if (MALL === "acc") {
  const job = require("./src/jobs/acc.job");
  mall = {
    routes: require("./src/routes/acc.routes"),
    initJobs: job.initAccJobs,
    restartJobs: job.restartAccJobs,
    startCloud: () => {},
  };
} else if (MALL === "araneta") {
  // Files are rewritten on each request; there is nothing to schedule.
  mall = {
    routes: require("./src/routes/araneta.routes"),
    initJobs: () => {},
    restartJobs: () => {},
    startCloud: require("./src/jobs/aranetaCloudReprocess.job").startAranetaCloudJob,
  };
} else {
  const job = require("./src/jobs/ayala.job");
  mall = {
    routes: require("./src/routes/ayala.routes"),
    initJobs: job.initJobs,
    restartJobs: job.restartJobs,
    startCloud: require("./src/jobs/ayalaCloudReprocess.job").startCloudReprocessJob,
  };
}

if (MALL === "ayala" && !fs.existsSync(UPLOADS_DIR)) {
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
}

/**
 * Starts the Express server and initializes background jobs.
 */
const startServer = (security) => new Promise((resolve, reject) => {
  const server = https.createServer(security.tlsOptions(), createSecureApp(security, mall.routes));
  server.once("error", reject);
  server.listen(HTTPS_PORT, () => {
    resolve(server);
    log.info(
      `Bridge (${MALL}) server running on https://${getLocalIPAddress()}:${HTTPS_PORT}`,
    );

    // Initialize scheduled jobs
    mall.initJobs();
    mall.startCloud(security);

    // Watch for system clock changes (e.g., manual changes during demos)
    startTimeWatcher(() => {
      log.info(
        "[TimeWatcher] System clock change detected — restarting cron job.",
      );
      mall.restartJobs();
    });
  });
});

if (require.main === module) {
  throw new Error("Start the Electron app to access Windows secure storage and pairing.");
}

/** Migration window: old POS builds keep reaching the bridge over HTTP until turned off. */
const startLegacyServer = () => startLegacyHttp(mall.routes);

module.exports = {
  startServer,
  startLegacyServer,
  LEGACY_HTTP_PORT,
  restartJobs: () => mall.restartJobs(),
  getLocalIPAddress,
  listLocalIPv4Addresses,
  UPLOADS_DIR,
  PORT: HTTPS_PORT,
  MALL,
};
