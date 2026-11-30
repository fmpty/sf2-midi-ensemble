/**
 * 构建 Android APK。
 * - JDK 21 → .tools/jdk21
 * - Android SDK：优先本机 %LOCALAPPDATA%\\Android\\Sdk；无则才下到 .tools/android-sdk
 * - Gradle 缓存 → .tools/gradle-user-home
 * - 使用镜像 init script 加速依赖下载
 * - 产出 android/app/build/outputs/apk/debug/sf2-midi-ensemble-<version>-debug.apk
 */
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const {
    SDK_DIR,
    GRADLE_USER_HOME,
    resolveAndroidSdk,
    discoverSystemAndroidSdk,
} = require('./android-env');
const { downloadToFile } = require('./net-download');

const ROOT = path.join(__dirname, '..');

function findDebugApk(androidDir) {
    const dir = path.join(androidDir, 'app', 'build', 'outputs', 'apk', 'debug');
    if (!fs.existsSync(dir)) return null;
    const apks = fs.readdirSync(dir).filter((f) => f.endsWith('.apk'));
    const named = apks.find((f) => f.startsWith('sf2-midi-ensemble-'));
    const pick = named || apks.sort().pop();
    return pick ? path.join(dir, pick) : null;
}
const TOOLS = path.join(ROOT, '.tools');
const JDK_DIR = path.join(TOOLS, 'jdk21');
const JDK_ZIP = path.join(TOOLS, 'jdk21.zip');
const JDK_MIN = 21; // Capacitor / AGP 需要 Java 21 工具链
// 优先国内镜像（Adoptium 官方源会重定向到 GitHub，国内网络常不可达）
const JDK_URLS = [
    'https://api.adoptium.net/v3/binary/latest/21/ga/windows/x64/jdk/hotspot/normal/eclipse',
    'https://github.com/adoptium/temurin21-binaries/releases/download/jdk-21.0.5%2B11/OpenJDK21U-jdk_x64_windows_hotspot_21.0.5_11.zip',
    'https://mirrors.tuna.tsinghua.edu.cn/Adoptium/21/jdk/x64/windows/OpenJDK21U-jdk_x64_windows_hotspot_21.0.13_9.zip',
    'https://mirrors.cloud.tencent.com/Adoptium/21/jdk/x64/windows/OpenJDK21U-jdk_x64_windows_hotspot_21.0.13_9.zip',
    'https://mirrors.huaweicloud.com/java/jdk/21.0.6+7/jdk-21.0.6+7-windows-x64.zip',
];

function run(cmd, args, opts = {}) {
    console.log(`> ${cmd} ${args.join(' ')}`);
    const r = spawnSync(cmd, args, { stdio: 'inherit', shell: true, cwd: ROOT, ...opts });
    return r.status === 0;
}

function findJavaExe(dir, depth = 2) {
    if (!fs.existsSync(dir)) return null;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, entry.name);
        if (entry.isDirectory() && depth > 0) {
            const found = findJavaExe(p, depth - 1);
            if (found) return found;
        }
    }
    const candidate = path.join(dir, 'bin', 'java.exe');
    return fs.existsSync(candidate) ? candidate : null;
}

