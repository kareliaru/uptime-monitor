import { startUptimeMonitor } from "./uptime-monitor.js";

startUptimeMonitor({
  urlsEnv: "UPTIME_URLS_A",
  version: "A"
}).catch(error => {
  console.error(error);
  process.exit(1);
});