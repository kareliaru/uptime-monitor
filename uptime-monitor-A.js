import { request, chromium } from "@playwright/test";
import dotenv from "dotenv";
import fs from "fs";
dotenv.config();

const URLS = process.env.UPTIME_URLS_A?.split(",").map(x => x.trim()).filter(Boolean);
const ITERATIONS = Number(process.env.TOTAL_RUNS || "57");
const SLACK_HOOK = process.env.SLACK_HOOK;

const CI_JOB_ID = process.env.CI_JOB_ID || "local";
const CI_JOB_URL = process.env.CI_JOB_URL || "";

const SLACK_CHANNEL_SUMMARY = "#uptime-monitor";
const SLACK_CHANNEL_ALERT = "#alert-uptime-monitor";

if (!URLS || URLS.length === 0) {
  console.error("❌ ERROR: UPTIME_URLS_A env variable is empty!");
  process.exit(1);
}

console.log("Мониторинг URL:", URLS.join(", "));
console.log("Итераций:", ITERATIONS);

const CHECK_INTERVAL = 60 * 1000;
const ALERT_AFTER_FAILS = 5;
const FRONT_RETRY_DELAY = 5000;

const FRONT_MARKER = '<div id="__nuxt">';
const MIN_HTML = 5000;

let stats = {};
let runCount = 0;

for (const url of URLS) {
  stats[url] = {
    ok: 0,
    serverFail: 0,
    frontFail: 0,
    frontSlow: 0,
    consecutiveFails: 0,
    isDown: false,
    lastFailReason: null
  };
}

function log(...args) {
  const line = args.join(" ");
  console.log(line);
  fs.appendFileSync("uptime-A.log", line + "\n");
}

async function sendSlack(text, channel) {
  if (!SLACK_HOOK) {
    log(`[Slack disabled → ${channel}] ${text}`);
    return;
  }

  try {
    await fetch(SLACK_HOOK, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ channel, text })
    });
  } catch (err) {
    log("Slack error:", err.message);
  }
}

function addNoCache(url) {
  return url.includes("?")
    ? `${url}&uptime-A=${Date.now()}`
    : `${url}?uptime-A=${Date.now()}`;
}

function timeoutPromise(ms, label) {
  return new Promise(resolve =>
    setTimeout(() => resolve({
      ok: false,
      realDown: true,
      reason: label
    }), ms)
  );
}


// async function checkBackend(ctx, url) {
//   try {
//     const result = await Promise.race([
//       ctx.get(addNoCache(url), { timeout: 8000 }),
//       timeoutPromise(8500, "BACKEND_TIMEOUT (over 8s)")
//     ]);

//     // если сработал timeoutPromise
//     if (!result || !result.status) {
//       return result;
//     }

//     const status = result.status();

//     if (status >= 400) {
//       return { ok: false, realDown: true, reason: `HTTP_${status}` };
//     }

//     return { ok: true, realDown: false, reason: "OK" };

//   } catch {
//     return { ok: false, realDown: true, reason: "BACKEND_TIMEOUT (over 8s)" };
//   }
// }

async function checkBackend(ctx, url) {
  try {
    const origin = new URL(url).origin;
    const healthUrl = `${origin}/api/v1/healthz`;

    const result = await Promise.race([
      ctx.get(healthUrl, { timeout: 8000 }),
      timeoutPromise(8500, "Нет ответа от сервера (таймаут > 8 сек)")
    ]);

    // если сработал timeoutPromise
    if (!result || !result.status) {
      return result;
    }

    const status = result.status();

    if (status >= 400) {
      return { ok: false, realDown: true, reason: `HTTP_${status}` };
    }

    const body = await result.json();

    if (!body || body.status !== "OK") {
      return { ok: false, realDown: true, reason: "Сервис вернул статус не OK" };
    }

    if (body.technicalDifficultiesMode === true) {
      return { ok: false, realDown: true, reason: "Включён режим технических работ" };
    }

    if (body.modulesHealth?.prismaHealth?.healthy !== true) {
      return { ok: false, realDown: true, reason: "Проблема с базой данных (Prisma)" };
    }

    if (body.modulesHealth?.liquidityProvidersHealth?.healthy !== true) {
      return { ok: false, realDown: true, reason: "Ошибка торгового ядра (ликвидность/курсы недоступны)" };
    }

    return { ok: true, realDown: false, reason: "OK" };

  } catch {
    return { ok: false, realDown: true, reason: "Нет ответа от сервера (таймаут > 8 сек)" };
  }
}

async function checkFrontendOnce(browserContext, url) {
  const page = await browserContext.newPage();

  try {
    const result = await Promise.race([
      (async () => {
        const res = await page.goto(addNoCache(url), {
          waitUntil: "domcontentloaded",
          timeout: 12000
        });

        if (!res || !res.ok()) {
          return {
            ok: false,
            realDown: true,
            reason: `HTTP_${res?.status?.() || "Нет ответа от сервера"}`
          };
        }

        const html = await page.content();

        if (!html || html.length < MIN_HTML) {
          return { ok: false, realDown: true, reason: "html не загрузился" };
        }

        if (!html.includes(FRONT_MARKER)) {
          return { ok: false, realDown: true, reason: "html не содержит nuxt-контейнер" };
        }

        return { ok: true, realDown: false, reason: "OK" };
      })(),
      timeoutPromise(12500, "Страница не загрузилась (таймаут > 12 сек)")
    ]);

    await page.close();
    return result;

  } catch {
    await page.close();
    return { ok: false, realDown: true, reason: "Страница не загрузилась (таймаут > 12 сек)" };
  }
}

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

