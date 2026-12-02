/**
 * 应用主逻辑：界面渲染、设备-乐器映射、配置持久化。
 */
import { NativeSynthEngine, isNativeSynthAvailable } from './native-synth.js';
import { MidiHub, describeDevice } from './midi.js';
import { routeAcceptsMidiInput } from './route-midi.js';
import { NativeMidiHub, isNativeMidiAvailable } from './native-midi.js';
import { ElectronMidiHub, isElectronDesktopMidiAvailable } from './electron-midi.js';
import { VirtualKeyboard } from './keyboard.js';
import {
    GM_PROGRAMS, drumKitChinese, noteName, noteNameOnKey, presetDisplayName, programLabel,
} from './gm.js';
import { getBuiltinSoundfont, openSoundfont, loadSoundfontPaths, storeGet, storeSet, getInfo, isMobile, isElectron, bindKeepAwakeLifecycle, nativePianoBridge, nativeSynthPlugin } from './platform.js';
import { initLayout, tierFromWidth, scheduleSyncJianpuPianoMetrics } from './layout.js';
import { LiveJianpuPanel } from './live-jianpu.js';
import { installNoteLeakGuard } from './note-leak-guard.js';
import { logMidiDeviceScanDiagnostics, logNativeScanSummary } from './device-scan-log.js';
import { midiTrace, setMidiDebugSink, MIDI_DEBUG } from './midi-debug.js';
import {
    installPerformanceCapture,
    setResolveRouteForCapture,
    startRecording,
    stopRecording,
    isCapturing,
    isOverdubCapturing,
    hasPerformance,
    hasPlaybackSource,
    playPerformance,
    stopPlayback,
    isPlaying,
    loadPerformance,
    clearPerformanceSession,
    parseMidi,
    downloadMidiFile,
    midiFileBase64,
    toMidiBytes,
    sanitizeMidiFilename,
    captureRouteProgram,
    recordingElapsedMs,
    playbackElapsedMs,
    performanceDurationMs,
    getPerformanceEvents,
    jianpuUsesRecordingLayers,
    summarizeRecordingLayers,
    recordingPlaybackLikeSmf,
    overdubRevealTrackId,
    overdubRevealJianpuTrackId,
    jianpuPreferSmfTracks,
    computeJianpuLoopTilePeriods,
    jianpuLoopTileSyncMs,
    recordingLayerExportSummary,
    jianpuTimelineDurationMs,
    summarizePerformanceTracks,
    practiceIdForEvent,
    onPlaybackVisibility,
    enterPlaybackSink,
    leavePlaybackSink,
    takePlaybackLayerProgramForNote,
    playbackChannelForEvent,
    skipTapeProgramChangeDuringPlayback,
    markPlaybackProgramApplied,
    markPlaybackProgramFromEvent,
    setLiveRouteProgramHook,
    setLiveRouteForRouteHook,
    overdubLiveCaptureChannel,
    invalidatePlaybackProgramOnChannel,
    recordingLayerProgramSnapshot,
    isPlaybackSmfTapeActive,
    willPlayAccompanimentAsSmfTape,
} from './performance-midi.js';
import { restoreLayerTapeOnEngine } from './layer-engine-sync.js';
import { REF_PITCH_LOG } from './ref-pitch.js';
import { ensureLiveRouteProgram, invalidateLiveRouteProgram } from './recording-layers.js';
import {
    dedupeDevices,
    deviceMac,
    normalizeMac,
    macFromDeviceId,
    applyRouteProfile,
    snapshotRouteProfile,
    isMidiNamedDevice,
    isBluetoothMidiEntry,
    isMidiDeviceOnline,
    isGenericMidiPlaceholderName,
} from './device-id.js';

const VIRTUAL_KEY = 'virtual:keyboard';

const state = {
    routes: {},
    order: [],
    /** 按蓝牙 MAC 保存的手柄映射（断开后仍保留） */
    deviceProfiles: {},
    master: { volume: 0.9, voiceCap: 96, lowLatency: true },
    keyboardEnabled: true,
    selected: null,
    midiReady: false,
    /** 按音源路径或文件名记住「忽略」状态（仍保留在列表中，不参与匹配与发声） */
    bankIgnored: {},
};

/** WebAudio + spessasynth 仅在桌面/回退时按需加载（Android 原生包首屏不下载 ~1.3MB） */
let webSynthModule = null;
async function createWebSynthEngine() {
    if (!webSynthModule) webSynthModule = await import('./synth.js');
    return new webSynthModule.SynthEngine();
}

let engine;
let hub;
let vkb;
let MAX_CHANNELS = 32;
/** @type {LiveJianpuPanel | null} */
let liveJianpu = null;
function isPlaybackMutedForEvent(e) {
    if (!liveJianpu || !liveJianpu.hasMutedTracks()) return false;
    const id = practiceIdForEvent(e, getPerformanceEvents());
    return liveJianpu.isTrackMuted(id);
}

/** 多轨简谱在面板左侧轨名上点按静音；设置里原练习轨选择区已停用 */
function renderPracticeTrackPicker() {
    const box = document.getElementById('rec-track-pick');
    const chips = document.getElementById('rec-track-chips');
    const hint = document.getElementById('rec-track-hint');
    if (box) box.classList.add('hidden');
    if (chips) chips.innerHTML = '';
    if (hint) {
        hint.textContent = '';
        hint.classList.add('hidden');
    }
}

const JIANPU_TIMELINE_MIN_MS = 2000;
let jianpuLiveRefreshTimer = 0;
let midiImportBusy = false;

