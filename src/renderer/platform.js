/**
 * 平台适配层：统一「主进程能力」与「浏览器能力」。
 *
 * - Electron 桌面端：走 preload 暴露的 window.api（IPC）
 * - 浏览器 / PWA / 手机：走 fetch + localStorage + <input type=file>
 *
 * 渲染层其它模块只依赖本模块，从而同一套代码可运行在桌面与移动端浏览器。
 */

import { APP_VERSION } from './app-version.js';

const SF_DIR = 'assets/soundfonts';
const MANIFEST = `${SF_DIR}/manifest.json`;
const STORE_PREFIX = 'sf2ensemble:';

export function isElectron() {
    return typeof window !== 'undefined' && !!window.api;
}

/** 原生插件动态注册：Capacitor 只给带 npm 包的插件建代理，纯原生插件需自己注册 */
function capacitorPlugin(name) {
    if (typeof window === 'undefined') return null;
    const cap = window.Capacitor;
    if (!cap || typeof cap.isNativePlatform !== 'function' || !cap.isNativePlatform()) return null;
    if (cap.Plugins && cap.Plugins[name]) return cap.Plugins[name];
    if (typeof cap.registerPlugin === 'function') {
        try {
            return cap.registerPlugin(name);
        } catch {
            return null;
        }
    }
    return null;
}

/** 原生合成插件（Android 安装包）：AAudio + TinySoundFont */
export function nativeSynthPlugin() {
    return capacitorPlugin('SynthBridge');
}

/** Android 屏幕钢琴直连 JNI（window.Sf2PianoNative），比 Capacitor 插件快 */
export function nativePianoBridge() {
    if (typeof window === 'undefined') return null;
    const b = window.Sf2PianoNative;
    if (!b || typeof b.noteOn !== 'function') return null;
    return b;
}

export function isMobile() {
    if (typeof navigator === 'undefined') return false;
    return /Android|iPhone|iPad|iPod|Mobile|Tablet/i.test(navigator.userAgent) ||
        (navigator.maxTouchPoints > 1 && /Macintosh/.test(navigator.userAgent));
}

/** AudioWorklet 处理器源码 */
export async function getProcessorCode() {
    if (isElectron()) return window.api.getProcessorCode();
    const res = await fetch('dist/spessasynth_processor.min.js');
    if (!res.ok) throw new Error(`读取处理器文件失败：${res.status}`);
    return res.text();
}

/** 内置音源清单（Web 模式由构建脚本生成 manifest.json） */
export async function listBuiltinSoundfonts() {
    if (isElectron()) {
        const info = await window.api.getInfo();
        return info.hasBuiltin ? [{ name: '' }] : [];
    }
    try {
        const res = await fetch(MANIFEST, { cache: 'no-cache' });
        if (!res.ok) return [];
        const json = await res.json();
        return (json.files || []).slice().sort((a, b) => (a.size || 0) - (b.size || 0));
    } catch {
        return [];
    }
}

/** 内置音源数据；Web 模式默认取体积最小的一个（移动端更友好），可用 ?sf=文件名 指定 */
export async function getBuiltinSoundfont() {
    if (isElectron()) return window.api.getBuiltinSoundfont();
    const files = await listBuiltinSoundfonts();
    if (!files.length) return null;
    const want = new URLSearchParams(location.search).get('sf');
    const pick = (want && files.find((f) => f.name === want)) || files[0];
    const res = await fetch(`${SF_DIR}/${encodeURIComponent(pick.name)}`);
    if (!res.ok) throw new Error(`读取内置音源失败：${res.status}`);
    return { name: pick.name, data: await res.arrayBuffer() };
}

/** 选择音源文件对话框（浏览器模式用 <input type=file>） */
export async function openSoundfont() {
    if (isElectron()) return window.api.openSoundfont();
    const synth = nativeSynthPlugin();
    if (synth && typeof synth.pickSoundfont === 'function') {
        try {
            const res = await synth.pickSoundfont();
            if (!res || !res.ok) return [];
            const name = res.name || 'imported.sf2';
            return [{ name, path: res.path || '', data: null }];
        } catch {
            return [];
        }
    }
    return new Promise((resolve) => {
        const input = document.createElement('input');
        input.type = 'file';
        input.multiple = true;
        input.accept = '.sf2,.sf3,.sfogg,.dls';
        input.style.display = 'none';
        document.body.appendChild(input);
        input.addEventListener('change', async () => {
            const files = [...input.files];
            const out = [];
            for (const f of files) out.push({ name: f.name, path: '', data: await f.arrayBuffer() });
            input.remove();
            resolve(out);
        });
        input.click();
    });
}

/** 按路径恢复上次载入的外部音源（仅桌面端可用） */
export async function loadSoundfontPaths(paths) {
    if (isElectron()) return window.api.loadSoundfontPaths(paths);
    return [];
}

export async function storeGet(key) {
    if (isElectron()) return window.api.storeGet(key);
    try {
        const raw = localStorage.getItem(STORE_PREFIX + key);
        return raw == null ? undefined : JSON.parse(raw);
    } catch {
        return undefined;
    }
}

export async function storeSet(key, value) {
    if (isElectron()) return window.api.storeSet(key, value);
    try {
        localStorage.setItem(STORE_PREFIX + key, JSON.stringify(value));
    } catch {
        /* 忽略配额错误 */
    }
    return true;
}

export async function getInfo() {
    if (isElectron()) return window.api.getInfo();
    const files = await listBuiltinSoundfonts();
    return {
        version: APP_VERSION,
        platform: isMobile() ? 'mobile-browser' : 'browser',
        hasBuiltin: files.length > 0,
        secureContext: window.isSecureContext,
        webMidi: typeof navigator !== 'undefined' && !!navigator.requestMIDIAccess,
    };
}

/** 前台常亮：原生 Activity 负责 Android；Web 用 Wake Lock API，随可见性开关 */
let wakeLock = null;
let keepAwakeDesired = false;
let keepAwakeBound = false;

async function syncKeepAwake() {
    try {
        const visible = typeof document !== 'undefined' && document.visibilityState === 'visible';
        if (!keepAwakeDesired || !visible) {
            if (wakeLock) {
                await wakeLock.release();
                wakeLock = null;
            }
            return;
        }
        if ('wakeLock' in navigator && !wakeLock) {
            wakeLock = await navigator.wakeLock.request('screen');
            wakeLock.addEventListener?.('release', () => {
                wakeLock = null;
            });
        }
    } catch {
        /* 不支持或系统拒绝则忽略 */
    }
}

/** 注册可见性 / 原生生命周期，仅在未退后台时保持常亮 */
export function bindKeepAwakeLifecycle(desired = true) {
    keepAwakeDesired = desired;
    if (keepAwakeBound || typeof window === 'undefined') {
        void syncKeepAwake();
        return;
    }
    keepAwakeBound = true;
    document.addEventListener('visibilitychange', () => {
        void syncKeepAwake();
    });
    window.addEventListener('sf2-app-background', () => {
        void syncKeepAwake();
    });
    window.addEventListener('sf2-app-foreground', () => {
        void syncKeepAwake();
    });
    void syncKeepAwake();
}

export async function keepAwake(on) {
    keepAwakeDesired = !!on;
    await syncKeepAwake();
}
