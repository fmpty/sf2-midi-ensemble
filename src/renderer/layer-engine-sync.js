/**
 * 合成器与「逐轨磁带」同步：UI 路由不得覆盖已录层通道。
 */
import { forEachLayerProgramPatch, getMonitorChannel } from './recording-layers.js';

/**
 * @param {import('./recording-layers.js').LayerInstrumentSnapshot & { ready?: boolean }} patch
 * @param {(ch: number, patch: object) => void} applyPatch
 */
export function restoreLayerTapeOnEngine(events, applyPatch, { skipMonitor = true } = {}) {
    const mon = skipMonitor ? (getMonitorChannel() ?? -1) : -1;
    forEachLayerProgramPatch(events, (_L, patch) => {
        const ch = patch.ch | 0;
        if (mon >= 0 && ch === mon) return;
        applyPatch(ch, patch);
    });
}

/** 叠录中：只允许把 UI 路由写到 monitor 通道 */
export function shouldApplyUiRouteToEngine(route, { overdub, monitorCh }) {
    if (!overdub) return true;
    if (monitorCh == null) return false;
    return (route.channel | 0) === (monitorCh | 0);
}