function nextFrame() {
    return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

function jianpuScoreLoopTileOpts(events, tracks) {
    if (!performancePlayLoopOn()) return undefined;
    const useLoopTiles = jianpuUsesRecordingLayers(events) || jianpuPreferSmfTracks(events);
    if (!useLoopTiles) return undefined;
    const exclude = isOverdubCapturing() ? overdubRevealJianpuTrackId(events) : null;
    const periods = computeJianpuLoopTilePeriods(events, tracks, exclude);
    if (!periods.size) return undefined;
    return { loopTilePeriods: periods };
}

function refreshJianpuScore({ live = false } = {}) {
    if (!liveJianpu) return;
    renderPracticeTrackPicker();
    const capturing = isCapturing();
    const hasScore = !!(hasPerformance() || capturing);
    if (!hasScore) {
        liveJianpu.clearScore();
        return;
    }
    const events = getPerformanceEvents();
    const layered = jianpuUsesRecordingLayers(events);
    const preferSmf = jianpuPreferSmfTracks(events);
    const smfTracks = preferSmf || recordingPlaybackLikeSmf(events);
    let tracks = smfTracks
        ? summarizePerformanceTracks(events)
        : layered
            ? summarizeRecordingLayers(events)
            : summarizePerformanceTracks(events);
    const revealLayer = isOverdubCapturing() ? overdubRevealTrackId() : null;
    const revealJianpuId = overdubRevealJianpuTrackId(events);
    tracks = tracks.filter(
        (t) => t.noteOns > 0 || (revealJianpuId != null && t.id === revealJianpuId),
    );
    const routeFn = (ch, drum) => routeForMidiChannel(ch, drum);
    let dur = Math.max(JIANPU_TIMELINE_MIN_MS, jianpuTimelineDurationMs());
    const tileOpts = jianpuScoreLoopTileOpts(events, tracks);
    if (tileOpts?.loopTilePeriods?.size) {
        const sync = jianpuLoopTileSyncMs(events);
        dur = Math.max(dur, sync * 3);
    }
  const scoreOpts = tileOpts;
    if (capturing && live) {
        const revealIds = revealJianpuId
            ? [revealJianpuId, revealLayer].filter(Boolean)
            : revealLayer
                ? [revealLayer]
                : [];
        const liveOpts = {
            ...scoreOpts,
            preserveTrackMutes: liveJianpu.hasMutedTracks(),
            ...(revealIds.length ? { revealProgressTrackIds: revealIds } : {}),
        };
        liveJianpu.updateLiveTimeline(
            events,
            tracks,
            dur,
            routeFn,
            recordingElapsedMs(),
            liveOpts,
        );
        return;
    }
    liveJianpu.loadMultiTrackTimeline(events, tracks, dur, routeFn, scoreOpts || {});
}

function scheduleLiveJianpuRefresh() {
    if (!isCapturing() || !liveJianpu) return;
    if (jianpuLiveRefreshTimer) return;
    jianpuLiveRefreshTimer = window.setTimeout(() => {
        jianpuLiveRefreshTimer = 0;
        refreshJianpuScore({ live: true });
    }, 180);
}

/** MIDI 回放：按通道匹配路由（无路由时用通道缺省，9 为鼓） */
function routeForMidiChannel(ch, drumHint) {
    const c = ch | 0;
    for (const key of state.order) {
        const r = state.routes[key];
        if (r && (r.channel | 0) === c) return r;
    }
    const isDrum = drumHint != null ? !!drumHint : c === 9;
    return {
        channel: c,
        transpose: 0,
        isDrum,
        key: `midi-ch-${c}`,
    };
}

/** 引擎切换（原生合成不可用时回退） */
function swapEngine(next) {
    engine = next;
    MAX_CHANNELS = next.maxChannels || 32;
    if (hub) hub.engine = next;
    if (vkb) vkb.engine = next;
    installPerformanceCapture(next);
    setResolveRouteForCapture((ch) => routeForChannel(ch | 0));
}

async function initRuntime() {
    if (isNativeSynthAvailable()) {
        engine = new NativeSynthEngine();
    } else {
        engine = await createWebSynthEngine();
    }
    MAX_CHANNELS = engine.maxChannels || 32;
    if (isNativeMidiAvailable()) {
        hub = new NativeMidiHub(engine);
    } else if (isElectron() && isElectronDesktopMidiAvailable()) {
        hub = new ElectronMidiHub(engine);
    } else {
        hub = new MidiHub(engine);
    }
    vkb = new VirtualKeyboard(engine);
}

const el = (id) => document.getElementById(id);
const dom = {};

function log(msg, kind = 'info') {
    const box = dom.log;
    if (!box) return;
    const gap = box.scrollHeight - box.scrollTop - box.clientHeight;
    const follow = gap < 48;
    const line = document.createElement('div');
    line.className = `log-line log-${kind}`;
    line.textContent = msg;
    box.appendChild(line);
    while (box.childElementCount > 200) box.removeChild(box.firstElementChild);
    if (follow) box.scrollTop = box.scrollHeight;
}

function defaultRoute(key, name, kind, channel) {
    return {
        key,
        name,
        kind,
        deviceId: kind === 'midi' ? '' : '',
        deviceMac: '',
        label: '',
        enabled: true,
        channel,
        program: 0,
        bankMSB: 0,
        bankLSB: 0,
        isDrum: false,
        presetIndex: -1,
        drumProgram: 0,
        volume: 1,
        pan: 0,
        reverb: 0.3,
        chorus: 0.15,
        transpose: 0,
        velocityGain: 1,
        velocityCurve: 'linear',
        allowProgramChange: false,
        muted: false,
        solo: false,
    };
}

function usedChannels(excludeKey) {
    const set = new Set();
    for (const r of Object.values(state.routes)) {
        if (r.key !== excludeKey) set.add(r.channel);
    }
    return set;
}

function pickUnusedChannel(excludeKey) {
    const used = usedChannels(excludeKey);
    for (let c = 0; c < MAX_CHANNELS; c++) {
        if (c === 9) continue; // 保留给打击乐
        if (!used.has(c)) return c;
    }
    for (let c = 0; c < MAX_CHANNELS; c++) if (!used.has(c)) return c;
    return 0;
}

function pickChannel(route) {
    if (route && route.channel != null) return route.channel;
    return pickUnusedChannel(route && route.key);
}

/**  melodic 路由避免同占一个合成器通道（打击乐共享 ch9） */
function dedupeMidiRouteChannels() {
    let changed = false;
    const used = new Set();
    for (const key of state.order) {
        const r = state.routes[key];
        if (!r || r.kind !== 'midi') continue;
        if (r.isDrum) {
            if ((r.channel | 0) !== 9) {
                r.channel = 9;
                changed = true;
            }
            used.add(9);
            continue;
        }
        let ch = r.channel | 0;
        if (ch === 9 || used.has(ch)) {
            const next = pickUnusedChannel(r.key);
            if (next !== ch) {
                ch = next;
                r.channel = ch;
                changed = true;
            }
        }
        used.add(ch);
    }
    return changed;
}

function effectiveMuted(route) {
    const anySolo = Object.values(state.routes).some((r) => r.solo);
    return route.muted || (anySolo && !route.solo);
}

function routeForChannel(ch) {
    const c = ch | 0;
    for (const key of state.order) {
        const r = state.routes[key];
        if (r && (r.channel | 0) === c) return r;
    }
    return null;
}

function primaryInputRoute() {
    for (const key of state.order) {
        const r = state.routes[key];
        if (r && r.enabled !== false && (r.kind === 'midi' || r.kind === 'virtual')) return r;
    }
    return null;
}

/**
 * 已录层音色写死在 MIDI 里；UI 改「钢琴/鼓」只改下一条要录的轨。
 * 任意动过路由合成器后，把除「正在录的通道」外的已录层 Program 全部写回。
 */
function restoreRecordedLayerProgramsOnEngine() {
    if (!engine?.started || !hasPerformance()) return;
    if (isCapturing() && !isOverdubCapturing()) return;
    /** 与导入 MIDI 相同：播放中由磁带 0xc0 驱动，勿用层补丁与 UI 反复盖通道 */
    if (isPlaying() && isPlaybackSmfTapeActive()) return;
    restoreLayerTapeOnEngine(getPerformanceEvents(), applyRecordedProgramPatch);
}

function shouldDeferTapeRestore() {
    return willPlayAccompanimentAsSmfTape() || isPlaybackSmfTapeActive();
}

/** 叠录：只把当前 UI 乐器写到「正在录」的通道，伴奏通道交给播放磁带里的 Program */
function primeOverdubMonitorRouteOnly() {
    const cap = overdubLiveCaptureChannel();
    if (cap == null || !engine?.started) return;
    const route = routeForChannel(cap) || primaryInputRoute();
    if (!route) return;
    route.muted = effectiveMuted(route);
    engine.applyRoute({ ...route, channel: cap });
    invalidatePlaybackProgramOnChannel(cap);
    pushRoutesToNative();
}

function syncEngineProgramForChannel(ch) {
    const c = ch | 0;
    if (isOverdubCapturing()) {
        const mon = overdubLiveCaptureChannel();
        if (mon != null && c !== mon) {
            if (!shouldDeferTapeRestore()) restoreRecordedLayerProgramsOnEngine();
            return;
        }
    }
    const route = routeForChannel(c) || primaryInputRoute();
    if (!route || !engine?.started) return;
    route.muted = effectiveMuted(route);
    ensureLiveRouteProgram(route, applyRecordedProgramPatch);
    engine.applyRoute({ ...route, channel: c });
    invalidatePlaybackProgramOnChannel(c);
    if (!shouldDeferTapeRestore()) restoreRecordedLayerProgramsOnEngine();
}

function syncAllEngineRoutes() {
    if (isOverdubCapturing()) {
        const cap = overdubLiveCaptureChannel();
        if (cap != null) {
            syncEngineProgramForChannel(cap);
            return;
        }
    }
    for (const key of state.order) {
        const r = state.routes[key];
        if (r && r.enabled !== false) syncEngineProgramForChannel(r.channel);
    }
}

function resolveRoutePresetIndex(route) {
    if (!route || !engine?.presets?.length) return;
    if (route.presetIndex != null && route.presetIndex >= 0) return;
    const bankId = route.soundBankId;
    const prog = route.isDrum ? route.drumProgram : route.program;
    const hit = engine.presets.find((p) => {
        if (bankId && p.bankId !== bankId) return false;
        if (!!p.isDrum !== !!route.isDrum) return false;
        if ((p.bankMSB | 0) !== (route.bankMSB || 0)) return false;
        if ((p.bankLSB | 0) !== (route.bankLSB || 0)) return false;
        return (p.program | 0) === (prog | 0);
    });
    if (hit?.presetIndex != null && hit.presetIndex >= 0) route.presetIndex = hit.presetIndex;
}

async function applyRoute(route) {
    if (!engine.started) return;
    if (engine.native) resolveRoutePresetIndex(route);
    route.muted = effectiveMuted(route);
    invalidateLiveRouteProgram(route.channel | 0);
    ensureLiveRouteProgram(route, applyRecordedProgramPatch);
    captureRouteProgram(route);
    if (isOverdubCapturing()) {
        const cap = overdubLiveCaptureChannel();
        if (cap == null) {
            pushRoutesToNative({ immediate: true });
            restoreRecordedLayerProgramsOnEngine();
            return;
        }
        await engine.applyRoute({ ...route, channel: cap });
        pushRoutesToNative({ immediate: true });
        if (!shouldDeferTapeRestore()) restoreRecordedLayerProgramsOnEngine();
        return;
    }
    await engine.applyRoute(route);
    pushRoutesToNative({ immediate: true });
    if (!isCapturing()) restoreRecordedLayerProgramsOnEngine();
}

/**
 * 原生 deliver 按 deviceId/bt# 查表，未入表的设备会走 ensureDefaultRoute（固定 ch0、默认音色）。
 * 界面上的通道号只是 JS 路由字段，不等于原生表已含该 MAC 或该 channel 已写入乐器。
 */
function midiRouteNativeEligible(r) {
    if (r.kind !== 'midi' || !r.deviceId) return false;
    const mac = normalizeMac(r.deviceMac) || macFromDeviceId(r.deviceId);
    if (hub?.isDeviceRecentlyActive?.(r.deviceId, mac)) return true;
    if (r.online !== false) return true;
    if (!mac || !hub?.devices?.length) return false;
    return hub.devices.some((d) => {
        if (normalizeMac(deviceMac(d)) !== mac) return false;
        return d.portOpen || (d.statusCode != null && d.statusCode >= 2) || d.btLinked;
    });
}

/** 原生合成时把路由表下发给原生层，MIDI 插件据此直接发声（不绕 WebView） */
let routePushTimer = null;
function pushRoutesToNative(options = {}) {
    if (!engine.native || !engine.setRoutes) return;
    const flush = async () => {
        routePushTimer = null;
        const list = Object.values(state.routes).filter(midiRouteNativeEligible);
        if (engine.started) {
            for (const r of list) {
                r.muted = effectiveMuted(r);
                await engine.applyRoute(r);
            }
        }
        engine.setRoutes(list);
    };
    clearTimeout(routePushTimer);
    if (options.immediate) {
        flush();
        return;
    }
    routePushTimer = setTimeout(flush, 60);
}

/** 播放结束或叠录中：不再用 UI 路由盖掉已录轨通道 */
function reconcileEngineAfterPlayback() {
    if (!engine?.started) return;
    if (isOverdubCapturing() || (hasPerformance() && isCapturing())) {
        restoreRecordedLayerProgramsOnEngine();
        if (isOverdubCapturing()) syncAllEngineRoutes();
        pushRoutesToNative();
        return;
    }
    applyAllRoutes();
}

function applyAllRoutes() {
    if (!engine.started) return;
    if (isOverdubCapturing()) {
        restoreRecordedLayerProgramsOnEngine();
        syncAllEngineRoutes();
        pushRoutesToNative();
        return;
    }
    for (const r of Object.values(state.routes)) {
        if (!r) continue;
        r.muted = effectiveMuted(r);
        ensureLiveRouteProgram(r, applyRecordedProgramPatch);
        engine.applyRoute(r);
    }
    pushRoutesToNative();
    restoreRecordedLayerProgramsOnEngine();
}

/* ------------------------------ 设备同步 ------------------------------ */

function persistDeviceProfilesFromRoutes() {
    for (const r of Object.values(state.routes)) {
        if (r.kind === 'midi' && r.deviceMac) {
            state.deviceProfiles[r.deviceMac] = snapshotRouteProfile(r);
        }
    }
}

function findMidiRouteByMac(mac) {
    if (!mac) return null;
    const norm = normalizeMac(mac);
    let offline = null;
    for (const r of Object.values(state.routes)) {
        if (r.kind !== 'midi' || normalizeMac(r.deviceMac) !== norm) continue;
        if (r.online !== false) return r;
        offline = r;
    }
    return offline;
}

function routeKeyForDev(dev) {
    const mac = deviceMac(dev);
    return mac ? `midi:mac:${mac}` : `midi:${dev.id}`;
}

function isSameMidiRoute(r, key, id, mac) {
    if (!r || r.kind !== 'midi') return false;
    if (r.key === key || r.key === `midi:${id}` || r.deviceId === id) return true;
    if (!mac) return false;
    const rm = normalizeMac(r.deviceMac) || macFromDeviceId(r.deviceId) || macFromDeviceId(r.key);
    return rm === mac;
}

function rebindRouteToDevice(route, id, mac) {
    const normMac = normalizeMac(mac);
    const newKey = normMac ? `midi:mac:${normMac}` : `midi:${id}`;
    const oldKey = route.key;
    route.deviceId = id;
    route.deviceMac = normMac || route.deviceMac || '';
    route.key = newKey;
    if (oldKey && oldKey !== newKey) {
        delete state.routes[oldKey];
        state.routes[newKey] = route;
        state.order = state.order.map((k) => (k === oldKey ? newKey : k));
        if (state.selected === oldKey) state.selected = newKey;
    }
}

/**
 * 实际在发 MIDI 的手柄绑定到一条路由（按 MAC；否则占一条「扫描里已断开」的卡）。
 * 避免两卡同名、id 仍是 3#xx 时两卡同闪、native setRoutes 对不上 bt#。
 */
function ensureRouteForMac(id, mac) {
    const normMac = normalizeMac(mac);
    if (!normMac) return null;
    const key = `midi:mac:${normMac}`;
    let route = state.routes[key];
    if (!route) {
        for (const k of [...state.order]) {
            const r = state.routes[k];
            if (!r || r.kind !== 'midi') continue;
            if (normalizeMac(r.deviceMac) === normMac || isSameMidiRoute(r, key, id, normMac)) {
                route = r;
                break;
            }
        }
    }
    if (!route) {
        route = defaultRoute(key, 'MIDI 设备', 'midi', pickChannel(null));
        if (state.deviceProfiles[normMac]) applyRouteProfile(route, state.deviceProfiles[normMac]);
        state.routes[key] = route;
        if (!state.order.includes(key)) state.order.push(key);
    }
    rebindRouteToDevice(route, id, normMac);
    return route;
}

function claimOrUpdateRouteFromMidiDevice(deviceId, deviceMacHint) {
    const id = String(deviceId);
    let mac = normalizeMac(deviceMacHint || macFromDeviceId(id));
    if (!mac && hub?.devices) {
        const dev = hub.devices.find((d) => String(d.id) === id);
        mac = normalizeMac(deviceMac(dev));
    }
    if (!mac) return null;

    const route = ensureRouteForMac(id, mac);
    if (!route) return null;

    const dev = hub?.devices?.find((d) => normalizeMac(deviceMac(d)) === mac);
    let changed = false;
    if (dev?.name && route.name !== dev.name) {
        route.name = dev.name;
        changed = true;
    }
    if (changed) {
        persistDeviceProfilesFromRoutes();
        saveConfig();
        pushRoutesToNative();
        renderDevices();
    }
    return route;
}

/** 在线只跟原生 devices[]（portOpen）一致；不断开时的误报由 MidiBridge 层保证 */
function routeOnlineFromScan(id, mac, onlineIds, onlineMacs) {
    if ((id && onlineIds.has(id)) || (mac && onlineMacs.has(mac))) return true;
    if (hub?.isDeviceRecentlyActive?.(id, mac)) return true;
    return false;
}

/** 与 hub 当前列表一致地 sync（原生用 _lastRawNative，避免 raw=0/list=1） */
function syncHubDevices(opts = {}) {
    const list = Array.isArray(hub?.devices) ? hub.devices : [];
    let rawNative = list;
    if (isNativeMidiAvailable() && hub && Array.isArray(hub._lastRawNative)) {
        rawNative = hub._lastRawNative;
    }
    syncDevices(list, { ...opts, rawNative });
}

/**
 * 同名双 MAC 时去掉从未出现在扫描里的幽灵路由（如旧 bt# 与真实 3#xx）。
 * 各平台通用，仅删长期 offline 且 MAC 不在本次扫描集合里的重复项。
 */
function pruneGhostMidiRoutes(scanMacs, onlineMacs) {
    // 原生扫描常一次只上报一台同名手柄（如两台 MIDI21），按名称删卡会把第二台并掉
    if (isNativeMidiAvailable()) return false;
    const inScan = new Set(scanMacs);
    for (const m of onlineMacs) inScan.add(m);
    const groups = new Map();
    for (const r of Object.values(state.routes)) {
        if (r.kind !== 'midi') continue;
        const label = String(r.label || r.name || '').trim().toLowerCase();
        if (!label) continue;
        if (!groups.has(label)) groups.set(label, []);
        groups.get(label).push(r);
    }
    let changed = false;
    for (const group of groups.values()) {
        if (group.length < 2) continue;
        const distinctMacs = new Set();
        for (const r of group) {
            const m = normalizeMac(r.deviceMac) || normalizeMac(macFromDeviceId(r.deviceId));
            if (m) distinctMacs.add(m);
        }
        if (distinctMacs.size > 1) continue;
        const macInScan = group.filter((r) => {
            const m = normalizeMac(r.deviceMac) || normalizeMac(macFromDeviceId(r.deviceId));
            return m && inScan.has(m);
        });
        if (macInScan.length !== 1) continue;
        const keep = macInScan[0];
        for (const r of group) {
            if (r === keep) continue;
            const m = normalizeMac(r.deviceMac) || normalizeMac(macFromDeviceId(r.deviceId));
            if (!m || inScan.has(m) || r.online) continue;
            if (m && state.deviceProfiles[m]) {
                const km = normalizeMac(keep.deviceMac);
                if (km) {
                    state.deviceProfiles[km] = {
                        ...state.deviceProfiles[km],
                        ...state.deviceProfiles[m],
                    };
                }
            }
            delete state.routes[r.key];
            state.order = state.order.filter((k) => k !== r.key);
            if (state.selected === r.key) state.selected = keep.key;
            changed = true;
        }
    }
    return changed;
}

/**
 * 扫描里每台手柄各占一条路由（按 MAC）；避免列表瞬态只含一台时只剩一张卡。
 */
function ensureDistinctMidiRoutesFromDevices(devices) {
    if (!isNativeMidiAvailable()) return false;
    let changed = false;
    for (const dev of devices || []) {
        if (isBluetoothMidiEntry(dev) && !isMidiNamedDevice(dev)) continue;
        if (isGenericMidiPlaceholderName(dev.name)) continue;
        const id = String(dev.id);
        const mac = normalizeMac(deviceMac(dev));
        if (!mac) continue;
        const key = routeKeyForDev(dev);
        if (!state.routes[key]) {
            const route = defaultRoute(key, dev.name, 'midi', pickUnusedChannel(key));
            if (state.deviceProfiles[mac]) applyRouteProfile(route, state.deviceProfiles[mac]);
            state.routes[key] = route;
            if (!state.order.includes(key)) state.order.push(key);
            changed = true;
        }
        const route = state.routes[key];
        if (route && route.deviceId !== id) {
            route.deviceId = id;
            route.deviceMac = mac;
            changed = true;
        }
    }
    if (changed) dedupeMidiRouteChannels();
    return changed;
}

/** 手动刷新：当前扫描里已经不在线的 MIDI 路由从界面去掉（配置仍按 MAC 留着） */
function dropAbsentMidiRoutes(devices, opts = {}) {
    // 原生：仅 ACL 真断开时删对应 MAC 的路由，勿因扫描闪空整表移除
    if (isNativeMidiAvailable()) {
        const forced = opts.disconnectedMac ? normalizeMac(opts.disconnectedMac) : '';
        if (!forced) return false;
        let changed = false;
    for (const r of Object.values(state.routes)) {
            if (r.kind !== 'midi') continue;
            const mac = normalizeMac(r.deviceMac) || normalizeMac(macFromDeviceId(r.deviceId));
            if (mac !== forced) continue;
            if (r.deviceMac) state.deviceProfiles[r.deviceMac] = snapshotRouteProfile(r);
            delete state.routes[r.key];
            state.order = state.order.filter((k) => k !== r.key);
            if (state.selected === r.key) state.selected = null;
            changed = true;
            log(`蓝牙已断开，移除：${r.label || r.name}`, 'info');
        }
        return changed;
    }
    const online = (Array.isArray(devices) ? devices : []).filter((dev) => isMidiDeviceOnline(dev));
    let changed = false;
    for (const r of Object.values(state.routes)) {
        if (r.kind !== 'midi') continue;
        const keep = online.some((dev) => {
            const id = String(dev.id);
            const mac = normalizeMac(deviceMac(dev));
            return isSameMidiRoute(r, routeKeyForDev(dev), id, mac);
        });
        if (keep) continue;
        const mac = normalizeMac(r.deviceMac) || normalizeMac(macFromDeviceId(r.deviceId));
        if (mac) state.deviceProfiles[mac] = snapshotRouteProfile(r);
        delete state.routes[r.key];
        state.order = state.order.filter((k) => k !== r.key);
        if (state.selected === r.key) state.selected = null;
        changed = true;
        log(`已从列表移除：${r.label || r.name}`, 'info');
    }
    return changed;
}

let syncDevicesTimer = 0;
/** @type {{ list: unknown[], opts: Record<string, unknown> } | null} */
let syncDevicesPending = null;
/** 本会话已提示过的手柄 MAC，避免列表抖动时重复「检测到」 */
const seenMidiDetectMacs = new Set();

/**
 * @param {unknown[]} list
 * @param {{ markOfflineWhenEmpty?: boolean, immediate?: boolean }} [opts]
 */
function syncDevices(list, opts = {}) {
    syncDevicesPending = { list, opts: { ...opts } };
    const run = () => {
        const pending = syncDevicesPending;
        syncDevicesPending = null;
        if (!pending) return;
        const { list: pendingList, opts: pendingOpts } = pending;
        let changed = false;
        let raw = Array.isArray(pendingList) ? pendingList : [];
        const rawNative = Array.isArray(pendingOpts.rawNative) ? pendingOpts.rawNative : raw;
        const probeEntriesEarly = pendingOpts.manualProbe && pendingOpts.probe?.entries
            ? pendingOpts.probe.entries
            : null;
        let devices = dedupeDevices(raw);
        if (probeEntriesEarly?.length) {
            const synth = [];
            for (const pe of probeEntriesEarly) {
                const name = String(pe.name || '');
                if (!/midi/i.test(name)) continue;
                const mac = normalizeMac(pe.mac);
                if (!mac) continue;
                const compact = mac.replace(/:/g, '');
                synth.push({
                    id: `bt#${compact}`,
                    name,
                    mac,
                    type: 'bluetooth',
                    guessBluetooth: true,
                    portOpen: !!pe.portOpen,
                    statusCode: pe.statusCode,
                    connection: pe.portOpen ? 'open' : 'closed',
                });
            }
            if (synth.length) devices = dedupeDevices([...devices, ...synth]);
        }
        /** 当前扫描里真正在线的设备 id / MAC（换绑后旧 MAC 不在集合内 → 旧卡显示断开） */
        const onlineIds = new Set();
        const onlineMacs = new Set();

        for (const dev of devices) {
            if (isBluetoothMidiEntry(dev) && !isMidiNamedDevice(dev)) continue;
            if (isGenericMidiPlaceholderName(dev.name)) continue;
            const id = String(dev.id);
            const mac = normalizeMac(deviceMac(dev));
            const key = routeKeyForDev(dev);
            const online = isMidiDeviceOnline(dev);
            if (online) {
                onlineIds.add(id);
                if (mac) onlineMacs.add(mac);
            }

            for (const k of [...state.order]) {
                if (k === key) continue;
                const r = state.routes[k];
                if (!isSameMidiRoute(r, key, id, mac)) continue;
                if (mac) {
                    state.deviceProfiles[mac] = {
                        ...state.deviceProfiles[mac],
                        ...snapshotRouteProfile(r),
                    };
                }
                delete state.routes[k];
                state.order = state.order.filter((x) => x !== k);
                changed = true;
            }

        if (!state.routes[key]) {
                const route = defaultRoute(key, dev.name, 'midi', pickUnusedChannel(key));
                if (mac && state.deviceProfiles[mac]) applyRouteProfile(route, state.deviceProfiles[mac]);
                state.routes[key] = route;
                if (!state.order.includes(key)) state.order.push(key);
            changed = true;
                const detectKey = mac || id;
                if (!seenMidiDetectMacs.has(detectKey)) {
                    seenMidiDetectMacs.add(detectKey);
                    log(`检测到 MIDI 设备：${dev.name}${dev.guessBluetooth ? '（蓝牙）' : ''}${mac ? ` · ${mac}` : ''}`, 'ok');
                }
            }

            const route = state.routes[key];
            const prevId = route.deviceId ? String(route.deviceId) : '';
            route.key = key;
            route.name = dev.name;
            route.deviceId = id;
            route.deviceMac = mac || route.deviceMac || '';
            if (prevId && prevId !== id) changed = true;
            route.guessBluetooth = dev.guessBluetooth;
            route.online = online;
        }

        const scanSeen = isNativeMidiAvailable() && hub && hub._nativeScanSeen;
        const probeEntries = probeEntriesEarly;
        const skipOfflineSweep =
            devices.length === 0 && isNativeMidiAvailable() && !scanSeen && !probeEntries?.length;
        const forcedOffMac = pendingOpts.disconnectedMac ? normalizeMac(pendingOpts.disconnectedMac) : '';
    for (const r of Object.values(state.routes)) {
            if (r.kind !== 'midi') continue;
            const mac = normalizeMac(r.deviceMac) || normalizeMac(macFromDeviceId(r.deviceId));
            const id = r.deviceId ? String(r.deviceId) : '';
            if (forcedOffMac && mac === forcedOffMac) {
                if (r.online !== false) changed = true;
                r.online = false;
                if (r.deviceMac) state.deviceProfiles[r.deviceMac] = snapshotRouteProfile(r);
                continue;
            }
            if (probeEntries && mac) {
                const pe = probeEntries.find((e) => normalizeMac(e.mac) === mac);
                const on = !!(pe && ((pe.statusCode != null && pe.statusCode >= 2) || pe.portOpen === true));
                if (r.online !== on) changed = true;
                r.online = on;
                if (!on && r.deviceMac) state.deviceProfiles[r.deviceMac] = snapshotRouteProfile(r);
                continue;
            }
            if (skipOfflineSweep) continue;
            let on = routeOnlineFromScan(id, mac, onlineIds, onlineMacs);
            if (!on && hub?.isDeviceRecentlyActive?.(id, mac)) on = true;
            // 扫描瞬态空列表时不要猛标离线（端口重开会 linked → connected 交替）
            if (!on && devices.length === 0 && scanSeen && !forcedOffMac) {
                on = r.online !== false;
            }
            if (r.online !== on) changed = true;
            r.online = on;
            if (!on && r.deviceMac) state.deviceProfiles[r.deviceMac] = snapshotRouteProfile(r);
        }

        const scanMacs = new Set();
        for (const dev of devices) {
            const m = normalizeMac(deviceMac(dev));
            if (m) scanMacs.add(m);
        }
        if (pruneGhostMidiRoutes(scanMacs, onlineMacs)) changed = true;
        if (pendingOpts.dropAbsent && dropAbsentMidiRoutes(devices, pendingOpts)) changed = true;

        if (ensureDistinctMidiRoutesFromDevices(devices)) changed = true;

    if (!state.routes[VIRTUAL_KEY]) {
            state.routes[VIRTUAL_KEY] = defaultRoute(VIRTUAL_KEY, '电脑键盘', 'virtual', pickChannel(null));
        state.order.push(VIRTUAL_KEY);
        changed = true;
        } else if (state.routes[VIRTUAL_KEY].name === '电脑键盘（虚拟手柄）') {
            state.routes[VIRTUAL_KEY].name = '电脑键盘';
        changed = true;
    }
    state.routes[VIRTUAL_KEY].online = true;

        if (dedupeMidiRouteChannels()) changed = true;

        if (isNativeMidiAvailable() && hub?._openPortsInBackground) {
            const needsOpen = devices.some(
                (d) => isBluetoothMidiEntry(d) && isMidiDeviceOnline(d) && !d.portOpen,
            );
            if (needsOpen) hub._openPortsInBackground();
        }

        if (changed) {
            persistDeviceProfilesFromRoutes();
            saveConfig();
            if (engine.started) {
                applyAllRoutes();
                pushRoutesToNative({ immediate: true });
            } else pushRoutesToNative({ immediate: true });
        } else if (isNativeMidiAvailable() && engine.started) {
            pushRoutesToNative();
        }

        if (isNativeMidiAvailable()) {
            logNativeScanSummary(devices, pendingOpts, state.routes, log);
            logMidiDeviceScanDiagnostics({
                rawNative,
                listInput: raw,
                deduped: devices,
                onlineIds,
                onlineMacs,
                routes: state.routes,
                extra: pendingOpts,
                hub,
                routeOnlineFromScan,
                logFn: log,
            });
        }

    renderDevices();
    renderPiano();
    };

    if (opts.immediate) {
        clearTimeout(syncDevicesTimer);
        run();
        return;
    }
    clearTimeout(syncDevicesTimer);
    syncDevicesTimer = setTimeout(run, 100);
}

function resolveRouteForDeviceId(deviceId) {
    const id = String(deviceId);
    const midiRoutes = () => Object.values(state.routes).filter((r) => r.kind === 'midi');
    const mac = normalizeMac(macFromDeviceId(id));

    if (mac) {
        const byMac = findMidiRouteByMac(mac) || state.routes[`midi:mac:${mac}`];
        if (byMac) return byMac;
    }

    let route = state.routes[`midi:${id}`];
    if (route) return route;

    route = midiRoutes().find((r) => r.deviceId === id);
    if (route) return route;

    const hit = hub?.devices?.find((d) => String(d.id) === id);
    const hitMac = normalizeMac(hit ? deviceMac(hit) : '');
    if (hitMac) {
        const byMac = findMidiRouteByMac(hitMac);
        if (byMac) return byMac;
    }
    return null;
}

/* ------------------------------ 界面渲染 ------------------------------ */

let renderDevicesTimer = null;

/** 用户正在设备卡里选乐器/通道等时，避免整卡重绘把原生下拉收回 */
function deviceListEditing() {
    const wrap = dom.devices;
    if (!wrap) return false;
    const ae = document.activeElement;
    if (ae && wrap.contains(ae)) {
        const tag = ae.tagName;
        if (tag === 'SELECT') return true;
        if (tag === 'INPUT' && ae.classList.contains('label-input')) return true;
    }
    return false;
}

function renderDevices(options = {}) {
    const wrap = dom.devices;
    if (!wrap) return;
    if (!options.force && deviceListEditing()) {
        clearTimeout(renderDevicesTimer);
        renderDevicesTimer = setTimeout(() => renderDevices(options), 280);
        return;
    }
    clearTimeout(renderDevicesTimer);
    wrap.innerHTML = '';
    const keys = state.order.filter((k) => state.routes[k]);
    for (const key of keys) {
        const r = state.routes[key];
        const showOff = r.online === false;
        const hitDev = r.kind === 'midi' && hub?.devices
            ? hub.devices.find((d) => normalizeMac(deviceMac(d)) === normalizeMac(r.deviceMac))
            : null;
        const linking = showOff && hitDev?.btLinked && !hitDev?.portOpen;
        const card = document.createElement('div');
        card.className = `card${showOff ? ' offline' : ''}${state.selected === key ? ' selected' : ''}`;
        card.dataset.key = key;
        card.innerHTML = `
            <div class="card-head">
                <div class="card-title">
                    <span class="dot ${showOff ? 'dot-off' : 'dot-on'}"></span>
                    <input class="label-input" value="${escapeHtml(r.label || r.name || 'MIDI')}" title="自定义名称" />
                    ${r.kind === 'virtual' ? '<span class="tag">虚拟</span>' : ''}
                    ${r.guessBluetooth || r.deviceMac ? '<span class="tag tag-ble">蓝牙</span>' : ''}
                    ${hitDev?.hid ? '<span class="tag" title="蓝牙 HID 键盘式 MIDI（如 MIDI21）">HID</span>' : ''}
                    ${linking ? '<span class="tag">连接中</span>' : ''}
                    ${showOff && !linking ? '<span class="tag tag-off">已断开</span>' : ''}
                </div>
                <div class="card-actions">
                    <label class="switch"><input type="checkbox" data-field="enabled" ${r.enabled ? 'checked' : ''}><span>启用</span></label>
                    <button class="mini" data-act="test">试奏</button>
                    <button class="mini" data-act="select">选中</button>
                </div>
            </div>
            <div class="card-body">
                ${rowSelect('通道', 'channel', channelOptions(r.channel))}
                ${rowInstrument(r)}
                <div class="row"><label>音量</label><input type="range" data-field="volume" min="0" max="1.5" step="0.01" value="${r.volume}"><span class="val">${Math.round(r.volume * 100)}</span></div>
                <div class="row"><label>声像</label><input type="range" data-field="pan" min="-1" max="1" step="0.02" value="${r.pan}"><span class="val">${panLabel(r.pan)}</span></div>
                <div class="row"><label>混响</label><input type="range" data-field="reverb" min="0" max="1" step="0.01" value="${r.reverb}"><span class="val">${Math.round(r.reverb * 100)}</span></div>
                <div class="row"><label>合唱</label><input type="range" data-field="chorus" min="0" max="1" step="0.01" value="${r.chorus}"><span class="val">${Math.round(r.chorus * 100)}</span></div>
                <div class="row"><label>移调</label><input type="range" data-field="transpose" min="-24" max="24" step="1" value="${r.transpose}"><span class="val">${r.transpose > 0 ? '+' : ''}${r.transpose}</span></div>
                <div class="row"><label>力度</label><input type="range" data-field="velocityGain" min="0.2" max="2" step="0.05" value="${r.velocityGain}"><span class="val">×${r.velocityGain.toFixed(2)}</span></div>
                <div class="row">
                    <label>力度曲线</label>
                    <select data-field="velocityCurve">
                        ${['linear', 'soft', 'hard', 'fixed'].map((c) => `<option value="${c}" ${r.velocityCurve === c ? 'selected' : ''}>${{ linear: '线性', soft: '柔和', hard: '强劲', fixed: '固定' }[c]}</option>`).join('')}
                    </select>
                </div>
                <div class="row row-toggles">
                    <label class="chk"><input type="checkbox" data-field="muted" ${r.muted ? 'checked' : ''}>静音</label>
                    <label class="chk"><input type="checkbox" data-field="solo" ${r.solo ? 'checked' : ''}>独奏</label>
                    <label class="chk" title="允许控制器自己切换音色"><input type="checkbox" data-field="allowProgramChange" ${r.allowProgramChange ? 'checked' : ''}>控制器可换音色</label>
                </div>
            </div>
            <div class="card-foot">
                <span class="hint">通道 ${r.channel + 1} · ${r.isDrum ? `Drums（${drumKitChinese(r.drumProgram)}）` : programLabel(r.program)}</span>
                <span class="activity" data-activity></span>
            </div>`;
        wireCard(card, r);
        wrap.appendChild(card);
    }
    if (!keys.length) {
        wrap.innerHTML = '<div class="empty">尚未检测到 MIDI 控制器。请先在系统蓝牙中配对，再点击下方「刷新设备列表」。</div>';
    }
    const midiCards = keys.filter((k) => state.routes[k].kind === 'midi').length;
    if (dom.devCount) {
        dom.devCount.textContent = String(midiCards);
        dom.devCount.classList.toggle('show', midiCards > 0);
    }
}

function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function panLabel(p) {
    if (Math.abs(p) < 0.02) return 'C';
    return `${p < 0 ? 'L' : 'R'}${Math.round(Math.abs(p) * 100)}`;
}

function channelOptions(current) {
    let opts = '';
    for (let c = 0; c < MAX_CHANNELS; c++) {
        const mark = c === 9 ? '（打击乐通道）' : c >= 16 ? '（扩展）' : '';
        opts += `<option value="${c}" ${c === current ? 'selected' : ''}>${c + 1}${mark}</option>`;
    }
    return opts;
}

function rowSelect(label, field, options) {
    return `<div class="row"><label>${label}</label><select data-field="${field}">${options}</select></div>`;
}

function rowInstrument(r) {
    const melodic = engine.presets.filter((p) => !p.isDrum);
    const drums = engine.presets.filter((p) => p.isDrum);
    const drumChecked = r.isDrum ? 'checked' : '';
    let opts = '';
    if (melodic.length) {
        const main = melodic.filter((p) => p.bankMSB === 0).sort((a, b) => a.program - b.program);
        const other = melodic.filter((p) => p.bankMSB !== 0).sort((a, b) => a.bankMSB - b.bankMSB || a.program - b.program);
        if (main.length) opts += `<optgroup label="标准音色">${main.map(presetOption(r, false)).join('')}</optgroup>`;
        if (other.length) opts += `<optgroup label="扩展音色库">${other.map((p) => presetOption(r, false)(p)).join('')}</optgroup>`;
    } else {
        opts = GM_PROGRAMS.map((_, i) => `<option value="0|0|${i}">${programLabel(i)}</option>`).join('');
    }
    let drumOpts = '';
    if (drums.length) {
        drumOpts = drums.sort((a, b) => a.bankMSB - b.bankMSB || a.program - b.program).map((p) => presetOption(r, true)(p)).join('');
    }
    return `
        <div class="row">
            <label>乐器</label>
            <select data-field="instrument">${opts}</select>
        </div>
        <div class="row">
            <label>鼓组</label>
            <select data-field="drumProgram">${drumOpts || '<option value="0">标准鼓组</option>'}</select>
            <label class="chk inline"><input type="checkbox" data-field="isDrum" ${drumChecked}>打击乐</label>
        </div>`;
}

function presetOption(route, isDrum) {
    return (p) => {
        const prefix = p.bankId ? `${p.bankId}|` : '';
        const idx = p.presetIndex != null && p.presetIndex >= 0 ? `|${p.presetIndex}` : '';
        const value = `${prefix}${p.bankMSB}|${p.bankLSB}|${p.program}${idx}`;
        const bankMatch = !p.bankId || route.soundBankId === p.bankId;
        const sel = bankMatch && !isDrum && !route.isDrum && route.bankMSB === p.bankMSB && route.bankLSB === p.bankLSB && route.program === p.program;
        const selD = bankMatch && isDrum && route.isDrum && route.drumProgram === p.program && route.bankMSB === p.bankMSB;
        let label = presetDisplayName(p);
        if (p.bankId && engine.banks.length > 1) {
            const bank = engine.banks.find((b) => b.id === p.bankId)?.name || p.bankId;
            label = `[${bank}] ${label}`;
        }
        return `<option value="${value}" ${sel || selD ? 'selected' : ''}>${escapeHtml(label)}</option>`;
    };
}

function applyInstrumentValue(route, raw) {
    const parts = raw.split('|');
    if (parts.length >= 4 && /^native\d+$/.test(parts[0])) {
        route.soundBankId = parts[0];
        route.bankMSB = Number(parts[1]);
        route.bankLSB = Number(parts[2]);
        route.program = Number(parts[3]);
        route.isDrum = false;
        route.presetIndex = parts.length >= 5 && parts[4] !== '' ? Number(parts[4]) : -1;
        return;
    }
    route.soundBankId = undefined;
    const [msb, lsb, prog] = parts.map(Number);
    route.bankMSB = msb;
    route.bankLSB = lsb;
    route.program = prog;
    route.isDrum = false;
    route.presetIndex = -1;
}

function stepRouteInstrument(route, delta) {
    if (!route || !delta) return;
    if (route.isDrum) {
        route.drumProgram = (route.drumProgram + delta + 128) % 128;
        log(`鼓组：${drumKitChinese(route.drumProgram)}`, 'info');
    } else {
        route.program = (route.program + delta + 128) % 128;
        route.presetIndex = -1;
        log(`乐器：${programLabel(route.program)}`, 'info');
    }
    applyRoute(route);
    saveConfig();
    renderDevices();
}

function onRouteDrumModeChange(route, isDrum) {
    route.isDrum = !!isDrum;
    route.presetIndex = -1;
    if (route.isDrum) {
        if (route.drumProgram == null) route.drumProgram = route.program || 0;
    } else {
        route.bankMSB = 0;
        route.bankLSB = 0;
        if (route.program == null) route.program = 0;
    }
}

function applyDrumValue(route, raw) {
    const parts = raw.split('|');
    if (parts.length >= 4 && /^native\d+$/.test(parts[0])) {
        route.soundBankId = parts[0];
        route.bankMSB = Number(parts[1]);
        route.bankLSB = Number(parts[2]);
        route.drumProgram = Number(parts[3]);
        route.isDrum = true;
        route.presetIndex = parts.length >= 5 && parts[4] !== '' ? Number(parts[4]) : -1;
        return;
    }
    route.soundBankId = undefined;
    route.presetIndex = -1;
    const [msb, lsb, prog] = parts.map(Number);
    route.bankMSB = msb;
    route.bankLSB = lsb;
    route.drumProgram = prog;
    route.isDrum = true;
}

const ROUTE_SELECT_FIELDS = new Set(['instrument', 'drumProgram', 'channel', 'velocityCurve']);

function wireCard(card, route) {
    card.querySelectorAll('[data-field]').forEach((input) => {
        const field = input.dataset.field;
        const isSelect = input.tagName === 'SELECT';
        input.addEventListener('input', () => {
            if (isSelect || ROUTE_SELECT_FIELDS.has(field)) return;
            if (input.type === 'checkbox') {
                if (field === 'isDrum') onRouteDrumModeChange(route, input.checked);
                else route[field] = input.checked;
            }
            else if (typeof route[field] === 'number' || ['volume', 'pan', 'reverb', 'chorus', 'transpose', 'velocityGain'].includes(field)) {
                route[field] = Number(input.value);
            } else route[field] = input.value;
            if (field === 'isDrum') renderDevices();
            applyAllRoutes();
            if (field === 'isDrum') applyRoute(route);
            saveConfig();
            refreshCardValues(card, route);
        });
        input.addEventListener('change', () => {
            if (field === 'instrument') applyInstrumentValue(route, input.value);
            else if (field === 'drumProgram') applyDrumValue(route, input.value);
            else if (field === 'channel') route.channel = Number(input.value);
            else if (field === 'velocityCurve') route.velocityCurve = input.value;
            else if (field === 'isDrum') onRouteDrumModeChange(route, input.checked);
            else if (input.type === 'checkbox') route[field] = input.checked;
            if (ROUTE_SELECT_FIELDS.has(field) || field === 'isDrum') {
                applyAllRoutes();
                applyRoute(route);
                saveConfig();
                refreshCardValues(card, route);
            }
            if (field === 'isDrum') renderDevices({ force: true });
        });
    });
    card.querySelector('.label-input').addEventListener('input', (e) => {
        route.label = e.target.value;
        if (route.deviceMac) state.deviceProfiles[route.deviceMac] = snapshotRouteProfile(route);
        saveConfig();
    });
    card.querySelector('[data-act="test"]').addEventListener('click', () => testRoute(route));
    card.querySelector('[data-act="select"]').addEventListener('click', () => {
        state.selected = route.key;
        renderDevices();
        renderPiano();
    });
}

function refreshCardValues(card, route) {
    const vals = card.querySelectorAll('.row .val');
    const map = [Math.round(route.volume * 100), panLabel(route.pan), Math.round(route.reverb * 100), Math.round(route.chorus * 100), (route.transpose > 0 ? '+' : '') + route.transpose, '×' + route.velocityGain.toFixed(2)];
    vals.forEach((v, i) => { if (map[i] != null) v.textContent = map[i]; });
    const foot = card.querySelector('.card-foot .hint');
    if (foot) {
        foot.textContent = route.isDrum
            ? `通道 ${route.channel + 1} · Drums（${drumKitChinese(route.drumProgram)}）`
            : `通道 ${route.channel + 1} · ${programLabel(route.program)}`;
    }
}

/** 路由移调：0 = 不对键盘音高再做偏移（屏幕琴最低键为 C3） */
function routeMidiNote(route, note) {
    const n = note | 0;
    if (!route || route.isDrum) return Math.max(0, Math.min(127, n));
    return Math.max(0, Math.min(127, n + (route.transpose || 0)));
}

async function testRoute(route) {
    if (!engine.started) { log('请先启动音频引擎', 'warn'); return; }
    await applyRoute(route);
    const notes = route.isDrum ? [38, 42, 46, 49] : [48, 52, 55, 60];
    notes.forEach((n, i) => {
        setTimeout(() => {
            const midi = routeMidiNote(route, n);
            engine.noteOn(route.channel, midi, 100);
            flashActivity(route.key, midi, 100);
            setTimeout(() => engine.noteOff(route.channel, midi), 320);
        }, i * 180);
    });
}

function flashActivity(key, note, velocity) {
    const card = dom.devices.querySelector(`.card[data-key="${cssEscape(key)}"]`);
    if (!card) return;
    const badge = card.querySelector('[data-activity]');
    if (badge) {
        badge.textContent = `${noteName(note)} (${velocity})`;
        badge.classList.add('on');
        clearTimeout(badge._t);
        badge._t = setTimeout(() => { badge.textContent = ''; badge.classList.remove('on'); }, 400);
    }
    const dot = card.querySelector('.dot');
    if (dot) {
        dot.classList.add('flash');
        setTimeout(() => dot.classList.remove('flash'), 160);
    }
}

function cssEscape(s) {
    return String(s).replace(/["\\]/g, '\\$&');
}

/* ------------------------------ 虚拟钢琴 ------------------------------ */

const PIANO_START = 48;
const PIANO_END = 84;
const BLACK_KEYS = [1, 3, 6, 8, 10];

/** 竖屏：三排钢琴（与横屏同款琴键，仅叠成三行）；横屏：单条 */
function pianoLayoutMode() {
    if (typeof document === 'undefined') return 'keyboard';
    return document.documentElement.dataset.orient === 'portrait' ? 'jianpu' : 'keyboard';
}

/** 竖屏三排：每排一个八度 C–B（上 C5 / 中 C4 / 下 C3） */
const PORTRAIT_OCTAVES = [72, 60, 48];
const PIANO_OCT_MIN = -2;
const PIANO_OCT_MAX = 3;
/** 屏幕键盘整体移调（八度）；竖屏三排与横屏条同步 */
let pianoOctaveShift = 0;

function portraitOctaveStarts() {
    const shift = pianoOctaveShift * 12;
    return PORTRAIT_OCTAVES.map((n) => Math.max(0, Math.min(116, n + shift)));
}

function pianoLayoutKey() {
    if (pianoLayoutMode() === 'jianpu') return `jianpu-${pianoOctaveShift}`;
    const [start, end] = pianoKeyboardRange();
    return `kb-${start}-${end}`;
}

/** 横屏钢琴条音域 */
function pianoKeyboardRange() {
    const narrow = typeof window !== 'undefined' && window.innerWidth < 760;
    const [baseStart, baseEnd] = narrow ? [48, 72] : [PIANO_START, PIANO_END];
    const shift = pianoOctaveShift * 12;
    return [
        Math.max(0, Math.min(127, baseStart + shift)),
        Math.max(0, Math.min(127, baseEnd + shift)),
    ];
}

function shiftPianoOctave(delta) {
    const next = Math.max(PIANO_OCT_MIN, Math.min(PIANO_OCT_MAX, pianoOctaveShift + delta));
    if (next === pianoOctaveShift) return;
    pianoOctaveShift = next;
    pianoLayoutCache = '';
    renderPiano();
}

/** @deprecated 保留旧名供外部调试 */
function pianoRange() {
    return pianoKeyboardRange();
}

/** pointerId -> { note, el, routeKey, channel }：支持多点触控与滑奏 */
const pianoActive = new Map();
/** pointerId -> 滑奏延迟 noteOff 的 timer（抬手时需全部 flush，避免余音） */
const pianoGlidePending = new Map();
let pianoBound = false;

function ensureVirtualRoute() {
    if (!state.routes[VIRTUAL_KEY]) {
        state.routes[VIRTUAL_KEY] = defaultRoute(VIRTUAL_KEY, '电脑键盘', 'virtual', pickChannel(null));
        state.order.push(VIRTUAL_KEY);
    } else if (state.routes[VIRTUAL_KEY].name === '电脑键盘（虚拟手柄）') {
        state.routes[VIRTUAL_KEY].name = '电脑键盘';
    }
    state.routes[VIRTUAL_KEY].online = true;
}

/** 未选择设备时回落到虚拟手柄通道，保证屏幕键盘始终能发声 */
function currentPianoRoute() {
    if (state.selected && state.routes[state.selected]) return state.routes[state.selected];
    ensureVirtualRoute();
    return state.routes[VIRTUAL_KEY] || null;
}

function keyElementAt(x, y) {
    const target = document.elementFromPoint(x, y);
    return target && target.closest ? target.closest('.pkey') : null;
}

/** 滑奏时每个音的最短时长：直连 JNI 时可略短，减少拖泥带水 */
function glideNoteMs() {
    return engine?.native && nativePianoBridge() ? 28 : 70;
}

function flushGlidePending(pointerId, includeCurrent = null) {
    const list = pianoGlidePending.get(pointerId);
    if (list) {
        for (const t of list) clearTimeout(t.id);
        pianoGlidePending.delete(pointerId);
        for (const t of list) {
            try { engine.noteOff(t.channel, t.note); } catch { /* 忽略 */ }
        }
    }
    if (includeCurrent) {
        try { engine.noteOff(includeCurrent.channel, includeCurrent.note); } catch { /* 忽略 */ }
    }
}

function scheduleGlideNoteOff(pointerId, channel, note) {
    const id = setTimeout(() => {
        const list = pianoGlidePending.get(pointerId);
        if (list) {
            const i = list.findIndex((t) => t.id === id);
            if (i >= 0) list.splice(i, 1);
            if (!list.length) pianoGlidePending.delete(pointerId);
        }
        try { engine.noteOff(channel, note); } catch { /* 忽略 */ }
    }, glideNoteMs());
    if (!pianoGlidePending.has(pointerId)) pianoGlidePending.set(pointerId, []);
    pianoGlidePending.get(pointerId).push({ id, channel, note });
}

function pianoPress(pointerId, keyEl, velocity = 100) {
    if (!keyEl) return;
    if (!engine.started) {
        // 触摸/点击本身就是用户手势，移动端可直接借它启动音频引擎
        ensureEngine();
        return;
    }
    const route = currentPianoRoute();
    if (!route) return;
    const prev = pianoActive.get(pointerId);
    if (prev && prev.el === keyEl) return;
    if (prev) pianoRelease(pointerId, true); // 滑奏换键：延迟一点再停，保证前一个音听得到
    const note = routeMidiNote(route, Number(keyEl.dataset.note));
    // 快速滑回同一音高时会叠第二层 noteOn，旧 noteOff 又被跳过 → 余音嗡嗡
    engine.noteOff(route.channel, note);
    engine.noteOn(route.channel, note, velocity);
    keyEl.classList.add('active');
    pianoActive.set(pointerId, { note, el: keyEl, routeKey: route.key, channel: route.channel });
    flashActivity(route.key, note, velocity);
}

function pianoRelease(pointerId, glide = false) {
    const a = pianoActive.get(pointerId);
    if (!a) return;
    pianoActive.delete(pointerId);
    a.el.classList.remove('active');
    if (glide) scheduleGlideNoteOff(pointerId, a.channel, a.note);
    else flushGlidePending(pointerId, a);
}

function releaseAllPiano() {
    for (const id of [...pianoGlidePending.keys()]) flushGlidePending(id);
    for (const id of [...pianoActive.keys()]) pianoRelease(id);
}

/** pointerId -> 上一次坐标，用于补齐快速滑动时被合并掉的中间点 */
const pianoLastPoint = new Map();

/** 移动到某点：先补采样再落点，避免快速滑动跳音 */
function pianoMoveTo(pointerId, x, y, isFirst = false) {
    const box = dom.piano.getBoundingClientRect();
    const tol = 8;
    if (x < box.left - tol || x > box.right + tol || y < box.top - tol || y > box.bottom + tol) {
        pianoLastPoint.delete(pointerId);
        pianoRelease(pointerId);
        return;
    }
    const keyEl = keyElementAt(x, y);
    if (!keyEl) return; // 琴键之间的缝隙：保持当前音，避免中间断一下
    if (!isFirst) {
        const last = pianoLastPoint.get(pointerId);
        if (last) {
            const dx = x - last.x;
            const dy = y - last.y;
            const steps = Math.min(24, Math.floor(Math.hypot(dx, dy) / 6));
            for (let i = 1; i <= steps; i++) {
                const t = i / (steps + 1);
                const mid = keyElementAt(last.x + dx * t, last.y + dy * t);
                if (mid && mid !== keyEl) pianoPress(pointerId, mid);
            }
        }
    }
    pianoLastPoint.set(pointerId, { x, y });
    pianoPress(pointerId, keyEl);
}

/**
 * 事件绑在琴键容器上：
 * - pointerdown 后捕获指针，pointermove 时按坐标找新琴键，实现鼠标/手指滑奏（轮指）
 * - pointercancel / lostpointercapture 一并释放，避免移动端滚动导致音符卡住
 */
function bindPiano() {
    if (pianoBound) return;
    pianoBound = true;
    const piano = dom.piano;
    piano.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        const keyEl = (e.target.closest ? e.target.closest('.pkey') : null) || keyElementAt(e.clientX, e.clientY);
        if (!keyEl) return;
        try { piano.setPointerCapture(e.pointerId); } catch { /* 忽略 */ }
        pianoLastPoint.set(e.pointerId, { x: e.clientX, y: e.clientY });
        pianoPress(e.pointerId, keyEl);
    });
    piano.addEventListener('pointermove', (e) => {
        if (!pianoActive.has(e.pointerId)) return;
        // 浏览器会把高频移动合并成一个事件，取回被合并的中间点，避免快速轮指跳音
        let points = [e];
        if (typeof e.getCoalescedEvents === 'function') {
            const raw = e.getCoalescedEvents();
            if (raw && raw.length) points = raw;
        }
        for (const p of points) pianoMoveTo(e.pointerId, p.clientX, p.clientY);
    });
    for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
        piano.addEventListener(type, (e) => {
            pianoLastPoint.delete(e.pointerId);
            pianoRelease(e.pointerId);
            if (pianoGlidePending.has(e.pointerId)) flushGlidePending(e.pointerId);
        });
    }
    piano.addEventListener('contextmenu', (e) => e.preventDefault());
    window.addEventListener('blur', releaseAllPiano);
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') releaseAllPiano();
    });
    let lastLayoutKey = pianoLayoutKey();
    const onResize = () => {
        const now = pianoLayoutKey();
        if (now !== lastLayoutKey) {
            lastLayoutKey = now;
            renderPiano();
        }
    };
    window.addEventListener('resize', onResize);
    window.addEventListener('orientationchange', () => setTimeout(onResize, 200));
}

