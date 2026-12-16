#!/usr/bin/env bash
set -euo pipefail

REPO_NAME="${1:-magpie-keyruo}"
DESC="Magpie & OpenCode provider plugin for KEY RUO (keyruo.com) with persistent browser login, multi-group API key discovery, balance tracking, manual check-in, and daily auto check-in."

cd "$(dirname "$0")"

echo "▶ 运行单元测试..."
npm test

if ! command -v gh >/dev/null 2>&1; then
  echo "❌ 未检测到 GitHub CLI (gh)。"
  echo "   macOS 可先运行：brew install gh && gh auth login"
  echo "   然后再执行：bash ./publish-github.sh ${REPO_NAME}"
  exit 1
fi

if ! gh auth status >/dev/null 2>&1; then
  echo "🔑 检测到未登录 GitHub CLI，正在启动浏览器授权..."
  gh auth login -p https -w
fi

GH_USER="$(gh api user -q .login)"

# 自动将 package.json 与 README.md 中的仓库地址对齐到当前 GitHub 用户名与仓库名
node - "${GH_USER}" "${REPO_NAME}" <<'EOF'
const fs = require("node:fs");
const [user, repo] = process.argv.slice(2);
const pkg = JSON.parse(fs.readFileSync("package.json", "utf8"));
pkg.repository = { type: "git", url: `https://github.com/${user}/${repo}.git` };
pkg.homepage = `https://github.com/${user}/${repo}#readme`;
pkg.bugs = { url: `https://github.com/${user}/${repo}/issues` };
fs.writeFileSync("package.json", JSON.stringify(pkg, null, 2) + "\n");

const readme = fs.readFileSync("README.md", "utf8")
  .replace(/yxr1995-maker\/magpie-keyruo/g, `${user}/${repo}`);
fs.writeFileSync("README.md", readme);
EOF

if [ ! -d .git ]; then
  git init -b main
fi

git add -A
if ! git diff --cached --quiet; then
  git commit -m "feat: KEY RUO (keyruo.com) Magpie plugin with browser login and auto check-in"
fi

if gh repo view "${GH_USER}/${REPO_NAME}" >/dev/null 2>&1; then
  echo "📦 远程仓库 ${GH_USER}/${REPO_NAME} 已存在，正在推送更新..."
  git remote remove origin 2>/dev/null || true
  git remote add origin "https://github.com/${GH_USER}/${REPO_NAME}.git"
  git branch -M main
  git push -u origin main
else
  echo "🚀 正在创建公开仓库 ${GH_USER}/${REPO_NAME} 并推送源码..."
  gh repo create "${REPO_NAME}" \
    --public \
    --description "${DESC}" \
    --source=. \
    --remote=origin \
    --push
fi

echo "🏷️  正在添加 magpie-plugin 等话题标签（自动收录至 Magpie Discover → Unofficial, on GitHub）..."
gh repo edit "${GH_USER}/${REPO_NAME}" \
  --add-topic magpie-plugin \
  --add-topic opencode-plugin \
  --add-topic keyruo \
  --add-topic sub2api >/dev/null 2>&1 || true

echo ""
echo "✅ 已成功开源至：https://github.com/${GH_USER}/${REPO_NAME}"
echo "🔗 Magpie 分享页：https://usemagpie.ai/p/github/${GH_USER}/${REPO_NAME}"
echo "📥 一键安装命令：magpie plugin add github:${GH_USER}/${REPO_NAME}"
