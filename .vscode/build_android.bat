@echo off
chcp 65001 >nul 2>&1
cd /d "%~dp0.."
set "JAVA_TOOL_OPTIONS=-Dfile.encoding=UTF-8 -Duser.language=en -Duser.country=US"

echo.
echo 【F6 编译 Android】打包 + 装平板 + 跟日志（Ctrl+C 停）
echo.

if exist "%~dp0build_android.local.bat" (
    echo 执行本机钩子 build_android.local.bat ...
    call "%~dp0build_android.local.bat"
)

REM 避免 Gradle FileLockContentionHandler 端口占用（BindException）
set "JAVA_HOME="
for /d %%J in ("%~dp0..\.tools\jdk21\jdk-*") do set "JAVA_HOME=%%~fJ"
if defined JAVA_HOME (
    pushd "%~dp0..\android"
    call gradlew.bat --stop >nul 2>&1
    popd
    REM 残留 Gradle java 进程会导致 BindException，仅结束 commandLine 含 gradle 的 java.exe
    powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \"Name='java.exe'\" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -match 'gradle' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }" >nul 2>&1
)

call npm run mobile:android
if errorlevel 1 (
    echo.
    echo 编译失败，请看上面的报错。
    exit /b 1
)

echo.
echo 编译成功，开始安装...
call "%~dp0adb_install.bat"
exit /b %ERRORLEVEL%
