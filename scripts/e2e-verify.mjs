#!/usr/bin/env node
/**
 * Hearth Money — Comprehensive Interactive UX & Full-Stack E2E Verification
 *
 * Uses Node 22+ built-in WebSocket + headless Google Chrome over CDP
 * (zero external npm dependencies) against the real Rust + SQLCipher + SPA stack.
 *
 * Verifies:
 *   A) Demo Mode (HEARTH_DEMO_MODE=1 on port 18080):
 *      - Security headers & zero console errors / exceptions / external network calls
 *      - Desktop (1440x900, Dark + Light themes):
 *        * P0-1 regression: .mobile-menu-btn hidden on desktop
 *        * Dashboard: full-width NetWorthChart (3M/6M/1Y), interactive SankeyChart
 *          category drilldown -> live Transactions, Connection Health, Ask Hearth AI +
 *          PrivacyBadge, Upcoming Bills price-hike alerts
 *        * Household isolation (Alex -> Sam -> Alex)
 *        * Theme toggle (L -> light), reload persistence via localStorage, Light-mode
 *          segmented active tab WCAG contrast, L -> dark
 *        * URL hash persistence (#/spend-pulse survives reload)
 *        * Command Palette (Ctrl+K / Meta+K) with ArrowDown / ArrowUp / Enter navigation
 *        * Triage Inbox: live AI Decision Breakdown probability bars, V review suggestion + Z undo,
 *          inline Merchant Name & Notes edit + Z undo, J/K, V + Z, C + Z, S, P (.privacy-blur),
 *          ledger filters (is:pending, amount:>100), Delete + Z undo, N NewTransactionModal
 *        * Spend Pulse: < Month > navigation, 4 baselines, Pace Adjusted toggle, clickable
 *          category & variance-driver drilldowns to Transactions
 *        * Rules: live dry-run preview, create rule, priority up/down reorder,
 *          Apply Rules Retroactively
 *        * Recurring: price-hike badges + Re-detect Recurring Bills
 *        * Reports: 12-Month Net Worth & Income vs Expense SVG charts, create/click/delete
 *          Saved Report, Top Merchants drilldown
 *        * Import: Monarch mapping, reconciliation, linking, replay and preview-only sample
 *        * Settings: Local-Only Mode pill switch (role="switch"), Test Decision Provider,
 *          What Left My Server network_log, JSON & CSV export endpoints (HTTP 200)
 *      - Mobile (390x844):
 *        * Mobile drawer open/close
 *        * Transaction drawer opens and closes on row tap
 *        * Zero horizontal overflow (scrollWidth <= 390) across all 9 routes
 *   B) Production Mode (HEARTH_DEMO_MODE=0 on port 18081, HEARTH_MASTER_KEY_FILE + /data):
 *      - Setup Wizard -> empty Dashboard onboarding card (zero Demo Bar, clean empty Sankey)
 *      - Create real manual account ("Emergency Cash Reserve", $12,500.00) via UI modal
 *      - Load 12-Month Sample Data -> Sample Data status pill, positive Net Worth, 7+ sample
 *        accounts, ~600 transactions, Spend Pulse & Triage AI bars
 *      - Clear Sample Data -> sample removed while real manual account & admin remain intact
 *      - Sign Out -> restart container on same /data + master key -> Sign In -> persistence
 *      - SQLCipher raw ciphertext verification on hearth.db (header != "SQLite format 3\0")
 *      - CLI `--seed-sample-data` populates persistent DB cleanly without touching admin user
 */

import assert from "node:assert/strict";
import { verifyMonarchImport, verifyMonarchSampleSafety, verifyMonarchPersistence, verifyAssetPersistence } from "./e2e-monarch.mjs";
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");

const DEMO_PORT = Number(process.env.HEARTH_E2E_DEMO_PORT ?? 18080);
const PROD_PORT = Number(process.env.HEARTH_E2E_PROD_PORT ?? 18081);
const DOCKER_IMAGE = process.env.HEARTH_E2E_IMAGE ?? "hearth-money:e2e";
const SERVER_BIN = process.env.HEARTH_E2E_BIN ? path.resolve(process.env.HEARTH_E2E_BIN) : null;
const SKIP_DOCKER_BUILD = process.env.HEARTH_E2E_SKIP_BUILD === "1";

const syncCleanups = new Set();
function registerCleanup(fn) {
  syncCleanups.add(fn);
  return () => syncCleanups.delete(fn);
}
function runAllSyncCleanups() {
  for (const fn of syncCleanups) {
    try {
      fn();
    } catch {
      // ignore cleanup errors
    }
  }
  syncCleanups.clear();
}
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    runAllSyncCleanups();
    process.exit(130);
  });
}

if (DEMO_PORT === 8080 || PROD_PORT === 8080 || DEMO_PORT === PROD_PORT) {
  throw new Error(
    `Refusing invalid ports (demo=${DEMO_PORT}, prod=${PROD_PORT}); must use distinct ephemeral ports and never 8080`,
  );
}

function resolveChromeBinary() {
  const candidates = [
    process.env.HEARTH_E2E_CHROME,
    process.env.CHROME_PATH,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ].filter(Boolean);

  for (const cand of candidates) {
    if (fs.existsSync(cand)) {
      return cand;
    }
  }
  throw new Error(
    `Google Chrome binary not found. Set HEARTH_E2E_CHROME to a valid Chrome/Chromium executable.`,
  );
}

function logStep(label) {
  console.log(`\n==> ${label}`);
}

function logOk(detail) {
  console.log(`  [PASS] ${detail}`);
}

async function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function parseCssRgb(str) {
  const m = String(str).match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function relativeLuminance([r, g, b]) {
  const toLinear = (v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
}

function contrastRatio(rgbA, rgbB) {
  const l1 = relativeLuminance(rgbA);
  const l2 = relativeLuminance(rgbB);
  const hi = Math.max(l1, l2);
  const lo = Math.min(l1, l2);
  return (hi + 0.05) / (lo + 0.05);
}

async function waitForChildExit(child, timeoutMs = 5000) {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      resolve();
    }, timeoutMs);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

async function waitForHealthz(baseUrl, expectedDemoMode, label) {
  const deadline = Date.now() + 30_000;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/healthz`);
      if (res.ok) {
        const body = await res.json();
        if (body.status === "ok" && body.demo_mode === expectedDemoMode) {
          logOk(`${label} /healthz healthy (demo_mode=${body.demo_mode})`);
          return body;
        }
        lastErr = new Error(`Unexpected /healthz payload: ${JSON.stringify(body)}`);
      } else {
        lastErr = new Error(`/healthz HTTP ${res.status}`);
      }
    } catch (err) {
      lastErr = err;
    }
    await sleep(250);
  }
  throw new Error(`Timed out waiting for ${label} at ${baseUrl}/healthz: ${lastErr}`);
}

/**
 * Starts either `hearth-server` binary (if HEARTH_E2E_BIN is set) or a Docker container
 * from `DOCKER_IMAGE`, returning an async stop/cleanup handle.
 */
async function startServerInstance({ name, port, demoMode, dbPathHost, secretsDirHost }) {
  const baseUrl = `http://127.0.0.1:${port}`;

  if (SERVER_BIN) {
    const env = {
      ...process.env,
      HEARTH_HOST: "127.0.0.1",
      HEARTH_PORT: String(port),
      HEARTH_DEMO_MODE: demoMode ? "1" : "0",
      HEARTH_STATIC_DIR: path.join(ROOT_DIR, "dist"),
      HEARTH_COOKIE_SECURE: "false",
    };
    if (dbPathHost) {
      env.HEARTH_DB_PATH = dbPathHost;
    } else {
      delete env.HEARTH_DB_PATH;
    }
    if (secretsDirHost) {
      env.HEARTH_MASTER_KEY_FILE = path.join(secretsDirHost, "master.key");
    } else {
      delete env.HEARTH_MASTER_KEY_FILE;
      delete env.HEARTH_MASTER_KEY;
    }

    const logs = [];
    const child = spawn(SERVER_BIN, [], { cwd: ROOT_DIR, env, stdio: ["ignore", "pipe", "pipe"] });
    const unreg = registerCleanup(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
    });
    child.stdout.on("data", (d) => logs.push(d.toString()));
    child.stderr.on("data", (d) => logs.push(d.toString()));

    try {
      await waitForHealthz(baseUrl, demoMode, name);
    } catch (err) {
      unreg();
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGTERM");
        await waitForChildExit(child, 3000);
      }
      throw new Error(`${err.message}\nServer logs:\n${logs.join("")}`);
    }

    return {
      baseUrl,
      stop: async () => {
        unreg();
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGTERM");
          await waitForChildExit(child, 5000);
        }
      },
    };
  }

  const containerName = `hearth-e2e-${name}-${process.pid}-${Date.now()}`;
  const args = [
    "run",
    "-d",
    "--name",
    containerName,
    "-p",
    `127.0.0.1:${port}:8080`,
    "-e",
    `HEARTH_DEMO_MODE=${demoMode ? "1" : "0"}`,
    "-e",
    "HEARTH_COOKIE_SECURE=false",
  ];

  if (dbPathHost) {
    args.push("-v", `${path.dirname(dbPathHost)}:/data`);
    args.push("-e", `HEARTH_DB_PATH=/data/${path.basename(dbPathHost)}`);
  }
  if (secretsDirHost) {
    args.push("-v", `${secretsDirHost}:/run/secrets:ro`);
    args.push("-e", "HEARTH_MASTER_KEY_FILE=/run/secrets/master.key");
  }
  args.push(DOCKER_IMAGE);

  const runRes = spawnSync("docker", args, { encoding: "utf8" });
  if (runRes.status !== 0) {
    throw new Error(`Failed to start Docker container ${containerName}: ${runRes.stderr || runRes.stdout}`);
  }
  const containerId = runRes.stdout.trim();
  const unreg = registerCleanup(() => {
    spawnSync("docker", ["rm", "-f", containerId], { stdio: "ignore" });
  });

  try {
    await waitForHealthz(baseUrl, demoMode, `${name} (${containerName})`);
  } catch (err) {
    unreg();
    const logs = spawnSync("docker", ["logs", containerId], { encoding: "utf8" });
    spawnSync("docker", ["rm", "-f", containerId], { stdio: "ignore" });
    throw new Error(`${err.message}\nContainer logs:\n${logs.stdout}\n${logs.stderr}`);
  }

  return {
    baseUrl,
    containerId,
    stop: async () => {
      unreg();
      spawnSync("docker", ["rm", "-f", containerId], { stdio: "ignore" });
    },
  };
}

/**
 * Runs a one-shot CLI flag (e.g. `--seed-sample-data`) against the persistent DB.
 */
