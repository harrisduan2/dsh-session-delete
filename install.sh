#!/usr/bin/env bash
# =============================================================================
# dsh-session-delete 安装脚本（macOS / Linux / Windows Git Bash）
#
# Windows 用户建议直接双击 install.cmd（走 PowerShell 版 install.ps1），
# 不必先装 Git Bash。
#
#   bash install.sh [--restart] [--dry-run] [--uninstall] [--profile <名字>]
#
#   --restart    装完后尝试重启 `dsh web`（会断开当前页面，对话记录不受影响）
#   --dry-run    只打印将要执行的操作
#   --uninstall  从 profile 里摘掉本插件
#   --profile    指定 profile（web / desktop），缺省自动判断
#
# 做的事：
#   1. 用 DSH 官方命令把本目录作为依赖装进 profile：
#        dsh plugin --profile <web|desktop> add <本目录>
#      官方 CLI 的 bundle 协调会读本包的 dsh.bundle.patch（cordis.patch.yml），
#      自动把它追加进 profile 的 dsh.profile.bundles —— 无需手写挂载行。
#   2. 提示重启（Host 半侧与浏览器启动图都在启动时组合，必须重启才生效）。
#
# 本脚本不修改 DSH 源码，不触碰 ~/.dsh/sessions（对话记录）。
# =============================================================================
set -euo pipefail

PKG_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PKG_NAME="$(node -e "process.stdout.write(require('${PKG_DIR}/package.json').name)")"
DSH_HOME="${DSH_HOME:-${HOME:-${USERPROFILE:-}}/.dsh}"
PROFILE="${DSH_PROFILE:-}"

# 用哪个 profile：桌面端叫 desktop，浏览器端叫 web。
# 过去这里写死 web，桌面版用户跑完脚本会「装成功了但侧边栏什么都没有」——
# 因为装进了另一个 profile。现在按 --profile > $DSH_PROFILE > 唯一的候选 自动判断。
if [ -z "$PROFILE" ]; then
  AVAILABLE=()
  for candidate in "$DSH_HOME"/profiles/*/; do
    [ -f "${candidate}package.json" ] || continue
    AVAILABLE+=("$(basename "$candidate")")
  done
  if [ "${#AVAILABLE[@]}" -eq 1 ]; then
    PROFILE="${AVAILABLE[0]}"
  elif [ "${#AVAILABLE[@]}" -gt 1 ]; then
    # 两个都在时优先挑「已经装了这个插件」的那个：重复点一次脚本应该更新
    # 原来那份，而不是在旁边再装一份，否则用户会在两个 profile 里各看到一个
    # 侧边栏图标，删掉一处又冒出另一处。
    for candidate in "${AVAILABLE[@]}"; do
      if node -e "const m=require('${DSH_HOME}/profiles/${candidate}/package.json');process.exit(m.dependencies && m.dependencies['${PKG_NAME}'] ? 0 : 1)" 2>/dev/null; then
        PROFILE="$candidate"
        break
      fi
    done
    if [ -z "$PROFILE" ]; then
      PROFILE=web
      echo "!! 发现多个 profile：${AVAILABLE[*]}"
      echo "   默认选用 web（桌面版也会加载它）。要装到别处请加 --profile <名字>。"
    fi
  else
    PROFILE=web
  fi
fi

PROFILE_DIR="$DSH_HOME/profiles/$PROFILE"
PROFILE_MANIFEST="$PROFILE_DIR/package.json"

RESTART=0
DRY_RUN=0
UNINSTALL=0

# 用 while + shift 而不是 for：for 已经拿走了整份参数列表，
# 循环体里再 shift 不会影响 for 自己的迭代，于是 `--profile desktop`
# 里的 desktop 会在下一轮被当成「不认识的参数」——所有按文档用
# --profile 的人都会撞上。
while [ "$#" -gt 0 ]; do
  case "$1" in
    -h|--help)
      sed -n '2,20p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    --restart) RESTART=1 ;;
    --dry-run) DRY_RUN=1 ;;
    --uninstall) UNINSTALL=1 ;;
    --profile)
      [ -n "${2:-}" ] || { echo "!! --profile 需要一个名字（如 web / desktop）" >&2; exit 2; }
      PROFILE="$2"
      PROFILE_DIR="$DSH_HOME/profiles/$PROFILE"
      PROFILE_MANIFEST="$PROFILE_DIR/package.json"
      shift
      ;;
    *) echo "!! 不认识的参数：$1（用 --help 看用法）" >&2; exit 2 ;;
  esac
  shift
done

# ---------- 让 npx / node / pnpm 可用 ----------
if ! command -v node >/dev/null 2>&1; then
  export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"
  set +u
  # shellcheck disable=SC1091
  [ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh" >/dev/null 2>&1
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
if ! command -v node >/dev/null 2>&1; then
  echo "!! 找不到 node，无法继续。" >&2
  exit 1
fi

# ---------- 找一个能用的 dsh 命令 ----------
# 优先 PATH 上的 dsh；否则用 npx 缓存里已装好的那份（离线、无需下载）。
DSH_CMD=()
if command -v dsh >/dev/null 2>&1; then
  DSH_CMD=(dsh)
else
  CACHED_BIN=""
  for candidate in "$HOME"/.npm/_npx/*/node_modules/@deepseek-ai/dsh/lib/bin.js; do
    if [ -f "$candidate" ]; then
      CACHED_BIN="$candidate"
      break
    fi
  done
  if [ -n "$CACHED_BIN" ]; then
    DSH_CMD=(node "$CACHED_BIN")
  elif command -v npx >/dev/null 2>&1; then
    DSH_CMD=(npx -y --package @deepseek-ai/dsh dsh)
  else
    echo "!! 找不到 dsh，也找不到 npx。请先安装 @deepseek-ai/dsh。" >&2
    exit 1
  fi
