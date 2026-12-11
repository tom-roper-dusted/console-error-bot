// Writes cookie-banners.csv: one row per site in sites.json with everything
// the checker uses to load it, get past any gate, find and accept the cookie
// banner, plus the outcome of the most recent check found in reports/.
//
// Run with: npm run export:cookie-banners

const fs = require("node:fs");
const path = require("node:path");
const config = require("../src/config");
const sitesFile = require("../sites.json");

const REPO_DIR = path.join(__dirname, "..");
const OUTPUT_PATH = path.join(REPO_DIR, "cookie-banners.csv");

// Mirrors values hardcoded in src/index.js; keep in step if those change.
const VIEWPORT = "1366x900";
const PAGE_LOAD_WAIT = "networkidle2";
const DISCLAIMER_ACCEPT_SELECTOR = "a[href='./?disclaimer=accept']";
const ACCESS_FLOW_STEPS = {
  residenceDisclaimer:
    "wait up to 8s for residence dropdown; set residence + location; submit form; pause 1.5s; " +
    "wait up to 8s for disclaimer accept link; click it; pause 3s",
  clickButton: "wait up to 8s for button; click it; pause 2s",
};

const BANNER_PLUGINS = [
  [/moove-gdpr/, "GDPR Cookie Compliance (Moove)"],
  [/CybotCookiebot/, "Cookiebot"],
  [/cmplz/, "Complianz"],
  [/ccc-notify/, "Civic Cookie Control"],
  [/cn-accept-cookie/, "Cookie Notice"],
];

function bannerPlugin(selectors) {
  const joined = selectors.join(" ");
  const match = BANNER_PLUGINS.find(([pattern]) => pattern.test(joined));
  return match ? match[1] : "Custom";
}

// Most recent result per site URL, searching reports newest first.
function latestResults() {
  const dir = path.join(REPO_DIR, config.outputDir);
  const files = fs.existsSync(dir)
    ? fs.readdirSync(dir).filter((file) => file.endsWith(".json")).sort().reverse()
    : [];
  const byUrl = new Map();

  for (const file of files) {
    let report;
    try {
      report = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"));
    } catch {
      continue;
    }

    for (const result of report.results || []) {
      if (!byUrl.has(result.url)) {
        byUrl.set(result.url, result);
      }
    }
  }

  return byUrl;
}

function csvValue(value) {
  const text = value === undefined || value === null ? "" : String(value);
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

const seconds = (ms) => `${ms / 1000}s`;

const columns = [
  ["Site", (site) => site.name],
  ["URL", (site) => site.url],
  ["Enabled", (site) => (site.enabled === false ? "no" : "yes")],
  ["Cookie banner plugin", (site) => bannerPlugin(site.cookieSelectors || [])],
  ["Cookie accept selector(s)", (site) => (site.cookieSelectors || []).join(" | ")],
  ["Banner wait timeout", () => seconds(config.cookieBannerTimeoutMs)],
  ["Accept method", () => "click up to 3 times (2.5s each to disappear), then DOM click fallback"],
  ["If banner missing", () => "reload page, rerun access flow, check again"],
  ["Access flow type", (site) => site.accessFlow?.type],
  ["Access flow click selector", (site) =>
    site.accessFlow?.type === "clickButton" ? site.accessFlow.selector : ""],
  ["Residence selector", (site) => site.accessFlow?.residenceSelector],
  ["Location selector", (site) => site.accessFlow?.locationSelector],
  ["Residence/location value", (site) => site.accessFlow?.value],
  ["Disclaimer accept selector", (site) =>
    site.accessFlow?.type === "residenceDisclaimer" ? DISCLAIMER_ACCEPT_SELECTOR : ""],
  ["Access flow steps", (site) => ACCESS_FLOW_STEPS[site.accessFlow?.type]],
  ["Page load wait", () => PAGE_LOAD_WAIT],
  ["Navigation timeout", () => seconds(config.navigationTimeoutMs)],
  ["Wait after load", () => seconds(config.waitAfterLoadMs)],
  ["Viewport", () => VIEWPORT],
  ["Session", () => "fresh (no cookies except Cloudflare clearance)"],
  ["Last checked", (site, last) => last?.finishedAt],
  ["Last banner status", (site, last) => last?.cookieBanner?.status],
  ["Last banner selector matched", (site, last) => last?.cookieBanner?.selector],
  ["Last accepted", (site, last) =>
    last ? (last.cookieBanner?.accepted ? `yes (${last.cookieBanner.acceptMethod})` : "no") : ""],
  ["Last HTTP status", (site, last) => last?.mainStatus],
  ["Last blocked by bot protection", (site, last) => (last ? (last.blocked ? "yes" : "no") : "")],
  ["Last final URL", (site, last) => last?.finalUrl],
];

const latest = latestResults();
const lines = [
  columns.map(([header]) => csvValue(header)).join(","),
  ...sitesFile.sites.map((site) =>
    columns.map(([, value]) => csvValue(value(site, latest.get(site.url)))).join(","),
  ),
];

fs.writeFileSync(OUTPUT_PATH, `${lines.join("\n")}\n`);
console.log(`Wrote ${sitesFile.sites.length} sites to ${path.relative(REPO_DIR, OUTPUT_PATH)}`);
