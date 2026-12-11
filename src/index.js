const fs = require("node:fs/promises");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const puppeteer = require("puppeteer");
const config = require("./config");
const {
  BLOCKED_TITLE_PATTERN,
  buildPreviousFingerprints,
  classifyResult,
  isCheckerFailureMessage,
  markNewIssues,
} = require("./classify");
const { checkCookieBanner } = require("./cookie-banner");
const { buildAlertMessage, sendMessageToConfiguredChannel } = require("./slack");

const MAX_CAPTURED_ENTRIES = 200;
// Desktop-sized so sites render their desktop layout and banner.
const VIEWPORT = { width: 1366, height: 900 };
const CLEARANCE_COOKIE_PATTERN = /^(cf_|__cf)/i;
// Failures that come from the checker's own network (DNS, VPN, ad-blocking
// resolver) rather than from the site.
const LOCAL_NETWORK_FAILURE_PATTERN =
  /ERR_NAME_NOT_RESOLVED|ERR_INTERNET_DISCONNECTED|ERR_NETWORK_CHANGED|ERR_PROXY|ERR_TUNNEL/;

function nowIso() {
  return new Date().toISOString();
}

function sanitizeFilename(value) {
  return value.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "").toLowerCase();
}

async function runResidenceDisclaimerFlow(page, flow) {
  await page.waitForSelector(flow.residenceSelector, {
    timeout: 8000,
    visible: true,
  });

  await page.evaluate((flowArg) => {
    for (const selector of [flowArg.residenceSelector, flowArg.locationSelector]) {
      const field = document.querySelector(selector);
      if (!field) {
        continue;
      }

      field.value = flowArg.value;
      field.dispatchEvent(new Event("change", { bubbles: true }));
      field.dispatchEvent(new Event("input", { bubbles: true }));
    }

    const residence = document.querySelector(flowArg.residenceSelector);
    const form = residence ? residence.closest("form") : null;
    if (form) {
      if (typeof form.requestSubmit === "function") {
        form.requestSubmit();
      } else {
        form.submit();
      }
    }
  }, flow);

  await delay(1500);
  await page.waitForSelector("a[href='./?disclaimer=accept']", {
    timeout: 8000,
    visible: true,
  });

  await page.evaluate(() => {
    const acceptLink = document.querySelector("a[href='./?disclaimer=accept']");
    if (acceptLink) {
      acceptLink.click();
    }
  });
  await delay(3000);
}

async function runAccessFlow(page, flow) {
  try {
    if (flow.type === "residenceDisclaimer") {
      await runResidenceDisclaimerFlow(page, flow);
    } else if (flow.type === "clickButton") {
      await page.waitForSelector(flow.selector, {
        timeout: 8000,
        visible: true,
      });
      await page.click(flow.selector);
      await delay(2000);
    }
  } catch {
    // Access flows are best-effort. If the prompt is absent or changes shape,
    // continue without turning it into a false site error.
  }
}

function looksBlocked(mainStatus, title) {
  return [403, 429, 503].includes(mainStatus) || BLOCKED_TITLE_PATTERN.test(title);
}

async function consumeTestAlertMarker() {
  try {
    await fs.access(config.testAlertMarkerPath);
    await fs.unlink(config.testAlertMarkerPath);
    return true;
  } catch {
    return false;
  }
}

async function clearanceCookies(source) {
  const cookies = await source.cookies().catch(() => []);
  return cookies.filter((cookie) => CLEARANCE_COOKIE_PATTERN.test(cookie.name));
}

// Each site gets its own throwaway browser session so it is seen the way a
// first-time visitor sees it: no remembered cookie consent and no leftover
// tracking state, both of which hide the banner and the errors that follow
// accepting it. Only bot-protection clearance is carried over from the
// persistent profile, so Cloudflare doesn't have to be re-earned every run.
async function openFreshSession(browser) {
  const context = await browser.createBrowserContext();
  const clearance = await clearanceCookies(browser);
  if (clearance.length > 0) {
    await context.setCookie(...clearance).catch(() => {});
  }

  return context;
}