function runServerCli({ cliArgs, dbPathHost, secretsDirHost }) {
  if (SERVER_BIN) {
    const env = {
      ...process.env,
      HEARTH_DEMO_MODE: "0",
      HEARTH_DB_PATH: dbPathHost,
      HEARTH_MASTER_KEY_FILE: path.join(secretsDirHost, "master.key"),
    };
    delete env.HEARTH_MASTER_KEY;
    return spawnSync(SERVER_BIN, cliArgs, { cwd: ROOT_DIR, env, encoding: "utf8" });
  }

  const args = [
    "run",
    "--rm",
    "-e",
    "HEARTH_DEMO_MODE=0",
    "-v",
    `${path.dirname(dbPathHost)}:/data`,
    "-e",
    `HEARTH_DB_PATH=/data/${path.basename(dbPathHost)}`,
    "-v",
    `${secretsDirHost}:/run/secrets:ro`,
    "-e",
    "HEARTH_MASTER_KEY_FILE=/run/secrets/master.key",
    DOCKER_IMAGE,
    ...cliArgs,
  ];
  return spawnSync("docker", args, { encoding: "utf8" });
}

class CdpSession {
  constructor(wsUrl, allowedOrigins) {
    this.wsUrl = wsUrl;
    this.allowedOriginSet = new Set(allowedOrigins.map((u) => new URL(u).origin));
    this.nextId = 1;
    this.pending = new Map();
    this.consoleErrors = [];
    this.pageExceptions = [];
    this.disallowedRequests = [];
    this.ws = null;
  }

  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      const onOpen = () => {
        this.ws.removeEventListener("error", onErr);
        resolve();
      };
      const onErr = (ev) => {
        reject(new Error(`CDP WebSocket error: ${ev?.message ?? "connection failed"}`));
      };
      this.ws.addEventListener("open", onOpen, { once: true });
      this.ws.addEventListener("error", onErr, { once: true });
    });

    this.ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(typeof ev.data === "string" ? ev.data : ev.data.toString());
      if (msg.id !== undefined) {
        const entry = this.pending.get(msg.id);
        if (entry) {
          this.pending.delete(msg.id);
          clearTimeout(entry.timer);
          if (msg.error) {
            entry.reject(new Error(`CDP ${entry.method} error: ${JSON.stringify(msg.error)}`));
          } else {
            entry.resolve(msg.result);
          }
        }
        return;
      }

      if (msg.method === "Runtime.consoleAPICalled") {
        if (msg.params?.type === "error") {
          const text = (msg.params.args ?? [])
            .map((a) => a.value ?? a.description ?? a.type)
            .join(" ");
          this.consoleErrors.push(text);
        }
      } else if (msg.method === "Runtime.exceptionThrown") {
        const details = msg.params?.exceptionDetails;
        const text =
          details?.exception?.description ?? details?.text ?? JSON.stringify(details ?? {});
        this.pageExceptions.push(text);
      } else if (msg.method === "Network.requestWillBeSent") {
        const reqUrl = msg.params?.request?.url ?? "";
        let allowed =
          reqUrl === "about:blank" || reqUrl.startsWith("data:") || reqUrl.startsWith("blob:");
        if (!allowed) {
          try {
            allowed = this.allowedOriginSet.has(new URL(reqUrl).origin);
          } catch {
            allowed = false;
          }
        }
        if (!allowed) {
          this.disallowedRequests.push(reqUrl);
        }
      }
    });

    await this.send("Page.enable");
    await this.send("Runtime.enable");
    await this.send("Network.enable");
    await this.send("Network.setCacheDisabled", { cacheDisabled: true });
  }

  send(method, params = {}, timeoutMs = 15_000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP command timed out after ${timeoutMs}ms: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { method, resolve, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async setViewport(width, height, mobile = false) {
    await this.send("Emulation.setDeviceMetricsOverride", {
      width,
      height,
      deviceScaleFactor: mobile ? 2 : 1,
      mobile,
    });
  }

  async navigate(url) {
    const loadPromise = new Promise((resolve) => {
      const handler = (ev) => {
        const msg = JSON.parse(typeof ev.data === "string" ? ev.data : ev.data.toString());
        if (msg.method === "Page.loadEventFired") {
          this.ws.removeEventListener("message", handler);
          resolve();
        }
      };
      this.ws.addEventListener("message", handler);
    });
    await this.send("Page.navigate", { url });
    await Promise.race([
      loadPromise,
      sleep(10_000).then(() => {
        throw new Error(`Timed out waiting for Page.loadEventFired on ${url}`);
      }),
    ]);
  }

  async reload() {
    const loadPromise = new Promise((resolve) => {
      const handler = (ev) => {
        const msg = JSON.parse(typeof ev.data === "string" ? ev.data : ev.data.toString());
        if (msg.method === "Page.loadEventFired") {
          this.ws.removeEventListener("message", handler);
          resolve();
        }
      };
      this.ws.addEventListener("message", handler);
    });
    await this.send("Page.reload", { ignoreCache: true });
    await Promise.race([
      loadPromise,
      sleep(10_000).then(() => {
        throw new Error("Timed out waiting for Page.loadEventFired on reload");
      }),
    ]);
  }

  async eval(expression) {
    const res = await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      const desc =
        res.exceptionDetails.exception?.description ??
        res.exceptionDetails.text ??
        JSON.stringify(res.exceptionDetails);
      throw new Error(`Page JS evaluation failed: ${desc}\nExpr: ${expression}`);
    }
    return res.result?.value;
  }

  async waitFor(predicateExpr, desc, timeoutMs = 15_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const val = await this.eval(predicateExpr);
      if (val) return val;
      await sleep(60);
    }
    const snippet = await this.eval(`document.body?.innerText?.slice(0, 800) ?? ""`).catch(() => "");
    throw new Error(`Timed out waiting for: ${desc}\nVisible body text:\n${snippet}`);
  }

  async clickSelector(selector, desc = selector) {
    await this.waitFor(`Boolean(document.querySelector(${JSON.stringify(selector)}))`, `element ${desc}`);
    const ok = await this.eval(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return false;
      el.scrollIntoView({ block: "center", inline: "nearest" });
      if (typeof el.click === "function") {
        el.click();
      } else {
        el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
      }
      return true;
    })()`);
    assert.equal(ok, true, `Failed to click ${desc}`);
  }

  async clickButtonByText(patternStr, containerSelector = "body") {
    const clicked = await this.waitFor(
      `(() => {
        const root = document.querySelector(${JSON.stringify(containerSelector)});
        if (!root) return false;
        const rx = new RegExp(${JSON.stringify(patternStr)}, "i");
        const btns = Array.from(root.querySelectorAll("button"));
        const match = btns.find((b) => !b.disabled && rx.test((b.textContent || "").trim()));
        if (!match) return false;
        match.scrollIntoView({ block: "center", inline: "nearest" });
        match.click();
        return true;
      })()`,
      `clickable button /${patternStr}/ inside ${containerSelector}`,
    );
    assert.equal(clicked, true);
  }

  async focusAndType(selector, text) {
    await this.waitFor(`Boolean(document.querySelector(${JSON.stringify(selector)}))`, `input ${selector}`);
    await this.eval(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      el.scrollIntoView({ block: "center", inline: "nearest" });
      el.focus();
      if (typeof el.select === "function") el.select();
    })()`);
    await this.pressKey("Backspace");
    if (text.length > 0) {
      await this.send("Input.insertText", { text });
    }
  }

  async setSelectValue(selector, value) {
    await this.waitFor(`Boolean(document.querySelector(${JSON.stringify(selector)}))`, `select ${selector}`);
    const ok = await this.eval(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return false;
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set;
      if (setter) setter.call(el, ${JSON.stringify(value)});
      else el.value = ${JSON.stringify(value)};
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return el.value === ${JSON.stringify(value)};
    })()`);
    assert.equal(ok, true, `Failed to set select ${selector} to ${value}`);
  }

  async blurActive() {
    await this.eval(`(() => {
      if (document.activeElement && typeof document.activeElement.blur === "function") {
        document.activeElement.blur();
      }
    })()`);
  }

  async pressKey(key, modifiers = 0) {
    const keyDefs = {
      Escape: { code: "Escape", vk: 27 },
      Enter: { code: "Enter", vk: 13 },
      Backspace: { code: "Backspace", vk: 8 },
      Tab: { code: "Tab", vk: 9 },
      ArrowDown: { code: "ArrowDown", vk: 40 },
      ArrowUp: { code: "ArrowUp", vk: 38 },
      a: { code: "KeyA", vk: 65 },
      c: { code: "KeyC", vk: 67 },
      j: { code: "KeyJ", vk: 74 },
      k: { code: "KeyK", vk: 75 },
      l: { code: "KeyL", vk: 76 },
      n: { code: "KeyN", vk: 78 },
      p: { code: "KeyP", vk: 80 },
      s: { code: "KeyS", vk: 83 },
      v: { code: "KeyV", vk: 86 },
      z: { code: "KeyZ", vk: 90 },
    };
    const def = keyDefs[key] ?? {
      code: key.length === 1 ? `Key${key.toUpperCase()}` : key,
      vk: key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0,
    };

    await this.send("Input.dispatchKeyEvent", {
      type: "rawKeyDown",
      key,
      code: def.code,
      modifiers,
      windowsVirtualKeyCode: def.vk,
      nativeVirtualKeyCode: def.vk,
    });
    await this.send("Input.dispatchKeyEvent", {
      type: "keyUp",
      key,
      code: def.code,
      modifiers,
      windowsVirtualKeyCode: def.vk,
      nativeVirtualKeyCode: def.vk,
    });
  }

  assertCleanTelemetry(phase) {
    assert.deepEqual(
      this.consoleErrors,
      [],
      `[${phase}] Unexpected browser console.error(s): ${this.consoleErrors.join(" | ")}`,
    );
    assert.deepEqual(
      this.pageExceptions,
      [],
      `[${phase}] Unexpected uncaught page exception(s): ${this.pageExceptions.join(" | ")}`,
    );
    assert.deepEqual(
      this.disallowedRequests,
      [],
      `[${phase}] Disallowed external network request(s): ${this.disallowedRequests.join(", ")}`,
    );
  }

  close() {
    try {
      this.ws?.close();
    } catch {
      // ignore
    }
  }
}

async function launchChromePage(chromeBin, allowedOrigins) {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "hearth-e2e-chrome-"));
  const chrome = spawn(
    chromeBin,
    [
      "--headless=new",
      "--remote-debugging-port=0",
      `--user-data-dir=${userDataDir}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-networking",
      "--disable-component-update",
      "--disable-sync",
      "--disable-default-apps",
      "--disable-extensions",
      "about:blank",
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  // Chrome's storage process can finish writing after the main process exits.
  const clearProfile = () => fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5 });
  const unreg = registerCleanup(() => {
    try {
      chrome.kill("SIGKILL");
    } catch {
      // ignore
    }
    clearProfile();
  });

  let stderrBuf = "";
  const browserWsUrl = await new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        reject(new Error(`Timed out launching Chrome CDP.\nStderr:\n${stderrBuf}`));
      }
    }, 15_000);

    chrome.stderr.on("data", (chunk) => {
      stderrBuf += chunk.toString();
      if (settled) return;
      const match = stderrBuf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (match) {
        settled = true;
        clearTimeout(timer);
        resolve(match[1]);
      }
    });

    chrome.once("exit", (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error(`Chrome exited prematurely (${code}).\nStderr:\n${stderrBuf}`));
      }
    });
  });

  const debugPort = new URL(browserWsUrl).port;
  const targetsRes = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
  const targets = await targetsRes.json();
  const pageTarget = targets.find((t) => t.type === "page");
  if (!pageTarget?.webSocketDebuggerUrl) {
    await waitForChildExit(chrome, 2000);
    clearProfile();
    throw new Error(`No CDP page target found: ${JSON.stringify(targets)}`);
  }

  const cdp = new CdpSession(pageTarget.webSocketDebuggerUrl, allowedOrigins);
  await cdp.connect();

  return {
    cdp,
    close: async () => {
      unreg();
      cdp.close();
      if (chrome.exitCode === null && chrome.signalCode === null) {
        chrome.kill("SIGTERM");
        await waitForChildExit(chrome, 5000);
      }
      clearProfile();
    },
  };
}

