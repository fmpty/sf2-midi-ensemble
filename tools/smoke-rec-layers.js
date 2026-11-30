/**
 * 多层叠录乐器冒烟：鼓层 + 钢琴层 Program 是否与通道写死一致。
 * 运行：npx electron tools/smoke-rec-layers.js  （结果写入 tools/smoke-rec-layers.log）
 */
const { app, BrowserWindow } = require('electron');
const path = require('node:path');
const fs = require('node:fs');

const ROOT = path.join(__dirname, '..');
const REPORT = path.join(__dirname, 'smoke-rec-layers.log');
const lines = [];
const log = (s) => lines.push(String(s));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

require(path.join(ROOT, 'src', 'main', 'main.js'));

app.whenReady().then(async () => {
    await sleep(1500);
    const win = BrowserWindow.getAllWindows()[0];
    if (!win) {
        log('FAIL 未找到窗口');
        fs.writeFileSync(REPORT, lines.join('\n'), 'utf8');
        app.quit();
        return;
    }

    await win.webContents.executeJavaScript(
        "(() => { const b = document.getElementById('btn-start'); if (b) b.click(); return !!b; })()"
    );
    await sleep(8000);

    const result = await win.webContents.executeJavaScript(`(async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        for (let i = 0; i < 40; i++) {
            if (window.__ensemble?.engine?.started && window.__ensemble?.performance) break;
            await wait(250);
        }
        const ens = window.__ensemble;
        const perf = ens?.performance;
        const state = ens?.state;
        if (!ens?.engine?.started || !perf) {
            return {
                error: 'engine 或 performance API 未就绪',
                hasEns: !!ens,
                started: !!ens?.engine?.started,
                hasPerf: !!perf,
            };
        }

        const orderedRoutes = () => (state.order || [])
            .map((k) => state.routes[k])
            .filter((r) => r && (r.kind === 'virtual' || r.kind === 'midi'));
        const route = orderedRoutes()[0];
        if (!route) return { error: '无可用路由' };
        const wrapNotes = (fn) => {
            const o = ens.engine.noteOn.bind(ens.engine);
            ens.engine.noteOn = (ch, n, v) => { fn(ch, n, v); return o(ch, n, v); };
        };

        route.isDrum = true;
        route.drumProgram = 0;
        ens.applyRoute(route);

        perf.startRecording(orderedRoutes());
        wrapNotes(() => {});
        ens.engine.noteOn(route.channel, 38, 110);
        ens.engine.noteOn(route.channel, 42, 100);
        await new Promise((r) => setTimeout(r, 80));
        ens.engine.noteOff(route.channel, 38);
        ens.engine.noteOff(route.channel, 42);
        perf.stopRecording();

        const afterDrum = perf.getPerformanceEvents();
        const snap0 = perf.recordingLayerProgramSnapshot(afterDrum);

        route.isDrum = false;
        route.program = 0;
        ens.applyRoute(route);

        perf.startRecording(orderedRoutes(), { append: true });
        ens.engine.noteOn(route.channel, 60, 100);
        ens.engine.noteOn(route.channel, 64, 100);
        await new Promise((r) => setTimeout(r, 80));
        ens.engine.noteOff(route.channel, 60);
        ens.engine.noteOff(route.channel, 64);
        perf.stopRecording();

        const all = perf.getPerformanceEvents();
        const snap = perf.recordingLayerProgramSnapshot(all);
        const layer0 = snap.find((s) => s.layer === 0);
        const layer1 = snap.find((s) => s.layer === 1);
        const ok = !!(layer0 && layer0.drum && layer1 && !layer1.drum && layer0.ch !== layer1.ch);
        const noteChOk = all.every((e) => {
            if (e.type !== 0x90 && e.type !== 0x80) return true;
            if (e.recLayer == null) return true;
            const want = (e.recLayer === 0 ? layer0 : layer1)?.ch;
            return want == null || (e.ch | 0) === (want | 0);
        });

        const progCalls = [];
        const origPc = ens.engine.programChange?.bind(ens.engine);
        if (origPc) {
            ens.engine.programChange = (ch, prog, isDrum, bank) => {
                progCalls.push({ ch, prog, isDrum: !!isDrum });
                return origPc(ch, prog, isDrum, bank);
            };
        }

        await new Promise((r) => setTimeout(r, 50));
        perf.playPerformance(
            (e) => {
                if (e.type === 0x90 && e.b > 0) ens.engine.noteOn(e.ch, e.a, e.b);
            },
            () => {},
            { loop: false }
        );
        await new Promise((r) => setTimeout(r, 400));

        return {
            ok,
            snap,
            snap0,
            layer0Ch: layer0?.ch,
            layer1Ch: layer1?.ch,
            progCalls: progCalls.slice(0, 12),
            eventCount: all.length,
            noteChOk,
        };
    })()`);

    log('RESULT ' + JSON.stringify(result, null, 2));
    if (result.ok) log('PASS 鼓层/钢琴层 Program 与通道分离');
    else log('FAIL 层乐器快照异常');
    if (result.noteChOk) log('PASS 音符通道与层 Program 通道一致');
    else log('FAIL 音符通道未对齐层 patch');

    if (result.progCalls?.length >= 2) {
        const drumPc = result.progCalls.some((p) => p.isDrum);
        const melPc = result.progCalls.some((p) => !p.isDrum);
        log(drumPc && melPc ? 'PASS 回放含鼓与非鼓 Program' : 'WARN 回放 Program 种类不足: ' + JSON.stringify(result.progCalls));
    }

    fs.writeFileSync(REPORT, lines.join('\n'), 'utf8');
    app.quit();
});