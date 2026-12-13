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
  'src/domains/store/bulk-uploads/bulk-upload-jobs.service.spec.ts',
];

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
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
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
  const output = path.join(runnerTemp, 'github_output');
  const summary = path.join(runnerTemp, 'step_summary');
  fs.writeFileSync(output, '');
  fs.writeFileSync(summary, '');
  const r = spawnSync('bash', ['-c', script], {
    cwd: backendDir,
    encoding: 'utf8',
    env: {
      ...process.env,
      RUNNER_TEMP: runnerTemp,
      GITHUB_OUTPUT: output,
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

  it('gates only on run_ci and backend, never on the number of changed specs', () => {
    const ifLine = job.find((l) => /^ {4}if: /.test(l));
    expect(ifLine?.trim()).toBe(
      "if: needs.audits.outputs.run_ci == 'true' && needs.audits.outputs.backend == 'true'",
    );
    expect(selectScript).not.toMatch(/git diff|BASE_SHA|25/);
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

  it('keeps on.pull_request.branches as in develop', () => {
    const lines = ci.split('\n');
    const prAt = lines.indexOf('  pull_request:');
    expect(prAt).toBeGreaterThan(-1);
    expect(lines[prAt + 1]).toBe('    branches: [main, develop]');
    expect(lines.filter((l) => /^\s+branches:/.test(l))).toEqual([
      '    branches: [main, develop]',
      '    branches: [develop]',
    ]);
  });

  it('includes the settings/imports Karma glob in the Frontend job', () => {
    const karma = stepRun(jobBlock(ci, 'frontend'), '- name: Karma zoneless (subconjunto de regresiones)');
    expect(karma).toContain("--include='**/settings/imports/**/*.spec.ts'");
  });
});
