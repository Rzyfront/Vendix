'use strict';
// Uso: node --test scripts/ci/specs.test.cjs   (sin dependencias; lee el repositorio)
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const s = require('./specs.cjs');

const ROOT = path.resolve(__dirname, '../..');
const ci = fs.readFileSync(path.join(ROOT, '.github/workflows/ci.yml'), 'utf8');
// Un lector sin anotar en READERS hace correr siempre su trabajo (`**`). Eso avisa,
// no falla: aquí se quita para mirar el resto, y tiene su propia prueba con datos fijos.
const dependencies = Object.fromEntries(
  Object.entries(s.jobDependencies()).map(([job, d]) => [job, d.undeclared?.length ? { ...d, globs: d.globs.filter((g) => g !== '**') } : d]),
);
const running = (...changed) =>
  Object.entries(s.selectJobs(changed, dependencies)).filter(([, why]) => why).map(([job]) => job);

const WEB = 'apps/frontend/src/app';
const API = 'apps/backend/src';

test('un cambio en el flujo, las dependencias o el selector corre todo', () => {
  for (const file of ['.github/workflows/ci.yml', 'package-lock.json', 'package.json', 'tsconfig.base.json', 'libs/shared-types/index.ts', 'scripts/ci/specs.cjs']) {
    assert.deepEqual(running(file), s.JOBS, file);
  }
});

test('solo documentos: no corre ningún trabajo', () => {
  assert.deepEqual(running('odd/tasks/x.md', 'skills/sopus/SKILL.md'), []);
});

test('solo pantallas: ni base de datos, ni móvil, ni Importador, ni ícono', () => {
  assert.deepEqual(running(`${WEB}/shared/components/table/table.component.ts`), ['frontend', 'guard']);
});

test('agregar una prueba a una lista corre solo su trabajo', () => {
  assert.deepEqual(running('.github/ci-specs/frontend.txt'), ['frontend', 'guard', 'importador']);
  assert.deepEqual(running('.github/ci-specs/backend-guard.txt'), ['guard']);
  assert.deepEqual(running('.github/ci-specs/backend-workflows.txt'), ['workflows']);
  assert.deepEqual(running('.github/ci-specs/backend-workflows-postgres.txt'), ['workflows']);
  assert.deepEqual(running('.github/ci-specs/importador-postgres.txt'), ['workflows']);
  assert.deepEqual(running('.github/ci-specs/pwa.txt'), ['pwa']);
});

test('cualquier cambio de backend corre compilación, guardias y Flujos con Postgres', () => {
  const jobs = running(`${API}/domains/store/tables/un-archivo-nuevo.ts`);
  for (const job of ['backend', 'guard', 'workflows']) assert.ok(jobs.includes(job), job);
});

test('esquema, migraciones y semillas cuentan', () => {
  for (const file of ['apps/backend/prisma/schema.prisma', 'apps/backend/prisma/migrations/2099_x/migration.sql', 'apps/backend/prisma/seeds/x.seed.ts']) {
    assert.deepEqual(running(file), ['backend', 'guard', 'importador', 'pwa', 'workflows'], file);
  }
});

test('la configuración de Jest del backend corre sus cuatro trabajos y el ícono', () => {
  for (const file of ['apps/backend/package.json', 'apps/backend/jest.isolated.config.js', 'apps/backend/tsconfig.json', `${API}/testing/jest.setup.ts`]) {
    assert.deepEqual(running(file), ['backend', 'guard', 'importador', 'pwa', 'workflows'], file);
  }
});

test('ícono de la app: lo que leen e importan sus pruebas', () => {
  for (const file of [
    'apps/frontend/src/index.html',
    `${API}/main.ts`,
    `${API}/domains/public/pwa/public-pwa.service.ts`,
    `${API}/common/config/pwa-cache-keys.ts`,
    `${API}/common/helpers/s3-path.helper.ts`,
  ]) {
    assert.ok(running(file).includes('pwa'), file);
  }
});

test('la web corre si cambia el código del backend que importa', () => {
  assert.ok(running(`${API}/common/money-kernel/decimal.ts`).includes('frontend'));
  assert.ok(running(`${API}/domains/store/apps/shared/app-page.contract.ts`).includes('frontend'));
});