let pianoLayoutCache = '';

/** 与横屏完全相同的琴键 DOM（白/黑键 + 底部音名角标） */
function appendPianoKeys(container, start, end) {
        const whites = [];
        for (let n = start; n <= end; n++) if (!BLACK_KEYS.includes(n % 12)) whites.push(n);
        const w = 100 / whites.length;
        let whiteIndex = 0;
        for (let n = start; n <= end; n++) {
            const isBlack = BLACK_KEYS.includes(n % 12);
            const key = document.createElement('div');
            key.className = `pkey ${isBlack ? 'black' : 'white'}`;
            key.dataset.note = n;
        key.title = noteName(n);
            if (isBlack) {
                key.style.left = `calc(${whiteIndex * w}% - var(--bw) / 2)`;
            } else {
                whiteIndex++;
            }
        key.innerHTML = `<span class="pk-label">${noteNameOnKey(n)}</span>`;
        container.appendChild(key);
    }
}

function renderPianoKeyboard(piano, start, end) {
    piano.classList.remove('jianpu');
    piano.innerHTML = '';
    appendPianoKeys(piano, start, end);
}

function renderPianoJianpu(piano) {
    piano.classList.add('jianpu');
    piano.innerHTML = '';
    for (const start of portraitOctaveStarts()) {
        const strip = document.createElement('div');
        strip.className = 'piano-bar';
        appendPianoKeys(strip, start, start + 11);
        piano.appendChild(strip);
    }
}

