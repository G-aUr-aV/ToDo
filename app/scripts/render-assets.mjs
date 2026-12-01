#!/usr/bin/env node
// Regenerates the app icons from assets/app-icon.svg and public/favicon.svg, and the
// install screenshots from a demo workspace, with headless Chrome in a throwaway profile.
// Needs Google Chrome (or CHROME_PATH) and, for screenshots, a current `npm run build`.
// Usage: npm run assets [-- icons|screenshots]. The sky in screenshots follows the current time.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { startDemo } from "./demo-workspace.mjs";

const appRoot = path.resolve(import.meta.dirname, "..");
const publicDir = path.join(appRoot, "public");
const only = process.argv[2];
if (only && !["icons", "screenshots"].includes(only)) throw new Error("Choose icons or screenshots, or nothing for both.");
const chromePath = process.env.CHROME_PATH ??
  (process.platform === "darwin" ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" : "google-chrome");

async function openChrome() {
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), "todo-render-"));
  const port = 9300 + Math.floor(Math.random() * 600);
  const chrome = spawn(chromePath, [
    "--headless=new", `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, "--no-first-run",
    "--no-default-browser-check", "--hide-scrollbars", "--disable-extensions", "--allow-file-access-from-files", "about:blank",
  ], { stdio: "ignore" });
  const failed = new Promise((_, reject) => chrome.once("error", (error) => reject(new Error(`Cannot start Chrome at ${chromePath}: ${error.message}. Set CHROME_PATH.`))));
  const close = async () => {
    chrome.kill();
    await delay(300);
    await fs.rm(profile, { recursive: true, force: true });
  };
  try {
    let info;
    for (let attempt = 0; attempt < 75 && !info; attempt++) {
      info = await Promise.race([failed, fetch(`http://127.0.0.1:${port}/json/version`).then((r) => r.json()).catch(() => null)]);
      if (!info) await delay(200);
    }
    if (!info) throw new Error("Chrome did not open its debugging port.");
    const socket = new WebSocket(info.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
    let next = 0;
    const pending = new Map();
    socket.onmessage = (event) => {
      const message = JSON.parse(event.data);
      const waiter = message.id && pending.get(message.id);
      if (!waiter) return;
      pending.delete(message.id);
      message.error ? waiter.reject(new Error(message.error.message)) : waiter.resolve(message.result);
    };
    const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
      const id = ++next;
      pending.set(id, { resolve, reject });
      socket.send(JSON.stringify({ id, method, params, sessionId }));
    });
    const { targetId } = await send("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
    const page = (method, params) => send(method, params, sessionId);
    await page("Page.enable");
    await page("Network.enable");
    return {
      async capture({ url, out, width, height, scale = 1, mobile = false, transparent = false, cookie, theme, wait = 1200 }) {
        await page("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: scale, mobile });
        await page("Emulation.setDefaultBackgroundColorOverride", transparent ? { color: { r: 0, g: 0, b: 0, a: 0 } } : {});
        if (cookie) {
          const [name, ...value] = cookie.split("=");
          await page("Network.setCookie", { name, value: value.join("="), domain: new URL(url).hostname, path: "/", httpOnly: true });
        }
        if (theme) {
          // Appearance is a per-browser setting, so set it on the origin before opening the page.
          await page("Page.navigate", { url: new URL("/healthz", url).href });
          await delay(400);
          await page("Runtime.evaluate", { expression: `localStorage.setItem("todo:appearance", ${JSON.stringify(JSON.stringify({ theme }))})` });
        }
        await page("Page.navigate", { url });
        await delay(wait);
        const format = out.endsWith(".webp") ? "webp" : "png";
        const shot = await page("Page.captureScreenshot", { format, ...(format === "webp" ? { quality: 88 } : {}) });
        await fs.writeFile(out, Buffer.from(shot.data, "base64"));
        console.log("Wrote " + path.relative(appRoot, out));
      },
      async close() {
        socket.close();
        await close();
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}

async function renderIcons(chrome) {
  const pages = await fs.mkdtemp(path.join(os.tmpdir(), "todo-icon-pages-"));
  try {
    const artwork = pathToFileURL(path.join(appRoot, "assets", "app-icon.svg")).href;
    const favicon = pathToFileURL(path.join(publicDir, "favicon.svg")).href;
    const page = async (name, body, style = "") => {
      const file = path.join(pages, name);
      await fs.writeFile(file, `<!doctype html><meta charset="utf-8"><style>html,body{margin:0;background:transparent}img{display:block}${style}</style>${body}`);
      return pathToFileURL(file).href;
    };
    // "any" icons sit on the macOS icon grid: a rounded tile with margin and a soft shadow.
    const tile = await page("tile.html", `<div class="tile"><img src="${artwork}"></div>`,
      ".tile{position:relative;margin:46px 50px;width:412px;height:412px;border-radius:92px;overflow:hidden;box-shadow:0 14px 26px -8px rgb(70 40 110/.38),0 3px 6px rgb(40 20 70/.18)}" +
      ".tile img{width:100%;height:100%}.tile::after{content:'';position:absolute;inset:0;border-radius:inherit;box-shadow:inset 0 2px 0 rgb(255 255 255/.45),inset 0 0 0 1.5px rgb(255 255 255/.22)}");
    // Maskable and Apple icons are full-bleed; the platform applies its own shape.
    const full = await page("full.html", `<img src="${artwork}" width="512" height="512">`);
    const small = await page("favicon.html", `<img src="${favicon}" width="64" height="64">`);
    const jobs = [
      { url: tile, out: "icon-512.png", width: 512, height: 512, transparent: true },
      { url: tile, out: "icon-192.png", width: 512, height: 512, scale: 192 / 512, transparent: true },
      { url: full, out: "icon-maskable-512.png", width: 512, height: 512 },
      { url: full, out: "apple-touch-icon.png", width: 512, height: 512, scale: 180 / 512 },
      { url: small, out: "favicon.png", width: 64, height: 64, transparent: true },
    ];
    for (const job of jobs) await chrome.capture({ ...job, out: path.join(publicDir, job.out) });
  } finally {
    await fs.rm(pages, { recursive: true, force: true });
  }
}

async function renderScreenshots(chrome) {
  const demo = await startDemo();
  try {
    const { tasks } = await demo.request("/api/workspace");
    const open = tasks.find((task) => task.title.startsWith("Draft the hero copy"));
    const dir = path.join(publicDir, "screenshots");
    await fs.mkdir(dir, { recursive: true });
    const shared = { cookie: demo.cookie, wait: 2500 };
    await chrome.capture({ ...shared, url: `${demo.origin}/?task=${open.id}`, out: path.join(dir, "today-wide.webp"), width: 1280, height: 800, theme: "light" });
    await chrome.capture({ ...shared, url: `${demo.origin}/?view=upcoming`, out: path.join(dir, "upcoming-dark-wide.webp"), width: 1280, height: 800, theme: "dark" });
    await chrome.capture({ ...shared, url: `${demo.origin}/?view=today`, out: path.join(dir, "today-narrow.webp"), width: 390, height: 844, scale: 2, mobile: true, theme: "light" });
  } finally {
    await demo.stop();
  }
}

const chrome = await openChrome();
try {
  if (only !== "screenshots") await renderIcons(chrome);
  if (only !== "icons") await renderScreenshots(chrome);
} finally {
  await chrome.close();
}
