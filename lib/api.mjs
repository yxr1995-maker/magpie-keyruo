export const DEFAULT_CONSOLE_URL = "https://keyruo.com";
export const DEFAULT_API_BASE_URL = "https://api.keyruo.com";
export const DEFAULT_KEY_PREFIX = "magpie";

const KNOWN_MODEL_PRESETS = {
  "gpt-6.3-astra": {
    name: "GPT-6.3 Astra",
    limit: { context: 1050000, output: 128000 },
    reasoning: true,
    tool_call: true,
    variants: { low: {}, medium: {}, high: {}, xhigh: {}, max: {} },
  },
  "gpt-6.1-sol": {
    name: "GPT-6.1 Sol",
    limit: { context: 1050000, output: 128000 },
    reasoning: true,
    tool_call: true,
    variants: { low: {}, medium: {}, high: {}, xhigh: {}, max: {} },
  },
  "gpt-6.2-astra": {
    name: "GPT-6.2 Astra",
    limit: { context: 1050000, output: 128000 },
    reasoning: true,
    tool_call: true,
    variants: { low: {}, medium: {}, high: {}, xhigh: {}, max: {} },
  },
  "gpt-6.2-sol": {
    name: "GPT-6.2 Sol",
    limit: { context: 1050000, output: 128000 },
    reasoning: true,
    tool_call: true,
    variants: { low: {}, medium: {}, high: {}, xhigh: {}, max: {} },
  },
};

export function normalizeBaseUrl(raw, fallback = DEFAULT_CONSOLE_URL) {
  const value = String(raw || fallback).trim();
  if (!value) return fallback;
  return value.replace(/\/+$/, "");
}

export function normalizeApiRootUrl(rawApiBase) {
  return normalizeBaseUrl(rawApiBase, DEFAULT_API_BASE_URL)
    .replace(/\/v1beta\/?$/i, "")
    .replace(/\/v1\/?$/i, "");
}

export function normalizeApiV1Url(rawApiBase) {
  return `${normalizeApiRootUrl(rawApiBase)}/v1`;
}

export function getBeijingDateKey(now = new Date()) {
  const bj = new Date(now.getTime() + 8 * 3600 * 1000);
  return bj.toISOString().slice(0, 10);
}

export function sanitizeGroupSlug(raw) {
  const cleaned = String(raw || "")
    .trim()
    .replace(/\s+/g, "-")
    .replace(/[^a-zA-Z0-9_一-龥-]/g, "")
    .slice(0, 24);
  return cleaned || "default";
}

export class KeyruoError extends Error {
  constructor(message, { status = 0, code = "", reason = "", payload = null } = {}) {
    super(message);
    this.name = "KeyruoError";
    this.status = status;
    this.code = code;
    this.reason = reason;
    this.payload = payload;
    this.isAuthError = status === 401 || code === "401" || code === "UNAUTHORIZED";
  }
}

export function unwrapEnvelope(payload, status = 200) {
  if (payload && typeof payload === "object" && "code" in payload) {
    if (payload.code === 0 || payload.code === "0" || payload.code === "OK") {
      return payload.data;
    }
    const msg = payload.message || payload.error || payload.detail || `请求失败 (code=${payload.code})`;
    throw new KeyruoError(msg, {
      status,
      code: String(payload.code),
      reason: String(payload.reason || ""),
      payload,
    });
  }
  return payload;
}

// Node/undici fetch only accepts a real AbortSignal; a truthy plain object such
// as {} throws "signal is not of type AbortSignal". Normalize at the boundary.
function normalizeSignal(signal) {
  return signal &&
    typeof signal === "object" &&
    typeof signal.aborted === "boolean" &&
    typeof signal.addEventListener === "function"
    ? signal
    : undefined;
}

