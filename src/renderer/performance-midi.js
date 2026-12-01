/**
 * 演奏记录：标准 MIDI 文件（.mid），只记音符 / 控键 / 音色，不录音频。
 * 多出来的通道（超过 16）写在分轨名称 ch-N 里，本应用导入时能还原。
 */
import { transformVelocity } from './midi.js';
import {
    captureLayerForRoute,
    captureMidiChannelForLayer,
    isMultiControllerCaptureActive,
    multiControllerActiveLayers,
    programSeedEventsForLayer,
    resetMultiControllerCapture,
} from './multi-controller-capture.js';
import { recordingPlaybackLikeSmf, syncRecordingToSmfTracks } from './recording-smf-sync.js';
import {
    beginPlaybackProgramGuards,
    captureChannelForLayer,
    clearLayerFrameworkState,
    endPlaybackProgramGuards,
    eventRecLayer,
    expandLayerTiledPlayback,
    forEachLayerProgramPatch,
    invalidatePlaybackProgramOnChannel,
    layerJianpuId,
    listUsesRecordingLayers,
    markPlaybackProgramApplied,
    markPlaybackProgramFromEvent,
    planLayerStart,
    recordingLayerIsDrum,
    recordingLayerProgramSnapshot,
    recordingLayerTrackName,
    setMonitorChannel,
    getMonitorChannel,
    stampNoteInstrument,
    syncFrozenFromEvents,
    takePlaybackLayerProgramForNote,
    buildLayerProgramPatches,
    alignNoteChannelsToLayerPatches,
    playbackChannelForEvent,
    skipTapeProgramChangeDuringPlayback,
} from './recording-layers.js';

export {
    eventRecLayer,
    layerJianpuId,
    beginPlaybackProgramGuards,
    endPlaybackProgramGuards,
    takePlaybackLayerProgramForNote,
    playbackChannelForEvent,
    skipTapeProgramChangeDuringPlayback,
    forEachLayerProgramPatch,
    markPlaybackProgramApplied,
    markPlaybackProgramFromEvent,
    invalidatePlaybackProgramOnChannel,
    recordingLayerProgramSnapshot,
    recordingLayerTrackName,
    recordingLayerIsDrum,
} from './recording-layers.js';

export { getMonitorChannel as overdubLiveCaptureChannel } from './recording-layers.js';
export { recordingPlaybackLikeSmf, syncRecordingToSmfTracks } from './recording-smf-sync.js';

const PPQ = 480;
const DEFAULT_USPQ = 500000;

/** 已废弃：请用 layerJianpuId */
export const JIANPU_LIVE_REC_ID = 'live-rec';

const wrapped = new WeakSet();
let currentCaptureLayer = 0;
let capturing = false;
/** 叠加录制：保留已有 MIDI，与播放时间轴对齐 */
let captureAppend = false;
let suppress = false;
let startedAt = 0;
let seq = 0;
/** @type {object[]} 合并后的演奏数据（导出 / 空闲态） */
let events = [];
/** 播放槽：叠加录制时仅用于回放的上一次内容 */
/** @type {null | object[]} */
let playbackSlot = null;
/** 录制槽：叠加录制时本次新写入 */
/** @type {null | object[]} */
let captureSlot = null;
/** 导入的多轨 SMF（录制数据为 false） */
let importedSmfMultiTrack = false;
const held = new Set();
const lastProgram = new Map();
let playTimer = 0;
let playNotes = [];
let playGen = 0;
let playStarted = 0;
/** 正在由回放调度发 MIDI（与现场录入区分） */
let playbackSinkDepth = 0;
/** 边播边录：单调主时间轴 */
let overdubMasterPlayBaseMs = 0;
let overdubGapWallStart = 0;
/** 循环播放（录制时按圈铺开当前轨；长度=已录层最长） */
let activePlayLoop = false;
let playLoopLengthMs = 0;
let overdubLoopPass = 0;
let overdubLoopLengthMs = 0;
let overdubGapOffsetInPassMs = 0;
/** 本次 playPerformance 的时间轴是否按 SMF 磁带播（与 playbackSlot/base 一致，不含正在录的半成品轨） */
let playbackSmfTapeActive = false;
const LOOP_LEN_MIN_MS = 400;

export function isPlaybackSmfTapeActive() {
    return playbackSmfTapeActive;
}

/** 即将播放的时间轴是否为已同步的 SMF 磁带（伴奏槽或全量 events） */
export function willPlayAccompanimentAsSmfTape() {
    const base = playbackSlot?.length ? playbackSlot : events;
    return base.length > 0 && recordingPlaybackLikeSmf(base);
}

export function enterPlaybackSink() {
    playbackSinkDepth++;
}

export function leavePlaybackSink() {
    playbackSinkDepth = Math.max(0, playbackSinkDepth - 1);
}

/** 循环一周长度：已录层（不含正在录的层）各轨最长末端对齐 */
export function playbackLoopLengthMs(source) {
    const list = source || [];
    let max = 0;
    for (const e of list) {
        if (isOverdubCapturing() && eventRecLayer(e) === currentCaptureLayer) continue;
        const end = e.ms | 0;
        if (end > max) max = end;
    }
    return Math.max(max, LOOP_LEN_MIN_MS);
}

/** 简谱循环铺开：与播放循环对齐的周长（边播边录优先用已冻结槽） */
export function jianpuLoopTileSyncMs(events) {
    if (isOverdubCapturing() && overdubLoopLengthMs > 0) return overdubLoopLengthMs;
    return playbackLoopLengthMs(events);
}

function layerIdFromJianpuTrack(id) {
    const m = /^layer-(\d+)$/.exec(String(id || ''));
    return m ? (Number(m[1]) | 0) : null;
}

function trkFromJianpuTrackId(id) {
    const m = /^t-(\d+)$/.exec(String(id || ''));
    return m ? (Number(m[1]) | 0) : null;
}

/** 单轨 SMF 上各通道的循环周期（与 layerLoopPeriodMs 同类） */
export function trkLoopPeriodMs(events, trk) {
    const want = trk | 0;
    let ownMax = 0;
    for (const e of events || []) {
        if (e.trk == null || (e.trk | 0) !== want) continue;
        if (e.type === 0x90 && e.b > 0) {
            const ms = e.ms | 0;
            if (ms > ownMax) ownMax = ms;
        }
    }
    return Math.max(ownMax + 120, LOOP_LEN_MIN_MS);
}

/**
 * 循环播放时按 SMF 轨号平铺短轨（与 expandLayerTiledPlayback 对齐）。
 */
function expandSmfTrkTiledPlayback(list, loopLen, skipTrk = -1) {
    if (loopLen <= 0 || !list?.length) return list;
    const periodCache = new Map();
    const out = [];
    for (const e of list) {
        const t = e.trk != null ? (e.trk | 0) : -1;
        if (t < 0 || t === (skipTrk | 0)) {
            out.push(e);
            continue;
        }
        if (!periodCache.has(t)) periodCache.set(t, trkLoopPeriodMs(list, t));
        const period = periodCache.get(t);
        if (period >= loopLen - 8) {
            out.push(e);
            continue;
        }
        const baseMs = e.ms | 0;
        let k = 0;
        let ms = baseMs;
        let dup = 0;
        while (ms < loopLen) {
            if (dup === 0) out.push(e);
            else out.push({ ...e, ms, ord: (e.ord | 0) + dup });
            dup += 1;
            k += 1;
            ms = baseMs + k * period;
        }
    }
    out.sort((a, b) => a.ms - b.ms || (a.ord | 0) - (b.ord | 0));
    return out;
}

/**
 * 外部 Type-0 / 单轨多通道：按通道拆成与 App 导出一致的多 trk，避免简谱全挤在轨 1。
 * @param {object[]} list
 */
