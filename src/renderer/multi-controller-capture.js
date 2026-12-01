/**
 * 首次录制（非叠录）：多输入源各一条 recLayer/trk；所有打击乐路由共用一条鼓轨（ch9）。
 * 叠录追加仍走单 currentCaptureLayer，由 performance-midi 控制。
 */
import { normalizeMac } from './device-id.js';
import {
    GM_DRUM_CHANNEL,
    captureChannelForLayer,
    firstFreeMidiChannel,
    freezeLayerSnapshot,
    getFrozenSnapshot,
    planLayerStart,
    programEventsForSnapshot,
    usedChannelsBeforeLayer,
} from './recording-layers.js';

const DRUM_POOL = '__all_drums__';

let active = false;
/** @type {Map<string, number>} */
const layerBySource = new Map();
let drumLayerIndex = null;
let nextLayerIndex = 0;

export function resetMultiControllerCapture(on) {
    active = !!on;
    layerBySource.clear();
    drumLayerIndex = null;
    nextLayerIndex = 0;
}

export function isMultiControllerCaptureActive() {
    return active;
}

export function multiControllerActiveLayers() {
    return [...new Set(layerBySource.values())];
}

function sourceKeyForRoute(route) {
    if (!route) return '';
    if (route.isDrum) return DRUM_POOL;
    const mac = normalizeMac(route.deviceMac);
    if (mac) return `mac:${mac}`;
    if (route.key) return `key:${route.key}`;
    if (route.kind === 'virtual') return 'virtual';
    return `ch:${route.channel | 0}`;
}

function allocNewLayerIndex() {
    return nextLayerIndex++;
}

/**
 * 为一条路由确定 recLayer，并在首次出现时冻结乐器与 MIDI 通道。
 * @param {object} route
 * @param {object[]} priorEvents
 * @returns {number}
 */
export function captureLayerForRoute(route, priorEvents) {
    if (!active || !route) return 0;
    const key = sourceKeyForRoute(route);
    if (layerBySource.has(key)) return layerBySource.get(key);

    const prior = priorEvents || [];
    let layerIndex;

    if (route.isDrum) {
        if (drumLayerIndex == null) {
            drumLayerIndex = allocNewLayerIndex();
            const plan = planLayerStart(route, prior, drumLayerIndex, { append: false });
            freezeLayerSnapshot(drumLayerIndex, plan.snapshot);
        }
        layerIndex = drumLayerIndex;
    } else {
        layerIndex = allocNewLayerIndex();
        const used = usedChannelsBeforeLayer(prior, layerIndex);
        let channel = route.channel | 0;
        if (used.has(channel) || (!route.isDrum && channel === GM_DRUM_CHANNEL)) {
            channel = firstFreeMidiChannel(used, { allow9: false });
        }
        const plan = planLayerStart({ ...route, channel }, prior, layerIndex, { append: false });
        freezeLayerSnapshot(layerIndex, plan.snapshot);
    }

    layerBySource.set(key, layerIndex);
    return layerIndex;
}

/** 该层录制应写入的 MIDI 通道（与 frozen 一致） */
export function captureMidiChannelForLayer(layerIndex, fallbackCh) {
    const snap = getFrozenSnapshot(layerIndex);
    if (snap) return snap.ch | 0;
    return captureChannelForLayer(layerIndex, fallbackCh | 0);
}

/** 层首次建立时把 Program 写入事件流（供 buildLayerProgramPatches） */
export function programSeedEventsForLayer(layerIndex, ms, live = true) {
    const snap = getFrozenSnapshot(layerIndex);
    if (!snap) return [];
    return programEventsForSnapshot(snap, ms, live);
}