#!/usr/bin/env node
'use strict';
// Listas de pruebas del CI (.github/ci-specs/<lista>.txt) y elección de trabajos.
// Solo usa Node y git: corre en «Audits», antes de instalar dependencias.
//
//   node scripts/ci/specs.cjs validar        falla si una ruta no existe o se repite
//   node scripts/ci/specs.cjs ordenar        ordena las listas y quita repetidas
//   node scripts/ci/specs.cjs lista <lista>  imprime las rutas, una por línea
//   node scripts/ci/specs.cjs partir <parte> <de>  pruebas contra Postgres de esa parte
//   node scripts/ci/specs.cjs elegir         decide qué trabajos corren (GITHUB_OUTPUT)
//   node scripts/ci/specs.cjs resolver       choque en ci.yml al unir develop: toma el
//                                            ci.yml de develop y pasa tus pruebas a su lista
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '../..');
const CI_YML = '.github/workflows/ci.yml';
const LISTS_DIR = '.github/ci-specs';
const LISTS = ['backend-guard', 'backend-workflows', 'backend-workflows-postgres', 'importador-postgres', 'pwa', 'frontend'];
const JOBS = ['frontend', 'mobile', 'backend', 'guard', 'importador', 'pwa', 'workflows'];
const POSTGRES_SPEC = /[.-]postgres\.integration\.spec\.ts$/;
/**
 * Pruebas del Importador contra Postgres: corren en el mismo paso, una por una
 * y con la base limpia, sin la regla de nombre (sus nombres no se cambian).
 */
const IMPORTADOR_POSTGRES = 'importador-postgres';
/** Nombres de prueba que usan la base: nunca en una lista que corre en paralelo. */
const DATABASE_SPEC = /[.-](?:postgres|pg)(?:\.integration)?\.spec\.ts$/;

// ── Dependencias que no se ven en los imports ───────────────────────────────

/** Un cambio aquí corre todos los trabajos. */
const GLOBAL = [
  CI_YML,
  '.github/workflows/backend-full-tests.yml',
  'package.json',
  'package-lock.json',
  '.npmrc',
  'tsconfig*.json',
  'libs/**',
  'scripts/ci/**',
];

/** Configuración con la que corre todo Jest del backend. */
const BACKEND_CONFIG = [
  'apps/backend/*.json',
  'apps/backend/*.js',
  'apps/backend/*.ts',
  'apps/backend/*.mjs',
  'apps/backend/*.cjs',
  'apps/backend/.npmrc',
];

/**
 * Archivos que leen otros con `fs`: el import no lo muestra. Quien lee y no está
 * aquí hace que su trabajo corra siempre (y deja un aviso). Dos casos NO se
 * detectan, y su falla se ve apenas en el push a develop:
 *  - un archivo ya anotado que empieza a leer otra ruta: súmala a su línea;
 *  - en Flujos con Postgres, quien arma por partes una ruta de fuera del backend
 *    (`'frontend', 'src'`): anótalo aquí.
 */
