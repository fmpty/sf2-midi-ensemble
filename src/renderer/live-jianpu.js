/**
 * 多轨简谱时间轴：参考 midi_jianpu_player.html 的小节+数字排版，横轴按小节对齐时间。
 */
import { DRUM_NOTES } from './gm.js';
import {
    buildPageTrackNotesMap,
    buildPracticeNoteList,
    JIANPU_LIVE_REC_ID,
    practiceIdForEvent,
} from './performance-midi.js';
import { isMobile } from './platform.js';
import {
    JIANPU_COLOR_MODE,
    accidentalWeightClass,
    durationBgClass,
    melodicDigitText,
    netOctave,
    octaveColorClass,
} from './jianpu-color.js';

const MAX_NOTES_PER_LANE = isMobile() ? 650 : 1200;
const LANE_LABEL_W = 96;
const MEASURE_MS = 2000;
const BEAT_MS = 500;
const DUR_RANK = { sixteenth: 1, eighth: 2, quarter: 3, dotted: 4, half: 5, whole: 6 };
/** 横向格宽余量：表格格略紧凑 */
const SLOT_PAD_PX = JIANPU_COLOR_MODE ? 10 : 4;
const SLOT_CELL_PAD_PX = 2;
const CHORD_MS = 48;
/** 单音基准行高（px）；和弦叠音按 stack 步进加高 */
const LANE_BASE_H = JIANPU_COLOR_MODE ? 36 : 46;
/** 和弦每多叠一个音增加的轨高（px） */
const LANE_STACK_STEP = JIANPU_COLOR_MODE ? 11 : 18;
const LANE_ACC_HEADROOM = 0;
/** 相邻轨分隔线占高（px），与 CSS 轨间 2px 线一致 */
const LANE_ROW_GAP = 2;
/** 轨高分页余量（px），预算扣除；打包时不额外放宽，避免塞满后溢出 */
const LANE_PACK_FUDGE = 8;
const LANE_OVERFLOW_SLOP = 2;
const DENSE_CHORD_N = 3;
const DENSE_MEASURE_N = 14;
/** 小节内相邻事件最小水平间距（px） */
const EVENT_GAP = 4;
const MAX_COLLISION_ROWS = 6;
/** 小节右缘留给分格线的空白（px），音符不进入此区 */
const MEASURE_GUTTER = 8;
/** 单页最多显示轨数（防止极高叠加轨拖垮性能） */
const MAX_TRACKS_PER_PAGE = isMobile() ? 8 : 12;
const TRACKS_PER_VIEW_FALLBACK = isMobile() ? 2 : 3;

const MAJOR = [0, 2, 4, 5, 7, 9, 11];

function noteSlotTargetPx(dense) {
    return eventMinWidth(dense, 1) + SLOT_PAD_PX;
}

/**
 * 小节内格子数：令每格宽度 ≈ 单音字块宽，在可用宽度内尽量密。
 * @returns {{ slotsPerMeasure: number, slotPx: number, gridMs: number, measW: number }}
 */
function computeMeasureGrid(ppm, dense) {
    const measW = MEASURE_MS * ppm;
    const usable = Math.max(24, measW - MEASURE_GUTTER);
    const targetPx = noteSlotTargetPx(dense) + SLOT_CELL_PAD_PX * 2;
    let slots = Math.floor(usable / targetPx);
    slots = Math.max(8, Math.min(160, slots));
    let slotPx = usable / slots;
    while (slots > 8 && slotPx + 0.5 < targetPx) {
        slots -= 1;
        slotPx = usable / slots;
    }
    const gridMs = MEASURE_MS / slots;
    return { slotsPerMeasure: slots, slotPx, gridMs, measW, targetPx };
}

function snapMsToGrid(ms, gridMs) {
    const g = Math.max(8, gridMs);
    return Math.max(0, Math.round((ms | 0) / g) * g);
}

function measureGridSlot(ms, measureIndex, grid) {
    const rel = snapMsToGrid(ms, grid.gridMs) - measureIndex * MEASURE_MS;
    const slot = Math.round(rel / grid.gridMs);
    return Math.max(0, Math.min(grid.slotsPerMeasure - 1, slot));
}

function pickDurKeyForBatches(batches) {
    let best = 'quarter';
    let r = 0;
    for (const b of batches) {
        const rk = DUR_RANK[b.durKey] || 3;
        if (rk > r) {
            r = rk;
            best = b.durKey;
        }
    }
    return best;
}

/** 同一拍网格格内音符合并为单格竖排，避免上下多行叠压 */
function groupGridCells(batches, mi, grid) {
    const map = new Map();
    for (const b of batches) {
        const slot = measureGridSlot(b.ms, mi, grid);
        if (!map.has(slot)) {
            map.set(slot, { slot, ms: snapMsToGrid(b.ms, grid.gridMs), batches: [], notes: [] });
        }
        const cell = map.get(slot);
        cell.batches.push(b);
        cell.ms = Math.min(cell.ms, snapMsToGrid(b.ms, grid.gridMs));
        for (const n of b.batch) cell.notes.push(n);
    }
    return [...map.values()].sort((a, c) => a.slot - c.slot);
}

function appendNotesToEvent(ev, notes, durKey, tonic, routeForChannel, dense) {
    const sorted = notes.slice().sort((a, b) => (b.a | 0) - (a.a | 0));
    if (sorted.length >= 2) {
        ev.classList.add(`jp-event-stack-${Math.min(8, sorted.length)}`);
    }
    if (sorted.length >= DENSE_CHORD_N || dense) {
        ev.classList.add('jp-event-dense');
    }
    if (sorted.length === 1) {
        const e = sorted[0];
        const route = routeForChannel(e.ch | 0, e.drum);
        if (route.isDrum || e.drum) {
            const txt = DRUM_NOTES[e.a | 0] || String(e.a | 0);
            ev.appendChild(buildNoteEl(null, durKey, { drum: true, drumText: txt }));
        } else {
            const midi = (e.a | 0) + (route.transpose || 0);
            ev.appendChild(buildNoteEl(glyph(midi, tonic), durKey));
        }
        return;
    }
    const chord = document.createElement('span');
    chord.className = 'jp-chord';
    if (sorted.length >= DENSE_CHORD_N) chord.classList.add('jp-chord-dense');
    for (const e of sorted) {
        const route = routeForChannel(e.ch | 0, e.drum);
        const midi = (e.a | 0) + (route.transpose || 0);
        if (route.isDrum || e.drum) {
            const txt = DRUM_NOTES[e.a | 0] || String(e.a | 0);
            chord.appendChild(buildNoteEl(null, durKey, { drum: true, drumText: txt }));
        } else {
            chord.appendChild(buildNoteEl(glyph(midi, tonic), durKey));
        }
    }
    ev.appendChild(chord);
}

function eventMinWidth(dense, chordSize) {
    if (JIANPU_COLOR_MODE) return 12;
    if (dense || chordSize >= DENSE_CHORD_N) return 14;
    if (chordSize >= 2) return 17;
    return 20;
}

