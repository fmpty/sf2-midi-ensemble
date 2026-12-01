/**
 * 选用带完整 NDK 的 Android SDK 根目录。
 * 本机 %LOCALAPPDATA%\Android\Sdk 常无 NDK，项目 .tools\android-sdk 可能有。
 */
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const PREFERRED_NDK = ['28.0.13004108', '27.2.12479018', '26.3.11579264', '25.2.9519653'];

function isValidNdkDir(dir) {
    return fs.existsSync(path.join(dir, 'source.properties'));
}

function pickNdkInSdk(sdk) {
    const ndkRoot = path.join(sdk, 'ndk');
    if (!fs.existsSync(ndkRoot)) return null;
    const installed = fs
        .readdirSync(ndkRoot, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name);
    for (const want of PREFERRED_NDK) {
        if (installed.includes(want) && isValidNdkDir(path.join(ndkRoot, want))) return want;
    }
    const valid = installed.filter((v) => isValidNdkDir(path.join(ndkRoot, v)));
    valid.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    return valid[0] || null;
}

function sdkCandidates() {
    const out = [];
    const push = (p) => {
        if (!p) return;
        const norm = path.resolve(p);
        if (!out.some((x) => x.toLowerCase() === norm.toLowerCase())) out.push(norm);
    };
    push(process.env.ANDROID_HOME);
    push(process.env.ANDROID_SDK_ROOT);
    push(path.join(process.env.LOCALAPPDATA || '', 'Android', 'Sdk'));
    push(path.join(ROOT, '.tools', 'android-sdk'));
    return out;
}

function resolveAndroidSdkRoot({ log = true } = {}) {
    const localSdk = path.join(process.env.LOCALAPPDATA || '', 'Android', 'Sdk');
    let firstExisting = null;
    let withNdk = null;
    for (const sdk of sdkCandidates()) {
        if (!fs.existsSync(sdk)) continue;
        if (!firstExisting) firstExisting = sdk;
        if (pickNdkInSdk(sdk) && !withNdk) withNdk = sdk;
    }
    const pick = withNdk || firstExisting || localSdk;
    if (log && withNdk && fs.existsSync(localSdk) && !pickNdkInSdk(localSdk) && withNdk !== path.resolve(localSdk)) {
        console.log(`[android-sdk] 本机 SDK 未装 NDK，使用 ${withNdk}`);
    } else if (log && fs.existsSync(pick)) {
        console.log(`[android-sdk] sdk.dir → ${pick}`);
    }
    return pick;
}

module.exports = { resolveAndroidSdkRoot, pickNdkInSdk, sdkCandidates };