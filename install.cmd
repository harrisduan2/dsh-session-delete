@echo off
rem ============================================================================
rem  dsh-session-delete 安装入口（Windows 双击运行）
rem
rem  双击本文件即可安装；也可以在 cmd 里带参数：
rem      install.cmd -DryRun
rem      install.cmd -Profile desktop
rem      install.cmd -Uninstall
rem
rem  真正的逻辑在 install.ps1。这里只负责绕过 PowerShell 的默认执行策略
rem  （Windows 默认禁止运行未签名的 .ps1，用户不该为了装插件去改系统设置）。
rem ============================================================================
setlocal
chcp 65001 >nul 2>&1

set "SCRIPT=%~dp0install.ps1"
if not exist "%SCRIPT%" (
    echo [错误] 找不到 install.ps1，请确认它和本文件在同一个目录。
    pause
    exit /b 1
)

where powershell >nul 2>&1
if errorlevel 1 (
    echo [错误] 找不到 PowerShell。本脚本需要 Windows 7 及以上自带的 PowerShell。
    pause
    exit /b 1
)

powershell -NoProfile -ExecutionPolicy Bypass -File "%SCRIPT%" %*
set "STATUS=%ERRORLEVEL%"

if not "%STATUS%"=="0" (
    echo.
    echo [失败] 退出码 %STATUS%。上面有具体原因。
)

rem 双击运行时窗口会在结束时立刻消失，让用户有机会看清结果。
rem 判断方式：没带参数就是双击（双击不可能带参数）。这里刻意不用
rem `echo %CMDCMDLINE% | find /i "%~nx0"`——路径里只要有 & 或引号，
rem echo 就会把命令行拆开执行，反而在不该出错的地方报错。
if "%~1"=="" pause
exit /b %STATUS%
