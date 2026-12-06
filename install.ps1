# =============================================================================
# dsh-session-delete 安装脚本（Windows / PowerShell）
#
#   powershell -ExecutionPolicy Bypass -File install.ps1 [-Profile <名字>]
#                                                        [-Uninstall] [-DryRun] [-Restart]
#
#   -Profile    web / desktop；缺省自动判断（优先挑已经装过本插件的那个）
#   -Uninstall  从 profile 里摘掉本插件
#   -DryRun     只打印将要执行的操作
#   -Restart    装完后尝试重启 dsh web（会断开当前页面，对话记录不受影响）
#
# 做的事和 install.sh 一样：用官方命令把本目录作为依赖装进 profile，
# 由 CLI 的 bundle 协调读本包的 dsh.bundle.patch 并追加挂载行。
#
# 本脚本不修改 DSH 源码，不触碰 $env:USERPROFILE\.dsh\sessions（对话记录）。
# =============================================================================
[CmdletBinding()]
param(
    # 别名保持文档里写的 -Profile 可用（$Profile 本身是 PowerShell 的自动变量，
    # 拿来当参数名会被脚本作用域里的自动变量顶掉，所以内部改用 $ProfileName）。
    [Alias("Profile")]
    [string]$ProfileName = "",
    [switch]$Uninstall,
    [switch]$DryRun,
    [switch]$Restart
)

$ErrorActionPreference = "Stop"

# 老版本 PowerShell 的控制台默认不是 UTF-8，中文提示会变成乱码。
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }

$PkgDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$PkgJson = Join-Path $PkgDir "package.json"
if (-not (Test-Path $PkgJson)) {
    Write-Host "!! 找不到 $PkgJson" -ForegroundColor Red
    exit 1
}
$PkgName = (Get-Content $PkgJson -Raw | ConvertFrom-Json).name

$DshHome = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $env:USERPROFILE ".dsh" }
$ProfilesRoot = Join-Path $DshHome "profiles"

# ---------- 找一个能用的 node ----------
$Node = Get-Command node -ErrorAction SilentlyContinue
if (-not $Node) {
    Write-Host "!! 找不到 node。请先安装 Node.js（https://nodejs.org/），" -ForegroundColor Red
    Write-Host "   或者直接从 DeepSeek Harness 桌面版里运行本脚本。" -ForegroundColor Red
    exit 1
}

# ---------- 决定装进哪个 profile ----------
function Get-AvailableProfiles {
    if (-not (Test-Path $ProfilesRoot)) { return @() }
    Get-ChildItem -Path $ProfilesRoot -Directory |
        Where-Object { Test-Path (Join-Path $_.FullName "package.json") } |
        ForEach-Object { $_.Name }
}

function Test-ProfileHasPlugin([string]$Name) {
    $manifest = Join-Path (Join-Path $ProfilesRoot $Name) "package.json"
    if (-not (Test-Path $manifest)) { return $false }
    try {
        $parsed = Get-Content $manifest -Raw | ConvertFrom-Json
        return $null -ne $parsed.dependencies.$PkgName
    } catch {
        return $false
    }
}

if (-not $ProfileName) {
    $ProfileName = $env:DSH_PROFILE
}

if (-not $ProfileName) {
    $available = @(Get-AvailableProfiles)
    if ($available.Count -eq 1) {
        $ProfileName = $available[0]
    } elseif ($available.Count -gt 1) {
        # 已经装过的那个优先：重复点脚本应该是更新原来那份，
        # 而不是在旁边再装一份，否则用户会在两个 profile 里各看到一个图标。
        foreach ($candidate in $available) {
            if (Test-ProfileHasPlugin $candidate) { $ProfileName = $candidate; break }
        }
        if (-not $ProfileName) {
            $ProfileName = "web"
            Write-Host "!! 发现多个 profile：$($available -join ', ')" -ForegroundColor Yellow
            Write-Host "   默认选用 web（桌面版也会加载它）。要装到别处请加 -Profile <名字>。" -ForegroundColor Yellow
        }
    } else {
        $ProfileName = "web"
    }
}

$ProfileDir = Join-Path $ProfilesRoot $ProfileName
$ProfileManifest = Join-Path $ProfileDir "package.json"