async function closeSession(browser, context) {
  const clearance = await clearanceCookies(context);
  if (clearance.length > 0) {
    await browser.setCookie(...clearance).catch(() => {});
  }

  await context.close().catch(() => {});
}

// Navigation errors that can come from the checker's side as easily as from
// the site: no route out, a dropped VPN, a timeout after the laptop slept.
const NETWORK_ERROR_PATTERN = /net::ERR_|timeout|timed out/i;
const CONNECTIVITY_PROBE_URLS = [
  "https://www.gstatic.com/generate_204",
  "https://cloudflare.com/cdn-cgi/trace",
];
const CONNECTIVITY_PROBE_TIMEOUT_MS = 8000;
const CONNECTIVITY_CACHE_MS = 10000;
const connectivityByBrowser = new WeakMap();

// Asks, through the same browser, whether the checker can reach the internet
// at all. Two unrelated hosts, so one of them being down proves nothing.
async function probeConnectivity(context) {
  for (const url of CONNECTIVITY_PROBE_URLS) {
    let page;
    try {
      page = await context.newPage();
      const response = await page.goto(url, {
        waitUntil: "domcontentloaded",
        timeout: CONNECTIVITY_PROBE_TIMEOUT_MS,
      });
      if (response) {
        return true;
      }
    } catch {
      // Try the next host.
    } finally {
      if (page) {
        await page.close().catch(() => {});
      }
    }
  }

  return false;
}

// Several sites fail at once when the network drops, so the answer is shared
// for a few seconds instead of probing once per site.
function checkerIsOnline(context) {
  const browser = context.browser();
  const cached = connectivityByBrowser.get(browser);
  if (cached && Date.now() - cached.at < CONNECTIVITY_CACHE_MS) {
    return cached.result;
  }

  const result = probeConnectivity(context).catch(() => false);
  connectivityByBrowser.set(browser, { at: Date.now(), result });
  return result;
}

function browserIsConnected(page) {
  try {
    return page.browser().connected;
  } catch {
    return false;
  }
}

async function checkSite(browser, site, userAgent) {
  const context = await openFreshSession(browser);
  try {
    return await checkSiteInSession(context, site, userAgent);
  } finally {
    await withTimeout(closeSession(browser, context), 15000, "Closing the session").catch(() => {});
  }
}

