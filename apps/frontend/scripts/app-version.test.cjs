// QUI-1332 — versión por contenido, limpieza segura del deploy y orden de publicación.
// Uso: node --test apps/frontend/scripts/app-version.test.cjs   (no toca AWS: usa un `aws` de mentira)
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { computeVersion, stampHtml, stampDist, HASHED_ASSET_RE } = require('./app-version.cjs');
const { makeNoindexShell } = require('./make-noindex-shell.cjs');
const { planCleanup, recentReleaseKeys, releaseKey, releaseTime, RETENTION_MS } = require('./s3-releases.cjs');

const DAY = 24 * 60 * 60 * 1000;
const HTML = '<!doctype html><html><head><meta name="robots" content="index, follow" /></head><body><script src="main-AAAAAAAA.js"></script></body></html>';
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'vendix-1332-'));
function write(root, files) {
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), content);
  }
  return root;
}
const APP = { 'main-AAAAAAAA.js': 'a', 'chunk-BBBBBBBB.js': 'b', 'styles-CCCCCCCC.css': 'c', 'index.html': HTML, 'vlogo.png': 'x' };

test('la versión solo depende del contenido del bundle', () => {
  const base = computeVersion(write(tmpDir(), APP));
  assert.match(base, /^[0-9a-f]{32}$/);
  // Otra máquina, otra fecha, otro commit, otro HTML o imágenes: misma versión.
  assert.equal(computeVersion(write(tmpDir(), { ...APP, 'index.html': '<html></html>', 'vlogo.png': 'y', 'nuevo.txt': '1' })), base);
  assert.notEqual(computeVersion(write(tmpDir(), { ...APP, 'chunk-BBBBBBBB.js': 'cambio' })), base);
  assert.notEqual(computeVersion(write(tmpDir(), { ...APP, 'chunk-DDDDDDDD.js': 'd' })), base);
  assert.throws(() => computeVersion(write(tmpDir(), { 'index.html': HTML })), /main/);
});

test('el HTML queda con una sola marca de versión y la shell noindex la hereda', () => {
  const once = stampHtml(HTML, 'a'.repeat(32));
  const twice = stampHtml(once, 'b'.repeat(32));
  assert.equal(twice.match(/vendix-app-version/g).length, 1);
  assert.ok(twice.includes('b'.repeat(32)));
  assert.equal(twice.replace(/<meta name="vendix-app-version"[^>]*>/, ''), HTML);
  assert.ok(stampHtml('<html><head lang="es"></head><header class="x"></header></html>', 'v').startsWith('<html><head lang="es"><meta name="vendix-app-version"'));
  assert.throws(() => stampHtml('<html><header></header></html>', 'v'), /<head>/);
  assert.ok(makeNoindexShell(twice).includes('b'.repeat(32)));
});

test('el HTML comercial solo lleva versión si su bundle es idéntico al de la app', () => {
  const page = { 'pricing/index.html': HTML };
  const same = write(tmpDir(), {});
  write(path.join(same, 'vendix/browser'), APP);
  write(path.join(same, 'marketing-preview/browser'), { ...APP, ...page });
  const { version } = stampDist(same);
  assert.ok(fs.readFileSync(path.join(same, 'marketing-preview/browser/pricing/index.html'), 'utf8').includes(version));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(same, 'app-version/app-version.json'), 'utf8')), { app: 'vendix-web', version });

  const other = write(tmpDir(), {});
  write(path.join(other, 'vendix/browser'), APP);
  write(path.join(other, 'marketing-preview/browser'), { ...APP, ...page, 'chunk-ZZZZZZZZ.js': 'z' });
  assert.equal(stampDist(other).version, version);
  for (const file of ['index.html', 'pricing/index.html']) {
    assert.ok(!fs.readFileSync(path.join(other, 'marketing-preview/browser', file), 'utf8').includes('vendix-app-version'));
  }
});

test('solo cuentan como archivos con hash los que genera el build', () => {
  for (const key of ['main-62WZQ55Q.js', 'chunk-5DZP4R6J.js', 'styles-WOLUZUTX.css', 'media/font-ABCDEF23.woff2']) assert.ok(HASHED_ASSET_RE.test(key), key);
  for (const key of ['index.html', 'index.csr.html', 'push-sw.js', 'vlogo-128.png', 'og-image.png', 'app-version.json', 'manifest.webmanifest',
    'maplibre/maplibre-gl-worker.mjs', 'marketing/index.html', 'marketing/chunk-5DZP4R6J.js', 'noindex/index.html', 'assets/chunk-5DZP4R6J.js',
    'assets/vexi/vexi-idle.png', '_releases/2026-12-22T05-00-00.json', 'google002d194fa98388f5.html']) assert.ok(!HASHED_ASSET_RE.test(key), key);
});