function uniqBatchByPitch(batch) {
    const seen = new Set();
    const out = [];
    for (const e of batch) {
        const p = e.a | 0;
        if (seen.has(p)) continue;
        seen.add(p);
        out.push(e);
    }
    return out;
}

function listToBatches(list) {
    const batches = [];
    let i = 0;
    while (i < list.length) {
        const batch = [list[i]];
        let j = i + 1;
        while (j < list.length && list[j].ms - list[i].ms < CHORD_MS) {
            batch.push(list[j]);
            j++;
        }
        const gap = j < list.length ? list[j].ms - batch[0].ms : BEAT_MS;
        batches.push({ batch: uniqBatchByPitch(batch), durKey: durClassFromGap(gap), ms: batch[0].ms });
        i = j;
    }
    return batches;
}

/** 时间对齐 + 水平防叠：放不下则换「子行」或略向右让位 */
function layoutMeasureEvents(metaList, measW, maxRows, dense) {
    const sorted = metaList.slice().sort((a, b) => a.idealLeft - b.idealLeft);
    const rowEnds = new Array(maxRows).fill(0);
    let maxRowUsed = 0;
    const placements = [];
    for (const item of sorted) {
        const w = item.minW;
        let pick = { left: item.idealLeft, row: 0 };
        for (let r = 0; r < maxRows; r++) {
            const minLeft = rowEnds[r] > 0 ? rowEnds[r] + EVENT_GAP : 0;
            const left = Math.max(item.idealLeft, minLeft);
            if (
                r === 0
                || left < pick.left
                || (left === pick.left && r < pick.row)
            ) {
                pick = { left, row: r };
            }
        }
        if (pick.left > item.idealLeft + 0.5) item._shifted = true;
        rowEnds[pick.row] = pick.left + w;
        maxRowUsed = Math.max(maxRowUsed, pick.row);
        placements.push({ ...item, ...pick });
    }
    return { placements, rowCount: maxRowUsed + 1 };
}

function clampMidi(n) {
    return Math.max(0, Math.min(127, Math.round(n)));
}

function guessKey(pitches) {
    const hist = {};
    for (const p of pitches) {
        const k = (p | 0) % 12;
        hist[k] = (hist[k] || 0) + 1;
    }
    let best = 0;
    let score = -1;
    for (let t = 0; t < 12; t++) {
        let s = 0;
        for (const off of MAJOR) s += hist[(t + off) % 12] || 0;
        if (s > score) {
            score = s;
            best = t;
        }
    }
    return best;
}

/** @returns {{ digit: string, high: number, low: number, acc: boolean, accDir: 'sharp'|'flat'|null }} */
function glyph(midiNum, tonic) {
    const n = clampMidi(midiNum);
    const rel = ((n % 12) - tonic + 12) % 12;
    const oct = Math.floor(n / 12) - 5;
    let digit;
    let acc = false;
    let accDir = null;
    const i = MAJOR.indexOf(rel);
    if (i >= 0) digit = String(i + 1);
    else {
        let ni = 0;
        let d = 99;
        MAJOR.forEach((off, j) => {
            const dd = Math.min(Math.abs(off - rel), 12 - Math.abs(off - rel));
            if (dd < d) {
                d = dd;
                ni = j;
            }
        });
        digit = String(ni + 1);
        acc = true;
        const base = MAJOR[ni];
        const up = (rel - base + 12) % 12;
        accDir = up === 1 ? 'sharp' : 'flat';
    }
    const accMark = acc ? (accDir === 'flat' ? '♭' : '♯') : '';
    return {
        digit: acc ? `${digit}${accMark}` : digit,
        high: Math.min(Math.max(oct, 0), 3),
        low: oct < 0 ? Math.min(-oct, 3) : 0,
        acc,
        accDir,
    };
}

function durClassFromGap(gapMs) {
    const q = gapMs / BEAT_MS;
    if (q >= 3.5) return 'whole';
    if (q >= 1.9) return 'half';
    if (q >= 1.4) return 'dotted';
    if (q >= 0.9) return 'quarter';
    if (q >= 0.4) return 'eighth';
    return 'sixteenth';
}

function appendOctaveDots(stack, count, place) {
    const n = count | 0;
    if (n <= 0) return;
    const wrap = document.createElement('span');
    wrap.className = `${place} jp-oct-wrap`;
    wrap.textContent = '·'.repeat(n);
    wrap.setAttribute('aria-hidden', 'true');
    stack.appendChild(wrap);
}

function buildNoteEl(g, durKey, { drum = false, drumText = '' } = {}) {
    const note = document.createElement('span');
    note.className = `jp-note dur-${durKey}${drum ? ' drum' : ''}`;
    if (JIANPU_COLOR_MODE) note.classList.add('jp-color-note');
    if (drum) {
        const core = document.createElement('span');
        core.className = 'jp-n';
        core.textContent = drumText || '?';
        note.appendChild(core);
        if (JIANPU_COLOR_MODE) note.classList.add('jp-oct-drum');
        return note;
    }

    note.classList.add(octaveColorClass(netOctave(g)));
    note.classList.add(durationBgClass(durKey));
    const accCls = accidentalWeightClass(g);
    if (accCls) note.classList.add(accCls);

    const head = document.createElement('span');
    head.className = 'jp-head';
    const stack = document.createElement('span');
    stack.className = 'jp-n-stack jp-pitch-bg';
    if (!JIANPU_COLOR_MODE) {
        appendOctaveDots(stack, g.high, 'jp-high');
    }
    const core = document.createElement('span');
    core.className = 'jp-n';
    core.textContent = melodicDigitText(g);
    stack.appendChild(core);
    if (!JIANPU_COLOR_MODE) {
        appendOctaveDots(stack, g.low, 'jp-low');
    }
    head.appendChild(stack);
    if (durKey === 'dotted' && !JIANPU_COLOR_MODE) {
        const durDot = document.createElement('span');
        durDot.className = 'jp-dur-dot';
        durDot.textContent = '·';
        head.appendChild(durDot);
    }
    note.appendChild(head);

    if (!JIANPU_COLOR_MODE) {
        if (durKey === 'eighth' || durKey === 'sixteenth') {
            const ul = document.createElement('span');
            ul.className = 'jp-ul';
            note.appendChild(ul);
            if (durKey === 'sixteenth') {
                const ul2 = document.createElement('span');
                ul2.className = 'jp-ul jp-ul2';
                note.appendChild(ul2);
            }
        } else {
            if (durKey === 'half') note.classList.add('dur-half-line');
            if (durKey === 'whole') note.classList.add('dur-whole-line');
            if (durKey === 'dotted') note.classList.add('dur-dotted-mark');
        }
    }
    return note;
}