function renderPiano() {
    const piano = dom.piano;
    const layoutKey = pianoLayoutKey();
    if (layoutKey !== pianoLayoutCache) {
        releaseAllPiano();
        pianoLayoutCache = layoutKey;
        if (pianoLayoutMode() === 'jianpu') {
            renderPianoJianpu(piano);
        } else {
            const [start, end] = pianoKeyboardRange();
            renderPianoKeyboard(piano, start, end);
        }
        bindPiano();
    }
    if (pianoLayoutMode() === 'jianpu') {
        scheduleSyncJianpuPianoMetrics();
    }
}

/* ------------------------------ 音源管理 ------------------------------ */

function bankPersistKey(b) {
    if (!b) return '';
    const path = (b.path && String(b.path).trim()) || '';
    return path || b.name || b.id;
}

/** 上次枚举的音色列表缓存：下次启动在 SF3 解析完成前先刷新乐器下拉 */
async function saveBankPresetCache() {
    if (!engine?.native || !engine.presets?.length) return;
    const cache = (await apiGet('bankPresetCache')) || {};
    const strip = ({ name, bankMSB, bankLSB, program, isDrum, presetIndex }) => ({
        name, bankMSB, bankLSB, program, isDrum, presetIndex,
    });
    const byBank = new Map();
    for (const p of engine.presets) {
        if (!byBank.has(p.bankId)) byBank.set(p.bankId, []);
        byBank.get(p.bankId).push(strip(p));
    }
    for (const b of engine.banks) {
        const key = bankPersistKey(b);
        if (!key) continue;
        const presets = byBank.get(b.id);
        if (presets?.length) cache[key] = { v: 1, presets };
    }
    await apiSet('bankPresetCache', cache);
}

