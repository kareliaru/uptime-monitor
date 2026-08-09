import { startUptimeMonitor } from "./uptime-monitor.js";

startUptimeMonitor({
  urlsEnv: "UPTIME_URLS_B",
  version: "B"
}).catch(error => {
  console.error(error);
  process.exit(1);
});