export async function apiRequest(
  baseUrl,
  path,
  {
    method = "GET",
    token = "",
    body = undefined,
    signal = undefined,
    fetchImpl = globalThis.fetch,
    headers: extraHeaders = {},
  } = {},
) {
  const root = normalizeBaseUrl(baseUrl, DEFAULT_CONSOLE_URL);
  const url = path.startsWith("http")
    ? path
    : `${root}${path.startsWith("/") ? "" : "/"}${path}`;

  const headers = {
    Accept: "application/json",
    ...extraHeaders,
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  let serializedBody;
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    serializedBody = JSON.stringify(body);
  }

  const res = await fetchImpl(url, {
    method,
    headers,
    body: serializedBody,
    signal: normalizeSignal(signal),
  });

  const text = await res.text();
  let json = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }

  if (!res.ok) {
    const msg =
      (json && (json.message || json.error || json.detail)) ||
      text.slice(0, 200) ||
      `HTTP ${res.status}`;
    throw new KeyruoError(msg, {
      status: res.status,
      code: json?.code != null ? String(json.code) : `HTTP_${res.status}`,
      reason: String(json?.reason || ""),
      payload: json,
    });
  }

  if (json === null) {
    return null;
  }
  return unwrapEnvelope(json, res.status);
}

export async function fetchPublicSettings(consoleUrl, { fetchImpl = globalThis.fetch, signal = undefined } = {}) {
  try {
    const data = await apiRequest(consoleUrl, "/api/v1/settings/public", {
      method: "GET",
      fetchImpl,
      signal,
    });
    const apiBaseUrl = normalizeBaseUrl(data?.api_base_url || DEFAULT_API_BASE_URL, DEFAULT_API_BASE_URL);
    return {
      siteName: String(data?.site_name || "KEY RUO"),
      apiBaseUrl,
      serverTimezone: String(data?.server_timezone || "Asia/Shanghai"),
      raw: data || {},
    };
  } catch {
    return {
      siteName: "KEY RUO",
      apiBaseUrl: DEFAULT_API_BASE_URL,
      serverTimezone: "Asia/Shanghai",
      raw: {},
    };
  }
}

export async function refreshAccessToken(consoleUrl, refreshToken, { fetchImpl = globalThis.fetch, signal = undefined } = {}) {
  if (!refreshToken) {
    throw new KeyruoError("缺少 refresh_token，无法刷新登录态", { status: 401, code: "NO_REFRESH_TOKEN" });
  }
  const data = await apiRequest(consoleUrl, "/api/v1/auth/refresh", {
    method: "POST",
    body: { refresh_token: refreshToken },
    fetchImpl,
    signal,
  });
  const accessToken = String(data?.access_token || "").trim();
  if (!accessToken) {
    throw new KeyruoError("刷新登录态未返回有效的 access_token", { status: 401, code: "INVALID_REFRESH" });
  }
  const nextRefresh = String(data?.refresh_token || refreshToken).trim();
  const expiresIn = Number(data?.expires_in);
  const expiresAt =
    Number.isFinite(expiresIn) && expiresIn > 0
      ? Date.now() + expiresIn * 1000
      : Date.now() + 3600 * 1000;
  return {
    accessToken,
    refreshToken: nextRefresh,
    expiresAt,
  };
}

export async function fetchCurrentUser(consoleUrl, accessToken, { fetchImpl = globalThis.fetch, signal = undefined } = {}) {
  let data;
  try {
    data = await apiRequest(consoleUrl, "/api/v1/auth/me", {
      token: accessToken,
      fetchImpl,
      signal,
    });
  } catch (err) {
    if (err?.status === 404) {
      data = await apiRequest(consoleUrl, "/api/v1/user/profile", {
        token: accessToken,
        fetchImpl,
        signal,
      });
    } else {
      throw err;
    }
  }
  const user = data?.user && typeof data.user === "object" ? data.user : data || {};
  const balanceNum = Number(user.balance ?? user.quota ?? 0);
  const dedicatedNum = Number(user.dedicated_balance ?? 0);
  const frozenNum = Number(user.frozen_balance ?? 0);
  return {
    id: user.id != null ? String(user.id) : "",
    email: String(user.email || "").trim(),
    username: String(user.username || user.display_name || "").trim(),
    balance: Number.isFinite(balanceNum) ? balanceNum : 0,
    dedicatedBalance: Number.isFinite(dedicatedNum) ? dedicatedNum : 0,
    frozenBalance: Number.isFinite(frozenNum) ? frozenNum : 0,
    status: String(user.status || "active"),
    concurrency: Number(user.concurrency ?? 0) || 0,
    raw: user,
  };
}

