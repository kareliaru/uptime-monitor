import { startUptimeMonitor } from "./uptime-monitor.js";

startUptimeMonitor({
  urlsEnv: "UPTIME_URLS_C",
  version: "C"
}).catch(error => {
  console.error(error);
  process.exit(1);
});