fi

echo "==================================================="
echo "   dsh-session-delete  $([ "$UNINSTALL" = 1 ] && echo 卸载 || echo 安装)"
echo "==================================================="
echo "  插件目录 : $PKG_DIR"
echo "  DSH_HOME : $DSH_HOME"
echo "  profile  : $PROFILE_DIR"
echo "  dsh 命令 : ${DSH_CMD[*]}"
echo

if [ ! -f "$PROFILE_MANIFEST" ]; then
  echo "!! 没找到 $PROFILE_MANIFEST"
  echo "   说明这台机器还没跑过 dsh web。先启动一次 DSH，再来装插件。"
  exit 1
fi

ACTION=(add "$PKG_DIR")
[ "$UNINSTALL" = 1 ] && ACTION=(remove "$PKG_NAME")

if [ "$DRY_RUN" = 1 ]; then
  echo "==> [dry-run] 将要执行："
  echo "    ${DSH_CMD[*]} plugin --profile $PROFILE ${ACTION[*]}"
  echo "    然后把 profile 的 dsh.profile.bundles 里的 $PKG_NAME 交给 CLI 协调（add 时自动追加）。"
  exit 0
fi

# ---------- 备份 profile 清单 ----------
STAMP="$(date +%Y%m%d-%H%M%S)"
cp -p "$PROFILE_MANIFEST" "$PROFILE_MANIFEST.bak-$STAMP"
echo "==> 已备份 profile 清单：$PROFILE_MANIFEST.bak-$STAMP"
echo

# ---------- 交给官方 CLI ----------
echo "==> 执行：${DSH_CMD[*]} plugin --profile $PROFILE ${ACTION[*]}"
echo
set +e
# 必须用 $PROFILE：上面所有判断（--profile、$DSH_PROFILE、唯一候选）
# 都是为了算出它。这里写死 web 会让桌面版用户装进另一个 profile，
# 然后校验环节再报「没装上」——最糟糕的那种失败：既报错了，也确实装错了地方。
"${DSH_CMD[@]}" plugin --profile "$PROFILE" "${ACTION[@]}"
STATUS=$?
set -e
echo

if [ "$STATUS" != "0" ]; then
  echo "!! 命令退出码 $STATUS。"
  echo "   若是 pnpm 权限/构建拦截，按提示处理后重跑本脚本即可（幂等）。"
  echo "   也可以手动回滚：cp -p '$PROFILE_MANIFEST.bak-$STAMP' '$PROFILE_MANIFEST'"
  exit "$STATUS"