async function verifySecurityHeaders(baseUrl) {
  const res = await fetch(`${baseUrl}/`);
  assert.equal(res.status, 200, `Expected GET / to return 200, got ${res.status}`);
  const csp = res.headers.get("content-security-policy") ?? "";
  assert.match(csp, /default-src 'self'/, `Missing strict CSP header: ${csp}`);
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  assert.equal(res.headers.get("x-frame-options"), "DENY");
  assert.equal(res.headers.get("referrer-policy"), "no-referrer");
  logOk("Strict CSP, X-Content-Type-Options, X-Frame-Options, and Referrer-Policy headers verified");
}

// Use the actual provider client with no credentials, quota or host service.
// In Docker, share only the test container's network and publish no ports.
async function verifyDecisionProvider(cdp, containerId) {
  const fixture = path.join(__dirname, "e2e-decision.mjs");
  const name = `hearth-e2e-decision-${crypto.randomUUID()}`;
  const mock = containerId
    ? spawn("docker", ["run", "--rm", "--name", name, "--network", "container:" + containerId,
        "--read-only", "--cap-drop", "ALL", "--user", "node", "-v", fixture + ":/fixture.mjs:ro",
        "node:22-slim", "node", "/fixture.mjs"], { stdio: ["ignore", "pipe", "inherit"] })
    : spawn(process.execPath, [fixture], { stdio: ["ignore", "pipe", "inherit"] });
  const stop = () => {
    if (containerId) spawnSync("docker", ["rm", "-f", name], { stdio: "ignore" });
    if (mock.exitCode === null && mock.signalCode === null) mock.kill();
  };
  const unregister = registerCleanup(stop);
  let timeout;
  try {
    const port = await new Promise((resolve, reject) => {
      timeout = setTimeout(() => reject(new Error("Local decision fixture did not start")), 60_000);
      mock.once("error", reject);
      mock.once("exit", () => reject(new Error("Local decision fixture exited before listening")));
      mock.stdout.once("data", (data) => resolve(Number(data.toString().trim())));
    });
    assert.ok(Number.isInteger(port) && port > 0 && port <= 65535);
    await cdp.clickSelector(".ai-advanced summary");
    await cdp.focusAndType('.ai-advanced input[type="url"]', `http://127.0.0.1:${port}/v1/decide`);
    await cdp.clickButtonByText("Test Decision Provider", "main");
    await cdp.waitFor(
      `document.querySelector(".ai-check-box.is-ok")?.textContent.includes("Coffee & Cafes (97% confidence")`,
      "Server returned the loopback fixture's classification",
    );
  } finally {
    clearTimeout(timeout);
    unregister();
    stop();
  }
}