/** @deprecated 导出保留 */
export function midiToJianpu(midi, { transpose = 0, drum = false } = {}) {
    const n = clampMidi(midi + transpose);
    if (drum) {
        const name = DRUM_NOTES[n];
        return { drum: true, text: name || String(n) };
    }
    const g = glyph(n, 0);
    return { drum: false, text: g.digit, num: parseInt(g.digit, 10) || 0 };
}

function batchSizesInList(list) {
    const sizes = [];
    let i = 0;
    while (i < list.length) {
        let j = i + 1;
        while (j < list.length && list[j].ms - list[i].ms < CHORD_MS) j++;
        sizes.push(j - i);
        i = j;
    }
    return sizes;
}

function notesInMeasureRange(notes, miFrom, miTo) {
    const t0 = miFrom * MEASURE_MS;
    const t1 = miTo * MEASURE_MS;
    return (notes || []).filter((e) => {
        const ms = e.ms | 0;
        return ms >= t0 && ms < t1;
    });
}

/** 和弦叠音 + 小节内防叠行数 → 行高 */
function scanLaneLayout(notes, pxPerMs) {
    if (!notes?.length) {
        return {
            maxStack: 1,
            maxMeasNotes: 0,
            railHeight: LANE_BASE_H + LANE_ACC_HEADROOM,
        };
    }
    const byMeas = new Map();
    for (const e of notes) {
        const mi = Math.floor(e.ms / MEASURE_MS);
        if (!byMeas.has(mi)) byMeas.set(mi, []);
        byMeas.get(mi).push(e);
    }
    let maxChord = 1;
    let maxMeasNotes = 0;
    let maxHRows = 1;
    const ppm = pxPerMs || 0.05;

    for (const [mi, raw] of byMeas.entries()) {
        const list = raw.slice().sort((a, b) => a.ms - b.ms);
        maxMeasNotes = Math.max(maxMeasNotes, list.length);
        const dense = list.length >= DENSE_MEASURE_N;
        const grid = computeMeasureGrid(ppm, dense);
        for (const cell of groupGridCells(listToBatches(list), mi, grid)) {
            maxChord = Math.max(maxChord, cell.notes.length);
        }
        maxHRows = 1;
    }

    const verticalNeed = Math.max(1, Math.min(8, Math.max(maxChord, maxHRows)));
    const railHeight = LANE_BASE_H + LANE_ACC_HEADROOM + (verticalNeed - 1) * LANE_STACK_STEP;
    return {
        maxStack: verticalNeed,
        maxMeasNotes,
        railHeight,
    };
}

function buildTrackNotesList(allEvents, trackId) {
    let notes = buildPracticeNoteList(allEvents, new Set([trackId]));
    if (!notes.length) {
        notes = (allEvents || [])
            .filter((e) => {
                if (e.type !== 0x90 || e.b <= 0) return false;
                if (e.jianpuLane === trackId) return true;
                return practiceIdForEvent(e, allEvents) === trackId;
            })
            .sort((a, b) => a.ms - b.ms || (a.ord | 0) - (b.ord | 0));
    }
    if (notes.length > MAX_NOTES_PER_LANE) notes = notes.slice(0, MAX_NOTES_PER_LANE);
    return notes;
}

function applyRevealProgress(notes, ctx, trackId) {
    const list = notes || [];
    if (!ctx?.revealProgressTrackIds?.has(trackId)) return list;
    const cap = ctx.liveRevealMs ?? 0;
    return list.filter((e) => (e.ms | 0) <= (cap | 0));
}

/** 将 [0, period) 内的音符按周长平铺到 [msFrom, msTo) 可视窗 */
function tileLoopNotesForWindow(notes, periodMs, msFrom, msTo) {
    const src = notes || [];
    const period = periodMs | 0;
    if (!src.length || period <= 0 || msTo <= msFrom) return src;
    const t0 = msFrom | 0;
    const t1 = msTo | 0;
    const out = [];
    for (const n of src) {
        const baseMs = n.ms | 0;
        let k = Math.ceil((t0 - baseMs) / period);
        if (k < 0) k = 0;
        let ms = baseMs + k * period;
        while (ms < t1) {
            if (ms >= t0) {
                out.push(ms === baseMs ? n : { ...n, ms });
            }
            k += 1;
            ms = baseMs + k * period;
        }
    }
    out.sort((a, b) => a.ms - b.ms || (a.ord | 0) - (b.ord | 0));
    if (out.length > MAX_NOTES_PER_LANE) return out.slice(0, MAX_NOTES_PER_LANE);
    return out;
}

function notesForTrack(ctx, trackId, miStart, miEnd) {
    const page = ctx?.pageNotesMap;
    const period = ctx.loopTilePeriods?.get(trackId) | 0;
    const tile = period > 0 && miStart != null && miEnd != null;
    let notes;
    if (tile) {
        notes = buildTrackNotesList(ctx?.allEvents, trackId);
        const msFrom = miStart * MEASURE_MS;
        const msTo = miEnd * MEASURE_MS;
        notes = tileLoopNotesForWindow(notes, period, msFrom, msTo);
    } else if (page?.has(trackId)) notes = page.get(trackId) || [];
    else if (ctx?.notesByTrack?.has(trackId)) notes = ctx.notesByTrack.get(trackId);
    else notes = buildTrackNotesList(ctx?.allEvents, trackId);
    return applyRevealProgress(notes, ctx, trackId);
}

function ensurePageNotesForMeasures(ctx, miStart, miEnd) {
    if (!ctx?.allEvents?.length || !ctx.playable?.length) return;
    const liveTail = ctx.live ? `|${ctx.allEvents.length}` : '';
    let tileKey = '';
    if (ctx.loopTilePeriods?.size) {
        tileKey = `|tile:${[...ctx.loopTilePeriods.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([k, v]) => `${k}:${v}`).join(',')}`;
    }
    const key = `${miStart}|${miEnd}${liveTail}${tileKey}`;
    if (ctx._pageNotesKey === key && ctx.pageNotesMap) return;
    const msFrom = miStart * MEASURE_MS;
    const msTo = miEnd * MEASURE_MS;
    ctx._pageNotesKey = key;
    ctx.pageNotesMap = buildPageTrackNotesMap(ctx.allEvents, ctx.playable, msFrom, msTo);
    if (!ctx.tonicByTrack) ctx.tonicByTrack = new Map();
    for (const t of ctx.playable) {
        const notes = ctx.pageNotesMap.get(t.id);
        if (notes?.length) ctx.tonicByTrack.set(t.id, trackTonicFromNotes(notes));
    }
}

function trackTonicFromNotes(notes) {
    const mel = (notes || []).filter((e) => !e.drum && (e.ch | 0) !== 9).map((e) => e.a | 0);
    return mel.length ? guessKey(mel) : 0;
}

function buildMeasureIndexForRange(pageNotes, tonic) {
    const byMeas = new Map();
    for (const e of pageNotes || []) {
        const mi = Math.floor(e.ms / MEASURE_MS);
        if (!byMeas.has(mi)) byMeas.set(mi, []);
        byMeas.get(mi).push(e);
    }
    return { byMeas, tonic: tonic | 0 };
}