async function primePresetsFromCache(refs) {
    if (!engine?.native) return false;
    const cache = await apiGet('bankPresetCache');
    if (!cache || typeof cache !== 'object') return false;
    const merged = [];
    const builtin = engine.banks[0];
    if (builtin) {
        const k = bankPersistKey(builtin);
        const entry = cache[k];
        if (entry?.presets?.length) {
            for (const p of entry.presets) merged.push({ ...p, bankId: 'native0' });
        }
    }
    let idx = 1;
    for (const ref of refs) {
        if (!ref?.path) continue;
        const entry = cache[ref.path];
        if (entry?.presets?.length) {
            const bankId = `native${idx}`;
            for (const p of entry.presets) merged.push({ ...p, bankId });
        }
        idx++;
    }
    if (!merged.length) return false;
    applyBankIgnoredFromState();
    const ignoredIds = new Set(engine.banks.filter((b) => b.ignored).map((b) => b.id));
    engine.presets = merged.filter((p) => !ignoredIds.has(p.bankId));
    engine.emit('presets', engine.presets);
    renderBanks();
    renderDevices();
    return true;
}

function activeBankCount() {
    return engine.banks.filter((b) => !b.ignored).length;
}

function applyBankIgnoredFromState() {
    const ign = state.bankIgnored || {};
    for (const b of engine.banks) {
        const key = bankPersistKey(b);
        b.ignored = !!(key && ign[key]);
        if (engine.bankMeta && engine.native) {
            const m = String(b.id).match(/^native(\d+)$/);
            if (m) engine.bankMeta[parseInt(m[1], 10)].ignored = b.ignored;
        }
    }
}

async function applyBankActiveState() {
    applyBankIgnoredFromState();
    if (typeof engine.applyActiveBanks === 'function') {
        const r = engine.applyActiveBanks();
        if (r && typeof r.then === 'function') await r;
    } else if (typeof engine.setBankOrder === 'function') {
        const r = engine.setBankOrder(engine.banks.map((b) => b.id));
        if (r && typeof r.then === 'function') await r;
    }
    applyAllRoutes();
}

async function toggleBankIgnore(bankId) {
    const b = engine.banks.find((x) => x.id === bankId);
    if (!b) return;
    const next = !b.ignored;
    if (next && activeBankCount() <= 1) {
        log('至少保留一个生效音源', 'warn');
        return;
    }
    const key = bankPersistKey(b);
    if (engine.setBankIgnored) await engine.setBankIgnored(bankId, next);
    else {
        b.ignored = next;
        if (engine.applyActiveBanks) engine.applyActiveBanks();
        else engine.setBankOrder?.(engine.banks.map((x) => x.id));
    }
    if (next && key) state.bankIgnored[key] = true;
    else if (key) delete state.bankIgnored[key];
    saveConfig();
    applyAllRoutes();
    renderBanks();
    renderDevices();
    log(next ? `已忽略音源：${b.name}` : `已恢复音源：${b.name}`, 'ok');
}

function renderBanks() {
    const list = engine.banks;
    dom.bankList.innerHTML = '';
    const activeN = activeBankCount();
    list.forEach((b, i) => {
        const item = document.createElement('div');
        item.className = `bank-item${b.ignored ? ' is-ignored' : ''}`;
        const ignoreLabel = b.ignored ? '恢复' : '忽略';
        const ignoreTitle = b.ignored ? '取消忽略，重新参与匹配与发声' : '忽略：不发声、不出现在乐器列表';
        const cantIgnore = !b.ignored && activeN <= 1;
        item.innerHTML = `
            <span class="bank-name">${escapeHtml(b.name)}${b.builtin ? ' <span class="tag">内置</span>' : ''}${b.ignored ? ' <span class="tag tag-muted">已忽略</span>' : ''}</span>
            <span class="bank-ops">
                <button class="mini" data-act="up" ${i === 0 ? 'disabled' : ''}>↑</button>
                <button class="mini" data-act="down" ${i === list.length - 1 ? 'disabled' : ''}>↓</button>
                <button class="mini" data-act="ignore" title="${ignoreTitle}" ${cantIgnore ? 'disabled' : ''}>${ignoreLabel}</button>
                <button class="mini danger" data-act="del" ${list.length <= 1 ? 'disabled' : ''}>移除</button>
            </span>`;
        item.querySelector('[data-act="up"]').addEventListener('click', () => moveBank(i, -1));
        item.querySelector('[data-act="down"]').addEventListener('click', () => moveBank(i, 1));
        item.querySelector('[data-act="ignore"]').addEventListener('click', () => { toggleBankIgnore(b.id); });
        item.querySelector('[data-act="del"]').addEventListener('click', async () => {
            const key = bankPersistKey(b);
            if (key) delete state.bankIgnored[key];
            if (b.path && !b.builtin) {
                const refs = (await apiGet('bankRefs')) || [];
                await apiSet('bankRefs', refs.filter((r) => r.path !== b.path));
            }
            saveConfig();
            engine.removeBank(b.id).then(() => { renderBanks(); renderDevices(); });
        });
        dom.bankList.appendChild(item);
    });
    const ignoredN = list.length - activeN;
    const toneHint = ignoredN ? `（${ignoredN} 个已忽略）` : '';
    dom.bankCount.textContent = `${list.length} 个音源 · ${activeN} 个生效 · ${engine.presets.length} 个可用音色${toneHint}`;
}

async function moveBank(i, dir) {
    const list = [...engine.banks];
    const j = i + dir;
    if (j < 0 || j >= list.length) return;
    [list[i], list[j]] = [list[j], list[i]];
    engine.banks = list;
    const orderPromise = engine.setBankOrder(list.map((b) => b.id));
    if (orderPromise && typeof orderPromise.then === 'function') await orderPromise;
    renderBanks();
}