function normalizeSmfTracksAfterImport(list) {
    if (!list?.length) return list;
    const src = list.map((e) => ({ ...e }));
    const noteOns = src.filter((e) => e.type === 0x90 && e.b > 0);
    if (!noteOns.length) return src;
    const trks = new Set();
    for (const e of noteOns) {
        if (e.trk != null) trks.add(e.trk | 0);
    }
    if (trks.size > 1) return src;
    const chFirst = new Map();
    for (const e of noteOns) {
        const ch = e.ch | 0;
        if (!chFirst.has(ch)) chFirst.set(ch, e.ms | 0);
    }
    const chs = [...chFirst.keys()].sort((a, b) => {
        const ta = chFirst.get(a) | 0;
        const tb = chFirst.get(b) | 0;
        if (ta !== tb) return ta - tb;
        if (a === 9) return -1;
        if (b === 9) return 1;
        return a - b;
    });
    if (chs.length <= 1) return src;
    const chToTrk = new Map();
    chs.forEach((ch, i) => chToTrk.set(ch, i));
    for (const e of src) {
        const ch = e.ch | 0;
        if (!chToTrk.has(ch)) continue;
        e.trk = chToTrk.get(ch);
        const drum = !!(e.drum || ch === 9);
        const named = (e.trkName || '').trim();
        if (!named) {
            e.trkName = channelLabel(ch, drum);
        }
    }
    return src;
}

/**
 * 已完成录制层 / SMF 轨每轨循环周期（简谱横向平铺）；excludeTrackId 为 t-N 或 layer-N。
 */
export function computeJianpuLoopTilePeriods(events, trackMetas, excludeTrackId = null) {
    const list = resolvedPerformanceList(events);
    const map = new Map();
    for (const t of trackMetas || []) {
        if (excludeTrackId && t.id === excludeTrackId) continue;
        const trk = t.trk != null ? (t.trk | 0) : trkFromJianpuTrackId(t.id);
        if (trk != null && (t.trk != null || trkFromJianpuTrackId(t.id) != null)) {
            let ownMax = -1;
            for (const e of list) {
                if (e.trk == null || (e.trk | 0) !== trk) continue;
                if (e.type !== 0x90 || e.b <= 0) continue;
                ownMax = Math.max(ownMax, e.ms | 0);
            }
            if (ownMax < 0) continue;
            map.set(t.id, Math.max(ownMax + 120, LOOP_LEN_MIN_MS));
            continue;
        }
        const layer = t.recLayer != null ? (t.recLayer | 0) : layerIdFromJianpuTrack(t.id);
        if (layer == null || layer < 0) continue;
        let ownMax = -1;
        for (const e of list) {
            if (eventRecLayer(e) !== layer) continue;
            if (e.type !== 0x90 || e.b <= 0) continue;
            ownMax = Math.max(ownMax, e.ms | 0);
        }
        if (ownMax < 0) continue;
        const period = Math.max(ownMax + 120, LOOP_LEN_MIN_MS);
        map.set(t.id, period);
    }
    return map;
}

function overdubMasterMsNow() {
    if (isOverdubCapturing() && activePlayLoop && overdubLoopLengthMs > 0) {
        const loopLen = overdubLoopLengthMs;
        if (playing) {
            return overdubLoopPass * loopLen + Math.max(0, playbackTimelineMs());
        }
        if (overdubGapWallStart) {
            return overdubLoopPass * loopLen + overdubGapOffsetInPassMs
                + Math.max(0, performance.now() - overdubGapWallStart);
        }
        return Math.max(0, performance.now() - startedAt);
    }
    if (playing) {
        return overdubMasterPlayBaseMs + Math.max(0, playbackTimelineMs());
    }
    if (overdubGapWallStart) {
        return overdubMasterPlayBaseMs + Math.max(0, performance.now() - overdubGapWallStart);
    }
    return Math.max(0, performance.now() - startedAt);
}

function syncOverdubMasterBeforePlay() {
    if (!isOverdubCapturing()) return;
    if (activePlayLoop && overdubLoopLengthMs > 0) {
        overdubLoopPass = 0;
        overdubGapOffsetInPassMs = 0;
        overdubMasterPlayBaseMs = 0;
        overdubGapWallStart = 0;
        return;
    }
    overdubMasterPlayBaseMs = Math.max(0, overdubMasterMsNow());
    overdubGapWallStart = 0;
}

function syncOverdubMasterAfterPlay() {
    if (!isOverdubCapturing()) return;
    if (activePlayLoop && overdubLoopLengthMs > 0) {
        overdubGapOffsetInPassMs = Math.max(0, playbackTimelineMs());
        overdubGapWallStart = performance.now();
        return;
    }
    overdubMasterPlayBaseMs = overdubMasterPlayBaseMs + Math.max(0, playbackTimelineMs());
    overdubGapWallStart = performance.now();
}

function clearOverdubMasterClock() {
    overdubMasterPlayBaseMs = 0;
    overdubGapWallStart = 0;
    overdubLoopPass = 0;
    overdubLoopLengthMs = 0;
    overdubGapOffsetInPassMs = 0;
}

function restartPlayLoop(sink) {
    const hanging = playNotes;
    playNotes = [];
    for (const n of hanging) {
        sink({
            type: 0x80,
            ch: n.ch,
            a: n.note,
            b: 0,
            trk: n.trk,
            drum: n.drum,
            bank: { msb: 0, lsb: 0 },
        });
    }
    if (isOverdubCapturing() && activePlayLoop) overdubLoopPass++;
    playT0 = performance.now();
    playClockPaused = 0;
    playClockPauseStart = 0;
    return 0;
}

function nowMs() {
    if (!capturing) return 0;
    if (isOverdubCapturing()) return Math.max(0, overdubMasterMsNow());
    return Math.max(0, performance.now() - startedAt);
}

export function hasPerformance() {
    if (!events.length) return false;
    return events.some((e) => (e.type === 0x90 && e.b > 0) || e.live);
}

/** 是否有可播放的演奏源（含边播边录时冻结的播放槽） */
export function hasPlaybackSource() {
    if (playbackSlot?.length) return true;
    return hasPerformance();
}

export function performanceDurationMs() {
    const list = mergedEventList();
    let max = 0;
    for (const e of list) if (e.ms > max) max = e.ms;
    return max;
}

function mergedEventList() {
    // 同步录制时新事件已实时写入 events，读侧始终看这一条时间线
    return events.slice().sort((a, b) => a.ms - b.ms || a.ord - b.ord);
}

function clearPerformanceSlots() {
    playbackSlot = null;
    captureSlot = null;
    setMonitorChannel(null);
    clearOverdubMasterClock();
}

function liveCaptureChannel(ch) {
    return captureChannelForLayer(currentCaptureLayer, ch);
}

function maxRecLayerInList(list) {
    let m = -1;
    for (const e of list || []) {
        if (e.recLayer == null) continue;
        const L = e.recLayer | 0;
        if (L > m) m = L;
    }
    return m;
}

function maxTrkInList(list) {
    let m = -1;
    for (const e of list || []) {
        if (e.trk == null) continue;
        const t = e.trk | 0;
        if (t > m) m = t;
    }
    return m;
}

function nextCaptureLayerIndex(base) {
    return Math.max(maxRecLayerInList(base), maxTrkInList(base)) + 1;
}

/** 简谱按 SMF 轨 (t-N) 展示：导入多轨、或已有 trk 的叠录时间线 */
export function jianpuPreferSmfTracks(events) {
    const list = resolvedPerformanceList(events);
    if (importedSmfMultiTrack) return true;
    const withTrk = list.filter((e) => e.trk != null);
    if (!withTrk.length) return false;
    if (jianpuTrackGrouping(list) === 'smf') return true;
    const trks = new Set(withTrk.map((e) => e.trk | 0));
    return trks.size > 1;
}

export function recordingLayerCount(events) {
    const set = new Set();
    for (const e of events || []) set.add(eventRecLayer(e));
    if (isOverdubCapturing()) set.add(currentCaptureLayer);
    else if (isMultiControllerCaptureActive()) {
        for (const L of multiControllerActiveLayers()) set.add(L | 0);
    }
    return set.size;
}

let resolveRouteForCaptureCh = null;

export function setResolveRouteForCapture(fn) {
    resolveRouteForCaptureCh = typeof fn === 'function' ? fn : null;
}

