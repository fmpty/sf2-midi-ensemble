/** 逐轨叠录：每层冻结音色与 MIDI 通道，播放/导出只认层内 Program，UI 只改正在录的一层。 */
import { drumKitChinese, GM_PROGRAMS } from './gm.js';

export const GM_DRUM_CHANNEL = 9;
const LOOP_LEN_MIN_MS = 400;

/** @typedef {{ drum: boolean, program: number, msb: number, lsb: number, ch: number }} LayerInstrumentSnapshot */

/** @type {Map<number, LayerInstrumentSnapshot>} */
const frozenByLayer = new Map();
let monitorChannel = null;

/** 边播边录时：现场按键只写此通道；伴奏走各层 snapshot 通道 */
export function getMonitorChannel() {
    return monitorChannel;
}

export function setMonitorChannel(ch) {
    monitorChannel = ch != null ? (ch | 0) : null;
}

export function clearLayerFrameworkState() {
    frozenByLayer.clear();
    monitorChannel = null;
}

export function eventRecLayer(e) {
    return e?.recLayer != null ? (e.recLayer | 0) : 0;
}

export function layerJianpuId(layer) {
    return `layer-${layer | 0}`;
}

export function snapshotFromRoute(route, channel) {
    return {
        drum: !!route.isDrum,
        program: ((route.isDrum ? route.drumProgram : route.program) | 0) & 127,
        msb: route.bankMSB & 127,
        lsb: route.bankLSB & 127,
        ch: channel | 0,
    };
}

export function usedChannelsBeforeLayer(events, layerIndex) {
    const used = new Set();
    for (const e of events || []) {
        if (eventRecLayer(e) < (layerIndex | 0)) used.add(e.ch | 0);
    }
    const patches = buildLayerProgramPatches(events || []);
    for (const [L, p] of patches.entries()) {
        if ((L | 0) >= (layerIndex | 0) || !p?.ready) continue;
        used.add(p.ch | 0);
    }
    return used;
}

export function firstFreeMidiChannel(used, { allow9 = false } = {}) {
    for (let c = 0; c < 16; c++) {
        if (!allow9 && c === GM_DRUM_CHANNEL) continue;
        if (!used.has(c)) return c;
    }
    return 0;
}

function pickMelodicChannel(route, used) {
    const prefer = route.channel | 0;
    if (!used.has(prefer)) return prefer;
    return firstFreeMidiChannel(used, { allow9: false });
}

/** 为新层选通道：鼓→ch9；旋律→避开已用通道 */
export function allocateChannelForNewLayer(route, priorEvents, layerIndex) {
    const used = usedChannelsBeforeLayer(priorEvents, layerIndex);
    if (route.isDrum) {
        if (!used.has(GM_DRUM_CHANNEL)) return GM_DRUM_CHANNEL;
        const prefer = route.channel | 0;
        if (!used.has(prefer)) return prefer;
        return firstFreeMidiChannel(used, { allow9: true });
    }
    return pickMelodicChannel(route, used);
}

/**
 * 开始录一层：冻结乐器 + 分配通道
 * @returns {{ channel: number, snapshot: LayerInstrumentSnapshot }}
 */
export function planLayerStart(route, priorEvents, layerIndex, { append = false } = {}) {
    if (!route) return { channel: 0, snapshot: null };
    let channel;
    if (!append) {
        channel = route.isDrum
            ? (usedChannelsBeforeLayer(priorEvents, layerIndex).has(GM_DRUM_CHANNEL)
                ? (route.channel | 0)
                : GM_DRUM_CHANNEL)
            : (route.channel | 0);
    } else {
        channel = allocateChannelForNewLayer(route, priorEvents, layerIndex);
        const used = usedChannelsBeforeLayer(priorEvents, layerIndex);
        if (used.has(channel)) {
            channel = firstFreeMidiChannel(used, { allow9: !!route.isDrum });
        }
        setMonitorChannel(channel);
    }
    const snapshot = snapshotFromRoute(route, channel);
    frozenByLayer.set(layerIndex | 0, snapshot);
    return { channel, snapshot };
}

export function freezeLayerSnapshot(layerIndex, snapshot) {
    if (snapshot) frozenByLayer.set(layerIndex | 0, snapshot);
}

export function getFrozenSnapshot(layerIndex) {
    return frozenByLayer.get(layerIndex | 0) ?? null;
}

export function stampNoteInstrument(ev, layerIndex) {
    const p = frozenByLayer.get(layerIndex | 0);
    if (!p) return;
    if (ev.type === 0x90 || ev.type === 0x80) ev.drum = p.drum;
}