function appendMeasures(rail, index, routeForChannel, layout, miFrom, miTo, pageMiStart) {
    const { byMeas, tonic } = index;
    const ppm = rail._pxPerMs;
    for (let mi = miFrom; mi < miTo; mi++) {
        const meas = document.createElement('div');
        meas.className = 'jp-measure';
        const left = (mi - pageMiStart) * MEASURE_MS * ppm;
        const w = MEASURE_MS * rail._pxPerMs;
        meas.style.left = `${left}px`;
        meas.style.width = `${w}px`;
        const list = (byMeas.get(mi) || []).slice().sort((a, b) => a.ms - b.ms);
        const dense = list.length >= DENSE_MEASURE_N;
        if (dense) meas.classList.add('jp-measure-dense');

        const grid = computeMeasureGrid(ppm, dense);
        meas.style.setProperty('--jp-slot-px', `${grid.slotPx}px`);

        const occupied = new Map();
        for (const cell of groupGridCells(listToBatches(list), mi, grid)) {
            occupied.set(cell.slot, cell);
        }
        const slots = grid.slotsPerMeasure | 0;
        for (let slot = 0; slot < slots; slot++) {
            const slotEl = document.createElement('span');
            slotEl.className = 'jp-grid-cell';
            if (JIANPU_COLOR_MODE) slotEl.classList.add('jp-grid-cell-slot');
            slotEl.dataset.slot = String(slot);
            slotEl.style.left = `${slot * grid.slotPx}px`;
            slotEl.style.width = `${grid.slotPx}px`;
            const cell = occupied.get(slot);
            if (cell?.notes?.length) {
                slotEl.dataset.ms = String(cell.ms);
                const ev = document.createElement('span');
                ev.className = 'jp-event jp-event-grid';
                const durKey = pickDurKeyForBatches(cell.batches);
                appendNotesToEvent(ev, cell.notes, durKey, tonic, routeForChannel, dense);
                slotEl.appendChild(ev);
            }
            meas.appendChild(slotEl);
        }
        rail.appendChild(meas);
    }
}

function fillLaneRailPage(rail, pageNotes, routeForChannel, layout, miStart, miEnd, tonic) {
    rail.style.width = '100%';
    rail.style.minWidth = '0';
    if (layout?.railHeight) {
        rail.style.height = `${layout.railHeight}px`;
        rail.style.minHeight = `${layout.railHeight}px`;
    }
    const index = buildMeasureIndexForRange(pageNotes, tonic);
    appendMeasures(rail, index, routeForChannel, layout, miStart, miEnd, miStart);
}

export class LiveJianpuPanel {
    constructor(root) {
        this.root = root;
        this.pagerBar =
            document.getElementById('jp-pager-bar') || root?.querySelector('.jp-pager-bar');
        this.trackPageEl = document.getElementById('jp-track-page');
        this.timePageEl = document.getElementById('jp-time-page');
        if (JIANPU_COLOR_MODE && root) root.classList.add('jp-color-mode');
        if (JIANPU_COLOR_MODE && this.pagerBar) this.pagerBar.classList.add('jp-color-mode');
        this.streamWrap = root?.querySelector('.live-jianpu-stream-wrap');
        this.scrollEl = root?.querySelector('.jp-timeline-scroll');
        this.innerEl = root?.querySelector('.jp-timeline-inner');
        this.playheadEl = root?.querySelector('.jp-playhead');
        this.lanesHost = root?.querySelector('.jp-lanes') || root?.querySelector('.live-jianpu-pages');
        this.hasScore = false;
        this.durationMs = 0;
        this.pxPerMs = 0.04;
        this._pianoMetrics = null;
        this._loadGen = 0;
        /** @type {Set<string>} */
        this.mutedTracks = new Set();
        /** @type {Map<string, HTMLElement>} */
        this.laneEls = new Map();
        this._playheadPx = -1;
        this._revealDrawBucket = -1;
        this._lastPlayheadMs = 0;
        this._scoreCtx = null;
        this._trackPage = 0;
        this._timePage = 0;
        this._measuresPerView = 6;
        this._nMeas = 0;
        this._trackPageCount = 1;
        this._timePageCount = 1;
        /** @type {{ start: number, span: number }[]} 轨页锚点：首次进入该页时锁定 start/span */
        this._trackPageAnchors = [];
        this._lastAvailH = -1;
        /** 时间窗变化时清空锚点 */
        this._trackAnchorPlanKey = '';
        this._laneAvailPx = null;
        this._sliceRefitDepth = 0;
        this._notesPrepGen = 0;
        this._bindPager();
        this._mountPlayCtrls();
        this._viewportObs = null;
        this._viewportObsH = 0;
        this._ensureViewportObserver();
    }

    _bindPager() {
        if (!this.pagerBar || this.pagerBar.dataset.bound) return;
        this.pagerBar.dataset.bound = '1';
        this.pagerBar.addEventListener('click', (e) => {
            const btn = e.target.closest('[data-page]');
            if (!btn) return;
            this._onPageNav(btn.getAttribute('data-page'));
        });
    }

    _calcMeasuresPerView(viewW) {
        const usable = Math.max(160, (viewW | 0) - LANE_LABEL_W);
        const perMeasPxTarget = isMobile() ? 72 : 88;
        return Math.max(3, Math.min(6, Math.floor(usable / perMeasPxTarget)));
    }

    _viewRailWidthPx() {
        const viewW = this.scrollEl?.clientWidth || this.streamWrap?.clientWidth || 480;
        return Math.max(120, (viewW | 0) - LANE_LABEL_W);
    }

    _syncPxPerMsForPage(pageMeas) {
        const live = this._scoreCtx?.live === true;
        const count = live
            ? Math.max(1, this._measuresPerView | 0)
            : Math.max(1, pageMeas | 0);
        const usable = this._viewRailWidthPx();
        this.pxPerMs = usable / count / MEASURE_MS;
    }

    _availableLaneHeightPx() {
        const scroll = this.scrollEl;
        if (scroll) {
            const sh = scroll.clientHeight;
            if (sh >= 24) return Math.max(LANE_BASE_H, sh);
            const sr = scroll.getBoundingClientRect();
            if (sr.height >= 24) return Math.max(LANE_BASE_H, Math.round(sr.height));
        }
        const wrap = this.streamWrap;
        if (wrap) {
            let h = wrap.clientHeight;
            if (h < 24) {
                const wr = wrap.getBoundingClientRect();
                if (wr.height >= 24) h = wr.height;
            }
            if (h >= 24) return Math.max(LANE_BASE_H, Math.round(h));
        }
        const root = this.root;
        if (root && !root.classList.contains('hidden')) {
            const rh = root.clientHeight;
            if (rh >= 32) {
                const head = root.querySelector('.live-jianpu-head');
                const headH = head ? head.offsetHeight : 0;
                return Math.max(LANE_BASE_H, Math.round(rh - headH - 4));
            }
        }
        const pane = document.getElementById('pane-play');
        const pr = pane?.getBoundingClientRect();
        if (pr?.height >= 48) {
            return Math.max(LANE_BASE_H, Math.round(pr.height * 0.48));
        }
        return 120;
    }