fi

# ---------- 校验 ----------
BUNDLES="$(node -e "
  const m = require('${PROFILE_MANIFEST}');
  const deps = Object.keys(m.dependencies ?? {});
  const bundles = m.dsh?.profile?.bundles ?? [];
  console.log(JSON.stringify({ hasDep: deps.includes('${PKG_NAME}'), dep: m.dependencies?.['${PKG_NAME}'] ?? null, hasBundle: bundles.includes('${PKG_NAME}') }));
")"
echo "==> profile 校验：$BUNDLES"
node -e "
  const info = ${BUNDLES};
  const want = $([ "$UNINSTALL" = 1 ] && echo false || echo true);
  if (info.hasDep !== want) { console.error('!! dependencies 里' + (want ? '没有' : '仍存在') + ' ${PKG_NAME}'); process.exit(3) }
  if (info.hasBundle !== want) { console.error('!! dsh.profile.bundles 里' + (want ? '没有' : '仍存在') + ' ${PKG_NAME}' + (want ? '（bundle 协调没生效，可重跑一次）' : '')); process.exit(3) }
"
echo

if [ "$UNINSTALL" = 1 ]; then
  echo "==> 已卸载。重启 dsh web 后侧边栏的删除入口消失。"
  echo "    （回收站目录 $DSH_HOME/session-trash 需要的话可以自行删除）"
  exit 0
fi

echo "==================================================="
echo "  装好了，最后一步：重启 dsh web"
echo "==================================================="
echo "  Host 半侧的路由与浏览器启动图都在启动时组合，不重启不会生效。"
echo "  重启会断开当前页面，但 ~/.dsh/sessions 里的对话记录不受影响。"
echo

if [ "$RESTART" = 1 ]; then
  # Git Bash / MSYS 上没有 lsof，也没有 ps -o command。这种情况下宁可不重启，
  # 也不要在 set -e 下莫名其妙地失败——用户要的本来只是「装好」。
  if ! command -v lsof >/dev/null 2>&1 || ! ps -p $$ -o command= >/dev/null 2>&1; then
    echo "==> --restart：这个环境没有 lsof/ps，无法自动停进程。"
    echo "    Windows 上请改用 install.cmd -Restart，或手动关掉 DSH 窗口再重开。"
    echo ""
    RESTART=0
  else
    echo "==> --restart：停止占用 3080 的 dsh 进程并重新启动"
    KILLED=0
    for pid in $(lsof -ti tcp:3080 -sTCP:LISTEN 2>/dev/null || true); do
      cmd="$(ps -p "$pid" -o command= 2>/dev/null || true)"
      case "$cmd" in
        *dsh*) echo "    停止 PID $pid: $cmd"; kill "$pid" 2>/dev/null && KILLED=1 ;;
        "") echo "    无法读取 PID $pid 的命令行，已跳过（请手动关闭）" ;;
        *) echo "    端口 3080 被其它程序占用（PID $pid），已跳过：$cmd" ;;
      esac
    done
    if [ "$KILLED" = 1 ]; then
      sleep 3
      for pid in $(lsof -ti tcp:3080 -sTCP:LISTEN 2>/dev/null || true); do
        cmd="$(ps -p "$pid" -o command= 2>/dev/null || true)"
        case "$cmd" in *dsh*) kill -9 "$pid" 2>/dev/null || true ;; esac
      done
      echo "    已停止"
    else
      echo "    没有发现正在运行的 dsh web"
    fi
    echo
    echo "==> 重新启动（保持前台运行；Ctrl-C 可停）"
    exec "${DSH_CMD[@]}" web
  fi
fi

echo "  重启方式（任选其一）："
echo "    1) 到跑 dsh web 的终端按 Ctrl-C，再执行：npx @deepseek-ai/dsh web"
echo "    2) 双击你原有的「restart-dsh-双击运行.command」"
echo "    3) 重跑本脚本：bash install.sh --restart"
