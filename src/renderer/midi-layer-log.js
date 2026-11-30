/** 叠录排障：控制台执行 localStorage.setItem('midi-layer-debug','1') 后刷新 */

export const MIDI_LAYER_LOG_REV = 'rec-layers';

/** 排障开关：localStorage.setItem('midi-layer-debug','1') */
export function midiLayerDebugOn() {
    try {
        return localStorage.getItem('midi-layer-debug') === '1';
    } catch {
        return false;
    }
}

export function midiLayerLog(layer, message, detail) {
    if (!midiLayerDebugOn()) return '';
    let extra = '';
    if (detail !== undefined) {
        try {
            extra = ` ${JSON.stringify(detail)}`;
        } catch {
            extra = ` ${String(detail)}`;
        }
    }
    const line = `[MIDI scan][${layer}] ${message}${extra}`;
    console.log(line);
    return line;
}