async function addBankFile(name, arrayBuffer, builtin = false, filePath = '') {
    const payload = engine.native && filePath ? filePath : arrayBuffer;
    const id = await engine.addBank(payload, name);
    const bank = engine.banks.find((b) => b.id === id);
    if (bank) {
        bank.builtin = builtin;
        if (bank.path == null && filePath) bank.path = filePath;
        applyBankIgnoredFromState();
        await applyBankActiveState();
    }
    renderBanks();
    renderDevices();
    await saveBankRef({ name, path: filePath }, builtin);
    log(`已载入音源：${name}`, 'ok');
}

async function saveBankRef(ref, builtin) {
    if (builtin || !ref.path) return;
    const refs = (await apiGet('bankRefs')) || [];
    if (!refs.some((r) => r.path === ref.path)) refs.push(ref);
    await apiSet('bankRefs', refs);
}

/* ------------------------------ 配置持久化 ------------------------------ */

let saveTimer = null;
function saveConfig() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(async () => {
        persistDeviceProfilesFromRoutes();
        await apiSet('config', {
            routes: state.routes,
            order: state.order,
            deviceProfiles: state.deviceProfiles,
            master: state.master,
            keyboardEnabled: state.keyboardEnabled,
            selected: state.selected,
            bankIgnored: state.bankIgnored,
        });
    }, 400);
}

async function apiGet(key) {
    try { return await storeGet(key); } catch { return null; }
}

async function apiSet(key, value) {
    try { await storeSet(key, value); } catch { /* 忽略 */ }
}

function importLegacyRouteProfiles(routes) {
    if (!routes) return;
    for (const r of Object.values(routes)) {
        if (!r || r.kind !== 'midi') continue;
        const mac = normalizeMac(r.deviceMac) || macFromDeviceId(r.deviceId) || macFromDeviceId(r.key);
        if (mac) {
            state.deviceProfiles[mac] = {
                ...state.deviceProfiles[mac],
                ...snapshotRouteProfile(r),
            };
        }
    }
}

async function loadConfig() {
    const cfg = await apiGet('config');
    if (!cfg) return;
    if (cfg.routes) state.routes = cfg.routes;
    if (cfg.order) state.order = cfg.order;
    if (cfg.deviceProfiles) state.deviceProfiles = cfg.deviceProfiles;
    importLegacyRouteProfiles(cfg.routes);
    if (dedupeMidiRouteChannels()) saveConfig();
    if (cfg.master) state.master = cfg.master;
    if (state.master.lowLatency == null) state.master.lowLatency = true;
    if (cfg.keyboardEnabled != null) state.keyboardEnabled = cfg.keyboardEnabled;
    if (cfg.selected) state.selected = cfg.selected;
    if (cfg.bankIgnored && typeof cfg.bankIgnored === 'object') state.bankIgnored = cfg.bankIgnored;
}

/* ------------------------------ 启动流程 ------------------------------ */

async function ensureEngine(retry = false) {
    if (engine.started) { if (engine.ctx) await engine.ctx.resume(); return; }
    dom.btnStart.disabled = true;
    try {
        await engine.start({ lowLatency: state.master.lowLatency !== false });
        engine.setMasterVolume(state.master.volume);
        engine.setVoiceCap(state.master.voiceCap);
        dom.startOverlay.classList.add('hidden');
        dom.btnStart.disabled = false;
        updateStatus();
        const info = engine.latencyInfo;
        log(engine.native
            ? `原生合成已启动（AAudio ${engine.sampleRate} Hz，周期约 ${engine.latencyMs} ms，输出队列约 ${engine.outputBufferMs} ms）`
            : `音频引擎已启动（${engine.sampleRate} Hz，缓冲 ${Math.round((info.base || 0) * 1000)} ms / 输出 ${Math.round((info.output || 0) * 1000)} ms${engine.lowLatency ? '，低延迟模式' : ''}）`, 'ok');
        log(REF_PITCH_LOG, 'info');
        if (engine.native && isMobile() && nativePianoBridge()) {
            log('屏幕钢琴：直连原生发声', 'ok');
        }
        if (engine.native && engine.outputBufferMs >= 60) {
            log(`输出队列 ${engine.outputBufferMs} ms 偏大（周期约 ${engine.latencyMs} ms），可试有线耳机或机身扬声器`, 'warn');
        }
        if (!engine.native) {
            const builtin = await getBuiltinSoundfont();
            if (builtin && builtin.data) {
                const ab = toArrayBuffer(builtin.data);
                await addBankFile(builtin.name || '内置音源', ab, true);
            } else {
                log('未找到内置音源，请通过「载入音源」导入 .sf2/.sf3/.dls 文件', 'warn');
            }
            await restoreExternalBanks();
        } else {
            const refs = (await apiGet('bankRefs')) || [];
            if (refs.length) log('正在恢复外置音源（SF3 首次解析较慢，请稍候）…', 'info');
            await restoreNativeBanks();
        }
        await applyBankActiveState();
        await saveBankPresetCache();
        updateStatus();
        void connectMidi();
    } catch (e) {
        // 原生合成不可用（老设备 / 缺 AAudio / 音源缺失）时回退到 WebAudio，保证能发声
        if (!retry && engine.native) {
            log(`原生合成不可用（${e.message}），回退 WebAudio + spessasynth`, 'warn');
            try {
                swapEngine(await createWebSynthEngine());
            return ensureEngine(true);
            } catch (e2) {
                log(`Web 合成回退失败：${e2.message}`, 'error');
            }
        }
        log(`启动失败：${e.message}`, 'error');
        dom.btnStart.disabled = false;
    }
}

async function restoreExternalBanks() {
    const refs = (await apiGet('bankRefs')) || [];
    const paths = refs.map((r) => r.path).filter(Boolean);
    if (!paths.length) return;
    const files = await loadSoundfontPaths(paths);
    for (const f of files || []) {
        try {
            await engine.addBank(toArrayBuffer(f.data), f.name);
        } catch (e) {
            log(`恢复音源失败：${f.name}（${e.message}）`, 'warn');
        }
    }
    applyBankIgnoredFromState();
    await applyBankActiveState();
    renderBanks();
}

/** Android 原生：按上次保存的本地路径重新 loadBank（文件在应用私有目录） */
async function restoreNativeBanks() {
    const refs = (await apiGet('bankRefs')) || [];
    applyBankIgnoredFromState();
    if (!refs.length) {
        renderBanks();
        return;
    }
    await primePresetsFromCache(refs);
    let n = 0;
    const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
    for (const ref of refs) {
        if (!ref.path) continue;
        const name = ref.name || String(ref.path).split('/').pop() || '音源';
        try {
            const id = await engine.addBank(ref.path, name, { refreshPresets: false });
            const bank = engine.banks.find((b) => b.id === id);
            if (bank) bank.path = ref.path;
            n++;
        } catch (e) {
            log(`恢复音源失败：${name}（${e.message}）`, 'warn');
        }
    }
    applyBankIgnoredFromState();
    if (n > 0) {
        const ms = Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0);
        log(`已恢复 ${n} 个外置音源（解析 ${ms} ms）`, 'ok');
    }
    renderBanks();
    renderDevices();
}

function toArrayBuffer(data) {
    if (data instanceof ArrayBuffer) return data;
    if (data && data.buffer instanceof ArrayBuffer) return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
    return new Uint8Array(data).buffer;
}

async function connectMidi(opts = {}) {
    try {
        await hub.connect(opts);
        state.midiReady = true;
        if (dom.midiStatus) {
        dom.midiStatus.textContent = `MIDI 就绪${hub.sysex ? '（含 SysEx）' : ''}`;
        dom.midiStatus.className = 'ok';
        }
    } catch (e) {
        if (dom.midiStatus) {
        dom.midiStatus.textContent = `MIDI 不可用：${e.message}`;
        dom.midiStatus.className = 'warn';
        }
        log(`MIDI 初始化失败：${e.message}`, 'warn');
    }
    syncHubDevices({ immediate: true });
}

function updateStatus() {
    dom.statRate.textContent = `${engine.sampleRate} Hz`;
    const lat = engine.latencyMs;
    if (engine.native) {
        const queue = engine.outputBufferMs || 0;
        dom.statLatency.textContent = `${lat} ms`;
        dom.statLatency.title = queue > 0 && queue !== lat
            ? `HAL 周期约 ${lat} ms；AAudio 输出队列约 ${queue} ms`
            : `HAL 周期约 ${lat} ms`;
    } else {
        dom.statLatency.textContent = `${lat} ms`;
        dom.statLatency.title = 'WebAudio 报告的输出延迟';
    }
    dom.statVoices.textContent = String(engine.voiceCount);
}

/* ------------------------------ 事件绑定 ------------------------------ */

/* ------------------------------ 分页 ------------------------------ */

const TABS = ['play', 'devices', 'sound', 'more'];

function showTab(name) {
    const tab = TABS.includes(name) ? name : 'play';
    document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === tab));
    document.querySelectorAll('.tab-pane').forEach((p) => p.classList.toggle('active', p.id === `pane-${tab}`));
    try { localStorage.setItem('uiTab', tab); } catch { /* 忽略 */ }
    liveJianpu?.syncVisible();
}

function bindTabs() {
    dom.tabs.addEventListener('click', (e) => {
        const btn = e.target.closest ? e.target.closest('.tab') : null;
        if (btn) showTab(btn.dataset.tab);
    });
    let saved = 'play';
    try { saved = localStorage.getItem('uiTab') || 'play'; } catch { /* 忽略 */ }
    showTab(saved);
}

const RESCAN_LABEL = '刷新设备列表';

function resetRescanButton() {
    const btn = dom.btnRescan;
    if (!btn) return;
    btn.disabled = false;
    btn.textContent = RESCAN_LABEL;
}

function logRescanResult() {
    state.midiReady = true;
    const n = hub.devices.length;
    if (n) {
        log(`已刷新，当前 ${n} 个 MIDI 设备`, 'ok');
        for (const d of hub.devices) log(`  · ${describeDevice(d)} · ${d.state || '?'}`, 'info');
    } else if (isElectron()) {
        log('未发现 MIDI 设备。Windows：确认蓝牙里已连接；若系统有设备但此处仍为空，可安装 KORG BLE-MIDI 驱动或 Microsoft Store 的「MIDIberry」桥接后再刷新', 'warn');
    } else if (!isElectron() && !isNativeMidiAvailable()) {
        log('未发现 MIDI 设备。请先在系统蓝牙里配对，再用 Chrome/Edge 打开本页并点「刷新」；局域网访问需 HTTPS（npm run web:https）', 'warn');
    } else {
        log('未发现 MIDI 设备', 'warn');
    }
}

/** 仅「刷新手柄列表」按钮：不改按钮文案、不禁用，避免卡在「正在读取…」类状态 */
function rescanMidiDevices() {
    resetRescanButton();
    if (!hub.available) {
        log('当前环境不支持 Web MIDI（PC 请使用本应用安装版或 Chrome/Edge）', 'error');
        return;
    }
    if (!engine.started) {
        log('请先点击「启动音频引擎」，再刷新 MIDI 设备', 'warn');
    }
    log(isNativeMidiAvailable() ? '正在刷新设备列表（见下方日志）…' : '正在刷新 MIDI 设备…', 'info');
    midiTrace('ui-rescan-click');

    void (async () => {
        try {
            if (isNativeMidiAvailable() && typeof hub.refreshList === 'function') {
                await Promise.race([
                    hub.refreshList(),
                    new Promise((_, reject) => {
                        setTimeout(() => reject(new Error('读列表超时（30s）')), 30000);
                    }),
                ]);
            } else if (isNativeMidiAvailable()) {
                await Promise.race([
                    hub.refresh?.(),
                    new Promise((_, reject) => {
                        setTimeout(() => reject(new Error('读列表超时（30s）')), 30000);
                    }),
                ]);
                if (typeof hub.rescan === 'function') {
                    void Promise.resolve(hub.rescan({ quick: true })).catch((e) => {
                        log(`MIDI 扫描：${e.message}`, 'warn');
                    });
                }
            } else {
                await Promise.race([
                    hub.rescan(),
                    new Promise((_, reject) => {
                        setTimeout(() => reject(new Error('刷新超时（12s）')), 12000);
                    }),
                ]);
            }
            if (isElectronDesktopMidiAvailable()) {
                try {
                    const rt = await window.api.midiListDevices();
                    log(`系统 MIDI 输入端口（WinMM）：${rt.length} 个`, rt.length ? 'ok' : 'info');
                } catch { /* 忽略 */ }
            }
            if (!isNativeMidiAvailable()) {
                syncHubDevices({ dropAbsent: true, immediate: true });
            }
            midiTrace('ui-rescan-click-done');
            logRescanResult();
        } catch (e) {
            state.midiReady = false;
            log(`刷新失败：${e.message}`, 'error');
            if (isElectron()) {
                log('若从未授权 MIDI，请先点「启动音频引擎」并在系统弹窗中选择允许', 'info');
            }
        } finally {
            resetRescanButton();
        }
    })();
}

function releasePlayedNote(ch, note) {
    try { engine.noteOff(ch, note); } catch { /* 忽略 */ }
}

function onAppBackgrounded() {
    onPlaybackVisibility(true);
    if (isPlaying()) {
        abortPerformancePlayback();
        updateRecUi();
    }
        releaseAllPiano();
}

/** 用户中止 MIDI 回放：逐音抬起 + 全通道静音，清掉练习轨静音时漏发的 Off */
function abortPerformancePlayback() {
    stopPlayback(releasePlayedNote);
    try {
        if (engine?.started && typeof engine.stopAll === 'function') engine.stopAll();
    } catch { /* 忽略 */ }
    reconcileEngineAfterPlayback();
}

/** 只缩放播放音符的力度，不写总音量，也不写通道音量 */
let playbackVolume = 100;

function performancePlayLoopOn() {
    const el = document.getElementById('rec-play-loop');
    return !!(el && el.checked);
}

function playbackVelocity(value) {
    const vel = Math.round((value & 127) * playbackVolume / 100);
    return Math.max(0, Math.min(127, vel));
}