const AI = 'apps/backend/src/ai-engine';
const WEB = 'apps/frontend/src/app';
const READERS = {
  [`${AI}/playbooks/playbook-loader.service.ts`]: [`${AI}/playbooks/**`],
  [`${AI}/memory/recipe-quality.service.ts`]: [`${AI}/memory/**`, `${AI}/playbooks/**`, `${AI}/tasks/**`],
  'apps/backend/src/domains/store/print-formats/schemas/ajv-instance.ts': [
    'apps/backend/src/domains/store/print-formats/schemas/**',
  ],
  // Lanza el ejecutor de su misma carpeta.
  [`${AI}/sandbox/sandbox-client.service.ts`]: [`${AI}/sandbox/**`],
  // Arma los Excel grandes en otro hilo, con el ejecutor de su misma carpeta.
  'apps/backend/src/common/reports/report-worker.ts': ['apps/backend/src/common/reports/**'],
  // Certificados temporales del equipo, nada del repositorio.
  'apps/backend/src/domains/store/invoicing/providers/dian-direct/dian-soap.client.ts': [],
  // Importador.
  'apps/backend/src/domains/store/imports/imports-access.spec.ts': [
    'apps/backend/src/common/services/default-panel-ui.service.ts',
  ],
  'apps/backend/src/domains/store/imports/contracts/imports-contract.spec.ts': [
    'apps/backend/src/domains/store/imports/**',
    `${WEB}/shared/constants/imports-contract.ts`,
    `${WEB}/shared/constants/import-decisions.ts`,
  ],
  'apps/backend/src/domains/store/imports/ci/importador-ci-lane.spec.ts': [
    `${LISTS_DIR}/frontend.txt`,
    `${WEB}/private/modules/store/settings/imports/**`,
  ],
  // Recorre todos los controladores: architecture.spec.ts, el único que lo usa,
  // corre también en «Backend Guard Specs» con cualquier cambio de backend.
  'apps/backend/scripts/imports-bulk-endpoints.inventory.ts': [],
  // Ícono de la app instalada.
  'apps/backend/src/domains/public/pwa/public-pwa.manifest-guard.spec.ts': [
    'apps/backend/src/main.ts',
    'apps/frontend/src/index.html',
  ],
  // Flujos y servicios: lo que leen de la web (el backend entero ya los activa).
  [`${AI}/tools/domains/reporting.tools.spec.ts`]: [
    `${WEB}/private/modules/store/reports/config/report-registry.ts`,
  ],
  'apps/backend/src/common/access/home-panels.parity.spec.ts': [`${WEB}/shared/constants/home-panels.ts`],
  'apps/backend/src/common/access/module-industries.parity.spec.ts': [
    `${WEB}/shared/constants/module-industries.ts`,
  ],
  'apps/backend/src/common/workflows/contract/workflow-contract.parity.spec.ts': [
    `${WEB}/shared/workflows/contract/**`,
  ],
  'apps/backend/src/domains/store/payroll/settlements/settlement-calculation.service.spec.ts': [
    `${WEB}/private/modules/store/payroll/components/settlements/settlement-labels.ts`,
  ],
  'apps/backend/src/domains/store/analytics/utils/reversal-reason.util.spec.ts': [
    `${WEB}/shared/constants/cancel-reasons.constant.ts`,
    `${WEB}/private/modules/store/orders/components/order-refund-modal/order-refund-modal.component.ts`,
  ],
  // Solo leen el backend.
  'apps/backend/src/domains/store/layaway/layaway-accounting.postgres.integration.spec.ts': [],
  'apps/backend/src/domains/store/workflows/engine/workflow-trigger.emitters.spec.ts': [],
  'apps/backend/src/domains/store/print-formats/services/__tests__/print-output-parity.spec.ts': [],
};

// ── Utilidades ──────────────────────────────────────────────────────────────

const abs = (file) => path.join(ROOT, file);
const git = (...args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 28 });
const tracked = (...specs) => git('ls-files', '-z', '--', ...specs).split('\0').filter(Boolean);
const isFile = (file) => fs.statSync(abs(file), { throwIfNoEntry: false })?.isFile() ?? false;

/** `**` cruza carpetas (también cero), `*` no. */
function globToRegExp(glob) {
  const source = glob
    .replace(/[.+^${}()|[\]\\?]/g, '\\$&')
    .replace(/\*\*\/|\*\*|\*/g, (m) => (m === '**/' ? '(?:.*/)?' : m === '**' ? '.*' : '[^/]*'));
  return new RegExp(`^${source}$`);
}

const listFile = (name) => `${LISTS_DIR}/${name}.txt`;

function parseList(text) {
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  return { header: lines.filter((l) => l.startsWith('#')), entries: lines.filter((l) => !l.startsWith('#')) };
}

const readList = (name) => parseList(fs.readFileSync(abs(listFile(name)), 'utf8'));
const byCodePoint = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function writeList(name, { header, entries }) {
  const sorted = [...new Set(entries)].sort(byCodePoint);
  fs.writeFileSync(abs(listFile(name)), [...header, ...sorted].join('\n') + '\n');
}

// ── validar ─────────────────────────────────────────────────────────────────