function normalizeCheckinPayload(data) {
  const statusObj = data?.status && typeof data.status === "object" ? data.status : data || {};
  const enabled = statusObj.enabled !== undefined ? Boolean(statusObj.enabled) : true;
  const claimedToday = Boolean(
    statusObj.claimed_today ?? statusObj.checked_in ?? data?.claimed_today ?? data?.checked_in ?? false,
  );
  const amountNum = Number(data?.amount ?? statusObj.amount ?? data?.reward ?? statusObj.reward ?? 0);
  const totalCountNum = Number(statusObj.total_count ?? data?.total_count ?? 0);
  const totalAmountNum = Number(statusObj.total_amount ?? data?.total_amount ?? 0);
  const streakNum = Number(statusObj.streak ?? statusObj.consecutive_days ?? data?.streak ?? 0);

  return {
    enabled,
    checkedIn: claimedToday,
    reward: Number.isFinite(amountNum) ? amountNum : 0,
    totalCount: Number.isFinite(totalCountNum) && totalCountNum > 0 ? totalCountNum : 0,
    totalAmount: Number.isFinite(totalAmountNum) && totalAmountNum > 0 ? totalAmountNum : 0,
    streak: Number.isFinite(streakNum) && streakNum > 0 ? streakNum : undefined,
    raw: data || {},
  };
}

export async function fetchCheckinStatus(consoleUrl, accessToken, { fetchImpl = globalThis.fetch, signal = undefined } = {}) {
  let data;
  try {
    data = await apiRequest(consoleUrl, "/api/v1/user/checkin", {
      method: "GET",
      token: accessToken,
      fetchImpl,
      signal,
    });
  } catch (err) {
    if (err?.status === 404) {
      data = await apiRequest(consoleUrl, "/api/v1/redeem/checkin", {
        method: "GET",
        token: accessToken,
        fetchImpl,
        signal,
      });
    } else {
      throw err;
    }
  }
  return normalizeCheckinPayload(data);
}

export async function performCheckin(consoleUrl, accessToken, { fetchImpl = globalThis.fetch, signal = undefined } = {}) {
  let data;
  try {
    data = await apiRequest(consoleUrl, "/api/v1/user/checkin", {
      method: "POST",
      token: accessToken,
      fetchImpl,
      signal,
    });
  } catch (err) {
    if (err?.status === 404) {
      data = await apiRequest(consoleUrl, "/api/v1/redeem/checkin", {
        method: "POST",
        token: accessToken,
        fetchImpl,
        signal,
      });
    } else {
      throw err;
    }
  }
  const normalized = normalizeCheckinPayload(data);
  return {
    ...normalized,
    checkedIn: true,
  };
}

export async function listApiKeys(consoleUrl, accessToken, { fetchImpl = globalThis.fetch, signal = undefined } = {}) {
  const data = await apiRequest(consoleUrl, "/api/v1/keys?page=1&page_size=100", {
    method: "GET",
    token: accessToken,
    fetchImpl,
    signal,
  });
  if (Array.isArray(data)) return data;
  if (Array.isArray(data?.items)) return data.items;
  if (Array.isArray(data?.list)) return data.list;
  if (Array.isArray(data?.data)) return data.data;
  return [];
}

