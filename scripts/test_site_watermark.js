"use strict";

// Run with npm test --prefix scripts. Chrome is preinstalled on the Actions runner.
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { chromium } = require("playwright-core");
const expected = require("../_data/site_provenance.json");

const site = new URL(expected.source);
const revision = process.env.GITHUB_SHA ||
  execFileSync("git", ["rev-parse", "HEAD"], { cwd: __dirname, encoding: "utf8" }).trim();
const paths = ["/", "/book-a-meeting/", "/product-design/", "/site-provenance/"];

// Pages deploys independently of this workflow. Even releases with identical
// fingerprints must serve the new revision before the browser checks can pass.
async function openRelease(page, path, deadline, assets) {
  const url = new URL(path, site);
  let last;
  do {
    assets.clear();
    url.searchParams.set("verify", revision + "-" + Date.now());
    try {
      const response = await page.goto(url.href, { waitUntil: "domcontentloaded", timeout: 20000 });
      if (response.ok()) {
        const deployed = await page.evaluate(() =>
          document.getElementById("site-design-provenance")?.dataset.buildRevision);
        if (deployed === revision) return;
        last = deployed || "missing revision marker";
      } else {
        last = "HTTP " + response.status();
      }
    } catch (error) {
      last = error.message;
    }
    console.log("Waiting for Pages at %s (received %s)", path, last);
    await delay(10000);
  } while (Date.now() < deadline);
  throw new Error("Timed out waiting for " + revision + " on " + path + ": " + last);
}

async function checkOfficial(page, path) {
  const info = await page.evaluate(() => {
    const root = document.documentElement;
    const head = document.getElementById("site-design-provenance");
    const body = document.querySelector("[data-design-watermark]");
    const style = getComputedStyle(root);
    if (!head || !body) {
      throw new Error(location.pathname + " missing " + (head ? "body" : "head") + " watermark");
    }
    return {
      head: JSON.parse(head.textContent),
      body: JSON.parse(body.dataset.designWatermark),
      css: ["creator", "source", "identifier"].map(key => {
        const value = style.getPropertyValue("--ec-design-" + key);
        if (!value) throw new Error(location.pathname + " missing CSS watermark " + key);
        return JSON.parse(value);
      }),
      status: root.dataset.siteOriginStatus,
      identifier: root.dataset.siteOrigin,
      credits: document.querySelectorAll("#site-source-credit").length,
      robots: Array.from(document.querySelectorAll('meta[name="robots"]'), tag => tag.content).join(","),
      headHTML: head.outerHTML,
      bodyHTML: body.cloneNode(false).outerHTML
    };
  });
  assert.equal(new URL(page.url()).origin, site.origin);
  assert.equal(new URL(page.url()).pathname, path);
  assert.deepEqual(info.head, expected, path + " head watermark");
  assert.deepEqual(info.body, expected, path + " body watermark");
  assert.deepEqual(info.css, [expected.creator, expected.source, expected.identifier], path + " CSS watermark");
  assert.equal(info.status, "official");
  assert.equal(info.identifier, expected.identifier);
  assert.equal(info.credits, 0, path + " should have no visible credit");
  if (path === "/") {
    assert.doesNotMatch(info.robots, /\b(?:noindex|none)\b/i, "Official homepage should stay indexable");
  }
  console.log("PASS official", path);
  return info;
}

async function checkCopies(page, home, script, css) {
  // Serve only the captured release assets in memory. No copy is published.
  const copy = "https://" + site.hostname + ".example.test/";
  const fixtures = {
    head: [home.headHTML, ""],
    body: ['<script type="application/json" id="site-design-provenance">{invalid</script>', home.bodyHTML],
    css: ['<link rel="stylesheet" href="/main.css">', ""]
  };
  await page.route(copy + "**", route => {
    const path = new URL(route.request().url()).pathname.slice(1);
    if (path === "watermark.js") return route.fulfill({ contentType: "application/javascript", body: script });
    if (path === "main.css") return route.fulfill({ contentType: "text/css", body: css });
    if (!Object.hasOwn(fixtures, path)) return route.abort();
    const [head, body] = fixtures[path];
    return route.fulfill({
      contentType: "text/html; charset=utf-8",
      body: '<!doctype html><html><head>' + head + '<script defer src="/watermark.js"></script></head>' +
        '<body>' + body + '</body></html>'
    });
  });

  for (const marker of Object.keys(fixtures)) {
    await page.goto(copy + marker);
    const credit = page.locator("#site-source-credit");
    assert.ok(await credit.isVisible(), marker + " watermark did not display attribution");
    await page.addScriptTag({ url: copy + "watermark.js" });
    assert.equal(await credit.count(), 1, "Duplicate credit");
    assert.ok((await credit.innerText()).includes(expected.creator));
    assert.equal(await credit.locator("a").getAttribute("href"), expected.source);
    assert.equal(await credit.getAttribute("data-design-origin"), expected.identifier);
    assert.equal(await page.locator("html").getAttribute("data-site-origin-status"), "unverified");
    assert.equal(await page.locator('meta[name="robots"]').getAttribute("content"), "noindex, follow");
    console.log("PASS simulated copy with only the %s marker", marker);
  }
}

async function main() {
  console.log("Checking live watermark for", revision);
  const browser = await chromium.launch({ channel: "chrome" });
  try {
    const page = await browser.newPage();
    // Avoid third-party scripts, analytics, and unrelated images during checks.
    await page.route("**/*", route => {
      const request = route.request();
      const allowed = new URL(request.url()).origin === site.origin &&
        ["document", "stylesheet", "script"].includes(request.resourceType());
      return allowed ? route.fallback() : route.abort();
    });

    const deadline = Date.now() + 12 * 60 * 1000;
    // Reuse exactly the script and stylesheet received by the live homepage.
    const assets = new Map();
    page.on("response", response => {
      if (response.ok()) assets.set(new URL(response.url()).pathname, response);
    });
    for (const path of paths) {
      await openRelease(page, path, deadline, assets);
      const info = await checkOfficial(page, path);
      if (path === "/") {
        assert.ok(assets.has("/assets/js/site-provenance.js"), "Missing live watermark script");
        assert.ok(assets.has("/assets/css/main.css"), "Missing live stylesheet");
        const script = await assets.get("/assets/js/site-provenance.js").body();
        const css = await assets.get("/assets/css/main.css").body();
        assert.ok(script.equals(readFileSync(join(__dirname, "../assets/js/site-provenance.js"))),
          "Deployed watermark script differs from the checked-out release");
        await checkCopies(page, info, script, css);
      }
    }
  } finally {
    await browser.close();
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
