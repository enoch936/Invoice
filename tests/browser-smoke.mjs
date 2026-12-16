import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { writeFile, mkdir } from "node:fs/promises";
import { tools } from "../js/registry.js";
import { chromium } from "playwright";
import AxeBuilder from "@axe-core/playwright";

const PORT = 4173;
const ORIGIN = `http://127.0.0.1:${PORT}`;
const server = spawn(process.execPath, ["tools/serve.mjs", String(PORT)], {
  cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"]
});
let browser;

async function waitForServer() {
  for (let i = 0; i < 60; i++) {
    try { const r = await fetch(ORIGIN); if (r.ok) return; } catch {}
    await delay(250);
  }
  throw new Error("Local test server did not become ready.");
}

try {
  await waitForServer();
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    viewport: { width: 1440, height: 1000 },
    reducedMotion: "reduce"
  });
  // Keep the audit deterministic and offline: block third-party requests.
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url());
    return url.hostname === "127.0.0.1" || url.hostname === "localhost"
      ? route.continue()
      : route.abort();
  });

  const results = [];
  const failures = [];
  const allPages = [...new Set(tools().map((tool) => tool.href))];

  for (const href of allPages) {
    const page = await context.newPage();
    const pageErrors = [];
    const badLocalResponses = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));
    page.on("response", (response) => {
      if (response.url().startsWith(ORIGIN) && response.status() >= 400) {
        badLocalResponses.push({ status: response.status(), url: response.url() });
      }
    });

    try {
      const response = await page.goto(`${ORIGIN}/${href}`, { waitUntil: "networkidle", timeout: 12000 });
      assert.equal(response?.status(), 200, `${href}: page should return HTTP 200`);
      assert.equal(await page.locator("h1").count(), 1, `${href}: exactly one H1`);
      await page.waitForTimeout(80);

      const desktop = await page.evaluate(() => {
        const width = document.documentElement.clientWidth;
        const offenders = [...document.querySelectorAll("body *")].map((el) => {
          const rect = el.getBoundingClientRect();
          const style = getComputedStyle(el);
          return {
            tag: el.tagName.toLowerCase(),
            id: el.id || null,
            className: typeof el.className === "string" ? el.className.slice(0, 120) : null,
            left: Math.round(rect.left),
            right: Math.round(rect.right),
            width: Math.round(rect.width),
            minWidth: style.minWidth,
            overflowX: style.overflowX
          };
        }).filter((el) => el.right > width + 1 || el.left < -1)
          .sort((a, b) => b.right - a.right).slice(0, 12);
        return { width, scrollWidth: document.documentElement.scrollWidth, offenders };
      });
      assert.ok(desktop.scrollWidth <= desktop.width + 1, `${href}: desktop horizontal overflow ${desktop.scrollWidth}/${desktop.width}; offenders: ${JSON.stringify(desktop.offenders)}`);
      assert.deepEqual(pageErrors, [], `${href}: uncaught browser errors`);
      assert.deepEqual(badLocalResponses, [], `${href}: failed local resources`);

      const axe = await new AxeBuilder({ page })
        .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
        .analyze();
      const critical = axe.violations.filter((v) => v.impact === "critical");
      const pageResult = {
        href,
        status: "passed",
        accessibility: axe.violations.map((v) => ({
          id: v.id, impact: v.impact, help: v.help,
          nodes: v.nodes.map((node) => ({
            target: node.target,
            html: node.html.slice(0, 500),
            summary: node.failureSummary?.slice(0, 1200) || null
          }))
        }))
      };
      results.push(pageResult);
      assert.equal(critical.length, 0, `${href}: critical accessibility violations: ${critical.map((v) => v.id).join(", ")}`);
    } catch (error) {
      failures.push({ href, error: error.message });
      const existing = results.find((item) => item.href === href);
      if (existing) { existing.status = "failed"; existing.error = error.message; }
      else results.push({ href, status: "failed", error: error.message });
    } finally {
      await page.close();
    }
  }

  // Check key workspaces at common mobile widths, not just desktop.
  for (const href of ["index.html", "directory.html", "invoice.html", "quote.html", "math.html", "chart.html"]) {
    for (const width of [320, 375, 768]) {
      const page = await context.newPage();
      await page.setViewportSize({ width, height: 900 });
      try {
        await page.goto(`${ORIGIN}/${href}`, { waitUntil: "networkidle", timeout: 12000 });
        const dimensions = await page.evaluate(() => {
          const width = document.documentElement.clientWidth;
          const offenders = [...document.querySelectorAll("body *")].map((el) => {
            const rect = el.getBoundingClientRect();
            const style = getComputedStyle(el);
            return {
              tag: el.tagName.toLowerCase(),
              id: el.id || null,
              className: typeof el.className === "string" ? el.className.slice(0, 120) : null,
              left: Math.round(rect.left),
              right: Math.round(rect.right),
              width: Math.round(rect.width),
              minWidth: style.minWidth,
              overflowX: style.overflowX
            };
          }).filter((el) => el.right > width + 1 || el.left < -1)
            .sort((a, b) => b.right - a.right).slice(0, 12);
          return { width, scrollWidth: document.documentElement.scrollWidth, offenders };
        });
        assert.ok(
          dimensions.scrollWidth <= dimensions.width + 1,
          `${href} at ${width}px has horizontal overflow: ${dimensions.scrollWidth}px; offenders: ${JSON.stringify(dimensions.offenders)}`
        );
      } catch (error) {
        failures.push({ href, viewport: width, error: error.message });
      } finally {
        await page.close();
      }
    }
  }

  await mkdir("artifacts", { recursive: true });
  await writeFile("artifacts/browser-audit.json", JSON.stringify({
    pagesChecked: allPages.length,
    responsiveChecks: 18,
    failures,
    pages: results
  }, null, 2));

  const accessibilityCount = results.reduce((sum, page) => sum + (page.accessibility?.length || 0), 0);
  console.log(`Browser audit: ${allPages.length} registered pages; 18 responsive checks; ${accessibilityCount} page-level accessibility findings.`);
  if (failures.length) {
    console.error(JSON.stringify(failures, null, 2));
    process.exitCode = 1;
  }
} finally {
  if (browser) await browser.close();
  server.kill("SIGTERM");
}