function applyRecordedProgramPatch(ch, patch, { via = 'tape' } = {}) {
    if (!engine || !patch?.ready) return;
    const c = ch | 0;
    const bank = ((patch.msb & 127) << 7) | (patch.lsb & 127);
    const prog = patch.program & 127;
    if (engine?.native) {
        const bridge = nativePianoBridge();
        if (bridge?.setChannelProgram) {
            bridge.setChannelProgram(c, prog, !!patch.drum, bank);
            markPlaybackProgramApplied(c, patch);
            return;
        }
    }
    if (typeof engine.applyRoute === 'function') {
        engine.applyRoute({
            channel: c,
            program: patch.drum ? 0 : (patch.program & 127),
            drumProgram: patch.program & 127,
            isDrum: !!patch.drum,
            bankMSB: patch.msb & 127,
            bankLSB: patch.lsb & 127,
            volume: 1,
            pan: 0,
            reverb: 0.3,
            chorus: 0.15,
            transpose: 0,
            muted: false,
        });
    } else if (typeof engine.programChange === 'function') {
        if (typeof engine.controllerChange === 'function') {
            engine.controllerChange(c, 0, patch.msb & 127);
            engine.controllerChange(c, 32, patch.lsb & 127);
        }
        engine.programChange(c, prog, !!patch.drum, bank);
    }
    markPlaybackProgramApplied(c, patch);
}

function performRecordedEvent(e) {
    if (!engine || !engine.started) return;
    const trackMuted = isPlaybackMutedForEvent(e);
    const smfTape = isPlaybackSmfTapeActive();
    const playCh = smfTape ? (e.ch | 0) : playbackChannelForEvent(e);
    enterPlaybackSink();
    try {
        if (e.type === 0x90 && e.b > 0) {
            if (!smfTape) {
                const layerProg = takePlaybackLayerProgramForNote(e);
                if (layerProg?.patch?.ready) {
                    applyRecordedProgramPatch(layerProg.ch, layerProg.patch, { via: 'noteOn' });
                }
            }
            const vel = playbackVelocity(e.b);
            if (!trackMuted) {
                engine.noteOff(playCh, e.a);
                if (vel > 0) engine.noteOn(playCh, e.a, vel);
            }
        } else if (e.type === 0x80 || (e.type === 0x90 && e.b === 0)) {
            engine.noteOff(playCh, e.a);
        } else if (e.type === 0xc0 && !smfTape && skipTapeProgramChangeDuringPlayback(e)) {
            return;
        } else if (e.type === 0xb0 && typeof engine.controllerChange === 'function') {
            if (e.a === 7 || e.a === 11) return;
            engine.controllerChange(playCh, e.a, e.b);
        } else if (e.type === 0xe0 && typeof engine.pitchWheel === 'function') {
            engine.pitchWheel(playCh, ((e.b & 127) << 7) | (e.a & 127));
        } else if (e.type === 0xc0 && typeof engine.programChange === 'function') {
            const bank = ((e.bank?.msb & 127) << 7) | (e.bank?.lsb & 127);
            engine.programChange(playCh, e.a, !!e.drum, bank);
            markPlaybackProgramFromEvent(e, e.bank?.msb ?? 0, e.bank?.lsb ?? 0);
        }
    } finally {
        leavePlaybackSink();
    }
}

function clockText(ms) {
    const s = Math.max(0, Math.round((ms || 0) / 1000));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

let recUiTimer = 0;
let playheadRaf = 0;

function stopPlayheadRaf() {
    if (!playheadRaf) return;
    cancelAnimationFrame(playheadRaf);
    playheadRaf = 0;
}

function runPlayheadRaf() {
    stopPlayheadRaf();
    const tick = () => {
        if (!isCapturing() && !isPlaying()) {
            playheadRaf = 0;
            return;
        }
        const ms = isOverdubCapturing()
            ? recordingElapsedMs()
            : isPlaying()
              ? playbackElapsedMs()
              : isCapturing()
                ? recordingElapsedMs()
                : 0;
        liveJianpu?.setPlayheadMs(ms, { autoPage: true });
        playheadRaf = requestAnimationFrame(tick);
    };
    playheadRaf = requestAnimationFrame(tick);
}

function updateRecUi() {
    const btnRec = document.getElementById('btn-rec');
    const btnPlayRec = document.getElementById('btn-rec-play-rec');
    const btnPlay = document.getElementById('btn-rec-play');
    const btnExport = document.getElementById('btn-rec-export');
    const status = document.getElementById('rec-status');
    if (!btnRec || !btnPlay || !btnExport || !status) return;
    const recording = isCapturing();
    const playing = isPlaying();
    const overdub = isOverdubCapturing();
    btnRec.textContent = recording ? '停止' : '录制';
    const blockPlay = recording && !overdub;
    const canPlay = hasPlaybackSource() || playing;
    btnPlay.disabled = blockPlay || (!canPlay && !playing);
    btnPlay.textContent = playing ? '停止播放' : '播放';
    if (btnPlayRec) {
        btnPlayRec.disabled = !hasPlaybackSource() || (recording && !overdub) || playing;
    }
    btnExport.disabled = recording || playing || !hasPerformance();
    const btnClear = document.getElementById('btn-rec-clear');
    if (btnClear) btnClear.disabled = recording || playing || !hasPerformance();
    if (recording && overdub) {
        const recT = recordingElapsedMs();
        if (playing) {
            const playT = playbackElapsedMs();
            const loopHint = performancePlayLoopOn() ? ' · 循环' : '';
            status.textContent = `边播边录${loopHint} · 播 ${clockText(playT)} · 录 ${clockText(recT)}（可停播，录继续）`;
        } else {
            status.textContent = `录制中 ${clockText(recT)}（播放已停，可随时再点播放）`;
        }
        scheduleLiveJianpuRefresh();
        if (!playheadRaf) runPlayheadRaf();
    } else if (recording) {
        const elapsed = recordingElapsedMs();
        status.textContent = `录制中 ${clockText(elapsed)}`;
        scheduleLiveJianpuRefresh();
        if (!playheadRaf) runPlayheadRaf();
    } else if (playing) {
        const elapsed = playbackElapsedMs();
        const loopHint = performancePlayLoopOn() ? ' · 循环' : '';
        status.textContent = `播放中${loopHint} ${clockText(elapsed)} / ${clockText(performanceDurationMs())}`;
        if (!playheadRaf) runPlayheadRaf();
    }
    else if (hasPerformance()) status.textContent = `已记录 ${clockText(performanceDurationMs())}，可播放或导出 MIDI`;
    else status.textContent = '未录制';
    if ((recording || playing) && !recUiTimer) recUiTimer = setInterval(updateRecUi, 250);
    else if (!recording && !playing) {
        stopPlayheadRaf();
        if (recUiTimer) {
            clearInterval(recUiTimer);
            recUiTimer = 0;
        }
    }
    if (!recording && jianpuLiveRefreshTimer) {
        clearTimeout(jianpuLiveRefreshTimer);
        jianpuLiveRefreshTimer = 0;
    }
}

function midiExportOptions() {
    if (!liveJianpu?.hasMutedTracks()) return {};
    return { mutedTrackIds: liveJianpu.getMutedTrackIds() };
}

async function savePerformanceFile(filename) {
    const safeName = sanitizeMidiFilename(filename);
    const exp = midiExportOptions();
    try {
        if (isElectron() && window.api && typeof window.api.saveMidiFile === 'function') {
            const filePath = await window.api.saveMidiFile(safeName, toMidiBytes(exp));
            log(`已保存到 ${filePath}`, 'ok');
            return;
        }
        const synth = nativeSynthPlugin();
        if (synth && typeof synth.saveMidi === 'function') {
            const res = await synth.saveMidi({ filename: safeName, data: midiFileBase64(exp) });
            if (res && res.path) {
                log(`已保存到 ${res.path}`, 'ok');
                return;
            }
        }
        downloadMidiFile(safeName);
        log(`已交给系统下载。请到「下载」文件夹找 ${safeName}`, 'ok');
    } catch (err) {
        log(`导出失败：${err && err.message ? err.message : err}`, 'error');
    }
}

function bindPerformance() {
    const btnRec = document.getElementById('btn-rec');
    const btnPlay = document.getElementById('btn-rec-play');
    const btnExport = document.getElementById('btn-rec-export');
    const btnImport = document.getElementById('btn-rec-import');
    const btnClear = document.getElementById('btn-rec-clear');
    const vol = document.getElementById('rec-volume');
    const volVal = document.getElementById('rec-volume-val');
    if (!btnRec || !btnPlay || !btnExport || !btnImport) return;
    if (vol) {
        vol.addEventListener('input', () => {
            playbackVolume = Number(vol.value);
            if (volVal) volVal.textContent = String(playbackVolume);
        });
    }
    btnRec.addEventListener('click', (ev) => {
        if (isPlaying() && !isCapturing()) {
            abortPerformancePlayback();
        }
        if (isCapturing()) {
            const wasOverdub = isOverdubCapturing();
            stopRecording();
            restoreRecordedLayerProgramsOnEngine();
            if (wasOverdub && isPlaying()) abortPerformancePlayback();
            if (jianpuLiveRefreshTimer) {
                clearTimeout(jianpuLiveRefreshTimer);
                jianpuLiveRefreshTimer = 0;
            }
            refreshJianpuScore();
            liveJianpu?.resetPlaybackCursor();
            log(wasOverdub ? '同步录制已结束' : '演奏记录已停止', 'ok');
        } else {
            if (!engine.started) {
                log('请先启动音频引擎，再录制', 'warn');
                updateRecUi();
                return;
            }
            const routes = state.order.map((k) => state.routes[k]).filter(Boolean);
            const stack = hasPerformance() && !ev.shiftKey;
            if (stack) {
                startRecording(routes, { append: true });
                restoreRecordedLayerProgramsOnEngine();
                syncAllEngineRoutes();
                liveJianpu?.resetPlaybackCursor({ skipRender: true });
                refreshJianpuScore({ live: true });
                log('已加新轨（不播伴奏）；跟拍请用「播放并录制」', 'info');
            } else {
                startRecording(routes);
                liveJianpu?.resetPlaybackCursor({ skipRender: true });
                refreshJianpuScore({ live: true });
                log(ev.shiftKey && hasPerformance()
                    ? '已清空，全新录制（Shift+录制）'
                    : '开始录制演奏（MIDI，不录音频）', 'info');
            }
        }
        updateRecUi();
    });
    const loopChk = document.getElementById('rec-play-loop');
    if (loopChk) {
        loopChk.addEventListener('change', () => {
            if (hasPerformance() || isCapturing()) refreshJianpuScore({ live: isCapturing() });
        });
    }
    const startPlaybackSession = (logMsg) => {
        const loop = performancePlayLoopOn();
        refreshJianpuScore({ live: isCapturing() });
        if (willPlayAccompanimentAsSmfTape()) {
            if (isOverdubCapturing()) primeOverdubMonitorRouteOnly();
        } else {
            restoreRecordedLayerProgramsOnEngine();
            if (isOverdubCapturing()) syncAllEngineRoutes();
        }
        showTab('play');
        liveJianpu?.resetPlaybackCursor();
        playPerformance(
            performRecordedEvent,
            () => {
                reconcileEngineAfterPlayback();
                if (isOverdubCapturing()) {
                    log('播放已结束，录制仍在进行', 'info');
                    refreshJianpuScore({ live: true });
                    updateRecUi();
                    return;
                }
                liveJianpu?.resetPlaybackCursor();
                log(logMsg || '播放结束', 'info');
                updateRecUi();
            },
            {
                noteAudible: (e) => !isPlaybackMutedForEvent(e),
                loop,
            },
        );
        updateRecUi();
    };

    const btnPlayRec = document.getElementById('btn-rec-play-rec');
    if (btnPlayRec) {
        btnPlayRec.addEventListener('click', () => {
            if (isCapturing()) return;
            if (isPlaying()) {
                log('请先停止当前播放', 'warn');
                return;
            }
            if (!engine.started) {
                log('请先启动音频引擎', 'warn');
                return;
            }
            if (!hasPerformance()) {
                log('请先录一轨（如节拍/引导），再用「播放并录制」', 'warn');
                return;
            }
            const routes = state.order.map((k) => state.routes[k]).filter(Boolean);
            startRecording(routes, { append: true });
            liveJianpu?.resetPlaybackCursor({ skipRender: true });
            refreshJianpuScore({ live: true });
            const loop = performancePlayLoopOn();
            if (loop) log('播放并录制（循环伴奏）', 'info');
            else log('播放并录制', 'info');
            startPlaybackSession('播放结束');
        });
    }

    btnPlay.addEventListener('click', () => {
        if (isCapturing() && !isOverdubCapturing()) return;
        if (isPlaying()) {
            abortPerformancePlayback();
            if (isOverdubCapturing()) {
                log('播放已停止，录制继续', 'info');
            } else {
                liveJianpu?.resetPlaybackCursor();
            }
            updateRecUi();
            return;
        }
        if (!engine.started) {
            log('请先启动音频引擎，再播放', 'warn');
            return;
        }
        if (!hasPlaybackSource()) return;
        const loop = performancePlayLoopOn();
        if (isOverdubCapturing()) {
            log(loop ? '循环播放伴奏（录制继续）' : '播放伴奏（播完不停录）', 'info');
        } else {
            log(loop ? '循环播放' : '播放：点左侧轨名可静音该轨', 'info');
        }
        startPlaybackSession('播放结束');
    });
    btnExport.addEventListener('click', () => {
        if (!hasPerformance() || isCapturing() || isPlaying()) return;
        const layers = recordingLayerExportSummary(getPerformanceEvents());
        if (layers.length > 1) {
            log(`导出多轨 MIDI（${layers.length} 轨）：${layers.join('、')}`, 'info');
        }
        const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
        savePerformanceFile(`演奏-${stamp}.mid`);
    });
    btnImport.addEventListener('click', () => {
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = '.mid,.midi,audio/midi';
        input.addEventListener('change', async () => {
            const file = input.files && input.files[0];
            if (!file) return;
            if (midiImportBusy) {
                log('正在处理上一首 MIDI，请稍候', 'warn');
                return;
            }
            midiImportBusy = true;
            try {
                if (isCapturing()) stopRecording();
                if (isPlaying()) abortPerformancePlayback();
                if (jianpuLiveRefreshTimer) {
                    clearTimeout(jianpuLiveRefreshTimer);
                    jianpuLiveRefreshTimer = 0;
                }
                liveJianpu?.resetPlaybackCursor({ skipRender: true });
                log(`正在读取 ${file.name}…`, 'info');
                const buf = await file.arrayBuffer();
                await nextFrame();
                const parsed = parseMidi(buf);
                loadPerformance(parsed);
                log('正在打开简谱（按页加载）…', 'info');
                await nextFrame();
                refreshJianpuScore();
                log(`已导入 ${file.name}（已替换当前演奏数据）`, 'ok');
            } catch (err) {
                log(`导入失败：${err.message}`, 'error');
            } finally {
                midiImportBusy = false;
                updateRecUi();
            }
        });
        input.click();
    });
    if (btnClear) {
        btnClear.addEventListener('click', () => {
            if (isCapturing() || isPlaying()) {
                log('请先停止录制或播放', 'warn');
                updateRecUi();
                return;
            }
            if (!hasPerformance()) return;
            clearPerformanceSession();
            abortPerformancePlayback();
            if (jianpuLiveRefreshTimer) {
                clearTimeout(jianpuLiveRefreshTimer);
                jianpuLiveRefreshTimer = 0;
            }
            liveJianpu?.clearScore();
            liveJianpu?.resetPlaybackCursor();
            renderPracticeTrackPicker();
            restoreRecordedLayerProgramsOnEngine();
            syncAllEngineRoutes();
            log('已清除演奏数据（录制与导入）', 'ok');
            updateRecUi();
        });
    }
    updateRecUi();
    if (hasPerformance()) refreshJianpuScore();
    else renderPracticeTrackPicker();
}

function bindUI() {
    bindTabs();
    dom.btnStart.addEventListener('click', () => ensureEngine());
    dom.btnRescan.addEventListener('click', () => rescanMidiDevices());
    resetRescanButton();
    if (dom.btnOctDown) dom.btnOctDown.addEventListener('click', () => shiftPianoOctave(-1));
    if (dom.btnOctUp) dom.btnOctUp.addEventListener('click', () => shiftPianoOctave(1));
    if (dom.btnPianoFold) {
        const pane = document.getElementById('pane-play');
        const syncFoldUi = () => {
            const collapsed = pane?.classList.contains('piano-collapsed');
            dom.btnPianoFold.textContent = collapsed ? '钢琴 ▲' : '钢琴 ▼';
            dom.btnPianoFold.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
            dom.btnPianoFold.title = collapsed ? '展开钢琴' : '收起钢琴';
        };
        dom.btnPianoFold.addEventListener('click', () => {
            pane?.classList.toggle('piano-collapsed');
            syncFoldUi();
            scheduleSyncJianpuPianoMetrics();
            renderPiano();
            liveJianpu?.refitViewport();
        });
        syncFoldUi();
    }
    dom.btnLoadBank.addEventListener('click', async () => {
        const files = await openSoundfont();
        if (!files || !files.length) return;
        for (const f of files) {
            try {
                await addBankFile(f.name, toArrayBuffer(f.data), false, f.path || '');
            } catch (e) {
                log(`载入失败 ${f.name}：${e.message}`, 'error');
            }
        }
    });
    dom.masterVolume.addEventListener('input', () => {
        state.master.volume = Number(dom.masterVolume.value);
        engine.setMasterVolume(state.master.volume);
        dom.masterVolumeVal.textContent = Math.round(state.master.volume * 100);
        saveConfig();
    });
    dom.voiceCap.addEventListener('input', () => {
        state.master.voiceCap = Number(dom.voiceCap.value);
        engine.setVoiceCap(state.master.voiceCap);
        dom.voiceCapVal.textContent = state.master.voiceCap;
        saveConfig();
    });
    dom.lowLatency.addEventListener('change', () => {
        state.master.lowLatency = dom.lowLatency.checked;
        saveConfig();
        log(`低延迟模式：${state.master.lowLatency ? '开' : '关'}（重启音频引擎后生效）`, 'info');
    });
    dom.kbdToggle.addEventListener('change', () => {
        state.keyboardEnabled = dom.kbdToggle.checked;
        vkb.setEnabled(state.keyboardEnabled);
        saveConfig();
    });
    dom.btnReset.addEventListener('click', () => {
        if (isPlaying()) stopPlayback();
        engine.reset();
        applyAllRoutes();
        updateRecUi();
        log('合成器已复位', 'info');
    });
    bindPerformance();

    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') onAppBackgrounded();
        else onPlaybackVisibility(false);
    });
    window.addEventListener('pagehide', () => onAppBackgrounded());
    window.addEventListener('sf2-app-background', () => onAppBackgrounded());

    // 拖拽载入音源
    window.addEventListener('dragover', (e) => { e.preventDefault(); document.body.classList.add('dropping'); });
    window.addEventListener('dragleave', () => document.body.classList.remove('dropping'));
    window.addEventListener('drop', async (e) => {
        e.preventDefault();
        document.body.classList.remove('dropping');
        if (!engine.started) { log('请先启动音频引擎', 'warn'); return; }
        for (const file of e.dataTransfer.files) {
            try {
                await addBankFile(file.name, await file.arrayBuffer(), false);
            } catch (err) {
                log(`载入失败 ${file.name}：${err.message}`, 'error');
            }
        }
    });
}