async function runDemoE2E(chromeBin, migration = false) {
  logStep(`Phase A: Demo Mode Interactive UX E2E (HEARTH_DEMO_MODE=1 on port ${DEMO_PORT})`);
  const server = await startServerInstance({
    name: "demo",
    port: DEMO_PORT,
    demoMode: true,
  });

  const allowedOrigins = [
    `http://127.0.0.1:${DEMO_PORT}`,
    `http://localhost:${DEMO_PORT}`,
  ];
  let browser = null;

  try {
    await verifySecurityHeaders(server.baseUrl);

    const authStatus = await (await fetch(`${server.baseUrl}/api/v1/auth/status`)).json();
    assert.equal(authStatus.demo_mode, true);
    assert.equal(authStatus.setup_required, false);
    assert.equal(authStatus.current_user?.id, "user-alex");

    browser = await launchChromePage(chromeBin, allowedOrigins);
    const { cdp } = browser;

    // -----------------------------------------------------------------------
    // Desktop 1440x900 (Dark + Light Themes)
    // -----------------------------------------------------------------------
    await cdp.setViewport(1440, 900, false);
    await cdp.send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-color-scheme", value: "dark" }],
    });
    await cdp.navigate(`${server.baseUrl}/`);

    if (migration) {
      await verifyMonarchImport(cdp);
      cdp.assertCleanTelemetry("Guided Monarch import");
      logOk("Monarch migration verified in a fresh vault, with no remote requests or browser errors");
      return;
    }

    // 1. P0-1 regression: .mobile-menu-btn must NOT be visible on desktop
    await cdp.waitFor(
      `document.querySelector(".demo-bar")?.textContent?.includes("Demo Mode") &&
       document.querySelector(".hero-figure")?.textContent?.includes("$") &&
       Boolean(document.querySelector('[data-testid="net-worth-chart"] svg'))`,
      "Demo Bar, Net Worth hero, and NetWorthChart SVG",
    );

    const mobileBtnsDesktop = await cdp.eval(`(() => {
      const btns = Array.from(document.querySelectorAll(".mobile-menu-btn"));
      return btns.map((el) => ({
        ariaLabel: el.getAttribute("aria-label"),
        display: getComputedStyle(el).display,
        visible: el.offsetParent !== null,
      }));
    })()`);
    assert.ok(mobileBtnsDesktop.length >= 2, "Expected topbar & sidebar .mobile-menu-btn elements");
    for (const btn of mobileBtnsDesktop) {
      assert.equal(
        btn.display,
        "none",
        `P0-1 regression: .mobile-menu-btn (${btn.ariaLabel}) must have display:none on desktop, got ${btn.display}`,
      );
      assert.equal(btn.visible, false, `P0-1 regression: .mobile-menu-btn must not be visible on desktop`);
    }
    logOk(`P0-1 regression verified: all ${mobileBtnsDesktop.length} .mobile-menu-btn buttons hidden on 1440px desktop`);

    // 2. Dashboard: NetWorthChart (3M / 6M / 1Y), Connection Health, Ask Hearth AI + PrivacyBadge, Upcoming Bills
    await cdp.waitFor(
      `document.querySelector('[data-testid="sankey-chart"] svg path') && document.querySelector(".variance-spike") && document.body.textContent.includes("StreamFlix")`,
      "Cash flow and recurring bills loaded",
    );
    const dashChecks = await cdp.eval(`(() => {
      const text = document.body.textContent ?? "";
      const hero = document.querySelector(".hero-figure")?.textContent?.trim() ?? "";
      const nwSvg = document.querySelector('[data-testid="net-worth-chart"] svg');
      const nwWidth = nwSvg ? nwSvg.getBoundingClientRect().width : 0;
      const sankey = document.querySelector('svg[aria-label="Cash Flow Sankey diagram"]');
      const sankeyPaths = sankey ? sankey.querySelectorAll("path").length : 0;
      const sankeyRects = sankey ? sankey.querySelectorAll("rect").length : 0;
      const priceHike = document.querySelector(".variance-spike")?.textContent?.trim() ?? "";
      return {
        hasDemoBar: Boolean(document.querySelector(".demo-bar")),
        hero,
        nwWidth,
        sankeyPaths,
        sankeyRects,
        hasConnHealth: text.includes("Connection Health") && text.includes("SimpleFIN Bridge"),
        hasUpcomingBills: text.includes("Upcoming Bills & Alerts") && text.includes("StreamFlix"),
        priceHike,
      };
    })()`);

    assert.equal(dashChecks.hasDemoBar, true, "Demo Bar must be visible");
    assert.match(dashChecks.hero, /^-?\$[\d,]+\.\d{2}$/, `Expected formatted Net Worth figure, got ${dashChecks.hero}`);
    assert.ok(dashChecks.nwWidth >= 450, `Expected full-width NetWorthChart SVG (>=450px), got ${dashChecks.nwWidth}`);
    assert.ok(dashChecks.sankeyPaths >= 2 && dashChecks.sankeyRects >= 3, "Sankey SVG must render flows and nodes");
    assert.equal(dashChecks.hasConnHealth, true, "Connection Health card must render");
    assert.equal(dashChecks.hasUpcomingBills, true, "Upcoming Bills card must render StreamFlix");
    assert.ok(dashChecks.priceHike.includes("%"), `Expected price-hike alert pill, got '${dashChecks.priceHike}'`);

    // Verify NetWorthChart 3M / 6M / 1Y timeframe toggles
    for (const [tf, expectedPts] of [
      ["3M", 3],
      ["6M", 6],
      ["1Y", 12],
    ]) {
      await cdp.clickButtonByText(`^${tf}$`, '[role="group"][aria-label="Net worth timeframe"]');
      await cdp.waitFor(
        `document.querySelector('[data-testid="net-worth-chart"] svg')?.getAttribute("aria-label")?.includes(${JSON.stringify(tf)}) &&
         document.querySelectorAll('[data-testid="net-worth-chart"] svg circle').length === ${expectedPts}`,
        `NetWorthChart ${tf} (${expectedPts} points)`,
      );
    }
    logOk(`Dashboard NetWorthChart (3M/6M/1Y, ${Math.round(dashChecks.nwWidth)}px wide), Connection Health & price-hike alerts (${dashChecks.priceHike}) verified`);

    // Dashboard Ask Hearth AI + PrivacyBadge
    await cdp.clickSelector('[aria-label="Ask Hearth AI"]');
    await cdp.focusAndType('.ask-hearth-input', "How much did we spend on dining?");
    const hasPrivacyBadgeOnAsk = await cdp.eval(
      `Boolean(document.querySelector('.ask-hearth-panel [data-privacy-scope]'))`,
    );
    assert.equal(hasPrivacyBadgeOnAsk, true, "PrivacyBadge must render on Ask Hearth bar");
    await cdp.clickButtonByText("^Ask$", ".ask-hearth-form");
    await cdp.waitFor(
      `(() => {
        const text = document.body.textContent ?? "";
        return text.includes("mock-insights") && text.includes("ms") && text.includes("$") && /dining/i.test(text);
      })()`,
      "Grounded Ask Hearth response rendered",
    );
    await cdp.clickSelector('[aria-label="Close Ask Hearth"]');
    logOk("Dashboard Ask Hearth AI Q&A + PrivacyBadge verified");

    // Interactive SankeyChart click drilldown -> Transactions with category:... & real matching rows
    const sankeyClickedLabel = await cdp.eval(`(() => {
      const svg = document.querySelector('svg[aria-label="Cash Flow Sankey diagram"]');
      if (!svg) return null;
      const groups = Array.from(svg.querySelectorAll("g")).filter((g) => {
        if (g.style.cursor !== "pointer") return false;
        const t = (g.textContent || "").trim();
        return t.length > 0 && !t.includes("Net Savings");
      });
      // Prefer a right-side expense group (those containing a % pill)
      const expenseGroup = groups.find((g) => /%/.test(g.textContent || "")) || groups[0];
      if (!expenseGroup) return null;
      const labelText = expenseGroup.querySelector("text")?.textContent?.trim() ?? "";
      expenseGroup.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
      return labelText;
    })()`);
    assert.ok(sankeyClickedLabel, "Expected a clickable category group inside SankeyChart");

    await cdp.waitFor(
      `window.location.hash === "#/transactions" &&
       (document.querySelector(".triage-toolbar input.input")?.value ?? "").includes("month:") &&
       document.querySelectorAll('[data-testid^="tx-row-"]').length > 0`,
      `Sankey drilldown (${sankeyClickedLabel}) to Transactions with matching rows`,
    );
    const sankeyDrillInfo = await cdp.eval(`({
      query: document.querySelector(".triage-toolbar input.input")?.value ?? "",
      rows: document.querySelectorAll('[data-testid^="tx-row-"]').length,
    })`);
    logOk(`Sankey interactive drilldown verified ("${sankeyClickedLabel}" -> ${sankeyDrillInfo.query}, ${sankeyDrillInfo.rows} live rows)`);

    // 3. Household User Switch (Alex -> Sam -> Alex) & Private Account Isolation
    await cdp.clickButtonByText("^Accounts$", ".sidebar-nav");
    await cdp.waitFor(
      `(document.body.textContent ?? "").includes("Alex Personal Card") && (document.body.textContent ?? "").includes("Joint Checking")`,
      "Alex's accounts including private Alex Personal Card",
    );
    await cdp.clickButtonByText("^Sam$", ".demo-bar-actions");
    await cdp.waitFor(
      `document.querySelector(".sidebar-footer")?.textContent?.includes("Sam") &&
       (document.body.textContent ?? "").includes("Joint Checking") &&
       !(document.body.textContent ?? "").includes("Alex Personal Card")`,
      "Sam view hiding Alex Personal Card",
    );
    await cdp.clickButtonByText("^Alex$", ".demo-bar-actions");
    await cdp.waitFor(
      `document.querySelector(".sidebar-footer")?.textContent?.includes("Alex") &&
       (document.body.textContent ?? "").includes("Alex Personal Card")`,
      "Alex view restoring Alex Personal Card",
    );
    logOk("Household private isolation verified (Alex -> Sam -> Alex)");

    // 4. Theme Toggle (L -> light), reload persistence via localStorage, Light segmented contrast, L -> dark
    await cdp.clickButtonByText("^Dashboard$", ".sidebar-nav");
    await cdp.waitFor(`Boolean(document.querySelector('[role="group"][aria-label="Net worth timeframe"]'))`, "Dashboard loaded");
    await cdp.blurActive();

    const initialTheme = await cdp.eval(`document.documentElement.getAttribute("data-theme")`);
    assert.equal(initialTheme, "dark", `Expected initial theme dark, got ${initialTheme}`);

    await cdp.pressKey("l");
    await cdp.waitFor(
      `document.documentElement.getAttribute("data-theme") === "light" &&
       window.localStorage.getItem("hearth_theme") === "light"`,
      "L key switches theme to light and persists in localStorage",
    );

    // Reload page and confirm light theme persists
    await cdp.reload();
    await cdp.waitFor(
      `document.documentElement.getAttribute("data-theme") === "light" &&
       Boolean(document.querySelector('[role="group"][aria-label="Net worth timeframe"] .segmented-btn.active'))`,
      "Light theme persists after reload",
    );

    // Verify segmented active tab contrast in Light mode
    const segColors = await cdp.eval(`(() => {
      const group = document.querySelector('[role="group"][aria-label="Net worth timeframe"]');
      const active = group?.querySelector(".segmented-btn.active");
      const inactive = group?.querySelector(".segmented-btn:not(.active)");
      if (!active || !inactive) return null;
      const aStyle = getComputedStyle(active);
      const iStyle = getComputedStyle(inactive);
      return {
        activeBg: aStyle.backgroundColor,
        activeFg: aStyle.color,
        inactiveBg: iStyle.backgroundColor,
      };
    })()`);
    assert.ok(segColors, "Segmented control buttons must exist in Light mode");
    const fgRgb = parseCssRgb(segColors.activeFg);
    const bgRgb = parseCssRgb(segColors.activeBg);
    assert.ok(fgRgb && bgRgb, `Expected RGB colors for segmented active tab, got ${JSON.stringify(segColors)}`);
    const segContrast = contrastRatio(fgRgb, bgRgb);
    assert.ok(
      segContrast >= 7.0,
      `Light-mode segmented active tab contrast too low: ${segContrast.toFixed(2)}:1 (${segColors.activeFg} on ${segColors.activeBg})`,
    );
    assert.notEqual(
      segColors.activeBg,
      segColors.inactiveBg,
      "Active segmented tab background must differ visually from inactive tab",
    );

    // Switch back to Dark theme via L
    await cdp.blurActive();
    await cdp.pressKey("l");
    await cdp.waitFor(
      `document.documentElement.getAttribute("data-theme") === "dark" &&
       window.localStorage.getItem("hearth_theme") === null`,
      "L key switches theme back to dark",
    );
    logOk(`Theme toggle & localStorage reload persistence verified (Light active tab contrast ${segContrast.toFixed(1)}:1)`);

    // 5. URL Hash Persistence (#/spend-pulse -> reload -> still on Spend Pulse)
    await cdp.clickButtonByText("^Spend Pulse$", ".sidebar-nav");
    await cdp.waitFor(
      `window.location.hash === "#/spend-pulse" &&
       (document.body.textContent ?? "").includes("Category Consumption & Variance")`,
      "Navigated to #/spend-pulse",
    );
    await cdp.reload();
    await cdp.waitFor(
      `window.location.hash === "#/spend-pulse" &&
       (document.body.textContent ?? "").includes("Category Consumption & Variance")`,
      "Reload preserved #/spend-pulse route",
    );
    logOk("URL hash route persistence verified (#/spend-pulse survived full reload)");

    // 6. Command Palette (Control+K / Meta+K) + ArrowDown / ArrowUp / Enter navigation
    await cdp.blurActive();
    await cdp.pressKey("k", 2); // Control+K
    await cdp.waitFor(
      `Boolean(document.querySelector('[role="dialog"][aria-label="Command Palette"]'))`,
      "Control+K opens Command Palette",
    );
    await cdp.pressKey("Escape");
    await cdp.waitFor(
      `!document.querySelector('[role="dialog"][aria-label="Command Palette"]')`,
      "Escape closes Command Palette (Control+K)",
    );

    await cdp.pressKey("k", 4); // Meta+K
    await cdp.waitFor(
      `Boolean(document.querySelector('[role="dialog"][aria-label="Command Palette"] [role="option"][aria-selected="true"]'))`,
      "Meta+K opens Command Palette with active option",
    );
    const active0 = await cdp.eval(
      `document.querySelector('[role="dialog"][aria-label="Command Palette"] [role="option"][aria-selected="true"]')?.textContent?.trim() ?? ""`,
    );
    await cdp.pressKey("ArrowDown"); // 0 -> 1 (Go to Triage & Ledger)
    await cdp.waitFor(
      `(document.querySelector('[role="dialog"][aria-label="Command Palette"] [role="option"][aria-selected="true"]')?.textContent?.trim() ?? "") !== ${JSON.stringify(active0)}`,
      "ArrowDown moves Command Palette selection",
    );
    const active1 = await cdp.eval(
      `document.querySelector('[role="dialog"][aria-label="Command Palette"] [role="option"][aria-selected="true"]')?.textContent?.trim() ?? ""`,
    );
    await cdp.pressKey("ArrowDown"); // 1 -> 2
    await cdp.waitFor(
      `(document.querySelector('[role="dialog"][aria-label="Command Palette"] [role="option"][aria-selected="true"]')?.textContent?.trim() ?? "") !== ${JSON.stringify(active1)}`,
      "Second ArrowDown advances selection",
    );
    await cdp.pressKey("ArrowUp"); // 2 -> 1 (back to Go to Triage & Ledger)
    await cdp.waitFor(
      `(document.querySelector('[role="dialog"][aria-label="Command Palette"] [role="option"][aria-selected="true"]')?.textContent?.trim() ?? "") === ${JSON.stringify(active1)}`,
      "ArrowUp moves selection back to Triage & Ledger",
    );
    await cdp.pressKey("Enter");
    await cdp.waitFor(
      `!document.querySelector('[role="dialog"][aria-label="Command Palette"]') &&
       window.location.hash === "#/transactions"`,
      "Enter executes Command Palette item and navigates to Triage & Ledger",
    );
    logOk(`Command Palette verified (Ctrl+K, Meta+K, ArrowDown/ArrowUp/Enter -> #/transactions)`);

    // 7. Triage Inbox: live AI Decision Breakdown, V + Z, inline Merchant & Notes edit + Z,
    //    J/K, V + Z, C + Z, S, P (.privacy-blur), ledger filters, Delete + Z, N modal
    const inboxSize = await cdp.eval(`fetch("/api/v1/transactions?unreviewed_only=true").then(r => r.json()).then(rows => rows.length)`);
    assert.ok(inboxSize > 1);
    const rowCount = (n) => `document.querySelectorAll('[data-testid^="tx-row-"]').length === ${n}`;
    const openFirst = async () => {
      if (!(await cdp.eval("!!document.querySelector('.tx-drawer')"))) {
        await cdp.clickSelector('[data-testid="tx-row-0"]');
      }
    };
    await cdp.clickButtonByText("^Triage Inbox$", '[aria-label="Ledger filter"]');
    await cdp.waitFor(
      `${rowCount(inboxSize)} && document.querySelector('[data-testid="tx-row-0"]')?.dataset.focused === "true"`,
      "All unreviewed rows loaded",
    );
    await openFirst();
    const bars = await cdp.waitFor(
      `(() => {
        const bars = document.querySelectorAll('[data-testid="ai-breakdown"] .prob-bar-fill');
        return bars.length >= 2 && document.querySelector(".tx-drawer-actions .btn-primary") && bars.length;
      })()`,
      "Decision breakdown and review action in the transaction drawer",
    );
    await cdp.blurActive();
    await cdp.pressKey("v");
    await cdp.waitFor(`${rowCount(inboxSize - 1)} && document.body.textContent.includes("Reviewed ")`, "V reviews the suggestion");
    await cdp.pressKey("z");
    await cdp.waitFor(rowCount(inboxSize), "Undo restores the unreviewed row");
    await openFirst();

    // Inline Merchant Name edit + save + Z undo
    const origMerchant = await cdp.eval(
      `document.querySelector('input[aria-label="Edit merchant name"]')?.value ?? ""`,
    );
    assert.ok(origMerchant.length > 0, "Expected initial merchant name in transaction drawer");
    await cdp.focusAndType('input[aria-label="Edit merchant name"]', "E2E Renamed Merchant");
    await cdp.pressKey("Enter");
    await cdp.waitFor(
      `(document.querySelector('[data-testid="tx-row-0"]')?.textContent ?? "").includes("E2E Renamed Merchant") &&
       (document.body.textContent ?? "").includes("Renamed merchant")`,
      "Inline merchant rename saved",
    );
    await cdp.blurActive();
    await cdp.pressKey("z");
    await cdp.waitFor(
      `document.querySelector('input[aria-label="Edit merchant name"]')?.value === ${JSON.stringify(origMerchant)}`,
      "Z key undoes inline merchant rename",
    );

    // Inline Notes edit + save + Z undo
    const origNotes = await cdp.eval(
      `document.querySelector('input[aria-label="Transaction note"]')?.value ?? ""`,
    );
    await cdp.focusAndType('input[aria-label="Transaction note"]', "E2E receipt verified");
    await cdp.pressKey("Enter");
    await cdp.waitFor(
      `document.querySelector('input[aria-label="Transaction note"]')?.value === "E2E receipt verified" &&
       (document.body.textContent ?? "").includes("Saved notes")`,
      "Inline notes saved",
    );
    await cdp.blurActive();
    await cdp.pressKey("z");
    await cdp.waitFor(
      `document.querySelector('input[aria-label="Transaction note"]')?.value === ${JSON.stringify(origNotes)}`,
      "Z key undoes inline notes edit",
    );

    // J/K navigation, V review + Z undo, C category + Z undo, S split modal
    await cdp.pressKey("j");
    await cdp.waitFor(
      `document.querySelector('[data-testid="tx-row-1"]')?.getAttribute("data-focused") === "true"`,
      "J key moves focus to row 1",
    );
    await cdp.pressKey("k");
    await cdp.waitFor(
      `document.querySelector('[data-testid="tx-row-0"]')?.getAttribute("data-focused") === "true"`,
      "K key moves focus back to row 0",
    );
    await cdp.pressKey("v");
    await cdp.waitFor(
      rowCount(inboxSize - 1),
      "V key marks row 0 reviewed",
    );
    await cdp.pressKey("z");
    await cdp.waitFor(
      rowCount(inboxSize),
      "Z key undoes review",
    );
    await cdp.pressKey("c");
    const category = '.tx-drawer select[aria-label="Category"]';
    await cdp.waitFor(`document.activeElement.matches('${category}')`, "C focuses category");
    const groceries = await cdp.eval(`Array.from(document.activeElement.options).find(o => o.textContent.startsWith("Groceries"))?.value`);
    assert.ok(groceries, "Groceries is a category option");
    await cdp.setSelectValue(category, groceries);
    await cdp.blurActive();
    await cdp.pressKey("z");
    await cdp.waitFor(`(document.body.textContent ?? "").includes("Undid:")`, "Z undoes category assignment");

    await cdp.pressKey("s");
    await cdp.waitFor(
      `Boolean(document.querySelector('[role="dialog"][aria-label="Split Transaction"]'))`,
      "S key opens Split Transaction modal",
    );
    await cdp.pressKey("Escape");
    await cdp.waitFor(
      `!document.querySelector('[role="dialog"][aria-label="Split Transaction"]')`,
      "Escape closes Split Transaction modal",
    );

    // P -> Privacy Blur
    const blurBefore = await cdp.eval(
      `document.querySelector('[data-testid="money-cell"]')?.classList.contains("privacy-blur")`,
    );
    assert.equal(blurBefore, false, "MoneyCell must not be blurred initially");
    await cdp.pressKey("p");
    await cdp.waitFor(
      `document.querySelectorAll('[data-testid="money-cell"].privacy-blur').length > 0`,
      "P enables .privacy-blur",
    );
    await cdp.pressKey("p");
    await cdp.waitFor(
      `document.querySelectorAll('[data-testid="money-cell"].privacy-blur').length === 0`,
      "P disables .privacy-blur",
    );

    // The Pending shortcut searches all accounts. Restore the inbox before
    // testing the amount query, then verify that resetting keeps its scope.
    const search = 'document.querySelector(".ledger-search-input").value';
    await cdp.clickButtonByText("^Pending$", ".triage-toolbar");
    await cdp.waitFor(`${search}.includes("is:pending") && !(${rowCount(0)}) && document.querySelectorAll('[data-testid^="tx-row-"]').length < ${inboxSize}`, "Pending filter");
    await cdp.clickButtonByText("^Pending$", ".triage-toolbar");
    await cdp.waitFor(`${search} === "" && document.querySelectorAll('[data-testid^="tx-row-"]').length > ${inboxSize}`, "Pending toggles off");
    await cdp.clickButtonByText("^Triage Inbox$", '[aria-label="Ledger filter"]');
    await cdp.waitFor(rowCount(inboxSize), "Restore triage");
    await cdp.focusAndType(".ledger-search-input", "amount:>100");
    await cdp.waitFor(`${search} === "amount:>100" && !(${rowCount(0)}) && document.querySelectorAll('[data-testid^="tx-row-"]').length < ${inboxSize}`, "Amount filter");
    await cdp.clickButtonByText("^Reset filters$", ".triage-toolbar");
    await cdp.waitFor(rowCount(inboxSize), "Reset restores triage");
    await openFirst();
    await cdp.clickButtonByText("Delete Transaction", ".tx-drawer");
    await cdp.waitFor(`${rowCount(inboxSize - 1)} && document.body.textContent.includes("Deleted ")`, "Delete transaction");
    await cdp.blurActive();
    await cdp.pressKey("z");
    await cdp.waitFor(rowCount(inboxSize), "Undo restores the deleted row");

    // N opens NewTransactionModal and creates a manual transaction
    await cdp.blurActive();
    await cdp.pressKey("n");
    await cdp.waitFor(
      `Boolean(document.querySelector('[role="dialog"][aria-label="New Transaction"]'))`,
      "N key opens NewTransactionModal",
    );
    await cdp.focusAndType(
      '[role="dialog"][aria-label="New Transaction"] input[placeholder*="Farmers Market"]',
      "E2E Artisan Bakery",
    );
    await cdp.focusAndType(
      '[role="dialog"][aria-label="New Transaction"] input[placeholder="42.50"]',
      "18.75",
    );
    await cdp.focusAndType(
      '[role="dialog"][aria-label="New Transaction"] input[placeholder*="Receipt memo"]',
      "Manual E2E entry",
    );
    await cdp.clickButtonByText("^Add Transaction$", '[role="dialog"][aria-label="New Transaction"]');
    await cdp.waitFor(
      `!document.querySelector('[role="dialog"][aria-label="New Transaction"]') &&
       (document.body.textContent ?? "").includes("Added E2E Artisan Bakery")`,
      "NewTransactionModal created manual transaction",
    );
    await cdp.clickButtonByText("^All Transactions$", '[role="tablist"][aria-label="Ledger filter"]');
    await cdp.waitFor(
      `(document.querySelector(".triage-list")?.textContent ?? "").includes("E2E Artisan Bakery") &&
       (document.querySelector(".triage-list")?.textContent ?? "").includes("$18.75")`,
      "Created manual transaction visible in All Transactions ledger",
    );
    logOk(
      `Triage Inbox verified (AI ${bars} prob bars, review/Z, Merchant & Notes edit/Z, J/K/V/C/S/P, quick chips, Delete/Z, N manual tx)`,
    );

    // 8. Spend Pulse: < Month > nav, 4 baseline tabs, Pace Adjusted toggle, clickable category & driver drilldowns
    await cdp.clickButtonByText("^Spend Pulse$", ".sidebar-nav");
    await cdp.waitFor(
      `(document.body.textContent ?? "").includes("Category Consumption & Variance") &&
       Boolean(document.querySelector('[data-testid="spend-pulse-month"]'))`,
      "Spend Pulse page load",
    );

    const initMonthLabel = await cdp.eval(
      `document.querySelector('[data-testid="spend-pulse-month"]')?.textContent?.trim() ?? ""`,
    );
    await cdp.clickSelector('button[aria-label="Previous month"]', "Previous month button");
    await cdp.waitFor(
      `(document.querySelector('[data-testid="spend-pulse-month"]')?.textContent?.trim() ?? "") !== ${JSON.stringify(initMonthLabel)}`,
      "Previous month updated Spend Pulse month",
    );
    await cdp.clickSelector('button[aria-label="Next month"]', "Next month button");
    await cdp.waitFor(
      `(document.querySelector('[data-testid="spend-pulse-month"]')?.textContent?.trim() ?? "") === ${JSON.stringify(initMonthLabel)}`,
      "Next month restored original Spend Pulse month",
    );

    for (const label of ["vs Last Month", "vs 3-Mo Avg", "vs 6-Mo Avg", "vs Last Year"]) {
      await cdp.clickButtonByText(`^${label}$`, '[role="tablist"][aria-label="Spend Pulse baseline"]');
      await cdp.waitFor(
        `(document.body.textContent ?? "").includes(${JSON.stringify(`Baseline (${label})`)})`,
        `Spend Pulse baseline ${label}`,
      );
    }

    await cdp.clickSelector('main input[type="checkbox"]', "Pace Adjusted checkbox");
    await cdp.waitFor(
      `(document.body.textContent ?? "").includes("Full-month rolling baseline")`,
      "Pace Adjusted toggled OFF",
    );
    await cdp.clickSelector('main input[type="checkbox"]', "Pace Adjusted checkbox");
    await cdp.waitFor(
      `(document.body.textContent ?? "").includes("Matched through day")`,
      "Pace Adjusted toggled ON",
    );

    // Clickable category row drilldown -> Transactions
    await cdp.clickSelector("main table.data-table tbody tr:not(.table-group-row)", "Spend Pulse category row");
    await cdp.waitFor(
      `window.location.hash === "#/transactions" &&
       (document.querySelector(".triage-toolbar input.input")?.value ?? "").includes("category:") &&
       document.querySelectorAll('[data-testid^="tx-row-"]').length > 0`,
      "Spend Pulse category row drilldown to Transactions",
    );

    // Return to Spend Pulse and test clickable Variance Driver drilldown
    await cdp.clickButtonByText("^Spend Pulse$", ".sidebar-nav");
    await cdp.waitFor(`Boolean(document.querySelector("main .driver-card"))`, "Spend Pulse Variance Drivers rendered");
    await cdp.clickSelector("main .driver-card", "Variance Driver card");
    await cdp.waitFor(
      `window.location.hash === "#/transactions" &&
       (document.querySelector(".triage-toolbar input.input")?.value ?? "").trim().length > 0 &&
       document.querySelectorAll('[data-testid^="tx-row-"]').length > 0`,
      "Spend Pulse Variance Driver drilldown to Transactions",
    );
    logOk("Spend Pulse verified (< Month > nav, 4 baselines, Pace Adjusted, category & driver drilldowns)");

    // 9. Rules: live dry-run preview, create rule, priority ↑/↓ reorder, Apply Rules Retroactively
    await cdp.clickButtonByText("^Rules & AI$", ".sidebar-nav");
    await cdp.waitFor(
      `(document.body.textContent ?? "").includes("Live Dry-Run Preview")`,
      "Rules & AI page load",
    );
    await cdp.eval(`(() => {
      const label = Array.from(document.querySelectorAll("main label")).find((l) =>
        (l.textContent ?? "").includes("If Merchant Contains"),
      );
      const merchInput = label?.querySelector("input");
      if (!merchInput) throw new Error("Missing If Merchant Contains input");
      merchInput.focus();
      merchInput.select();
    })()`);
    await cdp.pressKey("Backspace");
    await cdp.send("Input.insertText", { text: "Osteria" });
    await cdp.waitFor(
      `(() => {
        const badge = Array.from(document.querySelectorAll("main .badge")).find((b) => /\\d+ matches/.test(b.textContent ?? ""));
        if (!badge) return false;
        const n = parseInt(badge.textContent ?? "0", 10);
        return n > 0 && (document.body.textContent ?? "").includes("Osteria Bella");
      })()`,
      "Live Dry-Run Preview updating with Osteria matches",
    );

    // Create new rule
    await cdp.focusAndType('main input[placeholder*="Coffee Roasters"]', "E2E Osteria Rule");
    await cdp.clickButtonByText("^Save Rule$", "main");
    await cdp.waitFor(
      `(document.body.textContent ?? "").includes("E2E Osteria Rule") &&
       Boolean(document.querySelector('button[aria-label="Move E2E Osteria Rule up"]:enabled'))`,
      "Created E2E Osteria Rule in Ordered Rules table",
    );

    // Priority ↑ / ↓ reorder
    const getRuleRowIndex = () =>
      cdp.eval(`(() => {
        const tables = Array.from(document.querySelectorAll("main table.data-table"));
        const rulesTable = tables[tables.length - 1];
        if (!rulesTable) return -1;
        const rows = Array.from(rulesTable.querySelectorAll("tbody tr"));
        return rows.findIndex((tr) => (tr.textContent || "").includes("E2E Osteria Rule"));
      })()`);
    const idxBefore = await getRuleRowIndex();
    assert.ok(idxBefore >= 1, `Expected new rule at index >= 1, got ${idxBefore}`);

    await cdp.clickSelector('button[aria-label="Move E2E Osteria Rule up"]:enabled', "Move E2E Osteria Rule up");
    await cdp.waitFor(
      `(() => {
        const tables = Array.from(document.querySelectorAll("main table.data-table"));
        const rulesTable = tables[tables.length - 1];
        const rows = Array.from(rulesTable?.querySelectorAll("tbody tr") ?? []);
        return rows.findIndex((tr) => (tr.textContent || "").includes("E2E Osteria Rule")) === ${idxBefore - 1};
      })()`,
      "Rule moved up in priority",
    );

    await cdp.clickSelector('button[aria-label="Move E2E Osteria Rule down"]:enabled', "Move E2E Osteria Rule down");
    await cdp.waitFor(
      `(() => {
        const tables = Array.from(document.querySelectorAll("main table.data-table"));
        const rulesTable = tables[tables.length - 1];
        const rows = Array.from(rulesTable?.querySelectorAll("tbody tr") ?? []);
        return rows.findIndex((tr) => (tr.textContent || "").includes("E2E Osteria Rule")) === ${idxBefore};
      })()`,
      "Rule moved back down in priority",
    );

    // Apply Rules Retroactively
    await cdp.clickButtonByText("Apply Rules Retroactively", "main");
    await cdp.waitFor(
      `/Applied rules retroactively|All transactions already match active rules/i.test(document.body.textContent ?? "")`,
      "Apply Rules Retroactively completed",
    );
    logOk("Rules verified (live dry-run, create rule, priority ↑/↓ reorder, Apply Rules Retroactively)");

    // 10. Recurring: Re-detect Recurring Bills + price-hike badges
    await cdp.clickButtonByText("^Recurring$", ".sidebar-nav");
    await cdp.clickButtonByText("^List$", "main");
    await cdp.waitFor(
      `(document.body.textContent ?? "").includes("Detected Recurring Series") &&
       Array.from(document.querySelectorAll("main .pill-badge.tone-red")).some(badge => badge.textContent.includes("%"))`,
      "Recurring page with price-hike badge",
    );
    await cdp.clickButtonByText("Re-detect Recurring Bills", "main");
    await cdp.waitFor(
      `/Detected \\d+ recurring/i.test(document.body.textContent ?? "") &&
       Array.from(document.querySelectorAll("main .pill-badge.tone-red")).some(badge => badge.textContent.includes("%"))`,
      "Re-detect Recurring Bills completed with price-hike badges",
    );
    logOk("Recurring verified (Re-detect Recurring Bills + price-hike alerts)");

    // 11. Reports: 12-Month Net Worth & Income vs Expense SVG charts, Saved Report CRUD, Top Merchants drilldown
    await cdp.clickButtonByText("^Reports$", ".sidebar-nav");
    await cdp.clickButtonByText("^Net Worth$", "main");
    await cdp.waitFor(`document.querySelectorAll('[data-testid="reports-networth-chart"] svg rect').length >= 6`, "Net worth bars");
    await cdp.clickButtonByText("^Trends$", "main");
    await cdp.waitFor(`document.querySelectorAll('[data-testid="income-expense-chart"] svg rect').length >= 12`, "Income vs expense bars");

    // Create + click + delete Saved Report
    await cdp.focusAndType('main input[placeholder="New report name..."]', "Q4 E2E Review");
    await cdp.clickButtonByText("^Save View$", "main");
    await cdp.waitFor(
      `Boolean(document.querySelector('button[aria-label="Delete saved report Q4 E2E Review"]'))`,
      "Saved Report Q4 E2E Review created",
    );
    await cdp.clickButtonByText("^Q4 E2E Review$", "main");
    await cdp.waitFor(
      `(document.body.textContent ?? "").includes("Loaded saved view: Q4 E2E Review")`,
      "Clicked Saved Report Q4 E2E Review",
    );
    await cdp.clickSelector('button[aria-label="Delete saved report Q4 E2E Review"]', "Delete Q4 E2E Review");
    await cdp.clickSelector('[aria-label="Confirm delete saved report Q4 E2E Review"]');
    await cdp.waitFor(
      `!document.querySelector('button[aria-label="Delete saved report Q4 E2E Review"]')`,
      "Deleted Saved Report Q4 E2E Review",
    );

    // Top Merchants drilldown
    await cdp.clickButtonByText("^Spending$", "main");
    await cdp.clickSelector("main .reports-merchant-row", "First merchant");
    await cdp.waitFor(
      `window.location.hash === "#/transactions" &&
       (document.querySelector(".triage-toolbar input.input")?.value ?? "").trim().length > 0 &&
       document.querySelectorAll('[data-testid^="tx-row-"]').length > 0`,
      "Reports Top Merchants drilldown to Transactions",
    );
    logOk("Reports verified (Net Worth & Income vs Expense SVG charts, Saved Report create/click/delete, Top Merchants drilldown)");

    // 12. Monarch runs first to keep its imported history isolated from this ledger.
    // 13. Settings: Local-Only pill switch (role="switch"), Test Decision Provider, What Left My Server, JSON/CSV exports
    await cdp.clickButtonByText("^Settings$", ".sidebar-nav");
    await cdp.clickSelector("#settings-tab-privacy");
    await cdp.waitFor(
      `Boolean(document.querySelector('button[role="switch"][aria-label="Toggle Local-Only Mode"]')) &&
       (document.body.textContent ?? "").includes("What Left My Server")`,
      "Settings page loaded with Local-Only switch and What Left My Server",
    );

    const initialSwitchState = await cdp.eval(
      `document.querySelector('button[role="switch"][aria-label="Toggle Local-Only Mode"]')?.getAttribute("aria-checked")`,
    );
    const flippedState = initialSwitchState === "true" ? "false" : "true";
    await cdp.clickSelector('button[role="switch"][aria-label="Toggle Local-Only Mode"]', "Local-Only switch");
    await cdp.waitFor(
      `document.querySelector('button[role="switch"][aria-label="Toggle Local-Only Mode"]')?.getAttribute("aria-checked") === ${JSON.stringify(flippedState)}`,
      `Local-Only pill switch toggled to ${flippedState}`,
    );
    await cdp.clickSelector('button[role="switch"][aria-label="Toggle Local-Only Mode"]', "Local-Only switch restore");
    await cdp.waitFor(
      `document.querySelector('button[role="switch"][aria-label="Toggle Local-Only Mode"]')?.getAttribute("aria-checked") === ${JSON.stringify(initialSwitchState)}`,
      `Local-Only pill switch restored to ${initialSwitchState}`,
    );

    await cdp.clickSelector("#settings-tab-ai");
    await verifyDecisionProvider(cdp, server.containerId);
    await cdp.clickSelector("#settings-tab-privacy");

    // What Left My Server network_log
    const netLogInfo = await cdp.waitFor(
      `(() => {
        const cards = Array.from(document.querySelectorAll("main .card"));
        const card = cards.find((c) => (c.textContent ?? "").includes("What Left My Server"));
        if (!card) return null;
        const rows = card.querySelectorAll("tbody tr");
        if (rows.length === 0) return null;
        const text = card.textContent ?? "";
        if (text.includes("No outbound network entries")) return null;
        return { rowCount: rows.length, hasLocalScope: Boolean(card.querySelector('[data-privacy-scope]')) };
      })()`,
      "What Left My Server network_log rows",
    );
    assert.ok(netLogInfo.rowCount >= 5, `Expected >= 5 network_log rows, got ${netLogInfo.rowCount}`);
    assert.equal(netLogInfo.hasLocalScope, true, "network_log rows must render PrivacyBadge");

    // JSON & CSV export endpoints return HTTP 200
    await cdp.clickSelector("#settings-tab-data");
    const exportCheck = await cdp.eval(`(async () => {
      const jsonHref = document.querySelector('a[download="hearth-export.json"]')?.getAttribute("href") || "/api/v1/export/json";
      const csvHref = document.querySelector('a[download="hearth-transactions.csv"]')?.getAttribute("href") || "/api/v1/export/csv";
      const [jRes, cRes] = await Promise.all([
        fetch(jsonHref, { credentials: "include" }),
        fetch(csvHref, { credentials: "include" }),
      ]);
      const jData = jRes.ok ? await jRes.json() : null;
      const cText = cRes.ok ? await cRes.text() : "";
      return {
        jsonStatus: jRes.status,
        jsonAccounts: Array.isArray(jData?.accounts) ? jData.accounts.length : 0,
        jsonTx: Array.isArray(jData?.transactions) ? jData.transactions.length : 0,
        csvStatus: cRes.status,
        csvLines: cText.trim().split(/\\r?\\n/).length,
      };
    })()`);
    assert.equal(exportCheck.jsonStatus, 200, `Expected /api/v1/export/json 200, got ${exportCheck.jsonStatus}`);
    assert.ok(exportCheck.jsonAccounts >= 6 && exportCheck.jsonTx >= 100, "JSON export must include accounts and transactions");
    assert.equal(exportCheck.csvStatus, 200, `Expected /api/v1/export/csv 200, got ${exportCheck.csvStatus}`);
    assert.ok(exportCheck.csvLines >= 100, `Expected >=100 CSV export lines, got ${exportCheck.csvLines}`);
    logOk(
      `Settings verified (Local-Only pill switch, Test Decision Provider, ${netLogInfo.rowCount} network_log rows, JSON/CSV exports HTTP 200)`,
    );

    // -----------------------------------------------------------------------
    // Mobile 390x844
    // -----------------------------------------------------------------------
    await cdp.setViewport(390, 844, true);
    await cdp.clickButtonByText("^Dashboard$", ".sidebar-nav");
    await cdp.waitFor(
      `document.querySelector('button[aria-label="Open navigation"]')?.offsetParent !== null`,
      "Mobile navigation button visible at 390px",
    );

    // Drawer open & close
    await cdp.clickSelector('button[aria-label="Open navigation"]', "Open navigation button");
    await cdp.waitFor(
      `document.querySelector("aside.sidebar")?.classList.contains("open") &&
       document.querySelector(".drawer-backdrop")?.classList.contains("open")`,
      "Mobile drawer opens cleanly",
    );
    await cdp.clickSelector('button[aria-label="Close navigation"]', "Close navigation button");
    await cdp.waitFor(
      `!document.querySelector("aside.sidebar")?.classList.contains("open")`,
      "Mobile drawer closes cleanly",
    );

    // The inline transaction drawer is closed until the first tap
    await cdp.clickSelector('button[aria-label="Open navigation"]', "Open navigation button");
    await cdp.waitFor(`document.querySelector("aside.sidebar")?.classList.contains("open")`, "Drawer open");
    await cdp.clickButtonByText("^Triage & Ledger", ".sidebar-nav");
    await cdp.waitFor(
      `!document.querySelector("aside.sidebar")?.classList.contains("open") &&
       Boolean(document.querySelector('[data-testid="tx-row-0"]'))`,
      "Mobile Triage & Ledger loaded",
    );

    assert.equal(await cdp.eval('!!document.querySelector(".tx-drawer")'), false);
    await openFirst();
    await cdp.waitFor('document.querySelector(".tx-drawer")?.offsetHeight > 0', "Mobile transaction drawer opens");
    await cdp.clickSelector('[data-testid="tx-row-0"]');
    await cdp.waitFor('!document.querySelector(".tx-drawer")', "Mobile transaction drawer closes");
    logOk("Mobile transaction drawer opens and closes on row tap");

    // Check horizontal overflow (scrollWidth <= 390) across all 9 routes
    const mobileRoutes = [
      "Dashboard",
      "Triage & Ledger",
      "Spend Pulse",
      "Accounts",
      "Rules & AI",
      "Recurring",
      "Reports",
      "Import & Monarch",
      "Settings",
    ];
    for (const label of mobileRoutes) {
      await cdp.clickSelector('button[aria-label="Open navigation"]', "Open navigation button");
      await cdp.waitFor(
        `document.querySelector("aside.sidebar")?.classList.contains("open")`,
        "Drawer open for route switch",
      );
      await cdp.clickButtonByText(`^${label}`, ".sidebar-nav");
      await cdp.waitFor(
        `!document.querySelector("aside.sidebar")?.classList.contains("open")`,
        `Drawer auto-closed after clicking ${label}`,
      );
      await sleep(220);
      const metrics = await cdp.eval(`({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      })`);
      assert.ok(
        metrics.scrollWidth <= 390,
        `Mobile horizontal overflow on "${label}" at 390px: scrollWidth=${metrics.scrollWidth}`,
      );
    }
    logOk(`Mobile 390x844 drawer open/close & zero horizontal overflow verified across all ${mobileRoutes.length} routes`);

    cdp.assertCleanTelemetry("Demo Mode");
    logOk("Zero console errors, zero uncaught exceptions, zero external network requests in Demo Mode");
  } finally {
    try {
      await browser?.close();
    } finally {
      await server.stop();
    }
  }
}

