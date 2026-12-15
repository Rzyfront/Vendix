#!/usr/bin/env node
/**
 * Verifica que todo archivo que `prisma/seed-production.ts` carga en runtime
 * llegue al stage final del Dockerfile.
 *
 * Por que existe (#1864): el deploy corre ese seed con tsx DENTRO de la imagen,
 * que solo trae `dist`, `prisma` y los archivos de `src/` copiados uno a uno.
 * Un import nuevo a `src/` sin su COPY compila y pasa CI, pero rompe el deploy
 * a mitad de camino: API nueva y worker viejo. Paso tres veces (#1438, #1803,
 * #1864). Aqui falla en el PR.
 *
 * Solo usa modulos de Node: corre en el job Audits, que no hace `npm ci`.
 * Uso: node apps/backend/scripts/assert-seed-docker-copies.js
 */
const fs = require('fs');
const path = require('path');
const { isBuiltin } = require('module');

const root = path.resolve(__dirname, '..'); // contexto del build = apps/backend
const ENTRY = 'prisma/seed-production.ts';
const IMAGE_ROOT = '/app';

const toPosix = (p) => p.split(path.sep).join('/');
const isFile = (p) => fs.existsSync(p) && fs.statSync(p).isFile();
const isDir = (p) => fs.existsSync(p) && fs.statSync(p).isDirectory();

/**
 * Quita comentarios y cambia cada literal de texto por `"<indice>"`, para que
 * un "import … from" escrito en un comentario o en un prompt no cuente.
 */
function maskSource(source) {
  const strings = [];
  let out = '';
  let i = 0;

  // `/` abre una regex (y no es una division) si lo anterior no es un valor.
  const regexAllowed = () => {
    const before = out.trimEnd();
    return (
      /(?:^|[^\w$)\]}"])$/.test(before) ||
      /\b(?:return|typeof|case|in|of|do|else|void|delete|throw|new|await)$/.test(
        before,
      )
    );
  };

  // Copia codigo hasta el final o hasta la `}` que cierra un `${ … }`.
  const readCode = (insideTemplate) => {
    let depth = 0;
    while (i < source.length) {
      const c = source[i];
      const next = source[i + 1];
      if (c === '/' && next === '/') {
        while (i < source.length && source[i] !== '\n') i++;
      } else if (c === '/' && next === '*') {
        const end = source.indexOf('*/', i + 2);
        i = end === -1 ? source.length : end + 2;
        out += ' ';
      } else if (c === "'" || c === '"') {
        let value = '';
        for (i++; i < source.length && source[i] !== c; i++) {
          if (source[i] === '\\') i++;
          value += source[i];
        }
        i++;
        out += `"${strings.push(value) - 1}"`;
      } else if (c === '`') {
        readTemplate();
      } else if (c === '/' && regexAllowed()) {
        let inClass = false;
        for (i++; i < source.length && source[i] !== '\n'; i++) {
          if (source[i] === '\\') i++;
          else if (source[i] === '[') inClass = true;
          else if (source[i] === ']') inClass = false;
          else if (source[i] === '/' && !inClass) break;
        }
        i++;
        out += '0';
      } else {
        if (c === '{') depth++;
        if (c === '}' && depth-- === 0 && insideTemplate) return;
        out += c;
        i++;
      }
    }
  };

  const readTemplate = () => {
    let value = '';
    let dynamic = false;
    i++;
    while (i < source.length && source[i] !== '`') {
      if (source[i] === '$' && source[i + 1] === '{') {
        dynamic = true;
        i += 2;
        out += '(';
        readCode(true);
        out += ')';
        i++;
      } else {
        if (source[i] === '\\') i++;
        value += source[i];
        i++;
      }
    }
    i++;
    // Con `${…}` el valor no se conoce: no puede pasar por un especificador.
    out += dynamic ? '0' : `"${strings.push(value) - 1}"`;
  };

  readCode(false);
  return { code: out, strings };
}

