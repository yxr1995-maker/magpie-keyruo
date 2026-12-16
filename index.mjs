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
  normalizeApiV1Url,
  normalizeBaseUrl,
  performCheckin,
  refreshAccessToken,
  syncAccountKeys,
} from "./lib/api.mjs";
import { createBrowserLoginFlow } from "./lib/browser-login.mjs";

export const PROVIDER_ID = "keyruo";
export const PROVIDER_NAME = "KEY RUO (keyruo.com)";

const DEFAULT_MODELS = {
  "gpt-6.3-astra": buildModelEntry("gpt-6.3-astra"),
  "gpt-6.1-sol": buildModelEntry("gpt-6.1-sol"),
};

function isAutoCheckinEnabled(auth) {
  return auth?.autoCheckin !== false;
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
      message: "该账号已暂停自动签到（可在用量卡片一键重新开启）",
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

function extractModelFromInit(init) {
  if (!init?.body || typeof init.body !== "string") return "";
  try {
    const parsed = JSON.parse(init.body);
    return typeof parsed?.model === "string" ? parsed.model.trim() : "";
  } catch {
    return "";
  }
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
        models: DEFAULT_MODELS,
      };
    },

    auth: {
      provider: PROVIDER_ID,
      icon: "https://keyruo.com/logo.svg",
      maxConcurrency: 8,
      refreshLead: 5 * 60 * 1000,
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
                  hint: "登录时若今日未签将自动补签，并配合「设置 → 用量 → 插件」每日自动签到",
                },
                {
                  label: "暂不开启",
                  value: "off",
                  hint: "仅使用用量卡片上的「立即签到」手动按钮",
                },
              ],
            },
          ],
          async authorize(inputs = {}) {
            const autoCheckin = inputs?.autoCheckin !== "off";
            const consoleUrl = normalizeBaseUrl(options?.consoleUrl || DEFAULT_CONSOLE_URL, DEFAULT_CONSOLE_URL);
            const flow = await createBrowserLoginFlow({ consoleUrl, fetchImpl });

            return {
              url: flow.bridgeUrl,
              instructions: flow.hasPopupBrowser
                ? "已弹出独立持久化浏览器窗口打开 keyruo.com/keys（支持 LinuxDo / 邮箱密码登录），登录后将自动抓取凭证、同步 API Key 并完成授权。"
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
                  const keySync = await syncAccountKeys(consoleUrl, session.accessToken, { fetchImpl, signal });
                  if (autoCheckin) {
                    // Best-effort immediate check-in right after first sign-in if unclaimed today
                    await executeCheckin(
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
                    ).catch(() => {});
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
          label: "手动 Token 登录（支持签到与自动续期）",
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
              type: "password",
              key: "apiKey",
              message: "API Key（可选，留空将从 keyruo.com/keys 自动获取或创建）",
              placeholder: "sk-...",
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
            const manualKey = String(inputs.apiKey || "").trim();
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
              const keySync = manualKey
                ? { primaryKey: manualKey, keys: [{ key: manualKey, name: "manual", groupId: null, platform: "" }] }
                : await syncAccountKeys(consoleUrl, accessToken, { fetchImpl, signal });

              if (autoCheckin) {
                await executeCheckin(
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
                ).catch(() => {});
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
          label: "仅 API Key 登录（来自 keyruo.com/keys，不含签到）",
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
        const apiV1 = normalizeApiV1Url(getApiBaseUrl(auth, options));
        let primaryKey = auth.type === "api" ? auth.key : auth.apiKey;
        let keyEntries = Array.isArray(auth?.apiKeys) ? auth.apiKeys : [];
        let modelKeyMap = auth?.modelKeyMap && typeof auth.modelKeyMap === "object" ? auth.modelKeyMap : {};

        if (!primaryKey && auth.type === "oauth" && auth.access) {
          try {
            const { value: keySync, auth: activeAuth } = await withAutoRefresh(
              auth,
              client,
              options,
              (token, consoleUrl) => syncAccountKeys(consoleUrl, token, { fetchImpl }),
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

        if (!primaryKey) return { baseURL: apiV1 };

        return {
          baseURL: apiV1,
          apiKey: primaryKey,
          async fetch(input, init) {
            const reqModel = extractModelFromInit(init);
            const selectedKey = (reqModel && modelKeyMap[reqModel]) || primaryKey;
            const headers = new Headers(init?.headers);

            if (headers.has("x-api-key")) {
              headers.set("x-api-key", selectedKey);
            } else if (headers.has("x-goog-api-key")) {
              headers.set("x-goog-api-key", selectedKey);
            } else {
              headers.set("authorization", `Bearer ${selectedKey}`);
            }

            return fetchImpl(input, { ...init, headers });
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
            plan: "仅 API Key 模式",
            windows: [
              {
                name: "每日签到",
                display: "请使用浏览器登录 KEY RUO 以显示余额与自动签到",
                aside: true,
              },
            ],
          };
        }

        try {
          const {
            value: { user, checkin },
            auth: activeAuth,
          } = await withAutoRefresh(
            auth,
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

          const autoOn = isAutoCheckinEnabled(activeAuth);
          const balanceStr = formatUsd(user.balance);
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
              balance: user.balance,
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
            display: checkinDisplay,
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
              id: "toggle-auto-checkin",
              label: autoOn ? "Pause auto check-in" : "Enable auto check-in",
              labels: { zh: autoOn ? "暂停自动签到" : "开启自动签到" },
            });
            actions.push({
              id: "open-keys",
              label: "Manage API keys",
              labels: { zh: "管理密钥 (/keys)" },
            });
            actions.push({
              id: "open-dashboard",
              label: "Open console",
              labels: { zh: "打开控制台" },
            });
          }

          return {
            user: user.email || user.username || activeAuth.accountId,
            plan: autoOn ? "自动签到: 开启" : "自动签到: 暂停",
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
              ? "Auto check-in enabled for this account. Make sure daily check-in is switched on in Settings → Usage → Plugins."
              : "Auto check-in paused for this account.",
            messages: {
              zh: next
                ? "已开启该账号的自动签到（请确认已在「设置 → 用量 → 插件」打开 KEY RUO 的每日签到总开关）。"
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

        if (auth.type === "api") {
          if (!auth.key) return provider.models;
          const { models } = await fetchModels(apiBaseUrl, auth.key, provider.models, { fetchImpl });
          return models;
        }

        let keyList = Array.isArray(auth.apiKeys) && auth.apiKeys.length > 0 ? auth.apiKeys : [];
        let activeAuth = auth;

        if (auth.access) {
          try {
            const synced = await withAutoRefresh(
              auth,
              client,
              options,
              (token, consoleUrl) => syncAccountKeys(consoleUrl, token, { fetchImpl }),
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

        const { models, modelKeyMap } = await fetchModels(apiBaseUrl, keyList, provider.models, { fetchImpl });
        const nextPrimary = keyList[0]?.key || activeAuth.apiKey;

        if (
          Object.keys(modelKeyMap).length > 0 &&
          (nextPrimary !== auth.apiKey || JSON.stringify(modelKeyMap) !== JSON.stringify(auth.modelKeyMap || {}))
        ) {
          await saveAuth(client, {
            ...activeAuth,
            apiKey: nextPrimary,
            apiKeys: keyList,
            modelKeyMap,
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