export async function listAvailableGroups(consoleUrl, accessToken, { fetchImpl = globalThis.fetch, signal = undefined } = {}) {
  try {
    const data = await apiRequest(consoleUrl, "/api/v1/groups/available", {
      method: "GET",
      token: accessToken,
      fetchImpl,
      signal,
    });
    if (Array.isArray(data)) return data;
    if (Array.isArray(data?.items)) return data.items;
    if (Array.isArray(data?.groups)) return data.groups;
    return [];
  } catch {
    return [];
  }
}

export async function fetchUserGroupRates(consoleUrl, accessToken, { fetchImpl = globalThis.fetch, signal = undefined } = {}) {
  try {
    const data = await apiRequest(consoleUrl, "/api/v1/groups/rates", {
      method: "GET",
      token: accessToken,
      fetchImpl,
      signal,
    });
    return data && typeof data === "object" && !Array.isArray(data) ? data : {};
  } catch {
    return {};
  }
}

export function isKeyUsable(item) {
  if (!item || typeof item !== "object") return false;
  const keyStr = String(item.key || item.api_key || "").trim();
  if (!keyStr) return false;
  if (item.status !== undefined && item.status !== null) {
    const st = String(item.status).toLowerCase();
    if (st !== "active" && st !== "enabled" && st !== "1") {
      return false;
    }
  }
  if (item.expires_at) {
    const exp = Date.parse(String(item.expires_at));
    if (Number.isFinite(exp) && exp <= Date.now()) {
      return false;
    }
  }
  const quota = Number(item.quota ?? 0);
  const quotaUsed = Number(item.quota_used ?? 0);
  if (Number.isFinite(quota) && quota > 0 && Number.isFinite(quotaUsed) && quotaUsed >= quota) {
    return false;
  }
  return true;
}

function pickPreferredGroup(groups) {
  if (!Array.isArray(groups) || groups.length === 0) return null;
  const valid = groups.filter((g) => g && g.id != null);
  if (valid.length === 0) return null;
  const priority = ["composite", "openai", "anthropic", "gemini", "antigravity", "deepseek", "grok"];
  for (const p of priority) {
    const match = valid.find((g) => String(g.platform || "").toLowerCase() === p);
    if (match) return match;
  }
  return valid[0];
}

function toKeyEntry(item, groupMap, userRates) {
  const gid = item.group_id ?? item.group?.id ?? null;
  const groupObj = (gid != null && groupMap.get(String(gid))) || item.group || {};
  const customRate = gid != null && userRates[gid] != null ? Number(userRates[gid]) : NaN;
  const baseRate = Number(groupObj?.rate_multiplier ?? item.group?.rate_multiplier ?? NaN);
  const rate = Number.isFinite(customRate) ? customRate : Number.isFinite(baseRate) ? baseRate : undefined;

  return {
    key: String(item.key || item.api_key).trim(),
    name: String(item.name || ""),
    groupId: gid,
    groupName: String(groupObj?.name || item.group?.name || (gid != null ? `group-${gid}` : "")),
    platform: String(groupObj?.platform || item.group?.platform || "").toLowerCase(),
    rateMultiplier: rate,
    noIpRestriction: !Array.isArray(item.ip_whitelist) || item.ip_whitelist.length === 0,
  };
}

/**
 * Syncs API keys from https://keyruo.com/keys.
 * When ensureAllGroups is true (default), automatically creates one `magpie-<group>`
 * key for every available group in `/api/v1/groups/available` that does not yet
 * have an active usable key.
 */