export function captureChannelForLayer(layerIndex, fallbackCh) {
    const p = frozenByLayer.get(layerIndex | 0);
    if (p) return p.ch | 0;
    if (monitorChannel != null) return monitorChannel;
    return fallbackCh | 0;
}

export function syncFrozenFromEvents(list) {
    frozenByLayer.clear();
    const patches = buildLayerProgramPatches(list);
    for (const [L, patch] of patches.entries()) {
        if (!patch?.ready) continue;
        frozenByLayer.set(L, {
            drum: !!patch.drum,
            program: patch.program & 127,
            msb: patch.msb & 127,
            lsb: patch.lsb & 127,
            ch: patch.ch | 0,
        });
    }
}

export function programEventsForSnapshot(snapshot, ms, live) {
    if (!snapshot) return [];
    const ch = snapshot.ch | 0;
    return [
        { ms, live, ch, type: 0xb0, a: 0, b: snapshot.msb & 127 },
        { ms, live, ch, type: 0xb0, a: 32, b: snapshot.lsb & 127 },
        { ms, live, ch, type: 0xc0, a: snapshot.program & 127, b: 0, drum: !!snapshot.drum },
    ];
}

function layerInstrumentTitle(patch) {
    if (!patch?.ready) return '';
    const p = patch.program & 127;
    if (patch.drum) return drumKitChinese(p);
    const row = GM_PROGRAMS[p];
    return row ? row[0] : `程序 ${p + 1}`;
}

export function buildLayerProgramPatches(list) {
    const byLayer = new Map();
    const sorted = (list || []).slice().sort((a, b) => a.ms - b.ms || (a.ord | 0) - (b.ord | 0));
    for (const e of sorted) {
        const L = eventRecLayer(e);
        let row = byLayer.get(L);
        if (!row) {
            row = { ch: e.ch | 0, msb: 0, lsb: 0, program: 0, drum: false, ready: false };
            byLayer.set(L, row);
        }
        if (row.ready) continue;
        if (e.type === 0xb0 && e.a === 0) row.msb = e.b & 127;
        if (e.type === 0xb0 && e.a === 32) row.lsb = e.b & 127;
        if (e.type === 0xc0) {
            row.program = e.a & 127;
            row.drum = !!e.drum;
            row.ch = row.drum ? GM_DRUM_CHANNEL : (e.ch | 0);
            row.ready = true;
        }
    }
    return byLayer;
}

function programPatchSig(ch, patch) {
    return `${ch | 0}:${patch.drum ? 1 : 0}:${patch.msb & 127}:${patch.lsb & 127}:${patch.program & 127}`;
}

/** @type {Map<number, { ch: number, msb: number, lsb: number, program: number, drum: boolean, ready: boolean }> | null} */
let activePatches = null;
/** @type {Map<number, string>} */
let activeChSig = new Map();

export function beginPlaybackProgramGuards(sourceList) {
    activePatches = buildLayerProgramPatches(sourceList);
    activeChSig = new Map();
}

export function endPlaybackProgramGuards() {
    activePatches = null;
    activeChSig = new Map();
}

function layerPatchForEvent(e) {
    if (!activePatches?.size || !e || e.recLayer == null) return null;
    const patch = activePatches.get(eventRecLayer(e) | 0);
    if (!patch?.ready) return null;
    return patch;
}

/** 回放音符必须用磁带通道，不能用事件里残留的 UI 通道号 */
export function layerProgramChannel(patch, fallbackCh = 0) {
    if (!patch?.ready) return fallbackCh | 0;
    if (patch.drum) return GM_DRUM_CHANNEL;
    return patch.ch | 0;
}

export function playbackChannelForEvent(e) {
    const patch = layerPatchForEvent(e);
    if (patch) return layerProgramChannel(patch, e.ch | 0);
    return e.ch | 0;
}

export function takePlaybackLayerProgramForNote(e) {
    if (!e || e.type !== 0x90 || e.b <= 0) return null;
    const patch = layerPatchForEvent(e);
    if (!patch) return null;
    const pch = layerProgramChannel(patch, e.ch | 0);
    return { ch: pch, patch };
}

/** 叠录回放：磁带内 0xc0 会覆盖 ch0 等 UI 通道，乐器只信层 patch */
export function skipTapeProgramChangeDuringPlayback(e) {
    if (!activePatches?.size || !e || e.type !== 0xc0) return false;
    return e.recLayer != null;
}

export function forEachLayerProgramPatch(events, fn) {
    const patches = buildLayerProgramPatches(events);
    for (const [L, patch] of patches.entries()) {
        if (patch?.ready && typeof fn === 'function') fn(L | 0, patch);
    }
}

