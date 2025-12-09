import { request } from "@playwright/test";
import dotenv from "dotenv";
import fs from "fs";

dotenv.config();


const URLS = process.env.UPTIME_URLS
  ?.split(",")
  .map(u => u.trim())
  .filter(Boolean);

const ITERATIONS = Number(process.env.TOTAL_RUNS || "57");
const SLACK_HOOK = process.env.SLACK_HOOK;
const SLACK_CHANNEL = "#allure-reporter";

if (!URLS || URLS.length === 0) {
  console.error("❌ ERROR: UPTIME_URLS env variable is empty!");
  process.exit(1);
}

console.log("Мониторинг URL:", URLS.join(", "));
console.log("Итераций:", ITERATIONS);


const CHECK_INTERVAL = 60 * 1000;
const ALERT_AFTER_FAILS = 5;
const FRONT_MARKER = '<div id="__nuxt">'; // nuxt marker
const MIN_HTML = 5000;

let stats = {};
let runCount = 0;

for (const url of URLS) {
  stats[url] = {
    ok: 0,
    serverFail: 0,
    frontFail: 0,
    consecutiveFails: 0,
    isDown: false,
  };
}


function log(...args) {
  const line = args.join(" ");
  console.log(line);
  fs.appendFileSync("uptime.log", line + "\n");
}

async function sendSlack(text) {
  if (!SLACK_HOOK) {
    log("[Slack disabled] →", text);
    return;
  }

  try {
    await fetch(SLACK_HOOK, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text, channel: SLACK_CHANNEL })
    });
  } catch (err) {
    log("Slack error:", err.message);
  }
}

// случайное значение в query, чтобы обходить кэш
function addNoCache(url) {
  const suffix = `uptime=${Date.now()}`;
  return url.includes("?") ? `${url}&${suffix}` : `${url}?${suffix}`;
}

async function checkUrl(url) {
  const ctx = await request.newContext({
    extraHTTPHeaders: {
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
        "(KHTML, like Gecko) Chrome/120 Safari/537.36",
      "Accept": "text/html,application/xhtml+xml",
      "Accept-Language": "ru,en;q=0.9",
      "Cache-Control": "no-cache",
      "Pragma": "no-cache",
    }
  });

  let fail = false;
  let reason = null;

  const target = addNoCache(url);

  try {
    const res = await ctx.get(target, { timeout: 8000 });

    const status = res.status();
    const html = await res.text();

    // ---- 5xx backend ----
    if (status >= 500) {
      fail = true;
      reason = "BACKEND_5XX";
    }

   
    else if (status >= 400 && status < 500) {
      stats[url].ok++;
      reason = `HTTP_${status}`;
    }

   
    else if (status >= 200 && status < 300) {

      if (!html || html.length < MIN_HTML) {
        fail = true;
        reason = "HTML_TOO_SMALL";
        stats[url].frontFail++;
      }
      else if (!html.includes(FRONT_MARKER)) {
        fail = true;
        reason = "FRONT_MARKER_NOT_FOUND";
        stats[url].frontFail++;
      }
      else {
        reason = "OK";
        stats[url].ok++;
      }
    }

  } catch (err) {
    fail = true;
    reason = "TIMEOUT_OR_DNS";
  }

  log(`[${new Date().toLocaleTimeString()}] ${url} → ${reason}`);

 
  if (fail) {
    stats[url].serverFail++;
    stats[url].consecutiveFails++;

    if (!stats[url].isDown && stats[url].consecutiveFails >= ALERT_AFTER_FAILS) {
      stats[url].isDown = true;
      await sendSlack(`🚨 *${url} недоступен ${ALERT_AFTER_FAILS} минут подряд*\nПричина: *${reason}*`);
    }
  }


  else {
    if (stats[url].isDown) {
      stats[url].isDown = false;
      await sendSlack(`🟢 *${url} восстановил работу*`);
    }

    stats[url].consecutiveFails = 0;
  }

  await ctx.dispose();
}

async function sendHourlySummary() {
  let summary = `*Uptime Report — за последний час*\n\n`;

  let json = {};

  for (const url of URLS) {
    const s = stats[url];
    const downMinutes = s.serverFail + s.frontFail;

    if (downMinutes === 0) {
      summary += `🟢 ${url} — OK\n`;
    } else {
      summary += `🔴 ${url} — недоступен *${downMinutes} минут*\n`;
    }

    json[url] = {
      ok: s.ok,
      serverFail: s.serverFail,
      frontFail: s.frontFail,
      downMinutes
    };
  }

  fs.writeFileSync("hourly-summary.json", JSON.stringify(json, null, 2));

  await sendSlack(summary);
  log("Сводка отправлена");
}

async function start() {
  log("Запуск мониторинга…");

  const interval = setInterval(async () => {
    runCount++;

    for (const url of URLS) {
      await checkUrl(url);
    }

    log(`Run ${runCount}/${ITERATIONS} completed`);

    if (runCount >= ITERATIONS) {
      clearInterval(interval);
      await sendHourlySummary();
      log("Мониторинг завершён");
      process.exit(0);
    }

  }, CHECK_INTERVAL);
}

start();