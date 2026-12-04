#!/usr/bin/env node
/**
 * Conteo del estándar financiero (FQ2 · RQ2.11), con trinquete.
 *
 * Cuenta, por dominio financiero y por patrón, las deudas conocidas que el
 * estándar de errores (S13) prohíbe en código nuevo:
 *
 *   response-error     `responseService.error(` (rechazo con 200)
 *   throw-error        `throw new Error(` alcanzable desde un endpoint
 *   nest-no-code       excepción de Nest sin `error_code`
 *   banner-title       `<app-alert-banner … title=` (el título solo se ve al pasar el mouse)
 *   decimal-pipe       `DecimalPipe` / `| number` en vistas de dinero
 *   math-abs-report    `Math.abs(` en servicios de reportes contables
 *   without-scope      `withoutScope(` en lecturas de tienda
 *   catch-empty        `catchError(() => of([]))` (un fallo se pinta como «Sin datos»)
 *
 * Es SOLO LECTURA: no escribe ni corrige nada.
 *
 *   node scripts/audit-financial-standard.mjs [--json]
 *   node scripts/audit-financial-standard.mjs --base origin/develop [--json]
 *
 * Con `--base <ref>` aplica el trinquete: para cada archivo financiero tocado
 * respecto de `<ref>` (commits y árbol de trabajo), compara el conteo de cada
 * patrón contra su versión en `<ref>`. Si alguno sube, lo lista y sale con 1.
 * La regla es «en los archivos de un PR el conteo no sube».
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE_ROOTS = ['apps/backend/src', 'apps/frontend/src'];

/** Dominio por ruta. El primero que coincide gana: los específicos van antes. */
const DOMAINS = [
  ['recibidos', /\/received-documents\//],
  ['soporte', /\/(vendor-)?support-documents\//],
  ['nomina', /\/(payroll|planillas)[^/]*\//],
  ['obligaciones', /\/(fiscal-operations|fiscal-obligation[^/]*)\//],
  ['cartera', /\/(accounts-receivable|accounts-payable|cartera[^/]*)\//],
  ['impuestos', /\/(taxes|withholding-tax|exogenous)\//],
  ['contabilidad', /\/accounting\//],
  ['facturacion', /\/invoicing\//],
];

const isBackend = (path) => path.startsWith('apps/backend/');
const isFrontend = (path) => path.startsWith('apps/frontend/');

const NEST_EXCEPTION =
  /throw new (BadRequest|NotFound|Conflict|Forbidden|Unauthorized|UnprocessableEntity|InternalServerError|PreconditionFailed)Exception\(/g;

/** Cuenta las excepciones de Nest cuyo argumento no trae `error_code`. */
function countNestWithoutCode(text) {
  let count = 0;
  for (const match of text.matchAll(NEST_EXCEPTION)) {
    const argument = readCallArgument(text, match.index + match[0].length);
    if (!argument.includes('error_code')) count += 1;
  }
  return count;
}

/** Texto hasta el paréntesis que cierra la llamada (tolerante, sin parser). */
function readCallArgument(text, start) {
  let depth = 1;
  for (let i = start; i < text.length && i < start + 2000; i += 1) {
    const ch = text[i];
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return text.slice(start, i);
    }
  }
  return text.slice(start, start + 2000);
}

const countRegex = (regex) => (text) => (text.match(regex) ?? []).length;

const PATTERNS = [
  { id: 'response-error', applies: isBackend, count: countRegex(/responseService\.error\(/g) },
  { id: 'throw-error', applies: isBackend, count: countRegex(/throw new Error\(/g) },
  { id: 'nest-no-code', applies: isBackend, count: countNestWithoutCode },
  {
    id: 'banner-title',
    applies: isFrontend,
    count: countRegex(/<app-alert-banner\b[^>]*\stitle=/g),
  },
  {
    id: 'decimal-pipe',
    applies: isFrontend,
    count: countRegex(/\bDecimalPipe\b|\|\s*number\b/g),
  },
  {
    id: 'math-abs-report',
    applies: (path, domain) =>
      isBackend(path) && domain === 'contabilidad' && /report/i.test(path),
    count: countRegex(/Math\.abs\(/g),
  },
  {
    id: 'without-scope',
    applies: (path) => isBackend(path) && path.includes('/domains/store/'),
    count: countRegex(/withoutScope\(/g),
  },
  {
    id: 'catch-empty',
    applies: isFrontend,
    count: countRegex(/catchError\(\s*\(\s*\w*\s*\)\s*=>\s*of\(\s*\[\s*\](\s+as\s+[^)]+)?\s*\)\s*\)/g),
  },
];

function domainOf(path) {
  const found = DOMAINS.find(([, regex]) => regex.test(`/${path}`));
  return found ? found[0] : null;
}

function isCandidate(path) {
  if (!SOURCE_ROOTS.some((root) => path.startsWith(`${root}/`))) return false;
  if (!/\.(ts|html)$/.test(path)) return false;
  if (/\.(spec|test)\.ts$/.test(path) || path.includes('/testing/')) return false;
  return domainOf(path) !== null;
}

function walk(dir, out) {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name.startsWith('.')) continue;
    const full = join(dir, name);
    const stats = statSync(full);
    if (stats.isDirectory()) walk(full, out);
    else out.push(relative(ROOT, full).split(sep).join('/'));
  }
  return out;
}

function countFile(path, text) {
  const domain = domainOf(path);
  const counts = {};
  for (const pattern of PATTERNS) {
    if (pattern.applies(path, domain)) counts[pattern.id] = pattern.count(text);
  }
  return counts;
}

function git(args) {
  return execFileSync('git', args, {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
}

function readAtRef(ref, path) {
  try {
    return git(['show', `${ref}:${path}`]);
  } catch {
    return ''; // archivo nuevo: en la base el conteo es 0
  }
}

function parseArgs(argv) {
  const args = { json: false, base: null };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--json') args.json = true;
    else if (argv[i] === '--base') args.base = argv[(i += 1)] ?? null;
    else if (argv[i].startsWith('--base=')) args.base = argv[i].slice('--base='.length);
    else {
      console.error(`Opción desconocida: ${argv[i]}`);
      process.exit(2);
    }
  }
  if (args.base === '') args.base = null;
  return args;
}

function summarize() {
  const files = SOURCE_ROOTS.flatMap((root) =>
    existsSync(join(ROOT, root)) ? walk(join(ROOT, root), []) : [],
  ).filter(isCandidate);

  const totals = {};
  for (const path of files) {
    const domain = domainOf(path);
    const counts = countFile(path, readFileSync(join(ROOT, path), 'utf8'));
    totals[domain] ??= {};
    for (const [id, value] of Object.entries(counts)) {
      totals[domain][id] = (totals[domain][id] ?? 0) + value;
    }
  }
  return totals;
}

function ratchet(base) {
  // `git diff <base>` cubre lo commiteado y lo que sigue en el árbol.
  const changed = git(['diff', '--name-only', '--diff-filter=ACMR', base])
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  const untracked = git(['ls-files', '--others', '--exclude-standard'])
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);

  const touched = [...new Set([...changed, ...untracked])].filter(
    (path) => isCandidate(path) && existsSync(join(ROOT, path)),
  );

  const increases = [];
  for (const path of touched) {
    const before = countFile(path, readAtRef(base, path));
    const after = countFile(path, readFileSync(join(ROOT, path), 'utf8'));
    for (const [id, value] of Object.entries(after)) {
      const previous = before[id] ?? 0;
      if (value > previous) increases.push({ path, pattern: id, before: previous, after: value });
    }
  }
  return { touched: touched.length, increases };
}

function printTable(totals) {
  const ids = PATTERNS.map((pattern) => pattern.id);
  const domains = DOMAINS.map(([name]) => name).filter((name) => totals[name]);
  const width = Math.max(...domains.map((name) => name.length), 'dominio'.length);
  console.log(['dominio'.padEnd(width), ...ids].join('  '));
  for (const domain of domains) {
    const row = ids.map((id) => String(totals[domain][id] ?? '-').padStart(id.length));
    console.log([domain.padEnd(width), ...row].join('  '));
  }
}

const args = parseArgs(process.argv.slice(2));
const totals = summarize();
const result = { totals };

if (args.base) result.ratchet = { base: args.base, ...ratchet(args.base) };

if (args.json) {
  console.log(JSON.stringify(result, null, 2));
} else {
  printTable(totals);
  if (result.ratchet) {
    const { base, touched, increases } = result.ratchet;
    console.log(`\nTrinquete contra ${base}: ${touched} archivo(s) financiero(s) tocado(s).`);
    if (increases.length === 0) {
      console.log('OK: ningún conteo sube.');
    } else {
      console.log('FALLA: el conteo sube en:');
      for (const row of increases) {
        console.log(`  ${row.path}  ${row.pattern}: ${row.before} → ${row.after}`);
      }
    }
  }
}

if (result.ratchet?.increases.length) process.exit(1);
