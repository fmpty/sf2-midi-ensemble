/**
 * 本机 Android 编译环境根目录：项目下 .tools/（不入 Git）
 */
const path = require('node:path');
const fs = require('node:fs');

const ROOT = path.join(__dirname, '..');
const TOOLS = path.join(ROOT, '.tools');
const SDK_DIR = path.join(TOOLS, 'android-sdk');
const GRADLE_USER_HOME = path.join(TOOLS, 'gradle-user-home');
const JDK_DIR = path.join(TOOLS, 'jdk21');

function hasPlatformTools(sdkRoot) {
    if (!sdkRoot || !fs.existsSync(sdkRoot)) return false;
    return fs.existsSync(path.join(sdkRoot, 'platform-tools', 'adb.exe'))
        || fs.existsSync(path.join(sdkRoot, 'platform-tools', 'adb'));
}

/** 本机 Android Studio 默认路径或已配置的 ANDROID_HOME */
function discoverSystemAndroidSdk() {
    const candidates = [
        process.env.ANDROID_HOME,
        process.env.ANDROID_SDK_ROOT,
        path.join(process.env.LOCALAPPDATA || '', 'Android', 'Sdk'),
        path.join(process.env.USERPROFILE || '', 'AppData', 'Local', 'Android', 'Sdk'),
    ].filter(Boolean);
    const seen = new Set();
    for (const root of candidates) {
        const norm = path.resolve(root);
        if (seen.has(norm)) continue;
        seen.add(norm);
        if (hasPlatformTools(norm)) return norm;
    }
    return null;
}

/** 优先本机 SDK；仅在没有装 Studio/命令行 SDK 时才用 .tools/android-sdk */
function resolveAndroidSdk() {
    const system = discoverSystemAndroidSdk();
    if (system) return system;
    return SDK_DIR;
}

module.exports = {
    ROOT,
    TOOLS,
    SDK_DIR,
    GRADLE_USER_HOME,
    JDK_DIR,
    resolveAndroidSdk,
    discoverSystemAndroidSdk,
    hasPlatformTools,
};