    _estimateLaneLabelHeightPx(trackName) {
        const n = String(trackName || '');
        const nameLines = n.length > 16 ? 2 : 1;
        return 8 + nameLines * 12 + 11;
    }

    _laneHeightForTrack(trackMeta, ctx, miStart, miEnd) {
        const notes = notesForTrack(ctx, trackMeta.id, miStart, miEnd);
        const minH = LANE_BASE_H + LANE_ACC_HEADROOM;
        const labelH = this._estimateLaneLabelHeightPx(trackMeta.name);
        if (!notes.length) return Math.max(minH, labelH);
        const pageNotes = notesInMeasureRange(notes, miStart, miEnd);
        const railH = scanLaneLayout(pageNotes, this.pxPerMs).railHeight;
        return Math.max(railH, labelH);
    }

    /** 当前页已绘轨占高（含轨间分隔） */
    _measureLanesUsedPx() {
        const host = this.lanesHost;
        if (!host?.children?.length) return 0;
        let total = 0;
        for (let i = 0; i < host.children.length; i++) {
            if (i > 0) total += LANE_ROW_GAP;
            const r = host.children[i].getBoundingClientRect();
            total += Math.ceil(r.height);
        }
        return total;
    }

    _laneAreaBudgetPx() {
        const fromMeasure = this._laneAvailPx;
        const base = typeof fromMeasure === 'number' && fromMeasure > 0
            ? fromMeasure
            : this._availableLaneHeightPx();
        return Math.max(LANE_BASE_H, Math.floor(base));
    }

    _syncTrackAnchorPlan(miStart, miEnd) {
        const planKey = `${miStart}|${miEnd}|${this.pxPerMs.toFixed(5)}`;
        if (this._trackAnchorPlanKey === planKey) return;
        this._trackAnchorPlanKey = planKey;
        this._trackPageAnchors = [];
    }

    /** 进入轨页时一次性计算：从 fromIndex 起当前视口最多容纳几条轨 */
    _packSpanFrom(fromIndex, miStart, miEnd) {
        const ctx = this._scoreCtx;
        if (!ctx?.playable?.length) return 1;
        const available = Math.max(
            LANE_BASE_H,
            this._laneAreaBudgetPx() - LANE_PACK_FUDGE,
        );
        let used = 0;
        let count = 0;
        for (let k = fromIndex; k < ctx.playable.length && count < MAX_TRACKS_PER_PAGE; k++) {
            const h = this._laneHeightForTrack(ctx.playable[k], ctx, miStart, miEnd);
            const gap = count > 0 ? LANE_ROW_GAP : 0;
            const need = count === 0 ? h : used + gap + h;
            if (count > 0 && need > available) break;
            used = need;
            count++;
        }
        return Math.max(1, count);
    }

    /**
     * 轨页锚点：首次翻到该页时定 start/span，之后不改，便于跟奏。
     * @returns {{ start: number, span: number } | null}
     */
    _materializeTrackPage(pageIndex, miStart, miEnd) {
        if (pageIndex < 0) return null;
        const existing = this._trackPageAnchors[pageIndex];
        if (existing) return existing;
        const ctx = this._scoreCtx;
        if (!ctx?.playable?.length) return null;

        if (pageIndex === 0) {
            const anchor = { start: 0, span: this._packSpanFrom(0, miStart, miEnd) };
            this._trackPageAnchors[0] = anchor;
            return anchor;
        }
        const prev = this._materializeTrackPage(pageIndex - 1, miStart, miEnd);
        if (!prev) return null;
        const start = prev.start + prev.span;
        if (start >= ctx.playable.length) return null;
        const anchor = { start, span: this._packSpanFrom(start, miStart, miEnd) };
        this._trackPageAnchors[pageIndex] = anchor;
        return anchor;
    }

    _syncTrackPageCount(miStart, miEnd) {
        const playable = this._scoreCtx?.playable;
        if (!playable?.length) {
            this._trackPageCount = 1;
            return;
        }
        this._materializeTrackPage(this._trackPage, miStart, miEnd);
        const m = this._trackPageAnchors.length;
        if (m === 0) {
            this._trackPageCount = 1;
            return;
        }
        const last = this._trackPageAnchors[m - 1];
        const more = last.start + last.span < playable.length;
        this._trackPageCount = Math.max(1, more ? m + 1 : m);
        if (this._trackPage >= this._trackPageCount) {
            this._trackPage = Math.max(0, this._trackPageCount - 1);
        }
    }

    /** 动态高度：只决定本页画几条，不改锚点 start */
    _countVisibleFromAnchor(anchor, miStart, miEnd) {
        if (!anchor?.span || !this._scoreCtx?.playable?.length) return 0;
        const ctx = this._scoreCtx;
        const available = Math.max(
            LANE_BASE_H,
            this._laneAreaBudgetPx() - LANE_PACK_FUDGE,
        );
        const cap = Math.min(anchor.span, MAX_TRACKS_PER_PAGE);
        let used = 0;
        let count = 0;
        for (let k = 0; k < cap; k++) {
            const idx = anchor.start + k;
            const t = ctx.playable[idx];
            if (!t) break;
            const h = this._laneHeightForTrack(t, ctx, miStart, miEnd);
            const gap = count > 0 ? LANE_ROW_GAP : 0;
            const need = count === 0 ? h : used + gap + h;
            if (count > 0 && need > available) break;
            used = need;
            count++;
        }
        return Math.max(1, Math.min(count || 1, cap));
    }

    _onPageNav(action) {
        if (!this._scoreCtx || this._scoreCtx.gen !== this._loadGen) return;
        const timeNav =
            action === 'time-prev' || action === 'time-next';
        if (action === 'time-prev' && this._timePage > 0) {
            this._timePage--;
        } else if (action === 'time-next' && this._timePage < this._timePageCount - 1) {
            this._timePage++;
        } else if (action === 'track-prev' && this._trackPage > 0) {
            this._trackPage--;
        } else if (action === 'track-next' && this._trackPage < this._trackPageCount - 1) {
            this._trackPage++;
        } else {
            return;
        }
        this._invalidateLaneBudget();
        if (timeNav) {
            this._trackAnchorPlanKey = '';
            this._trackPageAnchors = [];
        }
        this.renderCurrentPage();
    }