async function checkSiteInSession(context, site, userAgent) {
  const page = await context.newPage();
  const consoleMessages = [];
  const pageErrors = [];
  const failedRequests = [];
  const failedResponses = [];

  // Errors are tagged with the phase they appeared in, because some only
  // fire once consent is given and the tracking scripts start loading.
  let phase = "load";
  let cookieBanner = { status: "unknown", selectors: site.cookieSelectors || [], accepted: false };

  await page.setUserAgent(userAgent);
  await page.setViewport(VIEWPORT);
  // Pages checked in parallel must all behave as the visible tab, otherwise
  // animations and banners that wait for a visible page never run.
  await page.emulateFocusedPage(true).catch(() => {});

  page.on("console", (message) => {
    const type = message.type();
    if (type !== "error" && type !== "warning") {
      return;
    }

    if (consoleMessages.length >= MAX_CAPTURED_ENTRIES) {
      return;
    }

    let location = "";
    try {
      const stack = message.stackTrace();
      if (stack && stack.length > 0) {
        const topFrame = stack[0];
        location = `${topFrame.url || "unknown"}:${topFrame.lineNumber || 0}:${topFrame.columnNumber || 0}`;
      }
    } catch {
      location = "";
    }

    consoleMessages.push({
      type,
      text: message.text(),
      location,
      phase,
    });
  });

  page.on("pageerror", (error) => {
    if (pageErrors.length >= MAX_CAPTURED_ENTRIES) {
      return;
    }

    pageErrors.push({
      message: error.message,
      stack: error.stack || "",
      phase,
    });
  });

  page.on("requestfailed", (request) => {
    if (failedRequests.length >= MAX_CAPTURED_ENTRIES) {
      return;
    }

    failedRequests.push({
      url: request.url(),
      method: request.method(),
      failureText: request.failure()?.errorText || "unknown",
    });
  });

  page.on("response", (response) => {
    if (response.status() < 400 || failedResponses.length >= MAX_CAPTURED_ENTRIES) {
      return;
    }

    failedResponses.push({
      url: response.url(),
      status: response.status(),
      resourceType: response.request().resourceType(),
    });
  });

  const startedAt = nowIso();
  let navigationStatus = "ok";
  // True when the failure is the checker's own browser dying, not the site.
  let checkerFailure = false;
  let finalUrl = site.url;
  let mainStatus = null;
  let title = "";

  try {
    const response = await page.goto(site.url, {
      waitUntil: "networkidle2",
      timeout: config.navigationTimeoutMs,
    });
    mainStatus = response ? response.status() : null;
    finalUrl = page.url();

    if (site.accessFlow) {
      await runAccessFlow(page, site.accessFlow);
    }

    title = await page.title().catch(() => "");

    // A bot-protection challenge page never has the banner, so don't look.
    if (!looksBlocked(mainStatus, title)) {
      cookieBanner = await checkCookieBanner(
        page,
        site.cookieSelectors,
        config.cookieBannerTimeoutMs,
      );

      if (cookieBanner.status === "missing") {
        // One slow load should not raise a false "banner missing" alert.
        await page.reload({
          waitUntil: "networkidle2",
          timeout: config.navigationTimeoutMs,
        });
        if (site.accessFlow) {
          await runAccessFlow(page, site.accessFlow);
        }

        cookieBanner = await checkCookieBanner(
          page,
          site.cookieSelectors,
          config.cookieBannerTimeoutMs,
        );
      }

      if (cookieBanner.accepted) {
        phase = "afterCookieAccept";
        await page.waitForNetworkIdle({ idleTime: 1000, timeout: 8000 }).catch(() => {});
      }

      title = await page.title().catch(() => title);
    }
  } catch (error) {
    navigationStatus = "failed";
    checkerFailure = !browserIsConnected(page) || isCheckerFailureMessage(error.message);
    let message = `Navigation failed: ${error.message}`;
    // Before blaming the site, make sure the checker itself is online.
    if (
      !checkerFailure &&
      NETWORK_ERROR_PATTERN.test(error.message) &&
      !(await checkerIsOnline(context))
    ) {
      checkerFailure = true;
      message = `Navigation failed: checker offline (${error.message})`;
    }

    pageErrors.push({
      message,
      stack: error.stack || "",
    });
  }

  if (navigationStatus === "ok" && config.waitAfterLoadMs > 0) {
    await delay(config.waitAfterLoadMs);
    finalUrl = page.url();
  }

  // The browser can also die after the page loaded, while we were still
  // listening for errors. That check is incomplete, so it is redone too.
  if (navigationStatus === "ok" && !browserIsConnected(page)) {
    navigationStatus = "failed";
    checkerFailure = true;
    pageErrors.push({
      message: "Navigation failed: checker crashed (browser disconnected during the check)",
      stack: "",
    });
  }

  await page.close().catch(() => {});

  const blocked = navigationStatus === "ok" && looksBlocked(mainStatus, title);

  // A failed or blocked load says nothing about the banner either way.
  if (navigationStatus !== "ok" || blocked) {
    cookieBanner = { ...cookieBanner, status: "unknown", accepted: false };
  } else if (cookieBanner.status === "missing") {
    // Banner scripts are often served from a third-party host, so note any
    // hosts our own network couldn't reach. Still alert: one unrelated failed
    // request (e.g. a Cloudflare challenge ping) must not hide a missing banner.
    const unreachableHosts = [
      ...new Set(
        failedRequests
          .filter((request) => LOCAL_NETWORK_FAILURE_PATTERN.test(request.failureText))
          .map((request) => {
            try {
              return new URL(request.url).hostname;
            } catch {
              return request.url;
            }
          }),
      ),
    ];
    if (unreachableHosts.length > 0) {
      cookieBanner = { ...cookieBanner, unreachableHosts };
    }
  }

  return {
    name: site.name,
    url: site.url,
    finalUrl,
    title,
    mainStatus,
    blocked,
    cookieBanner,
    startedAt,
    finishedAt: nowIso(),
    navigationStatus,
    checkerFailure,
    consoleMessages,
    pageErrors,
    failedRequests,
    failedResponses,
    consoleErrorCount: consoleMessages.filter((entry) => entry.type === "error").length,
    pageErrorCount: pageErrors.length,
    warningCount: consoleMessages.filter((entry) => entry.type === "warning").length,
  };
}