test('las copias que comparan backend y web corren también desde la web', () => {
  assert.ok(running(`${WEB}/shared/constants/home-panels.ts`).includes('workflows'));
  assert.ok(running(`${WEB}/shared/constants/import-decisions.ts`).includes('importador'));
});

test('push, PR a main y PR desde develop corren todo sin mirar el cambio', () => {
  assert.ok(s.fullRunReason({ GITHUB_EVENT_NAME: 'push' }));
  assert.ok(s.fullRunReason({ GITHUB_EVENT_NAME: 'pull_request', GITHUB_BASE_REF: 'main', GITHUB_HEAD_REF: 'x' }));
  assert.ok(s.fullRunReason({ GITHUB_EVENT_NAME: 'pull_request', GITHUB_BASE_REF: 'develop', GITHUB_HEAD_REF: 'develop' }));
  assert.equal(s.fullRunReason({ GITHUB_EVENT_NAME: 'pull_request', GITHUB_BASE_REF: 'develop', GITHUB_HEAD_REF: 'x' }), null);
});

test('cada trabajo elegido existe en ci.yml y Audits publica su salida', () => {
  const { audits, ...jobs } = s.jobBlocks(ci);
  for (const name of s.JOBS) {
    assert.ok(audits.includes(`${name}: \${{ steps.filter.outputs.${name} }}`), name);
    assert.ok(Object.values(jobs).some((b) => b.includes(`needs.audits.outputs.${name} == 'true'`)), name);
  }
});

test('el control detecta rutas repetidas, inexistentes o en la lista equivocada', () => {
  const files = ['apps/backend/src/a.spec.ts', 'apps/backend/src/b.postgres.integration.spec.ts', 'apps/frontend/src/app/c/d.spec.ts'];
  assert.deepEqual(s.listErrors('backend-guard', ['src/a.spec.ts'], files), []);
  assert.match(s.listErrors('backend-guard', ['src/a.spec.ts', 'src/a.spec.ts'], files)[0], /repetida/);
  assert.match(s.listErrors('backend-guard', ['src/z.spec.ts'], files)[0], /no existe/);
  assert.match(s.listErrors('backend-workflows', ['src/b.postgres.integration.spec.ts'], files)[0], /van solo en/);
  assert.match(s.listErrors('pwa', [], files)[0], /vacía/);
  assert.deepEqual(s.listErrors('frontend', ['**/c/*.spec.ts'], files), []);
  assert.match(s.listErrors('frontend', ['**/x/*.spec.ts'], files)[0], /no existe/);
});

test('importador-postgres: pruebas del Importador contra la base, sin la regla de nombre, y fuera de las listas en paralelo', () => {
  const files = ['apps/backend/src/i/a.postgres.spec.ts', 'apps/backend/src/i/b.pg.spec.ts', 'apps/backend/src/i/c.service.spec.ts', 'apps/backend/src/b.postgres.integration.spec.ts'];
  const entries = ['src/i/a.postgres.spec.ts', 'src/i/b.pg.spec.ts', 'src/i/c.service.spec.ts'];
  assert.deepEqual(s.listErrors('importador-postgres', entries, files), []);
  assert.deepEqual(s.listErrors('importador-postgres', ['src/b.postgres.integration.spec.ts'], files), []);
  assert.match(s.listErrors('importador-postgres', ['src/i/z.postgres.spec.ts'], files)[0], /no existe/);
  assert.match(s.listErrors('importador-postgres', [], files)[0], /vacía/);
  // En backend-workflows corren 3 procesos sobre una sola base: se pisarían.
  for (const entry of ['src/i/a.postgres.spec.ts', 'src/i/b.pg.spec.ts']) {
    assert.match(s.listErrors('backend-workflows', [entry], files)[0], /importador-postgres\.txt/, entry);
  }
  assert.deepEqual(s.listErrors('backend-workflows', ['src/i/c.service.spec.ts'], files), []);
  // Reparto en partes: cada prueba cae en una y solo una, y el trabajo con el
  // nombre que exige la rama solo pasa si pasan todas.
  const jobs = s.jobBlocks(ci);
  for (const [job, summary] of [['backend-workflows-postgres-partes', 'backend-workflows-postgres'], ['frontend-karma', 'frontend']]) {
    const partes = /parte: \[([\d, ]+)\]/.exec(jobs[job])[1].split(',').map(Number);
    const total = Number(/\(NR - 1\) % (\d+) == p - 1|specs\.cjs partir \$\{\{ matrix\.parte \}\} (\d+)/.exec(jobs[job]).slice(1).find(Boolean));
    assert.deepEqual(partes, Array.from({ length: total }, (_, i) => i + 1), job);
    assert.match(jobs[summary], new RegExp(`needs\\.${job}\\.result`), summary);
  }
  assert.match(jobs.frontend, /needs\.frontend-build\.result/);
});