    _updatePagerUi() {
        const tp = this._trackPage + 1;
        const tt = this._trackPageCount;
        const mp = this._timePage + 1;
        const mt = this._timePageCount;
        const hideTrack = this._trackPageCount <= 1;
        const hideTime = this._timePageCount <= 1;
        if (this.trackPageEl) this.trackPageEl.textContent = hideTrack ? '' : `${tp}/${tt}`;
        if (this.timePageEl) this.timePageEl.textContent = hideTime ? '' : `${mp}/${mt}`;
        if (!this.pagerBar) return;
        const prevT = this.pagerBar.querySelector('[data-page="track-prev"]');
        const nextT = this.pagerBar.querySelector('[data-page="track-next"]');
        const prevM = this.pagerBar.querySelector('[data-page="time-prev"]');
        const nextM = this.pagerBar.querySelector('[data-page="time-next"]');
        if (prevT) prevT.disabled = this._trackPage <= 0;
        if (nextT) nextT.disabled = this._trackPage >= this._trackPageCount - 1;
        if (prevM) prevM.disabled = this._timePage <= 0;
        if (nextM) nextM.disabled = this._timePage >= this._timePageCount - 1;
        this.pagerBar.querySelector('.jp-pager-tracks')?.classList.toggle('hidden', hideTrack);
        this.pagerBar.querySelector('.jp-pager-time')?.classList.toggle('hidden', hideTime);
    }

    renderCurrentPage() {
        const ctx = this._scoreCtx;
        if (!ctx || ctx.gen !== this._loadGen || !this.lanesHost) return;

        const miStart = this._timePage * this._measuresPerView;
        const miEnd = Math.min(this._nMeas, miStart + this._measuresPerView);
        ensurePageNotesForMeasures(ctx, miStart, miEnd);
        const pageMeas = Math.max(1, miEnd - miStart);
        this._syncPxPerMsForPage(pageMeas);
        this._pageGrid = computeMeasureGrid(this.pxPerMs, false);
        if (this.innerEl) this.innerEl.style.width = '100%';

        this._syncTrackAnchorPlan(miStart, miEnd);
        const anchor = this._materializeTrackPage(this._trackPage, miStart, miEnd) || {
            start: 0,
            span: Math.min(TRACKS_PER_VIEW_FALLBACK, ctx.playable.length),
        };
        this._syncTrackPageCount(miStart, miEnd);
        const visibleCount = this._countVisibleFromAnchor(anchor, miStart, miEnd);

        this.laneEls.clear();
        this.lanesHost.innerHTML = '';

        const tracks = ctx.playable.slice(anchor.start, anchor.start + visibleCount);

        for (const t of tracks) {
            const notes = notesForTrack(ctx, t.id, miStart, miEnd);
            const isRevealLane = ctx.revealProgressTrackIds?.has(t.id);
            if (!notes.length && !isRevealLane) continue;
            const pageNotes = notesInMeasureRange(notes, miStart, miEnd);
            const layout = scanLaneLayout(pageNotes, this.pxPerMs);
            const tonic = ctx.tonicByTrack?.get(t.id) ?? trackTonicFromNotes(notes);

            const lane = document.createElement('div');
            lane.className = 'jp-lane';
            lane.classList.add(`jp-lane-stack-${layout.maxStack}`);
            if (layout.maxMeasNotes >= DENSE_MEASURE_N) lane.classList.add('jp-lane-busy');
            lane.style.minHeight = `${layout.railHeight}px`;
            lane.dataset.trackId = t.id;
            if (this.mutedTracks.has(t.id)) lane.classList.add('muted');

            const label = document.createElement('button');
            label.type = 'button';
            label.className = 'jp-lane-label';
            label.style.minHeight = `${layout.railHeight}px`;
            const nameEl = document.createElement('span');
            nameEl.className = 'jp-lane-name';
            nameEl.textContent = t.name;
            const metaEl = document.createElement('span');
            metaEl.className = 'jp-lane-meta';
            const trackNoteCount = Math.max(0, t.noteOns | 0);
            metaEl.textContent = trackNoteCount ? `音符 ${trackNoteCount}` : '本页无音';
            label.append(nameEl, metaEl);
            label.title = `${t.name} · 音符 ${trackNoteCount} 条（点按禁用播放）`;
            label.addEventListener('click', (ev) => {
                ev.preventDefault();
                ev.stopPropagation();
                this.toggleTrackMute(t.id);
            });

            const rail = document.createElement('div');
            rail.className = 'jp-lane-rail';
            rail._pxPerMs = this.pxPerMs;
            fillLaneRailPage(rail, pageNotes, ctx.routeForChannel, layout, miStart, miEnd, tonic);

            lane.appendChild(label);
            lane.appendChild(rail);
            this.lanesHost.appendChild(lane);
            this.laneEls.set(t.id, lane);
        }

        this._pruneMutedTracks();
        this._syncMuteUi();
        this._updatePagerUi();
        this._playheadPx = -1;
        this.setPlayheadMs(this._lastPlayheadMs, { autoPage: false });
        this._scheduleTrackSliceRefit(miStart, miEnd);
    }

    _scheduleTrackSliceRefit(miStart, miEnd) {
        if (this._sliceRefitDepth >= 2) return;
        requestAnimationFrame(() => {
            const ctx = this._scoreCtx;
            if (!ctx || ctx.gen !== this._loadGen || !this.lanesHost) return;
            const avail = this._availableLaneHeightPx();
            const used = this._measureLanesUsedPx();
            const over = used - avail;
            if (over <= LANE_OVERFLOW_SLOP) return;

            this._laneAvailPx = Math.max(
                LANE_BASE_H,
                Math.floor(avail - over - LANE_PACK_FUDGE),
            );
            this._sliceRefitDepth += 1;
            try {
                this.renderCurrentPage();
            } finally {
                this._sliceRefitDepth -= 1;
            }
        });
    }

    setPianoMetricsHook(fn) {
        this._pianoMetrics = typeof fn === 'function' ? fn : null;
    }

    /** 钢琴收起/展开或视口高度变化后，重算可展示轨高与分页 */
    refitViewport() {
        if (!this.shouldShowTracks() || !this._scoreCtx) return;
        this._invalidateLaneBudget();
        requestAnimationFrame(() => {
            requestAnimationFrame(() => {
                if (!this._scoreCtx || !this.shouldShowTracks()) return;
                this.renderCurrentPage();
            });
        });
    }

    _invalidateLaneBudget() {
        this._lastAvailH = -1;
        this._laneAvailPx = null;
    }

    _clearTrackPageAnchors() {
        this._trackAnchorPlanKey = '';
        this._trackPageAnchors = [];
    }

    _ensureViewportObserver() {
        const el = this.streamWrap || this.scrollEl || this.root;
        if (!el || this._viewportObs) return;
        const onResize = () => {
            if (!this.shouldShowTracks() || !this._scoreCtx) return;
            const h = el.clientHeight;
            if (h < 8 || Math.abs(h - this._viewportObsH) < 2) return;
            this._viewportObsH = h;
            this._invalidateLaneBudget();
            requestAnimationFrame(() => {
                if (!this._scoreCtx || !this.shouldShowTracks()) return;
                this.renderCurrentPage();
            });
        };
        this._viewportObs = new ResizeObserver(() => onResize());
        this._viewportObs.observe(el);
    }

