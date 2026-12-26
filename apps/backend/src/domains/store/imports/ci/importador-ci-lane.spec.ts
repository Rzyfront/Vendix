/**
 * u0-07 · carril «Importador» de CI (ODD importador-universal, S22 / R14).
 *
 * Cada fase O0…O5 llega a develop como un PR grande desde
 * feat/importador-universal: el carril de regresiones se omite con más de 25
 * specs cambiados. Este spec ejecuta el script REAL del paso «Seleccionar
 * specs del Importador» de .github/workflows/ci.yml contra un repositorio
 * temporal con un PR simulado de más de 25 specs cambiados y comprueba que la
 * lista final trae todos los specs de imports (raíz incluida) y los de
 * caracterización de u0-06, sin depender del diff.
 *
 * El script usa `mapfile -d ''` (bash >= 4.4). En CI (ubuntu) es el bash del
 * PATH; en macOS, /bin/bash es 3.2, así que el spec busca un bash >= 4.4
 * (PATH, Homebrew) y, si no hay, falla diciendo que instales bash.
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const REPO_ROOT = path.resolve(__dirname, '../../../../../../..');
const CI_YML = path.join(REPO_ROOT, '.github/workflows/ci.yml');
const BACKEND_ROOT = path.join(REPO_ROOT, 'apps/backend');

const SELECT_STEP = '- name: Seleccionar specs del Importador';
const JEST_STEP = '- name: Importador — Jest (imports + caracterización u0-06)';

const CHARACTERIZATION_SPECS = [
  'src/domains/store/products/products-bulk.service.spec.ts',
  'src/domains/store/customers/customers-bulk.service.spec.ts',
  'src/domains/store/payroll/employees/employees-bulk.service.spec.ts',
  'src/domains/store/inventory/adjustments/inventory-adjustments-bulk.service.spec.ts',
  'src/domains/store/inventory/adjustments/inventory-adjustments.service.spec.ts',
  'src/domains/store/bulk-import/handlers/journal-entries-bulk-import.handler.spec.ts',
  'src/domains/store/bulk-import/handlers/products-bulk-import.handler.spec.ts',
  'src/domains/store/bulk-import/handlers/memberships-bulk-import.handler.spec.ts',
  'src/domains/store/bulk-import/handlers/menu-items-bulk-import.handler.spec.ts',
  'src/domains/store/accounting/journal-entries/journal-entries.import-entries.spec.ts',
  'src/domains/store/accounting/journal-entries/journal-entries.import-entries-options.spec.ts',
  'src/domains/store/accounting/chart-of-accounts/chart-of-accounts.import-for-entity.spec.ts',
  'src/domains/store/bulk-uploads/bulk-upload-jobs.service.spec.ts',
];

let bashBin: string | undefined;

/** Resolved lazily so the structural tests still run without bash >= 4.4. */
function bash(): string {
  bashBin ??= resolveBash();
  return bashBin;
}

/** First bash >= 4.4 among PATH and the usual Homebrew locations. */
function resolveBash(): string {
  const candidates = ['bash', '/opt/homebrew/bin/bash', '/usr/local/bin/bash'];
  for (const bin of candidates) {
    const r = spawnSync(bin, ['-c', 'echo "${BASH_VERSINFO[0]} ${BASH_VERSINFO[1]}"'], {
      encoding: 'utf8',
    });
    if (r.status !== 0) continue;
    const [major, minor] = r.stdout.trim().split(' ').map(Number);
    if (major > 4 || (major === 4 && minor >= 4)) return bin;
  }
  throw new Error(
    'el carril Importador necesita bash >= 4.4 (mapfile -d); en macOS: brew install bash',
  );
}

/** process.env without GIT_* so a hook's GIT_DIR/GIT_INDEX_FILE never reach the real repo. */
function isolatedEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')),
  );
}

function readCi(): string {
  return fs.readFileSync(CI_YML, 'utf8');
}

/** Lines of one top-level job (two-space key) up to the next job. */
function jobBlock(ci: string, jobId: string): string[] {
  const lines = ci.split('\n');
  const start = lines.findIndex((l) => l === `  ${jobId}:`);
  if (start < 0) throw new Error(`job ${jobId} no está en ci.yml`);
  const end = lines.findIndex((l, i) => i > start && /^ {2}[a-z][\w-]*:$/.test(l));
  return lines.slice(start, end < 0 ? lines.length : end);
}

