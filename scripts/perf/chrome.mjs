// Chrome sin ventana para las mediciones. No instala nada: usa el del equipo.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const CHROME = [process.env.CHROME_PATH, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome', '/usr/bin/chromium'].find((p) => p && fs.existsSync(p));
if (!CHROME) throw new Error('No encontré Chrome. Define CHROME_PATH.');

export const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
export const median = (list) => { const s = [...list].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

/** Abre Chrome con un perfil temporal, que se borra al cerrar. */
export async function launch(extraArgs = []) {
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