async function runProductionE2E(chromeBin) {
  logStep(`Phase B: Production Mode E2E Verification (HEARTH_DEMO_MODE=0 on port ${PROD_PORT})`);
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hearth-e2e-prod-"));
  const unregTmp = registerCleanup(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });
  const dataDir = path.join(tmpRoot, "data");
  const secretsDir = path.join(tmpRoot, "secrets");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(secretsDir, { recursive: true });
  fs.chmodSync(dataDir, process.platform === "darwin" ? 0o700 : 0o777);
  fs.chmodSync(secretsDir, process.platform === "darwin" ? 0o700 : 0o755);

  const keyFile = path.join(secretsDir, "master.key");
  // Write 64 hex chars directly without printing or logging key material.
  fs.writeFileSync(keyFile, `${crypto.randomBytes(32).toString("hex")}\n`, {
    mode: process.platform === "darwin" ? 0o600 : 0o644,
  });

  const dbHostPath = path.join(dataDir, "hearth.db");
  const allowedOrigins = [
    `http://127.0.0.1:${PROD_PORT}`,
    `http://localhost:${PROD_PORT}`,
  ];

  let server = null;
  let browser = null;

  try {
    server = await startServerInstance({
      name: "prod-1",
      port: PROD_PORT,
      demoMode: false,
      dbPathHost: dbHostPath,
      secretsDirHost: secretsDir,
    });

    await verifySecurityHeaders(server.baseUrl);
    const initialAuth = await (await fetch(`${server.baseUrl}/api/v1/auth/status`)).json();
    assert.equal(initialAuth.setup_required, true);
    assert.equal(initialAuth.demo_mode, false);
    assert.equal(initialAuth.current_user, null);
    logOk("Fresh Production boot reports setup_required=true, demo_mode=false");

    browser = await launchChromePage(chromeBin, allowedOrigins);
    const { cdp } = browser;
    await cdp.setViewport(1440, 900, false);
    await cdp.navigate(`${server.baseUrl}/`);

    // 1. Setup Wizard (zero Demo Bar)
    await cdp.waitFor(
      `(document.body.textContent ?? "").includes("Initialize Household Vault") &&
       !document.querySelector(".demo-bar")`,
      "Setup Wizard rendered without Demo Bar",
    );

    const adminEmail = "jordan@hearth.local";
    const adminPass = "hearth-e2e-pass-2026";
    const accountName = "Emergency Cash Reserve";

    await cdp.focusAndType("#auth-display-name", "Jordan Admin");
    await cdp.focusAndType("#auth-email", adminEmail);
    await cdp.focusAndType("#auth-password", adminPass);
    await cdp.clickButtonByText("^Create Admin Account$");

    // 2. Empty Dashboard shows Welcome / Get Started onboarding card (zero Demo Bar, clean empty Sankey)
    await cdp.waitFor(
      `Boolean(document.querySelector('section[aria-label="Welcome to Hearth Money"]')) &&
       (document.body.textContent ?? "").includes("Welcome to Hearth Money — Get Started") &&
       !document.querySelector('[data-testid="sankey-chart"]') &&
       !document.querySelector(".demo-bar") &&
       !!document.querySelector('[aria-label="Sign Out"]')`,
      "Empty Production Dashboard shows Welcome/Get Started onboarding + clean empty Sankey",
    );
    logOk("Empty Production Dashboard verified (Welcome/Get Started onboarding card, clean empty Sankey, zero Demo Bar)");

    await verifyMonarchSampleSafety(cdp);
    logOk("Monarch sample is preview-only in an empty production vault");

    // 3. Create real manual account via + Add Manual Account modal
    await cdp.clickButtonByText("Add Manual Account", 'section[aria-label="Welcome to Hearth Money"]');
    await cdp.waitFor(
      `Boolean(document.querySelector('[role="dialog"][aria-label="Add Manual Account"]'))`,
      "Add Manual Account modal opened",
    );
    await cdp.focusAndType(
      '[role="dialog"][aria-label="Add Manual Account"] input[placeholder*="Emergency"]',
      accountName,
    );
    await cdp.focusAndType(
      '[role="dialog"][aria-label="Add Manual Account"] input[placeholder*="Ally Bank"]',
      "Local Credit Union",
    );
    await cdp.setSelectValue('[role="dialog"][aria-label="Add Manual Account"] select', "savings");
    await cdp.focusAndType(
      '[role="dialog"][aria-label="Add Manual Account"] input[placeholder="5000.00"]',
      "12500.00",
    );
    await cdp.clickButtonByText("^Create Account$", '[role="dialog"][aria-label="Add Manual Account"]');
    await cdp.waitFor(
      `!document.querySelector('[role="dialog"][aria-label="Add Manual Account"]') &&
       (document.body.textContent ?? "").includes(${JSON.stringify(accountName)}) &&
       (document.body.textContent ?? "").includes("$12,500.00")`,
      "Manual account created via modal and visible in Accounts UI",
    );
    logOk(`Created manual account "${accountName}" ($12,500.00) via + Add Manual Account modal`);

    // 4. Load 12-Month Sample Data (via Settings) -> Sample Data pill, positive Net Worth, 7+ sample accounts, ~600 txs, Spend Pulse, Triage AI bars
    await cdp.clickButtonByText("^Settings$", ".sidebar-nav");
    await cdp.clickSelector("#settings-tab-data");
    await cdp.waitFor(
      `Boolean(document.querySelector('[data-testid="sandbox-settings-card"]'))`,
      "Settings Sample/Sandbox Dataset card rendered",
    );
    await cdp.clickButtonByText("Load 12-Month Sample Data", '[data-testid="sandbox-settings-card"]');
    await cdp.waitFor(
      `Boolean(document.querySelector(".sidebar-sample-pill")) &&
       (document.querySelector(".sidebar-sample-pill")?.textContent ?? "").includes("Sample Data") &&
       (document.querySelector('[data-testid="sandbox-settings-card"]')?.textContent ?? "").includes("Sample Data Active")`,
      "Sample Data status pill and active sandbox state appeared",
    );

    const seededStats = await cdp.eval(`(async () => {
      const [accts, txs] = await Promise.all([
        fetch("/api/v1/accounts", { credentials: "include" }).then((r) => r.json()),
        fetch("/api/v1/transactions", { credentials: "include" }).then((r) => r.json()),
      ]);
      return {
        accounts: accts.length,
        transactions: txs.length,
        hasReal: accts.some((a) => a.name === ${JSON.stringify(accountName)}),
      };
    })()`);
    assert.ok(seededStats.accounts >= 8, `Expected >=8 accounts (1 manual + 7 sample), got ${seededStats.accounts}`);
    assert.ok(seededStats.transactions >= 500, `Expected ~600 sample transactions (>=500), got ${seededStats.transactions}`);
    assert.equal(seededStats.hasReal, true, "Real manual account must remain alongside sample data");

    // Verify positive Net Worth on Dashboard
    await cdp.clickButtonByText("^Dashboard$", ".sidebar-nav");
    await cdp.waitFor(
      `Boolean(document.querySelector('[data-testid="net-worth-chart"] svg')) &&
       Boolean(document.querySelector('[data-testid="sankey-chart"] svg'))`,
      "Populated Production Dashboard charts rendered",
    );
    const prodHero = await cdp.eval(`document.querySelector(".hero-figure")?.textContent?.trim() ?? ""`);
    assert.match(prodHero, /^\$[\d,]+\.\d{2}$/, `Expected positive formatted Net Worth with sample data, got ${prodHero}`);
    const prodNwNumeric = Number(prodHero.replace(/[$,]/g, ""));
    assert.ok(prodNwNumeric > 100_000, `Expected positive Net Worth > $100k, got ${prodHero}`);

    // Verify Spend Pulse populated
    await cdp.clickButtonByText("^Spend Pulse$", ".sidebar-nav");
    await cdp.waitFor(
      `document.querySelectorAll("main table.data-table tbody tr:not(.table-group-row)").length >= 5`,
      "Spend Pulse populated with sample categories",
    );

    // Verify Triage AI Decision Breakdown probability bars
    await cdp.clickButtonByText("^Triage & Ledger", ".sidebar-nav");
    await cdp.clickSelector('[data-testid="tx-row-0"]');
    await cdp.waitFor(
      `document.querySelectorAll('[data-testid="ai-breakdown"] .prob-bar-fill').length >= 2`,
      "Triage AI Decision Breakdown probability bars rendered in Production sandbox",
    );
    logOk(
      `Load 12-Month Sample Data verified (${seededStats.accounts} accounts, ${seededStats.transactions} txs, Net Worth ${prodHero}, Spend Pulse & Triage AI bars)`,
    );

    // 5. Clear Sample Data -> sample removed while Emergency Cash Reserve ($12,500.00) & admin remain intact
    await cdp.clickButtonByText("^Clear$", ".sidebar-sample-pill");
    await cdp.waitFor(
      `!document.querySelector(".sidebar-sample-pill") &&
       (document.body.textContent ?? "").includes("Cleared sample dataset")`,
      "Clear Sample Data removed Sample Data status pill",
    );

    await cdp.clickButtonByText("^Accounts$", ".sidebar-nav");
    await cdp.waitFor(
      `(document.body.textContent ?? "").includes(${JSON.stringify(accountName)}) &&
       (document.body.textContent ?? "").includes("$12,500.00") &&
       !(document.body.textContent ?? "").includes("Primary Residence") &&
       !(document.body.textContent ?? "").includes("Joint Checking")`,
      "Cleared sample accounts while keeping Emergency Cash Reserve intact",
    );
    const afterClear = await cdp.eval(`(async () => {
      const [accts, txs] = await Promise.all([
        fetch("/api/v1/accounts", { credentials: "include" }).then((r) => r.json()),
        fetch("/api/v1/transactions", { credentials: "include" }).then((r) => r.json()),
      ]);
      return { accounts: accts.length, transactions: txs.length };
    })()`);
    assert.equal(afterClear.accounts, 1, `Expected only 1 real manual account after clear, got ${afterClear.accounts}`);
    assert.equal(afterClear.transactions, 0, `Expected 0 transactions after clear, got ${afterClear.transactions}`);
    logOk(`Clear Sample Data verified (sample removed cleanly; "${accountName}" $12,500.00 & admin intact)`);

    await verifyAssetPersistence(cdp, false);
    await verifyMonarchPersistence(cdp, false);

    // 6. Sign Out -> restart container on same /data + HEARTH_MASTER_KEY_FILE -> Sign In -> persistence
    await cdp.clickSelector('[aria-label="Sign Out"]');
    await cdp.waitFor(
      `document.querySelector("h1")?.textContent?.includes("Sign In") &&
       !(document.body.textContent ?? "").includes("Initialize Household Vault")`,
      "Signed out cleanly prior to container restart",
    );

    await server.stop();
    server = null;

    server = await startServerInstance({
      name: "prod-2",
      port: PROD_PORT,
      demoMode: false,
      dbPathHost: dbHostPath,
      secretsDirHost: secretsDir,
    });

    const restartAuth = await (await fetch(`${server.baseUrl}/api/v1/auth/status`)).json();
    assert.equal(restartAuth.setup_required, false, "Restarted DB must preserve initialized admin");
    assert.equal(restartAuth.demo_mode, false);

    await cdp.reload();
    await cdp.waitFor(
      `document.querySelector("h1")?.textContent?.includes("Sign In") &&
       !(document.body.textContent ?? "").includes("Initialize Household Vault")`,
      "Reloaded page shows Sign In screen after restart",
    );

    await cdp.focusAndType("#auth-email", adminEmail);
    await cdp.focusAndType("#auth-password", adminPass);
    await cdp.clickButtonByText("^Sign In$");
    await cdp.waitFor(
      `!!document.querySelector('[aria-label="Sign Out"]') &&
       Boolean(document.querySelector(".sidebar-nav"))`,
      "Logged back in after container restart",
    );
    await cdp.clickButtonByText("^Accounts$", ".sidebar-nav");
    await cdp.waitFor(
      `(document.body.textContent ?? "").includes(${JSON.stringify(accountName)}) &&
       (document.body.textContent ?? "").includes("$12,500.00")`,
      "Manual account persisted across container restart",
    );
    logOk(`Persisted account "${accountName}" ($12,500.00) verified across container restart`);

    await verifyAssetPersistence(cdp, true);
    logOk("Private asset history and encrypted provider settings persisted across restart without requesting a quote");
    await verifyMonarchPersistence(cdp, true);
    logOk("Private Monarch history and a partially reviewed draft survived restart without duplicate rows");

    // 7. Verify raw hearth.db on disk is SQLCipher-encrypted
    await cdp.clickSelector('[aria-label="Sign Out"]');
    await cdp.waitFor(`document.querySelector("h1")?.textContent?.includes("Sign In")`, "Signed out cleanly");

    await server.stop();
    server = null;

    assert.ok(fs.existsSync(dbHostPath), `Expected SQLCipher DB file at ${dbHostPath}`);
    const dbBytes = fs.readFileSync(dbHostPath);
    assert.ok(dbBytes.length >= 4096, `Expected non-empty SQLCipher DB file, got ${dbBytes.length} bytes`);
    const sqlitePlaintextHeader = Buffer.from("SQLite format 3\0", "utf8");
    assert.equal(dbBytes.subarray(0, 16).equals(sqlitePlaintextHeader), false, "Plaintext database header");
    // Docker can exit with uncheckpointed changes in the write-ahead log.
    // Check the import even when the main database contains only one page.
    const files = [dbHostPath, dbHostPath + "-wal", dbHostPath + "-journal"].filter(f => fs.existsSync(f));
    let bytesChecked = 0;
    for (const file of files) {
      const data = file === dbHostPath ? dbBytes : fs.readFileSync(file);
      bytesChecked += data.length;
      for (const value of [accountName, adminEmail, "Copper Canyon Books", "Quiet library", "Maple Weekend", "Pier Ferry", "Copper Valley coupe", "TESTCAR0000000000", "synthetic-no-network"]) {
        assert.equal(data.includes(Buffer.from(value)), false, "Unexpected plaintext in " + path.basename(file));
      }
    }
    assert.ok(bytesChecked > 4096, "Expected data pages for the saved import");
    logOk("SQLCipher database and journals checked for plaintext account and import fields (" + bytesChecked + " bytes)");

    // 8. CLI `--seed-sample-data` populates persistent DB cleanly without touching admin user
    const cliSeed = runServerCli({
      cliArgs: ["--seed-sample-data"],
      dbPathHost: dbHostPath,
      secretsDirHost: secretsDir,
    });
    assert.equal(
      cliSeed.status,
      0,
      `CLI --seed-sample-data failed (exit ${cliSeed.status}):\nSTDOUT:\n${cliSeed.stdout}\nSTDERR:\n${cliSeed.stderr}`,
    );
    assert.match(
      cliSeed.stdout,
      /Seeded 12-month sample dataset:\s*7 accounts/,
      `Unexpected --seed-sample-data output: ${cliSeed.stdout}`,
    );

    server = await startServerInstance({
      name: "prod-3-cli-seeded",
      port: PROD_PORT,
      demoMode: false,
      dbPathHost: dbHostPath,
      secretsDirHost: secretsDir,
    });

    const postCliAuth = await (await fetch(`${server.baseUrl}/api/v1/auth/status`)).json();
    assert.equal(postCliAuth.setup_required, false, "CLI --seed-sample-data must not touch admin user");

    await cdp.reload();
    await cdp.waitFor(`document.querySelector("h1")?.textContent?.includes("Sign In")`, "Sign In after CLI seed");
    await cdp.focusAndType("#auth-email", adminEmail);
    await cdp.focusAndType("#auth-password", adminPass);
    await cdp.clickButtonByText("^Sign In$");
    await cdp.waitFor(
      `Boolean(document.querySelector(".sidebar-sample-pill")) &&
       (document.querySelector(".sidebar-sample-pill")?.textContent ?? "").includes("Sample Data")`,
      "CLI-seeded Sample Data banner visible after Sign In",
    );
    const cliSeededStats = await cdp.eval(`(async () => {
      const [accts, txs] = await Promise.all([
        fetch("/api/v1/accounts", { credentials: "include" }).then((r) => r.json()),
        fetch("/api/v1/transactions", { credentials: "include" }).then((r) => r.json()),
      ]);
      return {
        accounts: accts.length,
        transactions: txs.length,
        hasReal: accts.some((a) => a.name === ${JSON.stringify(accountName)}),
      };
    })()`);
    assert.ok(cliSeededStats.accounts >= 8, `Expected >=8 accounts after CLI seed, got ${cliSeededStats.accounts}`);
    assert.ok(cliSeededStats.transactions >= 500, `Expected >=500 transactions after CLI seed, got ${cliSeededStats.transactions}`);
    assert.equal(cliSeededStats.hasReal, true, "CLI --seed-sample-data must preserve existing manual account");
    logOk(
      `CLI --seed-sample-data verified (${cliSeededStats.accounts} accounts incl. "${accountName}", ${cliSeededStats.transactions} txs, admin untouched)`,
    );

    cdp.assertCleanTelemetry("Production Mode");
    logOk("Zero console errors, zero uncaught exceptions, zero external network requests in Production Mode");
  } finally {
    unregTmp();
    try {
      await browser?.close();
    } finally {
      await server?.stop();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }
}