async function checkFrontend(browserContext, url) {
  const first = await checkFrontendOnce(browserContext, url);
  if (first.ok) return first;

  log(`[${new Date().toLocaleTimeString()}] ${url} → ${first.reason}, retry in ${FRONT_RETRY_DELAY / 1000}s…`);
  await sleep(FRONT_RETRY_DELAY);

  const retry = await checkFrontendOnce(browserContext, url);
  if (retry.ok) {
    return { ok: true, realDown: false, reason: "OK", wasRetry: true, firstReason: first.reason };
  }

  return { ...retry, wasRetry: false };
}

const TIMEZONE = 4;

function formatHHMM_UTCOffset(date, offsetHours) {
  const h = (date.getUTCHours() + offsetHours + 24) % 24;
  const m = date.getUTCMinutes();
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

function getHourRangeLabel() { 
  const end = new Date();
  end.setMinutes(end.getMinutes() - 3);
  end.setSeconds(0, 0); 
  const start = new Date(end.getTime() - 60 * 60 * 1000);

  const from = formatHHMM_UTCOffset(start, TIMEZONE);
  const to = formatHHMM_UTCOffset(end, TIMEZONE);
  return `${from}–${to} MSK`;
}

const range = getHourRangeLabel();

async function sendHourlySummary() {
  let summary_C =
    `*Uptime Report Ⓐ — ${range}*\n` +
    `Job: ${CI_JOB_ID}` +
    (CI_JOB_URL ? ` | <${CI_JOB_URL}|open logs>` : "") +
    `\n\n`;

  let alertLines = [];
  let json = {};

  for (const url of URLS) {
    const s = stats[url];
    const downMinutes = s.serverFail + s.frontFail;

    if (downMinutes === 0 && s.frontSlow === 0) {
      summary_C += `🟢 ${url} — OK\n`;
    } else if (downMinutes === 0 && s.frontSlow > 0) {
      summary_C += `🟢 ${url} — OK (кратковременные сбои с retry: ${s.frontSlow}× за час)\n`;
    } else {
      const reason = s.lastFailReason ? ` (*${s.lastFailReason}*)` : "";
      const line = `🔴 ${url} — недоступен (*${downMinutes} неуспешных запросов за час*)${reason}\n`;
      summary_C += line;
      alertLines.push(line);
    }

    json[url] = {
      ok: s.ok,
      serverFail: s.serverFail,
      frontFail: s.frontFail,
      frontSlow: s.frontSlow,
      downMinutes
    };
  }

  fs.writeFileSync("hourly-summary-С.json", JSON.stringify(json, null, 2));

  await sendSlack(summary_C, SLACK_CHANNEL_SUMMARY);

  for (const line of alertLines) {
    await sendSlack(line, SLACK_CHANNEL_ALERT);
  }

  log("Сводка отправлена");
}

async function start() {
  log("Запуск браузера…");
  const browser = await chromium.launch({ headless: true });
  const browserContext = await browser.newContext();

  log("Мониторинг начался");

  const interval = setInterval(async () => {
    runCount++;

    const ctx = await request.newContext({
      extraHTTPHeaders: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36",
        "Accept": "text/html,application/xhtml+xml",
        "Accept-Language": "ru,en;q=0.9",
        "Cache-Control": "no-cache",
        "Pragma": "no-cache"
      }
    });

    for (const url of URLS) {
      // BACKEND
      const backend = await checkBackend(ctx, url);

      if (backend.realDown) {
        stats[url].serverFail++;
        stats[url].consecutiveFails++;
        log(`[${new Date().toLocaleTimeString()}] ${url} → ${backend.reason}`);
        stats[url].lastFailReason = backend.reason;

        if (!stats[url].isDown && stats[url].consecutiveFails >= ALERT_AFTER_FAILS) {
          stats[url].isDown = true;
          await sendSlack(
            `🚨 *${url} недоступен 5 минут подряд!*\nПричина: *${backend.reason}*`,
            SLACK_CHANNEL_ALERT
          );
        }
        continue;
      }

      // FRONTEND проверяем только если backend OK
      if (backend.ok) {
        const front = await checkFrontend(browserContext, url);
        log(`[${new Date().toLocaleTimeString()}] ${url} → ${front.reason}${front.wasRetry ? " (retry OK)" : ""}`);

        if (front.realDown) {
          stats[url].frontFail++;
          stats[url].consecutiveFails++;
          stats[url].lastFailReason = front.reason;

          if (!stats[url].isDown && stats[url].consecutiveFails >= ALERT_AFTER_FAILS) {
            stats[url].isDown = true;
            await sendSlack(
              `🚨 *${url} недоступен 5 минут подряд!*\nПричина: *${front.reason}*`,
              SLACK_CHANNEL_ALERT
            );
          }
        } else {
          if (stats[url].isDown) {
            stats[url].isDown = false;
            await sendSlack(`🟢 *${url} восстановил работу*`, SLACK_CHANNEL_ALERT);
          }

          if (front.wasRetry) {
            stats[url].frontSlow++;
            await sendSlack(
              `🟡 *${url}* — кратковременный сбой, retry OK\nПервая проверка: *${front.firstReason}*`,
              SLACK_CHANNEL_ALERT
            );
          }

          stats[url].consecutiveFails = 0;
          stats[url].ok++;
        }
      }
    }

    await ctx.dispose();
    log(`Run ${runCount}/${ITERATIONS} completed`);

    if (runCount >= ITERATIONS) {
      clearInterval(interval);
      await sendHourlySummary();
      await browser.close();
      process.exit(0);
    }

  }, CHECK_INTERVAL);
}

start();