export async function syncAccountKeys(
  consoleUrl,
  accessToken,
  { ensureAllGroups = true, fetchImpl = globalThis.fetch, signal = undefined } = {},
) {
  try {
    const [keys, groups, userRates] = await Promise.all([
      listApiKeys(consoleUrl, accessToken, { fetchImpl, signal }),
      listAvailableGroups(consoleUrl, accessToken, { fetchImpl, signal }),
      fetchUserGroupRates(consoleUrl, accessToken, { fetchImpl, signal }),
    ]);

    const groupMap = new Map();
    for (const g of groups) {
      if (g && g.id != null) {
        groupMap.set(String(g.id), g);
      }
    }

    const usableItems = keys.filter(isKeyUsable);
    const coveredGroupIds = new Set();
    for (const item of usableItems) {
      const gid = item.group_id ?? item.group?.id;
      if (gid != null) {
        coveredGroupIds.add(String(gid));
      }
    }

    const createdGroups = [];
    const failedGroups = [];

    if (ensureAllGroups && groupMap.size > 0) {
      const missingGroups = [...groupMap.values()].filter((g) => !coveredGroupIds.has(String(g.id)));
      // Create missing group keys sequentially in small batches to avoid rate limits
      for (let i = 0; i < missingGroups.length; i += 4) {
        const batch = missingGroups.slice(i, i + 4);
        const results = await Promise.allSettled(
          batch.map(async (g) => {
            const slug = sanitizeGroupSlug(g.name || g.platform || g.id);
            const keyName = `${DEFAULT_KEY_PREFIX}-${slug}`;
            const created = await apiRequest(consoleUrl, "/api/v1/keys", {
              method: "POST",
              token: accessToken,
              body: {
                name: keyName,
                group_id: g.id,
              },
              fetchImpl,
              signal,
            });
            return { group: g, created };
          }),
        );
        for (let idx = 0; idx < results.length; idx += 1) {
          const r = results[idx];
          const g = batch[idx];
          if (r.status === "fulfilled" && (r.value.created?.key || r.value.created?.api_key)) {
            usableItems.push({
              ...r.value.created,
              group_id: r.value.created.group_id ?? g.id,
              group: r.value.created.group || g,
              status: "active",
            });
            coveredGroupIds.add(String(g.id));
            createdGroups.push(String(g.name || g.platform || g.id));
          } else {
            failedGroups.push({
              group: String(g.name || g.platform || g.id),
              error: r.status === "rejected" ? String(r.reason?.message || r.reason) : "未返回有效密钥",
            });
          }
        }
      }
    } else if (usableItems.length === 0) {
      // Fallback: ensure at least 1 key exists
      const chosenGroup = pickPreferredGroup(groups);
      const slug = chosenGroup ? sanitizeGroupSlug(chosenGroup.name || chosenGroup.platform || chosenGroup.id) : "auto";
      const body = { name: `${DEFAULT_KEY_PREFIX}-${slug}` };
      if (chosenGroup) {
        body.group_id = chosenGroup.id;
      }
      const created = await apiRequest(consoleUrl, "/api/v1/keys", {
        method: "POST",
        token: accessToken,
        body,
        fetchImpl,
        signal,
      });
      if (created?.key || created?.api_key) {
        usableItems.push({
          ...created,
          group_id: created.group_id ?? chosenGroup?.id ?? null,
          group: created.group || chosenGroup || null,
          status: "active",
        });
        if (chosenGroup) createdGroups.push(String(chosenGroup.name || chosenGroup.id));
      }
    }

    const entries = usableItems
      .map((it) => toKeyEntry(it, groupMap, userRates))
      .filter((e) => e.key.length > 0);

    // Sort: lowest rateMultiplier first (cheapest / welfare group first), then magpie-named, then unrestricted IP
    entries.sort((a, b) => {
      const aRate = Number.isFinite(a.rateMultiplier) ? a.rateMultiplier : 1;
      const bRate = Number.isFinite(b.rateMultiplier) ? b.rateMultiplier : 1;
      if (aRate !== bRate) return aRate - bRate;
      const aMag = a.name.toLowerCase().includes("magpie") ? 1 : 0;
      const bMag = b.name.toLowerCase().includes("magpie") ? 1 : 0;
      if (aMag !== bMag) return bMag - aMag;
      return (b.noIpRestriction ? 1 : 0) - (a.noIpRestriction ? 1 : 0);
    });

    return {
      primaryKey: entries[0]?.key || "",
      keys: entries,
      createdGroups,
      failedGroups,
      totalGroups: groupMap.size,
    };
  } catch {
    return {
      primaryKey: "",
      keys: [],
      createdGroups: [],
      failedGroups: [],
      totalGroups: 0,
    };
  }
}