test('contra Postgres: las dos listas completas, cada prueba en una sola parte y ninguna parte cargada de más', () => {
  const entries = s.postgresSpecs();
  const parts = s.splitByTime(entries, 6);
  assert.deepEqual(parts.flatMap((p) => p.entries).sort(), [...entries].sort());
  for (const slow of Object.keys(s.SLOW_POSTGRES)) assert.ok(entries.includes(slow), `ya no está en las listas: ${slow}`);
  // El trabajo se corta a los 45 min y preparar la base toma unos 5.
  for (const part of parts) assert.ok(part.seconds < 35 * 60, `${Math.round(part.seconds / 60)} min`);
});

test('una prueba escrita a mano en ci.yml no pasa', () => {
  assert.deepEqual(s.strayCiSpecs(ci), []);
  assert.deepEqual(s.strayCiSpecs("\njobs:\n  frontend:\n    run: --include='**/a.spec.ts'\n"), ['**/a.spec.ts']);
});

/** Repositorio temporal con el selector dentro. */
function tempRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-specs-'));
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
  const run = (cmd, ...args) => spawnSync(cmd, args, { cwd: dir, encoding: 'utf8', env });
  const git = (...args) => run('git', '-c', 'user.name=ci', '-c', 'user.email=ci@example.invalid', '-c', 'commit.gpgsign=false', ...args);
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
  };
  const remove = () => fs.rmSync(dir, { recursive: true, force: true });
  git('init', '-q', '-b', 'develop');
  return { dir, run, git, write, remove };
}

test('un lector sin anotar corre siempre su trabajo, y solo el suyo, y deja un aviso', () => {
  const { run, git, write, remove } = tempRepo();
  try {
    write('.github/workflows/ci.yml', 'on: x\njobs:\n  backend-importador:\n    run: x\n');
    for (const name of ['backend-guard', 'backend-workflows', 'backend-workflows-postgres', 'importador-postgres', 'pwa', 'frontend']) {
      write(`.github/ci-specs/${name}.txt`, 'src/a.spec.ts\n');
    }
    write('scripts/ci/specs.cjs', fs.readFileSync(path.join(__dirname, 'specs.cjs'), 'utf8'));
    write(`${API}/a.spec.ts`, '');
    write(`${API}/domains/store/imports/b.spec.ts`, "import { leer } from './lector';\n");
    write(`${API}/domains/store/imports/lector.ts`, "import { readFileSync } from 'node:fs';\n");
    git('add', '-A');
    git('commit', '-qm', 'base');
    git('checkout', '-qb', 'rama');
    write('odd/nota.md', 'x\n');
    git('add', '-A');
    git('commit', '-qm', 'rama');
    git('checkout', '-q', 'develop');
    assert.equal(git('merge', '-q', '--no-ff', '--no-edit', 'rama').status, 0);

    const r = run('env', '-u', 'GITHUB_OUTPUT', '-u', 'GITHUB_STEP_SUMMARY', 'GITHUB_EVENT_NAME=pull_request', 'GITHUB_BASE_REF=develop', 'GITHUB_HEAD_REF=rama', process.execPath, 'scripts/ci/specs.cjs', 'elegir');
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /::warning::\S*imports\/lector\.ts lee archivos .*«importador» corre siempre/);
    assert.deepEqual([...r.stdout.matchAll(/^\| (\w+) \| sí \|/gm)].map((m) => m[1]), ['importador']);
  } finally {
    remove();
  }
});

