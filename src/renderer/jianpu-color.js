/**
 * 彩色简谱：能用颜色表达的符号不再画同类记号（以此类推）。
 *
 * | 含义     | 彩色表达   | 屏上字符 |
 * |----------|------------|----------|
 * | 八度     | 数字前景色 | 仅 1–7   |
 * | 时值     | 格内铺满底色 | 无附点/下划线/增时线 |
 * | 升半音 ♯ | 底色斜分 / | 不显示 ♯ |
 * | 降半音 ♭ | 底色斜分 \ | 不显示 ♭ |
 * | 鼓       | 棕灰字色   | 保留鼓名（非简谱数） |
 *
 * 预留：休止 0 专用底等。
 */
export const JIANPU_COLOR_MODE = true;

/** @param {{ digit?: string, acc?: boolean }} g */
export function melodicDigitText(g) {
    if (!g) return '';
    const d = String(g.digit ?? '');
    if (!JIANPU_COLOR_MODE) return d;
    return d.replace(/♯/g, '').replace(/♭/g, '');
}

/** @param {{ acc?: boolean, accDir?: 'sharp'|'flat'|null }} g */
export function accidentalWeightClass(g) {
    if (!JIANPU_COLOR_MODE || !g?.acc) return '';
    return g.accDir === 'flat' ? 'jp-acc-flat' : 'jp-acc-sharp';
}

/** @param {{ high?: number, low?: number }} g */
export function netOctave(g) {
    if (!g) return 0;
    const hi = g.high | 0;
    const lo = g.low | 0;
    if (hi > 0) return Math.min(3, hi);
    if (lo > 0) return -Math.min(3, lo);
    return 0;
}

/** @param {number} net */
export function octaveColorClass(net) {
    const n = net | 0;
    if (n > 0) return `jp-oct-p${n}`;
    if (n < 0) return `jp-oct-m${-n}`;
    return 'jp-oct-0';
}

/** @param {string} durKey */
export function durationBgClass(durKey) {
    const k = durKey || 'quarter';
    return `jp-dur-${k}`;
}