export async function ensureApiKey(consoleUrl, accessToken, options = {}) {
  const { primaryKey } = await syncAccountKeys(consoleUrl, accessToken, options);
  return primaryKey;
}

// Models the upstream serves only on the OpenAI Responses endpoint (/v1/responses).
// Sub2API returns 400 chat_completions_disabled for these on /v1/chat/completions.
const RESPONSES_ONLY_MODEL_RE = /^gpt-6(?:\.[0-9]+)?-(?:astra|sol)(?:-[a-z0-9.-]+)?$/i;

export function isResponsesOnlyModel(modelId) {
  return RESPONSES_ONLY_MODEL_RE.test(String(modelId || "").trim());
}

export function resolveModelProtocol(platform, modelId, apiBaseUrl) {
  const root = normalizeApiRootUrl(apiBaseUrl);
  const plat = String(platform || "").toLowerCase();
  const idLower = String(modelId || "").toLowerCase();

  if (plat === "anthropic") {
    return { npm: "@ai-sdk/anthropic", url: `${root}/v1` };
  }
  if (plat === "gemini") {
    return { npm: "@ai-sdk/google", url: `${root}/v1beta` };
  }
  // Responses-only models (gpt-6.x astra/sol) stay on the OpenAI Responses
  // endpoint regardless of the group's platform label.
  if (isResponsesOnlyModel(idLower)) {
    return { npm: "@ai-sdk/openai", url: `${root}/v1` };
  }
  if (plat === "antigravity") {
    if (idLower.startsWith("gemini")) {
      return { npm: "@ai-sdk/google", url: `${root}/antigravity/v1beta` };
    }
    return { npm: "@ai-sdk/anthropic", url: `${root}/antigravity/v1` };
  }
  if (plat === "grok") {
    // Sub2API Grok requires OpenAI Responses endpoint (/v1/responses)
    return { npm: "@ai-sdk/openai", url: `${root}/v1` };
  }
  return { npm: "@ai-sdk/openai-compatible", url: `${root}/v1` };
}

export function buildModelEntry(id, existing = {}) {
  const catalogKey = String(id).trim();
  const apiModelId = String(existing.id || catalogKey).trim();
  const preset = KNOWN_MODEL_PRESETS[apiModelId] || {};
  const merged = { ...preset, ...existing };
  const inputModalities = Array.isArray(merged.modalities?.input)
    ? merged.modalities.input
    : ["text", "image"];

  const entry = {
    ...merged,
    id: apiModelId,
    name: merged.name || catalogKey,
    tool_call: merged.tool_call ?? true,
    limit: merged.limit || { context: 200000, output: 32768 },
    // Magpie host plugins.go filters out models where capabilities.output.text === false
    capabilities: {
      ...(merged.capabilities || {}),
      reasoning: merged.capabilities?.reasoning ?? Boolean(merged.reasoning),
      toolcall: merged.capabilities?.toolcall ?? (merged.tool_call ?? true),
      input: {
        text: true,
        image: inputModalities.includes("image"),
        ...(merged.capabilities?.input || {}),
      },
      output: {
        ...(merged.capabilities?.output || {}),
        text: true,
      },
    },
  };
  return entry;
}