# ---------- 找一个能用的 dsh 命令 ----------
$DshArgs = $null
$DshLabel = ""

$dshOnPath = Get-Command dsh -ErrorAction SilentlyContinue
if ($dshOnPath) {
    $DshArgs = @("dsh")
    $DshLabel = "dsh"
} else {
    # npx 缓存里已经装好的那份，离线可用，不必联网下载。
    $npxRoots = @(
        (Join-Path $env:LOCALAPPDATA "npm-cache\_npx"),
        (Join-Path $env:APPDATA "npm-cache\_npx"),
        (Join-Path $env:USERPROFILE ".npm\_npx")
    ) | Where-Object { $_ -and (Test-Path $_) }

    $cachedBin = $null
    foreach ($root in $npxRoots) {
        $hit = Get-ChildItem -Path $root -Directory -ErrorAction SilentlyContinue |
            ForEach-Object { Join-Path $_.FullName "node_modules\@deepseek-ai\dsh\lib\bin.js" } |
            Where-Object { Test-Path $_ } |
            Select-Object -First 1
        if ($hit) { $cachedBin = $hit; break }
    }

    if ($cachedBin) {
        $DshArgs = @($Node.Source, $cachedBin)
        $DshLabel = "$($Node.Source) $cachedBin"
    } elseif (Get-Command npx -ErrorAction SilentlyContinue) {
        $DshArgs = @("npx", "-y", "--package", "@deepseek-ai/dsh", "dsh")
        $DshLabel = "npx @deepseek-ai/dsh"
    } else {
        Write-Host "!! 找不到 dsh，也找不到 npx。请先安装 @deepseek-ai/dsh。" -ForegroundColor Red
        exit 1
    }
}

$action = if ($Uninstall) { @("remove", $PkgName) } else { @("add", $PkgDir) }
$verb = if ($Uninstall) { "卸载" } else { "安装" }

Write-Host "==================================================="
Write-Host "   $PkgName  $verb"
Write-Host "==================================================="
Write-Host "  插件目录 : $PkgDir"
Write-Host "  DSH_HOME : $DshHome"
Write-Host "  profile  : $ProfileDir"
Write-Host "  dsh 命令 : $DshLabel"
Write-Host ""