function crashedResult(site, error, extra = {}) {
  return {
    ...extra,
    name: site.name,
    url: site.url,
    finalUrl: site.url,
    title: "",
    mainStatus: null,
    blocked: false,
    cookieBanner: { status: "unknown", selectors: site.cookieSelectors || [], accepted: false },
    startedAt: nowIso(),
    finishedAt: nowIso(),
    navigationStatus: "failed",
    // Anything thrown outside the page load itself (opening a session or a
    // tab) is the checker failing, never the site.
    checkerFailure: true,
    consoleMessages: [],
    pageErrors: [
      {
        message: `Navigation failed: checker crashed (${error.message})`,
        stack: error.stack || "",
      },
    ],
    failedRequests: [],
    failedResponses: [],
    consoleErrorCount: 0,
    pageErrorCount: 1,
    warningCount: 0,
  };
}

// Runs sites through a fixed-size pool of workers so several pages load
// concurrently, while keeping results in the original site order. A small
// random delay between navigations avoids a burst pattern that looks like a
// scraper to bot protection.
async function runPool(sites, worker, concurrency, shouldPause = () => true) {
  const results = new Array(sites.length);
  let nextIndex = 0;

  async function lane() {
    while (true) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= sites.length) {
        return;
      }

      if (shouldPause()) {
        await delay(250 + Math.floor(Math.random() * 1750));
      }
      results[index] = await worker(sites[index]);
    }
  }

  const laneCount = Math.max(1, Math.min(concurrency, sites.length));
  await Promise.all(Array.from({ length: laneCount }, () => lane()));
  return results;
}

// How many earlier reports to look back through for a site's last real check.
const PREVIOUS_REPORTS_TO_READ = 10;

// Earlier reports, newest first.
async function loadPreviousReports() {
  const reports = [];
  try {
    const entries = await fs.readdir(config.outputDir);
    const reportFiles = entries
      .filter((name) => /^console-report-.*\.json$/.test(name))
      .sort()
      .reverse()
      .slice(0, PREVIOUS_REPORTS_TO_READ);

    for (const name of reportFiles) {
      try {
        reports.push(JSON.parse(await fs.readFile(path.join(config.outputDir, name), "utf8")));
      } catch {
        // An unreadable report is skipped, not fatal.
      }
    }
  } catch {
    // No reports folder yet.
  }

  return reports;
}

const execFileAsync = require("node:util").promisify(require("node:child_process").execFile);

function launchOnce() {
  return puppeteer.launch({
    headless: config.headless,
    userDataDir: config.userDataDir,
    args: [
      "--disable-blink-features=AutomationControlled",
      "--no-first-run",
      "--no-default-browser-check",
    ],
  });
}

// A Chrome that was killed leaves its lock in the profile folder, and a
// Chrome orphaned by an earlier crashed run can still be holding it. Either
// stops the next launch with "browser is already running". Clears the lock
// when its owner is dead, and stops the owner when it is a leftover Chrome on
// this same profile that no running check owns. Returns true when it is worth
// launching again.
async function releaseStaleProfileLock() {
  const profileDir = path.resolve(config.userDataDir);
  const lockPath = path.join(profileDir, "SingletonLock");
  let pid = null;
  try {
    pid = Number((await fs.readlink(lockPath)).split("-").pop());
  } catch {
    return false;
  }

  let owner = "";
  if (Number.isInteger(pid) && pid > 0) {
    try {
      const { stdout } = await execFileAsync("ps", ["-o", "ppid=,command=", "-p", String(pid)]);
      owner = stdout.trim();
    } catch {
      owner = "";
    }
  }

  if (owner) {
    const parentPid = Number(owner.split(/\s+/)[0]);
    const usesThisProfile = owner.includes(profileDir);
    const orphaned = parentPid === 1 || parentPid === process.pid;
    if (!usesThisProfile || !orphaned) {
      // Another check really is running on this profile. Leave it alone.
      return !usesThisProfile;
    }

    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone.
    }
    await delay(1000);
  }

  for (const name of ["SingletonLock", "SingletonSocket", "SingletonCookie"]) {
    await fs.unlink(path.join(profileDir, name)).catch(() => {});
  }
  return true;
}