async function fetchModelsForSingleKey(apiBaseUrl, keyEntry, { fetchImpl = globalThis.fetch, signal = undefined } = {}) {
  const apiKey = typeof keyEntry === "string" ? keyEntry : keyEntry.key;
  const platform = typeof keyEntry === "object" ? String(keyEntry.platform || "").toLowerCase() : "";
  const root = normalizeApiRootUrl(apiBaseUrl);
  const v1 = `${root}/v1`;
  const headers = {
    Accept: "application/json",
    Authorization: `Bearer ${apiKey}`,
  };

  let list = [];
  const candidateUrls = [`${v1}/models`];
  if (platform === "antigravity") {
    candidateUrls.push(`${root}/antigravity/v1/models`);
  } else if (platform === "gemini") {
    candidateUrls.push(`${root}/v1beta/models`);
  }

  for (const url of candidateUrls) {
    try {
      const res = await fetchImpl(url, { method: "GET", headers, signal: normalizeSignal(signal) });
      if (!res.ok) continue;
      const json = await res.json();
      const extracted = Array.isArray(json?.data)
        ? json.data
        : Array.isArray(json?.models)
          ? json.models
          : Array.isArray(json)
            ? json
            : [];
      if (extracted.length > 0) {
        list = extracted;
        break;
      }
    } catch {
      // try next candidate URL
    }
  }

  if (list.length === 0) return [];

  // Best-effort Codex manifest enrichment (context_window & reasoning levels)
  const codexMeta = new Map();
  try {
    const codexRes = await fetchImpl(`${v1}/models?format=codex`, {
      method: "GET",
      headers,
      signal: normalizeSignal(signal),
    });
    if (codexRes.ok) {
      const codexJson = await codexRes.json();
      if (Array.isArray(codexJson?.models)) {
        for (const cm of codexJson.models) {
          const slug = String(cm?.slug || "").trim();
          if (slug) codexMeta.set(slug, cm);
        }
      }
    }
  } catch {
    // Optional enrichment only
  }

  const models = [];
  for (const item of list) {
    const rawId =
      typeof item === "string"
        ? item
        : String(item?.id || item?.slug || item?.name || "").replace(/^models\//, "").trim();
    if (!rawId) continue;
    const cm = codexMeta.get(rawId);
    const extra = {};
    if (item?.display_name || cm?.display_name || (item?.name && !String(item.name).startsWith("models/"))) {
      extra.name = item?.display_name || cm?.display_name || item?.name;
    }
    const ctxWindow = Number(item?.context_window ?? item?.inputTokenLimit ?? cm?.context_window ?? 0);
    const maxOut = Number(item?.max_output_tokens ?? item?.outputTokenLimit ?? cm?.max_output_tokens ?? 0);
    if (ctxWindow > 0) {
      extra.limit = {
        context: ctxWindow,
        output: maxOut > 0 ? maxOut : 128000,
      };
    }
    if (Array.isArray(cm?.supported_reasoning_levels) && cm.supported_reasoning_levels.length > 0) {
      const variants = {};
      for (const lvl of cm.supported_reasoning_levels) {
        const effort = String(lvl?.effort || "").trim();
        if (effort && effort !== "none") {
          variants[effort] = {};
        }
      }
      if (Object.keys(variants).length > 0) {
        extra.reasoning = true;
        extra.variants = variants;
      }
    }
    models.push({ id: rawId, extra });
  }
  return models;
}

export async function fetchModels(
  apiBaseUrl,
  keyOrKeys,
  existingModels = {},
  { exposeGroupAliases = false, fetchImpl = globalThis.fetch, signal = undefined } = {},
) {
  const keyEntries = Array.isArray(keyOrKeys)
    ? keyOrKeys
        .map((k) => (typeof k === "string" ? { key: k } : k))
        .filter((k) => k && String(k.key || "").trim())
    : keyOrKeys
      ? [{ key: String(keyOrKeys).trim() }]
      : [];

  if (keyEntries.length === 0) {
    return { models: existingModels, modelKeyMap: {}, modelKeyPools: {}, groupKeyMap: {} };
  }

  // Deduplicate keys preserving lowest-rate-first order
  const uniqueKeys = [];
  const seen = new Set();
  for (const entry of keyEntries) {
    const k = String(entry.key).trim();
    if (!seen.has(k)) {
      seen.add(k);
      uniqueKeys.push({ ...entry, key: k });
    }
  }

  const discovered = {};
  const modelKeyMap = {};
  const modelKeyPools = {};
  const modelProtocols = {};
  const groupKeyMap = {};

  for (const entry of uniqueKeys) {
    if (entry.groupId != null && !groupKeyMap[String(entry.groupId)]) {
      groupKeyMap[String(entry.groupId)] = entry.key;
    }
  }

  const perKeyResults = await Promise.all(
    uniqueKeys.map(async (entry) => {
      try {
        const items = await fetchModelsForSingleKey(apiBaseUrl, entry, { fetchImpl, signal });
        return { entry, items };
      } catch {
        return { entry, items: [] };
      }
    }),
  );

  for (const { entry, items } of perKeyResults) {
    const groupSlug = entry.groupName ? sanitizeGroupSlug(entry.groupName) : "";
    const groupTag = entry.groupName ? String(entry.groupName).trim().slice(0, 16) : undefined;
    const rateVal =
      Number.isFinite(entry.rateMultiplier) && entry.rateMultiplier > 0 ? entry.rateMultiplier : undefined;

    for (const { id, extra } of items) {
      const proto = resolveModelProtocol(entry.platform, id, apiBaseUrl);
      const isSystemOne = entry.platform === "typesafe" || id.startsWith("jev-");

      if (!discovered[id]) {
        discovered[id] = buildModelEntry(id, {
          ...(existingModels?.[id] || {}),
          ...extra,
          api: { id, url: proto.url, npm: proto.npm },
          provider: { api: proto.url, npm: proto.npm },
          ...(rateVal !== undefined ? { rate: rateVal } : {}),
          ...(groupTag ? { tag: groupTag } : {}),
          ...(isSystemOne ? { decides: true } : {}),
        });
        modelKeyMap[id] = entry.key;
        modelKeyPools[id] = [entry.key];
        modelProtocols[id] = `${proto.npm}|${proto.url}`;
      } else if (
        modelProtocols[id] === `${proto.npm}|${proto.url}` &&
        !modelKeyPools[id].includes(entry.key)
      ) {
        // Same protocol across another group -> add to automatic failover pool
        modelKeyPools[id].push(entry.key);
      }

      if (exposeGroupAliases && groupSlug && uniqueKeys.length > 1) {
        const aliasKey = `${id}@${groupSlug}`;
        if (!discovered[aliasKey]) {
          const baseName = extra.name || existingModels?.[id]?.name || id;
          discovered[aliasKey] = buildModelEntry(aliasKey, {
            ...(existingModels?.[id] || {}),
            ...extra,
            id, // API receives original model id
            name: `${baseName} [${entry.groupName}]`,
            api: { id, url: proto.url, npm: proto.npm },
            provider: { api: proto.url, npm: proto.npm },
            headers: entry.groupId != null ? { "x-keyruo-group": String(entry.groupId) } : undefined,
            ...(rateVal !== undefined ? { rate: rateVal } : {}),
            ...(groupTag ? { tag: groupTag } : {}),
            ...(isSystemOne ? { decides: true } : {}),
          });
          modelKeyMap[aliasKey] = entry.key;
          modelKeyPools[aliasKey] = [entry.key];
        }
      }
    }
  }

  if (Object.keys(discovered).length === 0) {
    return { models: existingModels, modelKeyMap: {}, modelKeyPools: {}, groupKeyMap };
  }
  return { models: discovered, modelKeyMap, modelKeyPools, groupKeyMap };
}

export function formatUsd(amount) {
  const n = Number(amount);
  if (!Number.isFinite(n)) return "$0.00";
  if (Math.abs(n) > 0 && Math.abs(n) < 0.01) {
    return `$${n.toFixed(4)}`;
  }
  return `$${n.toFixed(2)}`;
}
