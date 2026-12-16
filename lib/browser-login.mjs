import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { DEFAULT_CONSOLE_URL, fetchCurrentUser, normalizeBaseUrl } from "./api.mjs";

const LOGIN_TIMEOUT_MS = 5 * 60 * 1000;
const POLL_INTERVAL_MS = 900;

export function getBrowserProfileDir() {
  const custom = process.env.MAGPIE_KEYRUO_PROFILE_DIR;
  if (custom) return path.resolve(custom);
  const xdg = process.env.XDG_CONFIG_HOME;
  const configRoot = xdg ? path.resolve(xdg) : path.join(os.homedir(), ".config");
  return path.join(configRoot, "magpie", "keyruo-browser-profile");
}

function getCandidateBrowserPaths() {
  const envPath = process.env.MAGPIE_BROWSER_PATH || process.env.CHROME_PATH;
  const candidates = [];
  if (envPath) candidates.push(envPath);

  const platform = process.platform;
  if (platform === "darwin") {
    candidates.push(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
      "/Applications/Arc.app/Contents/MacOS/Arc",
      "/Applications/Helium.app/Contents/MacOS/Helium",
      "/Applications/Vivaldi.app/Contents/MacOS/Vivaldi",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
      path.join(os.homedir(), "Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
    );
  } else if (platform === "win32") {
    const programFiles = process.env.PROGRAMFILES || "C:\\Program Files";
    const programFilesX86 = process.env["PROGRAMFILES(X86)"] || "C:\\Program Files (x86)";
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    candidates.push(
      path.join(programFiles, "Google", "Chrome", "Application", "chrome.exe"),
      path.join(programFilesX86, "Google", "Chrome", "Application", "chrome.exe"),
      path.join(localAppData, "Google", "Chrome", "Application", "chrome.exe"),
      path.join(programFilesX86, "Microsoft", "Edge", "Application", "msedge.exe"),
      path.join(programFiles, "Microsoft", "Edge", "Application", "msedge.exe"),
      path.join(programFiles, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
      path.join(localAppData, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
    );
  } else {
    candidates.push(
      "/usr/bin/google-chrome",
      "/usr/bin/google-chrome-stable",
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
      "/usr/bin/microsoft-edge",
      "/usr/bin/brave-browser",
      "/snap/bin/chromium",
    );
  }
  return candidates;
}

export function findBrowserExecutable() {
  for (const candidate of getCandidateBrowserPaths()) {
    if (candidate && fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      server.close(() => resolve(port));
    });
  });
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("登录已取消"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      reject(new Error("登录已取消"));
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function cdpEvaluate(wsUrl, expression, timeoutMs = 4000) {
  const WS = globalThis.WebSocket;
  if (typeof WS !== "function") {
    throw new Error("当前运行环境不支持 WebSocket，请使用手动 Token 登录");
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const ws = new WS(wsUrl);
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try {
          ws.close();
        } catch {}
        reject(new Error("CDP evaluation timeout"));
      }
    }, timeoutMs);

    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws.close();
      } catch {}
      if (err) reject(err);
      else resolve(value);
    };

    ws.addEventListener("open", () => {
      ws.send(
        JSON.stringify({
          id: 1,
          method: "Runtime.evaluate",
          params: {
            expression,
            returnByValue: true,
            awaitPromise: false,
          },
        }),
      );
    });

    ws.addEventListener("message", (event) => {
      try {
        const msg = JSON.parse(String(event.data));
        if (msg.id === 1) {
          if (msg.error) {
            finish(new Error(msg.error.message || "CDP error"));
          } else {
            finish(null, msg.result?.result?.value ?? null);
          }
        }
      } catch (err) {
        finish(err);
      }
    });

    ws.addEventListener("error", () => {
      finish(new Error("CDP WebSocket error"));
    });
  });
}