async function launchBrowser() {
  try {
    return await launchOnce();
  } catch (error) {
    if (!/already running/i.test(error.message) || !(await releaseStaleProfileLock())) {
      throw error;
    }

    return launchOnce();
  }
}

// Rejects if the promise has not settled in time. A call into a browser that
// has died can otherwise wait forever, and with nothing else pending Node
// then exits quietly with no report and no alert.
function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${Math.round(ms / 1000)}s`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// Checks every site, then re-checks in a fresh browser any site whose check
// failed because the browser itself died. One Chrome crash used to mark every
// remaining site as "didn't load at all". Sites that still can't be checked
// after the retries are reported as unchecked, never as down.
async function runChecks(sites, options = {}) {
  const launch = options.launch || launchBrowser;
  const retries = options.retries ?? config.checkerRetries;
  const retryDelayMs = options.retryDelayMs ?? config.checkerRetryDelayMs;
  const siteTimeoutMs = options.siteTimeoutMs ?? config.siteTimeoutMs;
  const results = new Array(sites.length);

  // Opens one browser and checks the given sites in it.
  const runRound = async (round, entries) => {
    const store = (entry, result) => {
      const previous = results[entry.index];
      const stored = { ...result, attempts: round };
      // A site that would not load is opened a second time before anyone is
      // told it is down: one timeout or network blip is not an outage.
      if (isSiteDown(result) && previous && isSiteDown(previous)) {
        stored.downConfirmed = true;
      }
      results[entry.index] = stored;
    };

    let browser;
    try {
      browser = await withTimeout(launch(), 90000, "Starting the browser");
      const activeBrowser = browser;
      let disconnectedAt = 0;
      // Resolves shortly after the browser goes away. Puppeteer normally
      // rejects whatever was in flight, but not always, so every check is
      // also raced against this.
      const browserGone = new Promise((resolve) => {
        activeBrowser.once("disconnected", () => {
          disconnectedAt = Date.now();
          setTimeout(resolve, 2000);
        });
      });

      if (options.onRound) {
        await options.onRound({ round, browser, pending: entries });
      }

      const userAgent = (
        await withTimeout(browser.userAgent(), 30000, "Reading the browser version")
      ).replace("HeadlessChrome", "Chrome");

      const checkOne = async (site) => {
        if (disconnectedAt > 0 || !activeBrowser.connected) {
          return crashedResult(site, new Error("browser disconnected before this site was opened"));
        }

        try {
          return await Promise.race([
            withTimeout(checkSite(activeBrowser, site, userAgent), siteTimeoutMs, "The check"),
            browserGone.then(() => {
              throw new Error("browser disconnected during the check");
            }),
          ]);
        } catch (error) {
          // A check that ran out of time with the browser still alive may be
          // the page freezing the tab, so it is kept apart from a crash.
          const timedOut = /^The check timed out/.test(error.message) && activeBrowser.connected;
          return crashedResult(site, error, timedOut ? { checkTimedOut: true } : {});
        }
      };

      const roundResults = await runPool(
        entries.map((entry) => entry.site),
        checkOne,
        config.concurrency,
        () => disconnectedAt === 0,
      );
      entries.forEach((entry, position) => store(entry, roundResults[position]));
    } catch (error) {
      // The browser would not start or died before any site was opened.
      console.log(`The checker's browser could not be used: ${error.message}`);
      entries.forEach((entry) => store(entry, crashedResult(entry.site, error)));
    } finally {
      if (browser) {
        await closeBrowser(browser);
      }
    }
  };

  const needsAnotherGo = (entry) => {
    const result = results[entry.index];
    if (result.checkTimedOut) {
      // Each attempt can take the full time limit, so only one more.
      return result.attempts < 2;
    }

    return result.checkerFailure || isUnconfirmedDown(result);
  };

  const all = sites.map((site, index) => ({ site, index }));
  let pending = all;
  let round = 0;
  while (pending.length > 0 && round < retries + 1) {
    round += 1;
    if (round > 1) {
      console.log(
        `${pending.length} site(s) could not be checked or did not load. Re-checking them in a fresh browser (attempt ${round} of ${retries + 1}).`,
      );
      await delay(retryDelayMs);
    }

    await runRound(round, pending);
    pending = pending.filter(needsAnotherGo);
  }

  // Whatever the retry budget, nothing is reported as down on the strength of
  // a single failed load.
  const unconfirmed = all.filter((entry) => isUnconfirmedDown(results[entry.index]));
  if (unconfirmed.length > 0) {
    console.log(`${unconfirmed.length} site(s) did not load. Opening them once more to confirm.`);
    await delay(retryDelayMs);
    await runRound(round + 1, unconfirmed);
  }

  return results;
}

