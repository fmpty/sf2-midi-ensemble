/**
 * 演奏页布局冒烟：竖屏底栏、横屏图例/页码/控件挂载。
 * 运行：node scripts/build.js && npx electron tools/smoke-jianpu.js
 */
const { app, BrowserWindow } = require('electron');
const path = require('node:path');
const fs = require('node:fs');

const ROOT = path.join(__dirname, '..');
const REPORT = path.join(__dirname, 'smoke-jianpu.log');
const lines = [];
const log = (s) => lines.push(String(s));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

require(path.join(ROOT, 'src', 'main', 'main.js'));

const ASSERTS = [];

function check(name, ok, detail) {
    ASSERTS.push({ name, ok, detail });
    log(`${ok ? 'PASS' : 'FAIL'}: ${name}${detail ? ` — ${detail}` : ''}`);
}

async function syncRendererOrient(win) {
    return win.webContents.executeJavaScript(`(() => {
        const w = window.innerWidth;
        const h = window.innerHeight;
        const orient = h >= w ? 'portrait' : 'landscape';
        document.documentElement.dataset.orient = orient;
        window.dispatchEvent(new CustomEvent('layout-change', { detail: { orient } }));
        return { w, h, orient };
    })()`);
}

app.whenReady().then(async () => {
    await sleep(1200);
    const win = BrowserWindow.getAllWindows()[0];
    if (!win) {
        log('FAIL: 无窗口');
        fs.writeFileSync(REPORT, lines.join('\n'), 'utf8');
        app.quit();
        return;
    }

    await win.setMinimumSize(320, 400);
    await win.setContentSize(380, 820);
    await sleep(300);
    await syncRendererOrient(win);
    await win.webContents.executeJavaScript(
        "(() => { const b = document.getElementById('btn-start'); if (b) b.click(); return !!b; })()",
    );
    await sleep(4500);

    const ui = await win.webContents.executeJavaScript(`(async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        const e = window.__ensemble;
        if (!e?.liveJianpu) return { error: 'no liveJianpu' };
        e.showTab('play');
        await wait(80);

        const jp = e.liveJianpu;
        const host = document.querySelector('.play-ctrls-host');
        const playBar = document.querySelector('#pane-play > .play-bar.bottom');
        const pager = document.getElementById('jp-pager-bar');
        const legend = pager?.querySelector('.jp-color-legend');
        const chip = pager?.querySelector('.jp-chip.jp-oct-p1');

        const portrait = {
            orient: document.documentElement.dataset.orient,
            hostParent: host?.parentElement?.className || '',
            hostInPlayBar: host?.parentElement === playBar,
            playBarDisplay: playBar ? getComputedStyle(playBar).display : '',
            hostWidth: host?.getBoundingClientRect().width ?? 0,
        };

        jp.syncVisible();
        await wait(40);

        const tracks = [{ id: 't0', name: 'Piano', noteOns: 1, ch: 0 }];
        const events = [];
        for (let m = 0; m < 20; m++) {
            events.push({ ms: m * 2100, type: 0x90, ch: 0, a: 60 + (m % 5), b: 90, ord: m * 2 });
            events.push({ ms: m * 2100 + 400, type: 0x80, ch: 0, a: 60 + (m % 5), b: 0, ord: m * 2 + 1 });
        }
        jp.loadMultiTrackTimeline(events, tracks, 42000, () => ({ transpose: 0, isDrum: false }));
        await wait(120);
        jp.renderCurrentPage?.();
        await wait(80);

        return { error: 'portrait-only-phase', portrait };
    })()`);

    if (ui?.error === 'portrait-only-phase') {
        check(
            '竖屏：窗口为 portrait',
            ui.portrait.orient === 'portrait',
            ui.portrait.orient,
        );
        check(
            '竖屏：主音量/八度在底部 play-bar',
            ui.portrait.hostInPlayBar,
            `parent=${ui.portrait.hostParent} orient=${ui.portrait.orient}`,
        );
        check(
            '竖屏：底栏控件宽度合理',
            ui.portrait.hostWidth >= 200,
            `width=${ui.portrait.hostWidth}`,
        );
    } else if (ui?.error) {
        check('渲染器探测', false, ui.error);
    }

    await win.setContentSize(920, 480);
    await sleep(300);
    await syncRendererOrient(win);

    const land = await win.webContents.executeJavaScript(`(async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        await wait(80);
        const e = window.__ensemble;
        const jp = e?.liveJianpu;
        if (!jp) return { error: 'no jp' };

        const pager = document.getElementById('jp-pager-bar');
        const legend = pager?.querySelector('.jp-color-legend');
        const chip = pager?.querySelector('.jp-chip.jp-oct-p1');
        const host = document.querySelector('.play-ctrls-host');
        const trackPage = document.getElementById('jp-track-page')?.textContent || '';
        const timePage = document.getElementById('jp-time-page')?.textContent || '';

        jp.syncVisible();
        await wait(60);

        const legendDisplay = legend ? getComputedStyle(legend).display : 'missing';
        const chipBg = chip ? getComputedStyle(chip).backgroundColor : '';
        const pagerHasColor = pager?.classList.contains('jp-color-mode');
        const pagerHidden = pager?.classList.contains('hidden');
        const hostParent = host?.parentElement?.id || host?.parentElement?.className || '';

        return {
            orient: document.documentElement.dataset.orient,
            pagerHasColor,
            pagerHidden,
            legendDisplay,
            chipBg,
            hostParent,
            trackPage,
            timePage,
            timePageCount: jp._timePageCount,
        };
    })()`);

    log('LAND ' + JSON.stringify(land, null, 2));

    if (land && !land.error) {
        check('横屏：底栏可见', land.orient === 'landscape' && !land.pagerHidden, land.orient);
        check('横屏：jp-pager-bar 有 jp-color-mode', land.pagerHasColor === true, '');
        check(
            '横屏：图例显示',
            land.legendDisplay !== 'none' && land.legendDisplay !== 'missing',
            land.legendDisplay,
        );
        check(
            '横屏：图例色块有背景',
            land.chipBg && land.chipBg !== 'rgba(0, 0, 0, 0)' && land.chipBg !== 'transparent',
            land.chipBg,
        );
        check(
            '横屏：时间页码',
            typeof land.timePage === 'string' && land.timePage.includes('/'),
            `text="${land.timePage}" pages=${land.timePageCount}`,
        );
        check(
            '横屏：演奏控件挂在底栏',
            land.hostParent === 'jp-pager-bar',
            `parent=${land.hostParent}`,
        );
    }

    await win.setContentSize(380, 820);
    await sleep(300);
    await syncRendererOrient(win);
    const backPortrait = await win.webContents.executeJavaScript(`(() => {
        const host = document.querySelector('.play-ctrls-host');
        const playBar = document.querySelector('#pane-play > .play-bar.bottom');
        window.__ensemble?.liveJianpu?.syncVisible();
        return {
            orient: document.documentElement.dataset.orient,
            hostInPlayBar: host?.parentElement === playBar,
        };
    })()`);
    check(
        '旋回竖屏：控件回到 play-bar',
        backPortrait.hostInPlayBar === true,
        backPortrait.orient,
    );

    const allOk = ASSERTS.every((a) => a.ok);
    log(allOk ? 'OK: 布局冒烟全部通过' : 'FAIL: 存在未通过项');
    fs.writeFileSync(REPORT, lines.join('\n'), 'utf8');
    app.quit();
});