async function readLocalStorageSession(port, targetOrigin, fetchImpl = globalThis.fetch) {
  let targets;
  try {
    const res = await fetchImpl(`http://127.0.0.1:${port}/json/list`, {
      signal: AbortSignal.timeout(2000),
    });
    if (!res.ok) return null;
    targets = await res.json();
  } catch {
    return null;
  }

  if (!Array.isArray(targets)) return null;
  const pageTarget = targets.find(
    (t) =>
      t?.type === "page" &&
      typeof t.url === "string" &&
      t.url.startsWith(targetOrigin) &&
      typeof t.webSocketDebuggerUrl === "string",
  );
  if (!pageTarget) return null;

  const expr = `(() => {
    try {
      const accessToken = localStorage.getItem("auth_token") || "";
      const refreshToken = localStorage.getItem("refresh_token") || "";
      const expiresAtRaw = localStorage.getItem("token_expires_at") || "";
      const authUserRaw = localStorage.getItem("auth_user") || "";
      if (!accessToken) return null;
      return JSON.stringify({ accessToken, refreshToken, expiresAtRaw, authUserRaw });
    } catch {
      return null;
    }
  })()`;

  try {
    const raw = await cdpEvaluate(pageTarget.webSocketDebuggerUrl, expr);
    if (!raw || typeof raw !== "string") return null;
    const parsed = JSON.parse(raw);
    if (!parsed?.accessToken) return null;
    const expiresAt = Number(parsed.expiresAtRaw);
    return {
      accessToken: String(parsed.accessToken).trim(),
      refreshToken: String(parsed.refreshToken || "").trim(),
      expiresAt: Number.isFinite(expiresAt) && expiresAt > 0 ? expiresAt : Date.now() + 3600 * 1000,
    };
  } catch {
    return null;
  }
}

