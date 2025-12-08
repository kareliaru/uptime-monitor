import axios from "axios";
import http from "http";
import https from "https";
import fs from "fs";
import dotenv from "dotenv";
dotenv.config();

const TOTAL_RUNS = parseInt(process.env.TOTAL_RUNS || "59", 10);
const URLS = process.env.UPTIME_URLS?.split(",");

if (!URLS?.length) {
  console.error("❌ ERROR: UPTIME_URLS is empty!");
  process.exit(1);
}

const SLACK_HOOK = process.env.SLACK_HOOK || null;
const SLACK_CHANNEL = "#allure-reporter";

const LOG_FILE = "uptime.log";
fs.writeFileSync(LOG_FILE, "🚀 Uptime monitor started\n");


function log(msg) {
  console.log(msg);
  fs.appendFileSync(LOG_FILE, msg + "\n");
}

async function sendSlack(text) {
  // if (!SLACK_HOOK) {
  //   log("Slack disabled (SLACK_HOOK not set)");
  //   return;
  // }

  // try {
  //   await fetch(SLACK_HOOK, {
  //     method: "POST",
  //     headers: { "Content-Type": "application/json" },
  //     body: JSON.stringify({
  //       channel: SLACK_CHANNEL,
  //       text
  //     })
  //   });
  // } catch (err) {
  //   log("Slack error: " + err.message);
  // }
  log(`[Slack disabled] → ${text}`);
}

const httpAgent = new http.Agent({ keepAlive: false });
const httpsAgent = new https.Agent({ keepAlive: false });

const client = axios.create({
  timeout: 8000,
  httpAgent,
  httpsAgent,
  validateStatus: () => true,
  headers: {
    "User-Agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "ru-RU,ru;q=0.9,en-US;q=0.8,en;q=0.7",
    "Upgrade-Insecure-Requests": "1"
  }
});

function addNoCache(url) {
  const t = `uptime=${Date.now()}`;
  return url.includes("?") ? `${url}&${t}` : `${url}?${t}`;
}

let stats = {};

for (const url of URLS) {
  stats[url] = {
    upMinutes: 0,
    downMinutes: 0,
    consecutiveFails: 0,
    isDown: false
  };
}

let runCount = 0;

async function checkUrl(url) {
  let fail = false;
  let reason = "OK";

  const target = addNoCache(url);

  try {
    const res = await client.get(target);

    // Backend 
    if (res.status >= 500) {
      fail = true;
      reason = "BACKEND_5XX";
    }

    // Front 
    else if (res.status >= 200 && res.status < 300) {
      const html = res.data;

      if (typeof html !== "string" || html.length < 5000) {
        fail = true;
        reason = "HTML_TOO_SMALL";
      } else if (!html.includes('<div id="__nuxt">')) {
        fail = true;
        reason = "FRONT_MARKER_NOT_FOUND";
      }
    }

    // 403, 404, 401 → считаем доступным (backend жив)
    else if (res.status >= 400 && res.status < 500) {
      reason = `HTTP_${res.status}`;
    }

  } catch (err) {
    fail = true;
    reason = "TIMEOUT_OR_DNS";
  }

  log(`[${new Date().toLocaleTimeString()}] ${url} → ${reason}`);

  if (fail) {
    stats[url].downMinutes++;
    stats[url].consecutiveFails++;

    // авария — 5 минут подряд
    if (!stats[url].isDown && stats[url].consecutiveFails >= 5) {
      stats[url].isDown = true;

      await sendSlack(
        `🚨 *${url} недоступен последние 5 минут*\nПричина: *${reason}*`
      );
    }

  } else {
    stats[url].upMinutes++;
    
    
    if (stats[url].isDown) {
      stats[url].isDown = false;
      await sendSlack(`🟢 *${url} восстановил работу*`);
    }

    stats[url].consecutiveFails = 0;
  }
}

async function sendHourlySummary() {
  let text = `*Uptime Summary — последний час*\n\n`;

  for (const url of URLS) {
    const s = stats[url];

    if (s.downMinutes === 0) {
      text += `🟢 *${url}* — OK\n`;
    } else {
      text += `🔴 *${url}* — был недоступен *${s.downMinutes} минут*\n`;
    }
  }

  await sendSlack(text);

  fs.writeFileSync("hourly-summary.json", JSON.stringify(stats, null, 2));
}

async function start() {
  log("Мониторинг URL: " + URLS.join(", "));

  const interval = setInterval(async () => {
    runCount++;

    for (const url of URLS) {
      await checkUrl(url);
    }

    log(`Run ${runCount}/${TOTAL_RUNS} completed`);

    if (runCount >= TOTAL_RUNS) {
      clearInterval(interval);
      await sendHourlySummary();
      log("Мониторинг завершён");
      process.exit(0);
    }

  }, 60 * 1000);
}

start();
