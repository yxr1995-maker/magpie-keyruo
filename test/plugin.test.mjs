import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as entryModule from "../index.mjs";
import KeyruoAuthPlugin, { PROVIDER_ID } from "../index.mjs";
import { unwrapEnvelope } from "../lib/api.mjs";
import { createBrowserLoginFlow } from "../lib/browser-login.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function makeJsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

test("entry module exports exactly one top-level plugin function and valid package.json magpie metadata", () => {
  const exportedFunctions = Object.entries(entryModule).filter(([, v]) => typeof v === "function");
  assert.equal(exportedFunctions.length, 1, "Magpie calls every exported function; only default should be a function");
  assert.equal(exportedFunctions[0][0], "default");

  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "package.json"), "utf8"));
  assert.ok(Buffer.byteLength(pkg.magpie.name, "utf8") <= 80);
  assert.ok(Buffer.byteLength(pkg.magpie.summary.en, "utf8") <= 300);
  assert.ok(Buffer.byteLength(pkg.magpie.summary.zh, "utf8") <= 300);
});

test("unwrapEnvelope unwraps Sub2API code=0 envelope and preserves reason on error", () => {
  assert.deepEqual(
    unwrapEnvelope({ code: 0, message: "success", data: { enabled: true, amount: 100 } }),
    { enabled: true, amount: 100 },
  );
  assert.throws(
    () =>
      unwrapEnvelope(
        { code: 40001, reason: "CHECKIN_ALREADY_CLAIMED", message: "Already claimed today" },
        400,
      ),
    (err) => err.reason === "CHECKIN_ALREADY_CLAIMED" && /Already claimed/.test(err.message),
  );
});