    onPlayTab() {
        const pane = document.getElementById('pane-play');
        return !!(pane && pane.classList.contains('active'));
    }

    isLandscape() {
        return document.documentElement.dataset.orient === 'landscape';
    }

    shouldShowTracks() {
        return this.onPlayTab() && this.hasScore && this.isLandscape();
    }

    /** 横屏演奏页：无 MIDI 时也显示图例与演奏控件 */
    shouldShowPanel() {
        return this.onPlayTab() && this.isLandscape();
    }

    shouldShow() {
        return this.shouldShowTracks();
    }

    syncPaneLayout() {
        const pane = document.getElementById('pane-play');
        if (pane) pane.classList.toggle('has-accomp-score', this.shouldShowTracks());
        if (this._pianoMetrics && document.documentElement.dataset.orient === 'portrait') {
            this._pianoMetrics();
        }
    }

    _mountPlayCtrls() {
        const host = document.querySelector('.play-ctrls-host');
        if (!host) return;
        const playBar = document.querySelector('#pane-play > .play-bar.bottom');
        if (!this.isLandscape() && playBar) {
            if (host.parentElement !== playBar) playBar.appendChild(host);
            return;
        }
        const dock = this.pagerBar;
        if (this.shouldShowPanel() && dock) {
            if (host.parentElement !== dock) dock.insertBefore(host, dock.firstChild);
        } else if (playBar) {
            if (host.parentElement !== playBar) playBar.appendChild(host);
        }
    }

    syncVisible() {
        if (!this.root) return;
        const showPanel = this.shouldShowPanel();
        const showTracks = this.shouldShowTracks();
        this.root.classList.toggle('hidden', !showTracks);
        this.root.setAttribute('aria-hidden', showTracks ? 'false' : 'true');
        this.root.classList.remove('jp-guide-only');
        if (this.pagerBar) {
            this.pagerBar.classList.toggle('hidden', !showPanel);
            this.pagerBar.setAttribute('aria-hidden', showPanel ? 'false' : 'true');
        }
        if (this.streamWrap) {
            this.streamWrap.classList.toggle('hidden', !showTracks);
        }
        if (!this.isLandscape()) {
            const pane = document.getElementById('pane-play');
            pane?.classList.remove('piano-collapsed');
        }
        this.syncPaneLayout();
        this._mountPlayCtrls();
        if (showPanel) this._updatePagerUi();
        if (!showPanel && this._pianoMetrics && !this.isLandscape()) {
            this._pianoMetrics();
        }
        if (showTracks && this.hasScore && this._scoreCtx) {
            requestAnimationFrame(() => {
                this._lastAvailH = -1;
                this.renderCurrentPage();
            });
        }
    }

    setStatus() {
        /* 说明文字已去掉，省竖屏空间 */
    }

    setPracticeTitle(text) {
        if (this.root && text) this.root.setAttribute('aria-label', text);
    }

    clearScore() {
        this._loadGen += 1;
        this._notesPrepGen = 0;
        this._scoreCtx = null;
        this._trackPage = 0;
        this._timePage = 0;
        this._trackPageAnchors = [];
        this._trackAnchorPlanKey = '';
        this._lastAvailH = -1;
        this._laneAvailPx = null;
        this.hasScore = false;
        this.durationMs = 0;
        this._revealDrawBucket = -1;
        this.mutedTracks.clear();
        this.laneEls.clear();
        if (this.lanesHost) this.lanesHost.innerHTML = '';
        if (this.innerEl) this.innerEl.style.width = '';
        this._playheadPx = -1;
        this.setPlayheadMs(0);
        this.syncVisible();
    }

    hasMutedTracks() {
        return this.mutedTracks.size > 0;
    }

    isTrackMuted(trackId) {
        return !!(trackId && this.mutedTracks.has(trackId));
    }

    _pruneMutedTracks() {
        const playable = this._scoreCtx?.playable;
        if (!playable?.length) return;
        const valid = new Set(playable.map((t) => t.id));
        for (const id of this.mutedTracks) {
            if (!valid.has(id)) this.mutedTracks.delete(id);
        }
    }

    _syncMuteUi() {
        for (const [id, lane] of this.laneEls) {
            lane.classList.toggle('muted', this.mutedTracks.has(id));
        }
    }

    toggleTrackMute(trackId) {
        if (!trackId) return;
        const now = performance.now();
        if (
            this._muteToggleGuard
            && this._muteToggleGuard.id === trackId
            && now - this._muteToggleGuard.t < 360
        ) {
            return;
        }
        this._muteToggleGuard = { id: trackId, t: now };
        if (this.mutedTracks.has(trackId)) this.mutedTracks.delete(trackId);
        else this.mutedTracks.add(trackId);
        this._syncMuteUi();
    }

    loadMultiTrackTimeline(allEvents, trackMeta, durationMs, routeForChannel, opts = {}) {
        if (!this.lanesHost || !this.innerEl) return 0;
        const gen = ++this._loadGen;
        this._scoreCtx = null;
        this.hasScore = false;
        this.mutedTracks.clear();
        this.laneEls.clear();
        this.lanesHost.innerHTML = '';
        this._trackPage = 0;
        this._timePage = 0;
        this._lastPlayheadMs = 0;
        this._trackPageAnchors = [];
        this._trackAnchorPlanKey = '';
        this._laneAvailPx = null;
        this._sliceRefitDepth = 0;

        const dur = Math.max(MEASURE_MS, durationMs || MEASURE_MS);
        this.durationMs = dur;
        const viewW = this.scrollEl?.clientWidth || this.streamWrap?.clientWidth || 480;
        this._measuresPerView = this._calcMeasuresPerView(viewW);
        this._nMeas = Math.ceil(dur / MEASURE_MS);
        this._timePageCount = Math.max(1, Math.ceil(this._nMeas / this._measuresPerView));
        this._lastAvailH = -1;

        const playable = (trackMeta || []).filter((t) => t.noteOns > 0);
        const laneCount = playable.length;

        if (gen !== this._loadGen) return 0;
        if (!laneCount) {
            this.hasScore = false;
            this._updatePagerUi();
            return 0;
        }

        const loopTile = opts.loopTilePeriods;
        this._scoreCtx = {
            gen,
            allEvents,
            playable,
            dur,
            routeForChannel,
            live: false,
            loopTilePeriods: loopTile?.size ? loopTile : null,
            notesByTrack: null,
            tonicByTrack: null,
            notesReady: true,
            _pageNotesKey: '',
            pageNotesMap: null,
        };
        this.hasScore = laneCount > 0;
        this.setPracticeTitle(laneCount ? `简谱 ${laneCount} 轨` : '简谱');
        this.syncVisible();
        requestAnimationFrame(() => {
            if (gen !== this._loadGen) return;
            this.renderCurrentPage();
            this.setPlayheadMs(0, { autoPage: false });
        });
        return 0;
    }