function stampRecLayer(ev, layerIndex = currentCaptureLayer) {
    if (!capturing) return;
    const L = layerIndex | 0;
    ev.recLayer = L;
    ev.jianpuLane = layerJianpuId(L);
    if (importedSmfMultiTrack || events.some((e) => e.trk != null)) {
        ev.trk = L;
        const name = recordingLayerTrackName(L, events);
        if (name) ev.trkName = name;
    }
}

export function overdubRevealTrackId() {
    if (!isOverdubCapturing()) return null;
    return layerJianpuId(currentCaptureLayer);
}

/** 简谱高亮轨 ID：SMF 时间线为 t-N，纯叠录层为 layer-N */
export function overdubRevealJianpuTrackId(events) {
    if (!isOverdubCapturing()) return null;
    if (jianpuPreferSmfTracks(events)) return smfTrackId(currentCaptureLayer);
    return overdubRevealTrackId();
}

export function isCapturing() {
    return capturing;
}

/** 两槽叠加：播放槽 + 录制槽同步进行 */
export function isOverdubCapturing() {
    return capturing && captureAppend && playbackSlot != null && captureSlot != null;
}

function shouldCapture() {
    if (!capturing) return false;
    if (playbackSinkDepth > 0) return false;
    if (suppress && !isOverdubCapturing()) return false;
    return true;
}

function keyOf(ch, note) {
    return `${ch | 0}:${note | 0}`;
}

function push(ev, layerIndex) {
    ev.ord = seq++;
    if (capturing) {
        const L = layerIndex != null ? (layerIndex | 0) : currentCaptureLayer;
        stampRecLayer(ev, L);
        stampNoteInstrument(ev, L);
    }
    if (playbackSlot && captureSlot) {
        captureSlot.push(ev);
        events.push(ev);
        return;
    }
    events.push(ev);
}

function pushNoteOn(ch, note, vel, layerIndex) {
    const n = Math.max(0, Math.min(127, note | 0));
    const v = Math.max(1, Math.min(127, vel | 0));
    held.add(keyOf(ch, n));
    push({ ms: nowMs(), live: true, ch: ch | 0, type: 0x90, a: n, b: v }, layerIndex);
}

function pushNoteOff(ch, note, layerIndex) {
    const n = Math.max(0, Math.min(127, note | 0));
    held.delete(keyOf(ch, n));
    push({ ms: nowMs(), live: true, ch: ch | 0, type: 0x80, a: n, b: 0 }, layerIndex);
}

function seedLayerProgramEventsIfNeeded(layer) {
    const patches = buildLayerProgramPatches(events);
    if (patches.get(layer | 0)?.ready) return;
    const ms = nowMs();
    for (const pe of programSeedEventsForLayer(layer, ms, true)) {
        push(pe, layer);
    }
}

function layerAndChannelForRoute(route, inputCh) {
    if (!isMultiControllerCaptureActive() || !route) {
        return { layer: currentCaptureLayer, ch: liveCaptureChannel(inputCh | 0) };
    }
    const layer = captureLayerForRoute(route, events);
    seedLayerProgramEventsIfNeeded(layer);
    const ch = captureMidiChannelForLayer(layer, inputCh | 0);
    return { layer, ch };
}

/** 与回放 noteOn 前 takePlaybackLayerProgram 相同：现场按通道/按路由写 Program */
let liveRouteProgramHook = null;
let liveRouteForRouteHook = null;

export function setLiveRouteProgramHook(fn) {
    liveRouteProgramHook = typeof fn === 'function' ? fn : null;
}

export function setLiveRouteForRouteHook(fn) {
    liveRouteForRouteHook = typeof fn === 'function' ? fn : null;
}

function touchLiveRouteProgram(ch) {
    if (!liveRouteProgramHook) return;
    try {
        liveRouteProgramHook(ch | 0);
    } catch (_) {
        /* ignore */
    }
}

function touchLiveRouteByRoute(route) {
    if (!liveRouteForRouteHook || !route) return;
    try {
        liveRouteForRouteHook(route);
    } catch (_) {
        /* ignore */
    }
}

export function ensureLiveProgramForRoute(route) {
    touchLiveRouteByRoute(route);
}

export function installPerformanceCapture(engine) {
    if (!engine || wrapped.has(engine)) return;
    wrapped.add(engine);
    const noteOn = engine.noteOn.bind(engine);
    const noteOff = engine.noteOff.bind(engine);
    const sendMessage = engine.sendMessage.bind(engine);
    /** 仅在录入时改写通道；回放磁带必须用事件里的 ch（否则伴奏 ch9 会被拉到 monitor ch0） */
    const outCh = (ch) => (shouldCapture() ? liveCaptureChannel(ch) : (ch | 0));
    engine.noteOn = (ch, n, v) => {
        if ((v | 0) > 0) touchLiveRouteProgram(ch | 0);
        let capCh = outCh(ch);
        let layer;
        if (shouldCapture()) {
            const route = resolveRouteForCaptureCh?.(ch | 0);
            if (isMultiControllerCaptureActive() && route) {
                const mapped = layerAndChannelForRoute(route, ch | 0);
                layer = mapped.layer;
                capCh = mapped.ch;
            } else {
                touchLiveRouteProgram(capCh);
            }
            if ((v | 0) > 0) pushNoteOn(capCh, n, v, layer);
            else pushNoteOff(capCh, n, layer);
        }
        noteOn(capCh, n, v);
    };
    engine.noteOff = (ch, n) => {
        let capCh = outCh(ch);
        let layer;
        if (shouldCapture()) {
            const route = resolveRouteForCaptureCh?.(ch | 0);
            if (isMultiControllerCaptureActive() && route) {
                const mapped = layerAndChannelForRoute(route, ch | 0);
                layer = mapped.layer;
                capCh = mapped.ch;
            }
            pushNoteOff(capCh, n, layer);
        }
        noteOff(capCh, n);
    };
    engine.sendMessage = (bytes, offset = 0) => {
        if (shouldCapture() && bytes && bytes.length) {
            const off = offset | 0;
            const status = bytes[off] | 0;
            if (status < 0xf0) {
                const type = status & 0xf0;
                const ch = liveCaptureChannel(status & 0x0f);
                if (type === 0xb0 && bytes.length >= 3) {
                    push({ ms: nowMs(), live: true, ch, type, a: bytes[1] & 127, b: bytes[2] & 127 });
                } else if (type === 0xe0 && bytes.length >= 3) {
                    push({
                        ms: nowMs(),
                        live: true,
                        ch,
                        type,
                        a: bytes[1] & 127,
                        b: bytes[2] & 127,
                    });
                } else if (type === 0xc0 && bytes.length >= 2) {
                    push({ ms: nowMs(), live: true, ch, type, a: bytes[1] & 127, b: 0 });
                }
            }
        }
        sendMessage(bytes, offset);
    };
}

/** 原生层已直接发声、没有经过 engine.noteOn 的 MIDI */
export function captureNativePlayed(route, data) {
    if (!shouldCapture() || !route || !data || !data.length) return;
    touchLiveRouteByRoute(route);
    const { layer, ch } = layerAndChannelForRoute(route, route.channel);
    const status = data[0] | 0;
    if (status >= 0xf0) return;
    const type = status & 0xf0;
    if ((type === 0x90 || type === 0x80) && data.length >= 3) {
        let note = data[1] | 0;
        if (route.transpose) note += route.transpose | 0;
        const vel = type === 0x80 ? 0 : transformVelocity(data[2], route);
        if (vel > 0) pushNoteOn(ch, note, vel, layer);
        else pushNoteOff(ch, note, layer);
        return;
    }
    if (type === 0xb0 && data.length >= 3) {
        push({ ms: nowMs(), live: true, ch, type, a: data[1] & 127, b: data[2] & 127 }, layer);
    } else if (type === 0xe0 && data.length >= 3) {
        push({ ms: nowMs(), live: true, ch, type, a: data[1] & 127, b: data[2] & 127 }, layer);
    } else if (type === 0xc0 && route.allowProgramChange && data.length >= 2) {
        push({ ms: nowMs(), live: true, ch, type, a: data[1] & 127, b: 0, drum: !!route.isDrum }, layer);
    }
}