async function main() {
  const chromeBin = resolveChromeBinary();
  console.log(`Hearth Money Comprehensive Interactive UX E2E Verification`);
  console.log(`  Chrome : ${chromeBin}`);
  console.log(`  Target : ${SERVER_BIN ? `binary (${SERVER_BIN})` : `docker (${DOCKER_IMAGE})`}`);
  console.log(`  Ports  : demo=${DEMO_PORT}, prod=${PROD_PORT}`);

  if (!SERVER_BIN && !SKIP_DOCKER_BUILD) {
    logStep(`Building Docker image ${DOCKER_IMAGE}`);
    const buildRes = spawnSync("docker", ["build", "-t", DOCKER_IMAGE, "."], {
      cwd: ROOT_DIR,
      stdio: "inherit",
    });
    if (buildRes.status !== 0) {
      throw new Error(`docker build failed with exit code ${buildRes.status}`);
    }
    logOk(`Built ${DOCKER_IMAGE}`);
  }

  await runDemoE2E(chromeBin, true);
  if (process.env.HEARTH_E2E_MONARCH_ONLY === "1") return;
  await runDemoE2E(chromeBin);
  await runProductionE2E(chromeBin);

  console.log("\nALL COMPREHENSIVE UX E2E CHECKS PASSED.");
}

main().catch((err) => {
  console.error("\nE2E VERIFICATION FAILED:", err);
  process.exit(1);
});