function isUnconfirmedDown(result) {
  return isSiteDown(result) && !result.downConfirmed;
}

function isSiteDown(result) {
  return result.navigationStatus === "failed" && !result.checkerFailure;
}

// A browser that has already died can leave close() waiting, so don't let it
// hold up the retry or the report.
async function closeBrowser(browser) {
  const child = browser.process();
  await withTimeout(browser.close(), 10000, "Closing the browser").catch(() => {});
  if (child && child.exitCode === null && child.signalCode === null) {
    child.kill("SIGKILL");
    await delay(500);
  }
}

async function writeReport(results) {
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const reportPath = path.join(
    config.outputDir,
    `console-report-${sanitizeFilename(timestamp)}.json`,
  );

  await fs.mkdir(config.outputDir, { recursive: true });
  await fs.writeFile(
    reportPath,
    `${JSON.stringify({ generatedAt: nowIso(), results }, null, 2)}\n`,
    "utf8",
  );

  return reportPath;
}

async function pruneOldReports() {
  try {
    const entries = await fs.readdir(config.outputDir);
    const reportFiles = entries.filter((name) => /^console-report-.*\.json$/.test(name)).sort();
    const excess = reportFiles.slice(0, Math.max(0, reportFiles.length - config.reportsToKeep));
    await Promise.all(excess.map((name) => fs.unlink(path.join(config.outputDir, name))));
  } catch {
    // Pruning is housekeeping; never let it fail a run.
  }
}

function statusLabel(analysis) {
  switch (analysis.status) {
    case "down":
      return "DOWN";
    case "unchecked":
      return "NOT CHECKED";
    case "blocked":
      return "BLOCKED";
    case "errors":
      return "ERRORS";
    default:
      return "OK";
  }
}