test('la limpieza conserva el build actual, las versiones recientes y todo lo que no tiene hash', () => {
  const now = Date.parse('2027-02-01T00:00:00Z');
  const old = new Date(now - 40 * DAY).toISOString();
  const objects = ['chunk-ACTUAL22.js', 'chunk-RECIENTE.js', 'chunk-VIEJO222.js', 'styles-VIEJO222.css', 'marketing/index.html', 'noindex/index.html',
    'vlogo.png', 'push-sw.js', 'marketing/chunk-VIEJO222.js', 'assets/vex/vexicon.png'].map((Key) => ({ Key, LastModified: old }));
  objects.push({ Key: 'chunk-SUBIDOHO.js', LastModified: new Date(now - 13 * DAY).toISOString() }, { Key: 'chunk-SINFECHA.js' });
  assert.deepEqual(
    planCleanup({ objects, currentFiles: ['chunk-ACTUAL22.js'], releases: [['chunk-RECIENTE.js']], now }),
    ['chunk-VIEJO222.js', 'styles-VIEJO222.css'],
  );
  assert.throws(() => planCleanup({ objects, currentFiles: [], releases: [], now }), /no se borra nada/);
});

test('una versión que duró 20 días publicada sigue protegida al salir la siguiente', () => {
  const now = Date.parse('2027-02-01T00:00:00Z');
  const [older, longLived, current] = [now - 50 * DAY, now - 20 * DAY, now - 60_000].map(releaseKey);
  assert.equal(releaseTime(longLived), now - 20 * DAY);
  assert.deepEqual(recentReleaseKeys([current, older, 'index.html', '_releases/otra-cosa.json', longLived], now), [longLived, current]);
  // `older` dejó de estar publicada hace 20 días: ya no se protege.
  assert.ok(20 * DAY > RETENTION_MS);
});

/** Bucket en disco con un ejecutable `aws` de mentira: solo entiende lo que usan los scripts. */
function fakeAws(bucketState) {
  const dir = tmpDir();
  const state = path.join(dir, 'bucket.json');
  fs.writeFileSync(state, JSON.stringify(bucketState));
  fs.writeFileSync(path.join(dir, 'aws'), `#!${process.execPath}
const fs = require('fs'); const f = ${JSON.stringify(state)}; const b = JSON.parse(fs.readFileSync(f)); const a = process.argv.slice(2);
const key = (u) => u.replace(/^s3:\\/\\/[^/]+\\//, '');
if (a[1] === 'list-objects-v2') console.log(JSON.stringify(Object.entries(b).map(([Key, o]) => ({ Key, LastModified: o.at }))));
else if (a[1] === 'cp' && a[3] === '-') process.stdout.write(b[key(a[2])].body);
else if (a[1] === 'cp') { b[key(a[3])] = { at: new Date().toISOString(), body: fs.readFileSync(a[2], 'utf8') }; }
else if (a[1] === 'delete-objects') { for (const o of JSON.parse(a[a.indexOf('--delete') + 1]).Objects) delete b[o.Key]; }
else { console.error('aws de mentira: ' + a.join(' ')); process.exit(254); }
fs.writeFileSync(f, JSON.stringify(b));
`, { mode: 0o755 });
  const run = (script, args, env = {}) =>
    spawnSync(script.endsWith('.sh') ? 'bash' : process.execPath, [path.join(__dirname, script), ...args], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, ...env },
    });
  return { dir, run, keys: () => Object.keys(JSON.parse(fs.readFileSync(state, 'utf8'))).sort() };
}

