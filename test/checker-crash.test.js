// Proves that a crash of the checker's own browser is never reported as a
// site being down. Run with: npm test
//
// The run tests start a real headless Chrome against a local web server and
// kill Chrome part-way through, which is what happened on 8 Dec 2026.

process.env.SLACK_ENABLED = "false";
process.env.HEADLESS = "true";
process.env.WAIT_AFTER_LOAD_MS = "300";
process.env.CHECKER_RETRY_DELAY_MS = "200";
process.env.NAVIGATION_TIMEOUT_MS = "15000";
process.env.CONCURRENCY = "4";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { after, before, test } = require("node:test");
const puppeteer = require("puppeteer");

const { classifyResult, buildPreviousFingerprints, markNewIssues } = require("../src/classify");
const { buildAlertMessage } = require("../src/slack");
const { runChecks } = require("../src/index");

const DOWN_SENTENCE = "didn't load at all";
const SITE_COUNT = 12;

let server;
let served = 0;
let onServed = null;
let baseUrl;
let deadUrl;
const profiles = [];

before(async () => {
  server = http.createServer((request, response) => {
    if (request.url === "/hang") {
      return;
    }

    served += 1;
    if (onServed) {
      onServed(served);
    }

    // Slow enough that several sites are still loading when Chrome is killed.
    setTimeout(() => {
      response.writeHead(200, { "Content-Type": "text/html" });
      response.end(`<!doctype html><title>Test site ${request.url}</title><p>ok</p>`);
    }, 400);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  // A port nothing listens on: a site that is really down.
  const closed = http.createServer();
  await new Promise((resolve) => closed.listen(0, "127.0.0.1", resolve));
  deadUrl = `http://127.0.0.1:${closed.address().port}/`;
  await new Promise((resolve) => closed.close(resolve));
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  for (const dir of profiles) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function testSites() {
  return Array.from({ length: SITE_COUNT }, (_, index) => ({
    name: `Site ${index + 1}`,
    url: `${baseUrl}/site-${index + 1}/`,
  }));
}

// One profile folder per test, reused by every retry in that test, because
// the real bot restarts Chrome on the same profile after a crash.
function launcher() {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "console-bot-test-"));
  profiles.push(userDataDir);
  return () => puppeteer.launch({ headless: true, userDataDir });
}

function killAfter(browser, ms) {
  setTimeout(() => browser.process().kill("SIGKILL"), ms);
}

function analyse(results) {
  for (const result of results) {
    result.analysis = classifyResult(result, []);
  }
  return results;
}

function alertText(results) {
  return JSON.stringify(buildAlertMessage(results, "reports/test.json"));
}

test("Chrome killed mid-run: every site is re-checked and comes back healthy", async () => {
  const rounds = [];
  const results = analyse(
    await runChecks(testSites(), {
      launch: launcher(),
      onRound: ({ round, browser, pending }) => {
        rounds.push(pending.length);
        if (round === 1) {
          // Kill once a few sites are through and the rest are in flight or
          // still queued, whatever the machine's speed.
          served = 0;
          onServed = (count) => {
            if (count === 6) {
              onServed = null;
              killAfter(browser, 900);
            }
          };
        }
      },
    }),
  );

  assert.equal(results.length, SITE_COUNT);
  assert.equal(rounds.length, 2, "expected one retry round");
  assert.ok(rounds[1] > 0 && rounds[1] < SITE_COUNT, `retried ${rounds[1]} sites`);
  for (const result of results) {
    assert.equal(result.navigationStatus, "ok", `${result.name}: ${JSON.stringify(result.pageErrors)}`);
    assert.equal(result.mainStatus, 200);
    assert.equal(result.analysis.status, "ok");
  }
  assert.ok(results.some((result) => result.attempts === 2));
  assert.ok(results.some((result) => result.attempts === 1));
});

test("Chrome dies on every attempt: sites are 'not checked', never 'down'", async () => {
  const rounds = [];
  const results = analyse(
    await runChecks(testSites(), {
      launch: launcher(),
      retries: 2,
      onRound: ({ browser, pending }) => {
        rounds.push(pending.length);
        killAfter(browser, 1200);
      },
    }),
  );

  assert.equal(rounds.length, 3, "first attempt plus two retries");
  const statuses = results.map((result) => result.analysis.status);
  assert.ok(!statuses.includes("down"), `statuses: ${statuses.join(",")}`);
  assert.ok(statuses.includes("unchecked"));
  for (const result of results) {
    assert.ok(["ok", "unchecked"].includes(result.analysis.status));
  }

  const text = alertText(results);
  assert.ok(!text.includes(DOWN_SENTENCE), "alert must not say a site didn't load");
  assert.ok(text.includes("Not checked"));
  assert.ok(text.includes("problem with the bot"));
});

test("Chrome that will not start at all: everything is 'not checked'", async () => {
  const results = analyse(
    await runChecks(testSites().slice(0, 3), {
      retries: 1,
      launch: async () => {
        throw new Error("Failed to launch the browser process");
      },
    }),
  );

  assert.deepEqual(
    results.map((result) => result.analysis.status),
    ["unchecked", "unchecked", "unchecked"],
  );
  const text = alertText(results);
  assert.ok(text.includes("Website check incomplete: 3 sites could not be checked"));
  assert.ok(!text.includes(DOWN_SENTENCE));
});

test("a site that is really down is reported as down, after a second look", async () => {
  const rounds = [];
  const sites = [...testSites().slice(0, 2), { name: "Dead site", url: deadUrl }];
  const results = analyse(
    await runChecks(sites, {
      launch: launcher(),
      onRound: ({ pending }) => rounds.push(pending.map((entry) => entry.site.name)),
    }),
  );

  assert.deepEqual(rounds[1], ["Dead site"], "only the dead site is opened again");
  assert.equal(rounds.length, 2);
  const dead = results.find((result) => result.name === "Dead site");
  assert.equal(dead.analysis.status, "down");
  assert.equal(dead.checkerFailure, false);
  assert.equal(dead.downConfirmed, true);
  assert.equal(dead.attempts, 2);
  assert.match(dead.analysis.downReason, /ERR_CONNECTION_REFUSED/);
  assert.ok(alertText(results).includes(DOWN_SENTENCE));
});

test("a site is never called down on one failed load, even with no retries allowed", async () => {
  const results = analyse(
    await runChecks([{ name: "Dead site", url: deadUrl }], { launch: launcher(), retries: 0 }),
  );
  assert.equal(results[0].analysis.status, "down");
  assert.equal(results[0].downConfirmed, true);
  assert.equal(results[0].attempts, 2);
});

test("a site that fails once and then loads is not reported at all", async () => {
  let hits = 0;
  const flaky = http.createServer((request, response) => {
    hits += 1;
    // Chrome retries a dropped connection once by itself, so drop two.
    if (hits <= 2) {
      request.socket.destroy();
      return;
    }
    response.writeHead(200, { "Content-Type": "text/html" });
    response.end("<!doctype html><title>Flaky</title><p>ok</p>");
  });
  await new Promise((resolve) => flaky.listen(0, "127.0.0.1", resolve));
  try {
    const url = `http://127.0.0.1:${flaky.address().port}/`;
    const results = analyse(await runChecks([{ name: "Flaky", url }], { launch: launcher() }));
    assert.equal(results[0].analysis.status, "ok");
    assert.equal(results[0].attempts, 2);
    assert.ok(!alertText(results).includes(DOWN_SENTENCE));
  } finally {
    await new Promise((resolve) => flaky.close(resolve));
  }
});

test("the checker's own network is down: sites are 'not checked', never 'down'", async () => {
  // Every request, the connectivity probe included, goes to a proxy that is
  // not there. Stands in for Wi-Fi or a VPN dropping during a run.
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "console-bot-test-"));
  profiles.push(userDataDir);
  const offline = () =>
    puppeteer.launch({
      headless: true,
      userDataDir,
      args: ["--proxy-server=127.0.0.1:9", "--proxy-bypass-list=<-loopback>"],
    });

  const results = analyse(await runChecks(testSites().slice(0, 4), { launch: offline, retries: 1 }));
  for (const result of results) {
    assert.equal(result.analysis.status, "unchecked", JSON.stringify(result.pageErrors));
    assert.match(result.analysis.downReason, /checker offline/);
  }
  const text = alertText(results);
  assert.ok(!text.includes(DOWN_SENTENCE));
  assert.ok(text.includes("lost its internet connection"));
});

