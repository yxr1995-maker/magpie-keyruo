export const DEFAULT_CONSOLE_URL = "https://keyruo.com";
export const DEFAULT_API_BASE_URL = "https://api.keyruo.com";
export const DEFAULT_KEY_NAME = "magpie-auto";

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

export function normalizeApiV1Url(rawApiBase) {
  const root = normalizeBaseUrl(rawApiBase, DEFAULT_API_BASE_URL).replace(/\/v1\/?$/i, "");
  return `${root}/v1`;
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
    signal,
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

export async function fetchPublicSettings(consoleUrl, { fetchImpl = globalThis.fetch, signal } = {}) {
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

export async function refreshAccessToken(consoleUrl, refreshToken, { fetchImpl = globalThis.fetch, signal } = {}) {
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

export async function fetchCurrentUser(consoleUrl, accessToken, { fetchImpl = globalThis.fetch, signal } = {}) {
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

export async function fetchCheckinStatus(consoleUrl, accessToken, { fetchImpl = globalThis.fetch, signal } = {}) {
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

export async function performCheckin(consoleUrl, accessToken, { fetchImpl = globalThis.fetch, signal } = {}) {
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

export async function listApiKeys(consoleUrl, accessToken, { fetchImpl = globalThis.fetch, signal } = {}) {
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

export async function listAvailableGroups(consoleUrl, accessToken, { fetchImpl = globalThis.fetch, signal } = {}) {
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

export async function syncAccountKeys(consoleUrl, accessToken, { fetchImpl = globalThis.fetch, signal } = {}) {
  try {
    const keys = await listApiKeys(consoleUrl, accessToken, { fetchImpl, signal });
    const usable = keys.filter(isKeyUsable);

    // Put magpie-named keys and unrestricted-IP keys first
    usable.sort((a, b) => {
      const aMagpie = String(a.name || "").toLowerCase().includes("magpie") ? 1 : 0;
      const bMagpie = String(b.name || "").toLowerCase().includes("magpie") ? 1 : 0;
      if (aMagpie !== bMagpie) return bMagpie - aMagpie;
      const aNoIp = !Array.isArray(a.ip_whitelist) || a.ip_whitelist.length === 0 ? 1 : 0;
      const bNoIp = !Array.isArray(b.ip_whitelist) || b.ip_whitelist.length === 0 ? 1 : 0;
      return bNoIp - aNoIp;
    });

    if (usable.length > 0) {
      const keyEntries = usable.map((k) => ({
        key: String(k.key || k.api_key).trim(),
        name: String(k.name || ""),
        groupId: k.group_id ?? k.group?.id ?? null,
        platform: String(k.group?.platform || "").toLowerCase(),
      }));
      return {
        primaryKey: keyEntries[0].key,
        keys: keyEntries,
      };
    }

    // No active key exists on https://keyruo.com/keys — create one automatically
    const groups = await listAvailableGroups(consoleUrl, accessToken, { fetchImpl, signal });
    const chosenGroup = pickPreferredGroup(groups);
    const body = { name: DEFAULT_KEY_NAME };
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
    const createdKey = String(created?.key || created?.api_key || "").trim();
    if (!createdKey) {
      return { primaryKey: "", keys: [] };
    }
    return {
      primaryKey: createdKey,
      keys: [
        {
          key: createdKey,
          name: String(created?.name || DEFAULT_KEY_NAME),
          groupId: created?.group_id ?? chosenGroup?.id ?? null,
          platform: String(created?.group?.platform || chosenGroup?.platform || "").toLowerCase(),
        },
      ],
    };
  } catch {
    return { primaryKey: "", keys: [] };
  }
}

export async function ensureApiKey(consoleUrl, accessToken, options = {}) {
  const { primaryKey } = await syncAccountKeys(consoleUrl, accessToken, options);
  return primaryKey;
}

export function buildModelEntry(id, existing = {}) {
  const modelId = String(id).trim();
  const preset = KNOWN_MODEL_PRESETS[modelId] || {};
  const merged = { ...preset, ...existing };
  const inputModalities = Array.isArray(merged.modalities?.input)
    ? merged.modalities.input
    : ["text", "image"];

  const entry = {
    ...merged,
    id: modelId,
    name: merged.name || modelId,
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

async function fetchModelsForSingleKey(apiBaseUrl, apiKey, { fetchImpl = globalThis.fetch, signal } = {}) {
  const v1 = normalizeApiV1Url(apiBaseUrl);
  const headers = {
    Accept: "application/json",
    Authorization: `Bearer ${apiKey}`,
  };

  const res = await fetchImpl(`${v1}/models`, {
    method: "GET",
    headers,
    signal,
  });
  if (!res.ok) return [];
  const json = await res.json();
  const list = Array.isArray(json?.data)
    ? json.data
    : Array.isArray(json?.models)
      ? json.models
      : Array.isArray(json)
        ? json
        : [];

  // Best-effort Codex manifest enrichment (context_window & reasoning levels)
  const codexMeta = new Map();
  try {
    const codexRes = await fetchImpl(`${v1}/models?format=codex`, {
      method: "GET",
      headers,
      signal,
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
    const id = typeof item === "string" ? item : String(item?.id || item?.slug || "").trim();
    if (!id) continue;
    const cm = codexMeta.get(id);
    const extra = {};
    if (item?.display_name || item?.name || cm?.display_name) {
      extra.name = item?.display_name || item?.name || cm?.display_name;
    }
    const ctxWindow = Number(item?.context_window ?? cm?.context_window ?? 0);
    const maxOut = Number(item?.max_output_tokens ?? cm?.max_output_tokens ?? 0);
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
    models.push({ id, extra });
  }
  return models;
}

export async function fetchModels(
  apiBaseUrl,
  keyOrKeys,
  existingModels = {},
  { fetchImpl = globalThis.fetch, signal } = {},
) {
  const keyEntries = Array.isArray(keyOrKeys)
    ? keyOrKeys
        .map((k) => (typeof k === "string" ? { key: k } : k))
        .filter((k) => k && String(k.key || "").trim())
    : keyOrKeys
      ? [{ key: String(keyOrKeys).trim() }]
      : [];

  if (keyEntries.length === 0) {
    return { models: existingModels, modelKeyMap: {} };
  }

  // Deduplicate keys preserving order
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

  const perKeyResults = await Promise.all(
    uniqueKeys.map(async (entry) => {
      try {
        const items = await fetchModelsForSingleKey(apiBaseUrl, entry.key, { fetchImpl, signal });
        return { entry, items };
      } catch {
        return { entry, items: [] };
      }
    }),
  );

  for (const { entry, items } of perKeyResults) {
    for (const { id, extra } of items) {
      if (!discovered[id]) {
        discovered[id] = buildModelEntry(id, {
          ...(existingModels?.[id] || {}),
          ...extra,
        });
        modelKeyMap[id] = entry.key;
      }
    }
  }

  if (Object.keys(discovered).length === 0) {
    return { models: existingModels, modelKeyMap: {} };
  }
  return { models: discovered, modelKeyMap };
}

export function formatUsd(amount) {
  const n = Number(amount);
  if (!Number.isFinite(n)) return "$0.00";
  if (Math.abs(n) > 0 && Math.abs(n) < 0.01) {
    return `$${n.toFixed(4)}`;
  }
  return `$${n.toFixed(2)}`;
}
