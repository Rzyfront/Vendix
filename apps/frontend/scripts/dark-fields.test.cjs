/**
 * QUI-1414: avisa si se agrega un campo sin colores del tema.
 *
 * `styles.scss` les da fondo y letra a todos los campos en oscuro, con el peso
 * mínimo. Lo único que puede dañarlo es que una pantalla vuelva a fijar un color:
 * en una clase del campo, en su `style` o en la hoja del componente.
 *
 * Si falla: usa un token (`bg-surface`, `text-text-primary`, `var(--color-surface)`…).
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { test } = require('node:test');
const postcss = createRequire(path.join(__dirname, '../package.json'))('postcss');

const SRC = path.join(__dirname, '../src');
const APP = path.join(SRC, 'app');
/** Páginas comerciales de Vendix: siempre claras (`data-ui-marketing`). */
const MARKETING = /^public[\\/](landing|landing-page|tools|legal)[\\/]/;
const NOT_TYPED = new Set([
  'checkbox', 'radio', 'range', 'file', 'color', 'hidden', 'button', 'submit', 'reset', 'image',
]);
const LITERAL = /#[0-9a-f]{3,8}\b|\b(white|black)\b|\b(rgb|hsl)a?\(\s*[\d.]/i;
/** `bg-white` exacto sí se admite: ui-volume.scss lo convierte en oscuro. */
const LITERAL_CLASS = /^(?:[\w-]+:)*(?:(?:bg|text)-\[(?:#|rgb|hsl|white|black)|text-black|bg-white\/)/;

const withoutVars = (value) => {
  let before;
  do {
    before = value;
    value = value.replace(/var\((?:[^()]|\([^()]*\))*\)/g, 'token');
  } while (value !== before);
  return value;
};

function fieldsOf(template) {
  const fields = [];
  for (const [, tag, attrs] of template.matchAll(
    /<(input|textarea|select)\b((?:"[^"]*"|'[^']*'|[^>"'])*)>/g,
  )) {
    const type = attrs.match(/\stype="(\w+)"/)?.[1];
    if (NOT_TYPED.has(type)) continue;
    fields.push({
      tag,
      classes: (attrs.match(/\sclass="([^"]*)"/)?.[1] ?? '').split(/\s+/).filter(Boolean),
      style: attrs.match(/\sstyle="([^"]*)"/)?.[1] ?? '',
    });
  }
  return fields;
}

function problemsInTemplate(template) {
  return fieldsOf(template).flatMap(({ tag, classes, style }) => [
    ...classes.filter((name) => LITERAL_CLASS.test(name)).map((name) => `<${tag}> clase ${name}`),
    ...style
      .split(';')
      .filter((rule) => /^\s*(background|background-color|color)\s*:/.test(rule))
      .filter((rule) => LITERAL.test(withoutVars(rule)))
      .map((rule) => `<${tag}> style ${rule.trim()}`),
  ]);
}

const withoutComments = (css) =>
  css
    .replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:'"(\w])\/\/[^\n]*/g, '$1');

/** Reglas de la hoja cuyo último elemento es uno de los campos de su plantilla. */
function problemsInStyles(css, fields) {
  const names = new Set(fields.flatMap((field) => field.classes));
  const tags = new Set(fields.map((field) => field.tag));
  const isField = (selector) => {
    if (selector.includes('::') || /type=['"]?(checkbox|radio|range|file|color)/.test(selector)) return false;
    const last = selector.trim().split(/[\s>+~]+/).pop();
    return (
      tags.has(last.match(/^[a-z]+/)?.[0]) ||
      (last.match(/\.[\w-]+/g) ?? []).some((name) => names.has(name.slice(1)))
    );
  };
  const problems = [];
  postcss.parse(withoutComments(css)).walkRules((rule) => {
    let selectors = rule.selectors;
    for (let parent = rule.parent; parent; parent = parent.parent) {
      if (parent.type !== 'rule') continue;
      const outer = parent.selectors;
      selectors = selectors.flatMap((inner) =>
        outer.map((s) => (inner.includes('&') ? inner.replaceAll('&', s) : `${s} ${inner}`)),
      );
    }
    const selector = selectors.find(isField);
    if (!selector) return;
    rule.each((node) => {
      if (
        node.type === 'decl' &&
        /^(background|background-color|color)$/.test(node.prop) &&
        LITERAL.test(withoutVars(node.value))
      ) {
        problems.push(`${selector} { ${node.prop}: ${node.value} }`);
      }
    });
  });
  return problems;
}

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(file, out);
    else out.push(file);
  }
  return out;
}

function audit() {
  const problems = [];
  let count = 0;
  for (const file of walk(APP)) {
    const name = path.relative(APP, file);
    if (!/\.component\.ts$|\.template\.ts$/.test(name) || MARKETING.test(name)) continue;
    const source = fs.readFileSync(file, 'utf8');
    const base = path.dirname(file);
    const linked = (pattern) =>
      [...source.matchAll(pattern)]
        .map(([, ref]) => path.join(base, ref))
        .filter((ref) => fs.existsSync(ref))
        .map((ref) => fs.readFileSync(ref, 'utf8'));
    const templates = [source, ...linked(/templateUrl:\s*['"]([^'"]+)['"]/g)].join('\n');
    const fields = fieldsOf(templates);
    if (!fields.length) continue;
    count += fields.length;

    const styles = [
      ...linked(/['"](\.[^'"]+\.(?:scss|css))['"]/g),
      ...[...source.matchAll(/styles:\s*(?:\[\s*)?`((?:\\[\s\S]|[^`\\])*)`/g)].map(([, css]) =>
        css.replace(/\$\{[^}]*\}/g, 'token'),
      ),
    ];
    for (const problem of [
      ...problemsInTemplate(templates),
      ...styles.flatMap((css) => problemsInStyles(css, fields)),
    ]) {
      problems.push(`${name}: ${problem}`);
    }
  }
  return { problems, count };
}

test('ningún campo fija colores que no sigan el tema', () => {
  const { problems, count } = audit();
  assert.ok(count > 500, `solo se revisaron ${count} campos: el recorrido dejó de encontrarlos`);
  assert.deepEqual(problems, []);
});

test('el guardián reconoce un campo con colores fijos', () => {
  assert.equal(problemsInTemplate('<textarea class="p-2 bg-[#fff]"></textarea>').length, 1);
  assert.equal(problemsInTemplate('<input class="focus:bg-white/80">').length, 1);
  assert.equal(problemsInTemplate('<select style="color: #111; width: 1px"></select>').length, 1);
  const css = '.box { .note { background: #fff; color: var(--dark-ink, #111); } } // .note';
  assert.equal(problemsInStyles(css, fieldsOf('<textarea class="note"></textarea>')).length, 1);
});

test('el guardián deja pasar los tokens y lo que no es un campo de texto', () => {
  assert.deepEqual(problemsInTemplate('<input class="bg-surface text-text-primary"><input type="color" class="bg-[#fff]">'), []);
  assert.deepEqual(problemsInStyles('.title { color: #111; }', fieldsOf('<input class="note">')), []);
});

test('la app no vuelve a forzar el modo claro del navegador', () => {
  // Así quedaban blancos los campos: `:host { color-scheme: light }` en AppComponent.
  const forced = walk(APP)
    .filter((file) => /\.(ts|scss|css|html)$/.test(file) && !/\.spec\.ts$/.test(file))
    .filter((file) => /color-scheme:\s*(only\s+)?light/.test(fs.readFileSync(file, 'utf8')))
    .map((file) => path.relative(APP, file));
  assert.deepEqual(forced, []);
});
