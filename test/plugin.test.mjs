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

test("entry module exports one top-level plugin function, provider options, and valid package.json magpie metadata", async () => {
  const exportedFunctions = Object.entries(entryModule).filter(([, v]) => typeof v === "function");
  assert.equal(exportedFunctions.length, 1);
  assert.equal(exportedFunctions[0][0], "default");

  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "package.json"), "utf8"));
  assert.ok(Buffer.byteLength(pkg.magpie.name, "utf8") <= 80);
  assert.ok(Buffer.byteLength(pkg.magpie.summary.en, "utf8") <= 300);
  assert.ok(Buffer.byteLength(pkg.magpie.summary.zh, "utf8") <= 300);

  const plugin = await KeyruoAuthPlugin({ client: {}, magpie: { cardActions: true } });
  assert.equal(typeof plugin.auth.checkin, "function", "auth.checkin enables Magpie Provider Editor -> Advanced -> Check in");
  assert.ok(Array.isArray(plugin.auth.options) && plugin.auth.options.length === 3);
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

test("auth.checkin claims /api/v1/user/checkin reward and handles already-claimed", async () => {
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
      claimedToday = true;
      return makeJsonResponse({
        code: 0,
        data: {
          amount: 100,
          status: { enabled: true, claimed_today: true, amount: 100, total_count: 3, total_amount: 300 },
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

    const second = await plugin.auth.checkin(getAuth);
    assert.equal(second.outcome, "done");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("auto-creates one API key for EVERY available group, skips restricted groups gracefully, maps native protocols, and fails over across groups", async () => {
  const originalFetch = globalThis.fetch;
  const createdKeys = [];
  let failWelfareOnce = true;
  let currentAuth = {
    type: "oauth",
    access: "jwt-access",
    refresh: "jwt-refresh",
  };

  const existingDbKeys = [
    {
      id: 1,
      name: "existing-openai-std",
      key: "sk-openai-std",
      status: "active",
      group_id: 10,
      group: { id: 10, name: "OpenAI 标准", platform: "openai", rate_multiplier: 1.0 },
    },
  ];

  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u === "https://keyruo.com/api/v1/keys?page=1&page_size=100" && init?.method === "GET") {
      return makeJsonResponse({ code: 0, data: { items: [...existingDbKeys], total: existingDbKeys.length } });
    }
    if (u === "https://keyruo.com/api/v1/groups/available") {
      return makeJsonResponse({
        code: 0,
        data: [
          { id: 10, name: "OpenAI 标准", platform: "openai", rate_multiplier: 1.0 },
          { id: 20, name: "OpenAI 福利", platform: "openai", rate_multiplier: 0.2 },
          { id: 30, name: "Claude 专区", platform: "anthropic", rate_multiplier: 0.8 },
          { id: 40, name: "订阅专享组", platform: "gemini", rate_multiplier: 0.5 },
        ],
      });
    }
    if (u === "https://keyruo.com/api/v1/groups/rates") {
      return makeJsonResponse({ code: 0, data: {} });
    }
    if (u === "https://keyruo.com/api/v1/keys" && init?.method === "POST") {
      const body = JSON.parse(init.body);
      if (body.group_id === 40) {
        return makeJsonResponse({ code: 403, message: "Subscription required for group 40" }, 403);
      }
      const newKeyStr = body.group_id === 20 ? "sk-openai-welfare" : "sk-claude-group";
      const rec = {
        id: existingDbKeys.length + 1,
        name: body.name,
        group_id: body.group_id,
        key: newKeyStr,
        status: "active",
      };
      createdKeys.push(rec);
      existingDbKeys.push(rec);
      return makeJsonResponse({ code: 0, data: rec });
    }
    if (u === "https://api.keyruo.com/v1/models") {
      const authHeader = init?.headers?.Authorization;
      if (authHeader === "Bearer sk-openai-welfare") {
        return makeJsonResponse({ data: [{ id: "gpt-6.3-astra" }] });
      }
      if (authHeader === "Bearer sk-openai-std") {
        return makeJsonResponse({ data: [{ id: "gpt-6.3-astra" }, { id: "gpt-6.1-sol" }] });
      }
      if (authHeader === "Bearer sk-claude-group") {
        return makeJsonResponse({ data: [{ id: "claude-sonnet-4-6" }] });
      }
    }
    if (u === "https://api.keyruo.com/v1/models?format=codex") {
      return makeJsonResponse({ models: [] });
    }
    if (u === "https://api.keyruo.com/v1/chat/completions") {
      const headers = new Headers(init?.headers);
      const authHeader = headers.get("authorization");
      if (authHeader === "Bearer sk-openai-welfare" && failWelfareOnce) {
        failWelfareOnce = false;
        return makeJsonResponse({ error: "rate limit" }, 429);
      }
      return makeJsonResponse({ usedAuth: authHeader, leakedHeader: headers.get("x-keyruo-group") });
    }
    if (u === "https://api.keyruo.com/v1/messages") {
      const headers = new Headers(init?.headers);
      return makeJsonResponse({ usedAnthropicKey: headers.get("x-api-key") });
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
    const plugin = await KeyruoAuthPlugin({
      client,
      magpie: {
        cardActions: true,
        option: (_pid, key) => (key === "expose_group_models" ? true : true),
      },
    });

    const syncAction = await plugin.auth.action(async () => currentAuth, null, { id: "sync-group-keys" });
    assert.equal(createdKeys.length, 2);
    assert.deepEqual(
      createdKeys.map((k) => k.group_id).sort(),
      [20, 30],
    );
    assert.match(syncAction.messages.zh, /新建 2 个分组密钥/);

    const models = await plugin.provider.models({ models: {} }, { auth: currentAuth });
    assert.equal(models["gpt-6.3-astra"].rate, 0.2, "Cheapest group (0.2x) wins primary model slot");
    assert.equal(models["claude-sonnet-4-6"].api.npm, "@ai-sdk/anthropic");
    assert.equal(models["claude-sonnet-4-6"].capabilities.output.text, true);
    assert.ok(models["gpt-6.3-astra@OpenAI-标准"], "Per-group @alias exposed when option is enabled");
    assert.equal(models["gpt-6.3-astra@OpenAI-标准"].id, "gpt-6.3-astra", "Alias still sends raw model id upstream");

    const loader = await plugin.auth.loader(async () => currentAuth);
    assert.equal(loader.baseURL, undefined);

    const failoverRes = await loader.fetch("https://api.keyruo.com/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "gpt-6.3-astra", messages: [] }),
    });
    const failoverJson = await failoverRes.json();
    assert.equal(failoverJson.usedAuth, "Bearer sk-openai-std", "Fails over from 429 welfare key to standard key");

    const pinnedRes = await loader.fetch("https://api.keyruo.com/v1/chat/completions", {
      method: "POST",
      headers: { "x-keyruo-group": "20" },
      body: JSON.stringify({ model: "gpt-6.3-astra", messages: [] }),
    });
    assert.equal(pinnedRes.status, 200);
    const pinnedJson = await pinnedRes.json();
    assert.equal(pinnedJson.usedAuth, "Bearer sk-openai-welfare");
    assert.equal(pinnedJson.leakedHeader, null);

    const claudeRes = await loader.fetch("https://api.keyruo.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": "placeholder" },
      body: JSON.stringify({ model: "claude-sonnet-4-6", messages: [] }),
    });
    const claudeJson = await claudeRes.json();
    assert.equal(claudeJson.usedAnthropicKey, "sk-claude-group");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("auth.usage auto-claims daily check-in via built-in fallback when auto_daily_checkin is on", async () => {
  const originalFetch = globalThis.fetch;
  let claimed = false;
  let currentAuth = {
    type: "oauth",
    access: "jwt-access",
    refresh: "jwt-refresh",
    autoCheckin: true,
    apiKeys: [{ key: "sk-1" }, { key: "sk-2" }],
  };

  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.endsWith("/api/v1/auth/me")) {
      return makeJsonResponse({
        code: 0,
        data: { id: 7, email: "eran@example.com", balance: 100, dedicated_balance: 25 },
      });
    }
    if (u.endsWith("/api/v1/user/checkin") && (!init?.method || init.method === "GET")) {
      return makeJsonResponse({
        code: 0,
        data: { enabled: true, claimed_today: claimed, amount: 100, total_count: claimed ? 2 : 1 },
      });
    }
    if (u.endsWith("/api/v1/user/checkin") && init?.method === "POST") {
      claimed = true;
      return makeJsonResponse({
        code: 0,
        data: { amount: 100, status: { enabled: true, claimed_today: true, amount: 100, total_count: 2 } },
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

    assert.equal(claimed, true, "Fallback auto check-in claimed today's reward automatically");
    assert.equal(usage.balance, "$200.00");
    assert.ok(currentAuth.lastAutoCheckinDay);
    assert.ok(usage.actions.some((a) => a.id === "sync-group-keys"));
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
    assert.equal(session.user.email, "bridge@example.com");
  } finally {
    ac.abort();
    flow.closeServer();
    if (prevPath === undefined) delete process.env.MAGPIE_BROWSER_PATH;
    else process.env.MAGPIE_BROWSER_PATH = prevPath;
  }
});

test("gpt-6.x astra/sol models route to OpenAI Responses (/v1/responses), not chat_completions", async () => {
  const { resolveModelProtocol, isResponsesOnlyModel } = await import("../lib/api.mjs");
  const { _internal } = await import("../index.mjs");

  for (const id of ["gpt-6.3-astra", "gpt-6.1-sol", "gpt-6.2-astra"]) {
    assert.equal(isResponsesOnlyModel(id), true, `${id} recognized as Responses-only`);
    const proto = resolveModelProtocol("openai", id, "https://api.keyruo.com");
    assert.equal(proto.npm, "@ai-sdk/openai", `${id} uses Responses provider`);
    assert.equal(proto.url, "https://api.keyruo.com/v1");
  }
  // Non-Responses models and unrelated families stay on chat completions.
  assert.equal(isResponsesOnlyModel("claude-sonnet-4-6"), false);
  assert.equal(isResponsesOnlyModel("gpt-5.4"), false);
  assert.equal(
    resolveModelProtocol("openai", "gpt-5.4", "https://api.keyruo.com").npm,
    "@ai-sdk/openai-compatible",
  );

  // Fallback/default catalog (before dynamic model listing) must also carry the override.
  assert.equal(_internal.DEFAULT_MODELS["gpt-6.3-astra"].api.npm, "@ai-sdk/openai");
  assert.equal(_internal.DEFAULT_MODELS["gpt-6.3-astra"].provider.npm, "@ai-sdk/openai");
  assert.equal(_internal.DEFAULT_MODELS["gpt-6.1-sol"].api.npm, "@ai-sdk/openai");
});

test("account/model helpers never pass a non-AbortSignal to fetch (fixes 'signal is not of type AbortSignal')", async () => {
  const {
    fetchCurrentUser,
    fetchModels,
    fetchPublicSettings,
  } = await import("../lib/api.mjs");

  const seenSignals = [];
  // Mimic Node/undici fetch: a truthy non-AbortSignal makes fetch throw.
  const strictFetch = async (url, init) => {
    const sig = init?.signal;
    if (sig !== undefined && !(sig instanceof AbortSignal)) {
      throw new TypeError(`RequestInit: Expected signal ("${JSON.stringify(sig)}") to be an instance of AbortSignal.`);
    }
    seenSignals.push(sig);
    const u = String(url);
    if (u.endsWith("/api/v1/settings/public")) {
      return makeJsonResponse({ code: 0, data: { api_base_url: "https://api.keyruo.com", site_name: "KEY RUO" } });
    }
    if (u.endsWith("/api/v1/auth/me")) {
      return makeJsonResponse({ code: 0, data: { id: 1, email: "u@example.com", balance: 5 } });
    }
    if (u.endsWith("/v1/models")) {
      return makeJsonResponse({ data: [{ id: "gpt-6.3-astra" }] });
    }
    if (u.endsWith("/v1/models?format=codex")) {
      return makeJsonResponse({ models: [] });
    }
    throw new Error(`Unexpected fetch: ${u}`);
  };

  // No signal supplied by caller (usage / models refresh path).
  const settings = await fetchPublicSettings("https://keyruo.com", { fetchImpl: strictFetch });
  assert.equal(settings.apiBaseUrl, "https://api.keyruo.com");
  const user = await fetchCurrentUser("https://keyruo.com", "tok", { fetchImpl: strictFetch });
  assert.equal(user.email, "u@example.com");
  const { models } = await fetchModels("https://api.keyruo.com", "sk-x", {}, { fetchImpl: strictFetch });
  assert.ok(models["gpt-6.3-astra"]);

  // Explicit garbage signal object is dropped rather than forwarded.
  await fetchPublicSettings("https://keyruo.com", { fetchImpl: strictFetch, signal: {} });
  assert.ok(seenSignals.every((s) => s === undefined));

  // A real AbortSignal is forwarded intact.
  const ac = new AbortController();
  await fetchCurrentUser("https://keyruo.com", "tok", { fetchImpl: strictFetch, signal: ac.signal });
  assert.equal(seenSignals.at(-1), ac.signal);
});

test("upstream 403 policy response passes through unchanged without client-identity spoofing", async () => {
  const originalFetch = globalThis.fetch;
  const upstreamMessage = "本站 OpenAI 模型仅支持最新官方交互式编程客户端使用、请升级客户端";
  let capturedHeaders = null;
  let capturedBody = null;

  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u === "https://api.keyruo.com/v1/responses") {
      capturedHeaders = new Headers(init?.headers);
      capturedBody = JSON.parse(init.body);
      return makeJsonResponse({ error: { message: upstreamMessage, type: "forbidden" } }, 403);
    }
    throw new Error(`Unexpected fetch: ${u}`);
  };

  try {
    const plugin = await KeyruoAuthPlugin({ client: {}, magpie: { cardActions: true } });
    const auth = {
      type: "api",
      key: "sk-test",
      modelKeyMap: { "gpt-6.3-astra": "sk-test" },
    };
    const loader = await plugin.auth.loader(async () => auth);
    const res = await loader.fetch("https://api.keyruo.com/v1/responses", {
      method: "POST",
      headers: { "user-agent": "caller-sdk/1.0", authorization: "Bearer placeholder" },
      body: JSON.stringify({ model: "gpt-6.3-astra", input: "hi" }),
    });
    assert.equal(res.status, 403);
    const json = await res.json();
    assert.equal(json.error.message, upstreamMessage);
    assert.equal(capturedBody.store, false);
    // Plugin only swaps auth; it must not forge official-client identity headers.
    assert.equal(capturedHeaders.get("user-agent"), "caller-sdk/1.0");
    assert.equal(capturedHeaders.get("authorization"), "Bearer sk-test");
    for (const name of ["x-codex", "x-client", "originator", "x-stainless-lang"]) {
      assert.equal(capturedHeaders.get(name), null, `must not inject ${name}`);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});