function rememberProgram(route) {
    const ch = route.channel | 0;
    const program = route.isDrum ? (route.drumProgram | 0) : (route.program | 0);
    const sig = `${route.isDrum ? 1 : 0}:${route.bankMSB & 127}:${route.bankLSB & 127}:${program & 127}`;
    return { ch, program: program & 127, sig };
}

function writeProgram(route, ms, live, chOverride = null, layerIndex) {
    const { ch: routeCh, program } = rememberProgram(route);
    const ch = chOverride != null ? (chOverride | 0) : routeCh;
    push({ ms, live, ch, type: 0xb0, a: 0, b: route.bankMSB & 127 }, layerIndex);
    push({ ms, live, ch, type: 0xb0, a: 32, b: route.bankLSB & 127 }, layerIndex);
    push({ ms, live, ch, type: 0xc0, a: program, b: 0, drum: !!route.isDrum }, layerIndex);
}

export function captureRouteProgram(route) {
    if (!shouldCapture() || !route || route.enabled === false) return;
    if (route.kind !== 'midi' && route.kind !== 'virtual') return;
    const { ch: routeCh, sig } = rememberProgram(route);
    if (lastProgram.get(routeCh) === sig) return;
    lastProgram.set(routeCh, sig);
    let layer;
    let capCh;
    if (isMultiControllerCaptureActive()) {
        const mapped = layerAndChannelForRoute(route, route.channel | 0);
        layer = mapped.layer;
        capCh = mapped.ch;
    } else {
        capCh = liveCaptureChannel(route.channel | 0);
    }
    writeProgram(route, nowMs(), true, capCh, layer);
}

export function startRecording(routes, opts = {}) {
    const append = !!opts.append;
    captureAppend = append;
    held.clear();
    if (!append) {
        stopPlayback();
        clearPerformanceSlots();
        clearLayerFrameworkState();
        events = [];
        currentCaptureLayer = 0;
        importedSmfMultiTrack = false;
        lastProgram.clear();
        seq = 0;
        startedAt = performance.now();
        resetMultiControllerCapture(true);
    } else if (!events.length) {
        captureAppend = false;
        return startRecording(routes, { append: false });
    } else {
        if (playing) stopPlayback();
        lastProgram.clear();
        const base = alignNoteChannelsToLayerPatches(sortedEvents());
        const ntrk = syncRecordingToSmfTracks(base);
        if (ntrk > 1) importedSmfMultiTrack = true;
        playbackSlot = base.map((e) => ({ ...e }));
        events = base.map((e) => ({ ...e }));
        captureSlot = [];
        currentCaptureLayer = nextCaptureLayerIndex(base);
        clearOverdubMasterClock();
        seq = 0;
        for (const e of base) {
            if ((e.ord | 0) >= seq) seq = (e.ord | 0) + 1;
        }
        startedAt = performance.now();
        resetMultiControllerCapture(false);
    }
    const seen = new Set();
    let primaryRoute = null;
    for (const r of routes || []) {
        if (!r || r.enabled === false) continue;
        if (r.kind !== 'midi' && r.kind !== 'virtual') continue;
        if (!primaryRoute) primaryRoute = r;
    }
    const baseForCh = append ? (playbackSlot || sortedEvents()) : [];
    capturing = true;
    if (isMultiControllerCaptureActive()) {
        setMonitorChannel(null);
        return;
    }
    const plan = primaryRoute
        ? planLayerStart(primaryRoute, baseForCh, currentCaptureLayer, { append })
        : { channel: 0 };
    const captureCh = plan.channel | 0;
    for (const r of routes || []) {
        if (!r || r.enabled === false) continue;
        if (r.kind !== 'midi' && r.kind !== 'virtual') continue;
        const ch = r.channel | 0;
        if (seen.has(ch)) continue;
        seen.add(ch);
        lastProgram.set(ch, rememberProgram(r).sig);
        if (r === primaryRoute) {
            if (!append) writeProgram(r, 0, false, captureCh);
            else writeProgram(r, nowMs(), true, captureCh);
        }
    }
}

export function stopRecording() {
    if (!capturing) return;
    for (const k of [...held]) {
        const [ch, note] = k.split(':');
        pushNoteOff(Number(ch), Number(note));
    }
    alignNoteChannelsToLayerPatches(events);
    const ntrk = syncRecordingToSmfTracks(events);
    if (ntrk > 1) importedSmfMultiTrack = true;
    clearPerformanceSlots();
    capturing = false;
    captureAppend = false;
    resetMultiControllerCapture(false);
}

function sortedEvents() {
    return events.slice().sort((a, b) => a.ms - b.ms || a.ord - b.ord);
}

export function getPerformanceEvents() {
    return mergedEventList();
}

function playbackSlotDurationMs() {
    if (!playbackSlot?.length) return 0;
    let max = 0;
    for (const e of playbackSlot) if (e.ms > max) max = e.ms;
    return max;
}

/** 多次「录→播+录」：每层一轨，简谱按 recLayer 分轨 */
export function summarizeRecordingLayers(events) {
    const list = events || getPerformanceEvents();
    const patches = buildLayerProgramPatches(list);
    const byLayer = new Map();
    for (const e of list) {
        const L = eventRecLayer(e);
        const id = layerJianpuId(L);
        if (!byLayer.has(L)) {
            const patch = patches.get(L);
            byLayer.set(L, {
                id,
                recLayer: L,
                name: recordingLayerTrackName(L, list),
                noteOns: 0,
                ch: patch?.ready ? (patch.ch | 0) : (e.ch | 0),
                isDrum: !!(patch?.ready && patch.drum),
            });
        }
        const row = byLayer.get(L);
        if (e.type === 0x90 && e.b > 0) row.noteOns += 1;
    }
    if (isOverdubCapturing() && !byLayer.has(currentCaptureLayer)) {
        const patch = patches.get(currentCaptureLayer);
        byLayer.set(currentCaptureLayer, {
            id: layerJianpuId(currentCaptureLayer),
            recLayer: currentCaptureLayer,
            name: `${recordingLayerTrackName(currentCaptureLayer, list)}…`,
            noteOns: 0,
            ch: 0,
            isDrum: !!(patch?.ready && patch.drum),
        });
    }
    const out = [...byLayer.values()].sort((a, b) => a.recLayer - b.recLayer);
    for (const t of out) {
        if (!t.noteOns && !isOverdubCapturing()) {
            if (!patches.get(t.recLayer)?.ready) t.name += '（无旋律）';
        }
    }
    return out.filter((t) => t.noteOns > 0 || (isOverdubCapturing() && t.recLayer === currentCaptureLayer));
}

export function jianpuUsesRecordingLayers(events) {
    const list = events || getPerformanceEvents();
    if (jianpuPreferSmfTracks(list)) return false;
    return isOverdubCapturing() || recordingLayerCount(list) > 1;
}

export function jianpuTimelineDurationMs() {
    let max = performanceDurationMs();
    if (isOverdubCapturing()) {
        const loopTail = activePlayLoop && overdubLoopLengthMs > 0
            ? (overdubLoopPass + 1) * overdubLoopLengthMs
            : 0;
        max = Math.max(
            max,
            playbackSlotDurationMs(),
            loopTail,
            overdubMasterMsNow() + JIANPU_TIMELINE_TAIL_MS,
        );
    } else if (isCapturing()) {
        max = Math.max(max, recordingElapsedMs() + JIANPU_TIMELINE_TAIL_MS);
    }
    return max;
}

/** 简谱录入时多留一小段空白，便于滚动跟拍 */
const JIANPU_TIMELINE_TAIL_MS = 4000;

export function jianpuTrackGrouping(events) {
    if (importedSmfMultiTrack) return 'smf';
    const list = events || [];
    const withTrk = list.filter((e) => e.trk != null);
    if (!withTrk.length) return 'channel';
    const trks = new Set(withTrk.map((e) => e.trk | 0));
    return trks.size > 1 ? 'smf' : 'channel';
}

/** 与 summarize / filter / 静音 共用的练习轨 ID */
export function practiceIdForEvent(e, events = null) {
    if (!e) return 'ch-0';
    const list = resolvedPerformanceList(events);
    const mode = jianpuTrackGrouping(list);
    const ch = e.ch | 0;
    if (mode === 'smf' && e.trk != null) return `t-${e.trk | 0}`;
    return `ch-${ch}`;
}

