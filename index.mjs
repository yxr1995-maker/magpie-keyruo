import {
  DEFAULT_API_BASE_URL,
  DEFAULT_CONSOLE_URL,
  KeyruoError,
  buildModelEntry,
  fetchCheckinStatus,
  fetchCurrentUser,
  fetchModels,
  fetchPublicSettings,
  formatUsd,
  getBeijingDateKey,
  normalizeApiV1Url,
  normalizeBaseUrl,
  performCheckin,
  refreshAccessToken,
  syncAccountKeys,
} from "./lib/api.mjs";
import { createBrowserLoginFlow } from "./lib/browser-login.mjs";

export const PROVIDER_ID = "keyruo";
export const PROVIDER_NAME = "KEY RUO (keyruo.com)";

const OPT_AUTO_GROUP_KEYS = "auto_create_group_keys";
const OPT_AUTO_DAILY_CHECKIN = "auto_daily_checkin";
const OPT_EXPOSE_GROUP_MODELS = "expose_group_models";

const RESPONSES_PROVIDER = { npm: "@ai-sdk/openai", api: normalizeApiV1Url(DEFAULT_API_BASE_URL) };
const DEFAULT_MODELS = {
  "gpt-6.3-astra": buildModelEntry("gpt-6.3-astra", {
    api: { id: "gpt-6.3-astra", ...RESPONSES_PROVIDER },
    provider: RESPONSES_PROVIDER,
  }),
  "gpt-6.1-sol": buildModelEntry("gpt-6.1-sol", {
    api: { id: "gpt-6.1-sol", ...RESPONSES_PROVIDER },
    provider: RESPONSES_PROVIDER,
  }),
};

const FAILOVER_STATUSES = new Set([402, 403, 429, 500, 502, 503, 504]);

function isAutoCheckinEnabled(auth) {
  return auth?.autoCheckin !== false;
}

function readPluginSwitch(magpie, options, key, fallback) {
  if (typeof magpie?.option === "function") {
    const val = magpie.option(PROVIDER_ID, key);
    if (typeof val === "boolean") return val;
  }
  if (options && typeof options[key] === "boolean") {
    return options[key];
  }
  return fallback;
}

function getConsoleUrl(auth, options) {
  return normalizeBaseUrl(auth?.consoleUrl || options?.consoleUrl || DEFAULT_CONSOLE_URL, DEFAULT_CONSOLE_URL);
}

function getApiBaseUrl(auth, options) {
  return normalizeBaseUrl(auth?.apiBaseUrl || options?.apiBaseUrl || DEFAULT_API_BASE_URL, DEFAULT_API_BASE_URL);
}

async function saveAuth(client, nextAuth) {
  if (!client?.auth?.set) return;
  await client.auth.set({
    path: { id: PROVIDER_ID },
    body: nextAuth,
  });
}

async function renewAccountTokens(auth, client, consoleUrl, { fetchImpl = globalThis.fetch, signal } = {}) {
  if (typeof client?.auth?.lock === "function") {
    let lockRan = false;
    const lockedResult = await client.auth.lock({ path: { id: PROVIDER_ID } }, async (stored) => {
      lockRan = true;
      if (stored?.type === "oauth" && stored.refresh && stored.refresh !== auth.refresh && stored.access) {
        return stored;
      }
      const refreshTok = stored?.refresh || auth.refresh;
      const renewed = await refreshAccessToken(consoleUrl, refreshTok, { fetchImpl, signal });
      const updated = {
        ...(stored || auth),
        access: renewed.accessToken,
        refresh: renewed.refreshToken,
        expires: renewed.expiresAt,
      };
      await saveAuth(client, updated);
      return updated;
    });
    if (lockRan && lockedResult) {
      return lockedResult;
    }
  }

  const renewed = await refreshAccessToken(consoleUrl, auth.refresh, { fetchImpl, signal });
  const updatedAuth = {
    ...auth,
    access: renewed.accessToken,
    refresh: renewed.refreshToken,
    expires: renewed.expiresAt,
  };
  await saveAuth(client, updatedAuth);
  return updatedAuth;
}

async function withAutoRefresh(auth, client, options, fn, { fetchImpl = globalThis.fetch, signal } = {}) {
  const consoleUrl = getConsoleUrl(auth, options);
  try {
    const value = await fn(auth.access, consoleUrl, auth);
    return { value, auth };
  } catch (err) {
    if (!(err instanceof KeyruoError && err.isAuthError) || !auth?.refresh) {
      throw err;
    }
    const updatedAuth = await renewAccountTokens(auth, client, consoleUrl, { fetchImpl, signal });
    const value = await fn(updatedAuth.access, consoleUrl, updatedAuth);
    return { value, auth: updatedAuth };
  }
}