function printSummary(results, reportPath) {
  console.log(`Checked ${results.length} site(s).`);
  console.log("");

  for (const result of results) {
    const analysis = result.analysis;
    const details = [];
    if (analysis.resourceIssues.length > 0) {
      details.push(`${analysis.resourceIssues.length} failed file(s)`);
    }

    if (analysis.jsIssues.length > 0) {
      details.push(`${analysis.jsIssues.length} JS error(s)`);
    }

    if (analysis.cspIssues.length > 0) {
      details.push(`${analysis.cspIssues.length} blocked by CSP`);
    }

    if (analysis.cookieBannerMissing) {
      details.push("cookie banner missing");
    } else if (result.cookieBanner.status === "shown" && !result.cookieBanner.accepted) {
      details.push("cookie banner shown but could not be accepted");
    } else if (result.cookieBanner.reason) {
      details.push(`cookie banner not checked (${result.cookieBanner.reason})`);
    }

    if (result.warningCount > 0) {
      details.push(`${result.warningCount} warning(s)`);
    }

    if (analysis.noiseCount > 0) {
      details.push(`${analysis.noiseCount} third-party/noise filtered`);
    }

    console.log(
      `[${statusLabel(analysis)}] ${result.name} (${result.url})${details.length > 0 ? ` — ${details.join(", ")}` : ""}`,
    );

    if (analysis.status === "down" && analysis.downReason) {
      console.log(`  ${analysis.downReason}`);
    }

    if (analysis.status === "unchecked") {
      console.log(
        `  Not checked after ${result.attempts || 1} attempt(s). The checker failed, not necessarily the site: ${analysis.downReason}`,
      );
    }

    for (const issue of analysis.resourceIssues) {
      console.log(`  - ${issue.url} → ${issue.detail}${issue.isNew ? " [new]" : ""}`);
    }

    for (const issue of analysis.jsIssues) {
      const suffix = issue.location ? ` (${issue.location})` : "";
      console.log(`  - ${issue.text}${suffix}${issue.isNew ? " [new]" : ""}`);
    }

    for (const issue of analysis.cspIssues) {
      const when = issue.phase === "afterCookieAccept" ? " (after accepting cookies)" : "";
      console.log(`  - ${issue.text}${when}${issue.isNew ? " [new]" : ""}`);
    }

    if (analysis.cookieBannerMissing) {
      console.log(
        `  - Cookie banner did not appear (looked for ${result.cookieBanner.selectors.join(", ")})`,
      );
    }
  }

  console.log("");
  console.log(`Full JSON report: ${reportPath}`);
}

let runFinished = false;

async function main() {
  // If Node runs out of work before the report is written (a browser call
  // that never returns), say so and fail, instead of exiting 0 in silence.
  process.on("exit", (code) => {
    if (!runFinished && code === 0) {
      console.error("Bot run ended early without writing a report. The checker failed; run it again.");
      process.exitCode = 3;
    }
  });

  const injectTestAlert = await consumeTestAlertMarker();

  let sites = config.sites;
  if (config.siteFilter) {
    sites = sites.filter(
      (site) =>
        site.url.toLowerCase().includes(config.siteFilter) ||
        site.name.toLowerCase().includes(config.siteFilter),
    );
    console.log(`SITE_FILTER=${config.siteFilter}: checking ${sites.length} matching site(s).`);
  }

  if (sites.length === 0) {
    console.log("No sites to check.");
    runFinished = true;
    return;
  }

  const previousReports = await loadPreviousReports();
  const results = await runChecks(sites);

  if (injectTestAlert && results.length > 0) {
    results[0].consoleMessages.unshift({
      type: "error",
      text: "Synthetic test console error generated for cron/Slack verification.",
      location: "console-error-bot:test-alert",
    });
    results[0].consoleErrorCount += 1;
  }

  const previousFingerprints = buildPreviousFingerprints(previousReports);
  for (const result of results) {
    result.analysis = classifyResult(result, config.noisePatterns);
    markNewIssues(result, result.analysis, previousFingerprints);
  }

  const reportPath = await writeReport(results);
  await pruneOldReports();
  printSummary(results, reportPath);

  const failing = results.filter((result) => ["down", "errors"].includes(result.analysis.status));
  const unchecked = results.filter((result) => result.analysis.status === "unchecked");

  // Sites the checker could not check are reported too: a silent bot failure
  // would look the same as a clean run.
  if ((failing.length > 0 || unchecked.length > 0) && config.slack.enabled) {
    await sendMessageToConfiguredChannel(buildAlertMessage(results, reportPath));
    console.log("Slack alert sent.");
  }

  runFinished = true;

  // 1 = a site needs attention, 2 = some sites could not be checked,
  // 3 = the run itself failed (see below).
  if (failing.length > 0) {
    process.exitCode = 1;
  } else if (unchecked.length > 0) {
    process.exitCode = 2;
  } else {
    process.exitCode = 0;
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error("Bot run failed.");
    console.error(error);
    runFinished = true;
    process.exitCode = 3;
  });
}

module.exports = { runChecks };
