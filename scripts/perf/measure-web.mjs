#!/usr/bin/env node
// Mide la carga de la tienda como un celular (4G y procesador reducido) y resume la mediana.
// Uso y ejemplos: scripts/perf/README.md. Solo necesita Node 22+ y Chrome; no instala nada.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { startLab } from './lab-server.mjs';

const { values: opt } = parseArgs({ options: {
  url: { type: 'string' }, dist: { type: 'string' }, api: { type: 'string', default: 'new' },
  paths: { type: 'string', default: '/,/cartas' }, runs: { type: 'string', default: '5' },
  network: { type: 'string', default: '4g' }, out: { type: 'string' }, label: { type: 'string', default: '' },
  sizes: { type: 'string', default: '1' }, scroll: { type: 'boolean', default: false }, screenshot: { type: 'string' },
} });
if (!opt.url === !opt.dist) {
  console.error('Indica --url <tienda publicada> o --dist <carpeta browser del build>.');
  process.exit(2);
}

/** Perfiles: `4g` es la base del plan; `4g-lento` + procesador de gama media para la prueba dura. */
const NETWORKS = {
  '4g': { mbps: 9, latency: 100, cpu: 4 },
  '4g-lento': { mbps: 1.6, latency: 150, cpu: 6 },
  'sin-limite': { mbps: 0, latency: 0, cpu: 1 },
};
const network = NETWORKS[opt.network];
if (!network) throw new Error(`--network debe ser ${Object.keys(NETWORKS).join(', ')}`);

const CHROME = [process.env.CHROME_PATH, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome', '/usr/bin/chromium'].find((p) => p && fs.existsSync(p));
if (!CHROME) throw new Error('No encontré Chrome. Define CHROME_PATH.');

const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const median = (list) => { const s = [...list].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

// Se instala antes que la página: guarda la imagen principal (LCP) y los saltos (CLS).
const OBSERVERS = `(() => {
  const m = window.__perf = { lcp: 0, lcpEl: '', shifts: [] };
  const name = (n) => n && n.nodeType === 1 ? n.tagName.toLowerCase() + (typeof n.className === 'string' && n.className ? '.' + n.className.trim().split(/\\s+/)[0] : '') : '';
  new PerformanceObserver((l) => { for (const e of l.getEntries()) { m.lcp = e.startTime; m.lcpEl = name(e.element); } }).observe({ type: 'largest-contentful-paint', buffered: true });
  new PerformanceObserver((l) => { for (const e of l.getEntries()) if (!e.hadRecentInput) m.shifts.push({ t: e.startTime, v: e.value, el: e.sources.map((s) => name(s.node)).filter(Boolean) }); }).observe({ type: 'layout-shift', buffered: true });
})()`;

/** CLS oficial: la peor ventana de 5 s con pausas de menos de 1 s. */
function cls(shifts) {
  let max = 0, sum = 0, start = 0, last = -Infinity;
  for (const s of shifts) {
    if (s.t - last > 1000 || s.t - start > 5000) { sum = 0; start = s.t; }
    sum += s.v; last = s.t; max = Math.max(max, sum);
  }
  return max;
}

async function launch(extraArgs) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'vendix-perf-chrome-'));
  const child = spawn(CHROME, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run',
    '--no-default-browser-check', '--disable-background-networking', '--disable-extensions', '--disable-sync', '--mute-audio',
    ...(process.env.CI ? ['--no-sandbox'] : []), ...extraArgs, 'about:blank'], { stdio: 'ignore' });
  const portFile = path.join(profile, 'DevToolsActivePort');
  for (let i = 0; i < 100 && !fs.existsSync(portFile); i += 1) await sleep(100);
  await sleep(100);
  const [port, endpoint] = fs.readFileSync(portFile, 'utf8').split('\n');
  const ws = new WebSocket(`ws://127.0.0.1:${port}${endpoint}`);
  await new Promise((ok, ko) => { ws.onopen = ok; ws.onerror = ko; });
  let id = 0;
  const pending = new Map();
  const listeners = new Map();
  ws.onmessage = ({ data }) => {
    const msg = JSON.parse(data);
    if (msg.id) { const p = pending.get(msg.id); pending.delete(msg.id); if (msg.error) p.ko(new Error(msg.error.message)); else p.ok(msg.result); }
    else listeners.get(msg.sessionId)?.(msg.method, msg.params);
  };
  const send = (method, params = {}, sessionId) => new Promise((ok, ko) => { id += 1; pending.set(id, { ok, ko }); ws.send(JSON.stringify({ id, method, params, sessionId })); });
  return { send, listeners, async close() {
    const exited = new Promise((ok) => child.once('exit', ok));
    await send('Browser.close').catch(() => child.kill());
    await exited;
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } };
}