function smfTrackId(trk) {
    return `t-${trk | 0}`;
}

function resolvedPerformanceList(events) {
    return events && events.length ? events : getPerformanceEvents();
}

export function eventMatchesPracticePick(e, selectedIds, events) {
    const set = selectedIds instanceof Set ? selectedIds : new Set(selectedIds);
    if (!set.size || !e) return false;
    const list = resolvedPerformanceList(events);
    const mode = jianpuTrackGrouping(list);
    const ch = e.ch | 0;
    if (mode === 'smf' && e.trk != null) {
        const trk = e.trk | 0;
        for (const id of set) {
            const whole = /^t-(\d+)$/.exec(id);
            if (whole && trk === Number(whole[1])) return true;
            const leg = /^t-(\d+)-ch-(\d+)$/.exec(id);
            if (leg && trk === Number(leg[1]) && ch === Number(leg[2])) return true;
        }
        return false;
    }
    return set.has(`ch-${ch}`);
}

/** 回放光标与简谱格子对齐用 */
export function performanceNoteKey(e) {
    if (!e) return '';
    const trk = e.trk == null ? -1 : e.trk | 0;
    return `${e.ms ?? 0}|${e.ch | 0}|${e.a | 0}|${trk}|${e.ord ?? 0}`;
}

function channelLabel(ch, drum) {
    if (drum || ch === 9) return `鼓 · 通道 ${ch + 1}`;
    return `通道 ${ch + 1}`;
}

/** @returns {{ id: string, trk?: number, ch?: number, name: string, noteOns: number }[]} */
export function summarizePerformanceTracks(events) {
    const list = events || [];
    const mode = jianpuTrackGrouping(list);
    const map = new Map();
    if (mode === 'smf') {
        for (const e of list) {
            if (e.trk == null) continue;
            const ch = e.ch | 0;
            const id = smfTrackId(e.trk);
            if (!map.has(id)) {
                const base = (e.trkName || '').trim() || `轨 ${(e.trk | 0) + 1}`;
                map.set(id, {
                    id,
                    trk: e.trk | 0,
                    ch,
                    name: base,
                    noteOns: 0,
                    drumCh: 0,
                });
            }
            const row = map.get(id);
            if (e.type === 0x90 && e.b > 0) row.noteOns += 1;
            if (ch === 9 || e.drum) row.drumCh += 1;
        }
        for (const row of map.values()) {
            if (row.drumCh > row.noteOns * 0.5) {
                row.name = `${row.name} · 鼓`;
            } else if (row.ch != null) {
                row.name = `${row.name} · ${channelLabel(row.ch, row.drumCh > 0)}`;
            }
        }
        if (isOverdubCapturing()) {
            const id = smfTrackId(currentCaptureLayer);
            if (!map.has(id)) {
                map.set(id, {
                    id,
                    trk: currentCaptureLayer,
                    ch: 0,
                    name: `${recordingLayerTrackName(currentCaptureLayer, list)}…`,
                    noteOns: 0,
                    drumCh: 0,
                });
            }
        }
    } else {
        for (const e of list) {
            const ch = e.ch | 0;
            const id = `ch-${ch}`;
            if (!map.has(id)) {
                map.set(id, { id, ch, name: channelLabel(ch, e.drum), noteOns: 0 });
            }
            if (e.type === 0x90 && e.b > 0) map.get(id).noteOns += 1;
        }
    }
    const out = [...map.values()];
    out.sort((a, b) => {
        if (a.trk != null && b.trk != null) return a.trk - b.trk;
        return (a.ch | 0) - (b.ch | 0);
    });
    for (const t of out) {
        if (!t.noteOns) t.name += '（无旋律）';
    }
    return out;
}

/** 当前练习轨的全部 Note On（按时间排序）——简谱与跟奏唯一数据源 */
export function buildPracticeNoteList(events, selectedIds) {
    const set = selectedIds instanceof Set ? selectedIds : new Set(selectedIds);
    if (!set.size) return [];
    const list = resolvedPerformanceList(events);
    const out = [];
    for (const e of list) {
        if (e.type !== 0x90 || e.b <= 0) continue;
        if (!eventMatchesPracticePick(e, set, list)) continue;
        out.push(e);
    }
    out.sort((a, b) => a.ms - b.ms || (a.ord | 0) - (b.ord | 0));
    return out;
}

/** 一次遍历：仅收集落在 [msFrom, msTo) 内、指定轨的 note-on（按时间页绘简谱） */
export function buildPageTrackNotesMap(events, trackMetas, msFrom, msTo) {
    const list = events || [];
    const playable = trackMetas || [];
    const want = new Set(playable.map((t) => t.id));
    const maps = new Map();
    for (const id of want) maps.set(id, []);
    if (!list.length || !want.size || msTo <= msFrom) return maps;
    const t0 = msFrom | 0;
    const t1 = msTo | 0;
    const mode = jianpuTrackGrouping(list);
    for (const e of list) {
        if (e.type !== 0x90 || e.b <= 0) continue;
        const ms = e.ms | 0;
        if (ms < t0 || ms >= t1) continue;
        let id;
        if (e.jianpuLane && want.has(e.jianpuLane)) {
            id = e.jianpuLane;
        } else {
            const lid = layerJianpuId(eventRecLayer(e));
            if (want.has(lid)) id = lid;
            else if (mode === 'smf' && e.trk != null) id = smfTrackId(e.trk);
            else id = `ch-${e.ch | 0}`;
        }
        if (!want.has(id)) continue;
        maps.get(id).push(e);
    }
    for (const id of want) {
        const arr = maps.get(id);
        if (!arr?.length) continue;
        arr.sort((a, b) => a.ms - b.ms || (a.ord | 0) - (b.ord | 0));
    }
    return maps;
}

export function filterJianpuNoteEvents(events, selectedIds) {
    return buildPracticeNoteList(events, selectedIds);
}

export function shouldAdvanceJianpuCursor(e, selectedIds) {
    if (!e || e.type !== 0x90 || e.b <= 0) return false;
    return eventMatchesPracticePick(e, selectedIds, getPerformanceEvents());
}

export function isPracticeTrackMuted(e, selectedIds) {
    if (!selectedIds || !selectedIds.size) return false;
    if (e.type !== 0x90 && e.type !== 0x80 && !(e.type === 0x90 && e.b === 0)) {
        return false;
    }
    return eventMatchesPracticePick(e, selectedIds, getPerformanceEvents());
}

const MAIN_MELODY_NAME =
    /melody|vocal|voice|主旋律|人声|主唱|主音|唱歌|主律|song|singer|lead\s/i;
const ACCOMP_NAME =
    /鼓|drum|perc|hit|kick|snare|bass|ba\b|低音|和弦|chord|pad|comp|accomp|rhythm|gm drum|drum\s*--/i;

/** 从多轨 MIDI 猜「主旋律」轨，用于常规单线简谱 */
export function detectMainMelodyTrack(tracks, events = null) {
    const list = resolvedPerformanceList(events);
    const playable = (tracks || []).filter((t) => t.noteOns > 0);
    if (!playable.length) return null;
    let best = null;
    let bestScore = -Infinity;
    for (const t of playable) {
        let score = 0;
        const name = t.name || '';
        if (MAIN_MELODY_NAME.test(name)) score += 120;
        if (/^melody:/i.test(name) || /\bwn\s+pan/i.test(name)) score += 80;
        if (/piano|pn\b|keyboard|键盘/i.test(name) && !/chord|和弦/i.test(name)) score += 35;
        if (/lead/i.test(name) && !/drum/i.test(name)) score += 45;
        if (ACCOMP_NAME.test(name)) score -= 200;
        if ((t.ch | 0) === 9) score -= 160;
        if (t.noteOns > 1800) score -= 90;
        if (t.noteOns >= 60 && t.noteOns <= 1400) score += 25;
        if (t.noteOns < 30) score -= 40;
        const notes = buildPracticeNoteList(list, new Set([t.id]));
        if (notes.length) {
            const avg = notes.reduce((s, n) => s + (n.a | 0), 0) / notes.length;
            if (avg >= 58 && avg <= 88) score += 30;
            if (avg < 52) score -= 50;
        }
        if (score > bestScore) {
            bestScore = score;
            best = t;
        }
    }
    return best?.id ?? playable[0].id;
}