function javaMajor(javaExe) {
    const r = spawnSync(`"${javaExe}"`, ['-version'], { encoding: 'utf8', shell: true });
    const out = `${r.stdout || ''}${r.stderr || ''}`;
    const m = out.match(/version "(\d+)/);
    return m ? Number(m[1]) : 0;
}

async function ensureJdk() {
    const fromEnv = process.env.JAVA_HOME && findJavaExe(process.env.JAVA_HOME, 0);
    if (fromEnv && javaMajor(fromEnv) >= JDK_MIN) {
        console.log(`使用 JAVA_HOME=${process.env.JAVA_HOME}`);
        return path.dirname(path.dirname(fromEnv));
    }
    const local = findJavaExe(JDK_DIR, 2);
    if (local && javaMajor(local) >= JDK_MIN) {
        console.log(`使用本地 JDK：${local}`);
        return path.dirname(path.dirname(local));
    }
    console.log(`未找到 JDK ${JDK_MIN}，正在下载到 .tools/jdk21（约 190 MB，无进度时请检查 VPN/镜像）…`);
    fs.mkdirSync(TOOLS, { recursive: true });
    let ok = false;
    for (const url of JDK_URLS) {
        console.log(`  尝试：${url}`);
        if (await downloadToFile(url, JDK_ZIP, { timeoutMs: 30 * 60 * 1000, minBytes: 50 * 1024 * 1024 })) {
            ok = true;
            break;
        }
    }
    if (!ok) {
        throw new Error(
            `JDK 下载失败（国内镜像 + 开全局 VPN 常会互斥）。可关 VPN 重试 F6，或安装 JDK ${JDK_MIN} 并设 JAVA_HOME 后跳过下载`,
        );
    }
    console.log('解压 JDK…');
    if (!run('powershell', ['-NoProfile', '-Command', `Expand-Archive -Path "${JDK_ZIP}" -DestinationPath "${JDK_DIR}" -Force`])) {
        throw new Error('JDK 解压失败');
    }
    fs.unlinkSync(JDK_ZIP);
    const javaExe = findJavaExe(JDK_DIR, 2);
    if (!javaExe) throw new Error('解压后未找到 java.exe');
    return path.dirname(path.dirname(javaExe));
}

/**
 * 补齐 local.properties（SDK 路径）并把 Gradle 发行包换为国内镜像，
 * 避免 services.gradle.org 在受限网络下超时。
 */
function prepareAndroidProject(sdk) {
    const androidDir = path.join(ROOT, 'android');
    const localProps = path.join(androidDir, 'local.properties');
    const content = `sdk.dir=${sdk.replace(/\\/g, '\\\\')}\n`;
    if (!fs.existsSync(localProps) || fs.readFileSync(localProps, 'utf8') !== content) {
        fs.writeFileSync(localProps, content);
        console.log(`已写入 ${path.relative(ROOT, localProps)} -> ${sdk}`);
    }

    const wrapper = path.join(androidDir, 'gradle', 'wrapper', 'gradle-wrapper.properties');
    if (fs.existsSync(wrapper)) {
        let text = fs.readFileSync(wrapper, 'utf8');
        const m = text.match(/distributionUrl=.*?gradle-([\d.]+-all)\.zip/);
        if (text.includes('services.gradle.org') && m) {
            text = text.replace(
                /distributionUrl=.*/,
                `distributionUrl=https\\://mirrors.cloud.tencent.com/gradle/gradle-${m[1]}.zip`
            );
        }
        text = text.replace(/networkTimeout=\d+/, 'networkTimeout=120000');
        fs.writeFileSync(wrapper, text);
        console.log('Gradle 发行包已切换为国内镜像');
    }
}

(async () => {
    const javaHome = await ensureJdk();
    const androidDir = path.join(ROOT, 'android');
    if (!fs.existsSync(androidDir)) {
        console.error('缺少 android 工程，请先执行：npx cap add android');
        process.exit(1);
    }
    const systemSdk = discoverSystemAndroidSdk();
    if (systemSdk) {
        process.env.ANDROID_HOME = systemSdk;
        process.env.ANDROID_SDK_ROOT = systemSdk;
        console.log(`使用本机 Android SDK：${systemSdk}`);
    } else if (!process.env.ANDROID_HOME && !process.env.ANDROID_SDK_ROOT) {
        process.env.ANDROID_HOME = SDK_DIR;
        process.env.ANDROID_SDK_ROOT = SDK_DIR;
    }
    const sdkPath = resolveAndroidSdk();
    const useBundledSdk = path.resolve(sdkPath) === path.resolve(SDK_DIR);
    if (useBundledSdk) {
        console.log('未检测到本机 SDK，将使用项目内 .tools/android-sdk（首次约 1–3 GB，见 ensure-android-sdk）');
        const ensureSdk = path.join(ROOT, 'scripts', 'ensure-android-sdk.js');
        console.log(`> node ${path.relative(ROOT, ensureSdk)}`);
        const sdkRun = spawnSync(process.execPath, [ensureSdk], {
            stdio: 'inherit',
            cwd: ROOT,
            shell: false,
            env: {
                ...process.env,
                JAVA_HOME: javaHome,
                ANDROID_HOME: SDK_DIR,
                ANDROID_SDK_ROOT: SDK_DIR,
            },
        });
        if (sdkRun.status !== 0) process.exit(sdkRun.status || 1);
    }
    prepareAndroidProject(sdkPath);
    {
        const ensureNdk = path.join(ROOT, 'scripts', 'ensure-ndk.js');
        console.log(`> node ${path.relative(ROOT, ensureNdk)}`);
        const ndkRun = spawnSync(process.execPath, [ensureNdk], {
            stdio: 'inherit',
            cwd: ROOT,
            shell: false,
            env: {
                ...process.env,
                JAVA_HOME: javaHome,
                ANDROID_HOME: sdkPath,
                ANDROID_SDK_ROOT: sdkPath,
            },
        });
        if (ndkRun.status !== 0) process.exit(ndkRun.status || 1);
    }

    const args = [
        path.join(androidDir, 'gradlew.bat'),
        ':app:assembleDebug',
        '--no-problems-report',
        '--init-script', path.join(ROOT, 'scripts', 'gradle-mirrors.gradle'),
    ];
    const toolOpts = '-Dfile.encoding=UTF-8 -Duser.language=en -Duser.country=US';
    const prevTool = process.env.JAVA_TOOL_OPTIONS || '';
    const javaToolOptions = prevTool ? `${prevTool} ${toolOpts}` : toolOpts;
    const ok = run(args[0], args.slice(1), {
        cwd: androidDir,
            env: {
                ...process.env,
                JAVA_HOME: javaHome,
                ANDROID_HOME: sdkPath,
                ANDROID_SDK_ROOT: sdkPath,
                GRADLE_USER_HOME: process.env.GRADLE_USER_HOME || GRADLE_USER_HOME,
                JAVA_TOOL_OPTIONS: javaToolOptions,
                GRADLE_OPTS: (process.env.GRADLE_OPTS || '') + ' -Dorg.gradle.console=plain',
            },
    });
    const apk = findDebugApk(androidDir);
    const apkOk = apk && fs.existsSync(apk);
    const bootInApkTree = path.join(ROOT, 'android', 'app', 'src', 'main', 'assets', 'public', 'dist', 'boot.js');
    if (fs.existsSync(bootInApkTree)) {
        const bootText = fs.readFileSync(bootInApkTree, 'utf8');
        const buildId = path.join(ROOT, 'src', 'renderer', 'midi-build-id.js');
        let expect = '';
        if (fs.existsSync(buildId)) {
            const m = fs.readFileSync(buildId, 'utf8').match(/MIDI_WEB_BUILD_ID = "([^"]+)"/);
            if (m) expect = m[1];
        }
        if (bootText.includes('正在读取系统设备')) {
            console.error('\n错误：assets 内 boot.js 仍含「正在读取系统设备」——未走完整 mobile:sync 或 sync 失败。');
            process.exit(1);
        }
        if (!bootText.includes('refreshList')) {
            console.error('\n错误：boot.js 不含 refreshList，Web  bundle 过旧。');
            process.exit(1);
        }
        if (!bootText.includes('layer-v3-trace')) {
            console.warn('\n警告：boot.js 不含 layer-v3-trace，可能仍是旧 Web 资源。请确认 F6 无报错。');
        } else if (expect && !bootText.includes(expect.slice(0, 10))) {
            console.warn(`\n警告：boot.js 与本次 midi-build-id (${expect}) 可能不一致。`);
        } else {
            console.log(`\nWeb  bundle OK（boot.js 含 refreshList + layer-v3-trace${expect ? `, build ${expect}` : ''}）`);
        }
    }

    const apkBoot = path.join(androidDir, 'app', 'build', 'intermediates', 'assets', 'debug', 'mergeDebugAssets', 'public', 'dist', 'boot.js');
    if (ok && apkOk && fs.existsSync(apkBoot)) {
        const inApk = fs.readFileSync(apkBoot, 'utf8');
        if (inApk.includes('正在读取系统设备') || !inApk.includes('refreshList')) {
            console.error('\n错误：Gradle 合并进 APK 的 boot.js 与预期不符，请 gradlew clean 后重编。');
            process.exit(1);
        }
    }

    if (!ok) {
        console.error('\nGradle 构建失败（见上方报错）。未生成新 APK，请勿安装旧的 debug 包。');
        process.exit(1);
    }

    if (ok && apkOk) {
        console.log(`\nAPK 构建成功：${path.relative(ROOT, apk)}  (${(fs.statSync(apk).size / 1048576).toFixed(1)} MB)`);
        const check16k = path.join(__dirname, 'check-apk-16k.ps1');
        if (fs.existsSync(check16k)) {
            console.log('\n校验 16KB 原生库对齐…');
            const chk = spawnSync('powershell', [
                '-NoProfile',
                '-ExecutionPolicy',
                'Bypass',
                '-File',
                check16k,
                '-Apk',
                apk,
            ], {
                cwd: ROOT,
                encoding: 'utf8',
                shell: true,
            });
            if (chk.stdout) process.stdout.write(chk.stdout);
            if (chk.stderr) process.stderr.write(chk.stderr);
            if (chk.status !== 0) {
                console.error('\n16KB 对齐校验失败：请在 Android SDK Manager 安装 NDK 28.0.13004108 后重新 build_android.bat');
                process.exit(1);
            }
        }
    } else if (ok) {
        console.log('\nGradle 构建完成，但未找到预期的 APK 输出。');
        process.exit(1);
    }
})().catch((e) => {
    console.error(e.message);
    process.exit(1);
});
