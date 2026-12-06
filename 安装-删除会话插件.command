#!/bin/zsh
#
#  dsh-session-delete 安装（在访达里双击本文件即可）
#
#  装什么：给 DSH 左侧会话列表加一个「删除会话」（移入回收站 / 彻底删除 / 撤销）。
#  怎么装：调用同目录的 install.sh，用官方命令 dsh plugin --profile web add 装进 web profile。
#  不会做什么：不删你的对话记录（~/.dsh/sessions 一行都不碰），不改 DSH 源码。
#
set -uo pipefail

cd "$(dirname "$0")" || exit 1
PKG_DIR="$(pwd)"

echo "==================================================="
echo "   DeepSeek Harness   删除会话插件  安装"
echo "==================================================="
echo

# ---------- 让 node / npx / pnpm 可用（双击启动的 shell 常常没有 nvm） ----------
export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"
if [ -s "$NVM_DIR/nvm.sh" ]; then
  set +u
  . "$NVM_DIR/nvm.sh" >/dev/null 2>&1
  set -u
fi
if ! command -v node >/dev/null 2>&1; then
  for bindir in "$HOME"/.nvm/versions/node/*/bin; do
    if [ -x "$bindir/node" ]; then
      export PATH="$bindir:$PATH"
      break
    fi
  done
fi
for bindir in /opt/homebrew/bin /usr/local/bin; do
  [ -d "$bindir" ] && export PATH="$PATH:$bindir"
done

if ! command -v node >/dev/null 2>&1; then
  echo "!! 找不到 node。请先装 Node.js，或改用终端运行 install.sh。"
  echo
  echo "按回车键关闭本窗口..."
  read -r _
  exit 1
fi

# ---------- 提醒：这一步不是重启 ----------
echo "提示：本步骤只安装插件，不改动正在运行的 DSH。"
echo "      装完后需要重启 dsh web 才会看到「删除会话」。"
echo "      重启会断开当前页面，但对话记录不受影响。"
echo

bash "$PKG_DIR/install.sh" "$@"
STATUS=$?

echo
if [ "$STATUS" = "0" ]; then
  echo "---------------------------------------------------"
  echo " 安装完成。现在重启 DSH 即可看到「删除会话」。"
  echo
  echo " 重启：到跑 dsh web 的终端按 Ctrl-C，再执行"
  echo "       npx @deepseek-ai/dsh web"
  echo " 或者双击你原有的「restart-dsh-双击运行.command」"
  echo "---------------------------------------------------"
else
  echo "---------------------------------------------------"
  echo " 安装没有成功（退出码 $STATUS）。"
  echo " 把上面的输出发给 AI，或手动执行："
  echo "   bash \"$PKG_DIR/install.sh\""
  echo "---------------------------------------------------"
fi
echo
echo "按回车键关闭本窗口..."
read -r _