function buildBridgeHtml(consoleUrl, hasPopupBrowser) {
  const snippet = `copy(JSON.stringify({auth_token:localStorage.getItem("auth_token"),refresh_token:localStorage.getItem("refresh_token"),token_expires_at:localStorage.getItem("token_expires_at")}))`;
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>KEY RUO · Magpie 登录授权</title>
<style>
  :root { color-scheme: light dark; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
  body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center; background: #0b1120; color: #e2e8f0; padding: 24px; }
  .card { width: 100%; max-width: 540px; background: #111827; border: 1px solid #1f2937; border-radius: 16px; padding: 28px; box-shadow: 0 20px 45px rgba(0,0,0,.45); }
  h1 { font-size: 20px; margin: 0 0 8px; color: #f8fafc; }
  p { font-size: 14px; line-height: 1.6; color: #94a3b8; margin: 0 0 16px; }
  .badge { display: inline-block; padding: 4px 10px; border-radius: 999px; font-size: 12px; font-weight: 600; background: rgba(56, 189, 248, 0.15); color: #38bdf8; margin-bottom: 12px; }
  .done { background: rgba(16, 185, 129, 0.18); color: #34d399; }
  details { margin-top: 16px; border-top: 1px solid #1f2937; padding-top: 14px; }
  summary { cursor: pointer; font-size: 13px; color: #cbd5e1; font-weight: 500; }
  code { display: block; margin: 10px 0; padding: 10px 12px; background: #030712; border: 1px solid #1f2937; border-radius: 8px; font-size: 12px; color: #7dd3fc; word-break: break-all; }
  textarea, input { width: 100%; box-sizing: border-box; margin-top: 8px; padding: 10px 12px; border-radius: 8px; border: 1px solid #334155; background: #0f172a; color: #f8fafc; font-size: 13px; }
  button { margin-top: 12px; width: 100%; padding: 10px 16px; border-radius: 8px; border: 0; background: #2563eb; color: white; font-weight: 600; font-size: 14px; cursor: pointer; }
  button:hover { background: #1d4ed8; }
  a { color: #38bdf8; text-decoration: none; }
  #msg { margin-top: 10px; font-size: 13px; color: #f87171; }
</style>
</head>
<body>
  <div class="card">
    <span id="badge" class="badge">${hasPopupBrowser ? "等待独立登录窗口完成授权…" : "等待提交 KEY RUO 登录凭证…"}</span>
    <h1 id="title">KEY RUO (keyruo.com) · Magpie 插件授权</h1>
    <p id="desc">${
      hasPopupBrowser
        ? `已为你弹出独立的持久化浏览器窗口并打开 <a href="${consoleUrl}/keys" target="_blank" rel="noreferrer">${consoleUrl}/keys</a>（支持 LinuxDo 一键授权或邮箱密码登录）。在该窗口登录成功后将自动抓取凭证并完成绑定，无需任何手动操作。`
        : `未检测到本地 Chromium 内核浏览器。请先在当前浏览器打开 <a href="${consoleUrl}/login" target="_blank" rel="noreferrer">${consoleUrl}/login</a> 完成登录，然后在下方粘贴凭证完成授权。`
    }</p>
    <details ${hasPopupBrowser ? "" : "open"}>
      <summary>备选方式：直接在当前默认浏览器粘贴凭证完成登录</summary>
      <p style="margin-top:10px;font-size:13px;">在已登录的 <a href="${consoleUrl}/keys" target="_blank" rel="noreferrer">${consoleUrl}/keys</a> 页面按 F12 打开控制台（Console），运行下面一行命令复制 JSON（或直接粘贴 <code>auth_token</code>）：</p>
      <code>${snippet}</code>
      <form id="f">
        <textarea id="raw" rows="3" placeholder='粘贴刚才复制的 JSON，或直接粘贴 eyJ... 开头的 auth_token'></textarea>
        <button type="submit">验证并完成登录</button>
        <div id="msg"></div>
      </form>
    </details>
  </div>
<script>
  const badge = document.getElementById("badge");
  const title = document.getElementById("title");
  const desc = document.getElementById("desc");
  const msg = document.getElementById("msg");
  const timer = setInterval(async () => {
    try {
      const r = await fetch("/status");
      const j = await r.json();
      if (j.done) {
        clearInterval(timer);
        badge.textContent = "授权已完成";
        badge.className = "badge done";
        title.textContent = "已成功登录 KEY RUO";
        desc.textContent = "账号 " + (j.account || "") + " 已绑定到 Magpie，现在可以关闭此标签页。";
      }
    } catch {}
  }, 1000);
  document.getElementById("f").addEventListener("submit", async (e) => {
    e.preventDefault();
    msg.textContent = "";
    const val = document.getElementById("raw").value.trim();
    if (!val) return;
    let payload = { auth_token: val };
    if (val.startsWith("{")) {
      try { payload = JSON.parse(val); } catch {}
    }
    const res = await fetch("/submit", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
    const out = await res.json();
    if (!res.ok) {
      msg.textContent = out.error || "验证失败，请检查 Token 是否有效";
    }
  });
</script>
</body>
</html>`;
}

export async function createBrowserLoginFlow({
  consoleUrl = DEFAULT_CONSOLE_URL,
  fetchImpl = globalThis.fetch,
} = {}) {
  const root = normalizeBaseUrl(consoleUrl, DEFAULT_CONSOLE_URL);
  const browserPath = findBrowserExecutable();
  let bridgeState = { done: false, account: "" };
  let manualResolve = null;

  const manualPromise = new Promise((resolve) => {
    manualResolve = resolve;
  });

  const server = http.createServer(async (req, res) => {
    try {
      if (req.method === "GET" && (req.url === "/" || req.url?.startsWith("/?"))) {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
        res.end(buildBridgeHtml(root, Boolean(browserPath)));
        return;
      }
      if (req.method === "GET" && req.url === "/status") {
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        res.end(JSON.stringify(bridgeState));
        return;
      }
      if (req.method === "POST" && req.url === "/submit") {
        let body = "";
        for await (const chunk of req) body += chunk;
        const parsed = JSON.parse(body || "{}");
        const accessToken = String(parsed.auth_token || parsed.accessToken || "").trim();
        const refreshToken = String(parsed.refresh_token || parsed.refreshToken || "").trim();
        const expiresRaw = Number(parsed.token_expires_at || parsed.expiresAt || 0);
        if (!accessToken) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "缺少 auth_token" }));
          return;
        }
        const user = await fetchCurrentUser(root, accessToken, { fetchImpl });
        const session = {
          accessToken,
          refreshToken,
          expiresAt: Number.isFinite(expiresRaw) && expiresRaw > 0 ? expiresRaw : Date.now() + 3600 * 1000,
          user,
          consoleUrl: root,
        };
        bridgeState = { done: true, account: user.email || user.username || user.id };
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        manualResolve?.(session);
        return;
      }
      res.writeHead(404);
      res.end("Not found");
    } catch (err) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: String(err?.message || "验证失败") }));
    }
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  server.unref();

  const addr = server.address();
  const bridgePort = typeof addr === "object" && addr ? addr.port : 0;
  const bridgeUrl = `http://127.0.0.1:${bridgePort}/`;

  const closeServer = () => {
    setTimeout(() => {
      try {
        server.close();
      } catch {}
    }, 1200).unref?.();
  };

  const waitForLogin = async ({ signal, timeoutMs = LOGIN_TIMEOUT_MS } = {}) => {
    try {
      const cdpPromise = browserPath
        ? loginViaCdpPopup({
            browserPath,
            consoleUrl: root,
            signal,
            timeoutMs,
            fetchImpl,
          })
        : new Promise(() => {}); // Wait for manual bridge submission if no local Chromium found

      const timeoutPromise = sleep(timeoutMs, signal).then(() => {
        throw new Error("浏览器登录超时（5 分钟），请重试");
      });

      const session = await Promise.race([
        cdpPromise.catch((err) => {
          // If user closed popup window, still allow manual bridge unless aborted
          if (signal?.aborted) throw err;
          return manualPromise;
        }),
        manualPromise,
        timeoutPromise,
      ]);

      bridgeState = {
        done: true,
        account: session.user?.email || session.user?.username || session.user?.id || "",
      };
      return session;
    } finally {
      closeServer();
    }
  };

  return {
    bridgeUrl,
    hasPopupBrowser: Boolean(browserPath),
    waitForLogin,
    closeServer,
  };
}

async function loginViaCdpPopup({
  browserPath,
  consoleUrl,
  signal,
  timeoutMs = LOGIN_TIMEOUT_MS,
  fetchImpl = globalThis.fetch,
}) {
  const root = normalizeBaseUrl(consoleUrl, DEFAULT_CONSOLE_URL);
  const origin = new URL(root).origin;
  const targetUrl = `${root}/keys`;

  const profileDir = getBrowserProfileDir();
  fs.mkdirSync(profileDir, { recursive: true });
  const port = await getFreePort();

  const args = [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profileDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "--window-size=1140,800",
    `--app=${targetUrl}`,
  ];

  const child = spawn(browserPath, args, {
    stdio: "ignore",
    detached: false,
  });

  let exited = false;
  child.once("exit", () => {
    exited = true;
  });

  const cleanup = () => {
    if (!exited) {
      try {
        child.kill("SIGTERM");
      } catch {}
      setTimeout(() => {
        if (!exited) {
          try {
            child.kill("SIGKILL");
          } catch {}
        }
      }, 1500).unref?.();
    }
  };

  if (signal) {
    signal.addEventListener("abort", cleanup, { once: true });
  }

  const deadline = Date.now() + timeoutMs;

  try {
    await sleep(750, signal);

    while (Date.now() < deadline) {
      if (signal?.aborted) {
        throw new Error("登录已取消");
      }
      if (exited) {
        throw new Error("独立登录窗口已关闭");
      }

      const session = await readLocalStorageSession(port, origin, fetchImpl);
      if (session?.accessToken) {
        try {
          const user = await fetchCurrentUser(root, session.accessToken, { fetchImpl, signal });
          if (user && (user.id || user.email || user.username)) {
            return {
              ...session,
              user,
              consoleUrl: root,
            };
          }
        } catch {
          // Stale token in localStorage; wait for user to complete fresh sign-in
        }
      }

      await sleep(POLL_INTERVAL_MS, signal);
    }

    throw new Error("浏览器登录超时（5 分钟），请重试");
  } finally {
    cleanup();
  }
}