export function defaultJianpuTrackSelection(tracks) {
    const id = detectMainMelodyTrack(tracks);
    return id ? new Set([id]) : new Set();
}

/**
 * 同一时刻多音（和弦垫）只保留最高音，排成常规单旋律简谱
 * @param {object[]} noteOns 已按时间排序
 */
export function collapseToMelodyLine(noteOns, windowMs = 50) {
    if (!noteOns?.length) return [];
    const out = [];
    let batch = [noteOns[0]];
    const flush = () => {
        const pick = batch.reduce((a, b) => ((a.a | 0) >= (b.a | 0) ? a : b));
        out.push(pick);
    };
    for (let i = 1; i < noteOns.length; i++) {
        const e = noteOns[i];
        if (e.ms - batch[0].ms <= windowMs) batch.push(e);
        else {
            flush();
            batch = [e];
        }
    }
    flush();
    return out;
}

function vlq(n) {
    let v = Math.max(0, n | 0);
    const out = [v & 0x7f];
    v >>= 7;
    while (v > 0) {
        out.push((v & 0x7f) | 0x80);
        v >>= 7;
    }
    out.reverse();
    return out;
}

function u32(n) {
    return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
}

function u16(n) {
    return [(n >>> 8) & 255, n & 255];
}

function msToTick(ms) {
    return Math.round((ms * PPQ) / (DEFAULT_USPQ / 1000));
}

function trackBytes(items) {
    const body = [];
    let tick = 0;
    for (const item of items) {
        body.push(...vlq(Math.max(0, item.tick - tick)));
        tick = item.tick;
        body.push(...item.bytes);
    }
    body.push(...vlq(0), 0xff, 0x2f, 0x00);
    return body;
}

function chunk(type, data) {
    return [...type, ...u32(data.length), ...data];
}

/** SMF 头：MThd + 6 字节（格式、轨数、分辨率）；与常见 DAW 导出一致 */
function smfHeaderBytes(format, ntrks, division) {
    return [
        0x4d, 0x54, 0x68, 0x64,
        0, 0, 0, 6,
        (format >> 8) & 255,
        format & 255,
        (ntrks >> 8) & 255,
        ntrks & 255,
        (division >> 8) & 255,
        division & 255,
    ];
}

function metaTrackName(text) {
    const nameBytes = [...new TextEncoder().encode(String(text || ''))];
    return { tick: 0, bytes: [0xff, 0x03, nameBytes.length & 255, ...nameBytes] };
}

function channelTrackName(ch, drum) {
    return metaTrackName(`ch-${ch | 0}${drum ? 'd' : ''}`);
}

function eventToChannelBytes(e, ch) {
    const status = (e.type & 0xf0) | (ch & 15);
    if (e.type === 0xc0 || e.type === 0xd0) {
        return [status, e.a & 127];
    }
    return [status, e.a & 127, e.b & 127];
}

function recordingExportEvents() {
    return getPerformanceEvents().filter((e) => {
        const t = e.type | 0;
        return t >= 0x80 && t <= 0xe0;
    });
}

/** 导出时去掉简谱里静音的轨（换轨：静音被替换的旧轨即可） */
export function filterEventsForMidiExport(list, mutedTrackIds) {
    const src = list || [];
    if (!mutedTrackIds?.size) return src;
    return src.filter((e) => !mutedTrackIds.has(practiceIdForEvent(e, src)));
}

/** 导出/保存用文件名：强制标准后缀 .mid */
export function sanitizeMidiFilename(name, fallback = 'performance.mid') {
    let base = String(name || fallback).trim();
    if (!base) base = fallback;
    base = base.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_');
    base = base.replace(/\.midi?$/i, '');
    if (!base) base = 'performance';
    return `${base}.mid`;
}

function toMidiBytesBySmfTrack(list) {
    const byTrk = new Map();
    for (const e of list) {
        const t = e.trk != null ? (e.trk | 0) : 0;
        if (!byTrk.has(t)) byTrk.set(t, []);
        byTrk.get(t).push(e);
    }
    const trks = [...byTrk.keys()].sort((a, b) => a - b);
    const tempoEv = [{ tick: 0, bytes: [0xff, 0x51, 0x03, 0x07, 0xa1, 0x20] }];
    const trackBodies = [trackBytes(tempoEv)];
    for (const t of trks) {
        const chList = byTrk.get(t).slice().sort((a, b) => a.ms - b.ms || (a.ord | 0) - (b.ord | 0));
        const name = (chList.find((e) => e.trkName)?.trkName || '').trim() || `轨 ${t + 1}`;
        const drum = chList.some((e) => e.drum || (e.ch | 0) === 9);
        const items = [metaTrackName(drum ? `${name} · 鼓` : name)];
        const ch = (chList.find((e) => e.type === 0x90 || e.type === 0x80)?.ch | 0) || 0;
        for (const e of chList) {
            items.push({ tick: msToTick(e.ms), bytes: eventToChannelBytes(e, e.ch != null ? e.ch : ch) });
        }
        trackBodies.push(trackBytes(items));
    }
    const out = [...smfHeaderBytes(1, trackBodies.length, PPQ)];
    for (const body of trackBodies) {
        out.push(...chunk([0x4d, 0x54, 0x72, 0x6b], body));
    }
    return new Uint8Array(out);
}

/** 标准 MIDI 文件（SMF）：单通道 Type 0，多通道 Type 1 + 独立速度轨 */
export function recordingLayerExportSummary(list) {
    const layers = new Set();
    for (const e of list || []) layers.add(eventRecLayer(e));
    return [...layers].sort((a, b) => a - b).map((L) => recordingLayerTrackName(L, list));
}

function toMidiBytesByRecLayer(list) {
    const by = new Map();
    for (const e of list) {
        const L = eventRecLayer(e);
        if (!by.has(L)) by.set(L, []);
        by.get(L).push(e);
    }
    const layers = [...by.keys()].sort((a, b) => a - b);
    const tempoEv = [{ tick: 0, bytes: [0xff, 0x51, 0x03, 0x07, 0xa1, 0x20] }];
    const trackBodies = [trackBytes(tempoEv)];
    const patches = buildLayerProgramPatches(list);
    for (const L of layers) {
        const chList = by.get(L).slice().sort((a, b) => a.ms - b.ms || (a.ord | 0) - (b.ord | 0));
        const patch = patches.get(L);
        const ch = patch?.ready ? layerProgramChannel(patch, chList[0]?.ch | 0) : (chList[0]?.ch | 0);
        const drum = !!(patch?.drum);
        const items = [
            channelTrackName(ch, drum),
            metaTrackName(recordingLayerTrackName(L, list)),
        ];
        for (const e of chList) {
            items.push({ tick: msToTick(e.ms), bytes: eventToChannelBytes(e, e.ch | 0) });
        }
        trackBodies.push(trackBytes(items));
    }
    const out = [...smfHeaderBytes(1, trackBodies.length, PPQ)];
    for (const body of trackBodies) {
        out.push(...chunk([0x4d, 0x54, 0x72, 0x6b], body));
    }
    return new Uint8Array(out);
}

/** 应用内多次录+播：按 recLayer 导出全部声部为一首多轨 SMF */
function shouldExportByRecLayer(list) {
    if (!list?.length) return false;
    if (importedSmfMultiTrack) return false;
    if (recordingLayerCount(list) > 1) return true;
    return list.some((e) => e.recLayer != null || (e.jianpuLane && String(e.jianpuLane).startsWith('layer-')));
}

