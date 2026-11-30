/**
 * 不启动 Electron：用固定事件表断言「鼓+钢琴叠录」通道与恢复逻辑。
 * 运行：node tools/test-rec-layer-channels.mjs
 */
import {
    GM_DRUM_CHANNEL,
    alignNoteChannelsToLayerPatches,
    buildLayerProgramPatches,
    layerProgramChannel,
    playbackChannelForEvent,
    planLayerStart,
    recordingLayerProgramSnapshot,
} from '../src/renderer/recording-layers.js';
import { restoreLayerTapeOnEngine } from '../src/renderer/layer-engine-sync.js';
import { recordingPlaybackLikeSmf, syncRecordingToSmfTracks } from '../src/renderer/recording-smf-sync.js';

const assert = (ok, msg) => {
    if (!ok) throw new Error(`ASSERT FAIL: ${msg}`);
};

/** 模拟：第一层鼓 Program 写在 ch9，但音符误落在 ch0（历史上可能被报告的现象） */
function drumTapeNotesOnCh0() {
    const L = 0;
    return [
        { ms: 0, live: false, ch: 9, type: 0xb0, a: 0, b: 0, recLayer: L, ord: 0 },
        { ms: 0, live: false, ch: 9, type: 0xb0, a: 32, b: 0, recLayer: L, ord: 1 },
        { ms: 0, live: false, ch: 9, type: 0xc0, a: 0, b: 0, drum: true, recLayer: L, ord: 2 },
        { ms: 100, live: true, ch: 0, type: 0x90, a: 38, b: 100, recLayer: L, ord: 3 },
        { ms: 200, live: true, ch: 0, type: 0x80, a: 38, b: 0, recLayer: L, ord: 4 },
    ];
}

/** 第二层钢琴 0xc0 @ ch1；叠录 monitor=1 */
function withPianoLayer1(events) {
    return events.concat([
        { ms: 300, live: true, ch: 1, type: 0xc0, a: 0, b: 0, drum: false, recLayer: 1, ord: 5 },
        { ms: 400, live: true, ch: 1, type: 0x90, a: 60, b: 90, recLayer: 1, ord: 6 },
    ]);
}

console.log('--- planLayerStart：首轨鼓应占 ch9 ---');
const drumRoute = { isDrum: true, drumProgram: 0, channel: 0, bankMSB: 0, bankLSB: 0 };
const plan0 = planLayerStart(drumRoute, [], 0, { append: false });
assert(plan0.channel === GM_DRUM_CHANNEL, `首轨鼓 channel 应为 ${GM_DRUM_CHANNEL}，得 ${plan0.channel}`);

const pianoRoute = { isDrum: false, program: 0, channel: 0, bankMSB: 0, bankLSB: 0 };
const alignedForPlan = alignNoteChannelsToLayerPatches(drumTapeNotesOnCh0().map((e) => ({ ...e })));
const plan1 = planLayerStart(pianoRoute, alignedForPlan, 1, { append: true });
assert(
    plan1.channel !== GM_DRUM_CHANNEL,
    `钢琴第二层不得占 ch9，得 ${plan1.channel}`,
);

console.log('--- align：鼓音符应从 ch0 纠到 ch9 ---');
let list = alignNoteChannelsToLayerPatches(drumTapeNotesOnCh0().map((e) => ({ ...e })));
const snap = recordingLayerProgramSnapshot(list);
assert(snap[0]?.ch === GM_DRUM_CHANNEL && snap[0]?.drum, '快照鼓层在 ch9');
const drumNotes = list.filter((e) => e.recLayer === 0 && (e.type === 0x90 || e.type === 0x80));
assert(drumNotes.every((e) => (e.ch | 0) === GM_DRUM_CHANNEL), '纠偏后鼓音符全在 ch9');

console.log('--- 回放通道：纠偏前 note 在 ch0 也应走 patch ch9 ---');
const raw = drumTapeNotesOnCh0();
const before = raw.find((e) => e.type === 0x90);
/** @type {Map<number, object>} */
const patches = buildLayerProgramPatches(raw);
const { beginPlaybackProgramGuards, endPlaybackProgramGuards } = await import('../src/renderer/recording-layers.js');
beginPlaybackProgramGuards(raw);
const playCh = playbackChannelForEvent(before);
endPlaybackProgramGuards();
assert(playCh === GM_DRUM_CHANNEL, `未纠偏事件回放应用 ch${playCh}，应为 ${GM_DRUM_CHANNEL}`);

console.log('--- restoreLayerTapeOnEngine：第二层 piano monitor=1 时仍应恢复鼓 @9 ---');
list = withPianoLayer1(alignNoteChannelsToLayerPatches(drumTapeNotesOnCh0().map((e) => ({ ...e }))));
const applied = [];
restoreLayerTapeOnEngine(list, (ch, patch) => {
    applied.push({ ch, drum: !!patch.drum, program: patch.program & 127 });
});
const drumApply = applied.find((a) => a.ch === GM_DRUM_CHANNEL && a.drum);
assert(drumApply != null, `应对 ch9 写鼓 program，实际 apply 序列: ${JSON.stringify(applied)}`);
const ch0PianoOnly = applied.filter((a) => a.ch === 0);
assert(ch0PianoOnly.length === 0, '此磁带 ch0 无已就绪层 patch，不应误写 ch0');