test("a check that hangs is cut off and reported as 'not checked', and the run still finishes", async () => {
  // /hang never answers. The per-site limit is set below the navigation
  // timeout so the limit is what ends it, as it would for a browser call
  // that never returns.
  const sites = [...testSites().slice(0, 2), { name: "Hanging check", url: `${baseUrl}/hang` }];
  const started = Date.now();
  const results = analyse(
    await runChecks(sites, { launch: launcher(), retries: 1, siteTimeoutMs: 3000 }),
  );

  assert.ok(Date.now() - started < 30000, "run must not wait on the hung check");
  const hung = results.find((result) => result.name === "Hanging check");
  assert.equal(hung.analysis.status, "unchecked");
  assert.equal(hung.attempts, 2);
  assert.match(hung.analysis.downReason, /timed out/);
  assert.equal(hung.checkTimedOut, true);
  const hungText = alertText(results);
  assert.ok(hungText.includes("did not finish in time"));
  assert.ok(!hungText.includes("not a finding about these sites"));
  assert.equal(results.filter((result) => result.analysis.status === "ok").length, 2);
  assert.ok(!alertText(results).includes(DOWN_SENTENCE));
});

test("the real crashed report from 8 Dec 2026 no longer produces 'site down' alerts", () => {
  const report = JSON.parse(
    fs.readFileSync(path.join(__dirname, "fixtures", "crashed-run-2026-12-08.json"), "utf8"),
  );
  const noise = require("../sites.json").noisePatterns.map((pattern) => new RegExp(pattern, "i"));
  for (const result of report.results) {
    result.analysis = classifyResult(result, noise);
  }

  const byStatus = (status) => report.results.filter((result) => result.analysis.status === status);
  assert.equal(byStatus("down").length, 0);
  assert.equal(byStatus("unchecked").length, 16);
  assert.deepEqual(
    byStatus("errors").map((result) => result.name),
    ["Leathwaite"],
  );

  const message = buildAlertMessage(report.results, "reports/test.json");
  const text = JSON.stringify(message);
  assert.ok(!text.includes(DOWN_SENTENCE));
  assert.ok(message.blocks[0].text.text.includes("1 site needs attention"));
  assert.ok(text.includes("Checked 23 of 39 sites"));
  for (const name of ["Cubic3", "Syntura", "Wireless Infrastructure Group"]) {
    assert.ok(text.includes(name));
  }
});

