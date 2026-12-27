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
const LITERAL_CLASS = /^(?:[\w-]+:)*(?:(?:bg|text)-\[(?:#|rgb|hsl|white|black)|(?:bg|text)-black|bg-white\/|(?:bg|text)-(?:neutral|zinc|stone)-)/;
/** Sugerencias en gris: styles.scss las aclara en oscuro (ver la prueba de abajo). */
const COVERED_PLACEHOLDER = /^placeholder:text-(?:neutral|zinc|stone)-\d+$/;

const withoutVars = (value) => {
  let before;
  do {
    before = value;
    value = value.replace(/var\((?:[^()]|\([^()]*\))*\)/g, 'token');
  } while (value !== before);
  return value;
};

/** Textos fijos dentro de un enlace de Angular: `[class]="on ? 'a' : 'b'"`. */
const stringsIn = (expression) =>
  [...expression.matchAll(/'([^']*)'|"([^"]*)"|`([^`]*)`/g)].map(([, a, b, c]) => a ?? b ?? c);

function attributesOf(attrs) {
  return [...attrs.matchAll(/([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)].map(([, name, a, b]) => [name, a ?? b]);
}

function fieldsOf(template) {
  const fields = [];
  for (const [, tag, attrs] of template.matchAll(
    /<(input|textarea|select)\b((?:"[^"]*"|'[^']*'|[^>"'])*)>/g,
  )) {
    const pairs = attributesOf(attrs);
    if (NOT_TYPED.has(pairs.find(([name]) => name === 'type')?.[1])) continue;
    const classes = [];
    const style = [];
    for (const [name, value] of pairs) {
      if (name === 'class') classes.push(value);
      else if (name === '[class]' || name === '[ngClass]') classes.push(...stringsIn(value));
      else if (name.startsWith('[class.')) classes.push(name.slice(7, -1));
      else if (name === 'style') style.push(value);
      else if (/^\[style\.(background|background-color|backgroundColor|color)\]$/.test(name)) {
        const prop = name.slice(7, -1).replace('backgroundColor', 'background-color');
        style.push(...stringsIn(value).map((text) => `${prop}: ${text}`));
      }
    }
    fields.push({ tag, classes: classes.join(' ').split(/\s+/).filter(Boolean), style: style.join(';') });
  }
  return fields;
}

function problemsInTemplate(template) {
  return fieldsOf(template).flatMap(({ tag, classes, style }) => [
    ...classes
      .filter((name) => LITERAL_CLASS.test(name) && !COVERED_PLACEHOLDER.test(name))
      .map((name) => `<${tag}> clase ${name}`),
    // `bg-white` se vuelve oscuro, pero con letra blanca fija no se lee en claro.
    ...(classes.includes('bg-white') && classes.includes('text-white') ? [`<${tag}> clase bg-white text-white`] : []),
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
  const isField = (raw) => {
    const selector = raw.replace(/::placeholder$/, '');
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
  for (const field of [
    '<input class="text-neutral-900">',
    '<input class="bg-neutral-50">',
    '<input class="bg-white text-white">',
    "<input class='bg-[#fff]'>",
    `<input [class]="'bg-[#fff]'">`,
    `<input [ngClass]="{ 'text-black': on() }">`,
    '<input [class.bg-black]="on()">',
    `<input [style.background]="'#fff'">`,
    '<input class="placeholder:text-[#333]">',
    '<input class="placeholder:text-black">',
  ]) {
    assert.equal(problemsInTemplate(field).length, 1, field);
  }
  const hint = '.note { &::placeholder { color: #333; } }';
  assert.equal(problemsInStyles(hint, fieldsOf('<input class="note">')).length, 1);
});

test('el guardián deja pasar los tokens y lo que no es un campo de texto', () => {
  assert.deepEqual(problemsInTemplate('<input class="bg-surface text-text-primary"><input type="color" class="bg-[#fff]">'), []);
  assert.deepEqual(problemsInStyles('.title { color: #111; }', fieldsOf('<input class="note">')), []);
});

test('las sugerencias en gris siguen aclarándose en oscuro', () => {
  assert.deepEqual(problemsInTemplate('<input class="placeholder:text-neutral-500">'), []);
  const css = fs.readFileSync(path.join(SRC, 'styles.scss'), 'utf8');
  for (const gray of ['neutral', 'zinc', 'stone']) {
    assert.ok(css.includes(`[class*="placeholder:text-${gray}-"]`), gray);
  }
});

test('la app no vuelve a forzar el modo claro del navegador', () => {
  // Así quedaban blancos los campos: `:host { color-scheme: light }` en AppComponent.
  const forced = walk(APP)
    .filter((file) => /\.(ts|scss|css|html)$/.test(file) && !/\.spec\.ts$/.test(file))
    .filter((file) => /color-scheme:\s*(only\s+)?light/.test(fs.readFileSync(file, 'utf8')))
    .map((file) => path.relative(APP, file));
  assert.deepEqual(forced, []);
});
