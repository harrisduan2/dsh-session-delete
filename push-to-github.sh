#!/usr/bin/env bash
# =============================================================================
# 把本仓库推到 GitHub（一次性脚本，推完可删）
#
# 为什么需要你手动跑：本机没有任何 GitHub 凭据（无 ~/.ssh、无 gh CLI、
# 钥匙串里也没有 github.com 的记录），所以推送这一步只能由你来触发。
#
# 用法：
#   bash push-to-github.sh <你的GitHub用户名>
#
# 它会：
#   1. 把 package.json 里的仓库地址改成 <你的用户名>/dsh-session-delete
#   2. 重新生成索引（钉住新的代码 commit）
#   3. 配好 remote 并推送
#
# 推送时会问你要密码：GitHub 早已不接受账号密码，请粘贴 Personal Access
# Token（classic 勾 repo，或 fine-grained 勾该仓库的 Contents: Read and write）。
# =============================================================================
set -euo pipefail
cd "$(dirname "$0")"

OWNER="${1:-}"
if [ -z "$OWNER" ]; then
  echo "用法：bash push-to-github.sh <你的GitHub用户名>" >&2
  exit 2
fi
REPO="dsh-session-delete"
SLUG="$OWNER/$REPO"

echo "==> 把 package.json 和 README.md 里的占位符换成 $SLUG"
node - "$SLUG" <<'NODE'
const { readFileSync, writeFileSync } = require('node:fs')
const slug = process.argv[2]
const path = 'package.json'
const pkg = JSON.parse(readFileSync(path, 'utf8'))
pkg.repository = { type: 'git', url: `git+https://github.com/${slug}.git` }
pkg.homepage = `https://github.com/${slug}#readme`
pkg.bugs = { url: `https://github.com/${slug}/issues` }
writeFileSync(path, `${JSON.stringify(pkg, null, 2)}\n`)
console.log('   package.json ->', slug)

// README 里的索引地址也是占位符，一起换掉，否则文档教别人填一个不存在的地址。
const readme = 'README.md'
const text = readFileSync(readme, 'utf8')
if (text.includes('__GITHUB_USER__')) {
  writeFileSync(readme, text.split('__GITHUB_USER__').join(slug.split('/')[0]))
  console.log('   README.md    ->', slug.split('/')[0])
}
NODE

echo "==> 提交地址变更"
git add -A
git commit -qm "chore: 指向 $SLUG" || echo "   （没有实际变化，跳过）"

echo "==> 重新生成索引"
node tools/build-index.mjs
git add index.json
git commit -qm "chore: 生成索引" || true

echo "==> 配置 remote"
git remote remove origin 2>/dev/null || true
git remote add origin "https://github.com/$SLUG.git"

echo "==> 推送"
echo "    如果远端仓库还不存在，请先在 https://github.com/new 建一个空的公开仓库"
echo "    名字必须是 $REPO（不要勾 README / .gitignore / license）。"
git push -u origin main

echo
echo "✅ 完成。索引地址："
echo "   https://raw.githubusercontent.com/$SLUG/main/index.json"