test("an issue is not badged new just because the previous run crashed", () => {
  const url = "https://example.test/";
  const cspError = {
    type: "error",
    text: 'Connecting to \'https://ad.doubleclick.net/ccm/s/collect\' violates the following Content Security Policy directive: "connect-src \'self\'".',
  };
  const checked = (messages) => ({
    name: "Example",
    url,
    finalUrl: url,
    navigationStatus: "ok",
    blocked: false,
    cookieBanner: { status: "not-configured" },
    consoleMessages: messages,
    pageErrors: [],
    failedRequests: [],
    failedResponses: [],
  });
  const crashed = {
    ...checked([]),
    navigationStatus: "failed",
    pageErrors: [{ message: "Navigation failed: checker crashed (Connection closed.)" }],
  };

  const current = checked([cspError]);
  const analysis = classifyResult(current, []);
  // Newest first: the crashed run, then an older run that saw the same issue.
  markNewIssues(
    current,
    analysis,
    buildPreviousFingerprints([{ results: [crashed] }, { results: [checked([cspError])] }]),
  );
  assert.equal(analysis.cspIssues.length, 1);
  assert.equal(analysis.cspIssues[0].isNew, false);

  // A bot-protection page as the previous run is skipped the same way.
  const blockedRun = { ...checked([]), blocked: true };
  const afterBlocked = classifyResult(current, []);
  markNewIssues(
    current,
    afterBlocked,
    buildPreviousFingerprints([{ results: [blockedRun] }, { results: [checked([cspError])] }]),
  );
  assert.equal(afterBlocked.cspIssues[0].isNew, false);

  // A genuinely new issue is still badged.
  const fresh = classifyResult(current, []);
  markNewIssues(current, fresh, buildPreviousFingerprints([{ results: [checked([])] }]));
  assert.equal(fresh.cspIssues[0].isNew, true);
});