async function executeCheckin(
  auth,
  client,
  options,
  { ignorePause = false, fetchImpl = globalThis.fetch, signal } = {},
) {
  if (!auth || auth.type !== "oauth" || !auth.access) {
    return {
      outcome: "ineligible",
      message: "仅 API Key 登录不支持每日签到，请使用浏览器登录 KEY RUO 账号",
    };
  }
  if (!ignorePause && !isAutoCheckinEnabled(auth)) {
    return {
      outcome: "inactive",
      message: "该账号已暂停自动签到（可在用量卡片或供应商设置中重新开启）",
    };
  }

  try {
    const { value: status, auth: activeAuth } = await withAutoRefresh(
      auth,
      client,
      options,
      (token, consoleUrl) => fetchCheckinStatus(consoleUrl, token, { fetchImpl, signal }),
      { fetchImpl, signal },
    );

    if (!status.enabled) {
      return {
        outcome: "inactive",
        message: "KEY RUO 站点当前暂未开启每日签到功能",
      };
    }

    if (status.checkedIn) {
      const rewardPart = status.reward > 0 ? `（今日额度 +${formatUsd(status.reward)}）` : "";
      const totalPart = status.totalCount > 0 ? `，累计签到 ${status.totalCount} 次` : "";
      return {
        outcome: "done",
        streak: status.streak,
        message: `今日已完成签到${rewardPart}${totalPart}`,
      };
    }

    const { value: result } = await withAutoRefresh(
      activeAuth,
      client,
      options,
      (token, consoleUrl) => performCheckin(consoleUrl, token, { fetchImpl, signal }),
      { fetchImpl, signal },
    );

    const credit = result.reward > 0 ? result.reward : status.reward;
    const streak = result.streak ?? status.streak;
    const totalCount = result.totalCount || (status.totalCount ? status.totalCount + 1 : 0);
    const totalHint = totalCount > 0 ? `（累计第 ${totalCount} 次签到）` : "";

    return {
      outcome: "claimed",
      credit: credit > 0 ? credit : undefined,
      streak,
      message: credit > 0 ? `签到成功，到账 ${formatUsd(credit)} 额度${totalHint}` : `签到成功${totalHint}`,
    };
  } catch (err) {
    const reason = String(err?.reason || "");
    const msg = String(err?.message || "签到失败");
    if (reason === "CHECKIN_ALREADY_CLAIMED" || /已签到|already\s*claimed|already\s*checked/i.test(msg)) {
      return {
        outcome: "done",
        message: "今日已完成签到",
      };
    }
    if (err instanceof KeyruoError && err.isAuthError) {
      return {
        outcome: "failed",
        message: "登录态已失效，请重新通过浏览器登录 KEY RUO",
      };
    }
    return {
      outcome: "failed",
      message: msg.slice(0, 280),
    };
  }
}

function extractModelFromRequest(input, init) {
  if (init?.body && typeof init.body === "string") {
    try {
      const parsed = JSON.parse(init.body);
      if (typeof parsed?.model === "string" && parsed.model.trim()) {
        return parsed.model.trim();
      }
    } catch {
      // ignore body parse failure
    }
  }
  // Gemini path fallback: /v1beta/models/<id>:streamGenerateContent
  try {
    const u = typeof input === "string" ? new URL(input) : input instanceof URL ? input : new URL(input.url);
    const m = u.pathname.match(/\/models\/([^/:]+)/);
    if (m && m[1]) return decodeURIComponent(m[1]);
  } catch {
    // ignore URL parse failure
  }
  return "";
}

function ensureResponsesStoreFalse(input, init) {
  if (!init?.body || typeof init.body !== "string") return init;
  try {
    const u = typeof input === "string" ? input : input instanceof URL ? input.href : String(input?.url || "");
    if (!/\/responses(?:\?|$)/.test(u)) return init;
    const parsed = JSON.parse(init.body);
    if (parsed && typeof parsed === "object" && parsed.store === undefined) {
      return {
        ...init,
        body: JSON.stringify({ ...parsed, store: false }),
      };
    }
  } catch {
    // leave body untouched
  }
  return init;
}

