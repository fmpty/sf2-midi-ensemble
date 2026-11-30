/**
 * 叠录轨与「导入的多轨 SMF」共用一套数据：每轨 trk、固定 ch、磁带里的 0xc0 按时间回放。
 */
import {
    alignNoteChannelsToLayerPatches,
    buildLayerProgramPatches,
    eventRecLayer,
    layerProgramChannel,
    listUsesRecordingLayers,
    recordingLayerTrackName,
} from './recording-layers.js';

/** @param {object[] | null | undefined} list */
export function recordingPlaybackLikeSmf(list) {
    if (!list?.length) return false;
    const hasRec = listUsesRecordingLayers(list);
    if (!hasRec) return list.some((e) => e.trk != null);
    return list.every((e) => e.recLayer == null || e.trk != null);
}

/**
 * 每次停录/开录前：把 recLayer 写成 SMF 轨号，并对齐通道（与 parseMidi 读入的多轨一致）。
 * @param {object[]} list
 */
export function syncRecordingToSmfTracks(list) {
    if (!list?.length || !listUsesRecordingLayers(list)) return 0;
    alignNoteChannelsToLayerPatches(list);
    const patches = buildLayerProgramPatches(list);
    const trks = new Set();
    for (const e of list) {
        if (e.recLayer == null) continue;
        const L = eventRecLayer(e);
        trks.add(L);
        e.trk = L;
        const patch = patches.get(L);
        if (!patch?.ready) {
            e.trkName = recordingLayerTrackName(L, list);
            continue;
        }
        const ch = layerProgramChannel(patch, patch.ch | 0);
        const drum = !!patch.drum;
        e.trkName = recordingLayerTrackName(L, list);
        e.drum = drum;
        if (e.type >= 0x80 && e.type <= 0xe0 && (e.ch | 0) !== ch) e.ch = ch;
    }
    return trks.size;
}