export function markPlaybackProgramApplied(ch, patch) {
    if (!patch) return;
    activeChSig.set(ch | 0, programPatchSig(ch, patch));
}

export function markPlaybackProgramFromEvent(e, msb, lsb) {
    const ch = e.ch | 0;
    const sig = `${ch}:${e.drum ? 1 : 0}:${msb & 127}:${lsb & 127}:${e.a & 127}`;
    activeChSig.set(ch, sig);
}

export function invalidatePlaybackProgramOnChannel(ch) {
    activeChSig.delete(ch | 0);
}

/** 与回放 activeChSig 相同语义：现场每路由 snapshot，首音前写 Program */
/** @type {Map<number, string>} */
const liveUiChSig = new Map();

/** @param {(ch: number, patch: object) => void} applyPatch 一般接 applyRecordedProgramPatch */
export function ensureLiveRouteProgram(route, applyPatch) {
    if (!route || typeof applyPatch !== 'function') return;
    const snap = snapshotFromRoute(route, route.channel | 0);
    const ch = snap.ch | 0;
    const patch = {
        ready: true,
        drum: snap.drum,
        msb: snap.msb,
        lsb: snap.lsb,
        program: snap.program,
        ch,
    };
    const sig = programPatchSig(ch, patch);
    if (liveUiChSig.get(ch) === sig) return;
    applyPatch(ch, patch);
    liveUiChSig.set(ch, sig);
}

export function invalidateLiveRouteProgram(ch) {
    liveUiChSig.delete(ch | 0);
}

export function recordingLayerProgramSnapshot(events) {
    const patches = buildLayerProgramPatches(events);
    const out = [];
    for (const [L, p] of patches.entries()) {
        if (!p?.ready) continue;
        out.push({ layer: L, ch: p.ch | 0, drum: !!p.drum, program: p.program & 127 });
    }
    return out.sort((a, b) => a.layer - b.layer);
}

export function recordingLayerTrackName(layer, events) {
    const L = layer | 0;
    const patch = buildLayerProgramPatches(events).get(L);
    const inst = layerInstrumentTitle(patch);
    const kind = patch?.drum ? '打击乐' : '旋律';
    const base = `录制 ${L + 1}`;
    if (!inst) return base;
    return patch?.ready ? `${base} · ${inst}（${kind}）` : `${base} · ${inst}`;
}

export function recordingLayerIsDrum(layer, events) {
    const p = buildLayerProgramPatches(events).get(layer | 0);
    if (p?.ready) return !!p.drum;
    return !!frozenByLayer.get(layer | 0)?.drum;
}

/** 简谱循环平铺周期 */
export function layerLoopPeriodMs(events, layer) {
    let ownMax = 0;
    for (const e of events || []) {
        if (eventRecLayer(e) !== layer) continue;
        if (e.type === 0x90 && e.b > 0) {
            const ms = e.ms | 0;
            if (ms > ownMax) ownMax = ms;
        }
    }
    return Math.max(ownMax + 120, LOOP_LEN_MIN_MS);
}

export function listUsesRecordingLayers(list) {
    return (list || []).some(
        (e) => e.recLayer != null || (e.jianpuLane && String(e.jianpuLane).startsWith('layer-')),
    );
}

/** 录制里若 Program 在 ch9、音符误写在 ch0，统一对齐（否则叠录时 ch0 钢琴会吃掉鼓） */
export function alignNoteChannelsToLayerPatches(list) {
    if (!list?.length || !listUsesRecordingLayers(list)) return list;
    const patches = buildLayerProgramPatches(list);
    if (!patches.size) return list;
    for (const e of list) {
        if (e.recLayer == null) continue;
        const patch = patches.get(eventRecLayer(e));
        if (!patch?.ready) continue;
        const want = layerProgramChannel(patch, patch.ch | 0);
        if ((e.type === 0x90 || e.type === 0x80 || e.type === 0xc0 || e.type === 0xb0 || e.type === 0xe0)
            && (e.ch | 0) !== want) {
            e.ch = want;
        }
    }
    return list;
}

export function expandLayerTiledPlayback(list, loopLen, skipLayer = -1) {
    if (loopLen <= 0 || !list?.length || !listUsesRecordingLayers(list)) return list;
    const periodCache = new Map();
    const out = [];
    for (const e of list) {
        const L = eventRecLayer(e);
        if (L === skipLayer) {
            out.push(e);
            continue;
        }
        if (!periodCache.has(L)) periodCache.set(L, layerLoopPeriodMs(list, L));
        const period = periodCache.get(L);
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