if (-not (Test-Path $ProfileManifest)) {
    Write-Host "!! 没找到 $ProfileManifest" -ForegroundColor Red
    Write-Host "   说明这台机器还没跑过 dsh（profile `"$ProfileName`" 不存在）。先启动一次 DSH，再来装插件。" -ForegroundColor Red
    exit 1
}

# 第一个元素是 exe，其余是它自己的前置参数（npx / cached bin.js 各不同）。
$cliArgs = @()
if ($DshArgs.Count -gt 1) { $cliArgs += $DshArgs[1..($DshArgs.Count - 1)] }
$cliArgs += @("plugin", "--profile", $ProfileName) + $action

if ($DryRun) {
    Write-Host "==> [dry-run] 将要执行："
    Write-Host "    $DshLabel $($cliArgs -join ' ')"
    Write-Host "    然后把 profile 的 dsh.profile.bundles 里的 $PkgName 交给 CLI 协调（add 时自动追加）。"
    exit 0
}

# ---------- 备份 profile 清单 ----------
$stamp = Get-Date -Format "yyyyMMdd-HHmmss"
$backup = "$ProfileManifest.bak-$stamp"
Copy-Item -Path $ProfileManifest -Destination $backup
Write-Host "==> 已备份 profile 清单：$backup"
Write-Host ""

# ---------- 交给官方 CLI ----------
Write-Host "==> 执行：$DshLabel $($cliArgs -join ' ')"
Write-Host ""

$LASTEXITCODE = 0
try {
    & $DshArgs[0] @cliArgs
} catch {
    Write-Host ""
    Write-Host "!! 启动命令失败：$($_.Exception.Message)" -ForegroundColor Red
    Write-Host "   手动回滚：Copy-Item '$backup' '$ProfileManifest' -Force" -ForegroundColor Red
    exit 1
}
$status = $LASTEXITCODE

if ($status -ne 0) {
    Write-Host ""
    Write-Host "!! 命令退出码 $status。" -ForegroundColor Red
    Write-Host "   若是 pnpm 权限/构建拦截，按提示处理后重跑本脚本即可（幂等）。" -ForegroundColor Red
    Write-Host "   Windows 上常见的还有：杀毒软件拦住了 node_modules 写入、路径过长（>260 字符）。" -ForegroundColor Red
    Write-Host "   手动回滚：Copy-Item '$backup' '$ProfileManifest' -Force" -ForegroundColor Red
    exit $status
}

# ---------- 校验 ----------
$parsed = Get-Content $ProfileManifest -Raw | ConvertFrom-Json
$hasDep = $null -ne $parsed.dependencies.$PkgName
$bundles = @()
if ($parsed.dsh -and $parsed.dsh.profile -and $parsed.dsh.profile.bundles) {
    $bundles = @($parsed.dsh.profile.bundles)
}
$hasBundle = $bundles -contains $PkgName
Write-Host "==> profile 校验：hasDep=$hasDep hasBundle=$hasBundle"

$want = -not $Uninstall
if ($hasDep -ne $want) {
    Write-Host "!! dependencies 里" -NoNewline -ForegroundColor Red
    Write-Host $(if ($want) { "没有" } else { "仍存在" }) -NoNewline -ForegroundColor Red
    Write-Host " $PkgName" -ForegroundColor Red
    exit 3
}
if ($hasBundle -ne $want) {
    Write-Host "!! dsh.profile.bundles 里" -NoNewline -ForegroundColor Red
    Write-Host $(if ($want) { "没有" } else { "仍存在" }) -NoNewline -ForegroundColor Red
    Write-Host " $PkgName" -NoNewline -ForegroundColor Red
    if ($want) { Write-Host "（bundle 协调没生效，可重跑一次）" -ForegroundColor Red } else { Write-Host "" }
    exit 3
}
Write-Host ""

if ($Uninstall) {
    Write-Host "==> 已卸载。重启 DSH 后侧边栏的删除入口消失。"
    Write-Host "    （回收站目录 $(Join-Path $DshHome 'session-trash') 需要的话可以自行删除）"
    exit 0
}

Write-Host "==================================================="
Write-Host "  装好了，最后一步：重启 DSH"
Write-Host "==================================================="
Write-Host "  Host 半侧的路由与浏览器启动图都在启动时组合，不重启不会生效。"
Write-Host "  重启会断开当前页面，但 $(Join-Path $DshHome 'sessions') 里的对话记录不受影响。"
Write-Host ""

if ($Restart) {
    Write-Host "==> -Restart：停止占用 3080 端口的 dsh 进程"
    $listening = @()
    try {
        $listening = Get-NetTCPConnection -LocalPort 3080 -State Listen -ErrorAction SilentlyContinue
    } catch {
        $listening = @()
    }
    $stopped = 0
    foreach ($conn in $listening) {
        $proc = Get-Process -Id $conn.OwningProcess -ErrorAction SilentlyContinue
        if ($proc -and $proc.ProcessName -match "node|DeepSeek|dsh") {
            Write-Host "    停止 PID $($proc.Id): $($proc.ProcessName)"
            Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue
            $stopped += 1
        } elseif ($proc) {
            Write-Host "    端口 3080 被其它程序占用（PID $($proc.Id): $($proc.ProcessName)），已跳过"
        }
    }
    if ($stopped -gt 0) {
        Start-Sleep -Seconds 3
        Write-Host "    已停止"
    } else {
        Write-Host "    没有发现正在运行的 dsh web"
    }
    Write-Host ""
    Write-Host "==> 重新启动（保持前台运行；Ctrl-C 可停）"
    $webArgs = @()
    if ($DshArgs.Count -gt 1) { $webArgs += $DshArgs[1..($DshArgs.Count - 1)] }
    $webArgs += @("web")
    & $DshArgs[0] @webArgs
    exit $LASTEXITCODE
}

Write-Host "  重启方式（任选其一）："
Write-Host "    1) 关掉 DeepSeek Harness 窗口后重新打开"
Write-Host "    2) 在跑 dsh web 的那个终端按 Ctrl-C，再执行：npx @deepseek-ai/dsh web"
Write-Host "    3) 重跑本脚本：powershell -ExecutionPolicy Bypass -File install.ps1 -Restart"
