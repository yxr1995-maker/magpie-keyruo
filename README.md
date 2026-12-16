# magpie-keyruo

面向 [Magpie](https://usemagpie.ai/) 与 OpenCode 的 **KEY RUO (`keyruo.com`)** 提供商插件，支持持久化浏览器登录、密钥自动同步、手动签到与每日自动签到。

## 功能特性

- **持久化浏览器一键登录**：自动启动独立浏览器窗口打开 `https://keyruo.com/keys`（支持 LinuxDo OAuth 一键登录与邮箱密码登录），登录态持久化保存在 `~/.config/magpie/keyruo-browser-profile`；同时提供本地回环授权页，兼容 Safari / Firefox 或远程无头环境粘贴凭证登录。
- **自动获取 / 创建并路由多分组 API Key**：自动同步 `https://keyruo.com/keys` 下所有可用密钥（若账号尚无密钥，将自动读取 `/api/v1/groups/available` 分组并创建 `magpie-auto` 密钥），跨多分组发现 `https://api.keyruo.com/v1/models` 全部模型并按模型自动匹配对应分组密钥。
- **手动签到 + 每日自动签到**：
  - 实现 Magpie 原生 `auth.checkin` 钩子，对接 `keyruo.com` 的 `GET/POST /api/v1/user/checkin` 接口，按北京时间每日自动领取签到额度（登录开启自动签到时若当日未签也会自动补签）。
  - 在 Magpie 用量卡片提供 **立即签到**、**开启 / 暂停自动签到**、**管理密钥 (`/keys`)** 与 **打开控制台** 快捷按钮。
- **并发安全的 Token 自动续期**：实现 `auth.refresh` 并接入 `client.auth.lock` 跨进程续期锁，调用 `/api/v1/auth/refresh` 维持登录态不掉线。
- **双余额与签到状态监控**：实时在用量卡片展示主账户美元余额、专属余额（`dedicated_balance`）及今日签到奖励与累计签到次数。

## 安装方式

从 GitHub 直接安装（推荐）：

```bash
magpie plugin add github:yxr1995-maker/magpie-keyruo
```

或从本地文件夹加载：

```bash
magpie plugin add ./magpie-keyruo
```

也可以在 Magpie 客户端打开 **插件（Plugins） → 添加插件（Add a plugin）**，填入 `github:yxr1995-maker/magpie-keyruo` 或本地目录路径。

## 登录与开启自动签到

1. 在 Magpie 的供应商列表点击 **KEY RUO (keyruo.com)** 登录（或终端执行 `magpie plugin login keyruo`），选择 **浏览器登录 KEY RUO (keyruo.com)**，并将「每日自动签到」保持为 **开启（推荐）**。
2. 在弹出的浏览器窗口完成 LinuxDo 或邮箱登录，插件会自动提取 `auth_token` / `refresh_token`、同步 `keyruo.com/keys` 中的 API Key 并自动关闭登录窗口。
3. 打开 Magpie **设置（Settings） → 用量（Usage） → 插件（Plugins）**，将 **KEY RUO (keyruo.com)** 的每日自动签到总开关打开（可自定义每天自动签到的时间）。
4. 之后可在 **用量（Usage）** 页面随时查看实时余额与签到状态，或点击卡片上的 **立即签到** / **暂停自动签到**。

## 可选环境变量

- `MAGPIE_BROWSER_PATH`：指定 Chrome / Edge / Brave / Arc / Helium / Chromium 可执行文件路径。
- `MAGPIE_KEYRUO_PROFILE_DIR`：自定义持久化浏览器 Profile 目录（默认 `~/.config/magpie/keyruo-browser-profile`）。

## 开发与测试

```bash
npm test
```

## 开源协议

MIT