    /**
     * 录制中增量刷新：扩展时间轴、重绘当前页，保留分页/静音；竖线由 setPlayheadMs 驱动。
     */
    updateLiveTimeline(allEvents, trackMeta, durationMs, routeForChannel, cursorMs = 0, opts = {}) {
        const revealIds = opts.revealProgressTrackIds;
        const revealSet = revealIds?.length ? new Set(revealIds) : null;
        const loopTile = opts.loopTilePeriods;
        const loopTileMap = loopTile instanceof Map && loopTile.size ? loopTile : null;
        if (!this.lanesHost || !this.innerEl) return 0;
        const enteringFromStatic = !!(this._scoreCtx && this._scoreCtx.live !== true);
        const extendingLive = !!(this._scoreCtx && this._scoreCtx.live === true);
        const dur = extendingLive && !enteringFromStatic
            ? Math.max(MEASURE_MS, durationMs | 0, this.durationMs || 0)
            : Math.max(MEASURE_MS, durationMs | 0);
        const viewW = this.scrollEl?.clientWidth || this.streamWrap?.clientWidth || 480;
        const playable = (trackMeta || []).filter((t) => t.noteOns > 0);
        const cursor = Math.max(0, cursorMs | 0);

        if (!this._scoreCtx || this._scoreCtx.gen !== this._loadGen || enteringFromStatic) {
            const gen = ++this._loadGen;
            this.mutedTracks.clear();
            this.laneEls.clear();
            this.lanesHost.innerHTML = '';
            this._trackPage = 0;
            this._timePage = 0;
            this._lastPlayheadMs = 0;
            this._trackPageAnchors = [];
            this._trackAnchorPlanKey = '';
            this._laneAvailPx = null;
            this._sliceRefitDepth = 0;
            this.durationMs = dur;
            this._measuresPerView = this._calcMeasuresPerView(viewW);
            this._nMeas = Math.ceil(dur / MEASURE_MS);
            this._timePageCount = Math.max(1, Math.ceil(this._nMeas / this._measuresPerView));
            this._lastAvailH = -1;
            this._scoreCtx = {
                gen,
                allEvents,
                playable,
                dur,
                routeForChannel,
                live: true,
                revealProgressTrackIds: revealSet,
                liveRevealMs: revealSet?.size ? cursor : null,
                overdubMerged: !!opts.overdubMerged,
                loopTilePeriods: loopTileMap,
                notesByTrack: null,
                tonicByTrack: null,
                notesReady: true,
                _pageNotesKey: '',
                pageNotesMap: null,
            };
            this._revealDrawBucket = -1;
            this.hasScore = true;
            this.setPracticeTitle(playable.length ? `简谱 ${playable.length} 轨` : '简谱 · 录制');
            this.syncVisible();
            requestAnimationFrame(() => {
                if (gen !== this._loadGen) return;
                this.renderCurrentPage();
                this.setPlayheadMs(cursor, { autoPage: true });
            });
            return playable.length;
        }

        this.durationMs = dur;
        this._nMeas = Math.ceil(dur / MEASURE_MS);
        const needTimePage = Math.floor(cursor / MEASURE_MS / this._measuresPerView);
        const prevPage = this._timePage;
        this._timePageCount = Math.max(1, Math.ceil(this._nMeas / this._measuresPerView));
        if (this._timePage >= this._timePageCount) {
            this._timePage = Math.max(0, this._timePageCount - 1);
        }
        if (
            needTimePage !== prevPage
            && needTimePage >= 0
            && needTimePage < this._timePageCount
        ) {
            this._timePage = needTimePage;
        }
        this._scoreCtx = {
            ...this._scoreCtx,
            allEvents,
            playable,
            dur,
            routeForChannel,
            live: true,
            revealProgressTrackIds: revealSet ?? this._scoreCtx.revealProgressTrackIds,
            liveRevealMs: revealSet?.size ? cursor : this._scoreCtx.liveRevealMs,
            overdubMerged: opts.overdubMerged != null ? !!opts.overdubMerged : this._scoreCtx.overdubMerged,
            loopTilePeriods: loopTileMap ?? this._scoreCtx.loopTilePeriods,
            _pageNotesKey: '',
        };
        this.hasScore = true;
        if (playable.length) {
            this.setPracticeTitle(`简谱 ${playable.length} 轨`);
        }
        this._clearTrackPageAnchors();
        this._updatePagerUi();
        this.renderCurrentPage();
        this.setPlayheadMs(cursor, { autoPage: false });
        return playable.length;
    }

    /**
     * 仅渲染当前时间页；播放时自动翻时间页，竖线用 transform。
     */
    setPlayheadMs(ms, { autoPage = true } = {}) {
        if (!this.playheadEl) return;
        this._lastPlayheadMs = Math.max(0, ms | 0);
        if (!this._measuresPerView || !this._timePageCount) return;

        const ctx = this._scoreCtx;
        if (ctx?.revealProgressTrackIds?.size) {
            const cap = this._lastPlayheadMs;
            if (ctx.liveRevealMs !== cap) {
                ctx.liveRevealMs = cap;
                const bucket = Math.floor(cap / 80);
                if (bucket !== this._revealDrawBucket) {
                    this._revealDrawBucket = bucket;
                    this.renderCurrentPage();
                }
            }
        }

        const needTimePage = Math.floor(this._lastPlayheadMs / MEASURE_MS / this._measuresPerView);
        if (
            autoPage
            && needTimePage !== this._timePage
            && needTimePage >= 0
            && needTimePage < this._timePageCount
        ) {
            this._timePage = needTimePage;
            this.renderCurrentPage();
            this.setPlayheadMs(this._lastPlayheadMs, { autoPage: false });
            return;
        }

        const pageStartMs = this._timePage * this._measuresPerView * MEASURE_MS;
        const pageEndMs = pageStartMs + this._measuresPerView * MEASURE_MS;
        if (this._lastPlayheadMs < pageStartMs || this._lastPlayheadMs >= pageEndMs) {
            this.playheadEl.style.opacity = '0';
            return;
        }
        this.playheadEl.style.opacity = '1';
        const rel = this._lastPlayheadMs - pageStartMs;
        const ppm = this.pxPerMs || 0.05;
        const railW = this._viewRailWidthPx();
        const x = Math.round(
            LANE_LABEL_W + Math.max(0, Math.min(railW, rel * ppm)),
        );
        if (x === this._playheadPx) return;
        this._playheadPx = x;
        this.playheadEl.style.transform = `translate3d(${x}px,0,0)`;
    }

    resetPlaybackCursor({ skipRender = false } = {}) {
        this._timePage = 0;
        this._lastPlayheadMs = 0;
        this._playheadPx = -1;
        if (skipRender) return;
        if (this._scoreCtx) this.renderCurrentPage();
        else this.setPlayheadMs(0, { autoPage: false });
    }

    loadScoreSync() {
        return 0;
    }

    async loadScoreAsync() {
        return 0;
    }

    clear() {
        this.clearScore();
    }
}