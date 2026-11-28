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

/** 优先 ANDROID_HOME；否则使用项目内 .tools/android-sdk */
function resolveAndroidSdk() {
    const override = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT;
    if (override && fs.existsSync(override)) return override;
    return SDK_DIR;
}

module.exports = { ROOT, TOOLS, SDK_DIR, GRADLE_USER_HOME, JDK_DIR, resolveAndroidSdk };