test('resolver: toma el ci.yml de develop y lleva a su lista lo que la rama agregó o quitó', () => {
  const { dir, run, git, write, remove } = tempRepo();
  const yml = (guard, pg, web, importador = [], agentic = []) =>
    `on: x\njobs:\n  backend-guard-specs:\n    run: >-\n${guard.map((x) => `          src/${x}.spec.ts\n`).join('')}` +
    `  backend-workflows-postgres:\n    run: >-\n${pg.map((x) => `          src/${x}.spec.ts\n`).join('')}` +
    `  frontend:\n    run: >-\n${web.map((x) => `          --include='**/${x}.spec.ts'\n`).join('')}` +
    `  backend-importador:\n    run: >-\n${importador.map((x) => `          src/${x}.spec.ts\n`).join('')}` +
    `  agentic:\n    run: >-\n${agentic.map((x) => `          test/agentic/${x}.spec.ts\n`).join('')}`;
  const CI = '.github/workflows/ci.yml';
  const list = (name) => fs.readFileSync(path.join(dir, `.github/ci-specs/${name}.txt`), 'utf8');
  try {
    write(CI, yml(['a'], ['f'], ['w', 'v'], ['i1'], ['g1']));
    git('add', '-A');
    git('commit', '-qm', 'base');
    git('checkout', '-qb', 'rama');
    write(CI, yml(['a', 'nueva'], ['f', 'x.postgres.integration'], ['w', 'z'], ['i1', 'a'], ['g1', 'g2']));
    git('commit', '-qam', 'rama');
    git('checkout', '-q', 'develop');
    write(CI, 'on: x\njobs:\n  listas: {}\n');
    write('.github/ci-specs/backend-guard.txt', '# nota\nsrc/a.spec.ts\nsrc/otra.spec.ts\n');
    write('.github/ci-specs/backend-workflows.txt', 'src/f.spec.ts\n');
    write('.github/ci-specs/backend-workflows-postgres.txt', 'src/p.postgres.integration.spec.ts\n');
    write('.github/ci-specs/importador-postgres.txt', 'src/q.postgres.spec.ts\n');
    write('.github/ci-specs/pwa.txt', 'src/i.spec.ts\n');
    write('.github/ci-specs/frontend.txt', '**/v.spec.ts\n**/w.spec.ts\n');
    write('scripts/ci/specs.cjs', fs.readFileSync(path.join(__dirname, 'specs.cjs'), 'utf8'));
    git('add', '-A');
    git('commit', '-qm', 'listas');
    git('checkout', '-q', 'rama');
    assert.notEqual(git('merge', 'develop').status, 0, 'ci.yml debe chocar');

    const r = run(process.execPath, 'scripts/ci/specs.cjs', 'resolver');
    assert.equal(r.status, 0, r.stderr);
    // Sin lista propia: no se trasladan, pero se nombran. `a` ya estaba en otro trabajo.
    assert.equal(
      r.stdout.split('Revisa a mano')[1]?.split('\n').slice(1).join('\n'),
      '  backend-importador: src/a.spec.ts\n  agentic: test/agentic/g2.spec.ts\n',
    );
    assert.equal(git('commit', '-q', '--no-edit').status, 0);
    assert.equal(fs.readFileSync(path.join(dir, CI), 'utf8'), 'on: x\njobs:\n  listas: {}\n');
    assert.equal(list('backend-guard'), '# nota\nsrc/a.spec.ts\nsrc/nueva.spec.ts\nsrc/otra.spec.ts\n');
    assert.equal(list('backend-workflows'), 'src/f.spec.ts\n');
    assert.equal(list('backend-workflows-postgres'), 'src/p.postgres.integration.spec.ts\nsrc/x.postgres.integration.spec.ts\n');
    assert.equal(list('importador-postgres'), 'src/q.postgres.spec.ts\n');
    assert.equal(list('frontend'), '**/w.spec.ts\n**/z.spec.ts\n');
  } finally {
    remove();
  }
});
