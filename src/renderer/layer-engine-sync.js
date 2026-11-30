/**
 * 合成器与「逐轨磁带」同步：UI 路由不得覆盖已录层通道。
 */
import { forEachLayerProgramPatch } from './recording-layers.js';

/**
 * @param {import('./recording-layers.js').LayerInstrumentSnapshot & { ready?: boolean }} patch
 * @param {(ch: number, patch: object) => void} applyPatch
 */
import { layerProgramChannel } from './recording-layers.js';

export function restoreLayerTapeOnEngine(events, applyPatch, { skipLayer = null } = {}) {
    forEachLayerProgramPatch(events, (L, patch) => {
        if (skipLayer != null && (L | 0) === (skipLayer | 0)) return;
        const ch = layerProgramChannel(patch, patch.ch | 0);
        applyPatch(ch, { ...patch, ch });
    });
}

/** 叠录中 UI 乐器只应写到 monitor 通道（由 app 把 route.channel 改成 monitor） */
export function shouldApplyUiRouteToEngine(_route, { overdub, monitorCh }) {
    if (!overdub) return true;
    return monitorCh != null;
}