/** Errores de una lista; `files` son las rutas del repositorio en git. */
function listErrors(name, entries, files) {
  const errors = [];
  if (!entries.length) errors.push('la lista está vacía');
  const seen = new Set();
  const known = new Set(files);
  const web = files.filter((f) => f.startsWith('apps/frontend/src/') && f.endsWith('.spec.ts'));
  for (const entry of entries) {
    if (seen.has(entry)) errors.push(`ruta repetida: ${entry}`);
    seen.add(entry);
    if (name === 'frontend') {
      if (!/^\*\*\/[\w./*-]+\.spec\.ts$/.test(entry)) errors.push(`formato no válido (**/…/x.spec.ts): ${entry}`);
      else if (!web.some((f) => globToRegExp(entry).test(f))) errors.push(`no existe ninguna prueba para: ${entry}`);
      continue;
    }
    if (!/^src\/[\w./-]+\.spec\.ts$/.test(entry)) errors.push(`formato no válido (src/…/x.spec.ts): ${entry}`);
    else if (!known.has(`apps/backend/${entry}`)) errors.push(`no existe: apps/backend/${entry}`);
    // Comparten una sola base: van una por una, nunca en paralelo.
    if (name === IMPORTADOR_POSTGRES) continue;
    if (POSTGRES_SPEC.test(entry) !== (name === 'backend-workflows-postgres')) {
      errors.push(`las pruebas *postgres.integration.spec.ts van solo en backend-workflows-postgres.txt: ${entry}`);
    } else if (name !== 'backend-workflows-postgres' && DATABASE_SPEC.test(entry)) {
      errors.push(`las pruebas contra Postgres van solo en backend-workflows-postgres.txt o ${IMPORTADOR_POSTGRES}.txt: ${entry}`);
    }
  }
  return errors;
}

/** Pruebas escritas a mano en ci.yml fuera del Importador, que las lleva ahí. */
function strayCiSpecs(ciText) {
  const stray = [];
  for (const [job, block] of Object.entries(jobBlocks(ciText))) {
    if (job === 'backend-importador') continue;
    for (const spec of blockSpecs(block)) stray.push(spec);
  }
  return stray;
}

function validate() {
  const files = tracked('apps/backend/src', 'apps/frontend/src');
  let failed = false;
  const fail = (message) => {
    failed = true;
    console.log(`::error::${message}`);
  };
  for (const file of tracked(LISTS_DIR)) {
    if (!LISTS.some((name) => listFile(name) === file)) fail(`${file}: ningún trabajo lee esta lista.`);
  }
  for (const name of LISTS) {
    const { entries } = readList(name);
    for (const error of listErrors(name, entries, files)) fail(`${listFile(name)}: ${error}`);
    if (entries.some((e, i) => i > 0 && byCodePoint(entries[i - 1], e) > 0)) {
      console.log(`::warning::${listFile(name)} está desordenada: node scripts/ci/specs.cjs ordenar`);
    }
    console.log(`${listFile(name)}: ${entries.length} rutas`);
  }
  for (const spec of strayCiSpecs(fs.readFileSync(abs(CI_YML), 'utf8'))) {
    fail(`${CI_YML}: ${spec} va en su lista de ${LISTS_DIR}/, no en el flujo.`);
  }
  return !failed;
}

// ── partir ──────────────────────────────────────────────────────────────────

/**
 * Segundos (el peor de tres corridas en GitHub, 1 y 2-ene-2027) de las pruebas más largas contra
 * Postgres. Solo sirve para repartirlas: una que falte cuenta como corta.
 */
const SLOW_POSTGRES = {
  'src/domains/store/imports/adapters/accounting/opening-balances.runner.postgres.spec.ts': 1683,
  'src/domains/store/imports/adapters/accounting/journal-entries.runner.postgres.spec.ts': 1006,
  'src/domains/store/imports/adapters/products-measure.postgres.spec.ts': 559,
  'src/domains/store/imports/runs/import-year-split.service.spec.ts': 532,
  'src/domains/store/imports/match/import-existing-choice.postgres.spec.ts': 631,
  'src/domains/store/imports/accounting/import-stock-entry.check.spec.ts': 328,
  'src/domains/store/imports/split/import-split.service.spec.ts': 535,
  'src/domains/store/imports/apply/import-apply.interrupted.postgres.spec.ts': 252,
  'src/domains/store/imports/adapters/wallets/wallets-opening.runner.postgres.spec.ts': 338,
  'src/domains/store/imports/adapters/layaway/layaway-opening.runner.postgres.spec.ts': 330,
  'src/domains/store/imports/reports/migration-reconciliation/reconciliation.postgres.spec.ts': 400,
  'src/domains/store/imports/adapters/inventory-batches/inventory-batches.postgres.spec.ts': 233,
  'src/domains/store/imports/archive/import-archive-writer.service.spec.ts': 184,
  'src/domains/store/imports/revert/import-revert.postgres.spec.ts': 178,
  'src/domains/store/imports/apply/import-apply.products.postgres.spec.ts': 161,
  'src/domains/store/imports/outcomes/import-row-outcomes.postgres.spec.ts': 152,
  'src/domains/store/imports/analysis/import-table-analysis.postgres.spec.ts': 152,
  'src/domains/store/accounting/auto-entries/fiscal-scope-previous-book.postgres.integration.spec.ts': 123,
  'src/domains/store/imports/match/import-existing.postgres.spec.ts': 119,
  'src/domains/store/imports/apply/import-apply.exclude-adjustments.postgres.spec.ts': 149,
  'src/testing/query-budget/query-budget.postgres.integration.spec.ts': 117,
  'src/domains/store/imports/adapters/party/party-import-targets.runner.postgres.spec.ts': 107,
  'src/domains/store/imports/adapters/layaway/layaway-opening.staging.postgres.spec.ts': 99,
};
const SHORT_SECONDS = 20;
/** La primera parte corre antes las pruebas de flujos, sin base. */
const FIRST_PART_SECONDS = 540;

/** Reparte `entries` en `total` partes de duración parecida: la más larga que falte, a la parte con menos. */
function splitByTime(entries, total) {
  const seconds = (entry) => SLOW_POSTGRES[entry] ?? SHORT_SECONDS;
  const parts = Array.from({ length: total }, (_, i) => ({ entries: [], seconds: i === 0 ? FIRST_PART_SECONDS : 0 }));
  for (const entry of [...entries].sort((a, b) => seconds(b) - seconds(a) || byCodePoint(a, b))) {
    const lightest = parts.reduce((least, part) => (part.seconds < least.seconds ? part : least));
    lightest.entries.push(entry);
    lightest.seconds += seconds(entry);
  }
  return parts;
}

const postgresSpecs = () => ['backend-workflows-postgres', IMPORTADOR_POSTGRES].flatMap((name) => readList(name).entries);

// ── elegir ──────────────────────────────────────────────────────────────────

const IMPORT = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire(?:\.resolve)?\s*\(\s*|\bjest\s*\.\s*\w+\s*(?:<[^()]*>)?\s*\(\s*)(['"`])([^'"`\n]+)\1/g;
const READS_FILES = /(['"])(?:node:)?(?:fs|fs\/promises|child_process|glob|fast-glob)\1/;
const ALIASES = [
  ['src/', 'apps/backend/src/'],
  ['@common/', 'apps/backend/src/common/'],
  ['@money-kernel/', 'apps/backend/src/common/money-kernel/'],
];
const CODE = /\.[cm]?[jt]sx?$/;
const cache = new Map();

/**
 * Rutas que puede nombrar un import. Si ninguna existe se devuelven todas: así,
 * borrar un archivo que alguien importa también cuenta como cambio.
 */
function resolveImport(from, spec) {
  let base;
  if (spec.startsWith('.')) base = path.posix.join(path.posix.dirname(from), spec);
  else if (spec === '@money-kernel') base = 'apps/backend/src/common/money-kernel/index';
  else if (spec === '@colombian-banks') base = 'apps/backend/src/common/banks/colombian-banks';
  else {
    const alias = ALIASES.find(([prefix]) => spec.startsWith(prefix));
    if (!alias) return [];
    base = alias[1] + spec.slice(alias[0].length);
  }
  const candidates = ['', '.ts', '.js', '.json', '/index.ts', '/index.js'].map((suffix) => base + suffix);
  const found = candidates.find(isFile);
  return found ? [found] : candidates;
}

function inspect(file) {
  let info = cache.get(file);
  if (!info) {
    const text = CODE.test(file) && isFile(file) ? fs.readFileSync(abs(file), 'utf8') : '';
    const specs = [...text.matchAll(IMPORT)].map((m) => m[2]);
    info = {
      deps: specs.filter((s) => !s.includes('?')).flatMap((s) => resolveImport(file, s)),
      // `x.ts?source` trae el texto del archivo, no lo que ese archivo importa.
      texts: specs.filter((s) => s.includes('?')).flatMap((s) => resolveImport(file, s.split('?')[0])),
      prisma: /['"]@prisma\/client/.test(text),
      reads: READS_FILES.test(text),
      text,
    };
    cache.set(file, info);
  }
  return info;
}

/** Todo lo que alcanzan los imports de `roots`, más lo que esos archivos leen. */
function closure(roots, isUndeclared) {
  const files = new Set();
  const texts = [];
  const queue = [...roots];
  const globs = [];
  const undeclared = [];
  let prisma = false;
  while (queue.length) {
    const file = queue.pop();
    if (files.has(file)) continue;
    files.add(file);
    const info = inspect(file);
    queue.push(...info.deps);
    texts.push(...info.texts);
    prisma ||= info.prisma;
    if (READERS[file]) globs.push(...READERS[file]);
    else if (info.reads && isUndeclared(info)) undeclared.push(file);
  }
  for (const file of texts) files.add(file);
  return { files, globs, undeclared, prisma };
}

const backendList = (name) => readList(name).entries.map((e) => `apps/backend/${e}`);
const JEST_SETUP = 'apps/backend/src/testing/jest.setup.ts';

/** Dependencias de cada trabajo: rutas exactas (`files`) y patrones (`globs`). */
function jobDependencies() {
  const always = (undeclared) => (undeclared.length ? ['**'] : []);
  const jest = (roots) => {
    const c = closure([...roots, JEST_SETUP], () => true);
    return {
      files: c.files,
      // Todos generan el cliente de Prisma; si además lo usan, cuentan migraciones y semillas.
      globs: [...BACKEND_CONFIG, ...c.globs, c.prisma ? 'apps/backend/prisma/**' : 'apps/backend/prisma/schema.prisma', ...always(c.undeclared)],
      undeclared: c.undeclared,
    };
  };

  const importadorBlock = jobBlocks(fs.readFileSync(abs(CI_YML), 'utf8'))['backend-importador'] ?? '';
  const importador = jest([
    ...tracked(':(glob)apps/backend/src/domains/store/imports/**/*.spec.ts'),
    ...blockSpecs(importadorBlock).map((s) => `apps/backend/${s}`),
  ]);
  const pwa = jest(backendList('pwa'));
  pwa.globs.push(listFile('pwa'), 'apps/backend/src/domains/public/pwa/**');

  // Sus pruebas alcanzan dos tercios del backend y varias lo recorren entero:
  // corre con cualquier cambio de backend. Fuera de él, solo lo que leen.
  const flows = closure(
    [...backendList('backend-workflows'), ...backendList('backend-workflows-postgres'), ...backendList(IMPORTADOR_POSTGRES)],
    (info) => /frontend\/|apps\/|libs\/|REPO_ROOT/.test(info.text),
  );
  const workflows = {
    files: flows.files,
    globs: ['apps/backend/**', listFile('backend-workflows'), listFile('backend-workflows-postgres'), listFile(IMPORTADOR_POSTGRES), ...flows.globs, ...always(flows.undeclared)],
    undeclared: flows.undeclared,
  };

  // La web importa el cálculo de dinero y algunos contratos del backend.
  const web = closure(tracked(':(glob)apps/frontend/src/**/*.ts'), () => false);
  const frontend = {
    files: web.files,
    globs: [
      'apps/frontend/**',
      listFile('frontend'),
      'scripts/zoneless-audit.sh',
      'scripts/state-refresh-audit.sh',
      'scripts/industry-parity-audit.sh',
      'infra/cloudfront/**',
      'infra/s3/**',
      '.github/workflows/deploy-s3.yml',
    ],
  };
  const backend = {
    globs: [
      'apps/backend/**',
      'apps/print/contrato-v1.json',
      'scripts/tz-audit.sh',
      'scripts/tenant-host-audit.sh',
      'scripts/prisma-singleton-audit.sh',
      'scripts/industry-parity-audit.sh',
      'scripts/check-tools-no-prisma.sh',
    ],
  };
  const guard = {
    files: frontend.files,
    globs: [...backend.globs, ...frontend.globs, listFile('backend-guard')],
  };
  const mobile = { globs: ['apps/mobile/**'] };
  return { frontend, mobile, backend, guard, importador, pwa, workflows };
}

/** Por trabajo, el primer archivo cambiado que lo activa, o `null`. */
function selectJobs(changed, dependencies = jobDependencies()) {
  const global = GLOBAL.map(globToRegExp);
  const shared = changed.find((f) => global.some((g) => g.test(f)));
  return Object.fromEntries(
    JOBS.map((job) => {
      const { files, globs } = dependencies[job];
      const patterns = globs.map(globToRegExp);
      return [job, shared ?? changed.find((f) => files?.has(f) || patterns.some((g) => g.test(f))) ?? null];
    }),
  );
}

/** Motivo para correr todo sin mirar el cambio, o `null` si es un PR a develop. */
function fullRunReason(env) {
  if (env.GITHUB_EVENT_NAME !== 'pull_request') return 'push: red de seguridad';
  if (env.GITHUB_BASE_REF !== 'develop' || env.GITHUB_HEAD_REF === 'develop') return 'PR de publicación';
  return null;
}

/** Lo que el PR cambia: la unión de prueba de GitHub contra su primer padre (la base). */
function changedInMerge() {
  const parents = git('rev-list', '--parents', '-n', '1', 'HEAD').trim().split(' ').slice(1);
  if (parents.length !== 2) throw new Error('HEAD no es la unión de prueba del PR');
  // Sin detección de renombres: cuentan la ruta vieja y la nueva.
  const files = git('diff', '--name-only', '-z', '--no-renames', 'HEAD^1', 'HEAD').split('\0').filter(Boolean);
  if (!files.length) throw new Error('el PR no trae cambios');
  return files;
}

function choose(env) {
  let reason = fullRunReason(env);
  let reasons = {};
  if (!reason) {
    try {
      const dependencies = jobDependencies();
      for (const [job, { undeclared = [] }] of Object.entries(dependencies)) {
        for (const file of undeclared) {
          console.log(`::warning::${file} lee archivos y no está en READERS (scripts/ci/specs.cjs): «${job}» corre siempre.`);
        }
      }
      reasons = selectJobs(changedInMerge(), dependencies);
    } catch (error) {
      reason = `no se pudo decidir (${error.message})`;
      console.log(`::warning::${reason}: corren todos los trabajos.`);
    }
  }
  if (reason) reasons = Object.fromEntries(JOBS.map((job) => [job, reason]));
  const outputs = JOBS.map((job) => `${job}=${reasons[job] !== null}`);
  const summary = ['| Trabajo | ¿Corre? | Por |', '|---|---|---|', ...JOBS.map((job) => `| ${job} | ${reasons[job] === null ? 'no' : 'sí'} | ${reasons[job] ?? ''} |`)];
  console.log(summary.join('\n'));
  if (env.GITHUB_OUTPUT) fs.appendFileSync(env.GITHUB_OUTPUT, outputs.join('\n') + '\n');
  if (env.GITHUB_STEP_SUMMARY) fs.appendFileSync(env.GITHUB_STEP_SUMMARY, summary.join('\n') + '\n');
}

// ── resolver ────────────────────────────────────────────────────────────────

/** Texto de cada trabajo de ci.yml (claves con dos espacios bajo `jobs:`). */
function jobBlocks(ciText) {
  const blocks = {};
  let job;
  for (const line of ciText.slice(ciText.indexOf('\njobs:')).split('\n')) {
    const key = /^ {2}([a-z][\w-]*):\s*$/.exec(line);
    if (key) blocks[(job = key[1])] = '';
    else if (job) blocks[job] += line + '\n';
  }
  return blocks;
}

/** Pruebas escritas en el bloque de un trabajo, sin contar comentarios. */
function blockSpecs(block) {
  const code = block.replace(/^\s*#.*$/gm, '');
  return [...code.matchAll(/--include='([^']+)'|(?<![\w./-])(src\/[\w./-]+\.spec\.ts)/g)].map((m) => m[1] ?? m[2]);
}

const JOB_LIST = {
  'backend-guard-specs': 'backend-guard',
  'notification-flow-catalog-guard': 'backend-guard',
  'pwa-manifest-guard': 'pwa',
  'backend-workflows-postgres': 'backend-workflows',
  frontend: 'frontend',
};

/** Pruebas de ci.yml repartidas en las listas nuevas. */
function specsByList(ciText) {
  const result = Object.fromEntries(LISTS.map((name) => [name, new Set()]));
  for (const [job, block] of Object.entries(jobBlocks(ciText))) {
    if (!JOB_LIST[job]) continue;
    for (const spec of blockSpecs(block)) {
      result[POSTGRES_SPEC.test(spec) ? 'backend-workflows-postgres' : JOB_LIST[job]].add(spec);
    }
  }
  return result;
}

/** Suma a `entries` lo que la rama agregó en ci.yml y quita lo que quitó. */
function carryOver(entries, before, after) {
  const removed = new Set([...before].filter((s) => !after.has(s)));
  return [...entries.filter((e) => !removed.has(e)), ...[...after].filter((s) => !before.has(s))];
}

const SPEC_LINE = /\.spec\.ts'?$/;
const trimmedLines = (text) => text.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));

/** Pruebas que la rama agregó en ci.yml y no tienen lista: Importador y `test/agentic`. */
function specsLeftBehind(baseText, oursText) {
  const base = jobBlocks(baseText);
  return Object.entries(jobBlocks(oursText)).flatMap(([job, block]) => {
    const known = new Set(trimmedLines(base[job] ?? ''));
    return trimmedLines(block)
      .filter((l) => SPEC_LINE.test(l) && !known.has(l) && !(JOB_LIST[job] && blockSpecs(l).length))
      .map((l) => `${job}: ${l}`);
  });
}

function resolveConflict() {
  let theirs;
  try {
    theirs = git('rev-parse', '--verify', '-q', 'MERGE_HEAD').trim();
  } catch {
    console.error('Primero une develop: git fetch origin && git merge origin/develop');
    return false;
  }
  const base = git('merge-base', 'HEAD', theirs).trim();
  const baseText = git('show', `${base}:${CI_YML}`);
  const oursText = git('show', `HEAD:${CI_YML}`);
  const before = specsByList(baseText);
  const after = specsByList(oursText);
  fs.writeFileSync(abs(CI_YML), git('show', `${theirs}:${CI_YML}`));
  for (const name of LISTS) {
    const list = readList(name);
    const entries = carryOver(list.entries, before[name], after[name]);
    writeList(name, { ...list, entries });
    const old = new Set(list.entries);
    for (const e of new Set(entries)) if (!old.has(e)) console.log(`+ ${listFile(name)}: ${e}`);
    for (const e of old) if (!entries.includes(e)) console.log(`- ${listFile(name)}: ${e}`);
  }
  git('add', CI_YML, LISTS_DIR);
  // Lo que no sea el armazón de un paso ni una prueba ya trasladada hay que mirarlo a mano.
  const known = new Set(trimmedLines(baseText));
  const rest = [
    ...trimmedLines(oursText).filter((l) => !known.has(l) && !SPEC_LINE.test(l) && !/^- name: |^(npx jest|--runTestsByPath)/.test(l)),
    ...specsLeftBehind(baseText, oursText),
  ];
  if (rest.length) console.log(`Revisa a mano, tu rama también cambió esto en ci.yml:\n  ${rest.join('\n  ')}`);
  return true;
}

// ── Entrada ─────────────────────────────────────────────────────────────────

function main([command, name, of]) {
  if (command === 'validar') return validate();
  if (command === 'ordenar') return LISTS.forEach((n) => writeList(n, readList(n)));
  if (command === 'elegir') return choose(process.env);
  if (command === 'resolver') return resolveConflict();
  if (command === 'lista' && LISTS.includes(name)) return console.log(readList(name).entries.join('\n'));
  if (command === 'partir') {
    const part = splitByTime(postgresSpecs(), Number(of) || 1)[Number(name) - 1];
    if (part) return console.log(part.entries.join('\n'));
  }
  console.error('Uso: node scripts/ci/specs.cjs validar | ordenar | lista <lista> | partir <parte> <de> | elegir | resolver');
  return false;
}

if (require.main === module && main(process.argv.slice(2)) === false) process.exitCode = 1;

module.exports = {
  JOBS, READERS, blockSpecs, carryOver, fullRunReason, globToRegExp, isFile, jobBlocks, jobDependencies, listErrors, parseList, postgresSpecs, selectJobs, SLOW_POSTGRES, specsByList, splitByTime, strayCiSpecs,
};
