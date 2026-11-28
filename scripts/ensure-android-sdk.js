/**
 * 将 Android SDK / 平台 / Build-Tools / NDK 准备到 .tools/android-sdk（可完全在项目目录内编译）。
 * 依赖：JDK 21 已由 build-android.js 准备好（JAVA_HOME）。
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { ROOT, TOOLS, SDK_DIR } = require('./android-env');
const { downloadToFile } = require('./net-download');

const CMDLINE_URLS = [
    'https://mirrors.cloud.tencent.com/AndroidSDK/commandlinetools-win-11076708_latest.zip',
    'https://mirrors.tuna.tsinghua.edu.cn/android/repository/commandlinetools-win-11076708_latest.zip',
    'https://dl.google.com/android/repository/commandlinetools-win-11076708_latest.zip',
];

const SDK_PACKAGES = [
    'platform-tools',
    'platforms;android-36',
    'build-tools;36.0.0',
    'build-tools;35.0.0',
    'ndk;28.0.13004108',
    'cmake;3.18.1',
    'cmake;3.22.1',
];

function run(cmd, args, opts = {}) {
    const r = spawnSync(cmd, args, { stdio: 'inherit', shell: true, cwd: ROOT, ...opts });
    return r.status === 0;
}

function findJavaHome() {
    const fromEnv = process.env.JAVA_HOME;
    if (fromEnv && fs.existsSync(path.join(fromEnv, 'bin', 'java.exe'))) return fromEnv;
    const jdkTools = path.join(TOOLS, 'jdk21');
    const java = path.join(jdkTools, 'bin', 'java.exe');
    if (fs.existsSync(java)) return jdkTools;
    const stack = [jdkTools];
    while (stack.length) {
        const cur = stack.pop();
        for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
            if (ent.isDirectory()) stack.push(path.join(cur, ent.name));
        }
        const j = path.join(cur, 'bin', 'java.exe');
        if (fs.existsSync(j)) return path.dirname(path.dirname(j));
    }
    return fromEnv || '';
}

function sdkManagerBin() {
    const latest = path.join(SDK_DIR, 'cmdline-tools', 'latest', 'bin', 'sdkmanager.bat');
    if (fs.existsSync(latest)) return latest;
    const legacy = path.join(SDK_DIR, 'tools', 'bin', 'sdkmanager.bat');
    if (fs.existsSync(legacy)) return legacy;
    return null;
}

function hasPlatform36() {
    return fs.existsSync(path.join(SDK_DIR, 'platforms', 'android-36', 'android.jar'));
}

function hasBuildTools() {
    const bt = path.join(SDK_DIR, 'build-tools');
    if (!fs.existsSync(bt)) return false;
    return fs.readdirSync(bt).some((v) => fs.existsSync(path.join(bt, v, 'aapt2.exe')));
}

function hasNdk28() {
    return fs.existsSync(path.join(SDK_DIR, 'ndk', '28.0.13004108', 'source.properties'));
}

function isSdkReady() {
    return (
        fs.existsSync(path.join(SDK_DIR, 'platform-tools', 'adb.exe')) &&
        hasPlatform36() &&
        hasBuildTools() &&
        hasNdk28() &&
        sdkManagerBin()
    );
}

async function ensureCmdlineTools() {
    if (sdkManagerBin()) return true;
    fs.mkdirSync(SDK_DIR, { recursive: true });
    console.log('未找到 sdkmanager，正在下载 Android commandlinetools…');
    const zip = path.join(TOOLS, 'commandlinetools-win.zip');
    fs.mkdirSync(TOOLS, { recursive: true });
    let got = false;
    for (const url of CMDLINE_URLS) {
        console.log(`  尝试：${url}`);
        if (await downloadToFile(url, zip, { timeoutMs: 5 * 60 * 1000, minBytes: 5 * 1024 * 1024 })) {
            got = true;
            break;
        }
    }
    if (!got) {
        console.error('commandlinetools 下载失败，请检查网络/代理或手动解压到 .tools/android-sdk/cmdline-tools/latest/');
        return false;
    }
    const stage = path.join(TOOLS, 'cmdline-tools-stage');
    fs.rmSync(stage, { recursive: true, force: true });
    if (!run('powershell', [
        '-NoProfile', '-Command',
        `Expand-Archive -Path "${zip}" -DestinationPath "${stage}" -Force`,
    ])) {
        return false;
    }
    fs.unlinkSync(zip);
    const dest = path.join(SDK_DIR, 'cmdline-tools', 'latest');
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const inner = path.join(stage, 'cmdline-tools');
    const src = fs.existsSync(inner) ? inner : stage;
    fs.rmSync(dest, { recursive: true, force: true });
    fs.mkdirSync(dest, { recursive: true });
    for (const name of fs.readdirSync(src)) {
        fs.cpSync(path.join(src, name), path.join(dest, name), { recursive: true });
    }
    fs.rmSync(stage, { recursive: true, force: true });
    console.log(`commandlinetools -> ${path.relative(ROOT, dest)}`);
    return !!sdkManagerBin();
}

function acceptLicenses(javaHome, sdkmanager) {
    console.log('接受 Android SDK 许可协议…');
    const licenses = path.join(SDK_DIR, 'licenses');
    fs.mkdirSync(licenses, { recursive: true });
    const marker = path.join(licenses, 'android-sdk-license');
    if (!fs.existsSync(marker)) {
        fs.writeFileSync(marker, '\n24333f8a63b6825ea9c5514f83c2829b004d1fee\n');
    }
    const yes = spawnSync(
        'cmd.exe',
        ['/c', `echo y| "${sdkmanager}" --sdk_root="${SDK_DIR}" --licenses`],
        {
            stdio: 'inherit',
            env: { ...process.env, JAVA_HOME: javaHome, ANDROID_HOME: SDK_DIR, ANDROID_SDK_ROOT: SDK_DIR },
        },
    );
    return yes.status === 0 || fs.existsSync(marker);
}

function installPackages(javaHome, sdkmanager) {
    console.log('sdkmanager 安装平台与 NDK（首次约 1–3 GB，请耐心等待）…');
    const env = {
        ...process.env,
        JAVA_HOME: javaHome,
        ANDROID_HOME: SDK_DIR,
        ANDROID_SDK_ROOT: SDK_DIR,
    };
    const r = spawnSync(
        `"${sdkmanager}"`,
        [`--sdk_root=${SDK_DIR}`, '--install', ...SDK_PACKAGES],
        { stdio: 'inherit', shell: true, env },
    );
    return r.status === 0;
}

async function main() {
    const javaHome = findJavaHome();
    if (!javaHome) {
        console.error('[ensure-android-sdk] 需要 JDK 21（.tools/jdk21 或 JAVA_HOME）');
        process.exit(1);
    }
    if (process.env.ANDROID_HOME && process.env.ANDROID_HOME !== SDK_DIR) {
        console.log(`[ensure-android-sdk] 使用环境变量 ANDROID_HOME=${process.env.ANDROID_HOME}`);
        return;
    }
    fs.mkdirSync(SDK_DIR, { recursive: true });
    if (isSdkReady()) {
        console.log(`[ensure-android-sdk] 已就绪：${SDK_DIR}`);
        return;
    }
    if (!(await ensureCmdlineTools())) process.exit(1);
    const sdkmanager = sdkManagerBin();
    if (!acceptLicenses(javaHome, sdkmanager)) {
        console.warn('[ensure-android-sdk] 许可确认可能未完成，继续尝试 install…');
    }
    if (!installPackages(javaHome, sdkmanager)) {
        console.error('[ensure-android-sdk] sdkmanager 安装失败');
        process.exit(1);
    }
    if (!isSdkReady()) {
        console.error('[ensure-android-sdk] 安装后仍不完整，请查看上方 sdkmanager 输出');
        process.exit(1);
    }
    console.log(`[ensure-android-sdk] 完成：${SDK_DIR}`);
}

main().catch((e) => {
    console.error(e.message || e);
    process.exit(1);
});