export function toMidiBytes(exportOpts = {}) {
    let list = recordingExportEvents();
    const muted = exportOpts.mutedTrackIds;
    if (muted?.size) list = filterEventsForMidiExport(list, muted);
    if (shouldExportByRecLayer(list)) {
        return toMidiBytesByRecLayer(list);
    }
    if (jianpuTrackGrouping(list) === 'smf') {
        return toMidiBytesBySmfTrack(list);
    }
    const byCh = new Map();
    for (const e of list) {
        const ch = e.ch | 0;
        if (!byCh.has(ch)) byCh.set(ch, []);
        byCh.get(ch).push(e);
    }
    const channels = [...byCh.keys()].sort((a, b) => a - b);
    const tempoEv = [{ tick: 0, bytes: [0xff, 0x51, 0x03, 0x07, 0xa1, 0x20] }];
    const trackBodies = [];

    if (channels.length <= 1) {
        const ch = channels.length ? channels[0] : 0;
        const chList = (byCh.get(ch) || []).slice().sort((a, b) => a.ms - b.ms || (a.ord | 0) - (b.ord | 0));
        const drum = chList.some((e) => e.type === 0xc0 && e.drum);
        const items = [...tempoEv, channelTrackName(ch, drum)];
        for (const e of chList) {
            items.push({ tick: msToTick(e.ms), bytes: eventToChannelBytes(e, ch) });
        }
        trackBodies.push(trackBytes(items));
        const out = [...smfHeaderBytes(0, 1, PPQ)];
        out.push(...chunk([0x4d, 0x54, 0x72, 0x6b], trackBodies[0]));
        return new Uint8Array(out);
    }

    trackBodies.push(trackBytes(tempoEv));
    for (const ch of channels) {
        const chList = byCh.get(ch).slice().sort((a, b) => a.ms - b.ms || (a.ord | 0) - (b.ord | 0));
        const drum = chList.some((e) => e.type === 0xc0 && e.drum);
        const items = [channelTrackName(ch, drum)];
        for (const e of chList) {
            items.push({ tick: msToTick(e.ms), bytes: eventToChannelBytes(e, ch) });
        }
        trackBodies.push(trackBytes(items));
    }
    const out = [...smfHeaderBytes(1, trackBodies.length, PPQ)];
    for (const body of trackBodies) {
        out.push(...chunk([0x4d, 0x54, 0x72, 0x6b], body));
    }
    return new Uint8Array(out);
}

function readU16(b, i) {
    return (b[i] << 8) | b[i + 1];
}

function readU32(b, i) {
    return ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0;
}

function readVlq(b, i) {
    let v = 0;
    while (i < b.length) {
        const byte = b[i++];
        v = (v << 7) | (byte & 0x7f);
        if ((byte & 0x80) === 0) break;
    }
    return [v, i];
}

function parseTrack(b, start, end) {
    let i = start;
    let tick = 0;
    let running = 0;
    let name = '';
    const evs = [];
    const tempos = [];
    while (i < end) {
        let delta;
        [delta, i] = readVlq(b, i);
        tick += delta;
        if (i >= end) break;
        let status = b[i];
        if (status < 0x80) status = running;
        else {
            i++;
            if (status < 0xf0) running = status;
        }
        if (status === 0xff) {
            const meta = b[i++];
            let len;
            [len, i] = readVlq(b, i);
            const data = b.subarray(i, i + len);
            i += len;
            if (meta === 0x51 && data.length >= 3) {
                tempos.push({ tick, uspq: (data[0] << 16) | (data[1] << 8) | data[2] });
            } else if (meta === 0x03) {
                name = new TextDecoder().decode(data);
            } else if (meta === 0x2f) break;
            continue;
        }
        if (status === 0xf0 || status === 0xf7) {
            let len;
            [len, i] = readVlq(b, i);
            i += len;
            continue;
        }
        if (status < 0x80) break;
        const type = status & 0xf0;
        const one = type === 0xc0 || type === 0xd0;
        const a = b[i++] & 127;
        const c = one || i >= end ? 0 : b[i++] & 127;
        evs.push({ tick, type, ch: status & 15, a, b: c });
    }
    return { name, evs, tempos };
}

function tickToMs(tick, map, division) {
    if (division & 0x8000) {
        const frames = (division >> 8) & 0x7f;
        const fps = frames === 29 ? 29.97 : frames || 25;
        const tpf = division & 0xff || 1;
        return (tick / (fps * tpf)) * 1000;
    }
    const ppq = division || PPQ;
    let ms = 0;
    const points = map.length ? map : [{ tick: 0, uspq: DEFAULT_USPQ }];
    for (let i = 0; i < points.length; i++) {
        const start = points[i].tick;
        if (start >= tick) break;
        const end = i + 1 < points.length ? Math.min(tick, points[i + 1].tick) : tick;
        ms += ((end - start) * points[i].uspq) / ppq / 1000;
    }
    return ms;
}

const COINCIDENT_NOTE_MS = 4;

/**
 * 同一时刻、同通道（多轨时再比 trk）、同音高的重复 note-on（制谱叠轨脏数据）。
 * 只删多余的 On，保留首个力度；不影响正常连打（前后有时间间隔）。
 */
export function dedupeCoincidentNoteOns(list, windowMs = COINCIDENT_NOTE_MS) {
    if (!list?.length) return list;
    const out = [];
    for (const e of list) {
        if (e.type === 0x90 && e.b > 0) {
            const dup = out.some((p) => {
                if (p.type !== 0x90 || p.b <= 0) return false;
                if (Math.abs(p.ms - e.ms) > windowMs) return false;
                if ((p.a | 0) !== (e.a | 0)) return false;
                if ((p.ch | 0) !== (e.ch | 0)) return false;
                if (e.trk != null && p.trk != null && (p.trk | 0) !== (e.trk | 0)) return false;
                return true;
            });
            if (dup) continue;
        }
        out.push(e);
    }
    return out;
}

export function parseMidi(buffer) {
    const b = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
    if (b.length < 14 || String.fromCharCode(b[0], b[1], b[2], b[3]) !== 'MThd') {
        throw new Error('不是 MIDI 文件');
    }
    const headerLen = readU32(b, 4);
    let ntrks = readU16(b, 10);
    let division = readU16(b, 12);
    // 早期导出会在头里多写一个 4 字节长度，分辨率因此被读成 1。
    if (headerLen === 10 && readU32(b, 8) === 6) {
        ntrks = readU16(b, 14);
        division = readU16(b, 16);
    }
    let pos = 8 + headerLen;
    const tracks = [];
    for (let t = 0; t < ntrks && pos + 8 <= b.length; t++) {
        if (String.fromCharCode(b[pos], b[pos + 1], b[pos + 2], b[pos + 3]) !== 'MTrk') break;
        const len = readU32(b, pos + 4);
        const end = Math.min(b.length, pos + 8 + len);
        tracks.push(parseTrack(b, pos + 8, end));
        pos = end;
    }
    const map = [{ tick: 0, uspq: DEFAULT_USPQ }];
    for (const tr of tracks) map.push(...tr.tempos);
    map.sort((x, y) => x.tick - y.tick);
    const out = [];
    for (let t = 0; t < tracks.length; t++) {
        const tr = tracks[t];
        const named = /^ch-(\d+)(d)?$/.exec((tr.name || '').trim());
        const fixedCh = named ? Number(named[1]) : null;
        const drumTrack = !!(named && named[2]);
        const trkName = (tr.name || '').trim();
        for (const e of tr.evs) {
            if (e.type < 0x80 || e.type > 0xe0) continue;
            out.push({
                ms: tickToMs(e.tick, map, division),
                live: e.type !== 0xc0 && !(e.type === 0xb0 && (e.a === 0 || e.a === 32)),
                ch: fixedCh == null ? e.ch : fixedCh,
                type: e.type,
                a: e.a,
                b: e.b,
                drum: e.type === 0xc0 && (drumTrack || (fixedCh == null && e.ch === 9)),
                trk: t,
                trkName: trkName || undefined,
            });
        }
    }
    out.sort((a, c) => a.ms - c.ms);
    return out;
}

/** 丢弃全部录制/导入数据，回到空工程（不自动开始录） */
export function clearPerformanceSession() {
    stopPlayback();
    clearPerformanceSlots();
    clearOverdubMasterClock();
    if (capturing) {
        capturing = false;
        captureAppend = false;
        held.clear();
    }
    clearLayerFrameworkState();
    setMonitorChannel(null);
    events = [];
    currentCaptureLayer = 0;
    importedSmfMultiTrack = false;
    lastProgram.clear();
    seq = 0;
    endPlaybackProgramGuards();
    playbackSmfTapeActive = false;
    syncFrozenFromEvents([]);
}

