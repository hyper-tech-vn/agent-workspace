import { chromium } from "playwright";
import { qaServer } from "./server.mjs";

async function capture({ origin, url, width, height, steps }, signal) {
  signal.throwIfAborted();
  const browser = await chromium.launch({ headless: true, timeout: 10000 });
  const close = () => browser.close().catch(() => {});
  const deadline = setTimeout(close, 35000);
  signal.addEventListener("abort", close, { once: true });
  try {
    signal.throwIfAborted();
    const context = await browser.newContext({
      viewport: { width, height }, serviceWorkers: "block", acceptDownloads: false,
    });
    await context.route("**/*", async (route) => {
      const requested = new URL(route.request().url());
      if (requested.origin !== origin) return route.abort();
      let response;
      try {
        response = await route.fetch({ maxRedirects: 0, timeout: 8000 });
        const location = response.headers().location;
        if (response.status() >= 300 && response.status() < 400 && location &&
            new URL(location, requested).origin !== origin)
          await route.abort();
        else
          await route.fulfill({ response });
      } catch {
        await route.abort().catch(() => {});
      } finally {
        await response?.dispose().catch(() => {});
      }
    });
    await context.routeWebSocket("**/*", async (socket) => {
      if (new URL(socket.url()).origin.replace(/^ws:/, "http:") === origin) socket.connectToServer();
      else await socket.close();
    });
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    const response = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 10000 });
    if (!response?.ok()) throw Error("Preview did not return success");
    for (const { action, selector, value } of steps) {
      const locator = page.locator(selector);
      if (action === "click") await locator.click();
      else if (action === "fill") await locator.fill(value);
      else {
        await locator.waitFor({ state: "visible" });
        if (action === "text" && !(await locator.innerText()).includes(value))
          throw Error("Preview assertion failed");
      }
    }
    if (new URL(page.url()).origin !== origin) throw Error("Preview left its origin");
    return await page.screenshot({ timeout: 8000 });
  } finally {
    signal.removeEventListener("abort", close);
    clearTimeout(deadline);
    await close();
  }
}

qaServer(capture).listen(8080, "0.0.0.0");