/** Dedented body of the `run: |` (or `run: >-`) scalar of a named step. */
function stepRun(block: string[], stepName: string): string {
  const nameAt = block.findIndex((l) => l.trim() === stepName);
  if (nameAt < 0) throw new Error(`paso «${stepName}» no está en el job`);
  const stepIndent = block[nameAt].indexOf('-');
  const runAt = block.findIndex(
    (l, i) => i > nameAt && /^\s+run: [|>]-?$/.test(l),
  );
  const nextStep = block.findIndex(
    (l, i) => i > nameAt && l.indexOf('- ') === stepIndent && l.trim().startsWith('- '),
  );
  if (runAt < 0 || (nextStep >= 0 && runAt > nextStep)) {
    throw new Error(`paso «${stepName}» sin run`);
  }
  const body: string[] = [];
  for (let i = runAt + 1; i < block.length; i++) {
    const l = block[i];
    if (l.trim() !== '' && l.search(/\S/) <= stepIndent + 2) break;
    body.push(l);
  }
  const indent = Math.min(
    ...body.filter((l) => l.trim()).map((l) => l.search(/\S/)),
  );
  return body.map((l) => l.slice(indent)).join('\n').trimEnd() + '\n';
}

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: isolatedEnv() });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout;
}

function write(root: string, rel: string, content = 'it.todo("x");\n'): void {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

interface StepResult {
  status: number | null;
  stdout: string;
  list: string[];
  summary: string;
  stderr: string;
}

function runSelect(backendDir: string, script: string, runnerTemp: string): StepResult {
  const summary = path.join(runnerTemp, 'step_summary');
  fs.writeFileSync(summary, '');
  const r = spawnSync(bash(), ['-c', script], {
    cwd: backendDir,
    encoding: 'utf8',
    env: {
      ...isolatedEnv(),
      RUNNER_TEMP: runnerTemp,
      GITHUB_STEP_SUMMARY: summary,
    },
  });
  const listFile = path.join(runnerTemp, 'importador-specs.paths');
  const list = fs.existsSync(listFile)
    ? fs.readFileSync(listFile, 'utf8').split('\0').filter(Boolean)
    : [];
  return {
    status: r.status,
    stdout: r.stdout,
    stderr: r.stderr,
    list,
    summary: fs.readFileSync(summary, 'utf8'),
  };
}

describe('CI · carril «Importador» (u0-07)', () => {
  const ci = readCi();
  const job = jobBlock(ci, 'backend-importador');
  const selectScript = stepRun(job, SELECT_STEP);

  const KARMA_SPEC =
    'apps/frontend/src/app/private/modules/store/settings/imports/imports.routes.spec.ts';

  let scratch: string;
  let repo: string;
  let backend: string;
  let runnerTemp: string;

  /** 30 imports specs: root level, nested and deep, plus noise that must not enter. */
  const importsSpecs = [
    'src/domains/store/imports/architecture.spec.ts',
    'src/domains/store/imports/imports.controller.spec.ts',
    'src/domains/store/imports/imports-access.spec.ts',
    ...Array.from({ length: 20 }, (_, i) => `src/domains/store/imports/area${i % 4}/thing-${i}.spec.ts`),
    ...Array.from({ length: 7 }, (_, i) => `src/domains/store/imports/adapters/party/deep/x${i}.spec.ts`),
  ].sort();

  beforeEach(() => {
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'importador-ci-lane-'));
    repo = path.join(scratch, 'repo');
    backend = path.join(repo, 'apps/backend');
    runnerTemp = path.join(scratch, 'runner');
    fs.mkdirSync(runnerTemp, { recursive: true });
    fs.mkdirSync(backend, { recursive: true });
    git(repo, 'init', '-q');
    git(repo, 'config', 'user.email', 'ci@example.invalid');
    git(repo, 'config', 'user.name', 'ci');
    git(repo, 'config', 'commit.gpgsign', 'false');
    for (const s of importsSpecs) write(backend, s);
    for (const s of CHARACTERIZATION_SPECS) write(backend, s);
    write(repo, KARMA_SPEC);
    // Noise: not specs, or specs outside imports, must stay out of the lane.
    write(backend, 'src/domains/store/imports/imports.service.ts', 'export {};\n');
    write(backend, 'src/domains/store/imports/fixtures/sample.spec.json', '{}\n');
    write(backend, 'src/domains/store/orders/orders.service.spec.ts');
    write(backend, 'src/domains/store/imports-legacy/old.spec.ts');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'base');
    // Simulated phase PR: 40 changed specs (> 25, the regression cap).
    for (let i = 0; i < 40; i++) {
      write(backend, `src/domains/store/other/changed-${i}.spec.ts`);
    }
    for (const s of importsSpecs.slice(0, 5)) write(backend, s, 'it.todo("changed");\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'pr');
  });

  afterEach(() => {
    fs.rmSync(scratch, { recursive: true, force: true });
  });

  it('runs every imports spec plus the u0-06 characterization even when the PR changes more than 25 specs', () => {
    const changed = git(repo, 'diff', '--name-only', 'HEAD~1..HEAD', '--', '*.spec.ts')
      .split('\n')
      .filter(Boolean);
    expect(changed.length).toBeGreaterThan(25);

    const r = runSelect(backend, selectScript, runnerTemp);

    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    expect([...r.list].sort()).toEqual([...importsSpecs, ...CHARACTERIZATION_SPECS].sort());
    expect(new Set(r.list).size).toBe(r.list.length);
    expect(r.summary).toBe(
      `Importador: ${importsSpecs.length} specs de imports + ${CHARACTERIZATION_SPECS.length} de caracterización (sin tope).\n`,
    );
    for (const s of r.list) expect(r.stdout).toContain(`Importador spec: ${s}\n`);
  });

  it('includes the root-level imports specs that a plain ** pathspec would miss', () => {
    const r = runSelect(backend, selectScript, runnerTemp);

    expect(r.status).toBe(0);
    expect(r.list).toEqual(
      expect.arrayContaining([
        'src/domains/store/imports/architecture.spec.ts',
        'src/domains/store/imports/imports.controller.spec.ts',
        'src/domains/store/imports/imports-access.spec.ts',
      ]),
    );
  });

  it('ignores untracked imports specs (only the committed tree runs)', () => {
    write(backend, 'src/domains/store/imports/untracked.spec.ts');

    const r = runSelect(backend, selectScript, runnerTemp);

    expect(r.status).toBe(0);
    expect(r.list).not.toContain('src/domains/store/imports/untracked.spec.ts');
  });

  it('fails loudly when a characterization spec is moved or deleted', () => {
    const gone = CHARACTERIZATION_SPECS[3];
    git(repo, 'rm', '-q', path.join('apps/backend', gone));

    const r = runSelect(backend, selectScript, runnerTemp);

    expect(r.status).toBe(1);
    expect(r.stdout).toContain(`::error::Falta el spec de caracterización ${gone}`);
    expect(r.list).toEqual([]);
  });

  it('fails when no imports spec is found instead of passing empty', () => {
    git(repo, 'rm', '-q', '-r', 'apps/backend/src/domains/store/imports');

    const r = runSelect(backend, selectScript, runnerTemp);

    expect(r.status).toBe(1);
    expect(r.stdout).toContain('::error::No se encontraron specs en src/domains/store/imports.');
  });

  it('fails when the Frontend Karma glob of settings/imports would match nothing', () => {
    git(repo, 'rm', '-q', KARMA_SPEC);

    const r = runSelect(backend, selectScript, runnerTemp);

    expect(r.status).toBe(1);
    expect(r.stdout).toContain(
      '::error::No se encontraron specs de Karma en settings/imports (glob del job Frontend).',
    );
    expect(r.list).toEqual([]);
  });

  it('lists a characterization spec once if it moves under imports/', () => {
    const moved = 'src/domains/store/imports/ci/dup-check.spec.ts';
    write(backend, moved);
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'dup');
    const script = selectScript.replace(
      'src/domains/store/bulk-uploads/bulk-upload-jobs.service.spec.ts',
      moved,
    );

    const r = runSelect(backend, script, runnerTemp);

    expect(r.status).toBe(0);
    expect(r.list.filter((s) => s === moved)).toHaveLength(1);
    expect(new Set(r.list).size).toBe(r.list.length);
  });

  it('selects the real root-level imports specs of this repository', () => {
    const r = runSelect(BACKEND_ROOT, selectScript, runnerTemp);

    expect(r.status).toBe(0);
    expect(r.list).toEqual(
      expect.arrayContaining([
        'src/domains/store/imports/architecture.spec.ts',
        'src/domains/store/imports/imports.controller.spec.ts',
        ...CHARACTERIZATION_SPECS,
      ]),
    );
  });

  it('gates only on run_ci and the backend/frontend filters, never on the number of changed specs', () => {
    const ifLine = job.find((l) => /^ {4}if: /.test(l));
    expect(ifLine?.trim()).toBe(
      "if: needs.audits.outputs.run_ci == 'true' && (needs.audits.outputs.backend == 'true' || needs.audits.outputs.frontend == 'true')",
    );
    // No diff and no cap on the number of specs: the only numeric comparisons
    // allowed are "== 0" (empty lane) and the bash version guard.
    const body = selectScript
      .split('\n')
      .filter((l) => !/BASH_VERSINFO|BASH_VERSION|^\s*#/.test(l))
      .join('\n');
    expect(body).not.toMatch(
      /git diff|BASE_SHA|head\s+-n|tail\s+-n|[<>]=?\s*\d|-(gt|ge|lt|le)\s+\d|:\d+\}/,
    );
  });

  it('keeps the Karma guard on frontend-only PRs and runs Jest only with backend changes', () => {
    const selectAt = job.findIndex((l) => l.trim() === SELECT_STEP);
    const selectStep = job.slice(selectAt, job.findIndex((l, i) => i > selectAt && /^ {6}- /.test(l)));
    expect(selectStep.some((l) => /^\s+if:/.test(l))).toBe(false);

    const gated = "if: needs.audits.outputs.backend == 'true'";
    const stepStarts = job
      .map((l, i) => (/^ {6}- /.test(l) ? i : -1))
      .filter((i) => i > selectAt);
    expect(stepStarts).toHaveLength(4); // setup-node, npm ci, prisma, Jest
    for (const start of stepStarts) {
      const end = job.findIndex((l, i) => i > start && /^ {6}- /.test(l));
      const step = job.slice(start, end < 0 ? job.length : end).map((l) => l.replace(/^\s*-?\s*/, ''));
      expect(step).toContain(gated);
    }
  });

  // Merge blocking depends on the develop ruleset, which references the job by
  // name: renaming it silently drops the required check.
  it('keeps the stable check name and documents the required-check dependency', () => {
    expect(job[1].trim()).toBe('name: Backend Importador');
    const lines = ci.split('\n');
    const jobAt = lines.findIndex((l) => l === '  backend-importador:');
    const header = lines.slice(Math.max(0, jobAt - 30), jobAt).join('\n');
    expect(header).toContain('CHECK REQUERIDO');
    expect(header).toContain('«Backend Importador»');
  });

  it('runs Jest runInBand with the isolated config over the selected list, after checking discovery', () => {
    const run = stepRun(job, JEST_STEP);
    expect(run).toContain(
      'npx jest --config jest.isolated.config.js --listTests --json --runTestsByPath "${specs[@]}"',
    );
    expect(run).toContain(
      'npx jest --ci --runInBand --config jest.isolated.config.js --runTestsByPath "${specs[@]}"',
    );
    expect(run).toContain('mapfile -d \'\' -t specs < "$RUNNER_TEMP/importador-specs.paths"');
  });

  // The workflow triggers are not this lane's to pin (that is checked on the
  // unit diff); the lane only must not bring its own branch filter.
  it('does not define its own triggers or branch filter', () => {
    expect(job.filter((l) => /^\s+(on|branches|pull_request):/.test(l))).toEqual([]);
    expect(job.join('\n')).not.toMatch(/github\.base_ref|github\.head_ref/);
  });

  it('includes the settings/imports Karma glob in the Frontend job', () => {
    expect(jobBlock(ci, 'frontend').map((l) => l.trim())).toContain(
      "--include='**/settings/imports/**/*.spec.ts'",
    );
  });
});