/** Una visita en una pestaña nueva. La segunda visita usa el mismo contexto y su caché. */
async function visit(browser, browserContextId, url, { scroll = false, screenshot } = {}) {
  const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank', browserContextId });
  const { sessionId } = await browser.send('Target.attachToTarget', { targetId, flatten: true });
  const send = (method, params) => browser.send(method, params, sessionId);
  const seen = new Map();
  let open = 0, lastActivity = Date.now();
  browser.listeners.set(sessionId, (method, p) => {
    if (method === 'Network.requestWillBeSent') { if (!seen.has(p.requestId)) { open += 1; seen.set(p.requestId, { url: p.request.url, type: p.type, bytes: 0, cached: false }); } lastActivity = Date.now(); }
    if (method === 'Network.requestServedFromCache') seen.get(p.requestId).cached = true;
    if (method === 'Network.responseReceived') { const r = seen.get(p.requestId); if (r) { r.type = p.type; r.cached ||= p.response.fromDiskCache || p.response.fromServiceWorker; } }
    if (method === 'Network.loadingFinished' || method === 'Network.loadingFailed') { const r = seen.get(p.requestId); if (r && !r.done) { r.done = true; r.bytes = p.encodedDataLength ?? 0; open -= 1; } lastActivity = Date.now(); }
  });
  await Promise.all([send('Page.enable'), send('Network.enable'), send('Runtime.enable')]);
  await send('Emulation.setDeviceMetricsOverride', { width: 412, height: 915, deviceScaleFactor: 2.625, mobile: true });
  await send('Emulation.setUserAgentOverride', { userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36' });
  const limits = scroll ? NETWORKS['sin-limite'] : network;
  await send('Emulation.setCPUThrottlingRate', { rate: limits.cpu });
  if (limits.mbps) {
    const rate = (limits.mbps * 1e6) / 8;
    await send('Network.emulateNetworkConditions', { offline: false, latency: limits.latency, downloadThroughput: rate, uploadThroughput: rate });
  }
  await send('Page.addScriptToEvaluateOnNewDocument', { source: OBSERVERS });
  await send('Page.navigate', { url });
  const settle = async (min, max) => { const t0 = Date.now(); while (Date.now() - t0 < max) { await sleep(100); if (Date.now() - t0 > min && open <= 0 && Date.now() - lastActivity > 1200) return; } };
  await settle(2500, 30000);
  if (scroll) {
    await send('Runtime.evaluate', { awaitPromise: true, expression: '(async()=>{for(let y=0;y<document.documentElement.scrollHeight;y+=600){scrollTo(0,y);await new Promise(r=>setTimeout(r,60))}})()' });
    await settle(500, 30000);
  }
  if (screenshot) fs.writeFileSync(screenshot, Buffer.from((await send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
  const { result } = await send('Runtime.evaluate', { expression: 'JSON.stringify(window.__perf)' });
  const perf = JSON.parse(result.value);
  browser.listeners.delete(sessionId);
  await browser.send('Target.closeTarget', { targetId });
  const all = [...seen.values()].filter((r) => /^https?:/.test(r.url));
  const sum = (filter) => all.filter(filter).reduce((a, r) => a + r.bytes, 0) / 1000;
  const isApi = (r) => /\/api\//.test(r.url);
  return {
    lcp_s: perf.lcp / 1000, cls: cls(perf.shifts), total_kB: sum(() => true), js_kB: sum((r) => r.type === 'Script'),
    js_files: all.filter((r) => r.type === 'Script' && !r.cached).length, api_kB: sum((r) => isApi(r) && r.type !== 'Preflight'),
    api_requests: all.filter((r) => isApi(r) && r.type !== 'Preflight').length, preflights: all.filter((r) => r.type === 'Preflight').length,
    img_kB: sum((r) => r.type === 'Image'), third_party_kB: sum((r) => { const { hostname } = new URL(r.url); return hostname !== new URL(url).hostname && !/(^|\.)(vendix\.online|amazonaws\.com)$/.test(hostname); }),
    lcp_element: perf.lcpEl, shifts: perf.shifts.filter((s) => s.v > 0.01).map((s) => ({ ...s, v: +s.v.toFixed(3), t: Math.round(s.t) })),
    api_repeated: Object.entries(all.filter((r) => isApi(r) && r.type !== 'Preflight').reduce((m, r) => { const k = new URL(r.url).pathname; m[k] = (m[k] ?? 0) + 1; return m; }, {})).filter(([, n]) => n > 1),
  };
}

const NUMERIC = ['lcp_s', 'cls', 'total_kB', 'js_kB', 'js_files', 'api_kB', 'api_requests', 'preflights', 'img_kB', 'third_party_kB'];
const summarize = (list) => ({
  ...Object.fromEntries(NUMERIC.map((k) => [k, +median(list.map((r) => r[k])).toFixed(k === 'cls' ? 3 : k === 'lcp_s' ? 2 : 0)])),
  lcp_range_s: [Math.min(...list.map((r) => r.lcp_s)), Math.max(...list.map((r) => r.lcp_s))].map((n) => +n.toFixed(2)),
  lcp_element: list.at(-1).lcp_element, shifts: list.at(-1).shifts, api_repeated: list.at(-1).api_repeated,
});

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vendix-perf-'));
const lab = opt.dist ? await startLab({ dist: path.resolve(opt.dist), improved: opt.api !== 'old', sizedShare: opt.api === 'old' ? 0 : Number(opt.sizes), tmp }) : null;
const browser = await launch(lab?.chromeArgs ?? []);
const report = { label: opt.label, date: new Date().toISOString(), network: { name: opt.network, ...network }, runs: Number(opt.runs),
  source: lab ? `laboratorio (API ${opt.api === 'old' ? 'anterior' : `nueva, ${Number(opt.sizes) * 100} % de fotos con tamaños livianos`})` : opt.url, pages: {} };
try {
  for (const page of opt.paths.split(',')) {
    const url = new URL(page, lab?.url ?? opt.url).href;
    const first = [], second = [];
    for (let i = 0; i < Number(opt.runs); i += 1) {
      const { browserContextId } = await browser.send('Target.createBrowserContext');
      first.push(await visit(browser, browserContextId, url, { screenshot: i === 0 && opt.screenshot ? `${opt.screenshot}${page.replace(/\W/g, '_')}.png` : undefined }));
      second.push(await visit(browser, browserContextId, url));
      await browser.send('Target.disposeBrowserContext', { browserContextId });
    }
    report.pages[page] = { first: summarize(first), second: summarize(second) };
    if (opt.scroll) {
      const { browserContextId } = await browser.send('Target.createBrowserContext');
      report.pages[page].all_photos_kB = Math.round((await visit(browser, browserContextId, url, { scroll: true })).img_kB);
    }
    console.log(`\n${page}`);
    console.table(Object.fromEntries(Object.entries({ '1.ª visita': report.pages[page].first, '2.ª visita': report.pages[page].second })
      .map(([k, v]) => [k, Object.fromEntries(NUMERIC.map((n) => [n, v[n]]))])));
  }
} finally {
  await browser.close();
  lab?.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}
if (opt.out) { fs.mkdirSync(path.dirname(path.resolve(opt.out)), { recursive: true }); fs.writeFileSync(opt.out, `${JSON.stringify(report, null, 2)}\n`); }
process.exit(0);