console.log('--- layerProgramChannel ---');
const p = patches.get(0);
assert(layerProgramChannel(p, 0) === GM_DRUM_CHANNEL, '鼓 patch 的演奏通道恒为 ch9');

console.log('--- syncRecordingToSmfTracks：与导入 SMF 同 trk/ch ---');
let dual = withPianoLayer1(alignNoteChannelsToLayerPatches(drumTapeNotesOnCh0().map((e) => ({ ...e }))));
const ntrk = syncRecordingToSmfTracks(dual);
assert(ntrk === 2, `应有 2 轨，得 ${ntrk}`);
assert(recordingPlaybackLikeSmf(dual), '停录后应按 SMF 磁带回放');
const drumEv = dual.find((e) => e.recLayer === 0 && e.type === 0x90);
assert(drumEv?.trk === 0 && drumEv?.ch === GM_DRUM_CHANNEL, '鼓轨 trk0/ch9');

console.log('--- SMF 时间线：新轨事件须带 trk（与导入多轨简谱 t-N 一致）---');
const slot = dual.filter((e) => e.recLayer <= 0);
const overdubEvents = dual.concat([
    { ms: 500, live: true, ch: 0, type: 0x90, a: 60, b: 90, recLayer: 1, trk: 1, ord: 99 },
]);
assert(recordingPlaybackLikeSmf(slot), '伴奏槽（已停录轨）应按 SMF 播');
assert(recordingPlaybackLikeSmf(overdubEvents), '边录边播时新轨也应有 trk');

console.log('--- 导出再导入：叠录简谱须按 t-N 取音符（非 layer-N）---');
const {
    loadPerformance,
    getPerformanceEvents,
    jianpuPreferSmfTracks,
    summarizePerformanceTracks,
    buildPageTrackNotesMap,
} = await import('../src/renderer/performance-midi.js');
loadPerformance([
    { ms: 0, trk: 0, trkName: '鼓', type: 0x90, a: 38, b: 100, ch: 9, ord: 0 },
    { ms: 50, trk: 1, trkName: '钢琴', type: 0x90, a: 60, b: 90, ch: 1, ord: 1 },
]);
assert(jianpuPreferSmfTracks(getPerformanceEvents()), '导入多轨应走 SMF 简谱');
const impTracks = summarizePerformanceTracks(getPerformanceEvents());
const pageMap = buildPageTrackNotesMap(getPerformanceEvents(), impTracks, 0, 120000);
assert((pageMap.get('t-0')?.length || 0) > 0, 't-0 简谱应有鼓音符');
assert((pageMap.get('t-1')?.length || 0) > 0, 't-1 简谱应有钢琴音符');
const reappend = getPerformanceEvents().concat([
    { ms: 100, trk: 2, recLayer: 2, type: 0xc0, a: 0, b: 0, ch: 2, ord: 2 },
]);
const tr2 = summarizePerformanceTracks(reappend);
const page2 = buildPageTrackNotesMap(reappend, tr2, 0, 120000);
assert((page2.get('t-0')?.length || 0) > 0, '追加录制时旧轨 t-0 仍应可见');

console.log('--- 外部单轨多通道：导入后应按通道拆 trk ---');
const type0ish = [
    { ms: 0, trk: 0, type: 0x90, a: 38, b: 100, ch: 9, ord: 0 },
    { ms: 50, trk: 0, type: 0x90, a: 60, b: 90, ch: 1, ord: 1 },
    { ms: 80, trk: 0, type: 0x90, a: 64, b: 80, ch: 2, ord: 2 },
];
loadPerformance(type0ish);
const split = getPerformanceEvents();
const trkSet = new Set(split.filter((e) => e.type === 0x90).map((e) => e.trk | 0));
assert(trkSet.size === 3, `应拆成 3 轨，得 ${trkSet.size}`);
const splitMeta = summarizePerformanceTracks(split);
assert(splitMeta.length === 3, '简谱 meta 应有 3 轨');

console.log('--- SMF 鼓轨循环：t-0 应有 loopTile 周期 ---');
const {
    computeJianpuLoopTilePeriods,
} = await import('../src/renderer/performance-midi.js');
const drumLoop = [
    { ms: 0, trk: 0, type: 0x90, a: 38, b: 100, ch: 9, ord: 0 },
    { ms: 200, trk: 1, type: 0x90, a: 60, b: 90, ch: 1, ord: 1 },
];
const meta = summarizePerformanceTracks(drumLoop);
const tiles = computeJianpuLoopTilePeriods(drumLoop, meta, null);
assert(tiles.has('t-0'), '鼓轨 t-0 应有循环周期');
assert((tiles.get('t-0') | 0) >= 320, '鼓轨周期应含 pattern 长度');

console.log('--- 旧 restoreLayerTapeOnEngine 源码条件（7b8bcc2，非推测）---');
/** @returns {boolean} 是否会跳过 applyPatch */
function oldWouldSkipRestore(patchCh, monitorCh) {
    const mon = monitorCh ?? -1;
    const ch = patchCh | 0;
    return mon >= 0 && ch === mon;
}
assert(oldWouldSkipRestore(0, 0) === true, 'patch@0 monitor@0 → 旧代码 continue，不恢复');
assert(oldWouldSkipRestore(GM_DRUM_CHANNEL, 0) === false, 'patch@9 monitor@0 → 旧代码会 applyPatch(9,…)');

console.log('\nPASS 全部断言（逻辑层，不含合成器/JNI）');