test("auth.checkin claims /api/v1/user/checkin reward and handles already-claimed & CHECKIN_ALREADY_CLAIMED", async () => {
  const originalFetch = globalThis.fetch;
  let claimedToday = false;

  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u === "https://keyruo.com/api/v1/user/checkin" && (!init?.method || init.method === "GET")) {
      return makeJsonResponse({
        code: 0,
        data: {
          enabled: true,
          claimed_today: claimedToday,
          amount: 100,
          total_count: claimedToday ? 3 : 2,
          total_amount: claimedToday ? 300 : 200,
        },
      });
    }
    if (u === "https://keyruo.com/api/v1/user/checkin" && init?.method === "POST") {
      if (claimedToday) {
        return makeJsonResponse(
          { code: 400, reason: "CHECKIN_ALREADY_CLAIMED", message: "Already claimed" },
          400,
        );
      }
      claimedToday = true;
      return makeJsonResponse({
        code: 0,
        data: {
          amount: 100,
          status: {
            enabled: true,
            claimed_today: true,
            amount: 100,
            total_count: 3,
            total_amount: 300,
          },
        },
      });
    }
    throw new Error(`Unexpected fetch: ${u}`);
  };

  try {
    const plugin = await KeyruoAuthPlugin({ client: {}, magpie: { cardActions: true } });
    const getAuth = async () => ({
      type: "oauth",
      access: "jwt-access",
      refresh: "jwt-refresh",
      autoCheckin: true,
    });

    const first = await plugin.auth.checkin(getAuth);
    assert.equal(first.outcome, "claimed");
    assert.equal(first.credit, 100);
    assert.match(first.message, /\$100\.00/);

    const second = await plugin.auth.checkin(getAuth);
    assert.equal(second.outcome, "done");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("auth.checkin respects per-account pause, while manual checkin-now action bypasses pause", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.endsWith("/api/v1/user/checkin") && init?.method === "GET") {
      return makeJsonResponse({
        code: 0,
        data: { enabled: true, claimed_today: false, amount: 300, total_count: 3, total_amount: 300 },
      });
    }
    if (u.endsWith("/api/v1/user/checkin") && init?.method === "POST") {
      return makeJsonResponse({
        code: 0,
        data: {
          amount: 300,
          status: { enabled: true, claimed_today: true, amount: 300, total_count: 4, total_amount: 600 },
        },
      });
    }
    throw new Error(`Unexpected fetch: ${u}`);
  };

  try {
    const plugin = await KeyruoAuthPlugin({ client: {}, magpie: { cardActions: true } });
    const pausedAccount = async () => ({
      type: "oauth",
      access: "jwt-access",
      autoCheckin: false,
    });

    const autoResult = await plugin.auth.checkin(pausedAccount);
    assert.equal(autoResult.outcome, "inactive");

    const manualAction = await plugin.auth.action(pausedAccount, null, { id: "checkin-now" });
    assert.match(manualAction.messages.zh, /\$300\.00/);

    const apiOnly = await plugin.auth.checkin(async () => ({ type: "api", key: "sk-only" }));
    assert.equal(apiOnly.outcome, "ineligible");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("auth.checkin renews expired JWT via client.auth.lock and persists new tokens", async () => {
  const originalFetch = globalThis.fetch;
  let savedBody = null;
  let lockCalled = false;
  let getCount = 0;

  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.endsWith("/api/v1/user/checkin") && init?.method === "GET") {
      getCount += 1;
      if (getCount === 1) {
        return makeJsonResponse({ code: 401, message: "token expired" }, 401);
      }
      assert.equal(init.headers.Authorization, "Bearer renewed-access");
      return makeJsonResponse({
        code: 0,
        data: { enabled: true, claimed_today: false, amount: 100, total_count: 0, total_amount: 0 },
      });
    }
    if (u.endsWith("/api/v1/auth/refresh")) {
      return makeJsonResponse({
        code: 0,
        data: { access_token: "renewed-access", refresh_token: "renewed-refresh", expires_in: 7200 },
      });
    }
    if (u.endsWith("/api/v1/user/checkin") && init?.method === "POST") {
      assert.equal(init.headers.Authorization, "Bearer renewed-access");
      return makeJsonResponse({
        code: 0,
        data: { amount: 100, status: { enabled: true, claimed_today: true, amount: 100, total_count: 1 } },
      });
    }
    throw new Error(`Unexpected fetch: ${u}`);
  };

  try {
    let storedAuth = {
      type: "oauth",
      access: "expired-access",
      refresh: "old-refresh",
      autoCheckin: true,
    };
    const client = {
      auth: {
        async set({ path: p, body }) {
          assert.equal(p.id, PROVIDER_ID);
          savedBody = body;
          storedAuth = body;
        },
        async lock({ path: p }, fn) {
          assert.equal(p.id, PROVIDER_ID);
          lockCalled = true;
          return fn(storedAuth);
        },
      },
    };
    const plugin = await KeyruoAuthPlugin({ client, magpie: { cardActions: true } });
    const res = await plugin.auth.checkin(async () => storedAuth);

    assert.equal(lockCalled, true);
    assert.equal(res.outcome, "claimed");
    assert.equal(savedBody.access, "renewed-access");
    assert.equal(savedBody.refresh, "renewed-refresh");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("auth.usage returns main & dedicated balance, checkin status, and max-4 card actions", async () => {
  const originalFetch = globalThis.fetch;
  let currentAuth = {
    type: "oauth",
    access: "jwt-access",
    refresh: "jwt-refresh",
    autoCheckin: true,
  };

  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.endsWith("/api/v1/auth/me")) {
      return makeJsonResponse({
        code: 0,
        data: { id: 7, email: "eran@example.com", balance: 200.5, dedicated_balance: 50 },
      });
    }
    if (u.endsWith("/api/v1/user/checkin")) {
      return makeJsonResponse({
        code: 0,
        data: { enabled: true, claimed_today: false, amount: 100, total_count: 2, total_amount: 200 },
      });
    }
    throw new Error(`Unexpected fetch: ${u}`);
  };

  try {
    const client = {
      auth: {
        async set({ body }) {
          currentAuth = body;
        },
      },
    };
    const plugin = await KeyruoAuthPlugin({ client, magpie: { cardActions: true } });
    const usage = await plugin.auth.usage(async () => currentAuth);

    assert.equal(usage.user, "eran@example.com");
    assert.equal(usage.balance, "$200.50");
    assert.equal(usage.windows.length, 3);
    assert.equal(usage.windows[0].balance, 200.5);
    assert.equal(usage.windows[1].balance, 50);
    assert.ok(usage.actions.length <= 4);
    assert.ok(usage.actions.some((a) => a.id === "checkin-now"));
    assert.ok(usage.actions.some((a) => a.id === "open-keys"));

    const openKeys = await plugin.auth.action(async () => currentAuth, null, { id: "open-keys" });
    assert.equal(openKeys.url, "https://keyruo.com/keys");

    await plugin.auth.action(async () => currentAuth, null, { id: "toggle-auto-checkin" });
    assert.equal(currentAuth.autoCheckin, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("auto-creates key with group_id when keyruo.com/keys is empty, discovers api.keyruo.com models, and routes per-model keys", async () => {
  const originalFetch = globalThis.fetch;
  let createdPayload = null;
  let currentAuth = {
    type: "oauth",
    access: "jwt-access",
    refresh: "jwt-refresh",
  };

  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u === "https://keyruo.com/api/v1/keys?page=1&page_size=100" && init?.method === "GET") {
      if (!createdPayload) {
        return makeJsonResponse({ code: 0, data: { items: [], total: 0 } });
      }
      return makeJsonResponse({
        code: 0,
        data: {
          items: [
            { id: 1, name: "magpie-auto", key: "sk-openai-key", status: "active", group: { id: 10, platform: "openai" } },
            { id: 2, name: "claude-key", key: "sk-claude-key", status: "active", group: { id: 11, platform: "anthropic" } },
          ],
          total: 2,
        },
      });
    }
    if (u === "https://keyruo.com/api/v1/groups/available") {
      return makeJsonResponse({
        code: 0,
        data: [{ id: 10, name: "OpenAI Pool", platform: "openai" }],
      });
    }
    if (u === "https://keyruo.com/api/v1/keys" && init?.method === "POST") {
      createdPayload = JSON.parse(init.body);
      return makeJsonResponse({
        code: 0,
        data: { id: 1, name: createdPayload.name, group_id: createdPayload.group_id, key: "sk-openai-key" },
      });
    }
    if (u === "https://api.keyruo.com/v1/models") {
      const authHeader = init?.headers?.Authorization;
      if (authHeader === "Bearer sk-openai-key") {
        return makeJsonResponse({ data: [{ id: "gpt-6.3-astra" }, { id: "gpt-6.1-sol" }] });
      }
      if (authHeader === "Bearer sk-claude-key") {
        return makeJsonResponse({ data: [{ id: "claude-sonnet-4-6" }] });
      }
    }
    if (u === "https://api.keyruo.com/v1/models?format=codex") {
      return makeJsonResponse({
        models: [
          {
            slug: "gpt-6.3-astra",
            display_name: "GPT-6.3 Astra",
            context_window: 1050000,
            supported_reasoning_levels: [{ effort: "low" }, { effort: "medium" }, { effort: "high" }],
          },
        ],
      });
    }
    if (u === "https://api.keyruo.com/v1/chat/completions") {
      const headers = new Headers(init?.headers);
      return makeJsonResponse({ usedAuth: headers.get("authorization") });
    }
    throw new Error(`Unexpected fetch: ${u}`);
  };

  try {
    const client = {
      auth: {
        async set({ body }) {
          currentAuth = body;
        },
      },
    };
    const plugin = await KeyruoAuthPlugin({ client });

    // Step 1: loader auto-creates a key with group_id=10 when /keys is empty
    const firstLoader = await plugin.auth.loader(async () => currentAuth);
    assert.deepEqual(createdPayload, { name: "magpie-auto", group_id: 10 });
    assert.equal(firstLoader.baseURL, "https://api.keyruo.com/v1");
    assert.equal(firstLoader.apiKey, "sk-openai-key");

    // Step 2: provider.models discovers models across all active keys and preserves capabilities.output.text = true
    const models = await plugin.provider.models({ models: {} }, { auth: currentAuth });
    assert.equal(models["gpt-6.3-astra"].capabilities.output.text, true);
    assert.equal(models["gpt-6.1-sol"].capabilities.output.text, true);
    assert.equal(models["claude-sonnet-4-6"].capabilities.output.text, true);
    assert.equal(models["gpt-6.3-astra"].limit.context, 1050000);

    // Step 3: loader routes per-model key automatically
    const secondLoader = await plugin.auth.loader(async () => currentAuth);
    const claudeRes = await secondLoader.fetch("https://api.keyruo.com/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "claude-sonnet-4-6", messages: [] }),
    });
    const claudeJson = await claudeRes.json();
    assert.equal(claudeJson.usedAuth, "Bearer sk-claude-key");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("local browser login bridge accepts token submission via HTTP loopback", async () => {
  const mockFetch = async (url) => {
    if (String(url) === "https://keyruo.com/api/v1/auth/me") {
      return makeJsonResponse({
        code: 0,
        data: { id: 99, email: "bridge@example.com", balance: 100 },
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  const prevPath = process.env.MAGPIE_BROWSER_PATH;
  process.env.MAGPIE_BROWSER_PATH = "/nonexistent/browser";
  const prevHome = process.env.HOME;

  // Force no popup browser by temporarily mocking fs.existsSync only for browser check isn't needed if we submit immediately via bridgeUrl!
  const ac = new AbortController();
  const flow = await createBrowserLoginFlow({ consoleUrl: "https://keyruo.com", fetchImpl: mockFetch });
  try {
    const loginPromise = flow.waitForLogin({ signal: ac.signal, timeoutMs: 5000 });
    const submitRes = await fetch(`${flow.bridgeUrl}submit`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        auth_token: "eyJ-valid-token",
        refresh_token: "eyJ-refresh-token",
      }),
    });
    assert.equal(submitRes.status, 200);

    const session = await loginPromise;
    assert.equal(session.accessToken, "eyJ-valid-token");
    assert.equal(session.refreshToken, "eyJ-refresh-token");
    assert.equal(session.user.email, "bridge@example.com");
  } finally {
    ac.abort();
    flow.closeServer();
    if (prevPath === undefined) delete process.env.MAGPIE_BROWSER_PATH;
    else process.env.MAGPIE_BROWSER_PATH = prevPath;
    if (prevHome !== undefined) process.env.HOME = prevHome;
  }
});
