/**
 * 叠录 = 手头就是一首多轨 SMF：
 * - 播放并录制 / 播放：与导入 MIDI 相同（按 trk、磁带 Program、简谱点轨名静音）
 * - 不静音旧轨 → 追加轨；静音旧轨 → 等同换轨，导出时不含静音轨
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
    const hasTrk = list.some((e) => e.trk != null);
    if (hasTrk) {
        return list.every((e) => e.recLayer == null || e.trk != null);
    }
    const hasRec = listUsesRecordingLayers(list);
    if (!hasRec) return false;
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