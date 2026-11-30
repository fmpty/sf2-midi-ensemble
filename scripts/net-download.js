/**
 * Node fetch 默认不走 Windows 系统代理；本模块读取 IE/系统代理并供 fetch / curl 使用。
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

let proxyApplied = false;

function resolveWindowsSystemProxy() {
    const fromEnv = process.env.HTTPS_PROXY || process.env.HTTP_PROXY || process.env.ALL_PROXY;
    if (fromEnv) return fromEnv.trim();
    if (process.platform !== 'win32') return '';
    const ps = spawnSync(
        'powershell',
        [
            '-NoProfile',
            '-Command',
            `$p = Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'
if ($p.ProxyEnable -ne 1 -or -not $p.ProxyServer) { exit 0 }
$srv = $p.ProxyServer
$hp = $null
foreach ($part in ($srv -split ';')) {
  if ($part -match '^https=(.+)$') { $hp = $matches[1]; break }
}
if (-not $hp) { $hp = ($srv -split ';')[0] }
if ($hp -match '^https?://') { Write-Output $hp } else { Write-Output "http://$hp" }`,
        ],
        { encoding: 'utf8', shell: false },
    );
    return (ps.stdout || '').trim();
}

function applyProxyForNodeFetch() {
    if (proxyApplied) return;
    proxyApplied = true;
    const proxy = resolveWindowsSystemProxy();
    if (proxy && !process.env.HTTPS_PROXY) {
        process.env.HTTP_PROXY = proxy;
        process.env.HTTPS_PROXY = proxy;
        console.log(`[net] 使用代理：${proxy}（来自环境变量或 Windows 系统代理）`);
    } else if (!proxy && !process.env.HTTPS_PROXY) {
        console.log('[net] 未检测到 HTTPS_PROXY / Windows 系统代理，fetch 将直连');
    }
    process.env.NODE_USE_ENV_PROXY = process.env.NODE_USE_ENV_PROXY || '1';
    for (const mod of ['undici', 'node:undici']) {
        try {
            const undici = require(mod);
            if (undici.EnvHttpProxyAgent && undici.setGlobalDispatcher) {
                undici.setGlobalDispatcher(new undici.EnvHttpProxyAgent());
                return;
            }
            if (proxy && undici.ProxyAgent && undici.setGlobalDispatcher) {
                undici.setGlobalDispatcher(new undici.ProxyAgent(proxy));
                return;
            }
        } catch {
            /* 下一模块 */
        }
    }
}

function downloadViaCurl(url, dest, minBytes = 5 * 1024 * 1024) {
    applyProxyForNodeFetch();
    const args = [
        '-fL',
        '--retry',
        '2',
        '--connect-timeout',
        '30',
        '--max-time',
        '1800',
        '-o',
        dest,
        url,
    ];
    const proxy = process.env.HTTPS_PROXY || process.env.HTTP_PROXY;
    if (proxy) {
        args.splice(0, 0, '-x', proxy.replace(/^https:\/\//i, 'http://'));
    }
    console.log('  使用 curl.exe 下载（走系统/环境代理）…');
    const r = spawnSync('curl.exe', args, { stdio: 'inherit', shell: false });
    if (r.status !== 0) {
        try {
            fs.unlinkSync(dest);
        } catch {
            /* 忽略 */
        }
        return false;
    }
    if (!fs.existsSync(dest)) return false;
    const size = fs.statSync(dest).size;
    console.log(`  curl 完成 ${(size / 1048576).toFixed(1)} MB`);
    return size >= minBytes;
}

/**
 * @param {string} url
 * @param {string} dest
 * @param {{ timeoutMs?: number, minBytes?: number }} [opts]
 */
async function downloadToFile(url, dest, opts = {}) {
    const timeoutMs = opts.timeoutMs ?? 3 * 60 * 1000;
    const minBytes = opts.minBytes ?? 50 * 1024 * 1024;
    applyProxyForNodeFetch();

    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
        const res = await fetch(url, { signal: ac.signal, redirect: 'follow' });
        if (!res.ok) {
            console.log(`  fetch HTTP ${res.status}，尝试 curl…`);
            return downloadViaCurl(url, dest, minBytes);
        }
        const total = Number(res.headers.get('content-length')) || 0;
        if (!res.body) return downloadViaCurl(url, dest, minBytes);
        const reader = res.body.getReader();
        const out = fs.createWriteStream(dest);
        let nbytes = 0;
        let lastLog = 0;
        while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            out.write(Buffer.from(value));
            nbytes += value.length;
            if (nbytes - lastLog >= 10 * 1024 * 1024) {
                lastLog = nbytes;
                const pct = total ? ` ${((100 * nbytes) / total).toFixed(0)}%` : '';
                console.log(`  … ${(nbytes / 1048576).toFixed(1)} MB${pct}`);
            }
        }
        await new Promise((resolve, reject) => {
            out.end(() => resolve());
            out.on('error', reject);
        });
        console.log(`  完成 ${(nbytes / 1048576).toFixed(1)} MB`);
        if (nbytes >= minBytes) return true;
        console.log('  体积过小，尝试 curl…');
        return downloadViaCurl(url, dest, minBytes);
    } catch (e) {
        console.log(`  fetch 失败：${e.message}，尝试 curl…`);
        try {
            fs.unlinkSync(dest);
        } catch {
            /* 忽略 */
        }
        return downloadViaCurl(url, dest, minBytes);
    } finally {
        clearTimeout(timer);
    }
}

module.exports = { applyProxyForNodeFetch, downloadToFile, resolveWindowsSystemProxy };