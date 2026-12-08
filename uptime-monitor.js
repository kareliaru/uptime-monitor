import { request, chromium } from "@playwright/test";
import dotenv from "dotenv";
import fs from "fs";

dotenv.config();

export async function startUptimeMonitor({ urlsEnv, version }) {
  const URLS = process.env[urlsEnv]
    ?.split(",")
    .map((value) => value.trim())
    .filter(Boolean);

  if (!URLS || URLS.length === 0) {
    console.error(`❌ ERROR: ${urlsEnv} env variable is empty!`);
    process.exit(1);
  }

  console.log(`Uptime Monitor ${version}`);
  console.log("Мониторинг URL:", URLS.join(", "));

  // основной тест

  const ITERATIONS = Number(process.env.TOTAL_RUNS || "57");
  const SLACK_HOOK = process.env.SLACK_HOOK;

  const CI_JOB_ID = process.env.CI_JOB_ID || "local";
  const CI_JOB_URL = process.env.CI_JOB_URL || "";

  const SLACK_CHANNEL_SUMMARY = "#uptime-monitor";
  const SLACK_CHANNEL_ALERT = "#alert-uptime-monitor";

  const CHECK_INTERVAL_MS = 60_000;
  const ALERT_AFTER_FAILS = 5;

  const BACKEND_TIMEOUT_MS = 8_000;
  const FRONTEND_TIMEOUT_MS = 15_000;
  const SLACK_TIMEOUT_MS = 8_000;

  const MIN_HTML = 1_000;
  const FRONT_MARKER_SELECTOR = "#__nuxt";

  const ANUBIS_WAIT_MS = 30_000;

  // const FRONTEND_READY_TIMEOUT_MS = 30_000;

  if (!URLS || URLS.length === 0) {
    console.error("❌ ERROR: UPTIME_URLS env variable is empty!");
    process.exit(1);
  }

  if (!Number.isInteger(ITERATIONS) || ITERATIONS <= 0) {
    console.error(
      "❌ ERROR: TOTAL_RUNS должен быть положительным целым числом",
    );
    process.exit(1);
  }

  for (const url of URLS) {
    try {
      new URL(url);
    } catch {
      console.error(`❌ ERROR: некорректный URL в UPTIME_URLS: ${url}`);
      process.exit(1);
    }
  }

  const stats = {};
  let runCount = 0;

  for (const url of URLS) {
    stats[url] = {
      checks: 0,
      ok: 0,
      problemCycles: 0,
      consecutiveProblemCycles: 0,
      isDown: false,

      backend: {
        fail: 0,
        lastCode: null,
        lastReason: null,
        technicalStop: 0,
      },

      baseUrl: {
        fail: 0,
        retryOk: 0,
        lastCode: null,
        lastReason: null,
      },

      originUrl: {
        fail: 0,
        retryOk: 0,
        lastCode: null,
        lastReason: null,
      },

      impact: {
        usersAndOrigin: 0,
        usersOnly: 0,
        originOnly: 0,
        backendOnly: 0,
      },

      lastFailure: null,
    };
  }

  function log(...args) {
    const line = args.join(" ");
    console.log(line);
    fs.appendFileSync("uptime.log", line + "\n");
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async function sendSlack(text, channel) {
    if (!SLACK_HOOK) {
      log(`[Slack disabled → ${channel}] ${text}`);
      return;
    }

    try {
      const response = await fetch(SLACK_HOOK, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ channel, text }),
        signal: AbortSignal.timeout(SLACK_TIMEOUT_MS),
      });

      if (!response.ok) {
        log(`Slack HTTP_${response.status}: ${channel}`);
      }
    } catch (error) {
      log("Slack error:", error.message);
    }
  }

  function normalizeBaseUrl(rawUrl) {
    const url = new URL(rawUrl);

    // BASE URL должен проверяться без cache-buster.
    url.searchParams.delete("uptime");

    return url.toString();
  }

  function addCacheBuster(rawUrl) {
    const url = new URL(normalizeBaseUrl(rawUrl));
    url.searchParams.set("uptime", Date.now().toString());
    return url.toString();
  }

  function getProjectName(rawUrl) {
    return new URL(rawUrl).hostname.replace(/^www\./, "");
  }

  function formatDuration(ms) {
    return `${ms} мс / ${(ms / 1000).toFixed(2)} сек`;
  }

  function classifyNetworkError(error, scope, timeoutMs) {
    const message = String(error?.message || error || "Неизвестная ошибка");
    const upper = message.toUpperCase();

    if (error?.name === "TimeoutError" || upper.includes("TIMEOUT")) {
      return {
        ok: false,
        code: `${scope}_TIMEOUT`,
        reason: `таймаут > ${timeoutMs / 1000} сек`,
      };
    }

    if (
      upper.includes("ERR_NAME_NOT_RESOLVED") ||
      upper.includes("NS_ERROR_UNKNOWN_HOST") ||
      upper.includes("EAI_AGAIN") ||
      upper.includes("ENOTFOUND")
    ) {
      return {
        ok: false,
        code: `${scope}_DNS_ERROR`,
        reason: "ошибка DNS: домен не разрешился",
      };
    }

    if (
      upper.includes("ERR_CONNECTION_REFUSED") ||
      upper.includes("ECONNREFUSED")
    ) {
      return {
        ok: false,
        code: `${scope}_CONNECTION_REFUSED`,
        reason: "соединение отклонено сервером",
      };
    }

    if (
      upper.includes("ERR_CONNECTION_RESET") ||
      upper.includes("NS_ERROR_NET_RESET") ||
      upper.includes("ECONNRESET")
    ) {
      return {
        ok: false,
        code: `${scope}_CONNECTION_RESET`,
        reason: "соединение было сброшено",
      };
    }

    if (
      upper.includes("ERR_EMPTY_RESPONSE") ||
      upper.includes("NS_ERROR_NET_EMPTY_RESPONSE")
    ) {
      return {
        ok: false,
        code: `${scope}_EMPTY_RESPONSE`,
        reason: "сервер закрыл соединение без ответа",
      };
    }

    if (
      upper.includes("ERR_CERT") ||
      upper.includes("SSL") ||
      upper.includes("CERTIFICATE")
    ) {
      return {
        ok: false,
        code: `${scope}_SSL_ERROR`,
        reason: "ошибка SSL-сертификата",
      };
    }

    return {
      ok: false,
      code: `${scope}_REQUEST_ERROR`,
      reason: message.split("\n")[0],
    };
  }

  async function checkBackend(ctx, rawUrl) {
    const startedAt = Date.now();
    const origin = new URL(rawUrl).origin;
    const healthUrl = `${origin}/api/v1/healthz`;

    try {
      const response = await ctx.get(healthUrl, {
        timeout: BACKEND_TIMEOUT_MS,
      });

      const durationMs = Date.now() - startedAt;
      const status = response.status();

      if (status >= 500) {
        return {
          ok: false,
          code: "BACKEND_HTTP_5XX",
          reason: `healthz вернул HTTP ${status}`,
          status,
          durationMs,
          checkedUrl: healthUrl,
        };
      }

      if (status >= 400) {
        return {
          ok: false,
          code: "BACKEND_HTTP_4XX",
          reason: `healthz вернул HTTP ${status}`,
          status,
          durationMs,
          checkedUrl: healthUrl,
        };
      }

      let body;

      try {
        body = await response.json();
      } catch {
        return {
          ok: false,
          code: "BACKEND_INVALID_JSON",
          reason: "в responce невалидный JSON",
          status,
          durationMs,
          checkedUrl: healthUrl,
        };
      }

      if (
        body?.status === "TECHNICAL_DIFFICULTIES" ||
        body?.technicalDifficultiesMode === true
      ) {
        return {
          ok: true,
          technicalStop: true,
          code: "BACKEND_TECHNICAL_STOP",
          reason: "техническая остановка",
          status,
          durationMs,
          checkedUrl: healthUrl,
        };
      }

      if (!body || body.status !== "OK") {
        return {
          ok: false,
          code: "BACKEND_STATUS_NOT_OK",
          reason: `status: ${body?.status ?? "отсутствует"}`,
          status,
          durationMs,
          checkedUrl: healthUrl,
        };
      }

      return {
        ok: true,
        code: "BACKEND_OK",
        reason: "OK",
        status,
        durationMs,
        checkedUrl: healthUrl,
      };
    } catch (error) {
      return {
        ...classifyNetworkError(error, "BACKEND", BACKEND_TIMEOUT_MS),
        durationMs: Date.now() - startedAt,
        checkedUrl: healthUrl,
      };
    }
  }

  async function checkFrontendOnce(browserContext, checkedUrl) {
    const page = await browserContext.newPage();
    const startedAt = Date.now();

    try {
      const response = await page.goto(checkedUrl, {
        waitUntil: "commit",
        timeout: FRONTEND_TIMEOUT_MS,
      });

      if (!response) {
        return {
          ok: false,
          code: "FRONT_NO_RESPONSE",
          reason: "браузер не получил HTTP-ответ",
          durationMs: Date.now() - startedAt,
          checkedUrl,
        };
      }

      const status = response.status();

      if (status >= 500) {
        return {
          ok: false,
          code: "FRONT_HTTP_5XX",
          reason: `страница вернула HTTP ${status}`,
          status,
          durationMs: Date.now() - startedAt,
          checkedUrl,
        };
      }

      if (status >= 400) {
        return {
          ok: false,
          code: "FRONT_HTTP_4XX",
          reason: `страница вернула HTTP ${status}`,
          status,
          durationMs: Date.now() - startedAt,
          checkedUrl,
        };
      }

      /*
       * После первого domcontentloaded может быть открыта страница Anubis.
       * Anubis выполняет challenge и затем переводит браузер
       * на настоящий frontend.
       *
       * Поэтому просто ждём появления Nuxt-контейнера.
       */

      try {
        await page.locator(FRONT_MARKER_SELECTOR).waitFor({
          state: "attached",
          timeout: ANUBIS_WAIT_MS,
        });
      } catch {
        let debug = {};

        try {
          debug = await page.evaluate(() => ({
            url: location.href,
            title: document.title,
            hasNuxt: Boolean(document.querySelector("#__nuxt")),
            dataProduct: document.documentElement.getAttribute("data-product"),
            htmlLength: document.documentElement.outerHTML.length,
            bodyText: document.body?.innerText?.slice(0, 200) || "",
          }));
        } catch (error) {
          debug = {
            error: error.message,
          };
        }

        console.log(`FRONT DEBUG ${checkedUrl}: ${JSON.stringify(debug)}`);

        // Nuxt мог появиться ровно в момент истечения timeout.
        if (debug.hasNuxt) {
          return {
            ok: true,
            code: "FRONT_OK",
            reason: "OK",
            status,
            durationMs: Date.now() - startedAt,
            checkedUrl,
          };
        }

        const isAnubis =
          debug.title?.includes("Making sure you're not a bot") ||
          debug.bodyText?.includes("Protected by Anubis");

        const navigationInProgress = debug.error?.includes(
          "Execution context was destroyed",
        );

        // Если Anubis ещё считает challenge
        // или прямо сейчас идёт переход на настоящий frontend,
        // даём ещё 10 секунд.
        if (isAnubis || navigationInProgress) {
          try {
            await page.locator(FRONT_MARKER_SELECTOR).waitFor({
              state: "attached",
              timeout: 10_000,
            });

            return {
              ok: true,
              code: "FRONT_OK",
              reason: "OK",
              status,
              durationMs: Date.now() - startedAt,
              checkedUrl,
            };
          } catch {
            // Дополнительные 10 секунд тоже не помогли.
          }
        }

        return {
          ok: false,
          code: "FRONT_NUXT_MARKER_MISSING",
          reason:
            `frontend не загрузился: ${FRONT_MARKER_SELECTOR} ` +
            `не появился за ${ANUBIS_WAIT_MS / 1000} сек`,
          status,
          durationMs: Date.now() - startedAt,
          checkedUrl,
        };
      }

      /*
       * HTML читаем только после появления Nuxt.
       * Так мы не попадём в page.content()
       * во время редиректа Anubis.
       */
      const html = await page.content();

      if (!html || html.length < MIN_HTML) {
        return {
          ok: false,
          code: "FRONT_HTML_TOO_SMALL",
          reason:
            `HTML слишком маленький: ${html?.length || 0} символов, ` +
            `минимум ${MIN_HTML}`,
          status,
          durationMs: Date.now() - startedAt,
          checkedUrl,
        };
      }

      return {
        ok: true,
        code: "FRONT_OK",
        reason: "OK",
        status,
        durationMs: Date.now() - startedAt,
        checkedUrl,
      };
    } catch (error) {
      return {
        ...classifyNetworkError(error, "FRONT", FRONTEND_TIMEOUT_MS),
        durationMs: Date.now() - startedAt,
        checkedUrl,
      };
    } finally {
      await page.close().catch(() => {});
    }
  }

  async function checkFrontend(browserContext, checkedUrl) {
    const result = await checkFrontendOnce(browserContext, checkedUrl);

    return {
      ...result,
      wasRetry: false,
      firstFailure: null,
    };
  }

  function getFrontendImpact(baseResult, originResult) {
    if (!baseResult.ok && !originResult.ok) {
      return {
        code: "USERS_AND_ORIGIN",
        severity: "red",
        title: "сайт недоступен",
        text: "Проблема затрагивает пользователей и origin.",
      };
    }

    if (!baseResult.ok && originResult.ok) {
      return {
        code: "USERS_ONLY",
        severity: "red",
        title: "сайт недоступен пользователям",
        text: "Origin работает, но обычный URL недоступен. Возможна проблема CDN / кэша / проксирования.",
      };
    }

    if (baseResult.ok && !originResult.ok) {
      return {
        code: "ORIGIN_ONLY",
        severity: "orange",
        title: "проблема на origin",
        text: "Основной URL (через CDN/кэш) доступен из кэша. Проблема затрагивает origin.",
      };
    }

    return {
      code: "FRONT_OK",
      severity: "green",
      title: "frontend работает",
      text: "Основной URL (через CDN/кэш) и origin доступны.",
    };
  }

  function rememberFailure(target, result) {
    if (result.ok) return;

    target.fail++;
    target.lastCode = result.code;
    target.lastReason = result.reason;
  }

  function updateImpactStats(stat, impact, backendResult) {
    if (impact.code === "USERS_AND_ORIGIN") {
      stat.impact.usersAndOrigin++;
    } else if (impact.code === "USERS_ONLY") {
      stat.impact.usersOnly++;
    } else if (impact.code === "ORIGIN_ONLY") {
      stat.impact.originOnly++;
    } else if (!backendResult.ok) {
      stat.impact.backendOnly++;
    }
  }

  function buildFailureSnapshot(
    backendResult,
    baseResult,
    originResult,
    impact,
  ) {
    return {
      impact,
      backend: backendResult,
      baseUrl: baseResult,
      originUrl: originResult,
      checkedAt: new Date().toISOString(),
    };
  }

  function humanFailure(result) {
    if (result.ok) return "работает";

    if (result.firstFailure) {
      return `${result.reason}; повторная попытка тоже неуспешна`;
    }

    return result.reason;
  }

  function slackStatusLine(label, result) {
    if (result.ok) {
      if (result.wasRetry) {
        return (
          `${label}: ✅ работает после retry ` +
          `(первая попытка: ${result.firstFailure.reason})`
        );
      }

      return `${label}: ✅ работает`;
    }

    return `${label}: ❌ ${humanFailure(result)}`;
  }

  function buildAlertMessage(url, stat) {
    const failure = stat.lastFailure;
    const project = getProjectName(url);

    let icon = "🟠";
    let title = `${project} — проблема backend`;
    let conclusion =
      "Frontend доступен, но health-check backend сообщает об ошибке.";

    if (failure.impact.code !== "FRONT_OK") {
      icon = failure.impact.severity === "red" ? "🔴" : "🟠";
      title = `${project} — ${failure.impact.title}`;
      conclusion = failure.impact.text;
    }

    return (
      `${icon} *${title}*\n\n` +
      `${slackStatusLine("Основной URL (через CDN/кэш)", failure.baseUrl)}\n` +
      `${slackStatusLine("Origin без кэша", failure.originUrl)}\n` +
      `${slackStatusLine("Backend", failure.backend)}\n\n` +
      `${conclusion}\n\n` +
      `${ALERT_AFTER_FAILS} проблемных проверок подряд` +
      (CI_JOB_URL ? `\nЛоги: ${CI_JOB_URL}` : "")
    );
  }

  // function buildRetryAlert(url, baseResult, originResult) {
  //   const project = getProjectName(url);

  //   const lines = [
  //     `🟡 *${project} — кратковременный сбой*`,
  //     ""
  //   ];

  //   if (baseResult.wasRetry) {
  //     lines.push(
  //       "Основной URL (через CDN/кэш):",
  //       `первая попытка ❌ ${baseResult.firstFailure.reason}`,
  //       "повторная попытка ✅ успешно",
  //       ""
  //     );
  //   }

  //   if (originResult.wasRetry) {
  //     lines.push(
  //       "Origin без кэша:",
  //       `первая попытка ❌ ${originResult.firstFailure.reason}`,
  //       "повторная попытка ✅ успешно",
  //       ""
  //     );
  //   }

  //   return lines.join("\n");
  // }

  function buildRecoveryMessage(url, previousFailure) {
    const project = getProjectName(url);

    const previousProblem = previousFailure
      ? previousFailure.impact.code === "FRONT_OK"
        ? `backend — ${previousFailure.backend.reason}`
        : previousFailure.impact.title
      : "неизвестна";

    return (
      `🟢 *${project} восстановил работу*\n\n` +
      "Основной URL (через CDN/кэш): ✅ доступен\n" +
      "Origin без кэша: ✅ доступен\n" +
      "Backend: ✅ доступен\n\n" +
      `Предыдущая проблема: ${previousProblem}`
    );
  }

  function logResult(label, result) {
    if (result.technicalStop) {
      return (
        `${label}: TECHNICAL STOP — ${result.reason}` +
        ` (${formatDuration(result.durationMs)})`
      );
    }

    if (result.ok) {
      const retry = result.wasRetry
        ? `; retry OK после: ${result.firstFailure.reason}`
        : "";

      return `${label}: OK (${formatDuration(result.durationMs)})${retry}`;
    }

    const firstFailure = result.firstFailure
      ? `; первая попытка: ${result.firstFailure.code} — ${result.firstFailure.reason}`
      : "";

    return (
      `${label}: FAIL — ${result.code} — ${result.reason}` +
      ` (${formatDuration(result.durationMs)})` +
      `${firstFailure}`
    );
  }

  async function processUrl(ctx, browserContext, rawUrl) {
    const stat = stats[rawUrl];

    const baseUrl = normalizeBaseUrl(rawUrl);
    const originUrl = addCacheBuster(rawUrl);

    /*
     * Три независимые проверки идут параллельно:
     *
     * 1. BASE URL
     *    То, что получает обычный пользователь через CDN/кэш.
     *
     * 2. URL с ?uptime=
     *    Проверка origin в обход кэша.
     *
     * 3. /api/v1/healthz
     *    Состояние backend.
     */
    // const [
    //   baseResult,
    //   originResult,
    //   backendResult
    // ] = await Promise.all([
    //   checkFrontend(browserContext, baseUrl),
    //   checkFrontend(browserContext, originUrl),
    //   checkBackend(ctx, baseUrl)
    // ]);
    const backendPromise = checkBackend(ctx, baseUrl);

    const baseResult = await checkFrontend(browserContext, baseUrl);

    const originResult = await checkFrontend(browserContext, originUrl);

    const backendResult = await backendPromise;

    stat.checks++;

    if (baseResult.wasRetry) {
      stat.baseUrl.retryOk++;
    }

    if (originResult.wasRetry) {
      stat.originUrl.retryOk++;
    }

    rememberFailure(stat.baseUrl, baseResult);
    rememberFailure(stat.originUrl, originResult);
    rememberFailure(stat.backend, backendResult);

    if (backendResult.technicalStop) {
      stat.backend.technicalStop++;
    }

    const impact = getFrontendImpact(baseResult, originResult);

    const cycleOk = baseResult.ok && originResult.ok && backendResult.ok;

    log(`\n[${new Date().toLocaleTimeString("ru-RU")}] ${rawUrl}`);

    log(logResult("BASE", baseResult));

    log(logResult("ORIGIN", originResult));

    log(logResult("BACKEND", backendResult));

    log(`Вывод: ${impact.text}`);

    if (!cycleOk) {
      stat.problemCycles++;
      stat.consecutiveProblemCycles++;

      updateImpactStats(stat, impact, backendResult);

      stat.lastFailure = buildFailureSnapshot(
        backendResult,
        baseResult,
        originResult,
        impact,
      );

      if (!stat.isDown && stat.consecutiveProblemCycles >= ALERT_AFTER_FAILS) {
        stat.isDown = true;

        await sendSlack(buildAlertMessage(rawUrl, stat), SLACK_CHANNEL_ALERT);
      }

      return;
    }

    const previousFailure = stat.lastFailure;

    stat.ok++;
    stat.consecutiveProblemCycles = 0;

    if (stat.isDown) {
      stat.isDown = false;

      await sendSlack(
        buildRecoveryMessage(rawUrl, previousFailure),
        SLACK_CHANNEL_ALERT,
      );
    }

    // if (
    //   baseResult.wasRetry ||
    //   originResult.wasRetry
    // ) {
    //   await sendSlack(
    //     buildRetryAlert(
    //       rawUrl,
    //       baseResult,
    //       originResult
    //     ),
    //     SLACK_CHANNEL_ALERT
    //   );
    // }
  }

  function formatMskTime(date) {
    return new Intl.DateTimeFormat("ru-RU", {
      timeZone: "Europe/Moscow",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(date);
  }

  function getHourRangeLabel() {
    const end = new Date();

    end.setSeconds(0, 0);

    const start = new Date(end.getTime() - 60 * 60 * 1000);

    return `${formatMskTime(start)}–` + `${formatMskTime(end)} MSK`;
  }

  function summaryCheckLine(label, checkStat, checks) {
    const successful = checks - checkStat.fail;

    if (checkStat.fail === 0) {
      return `${label}: ` + `${successful}/${checks}`;
    }

    return (
      `${label}: ${successful}/${checks}` +
      ` — ${checkStat.fail} ошибок` +
      (checkStat.lastReason ? `; последняя: ${checkStat.lastReason}` : "")
    );
  }

  function buildUrlSummary(url, stat) {
    const project = getProjectName(url);

    const baseOk = stat.baseUrl.fail === 0;
    const originOk = stat.originUrl.fail === 0;
    const backendOk = stat.backend.fail === 0;

    // Полностью успешная проверка

    if (baseOk && originOk && backendOk) {
      let result;

      if (stat.backend.technicalStop > 0) {
        result =
          `🟡 *${project} — frontend OK, backend на технической остановке*` +
          `\nBackend: техническая остановка — ${stat.backend.technicalStop}/${stat.checks}`;
      } else {
        result = `🟢 *${project} — OK*`;
      }

      const retryTotal = stat.baseUrl.retryOk + stat.originUrl.retryOk;

      if (retryTotal > 0) {
        result +=
          `\nКратковременные сбои с успешным retry: ${retryTotal}` +
          ` (основной URL: ${stat.baseUrl.retryOk}, origin: ${stat.originUrl.retryOk})`;
      }

      return result;
    }

    let title = `🟠 *${project} — были проблемы*`;

    if (baseOk && originOk && !backendOk) {
      title = `🟠 *${project} — были проблемы backend*`;
    } else if (baseOk && !originOk) {
      title = `🟠 *${project} — были проблемы origin*`;
    } else if (!baseOk && originOk) {
      title = `🔴 *${project} — были проблемы CDN/кэша*`;
    } else if (!baseOk && !originOk) {
      title = `🔴 *${project} — были проблемы доступности*`;
    }

    const lines = [title];

    if (!baseOk) {
      lines.push(
        `Основной URL: ${stat.checks - stat.baseUrl.fail}/${stat.checks}` +
          ` — ${stat.baseUrl.fail} ошибок; последняя: ${stat.baseUrl.lastReason}`,
      );
    }

    if (!originOk) {
      lines.push(
        `Origin: ${stat.checks - stat.originUrl.fail}/${stat.checks}` +
          ` — ${stat.originUrl.fail} ошибок; последняя: ${stat.originUrl.lastReason}`,
      );
    }

    if (!backendOk) {
      lines.push(
        `Backend: ${stat.checks - stat.backend.fail}/${stat.checks}` +
          ` — ${stat.backend.fail} ошибок; последняя: ${stat.backend.lastReason}`,
      );
    }

    if (stat.backend.technicalStop > 0) {
      lines.push(
        `Backend: техническая остановка — ${stat.backend.technicalStop}/${stat.checks}`,
      );
    }

    lines.push(`Проблемных циклов: ${stat.problemCycles}/${stat.checks}`);

    return lines.join("\n");
  }

  async function sendHourlySummary() {
    const range = getHourRangeLabel();

    let summary =
      `*Uptime Report — ${range}*\n` +
      `Job: ${CI_JOB_ID}` +
      (CI_JOB_URL ? ` | <${CI_JOB_URL}|open logs>` : "") +
      `\n\n`;

    //   const alertMessages = [];
    const json = {};

    for (const url of URLS) {
      const stat = stats[url];

      const urlSummary = buildUrlSummary(url, stat);

      summary += `${urlSummary}\n\n`;

      // if (
      //   stat.problemCycles > 0
      // ) {
      //   alertMessages.push(
      //     urlSummary
      //   );
      // }

      json[url] = {
        checks: stat.checks,
        ok: stat.ok,
        problemCycles: stat.problemCycles,
        consecutiveProblemCycles: stat.consecutiveProblemCycles,
        isDown: stat.isDown,
        backend: stat.backend,
        baseUrl: stat.baseUrl,
        originUrl: stat.originUrl,
        impact: stat.impact,
        lastFailure: stat.lastFailure,
      };
    }

    fs.writeFileSync(`hourly-summary-${version}.json`, JSON.stringify(json, null, 2));

    await sendSlack(summary.trim(), SLACK_CHANNEL_SUMMARY);

    //   for (
    //     const message of alertMessages
    //   ) {
    //     await sendSlack(
    //       message,
    //       SLACK_CHANNEL_ALERT
    //     );
    //   }

    log("Сводка отправлена");
  }

  async function runOneCycle(browser) {
    const ctx = await request.newContext({
      extraHTTPHeaders: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) " +
          "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36",

        Accept: "application/json,text/html,application/xhtml+xml",

        "Accept-Language": "ru,en;q=0.9",
      },
    });

    /*
     * Новый browser context
     * создаётся на каждый минутный цикл.
     *
     * BASE идёт без query-параметра.
     * Origin получает ?uptime=timestamp.
     */
    const browserContext = await browser.newContext();

    try {
      /*
       * Все обменники
       * проверяются параллельно по 2 за раз.
       */
      // const results = await Promise.allSettled(
      //   URLS.map((url) => processUrl(ctx, browserContext, url)),
      // );

      const MAX_PARALLEL_SITES = 2;
      const results = [];

      for (let i = 0; i < URLS.length; i += MAX_PARALLEL_SITES) {
        const batch = URLS.slice(i, i + MAX_PARALLEL_SITES);

        const batchResults = await Promise.allSettled(
          batch.map((url) => processUrl(ctx, browserContext, url)),
        );

        results.push(...batchResults);
      }

      results.forEach((result, index) => {
        if (result.status === "rejected") {
          log(
            `❌ Внутренняя ошибка обработки ${URLS[index]}:`,
            result.reason?.message || result.reason,
          );
        }
      });
    } finally {
      await ctx.dispose().catch(() => {});

      await browserContext.close().catch(() => {});
    }
  }

  async function start() {
    log("Запуск браузера…");

    const browser = await chromium.launch({
      headless: true,
      args: ["--disable-dev-shm-usage"],
    });

    try {
      log("Мониторинг начался");

      for (runCount = 1; runCount <= ITERATIONS; runCount++) {
        const cycleStartedAt = Date.now();

        await runOneCycle(browser);

        const cycleDuration = Date.now() - cycleStartedAt;

        log(
          `Run ${runCount}/${ITERATIONS} completed за ` +
            `${formatDuration(cycleDuration)}`,
        );

        if (cycleDuration >= CHECK_INTERVAL_MS) {
          log(
            `⚠️ Цикл вышел за лимит 60 секунд: ` +
              `${formatDuration(cycleDuration)}`,
          );
        }

        if (runCount < ITERATIONS) {
          const waitMs = Math.max(0, CHECK_INTERVAL_MS - cycleDuration);

          await sleep(waitMs);
        }
      }

      await sendHourlySummary();
    } finally {
      await browser.close().catch(() => {});
    }
  }

  start().catch((error) => {
    log("❌ Критическая ошибка uptime monitor:", error.stack || error.message);

    process.exit(1);
  });
}