test('deploy en seco: publicar conserva la versión anterior y la limpieza borra solo lo viejo', () => {
  const now = Date.now();
  const ago = (days) => new Date(now - days * DAY).toISOString();
  const dist = write(tmpDir(), {});
  write(path.join(dist, 'vendix/browser'), APP);
  const previous = releaseKey(now - 20 * DAY);
  const s3 = fakeAws({
    'main-VIEJA222.js': { at: ago(60) },
    'main-ANTERIOR.js': { at: ago(20) },
    'main-AAAAAAAA.js': { at: ago(0) },
    'index.html': { at: ago(60) },
    'marketing/index.html': { at: ago(60) },
    'vlogo.png': { at: ago(60) },
    [previous]: { at: ago(20), body: JSON.stringify({ files: ['main-ANTERIOR.js'] }) },
  });
  const recorded = s3.run('s3-releases.cjs', ['record', 'b', dist]);
  assert.equal(recorded.status, 0, recorded.stderr);
  const before = s3.keys();

  const dry = s3.run('s3-releases.cjs', ['cleanup', 'b', dist, '--dry-run']);
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /1 archivos por borrar \(simulación\)\.\n {2}main-VIEJA222\.js/);
  assert.deepEqual(s3.keys(), before, 'la simulación no borra');

  assert.equal(s3.run('s3-releases.cjs', ['cleanup', 'b', dist]).status, 0);
  assert.deepEqual(s3.keys(), before.filter((key) => key !== 'main-VIEJA222.js'));
});

test('sin historia de versiones no se borra nada', () => {
  const dist = write(tmpDir(), {});
  write(path.join(dist, 'vendix/browser'), APP);
  const s3 = fakeAws({ 'main-VIEJA222.js': { at: '2020-01-01T00:00:00Z' } });
  assert.notEqual(s3.run('s3-releases.cjs', ['cleanup', 'b', dist]).status, 0);
  assert.deepEqual(s3.keys(), ['main-VIEJA222.js']);
});

test('la versión solo se da por publicada cuando el HTML nuevo responde, aun sin permiso para la invalidación', () => {
  const s3 = fakeAws({});
  const curl = (html) =>
    fs.writeFileSync(path.join(s3.dir, 'curl'), `#!/bin/bash\nif [[ "$*" == *index.html ]]; then echo '${html}'; else printf 'text/javascript'; fi\n`, { mode: 0o755 });
  const wait = () => s3.run('wait-published-shell.sh', ['v2', 'D', 'I', 'https://x'], { WAIT_ATTEMPTS: '4', WAIT_SLEEP: '0', WAIT_GRACE: '0' });
  curl('<meta name="vendix-app-version" content="v1"><script src="main-AAAAAAAA.js">');
  assert.equal(wait().status, 1);
  curl('<meta name="vendix-app-version" content="v2"><script src="main-AAAAAAAA.js">');
  assert.equal(wait().status, 0);
});

test('deploy-s3.yml publica en orden y nunca borra al sincronizar', () => {
  const yml = fs.readFileSync(path.join(__dirname, '../../../.github/workflows/deploy-s3.yml'), 'utf8').replace(/^\s*#.*$/gm, '');
  assert.ok(!/--delete\b/.test(yml), 'ningún comando usa --delete');
  const order = ['app-version.cjs', 'make-noindex-shell.cjs\n', 's3 sync apps/frontend/dist/vendix/browser/', 's3 sync apps/frontend/dist/marketing-preview/browser/',
    's3-releases.cjs record', '/index.html \\', 'create-invalidation', 'spa-rewrite.sh publish', 'wait-published-shell.sh', '/app-version.json \\', 's3-releases.cjs cleanup'];
  let from = 0;
  for (const step of order) {
    const at = yml.indexOf(step, from);
    assert.ok(at >= 0, `falta o está fuera de orden: ${step}`);
    from = at + 1;
  }
  assert.match(yml, /app-version\.json \\\n\s+--cache-control "no-store"/);
  assert.match(yml, /name: Clean old assets[^\n]*\n\s*continue-on-error: true/);
});

test('deploy-s3.yml revisa las páginas y guías publicadas haya o no función nueva', () => {
  const yml = fs.readFileSync(path.join(__dirname, '../../../.github/workflows/deploy-s3.yml'), 'utf8').replace(/^\s*#.*$/gm, '');
  const steps = yml.split(/\n\s*- name: /).filter((step) => step.includes('spa-rewrite.sh verify-pages'));
  const when = steps.map((step) => /\n\s*if: steps\.spa_rewrite\.outputs\.changed (==|!=) 'true'\n/.exec(step)?.[1]);
  assert.deepEqual(when, ['==', '!=']);
  assert.ok(!steps[1].includes('continue-on-error'), 'una guía que no abre deja el deploy en rojo');
  assert.ok(!steps[1].includes('restore'), 'sin función nueva no hay nada que restaurar');
});