/** Especificadores que el archivo carga en runtime (`import type` se borra). */
function readImports(source) {
  const { code, strings } = maskSource(source);
  const specifiers = new Set();
  const collect = (regex) => {
    for (const match of code.matchAll(regex)) {
      specifiers.add(strings[Number(match[1])]);
    }
  };
  // import … from 'x' / export … from 'x'
  collect(
    /(?<![.\w$])(?:import|export)\b(?!\s+type\s+(?!from\b)[\w$*{])[\w$\s*{},]*?\bfrom\s*"(\d+)"/g,
  );
  // import 'x'
  collect(/(?<![.\w$])import\s*"(\d+)"/g);
  // require('x') / require.resolve('x') / import('x')
  collect(
    /(?<![.\w$])(?:require(?:\s*\.\s*resolve)?|import)\s*\(\s*"(\d+)"\s*[,)]/g,
  );
  const computed = [
    ...code.matchAll(
      /(?<![.\w$])(?:require(?:\s*\.\s*resolve)?|import)\s*\((?!\s*"\d+"\s*[,)])/g,
    ),
  ].length;
  return { specifiers: [...specifiers], computed };
}

function resolveRelative(fromFile, specifier) {
  const base = path.resolve(path.dirname(fromFile), specifier);
  const withoutJs = base.replace(/\.js$/, '');
  return [
    base,
    ...['.ts', '.tsx', '.js', '.cjs', '.mjs', '.json'].map((e) => base + e),
    `${withoutJs}.ts`,
    path.join(base, 'index.ts'),
    path.join(base, 'index.js'),
  ].find(isFile);
}

/** COPY --from=builder del stage final, como { source, target } relativos a /app. */
function readFinalStageCopies(dockerfile) {
  const lines = dockerfile
    .split('\n')
    .filter((line) => !/^\s*#/.test(line))
    .join('\n')
    .replace(/\\\s*\n/g, ' ')
    .split('\n')
    .map((line) => line.trim());
  const finalStage = lines.slice(
    lines.findLastIndex((l) => /^FROM\s/i.test(l)),
  );
  const copies = [];
  for (const line of finalStage) {
    if (!/^COPY\s/i.test(line) || !/\s--from=builder\s/.test(line)) continue;
    const args = line
      .split(/\s+/)
      .slice(1)
      .filter((a) => !a.startsWith('--'));
    const rawTarget = args.pop();
    const target = path.posix.resolve(IMAGE_ROOT, rawTarget);
    for (const rawSource of args) {
      const source = path.posix.relative(
        IMAGE_ROOT,
        path.posix.resolve('/', rawSource),
      );
      // COPY de un archivo a `carpeta/` conserva el nombre; el de una carpeta
      // copia su contenido.
      const intoFolder = /(^|\/)\.?\/?$/.test(rawTarget) || args.length > 1;
      copies.push({
        source,
        target: path.posix.relative(
          IMAGE_ROOT,
          intoFolder && !isDir(path.join(root, source))
            ? path.posix.join(target, path.posix.basename(source))
            : target,
        ),
      });
    }
  }
  return copies;
}

const dependencies = JSON.parse(
  fs.readFileSync(path.join(root, 'package.json'), 'utf8'),
).dependencies;
const copies = readFinalStageCopies(
  fs.readFileSync(path.join(root, 'Dockerfile'), 'utf8'),
);
const isCopied = (file) =>
  copies.some(({ source, target }) =>
    isDir(path.join(root, source))
      ? source === target && !path.posix.relative(source, file).startsWith('..')
      : file === source && file === target,
  );

const problems = [];
const importedBy = new Map([[path.join(root, ENTRY), null]]);
for (const [file, parent] of importedBy) {
  const name = toPosix(path.relative(root, file));
  if (!isCopied(name)) {
    problems.push(
      name.startsWith('../')
        ? `${name} (importado por ${parent}) esta fuera de apps/backend: no entra al contexto del build.`
        : `falta ${name} en la imagen (importado por ${parent}). Si solo usa tipos, cambialo a "import type"; si no, agrega al stage final de apps/backend/Dockerfile:\n` +
            `      COPY --from=builder ${IMAGE_ROOT}/${name} ./${path.posix.dirname(name)}/`,
    );
  }
  if (!/\.[cm]?[jt]sx?$/.test(file)) continue;

  const { specifiers, computed } = readImports(fs.readFileSync(file, 'utf8'));
  if (computed > 0) {
    problems.push(
      `${name}: require()/import() con una ruta calculada; usa un literal para poder verificarla.`,
    );
  }
  for (const specifier of specifiers) {
    if (specifier.startsWith('.')) {
      const resolved = resolveRelative(file, specifier);
      if (!resolved) {
        problems.push(`${name}: no se resuelve el import '${specifier}'.`);
      } else if (!importedBy.has(resolved)) {
        importedBy.set(resolved, name);
      }
      continue;
    }
    const packageName = specifier
      .split('/')
      .slice(0, specifier.startsWith('@') ? 2 : 1)
      .join('/');
    if (!isBuiltin(specifier) && !(packageName in dependencies)) {
      problems.push(
        `${name}: '${specifier}' no esta en "dependencies" de apps/backend/package.json y la imagen no trae tsconfig (sin alias) ni garantiza devDependencies; usa una ruta relativa o un paquete de "dependencies".`,
      );
    }
  }
}

if (problems.length > 0) {
  console.error(
    `assert-seed-docker-copies: FALLO — ${ENTRY} no cargaria en la imagen de produccion`,
  );
  for (const problem of problems) console.error(`  - ${problem}`);
  process.exit(1);
}
const fromSrc = [...importedBy.keys()].filter((file) =>
  toPosix(path.relative(root, file)).startsWith('src/'),
).length;
console.log(
  `assert-seed-docker-copies: ${importedBy.size} archivos OK (${fromSrc} de src/)`,
);