function setKeyOnHeaders(baseHeaders, key) {
  const headers = new Headers(baseHeaders);
  headers.delete("x-keyruo-group");
  if (headers.has("x-api-key")) {
    headers.set("x-api-key", key);
  } else if (headers.has("x-goog-api-key")) {
    headers.set("x-goog-api-key", key);
  } else {
    headers.set("authorization", `Bearer ${key}`);
  }
  return headers;
}

const KeyruoAuthPlugin = async ({ client, magpie } = {}, options = {}) => {
  const fetchImpl = globalThis.fetch;

  return {
    config: async (cfg) => {
      cfg.provider ??= {};
      cfg.provider[PROVIDER_ID] ??= {
        name: PROVIDER_NAME,
        npm: "@ai-sdk/openai-compatible",
        api: normalizeApiV1Url(options?.apiBaseUrl || DEFAULT_API_BASE_URL),
        decide: true,
        models: DEFAULT_MODELS,
      };
    },

    auth: {
      provider: PROVIDER_ID,
      icon: "https://keyruo.com/logo.svg",
      maxConcurrency: 8,
      refreshLead: 5 * 60 * 1000,
      // Provider settings switches shown inside KEY RUO's Provider Editor sheet
      options: [
        {
          key: OPT_AUTO_GROUP_KEYS,
          label: "Auto-create one API key per available group",
          labels: { zh: "自动为每个可用分组创建 API Key" },
          description:
            "Automatically provisions a magpie-<group> key for every available group on keyruo.com/keys and routes models to their matching group.",
          descriptions: {
            zh: "在 keyruo.com/keys 自动为每个可用分组补齐一把 magpie-<分组名> 密钥，汇总全部分组模型并按最低倍率优先与跨分组自动故障切换。",
          },
          default: true,
          placement: "top",
        },
        {
          key: OPT_AUTO_DAILY_CHECKIN,
          label: "Auto check-in fallback on daily activity",
          labels: { zh: "每日自动签到兜底（配合「高级 → 签到」定时开关）" },
          description:
            "Automatically claims daily check-in credits on the first Beijing-day refresh even if Advanced → Check in was left off.",
          descriptions: {
            zh: "即使尚未在「高级 → 签到」开启定时开关，插件也会在每个北京日首次读取用量或刷新模型时自动完成签到；如需定时后台签到，请同时展开下方「高级 → 签到」开启。",
          },
          default: true,
          placement: "top",
        },
        {
          key: OPT_EXPOSE_GROUP_MODELS,
          label: "Also list @group suffixed model aliases",
          labels: { zh: "同时列出带 @分组 后缀的模型别名" },
          description:
            "Lists extra <model>@<group> entries so you can pin a specific group when multiple groups serve the same model.",
          descriptions: {
            zh: "当多个分组包含同名模型时，额外列出 <模型>@<分组> 以便手动锁定指定分组（关闭时仍会自动汇总所有分组的不同模型）。",
          },
          default: false,
          filtersModels: true,
        },
      ],
      methods: [
        {
          type: "oauth",
          label: "浏览器登录 KEY RUO (keyruo.com)",
          prompts: [
            {
              type: "select",
              key: "autoCheckin",
              message: "每日自动签到",
              options: [
                {
                  label: "开启（推荐）",
                  value: "on",
                  hint: "自动补签今日额度，并支持在供应商设置页「高级 → 签到」配置每日定时签到",
                },
                {
                  label: "暂不开启",
                  value: "off",
                  hint: "仅使用用量卡片上的「立即签到」手动按钮",
                },
              ],
            },
            {
              type: "select",
              key: "ensureAllGroups",
              message: "多分组 API Key 策略",
              options: [
                {
                  label: "为每个可用分组都自动创建/同步一把 Key（推荐）",
                  value: "all",
                  hint: "自动覆盖 OpenAI / Claude / Gemini / Antigravity 等所有可用分组",
                },
                {
                  label: "仅使用已有 Key（无 Key 时仅创建默认分组）",
                  value: "single",
                },
              ],
            },
          ],
          async authorize(inputs = {}) {
            const autoCheckin = inputs?.autoCheckin !== "off";
            const ensureAllGroups =
              inputs?.ensureAllGroups !== "single" &&
              readPluginSwitch(magpie, options, OPT_AUTO_GROUP_KEYS, true);
            const consoleUrl = normalizeBaseUrl(options?.consoleUrl || DEFAULT_CONSOLE_URL, DEFAULT_CONSOLE_URL);
            const flow = await createBrowserLoginFlow({ consoleUrl, fetchImpl });

            return {
              url: flow.bridgeUrl,
              instructions: flow.hasPopupBrowser
                ? "已弹出独立持久化浏览器窗口打开 keyruo.com/keys（支持 LinuxDo / 邮箱密码登录），登录后将自动抓取凭证、为各可用分组创建/同步 API Key 并完成授权。"
                : "请在打开的本地授权页中按提示完成 keyruo.com 登录并粘贴 Token。",
              method: "auto",
              async callback(_code, { signal } = {}) {
                try {
                  const session = await flow.waitForLogin({ signal, fetchImpl });
                  const settings = await fetchPublicSettings(consoleUrl, { fetchImpl, signal });
                  const apiBaseUrl = normalizeBaseUrl(
                    options?.apiBaseUrl || settings.apiBaseUrl || DEFAULT_API_BASE_URL,
                    DEFAULT_API_BASE_URL,
                  );
                  const keySync = await syncAccountKeys(consoleUrl, session.accessToken, {
                    ensureAllGroups,
                    fetchImpl,
                    signal,
                  });
                  let lastAutoCheckinDay = "";
                  if (autoCheckin) {
                    const ci = await executeCheckin(
                      {
                        type: "oauth",
                        access: session.accessToken,
                        refresh: session.refreshToken,
                        consoleUrl,
                        autoCheckin: true,
                      },
                      null,
                      options,
                      { ignorePause: true, fetchImpl, signal },
                    ).catch(() => null);
                    if (ci?.outcome === "claimed" || ci?.outcome === "done") {
                      lastAutoCheckinDay = getBeijingDateKey();
                    }
                  }
                  const accountId = session.user.email || session.user.username || `user-${session.user.id}`;
                  return {
                    type: "success",
                    access: session.accessToken,
                    refresh: session.refreshToken,
                    expires: session.expiresAt,
                    accountId,
                    uid: session.user.id || undefined,
                    apiKey: keySync.primaryKey,
                    apiKeys: keySync.keys,
                    consoleUrl,
                    apiBaseUrl,
                    autoCheckin,
                    ensureAllGroups,
                    lastAutoCheckinDay,
                    userEmail: session.user.email,
                    userName: session.user.username,
                  };
                } catch (err) {
                  return {
                    type: "failed",
                    error: String(err?.message || "浏览器登录失败").slice(0, 480),
                  };
                } finally {
                  flow.closeServer();
                }
              },
            };
          },
        },
        {
          type: "oauth",
          label: "手动 Token 登录（支持多分组建 Key、签到与自动续期）",
          prompts: [
            {
              type: "password",
              key: "accessToken",
              message: "auth_token（keyruo.com 网页端 localStorage 中的 auth_token）",
              placeholder: "eyJhbGciOi...",
              validate: (v) => (String(v || "").trim().length > 10 ? undefined : "请输入有效的 auth_token"),
            },
            {
              type: "password",
              key: "refreshToken",
              message: "refresh_token（可选，填入后支持自动续期）",
              placeholder: "留空则不自动续期",
            },
            {
              type: "select",
              key: "ensureAllGroups",
              message: "多分组 API Key 策略",
              options: [
                { label: "为每个可用分组都自动创建/同步一把 Key（推荐）", value: "all" },
                { label: "仅同步已有 Key（无 Key 时创建默认分组）", value: "single" },
              ],
            },
            {
              type: "select",
              key: "autoCheckin",
              message: "每日自动签到",
              options: [
                { label: "开启（推荐）", value: "on" },
                { label: "暂不开启", value: "off" },
              ],
            },
          ],
          async authorize(inputs = {}, { signal } = {}) {
            const consoleUrl = normalizeBaseUrl(options?.consoleUrl || DEFAULT_CONSOLE_URL, DEFAULT_CONSOLE_URL);
            const accessToken = String(inputs.accessToken || "").trim();
            const refreshToken = String(inputs.refreshToken || "").trim();
            const ensureAllGroups =
              inputs.ensureAllGroups !== "single" &&
              readPluginSwitch(magpie, options, OPT_AUTO_GROUP_KEYS, true);
            const autoCheckin = inputs.autoCheckin !== "off";

            try {
              const [user, settings] = await Promise.all([
                fetchCurrentUser(consoleUrl, accessToken, { fetchImpl, signal }),
                fetchPublicSettings(consoleUrl, { fetchImpl, signal }),
              ]);
              const apiBaseUrl = normalizeBaseUrl(
                options?.apiBaseUrl || settings.apiBaseUrl || DEFAULT_API_BASE_URL,
                DEFAULT_API_BASE_URL,
              );
              const keySync = await syncAccountKeys(consoleUrl, accessToken, {
                ensureAllGroups,
                fetchImpl,
                signal,
              });

              let lastAutoCheckinDay = "";
              if (autoCheckin) {
                const ci = await executeCheckin(
                  {
                    type: "oauth",
                    access: accessToken,
                    refresh: refreshToken,
                    consoleUrl,
                    autoCheckin: true,
                  },
                  null,
                  options,
                  { ignorePause: true, fetchImpl, signal },
                ).catch(() => null);
                if (ci?.outcome === "claimed" || ci?.outcome === "done") {
                  lastAutoCheckinDay = getBeijingDateKey();
                }
              }

              const accountId = user.email || user.username || `user-${user.id}`;
              return {
                type: "success",
                access: accessToken,
                refresh: refreshToken,
                expires: refreshToken ? Date.now() + 3600 * 1000 : 0,
                accountId,
                uid: user.id || undefined,
                apiKey: keySync.primaryKey,
                apiKeys: keySync.keys,
                consoleUrl,
                apiBaseUrl,
                autoCheckin,
                ensureAllGroups,
                lastAutoCheckinDay,
                userEmail: user.email,
                userName: user.username,
              };
            } catch (err) {
              return {
                type: "failed",
                error: String(err?.message || "Token 验证失败").slice(0, 480),
              };
            }
          },
        },
        {
          type: "api",
          label: "仅单把 API Key 登录（来自 keyruo.com/keys，不含签到）",
          placeholder: "sk-...",
        },
      ],

      async refresh(auth) {
        if (!auth || auth.type !== "oauth" || !auth.refresh) return;
        const consoleUrl = getConsoleUrl(auth, options);
        try {
          const renewed = await refreshAccessToken(consoleUrl, auth.refresh, { fetchImpl });
          return {
            access: renewed.accessToken,
            refresh: renewed.refreshToken,
            expires: renewed.expiresAt,
          };
        } catch (err) {
          if (err instanceof KeyruoError && err.isAuthError) {
            throw Object.assign(new Error("KEY RUO 登录已过期，请重新通过浏览器登录"), {
              signIn: "expired",
            });
          }
          throw err;
        }
      },

      async loader(getAuth) {
        const auth = await getAuth();
        if (!auth) return {};
        const customApiBase = options?.apiBaseUrl ? normalizeApiV1Url(options.apiBaseUrl) : undefined;
        let primaryKey = auth.type === "api" ? auth.key : auth.apiKey;
        let keyEntries = Array.isArray(auth?.apiKeys) ? auth.apiKeys : [];
        const modelKeyMap = auth?.modelKeyMap && typeof auth.modelKeyMap === "object" ? auth.modelKeyMap : {};
        const modelKeyPools =
          auth?.modelKeyPools && typeof auth.modelKeyPools === "object" ? auth.modelKeyPools : {};
        const groupKeyMap = auth?.groupKeyMap && typeof auth.groupKeyMap === "object" ? auth.groupKeyMap : {};

        if (!primaryKey && auth.type === "oauth" && auth.access) {
          const ensureAllGroups =
            auth.ensureAllGroups !== false &&
            readPluginSwitch(magpie, options, OPT_AUTO_GROUP_KEYS, true);
          try {
            const { value: keySync, auth: activeAuth } = await withAutoRefresh(
              auth,
              client,
              options,
              (token, consoleUrl) => syncAccountKeys(consoleUrl, token, { ensureAllGroups, fetchImpl }),
              { fetchImpl },
            );
            primaryKey = keySync.primaryKey;
            keyEntries = keySync.keys;
            if (primaryKey) {
              await saveAuth(client, {
                ...activeAuth,
                apiKey: primaryKey,
                apiKeys: keyEntries,
              });
            }
          } catch {
            // Keep empty if user account cannot create keys yet
          }
        }

        // Omit baseURL unless explicitly overridden in plugin options so per-model api.url
        // (/v1 vs /v1beta vs /antigravity/v1) takes precedence in Magpie's pluginRequestBase
        if (!primaryKey) return customApiBase ? { baseURL: customApiBase } : {};

        return {
          ...(customApiBase ? { baseURL: customApiBase } : {}),
          apiKey: primaryKey,
          async fetch(input, rawInit) {
            const init = ensureResponsesStoreFalse(input, rawInit);
            const incomingHeaders = new Headers(init?.headers);
            const pinnedGroupId = incomingHeaders.get("x-keyruo-group");
            const reqModel = extractModelFromRequest(input, init);

            let candidateKeys = [];
            if (pinnedGroupId && groupKeyMap[pinnedGroupId]) {
              candidateKeys = [groupKeyMap[pinnedGroupId]];
            } else if (reqModel && Array.isArray(modelKeyPools[reqModel]) && modelKeyPools[reqModel].length > 0) {
              candidateKeys = modelKeyPools[reqModel];
            } else if (reqModel && modelKeyMap[reqModel]) {
              candidateKeys = [modelKeyMap[reqModel]];
            } else {
              candidateKeys = [primaryKey];
            }

            let lastRes = null;
            for (let i = 0; i < candidateKeys.length; i += 1) {
              const headers = setKeyOnHeaders(init?.headers, candidateKeys[i]);
              const res = await fetchImpl(input, { ...init, headers });
              lastRes = res;
              if (res.ok || i === candidateKeys.length - 1 || !FAILOVER_STATUSES.has(res.status)) {
                return res;
              }
            }
            return lastRes;
          },
        };
      },

      async usage(getAuth) {
        const auth = await getAuth();
        if (!auth) {
          return { error: "尚未登录 KEY RUO 账号", windows: [] };
        }
        if (auth.type !== "oauth" || !auth.access) {
          return {
            plan: "仅单把 API Key 模式",
            windows: [
              {
                name: "每日签到",
                display: "请使用浏览器登录 KEY RUO 以启用全分组自动开 Key 与每日签到",
                aside: true,
              },
            ],
          };
        }

        try {
          let currentAuth = auth;
          const todayBj = getBeijingDateKey();
          const fallbackAutoOn =
            isAutoCheckinEnabled(currentAuth) &&
            readPluginSwitch(magpie, options, OPT_AUTO_DAILY_CHECKIN, true);

          const {
            value: { user, checkin: initialCheckin },
            auth: refreshedAuth,
          } = await withAutoRefresh(
            currentAuth,
            client,
            options,
            async (token, consoleUrl) => {
              const [u, c] = await Promise.all([
                fetchCurrentUser(consoleUrl, token, { fetchImpl }),
                fetchCheckinStatus(consoleUrl, token, { fetchImpl }).catch(() => null),
              ]);
              return { user: u, checkin: c };
            },
            { fetchImpl },
          );
          currentAuth = refreshedAuth;
          let checkin = initialCheckin;
          let currentBalance = user.balance;

          // Daily auto check-in fallback if unclaimed on a new Beijing day
          if (
            fallbackAutoOn &&
            checkin &&
            checkin.enabled &&
            !checkin.checkedIn &&
            currentAuth.lastAutoCheckinDay !== todayBj
          ) {
            const autoClaim = await executeCheckin(currentAuth, client, options, {
              ignorePause: false,
              fetchImpl,
            });
            if (autoClaim.outcome === "claimed" || autoClaim.outcome === "done") {
              currentAuth = { ...currentAuth, lastAutoCheckinDay: todayBj };
              await saveAuth(client, currentAuth).catch(() => {});
              if (autoClaim.outcome === "claimed" && Number.isFinite(autoClaim.credit)) {
                currentBalance += autoClaim.credit;
                checkin = {
                  ...checkin,
                  checkedIn: true,
                  totalCount: (checkin.totalCount || 0) + 1,
                };
              }
            }
          }

          const autoOn = isAutoCheckinEnabled(currentAuth);
          const balanceStr = formatUsd(currentBalance);
          const groupKeyCount = Array.isArray(currentAuth.apiKeys) ? currentAuth.apiKeys.length : currentAuth.apiKey ? 1 : 0;

          let checkinDisplay = "暂无法获取签到状态";
          if (checkin) {
            if (!checkin.enabled) {
              checkinDisplay = "站点暂未开启签到";
            } else if (checkin.checkedIn) {
              const rewardText = checkin.reward > 0 ? ` (+${formatUsd(checkin.reward)})` : "";
              const countText = checkin.totalCount > 0 ? ` · 累计 ${checkin.totalCount} 次` : "";
              checkinDisplay = `今日已签到${rewardText}${countText}`;
            } else if (checkin.reward > 0) {
              checkinDisplay = `今日未签到 (可领 ${formatUsd(checkin.reward)})`;
            } else {
              checkinDisplay = "今日未签到";
            }
          }

          const windows = [
            {
              name: "账户余额",
              balance: currentBalance,
              balanceText: balanceStr,
              unit: "USD",
            },
          ];

          if (user.dedicatedBalance > 0) {
            windows.push({
              name: "专属余额",
              balance: user.dedicatedBalance,
              balanceText: formatUsd(user.dedicatedBalance),
              unit: "USD",
              aside: true,
            });
          }

          windows.push({
            name: "每日签到",
            display: `${checkinDisplay} · 已绑 ${groupKeyCount} 个分组 Key`,
            aside: true,
          });

          const actions = [];
          if (magpie?.cardActions) {
            if (!checkin || (checkin.enabled && !checkin.checkedIn)) {
              actions.push({
                id: "checkin-now",
                label: "Check in now",
                labels: { zh: "立即签到" },
              });
            }
            actions.push({
              id: "sync-group-keys",
              label: "Sync keys for all groups",
              labels: { zh: "补齐各分组密钥" },
            });
            actions.push({
              id: "toggle-auto-checkin",
              label: autoOn ? "Pause auto check-in" : "Enable auto check-in",
              labels: { zh: autoOn ? "暂停自动签到" : "开启自动签到" },
            });
            actions.push({
              id: "open-keys",
              label: "Manage API keys",
              labels: { zh: "管理密钥 (/keys)" },
            });
          }

          return {
            user: user.email || user.username || currentAuth.accountId,
            plan: `${autoOn ? "自动签到: 开启" : "自动签到: 暂停"} · ${groupKeyCount} 分组`,
            balance: balanceStr,
            windows,
            actions: actions.length > 0 ? actions.slice(0, 4) : undefined,
          };
        } catch (err) {
          if (err instanceof KeyruoError && err.isAuthError) {
            return {
              error: "KEY RUO 登录已过期，请重新登录",
              signIn: "expired",
              windows: [],
            };
          }
          return {
            error: String(err?.message || "获取 KEY RUO 账户信息失败"),
            windows: [],
          };
        }
      },

      async checkin(getAuth) {
        const auth = await getAuth();
        return executeCheckin(auth, client, options, { ignorePause: false, fetchImpl });
      },

      async action(getAuth, _provider, { id, signal } = {}) {
        const auth = await getAuth();
        const consoleUrl = getConsoleUrl(auth, options);

        if (id === "open-keys") {
          return { url: `${consoleUrl}/keys` };
        }

        if (id === "open-dashboard") {
          return { url: `${consoleUrl}/dashboard` };
        }

        if (id === "sync-group-keys") {
          if (!auth || auth.type !== "oauth" || !auth.access) {
            return {
              message: "Please sign in via browser or token to auto-create keys for all groups.",
              messages: { zh: "请使用浏览器或 Token 登录，才能自动为所有可用分组创建密钥。" },
            };
          }
          const { value: keySync, auth: activeAuth } = await withAutoRefresh(
            auth,
            client,
            options,
            (token, rootUrl) =>
              syncAccountKeys(rootUrl, token, {
                ensureAllGroups: true,
                fetchImpl,
                signal,
              }),
            { fetchImpl, signal },
          );
          const apiBaseUrl = getApiBaseUrl(activeAuth, options);
          const exposeGroupAliases = readPluginSwitch(magpie, options, OPT_EXPOSE_GROUP_MODELS, false);
          const { modelKeyMap, modelKeyPools, groupKeyMap } = await fetchModels(
            apiBaseUrl,
            keySync.keys,
            {},
            { exposeGroupAliases, fetchImpl, signal },
          );
          await saveAuth(client, {
            ...activeAuth,
            apiKey: keySync.primaryKey || activeAuth.apiKey,
            apiKeys: keySync.keys,
            modelKeyMap,
            modelKeyPools,
            groupKeyMap,
            ensureAllGroups: true,
          });

          const groupNames = [
            ...new Set(keySync.keys.map((k) => k.groupName || k.platform || "default").filter(Boolean)),
          ].join("、");
          const createdNote =
            keySync.createdGroups.length > 0
              ? `本次新建 ${keySync.createdGroups.length} 个分组密钥（${keySync.createdGroups.join("、")}）`
              : "所有可用分组均已有可用密钥";
          const skipNote =
            keySync.failedGroups.length > 0
              ? `；${keySync.failedGroups.length} 个受限分组已跳过`
              : "";
          const zhMsg = `${createdNote}，当前共激活 ${keySync.keys.length} 把密钥（${groupNames || "无"}）${skipNote}。可在供应商编辑页点击「重新获取模型」刷新模型列表。`;
          return {
            message: zhMsg.slice(0, 290),
            messages: { zh: zhMsg.slice(0, 290) },
          };
        }

        if (id === "toggle-auto-checkin") {
          if (!auth || auth.type !== "oauth") {
            return {
              message: "API key sign-in does not support auto check-in.",
              messages: { zh: "仅 API Key 登录不支持自动签到，请改用浏览器登录。" },
            };
          }
          const next = !isAutoCheckinEnabled(auth);
          await saveAuth(client, { ...auth, autoCheckin: next });
          return {
            message: next
              ? "Auto check-in enabled for this account. Open KEY RUO → Advanced → Check in to set a daily schedule."
              : "Auto check-in paused for this account.",
            messages: {
              zh: next
                ? "已开启该账号自动签到（定时后台签到可在供应商页点开 KEY RUO → 底部「高级」→「签到」中开启并设置时间）。"
                : "已暂停该账号的自动签到。",
            },
          };
        }

        if (id === "checkin-now") {
          const res = await executeCheckin(auth, client, options, {
            ignorePause: true,
            fetchImpl,
            signal,
          });
          return {
            message: res.message || `Check-in result: ${res.outcome}`,
            messages: { zh: res.message || `签到结果：${res.outcome}` },
          };
        }

        return {
          message: `Unknown action: ${id}`,
          messages: { zh: `未知操作：${id}` },
        };
      },
    },

    provider: {
      id: PROVIDER_ID,
      async models(provider, { auth } = {}) {
        if (!auth) return provider.models;
        const apiBaseUrl = getApiBaseUrl(auth, options);
        const exposeGroupAliases = readPluginSwitch(magpie, options, OPT_EXPOSE_GROUP_MODELS, false);

        if (auth.type === "api") {
          if (!auth.key) return provider.models;
          const { models } = await fetchModels(apiBaseUrl, auth.key, provider.models, {
            exposeGroupAliases: false,
            fetchImpl,
          });
          return models;
        }

        let keyList = Array.isArray(auth.apiKeys) && auth.apiKeys.length > 0 ? auth.apiKeys : [];
        let activeAuth = auth;
        const ensureAllGroups =
          auth.ensureAllGroups !== false &&
          readPluginSwitch(magpie, options, OPT_AUTO_GROUP_KEYS, true);

        if (auth.access) {
          try {
            const synced = await withAutoRefresh(
              auth,
              client,
              options,
              (token, consoleUrl) => syncAccountKeys(consoleUrl, token, { ensureAllGroups, fetchImpl }),
              { fetchImpl },
            );
            activeAuth = synced.auth;
            if (synced.value.keys.length > 0) {
              keyList = synced.value.keys;
            }
          } catch {
            // Fall back to cached apiKey / apiKeys
          }
        }

        if (keyList.length === 0 && activeAuth.apiKey) {
          keyList = [{ key: activeAuth.apiKey }];
        }
        if (keyList.length === 0) return provider.models;

        const { models, modelKeyMap, modelKeyPools, groupKeyMap } = await fetchModels(
          apiBaseUrl,
          keyList,
          provider.models,
          { exposeGroupAliases, fetchImpl },
        );
        const nextPrimary = keyList[0]?.key || activeAuth.apiKey;

        if (
          Object.keys(modelKeyMap).length > 0 &&
          (nextPrimary !== auth.apiKey ||
            JSON.stringify(modelKeyPools) !== JSON.stringify(auth.modelKeyPools || {}) ||
            JSON.stringify(groupKeyMap) !== JSON.stringify(auth.groupKeyMap || {}))
        ) {
          await saveAuth(client, {
            ...activeAuth,
            apiKey: nextPrimary,
            apiKeys: keyList,
            modelKeyMap,
            modelKeyPools,
            groupKeyMap,
          }).catch(() => {});
        }

        return models;
      },
    },
  };
};

export const _internal = {
  KeyruoAuthPlugin,
  DEFAULT_MODELS,
  executeCheckin,
};

export default KeyruoAuthPlugin;