/* ------------------------------ 初始化 ------------------------------ */

export async function startApp() {
    await initRuntime();
    await main();
}

async function main() {
    installNoteLeakGuard(engine, (msg) => log(msg, 'info'));
    installPerformanceCapture(engine);
    setResolveRouteForCapture((ch) => routeForChannel(ch | 0));
    setLiveRouteProgramHook((ch) => {
        const route = routeForChannel(ch | 0);
        if (route) ensureLiveRouteProgram(route, applyRecordedProgramPatch);
    });
    setLiveRouteForRouteHook((route) => {
        if (route) ensureLiveRouteProgram(route, applyRecordedProgramPatch);
    });
    const ids = ['btn-start', 'start-overlay', 'status-audio', 'audio-dot', 'master-volume', 'master-volume-val',
        'voice-cap', 'voice-cap-val', 'bank-list', 'bank-count', 'btn-load-bank', 'device-list', 'btn-rescan',
        'btn-reset', 'kbd-toggle', 'piano', 'btn-oct-down', 'btn-oct-up', 'btn-piano-fold',
        'stat-rate', 'stat-latency',
        'stat-voices', 'log', 'app-version', 'low-latency', 'tabs', 'dev-count'];
    ids.forEach((id) => { dom[camel(id)] = el(id); });
    dom.devices = el('device-list');
    dom.devices?.addEventListener('focusout', (e) => {
        const t = e.target;
        if (!t?.matches?.('select[data-field], .label-input')) return;
        clearTimeout(renderDevicesTimer);
        renderDevicesTimer = setTimeout(() => renderDevices(), 100);
    }, true);

    bindUI();

    hub.resolveRoute = (deviceId) => resolveRouteForDeviceId(deviceId);
    hub.onDevices = (list, extra = {}) => syncDevices(list, {
        ...extra,
        immediate: true,
        rawNative: extra.rawNative ?? list,
        dropAbsent: !!(extra.dropAbsent || extra.disconnectedMac),
    });
    hub.onRawMidi = (deviceId, deviceMacHint) => {
        claimOrUpdateRouteFromMidiDevice(deviceId, deviceMacHint);
    };
    hub.onActivity = (deviceId, info) => {
        const route = resolveRouteForDeviceId(deviceId)
            || claimOrUpdateRouteFromMidiDevice(deviceId);
        if (!route) return;
        if (route.kind === 'midi' && route.online === false) {
            route.online = true;
            pushRoutesToNative();
        }
        flashActivity(route.key, info.note, info.velocity);
    };
    hub.onError = (e) => log(`MIDI 错误：${e.message}`, 'error');
    if (MIDI_DEBUG) setMidiDebugSink((line) => log(line, 'info'));

    if (isNativeMidiAvailable() && typeof hub.requestBluetoothPermissionsAtLaunch === 'function') {
        setTimeout(() => {
            hub.requestBluetoothPermissionsAtLaunch().catch((e) => {
                log(`蓝牙权限：${e.message}`, 'warn');
            });
        }, 400);
    }

    vkb.resolveRoute = () => state.routes[VIRTUAL_KEY] || null;
    vkb.onTransposeChange = (delta) => {
        const route = state.routes[VIRTUAL_KEY];
        if (!route) return;
        route.transpose = Math.max(-24, Math.min(24, (route.transpose || 0) + delta));
        applyAllRoutes();
        saveConfig();
        renderDevices();
        vkb.releaseAll();
    };
    vkb.onInstrumentChange = (delta) => {
        const route = state.routes[VIRTUAL_KEY];
        if (!route) return;
        stepRouteInstrument(route, delta);
        vkb.releaseAll();
    };
    vkb.onActivity = (info) => {
        if (info.transposeDelta != null || info.instrumentDelta != null) return;
        flashActivity(VIRTUAL_KEY, info.note, info.velocity);
    };
    vkb.setEnabled(true);
    vkb.attach();
    dom.kbdToggle.checked = true;

    engine.on('presets', () => {
        renderDevices();
        renderBanks();
        void saveBankPresetCache();
    });
    engine.on('bankError', (e) => log(`音源解析失败：${e && e.message}`, 'error'));
    engine.on('started', () => {
        dom.statusAudio.textContent = '运行中';
        dom.statusAudio.className = 'ok';
        if (dom.audioDot) dom.audioDot.className = 'dot dot-on';
    });

    await loadConfig();
    if (state.master.voiceCap > 128) state.master.voiceCap = 128;
    if (state.master.voiceCap < 32) state.master.voiceCap = 32;
    const liveRoot = document.getElementById('live-jianpu');
    liveJianpu = liveRoot ? new LiveJianpuPanel(liveRoot) : null;
    if (liveJianpu) {
        liveJianpu.setPianoMetricsHook(() => scheduleSyncJianpuPianoMetrics());
        liveJianpu.syncVisible();
        let lastJianpuOrient = document.documentElement.dataset.orient || '';
        window.addEventListener('layout-change', (ev) => {
            const orient = ev.detail?.orient || document.documentElement.dataset.orient || '';
            liveJianpu.syncVisible();
            const pane = document.getElementById('pane-play');
            if (orient === 'portrait') pane?.classList.remove('piano-collapsed');
            if (dom.btnPianoFold && pane) {
                const collapsed = pane.classList.contains('piano-collapsed');
                dom.btnPianoFold.textContent = collapsed ? '钢琴 ▲' : '钢琴 ▼';
                dom.btnPianoFold.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
                dom.btnPianoFold.title = collapsed ? '展开钢琴' : '收起钢琴';
            }
            if (orient === 'landscape' && lastJianpuOrient !== 'landscape' && hasPerformance()) {
                refreshJianpuScore();
            }
            lastJianpuOrient = orient;
            scheduleSyncJianpuPianoMetrics();
            renderPiano();
        });
        window.addEventListener('orientationchange', () => {
            setTimeout(() => {
                liveJianpu.syncVisible();
                if (document.documentElement.dataset.orient === 'landscape' && hasPerformance()) {
                    refreshJianpuScore();
                }
            }, 280);
        });
    }
    initLayout(() => renderPiano());
    // 手机 / 平板 CPU 有限，复音过多会导致欠载与卡顿
    if (!state.master.tuned) {
        const tier = tierFromWidth(window.innerWidth);
        if (tier === 'phone' || isMobile()) {
        if (state.master.voiceCap > 96) state.master.voiceCap = 64;
        } else if (tier === 'tablet' && state.master.voiceCap > 128) {
            state.master.voiceCap = 96;
        }
        state.master.tuned = true;
    }
    dom.masterVolume.value = state.master.volume;
    dom.masterVolumeVal.textContent = Math.round(state.master.volume * 100);
    dom.voiceCap.value = state.master.voiceCap;
    dom.voiceCapVal.textContent = state.master.voiceCap;
    dom.lowLatency.checked = state.master.lowLatency !== false;
    dom.kbdToggle.checked = state.keyboardEnabled;

    try {
        const info = await getInfo();
        if (isElectron()) {
            document.documentElement.classList.add('electron', `platform-${info.platform}`);
        }
        const cap = typeof window !== 'undefined' ? window.Capacitor : null;
        if (cap && typeof cap.isNativePlatform === 'function' && cap.isNativePlatform()) {
            const plat = typeof cap.getPlatform === 'function' ? cap.getPlatform() : 'native';
            document.documentElement.classList.add('native-app', `platform-${plat}`);
        }
        dom.appVersion.textContent = info.version ? `v${info.version}` : '';
        if (!info.hasBuiltin) log('未检测到内置音源（assets/soundfonts），启动时可手动载入 SF2', 'warn');
        if (info.desktopMidi) log('Windows 桌面 MIDI：使用主进程端口枚举（Web MIDI 蓝牙常为空时仍可能列出设备）', 'info');
        if (!isElectron()) {
            const cap = typeof window !== 'undefined' ? window.Capacitor : null;
            const nativeApp = cap && typeof cap.isNativePlatform === 'function' && cap.isNativePlatform();
            if (!nativeApp) document.documentElement.classList.add('web-app');
            if (info.platform === 'browser' || info.platform === 'mobile-browser') {
                log('Web 版：Chrome/Edge 支持 Web MIDI（含蓝牙）；配置保存在本机浏览器', 'info');
            }
            if (info.secureContext === false) log('当前非安全上下文（需 HTTPS 或 localhost），Web MIDI 不可用', 'warn');
            if (!info.webMidi) log('当前浏览器不支持 Web MIDI（如 iOS Safari），可使用电脑键盘/屏幕键盘演奏', 'warn');
        }
        const nativeCap =
            cap && typeof cap.isNativePlatform === 'function' && cap.isNativePlatform();
        if (nativeCap || isMobile() || tierFromWidth(window.innerWidth) !== 'desktop') {
            bindKeepAwakeLifecycle(true);
        }
        if (isNativeMidiAvailable() && /HarmonyOS|OpenHarmony|ArkWeb/i.test(navigator.userAgent)) {
            log('鸿蒙设备：蓝牙手柄若显示灰色，请在系统蓝牙中确认已连接后点「刷新设备列表」；卓易通兼容层若仍无法演奏，可改用 Chrome 打开 Web 版（GitHub Pages）。', 'info');
        }
    } catch (e) {
        log(`读取应用信息失败：${e.message}`, 'warn');
    }

    // 尚未连上设备时也渲染已保存的路由
    syncDevices([]);
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState !== 'visible' || !state.midiReady) return;
        if (isNativeMidiAvailable()) {
            Promise.resolve(hub.rescan?.({ quick: true })).catch(() => {});
        } else if (isElectronDesktopMidiAvailable()) {
            Promise.resolve(hub.refresh?.()).catch(() => {});
        }
    });
    setInterval(updateStatus, 500);
    // 便于调试 / 自动化测试
    window.__ensemble = {
        engine,
        hub,
        vkb,
        state,
        pianoActive,
        pianoPress,
        pianoRelease,
        renderPiano,
        showTab,
        liveJianpu,
        applyRoute,
        performance: {
            startRecording,
            stopRecording,
            getPerformanceEvents,
            recordingLayerProgramSnapshot,
            isOverdubCapturing,
            playPerformance,
        },
    };
}

function camel(id) {
    return id.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
}
