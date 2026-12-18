import { spawnSync } from 'child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';

/**
 * QUI-1264 — la descarga de la base de ubicación al construir la imagen nunca
 * frena ni rompe el build: con db-ip.com colgado, el script termina con 0 al
 * vencer su plazo y no deja archivo.
 */
describe('scripts/download-geoip.js (QUI-1264)', () => {
  const script = resolve(__dirname, '../../../scripts/download-geoip.js');
  let dir: string;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'geoip-dl-'));
    // `fetch` que nunca responde (red colgada); sí respeta el AbortSignal.
    writeFileSync(
      join(dir, 'hang-fetch.js'),
      `globalThis.fetch = (_url, opts) => new Promise((_, reject) => {
        const keepAlive = setInterval(() => {}, 1000);
        opts?.signal?.addEventListener('abort', () => { clearInterval(keepAlive); reject(new Error('aborted')); });
      });`,
    );
    // `fetch` que nunca responde e ignora el AbortSignal: solo el tope duro lo corta.
    writeFileSync(
      join(dir, 'stuck-fetch.js'),
      `globalThis.fetch = () => new Promise(() => { setInterval(() => {}, 1000); });`,
    );
  });

  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it.each([
    ['respeta el plazo', 'hang-fetch.js'],
    ['ignora el plazo', 'stuck-fetch.js'],
  ])('si la red cuelga (%s) sale con 0 dentro del plazo y sin base', (_kind, preload) => {
    const target = join(dir, `${preload}.mmdb`);
    const started = Date.now();
    const run = spawnSync(process.execPath, ['-r', join(dir, preload), script, target], {
      env: { ...process.env, GEOIP_DOWNLOAD_TIMEOUT_MS: '800' },
      encoding: 'utf8',
      timeout: 15_000,
    });
    expect(run.status).toBe(0);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(existsSync(target)).toBe(false);
    expect(run.stderr).toContain('[geoip]');
  });

  it('el Dockerfile limita la descarga y nunca rompe el build', () => {
    const dockerfile = require('fs').readFileSync(
      resolve(__dirname, '../../../Dockerfile'),
      'utf8',
    ) as string;
    const line = dockerfile
      .split('\n')
      .find((l) => l.includes('download-geoip.js'));
    expect(line).toContain('GEOIP_DOWNLOAD_TIMEOUT_MS=30000');
    expect(line).toMatch(/timeout \d+ node scripts\/download-geoip\.js/);
    expect(line).toContain('|| true');
  });
});
