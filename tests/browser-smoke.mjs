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

      const desktop = await page.evaluate(() => ({
        width: document.documentElement.clientWidth,
        scrollWidth: document.documentElement.scrollWidth
      }));
      if (desktop.scrollWidth > desktop.width + 1) {
        desktop.offenders = await page.evaluate(() => {
          const width = document.documentElement.clientWidth;
          return [...document.querySelectorAll("body *")].map((el) => {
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
        });
      }
      assert.ok(desktop.scrollWidth <= desktop.width + 1, `${href}: desktop horizontal overflow ${desktop.scrollWidth}/${desktop.width}; offenders: ${JSON.stringify(desktop.offenders || [])}`);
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
        const dimensions = await page.evaluate(() => ({
          width: document.documentElement.clientWidth,
          scrollWidth: document.documentElement.scrollWidth
        }));
        if (dimensions.scrollWidth > dimensions.width + 1) {
          dimensions.offenders = await page.evaluate(() => {
            const width = document.documentElement.clientWidth;
            return [...document.querySelectorAll("body *")].map((el) => {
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
          });
        }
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

  // Functional acceptance: invoice and quotation calculations, persistence, and reload.
  const functional = [];
  {
    const page = await context.newPage();
    try {
      await page.goto(`${ORIGIN}/invoice.html`, { waitUntil: "networkidle", timeout: 12000 });
      await page.evaluate(() => localStorage.clear());
      await page.reload({ waitUntil: "networkidle" });
      await page.locator('details[data-section="business"] > summary').click();
      await page.locator('details[data-section="items"] > summary').click();
      await page.locator('#invoice-form [name="number"]').fill("QA-INV-001");
      await page.locator('#invoice-form [name="date"]').fill("2026-12-16");
      await page.locator('#invoice-form [name="business"]').fill("PARCHXA QA");
      await page.locator('#invoice-form [name="client"]').fill("Test Client");
      await page.locator("#line-items .item-description").first().fill("Browser audit service");
      await page.locator("#line-items .item-quantity").first().fill("2");
      await page.locator("#line-items .item-price").first().fill("125");
      const total = await page.locator("#preview-total").innerText();
      assert.match(total, /250\.00/, "invoice preview should calculate 2 × 125");
      await page.locator("#save-draft").click();
      await page.waitForFunction(() => JSON.parse(localStorage.getItem("parchxa.invoiceDrafts.v1") || "[]").some((d) => d.number === "QA-INV-001"));
      const saved = await page.evaluate(() => JSON.parse(localStorage.getItem("parchxa.invoiceDrafts.v1") || "[]").find((d) => d.number === "QA-INV-001"));
      assert.equal(saved.items[0].quantity, 2);
      assert.equal(saved.items[0].price, 125);
      functional.push({ workflow: "invoice", status: "passed", total, persisted: true });
    } catch (error) {
      failures.push({ workflow: "invoice", error: error.message });
      functional.push({ workflow: "invoice", status: "failed", error: error.message });
    } finally { await page.close(); }
  }
  {
    const page = await context.newPage();
    try {
      await page.goto(`${ORIGIN}/quote.html`, { waitUntil: "networkidle", timeout: 12000 });
      await page.evaluate(() => localStorage.clear());
      await page.reload({ waitUntil: "networkidle" });
      await page.locator('#quote-form [name="number"]').fill("QA-QUO-001");
      await page.locator('#quote-form [name="client"]').fill("Test Client");
      await page.locator('#quote-form [name="discount"]').fill("0");
      await page.locator('#quote-form [name="tax"]').fill("10");
      await page.locator("#quote-items .item-description").first().fill("Browser audit service");
      await page.locator("#quote-items .item-quantity").first().fill("2");
      await page.locator("#quote-items .item-price").first().fill("125");
      const total = await page.locator("#q-total").innerText();
      assert.match(total, /275\.00/, "quotation preview should calculate 2 × 125 plus 10% tax");
      await page.locator("#save-quote").click();
      await page.waitForFunction(() => JSON.parse(localStorage.getItem("parchxa.quotationDrafts.v1") || "[]").some((d) => d.number === "QA-QUO-001"));
      const saved = await page.evaluate(() => JSON.parse(localStorage.getItem("parchxa.quotationDrafts.v1") || "[]").find((d) => d.number === "QA-QUO-001"));
      assert.equal(saved.items[0].quantity, 2);
      assert.equal(saved.items[0].price, 125);
      functional.push({ workflow: "quotation", status: "passed", total, persisted: true });
    } catch (error) {
      failures.push({ workflow: "quotation", error: error.message });
      functional.push({ workflow: "quotation", status: "failed", error: error.message });
    } finally { await page.close(); }
  }

  await mkdir("artifacts", { recursive: true });
  await writeFile("artifacts/browser-audit.json", JSON.stringify({
    pagesChecked: allPages.length,
    responsiveChecks: 18,
    functional,
    failures,
    pages: results
  }, null, 2));

  const accessibilityCount = results.reduce((sum, page) => sum + (page.accessibility?.length || 0), 0);
  console.log(`Browser audit: ${allPages.length} registered pages; 18 responsive checks; ${functional.length} functional workflows; ${accessibilityCount} page-level accessibility findings.`);
  if (failures.length) {
    console.error(JSON.stringify(failures, null, 2));
    process.exitCode = 1;
  }
} finally {
  if (browser) await browser.close();
  server.kill("SIGTERM");
}
