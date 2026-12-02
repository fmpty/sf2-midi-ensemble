/**
 * 是否允许该路由接收并播放 MIDI。
 * linked（ACL 在线、端口未开）仍算在线；仅显式 offline 或禁用则拒绝 Web 侧转发（原生 deliver 不受此限）。
 */
export function routeAcceptsMidiInput(route) {
    if (!route || route.enabled === false) return false;
    if (route.kind !== 'midi') return true;
    return route.online !== false;
}