export function loadPerformance(list) {
    stopPlayback();
    clearPerformanceSlots();
    if (capturing) {
        capturing = false;
        captureAppend = false;
        held.clear();
        lastProgram.clear();
    }
    const cleaned = dedupeCoincidentNoteOns(list || []);
    const normalized = normalizeSmfTracksAfterImport(cleaned);
    events = normalized.map((e, i) => ({ ...e, ord: i }));
    alignNoteChannelsToLayerPatches(events);
    const trks = new Set(events.map((e) => e.trk).filter((t) => t != null));
    importedSmfMultiTrack = trks.size > 1;
    seq = events.length;
    capturing = false;
    held.clear();
    syncFrozenFromEvents(events);
}

let playing = false;
/** @type {null | (() => void)} */
let playTick = null;
let playT0 = 0;
let playClockPaused = 0;
let playClockPauseStart = 0;
const PLAY_EVENTS_PER_STEP = 24;

function playbackTimelineMs() {
    let pause = playClockPaused;
    if (playClockPauseStart) pause += performance.now() - playClockPauseStart;
    return performance.now() - playT0 - pause;
}

/** 应用休眠/唤醒：冻结时间轴，避免积压事件一口气播完 */
export function onPlaybackVisibility(hidden) {
    if (!playing) return;
    if (hidden) {
        if (!playClockPauseStart) playClockPauseStart = performance.now();
        if (playTimer) {
            clearTimeout(playTimer);
            playTimer = 0;
        }
        return;
    }
    if (playClockPauseStart) {
        playClockPaused += performance.now() - playClockPauseStart;
        playClockPauseStart = 0;
    }
    if (playTick) playTick();
}

export function isPlaying() {
    return playing;
}

export function recordingElapsedMs() {
    if (!capturing) return performanceDurationMs();
    if (isOverdubCapturing()) return Math.max(0, overdubMasterMsNow());
    return Math.max(0, performance.now() - startedAt);
}

export function playbackElapsedMs() {
    if (!playing) return 0;
    return Math.max(0, performance.now() - playStarted);
}

export function stopPlayback(noteOff) {
    const was = playing;
    if (was && isOverdubCapturing()) syncOverdubMasterAfterPlay();
    playing = false;
    activePlayLoop = false;
    playLoopLengthMs = 0;
    playGen++;
    if (playTimer) {
        clearTimeout(playTimer);
        playTimer = 0;
    }
    const notes = playNotes;
    playNotes = [];
    if (was && noteOff) {
        for (const n of notes) noteOff(n.ch, n.note);
    }
    suppress = false;
    playTick = null;
    playClockPaused = 0;
    playClockPauseStart = 0;
    endPlaybackProgramGuards();
    playbackSmfTapeActive = false;
    return was;
}

/**
 * @param {(e: object) => void} sink
 * @param {() => void} [onDone]
 * @param {{ noteAudible?: (e: object) => boolean, loop?: boolean }} [opts]
 */
export function playPerformance(sink, onDone, opts = {}) {
    const noteAudible = typeof opts.noteAudible === 'function' ? opts.noteAudible : () => true;
    const loopPlay = !!opts.loop;
    if (playing) stopPlayback();
    const base = playbackSlot ? playbackSlot.slice() : events.slice();
    alignNoteChannelsToLayerPatches(base);
    let list = base.slice().sort((a, b) => a.ms - b.ms || a.ord - b.ord);
    if (!list.length) {
        if (onDone) onDone();
        return;
    }
    activePlayLoop = loopPlay;
    playLoopLengthMs = loopPlay ? playbackLoopLengthMs(list) : 0;
    if (loopPlay && playLoopLengthMs > 0) {
        const skipIdx = isOverdubCapturing() ? currentCaptureLayer : -1;
        if (listUsesRecordingLayers(list)) {
            list = expandLayerTiledPlayback(list, playLoopLengthMs, skipIdx);
        } else if (list.some((e) => e.trk != null)) {
            list = expandSmfTrkTiledPlayback(list, playLoopLengthMs, skipIdx);
        }
    }
    if (isOverdubCapturing() && loopPlay) {
        overdubLoopLengthMs = playbackLoopLengthMs(playbackSlot || base);
        overdubLoopPass = 0;
        overdubGapOffsetInPassMs = 0;
    } else if (!loopPlay) {
        overdubLoopLengthMs = 0;
    }
    if (isOverdubCapturing()) syncOverdubMasterBeforePlay();
    playbackSmfTapeActive = recordingPlaybackLikeSmf(base);
    if (!playbackSmfTapeActive) beginPlaybackProgramGuards(base);
    playing = true;
    const gen = ++playGen;
    suppress = true;
    playNotes = [];
    playStarted = performance.now();
    playT0 = playStarted;
    playClockPaused = 0;
    playClockPauseStart = 0;
    const banks = new Map();
    const loopLen = playLoopLengthMs;
    let i = 0;
    const finish = () => {
        if (gen !== playGen) return;
        if (isOverdubCapturing()) syncOverdubMasterAfterPlay();
        playing = false;
        activePlayLoop = false;
        playLoopLengthMs = 0;
        playGen++;
        playTimer = 0;
        playTick = null;
        playClockPaused = 0;
        playClockPauseStart = 0;
        const hanging = playNotes;
        playNotes = [];
        for (const n of hanging) {
            sink({
                type: 0x80,
                ch: n.ch,
                a: n.note,
                b: 0,
                trk: n.trk,
                drum: n.drum,
                bank: { msb: 0, lsb: 0 },
            });
        }
        suppress = false;
        endPlaybackProgramGuards();
        playbackSmfTapeActive = false;
        if (onDone) onDone();
    };
    const step = () => {
        if (gen !== playGen) return;
        playTick = step;
        const elapsed = playbackTimelineMs();
        let burst = 0;
        while (i < list.length && list[i].ms <= elapsed + 2 && burst < PLAY_EVENTS_PER_STEP) {
            burst++;
            const e = list[i++];
            const playCh = playbackChannelForEvent(e);
            if (e.type === 0xb0 && (e.a === 0 || e.a === 32)) {
                const bank = banks.get(playCh) || { msb: 0, lsb: 0 };
                if (e.a === 0) bank.msb = e.b;
                else bank.lsb = e.b;
                banks.set(playCh, bank);
            }
            if (e.type === 0x90 && e.b > 0) {
                const ch = playCh;
                const note = e.a | 0;
                const held = playNotes.some((n) => n.ch === ch && n.note === note);
                if (held) {
                    // 同键未松又 On：多为脏数据，不二次发声
                } else {
                    if (noteAudible(e)) {
                        playNotes.push({ ch, note, trk: e.trk, drum: e.drum });
                    }
                    const bank = banks.get(playCh) || { msb: 0, lsb: 0 };
                    sink({ ...e, bank });
                }
            } else {
                if (e.type === 0x80 || (e.type === 0x90 && e.b === 0)) {
                    playNotes = playNotes.filter((n) => n.ch !== playCh || n.note !== e.a);
                }
                const bank = banks.get(playCh) || { msb: 0, lsb: 0 };
                sink({ ...e, bank });
            }
        }
        if (gen !== playGen) return;
        const hitLoopEnd = loopPlay && loopLen > 0 && elapsed >= loopLen;
        if (!hitLoopEnd && i < list.length) {
            const wait = Math.max(0, list[i].ms - elapsed);
            playTimer = setTimeout(step, Math.min(wait, 40));
            return;
        }
        if (loopPlay) {
            banks.clear();
            i = restartPlayLoop(sink);
            playTimer = setTimeout(step, 40);
            return;
        }
        finish();
    };
    step();
}

export function midiFileBase64(exportOpts) {
    const bytes = toMidiBytes(exportOpts);
    let bin = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
        bin += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(i + chunk, bytes.length)));
    }
    return btoa(bin);
}

export function downloadMidiFile(filename) {
    const bytes = toMidiBytes();
    const blob = new Blob([bytes], { type: 'audio/midi' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = sanitizeMidiFilename(filename);
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
