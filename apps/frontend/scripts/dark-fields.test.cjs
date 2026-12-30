/**
 * QUI-1414: avisa si se agrega un campo sin colores del tema.
 *
 * `styles.scss` les da fondo y letra a todos los campos en oscuro, con el peso
 * mínimo. Lo único que puede dañarlo es que una pantalla vuelva a fijar un color:
 * en una clase del campo, en su `style` o en la hoja del componente.
 *
 * Si falla: usa un token (`bg-surface`, `text-text-primary`, `var(--color-surface)`…).
 *
 * Al final va el barrido de `dark-contrast.cjs`: mide la letra contra su fondo en toda la
 * app, con los cuatro estilos oscuros y dos marcas (una clara y una oscura), y falla si
 * alguna pareja baja de 4,5 a 1. Un fondo que llega de los datos no se mide aquí: los de
 * la portada y las páginas de la tienda se prueban en sus `*.spec.ts`.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { test } = require('node:test');
const contrast = require('./dark-contrast.cjs');
const postcss = createRequire(path.join(__dirname, '../package.json'))('postcss');

const SRC = path.join(__dirname, '../src');
const APP = path.join(SRC, 'app');
/** Páginas comerciales de Vendix: siempre claras (`data-ui-marketing`). */
const MARKETING = /^public[\\/](landing|landing-page|tools|legal)[\\/]/;
const NOT_TYPED = new Set([
  'checkbox', 'radio', 'range', 'file', 'color', 'hidden', 'button', 'submit', 'reset', 'image',
]);
const LITERAL = /#[0-9a-f]{3,8}\b|\b(white|black)\b|\b(rgb|hsl)a?\(\s*[\d.]/i;
const FAINT = /^\s*rgba\([^()]*,\s*0?\.[01]\d*\)\s*$/;
/** `bg-white` exacto sí se admite: ui-volume.scss lo convierte en oscuro. */
const LITERAL_CLASS = /^(?:[\w-]+:)*(?:(?:bg|text)-\[(?:#|rgb|hsl|white|black)|(?:bg|text)-black|bg-white\/|bg-input$|(?:bg|text)-(?:neutral|zinc|stone)-)/;
/** Sugerencias en gris: styles.scss las aclara en oscuro (ver la prueba de abajo). */
const COVERED_PLACEHOLDER = /^placeholder:text-(?:neutral|zinc|stone)-\d+$/;

/**
 * Variables que en oscuro ya no valen lo mismo que en claro: las del bloque oscuro,
 * las que escribe ThemeService y las que solo apuntan a una de ellas.
 */
const darkVars = (() => {
  const css = ['styles.scss', 'styles/ui-volume.scss'].map((file) =>
    fs.readFileSync(path.join(SRC, file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, ''),
  ).join('\n');
  const names = new Set();
  // Bloque oscuro de styles.scss: solo declara variables, sin anidar.
  for (const [, body] of css.matchAll(/^\[data-theme="dark"\]:where\(:not\(\[data-ui-marketing\]\)\)\s*\{([^{}]*)\}/gm)) {
    for (const [, name] of body.matchAll(/(--[\w-]+)\s*:/g)) names.add(name);
  }
  const service = fs.readFileSync(path.join(APP, 'core/services/theme.service.ts'), 'utf8');
  for (const [, name] of service.matchAll(/'(--(?:vx|readable)-[\w-]+)'\s*:/g)) names.add(name);
  const aliases = [...css.matchAll(/(--[\w-]+)\s*:\s*var\((--[\w-]+)\)\s*;/g)];
  for (let size = -1; size !== names.size; ) {
    size = names.size;
    for (const [, name, target] of aliases) if (names.has(target)) names.add(name);
  }
  return names;
})();

/** Valor en oscuro de los tokens con color fijo en el bloque oscuro de styles.scss. */
const darkBlock = (() => {
  const css = fs.readFileSync(path.join(SRC, 'styles.scss'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const values = new Map();
  for (const [, body] of css.matchAll(/^\[data-theme="dark"\]:where\(:not\(\[data-ui-marketing\]\)\)\s*\{([^{}]*)\}/gm)) {
    for (const [, name, value] of body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) values.set(name, value.trim());
  }
  return values;
})();

const channelsOf = (hex) => [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16));

function darkHex(name) {
  const value = darkBlock.get(name);
  const target = value?.match(/^var\((--[\w-]+)\)$/)?.[1];
  if (target) return darkHex(target);
  return /^#[0-9a-f]{6}$/i.test(value ?? '') ? value : undefined;
}

function luminance(hex) {
  const [r, g, b] = channelsOf(hex).map((c) => {
    const v = c / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** Letra de un token que en oscuro no llega a 4,5 a 1 sobre la superficie. */
function tooDark(prop, value) {
  const name = value.match(/^var\(\s*(--[\w-]+)/)?.[1];
  const hex = prop === 'color' && name ? darkHex(name) : undefined;
  return !!hex && (luminance(hex) + 0.05) / (luminance(darkHex('--color-surface')) + 0.05) < 4.5;
}

/**
 * Quita cada `var(…)`, de adentro hacia afuera. Si la variable no sigue el tema
 * deja su respaldo, que es lo que se termina pintando.
 */
const withoutVars = (value, light) => {
  let before;
  do {
    before = value;
    value = value.replace(
      /var\(\s*(--[\w-]+)\s*(?:,((?:(?!var\()[^()]|\([^()]*\))*))?\)/g,
      (_, name, fallback = '') => {
        if (name === light) return ' white ';
        // Un velo casi transparente deja ver la superficie del tema.
        return darkVars.has(name) || FAINT.test(fallback) ? 'token' : ` ${fallback} `;
      },
    );
  } while (value !== before);
  return value;
};

/** `--color-input` es un tono de borde: como fondo queda casi blanco en oscuro. */
const fixesColor = (prop, value) =>
  tooDark(prop, value) ||
  LITERAL.test(withoutVars(value, prop === 'color' ? undefined : '--color-input'));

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
      .filter((rule) => fixesColor(...rule.split(/:(.*)/s).map((part) => part.trim())))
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
        fixesColor(node.prop, node.value)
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
    if (!/\.ts$/.test(name) || /\.spec\.ts$/.test(name) || MARKETING.test(name)) continue;
    const source = fs.readFileSync(file, 'utf8');
    // Páginas y editores también son componentes, aunque su archivo se llame distinto.
    if (!/\.template\.ts$/.test(name) && !/@Component\s*\(/.test(source)) continue;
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

/** Letra `--dark-*`, clara en oscuro, sobre un fondo claro fijo de su regla o de la que la contiene. */
function lightInkOnLightPaper(css) {
  const isLight = (value) => {
    const rest = withoutVars(value);
    return (
      /\bwhite\b/.test(rest) ||
      (rest.match(/#[0-9a-f]{6}\b|#[0-9a-f]{3}\b/gi) ?? []).some(
        (hex) => luminance(hex.length === 4 ? hex.replace(/[0-9a-f]/gi, '$&$&') : hex) > 0.5,
      ) ||
      [...rest.matchAll(/rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)(?:[\s,/]+([\d.]+))?\s*\)/g)].some(
        ([, r, g, b, alpha = '1']) => Math.min(+r, +g, +b) > 200 && +alpha > 0.4,
      )
    );
  };
  const problems = [];
  postcss.parse(withoutComments(css)).walkDecls('color', (ink) => {
    // `--dark-ink-tint` solo existe en Monocromo, que también oscurece esos fondos.
    if (!/var\(--dark-ink(?!-tint)/.test(ink.value)) return;
    for (let rule = ink.parent; rule?.type === 'rule'; rule = rule.parent) {
      const fill = rule.nodes.findLast((node) => node.type === 'decl' && /^background(-color)?$/.test(node.prop));
      if (!fill) continue;
      if (isLight(fill.value)) problems.push(`${ink.parent.selector} { background: ${fill.value}; color: ${ink.value} }`);
      return;
    }
  });
  return problems;
}

test('una letra que se aclara en oscuro no queda sobre un fondo claro fijo', () => {
  // «Ya pasó», en la agenda: se aclaró la letra y el rótulo siguió casi blanco.
  const past = (fill) => lightInkOnLightPaper(`.a { background: ${fill}; .b { color: var(--dark-ink-soft, #475569); } }`);
  assert.equal(past('rgba(241, 245, 249, 0.85)').length, 1);
  assert.equal(past('#fff').length, 1);
  assert.equal(past('var(--dark-paper-soft, rgba(241, 245, 249, 0.85))').length, 0);
  assert.equal(past('rgba(245, 158, 11, 0.1)').length, 0);

  assert.equal(lightInkOnLightPaper('.a { background: var(--color-orange-200, #fed7aa); color: var(--dark-ink-tint, #9a3412); }').length, 0);

  let inks = 0;
  const problems = walk(APP).flatMap((file) => {
    if (!/\.(scss|css|ts)$/.test(file) || /\.spec\.ts$/.test(file)) return [];
    const source = fs.readFileSync(file, 'utf8');
    const sheets = file.endsWith('.ts')
      ? [...source.matchAll(/styles:\s*(?:\[\s*)?`((?:\\[\s\S]|[^`\\])*)`/g)].map(([, css]) => css.replace(/\$\{[^}]*\}/g, 'token'))
      : [source];
    return sheets.filter((css) => css.includes('--dark-ink')).flatMap((css) => {
      inks++;
      return lightInkOnLightPaper(css).map((problem) => `${path.relative(APP, file)}: ${problem}`);
    });
  });
  assert.ok(inks > 20, `solo se revisaron ${inks} hojas`);
  assert.deepEqual(problems, []);
});

test('en oscuro, cada tono vale lo mismo que su gemelo rgb', () => {
  // `success-800` apuntaba a `success-200`: letra oscura sobre fondo oscuro.
  let count = 0;
  for (const [name, value] of darkBlock) {
    if (!/^--color-(neutral|info|success|warning|error)-\d+$/.test(name)) continue;
    count++;
    assert.match(value, /^#[0-9a-f]{6}$/i, name);
    assert.equal(channelsOf(value).join(', '), darkBlock.get(`${name}-rgb`), name);
  }
  assert.equal(count, 50);
});

test('el guardián reconoce una letra del tema que en oscuro no se lee', () => {
  const field = (color) => problemsInTemplate(`<input style="color: ${color}">`).length;
  assert.equal(field('var(--color-success-200)'), 1);
  assert.equal(field('var(--color-info-300, #93c5fd)'), 1);
  assert.equal(field('var(--color-success-800)'), 0);
  assert.equal(field('var(--color-text-secondary)'), 0);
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
    '<input class="bg-input">',
  ]) {
    assert.equal(problemsInTemplate(field).length, 1, field);
  }
  for (const fill of ['var(--no-existe, #fff)', 'var(--color-input, #fff)', 'var(--color-input)', 'var(--no-existe, var(--tampoco, #fff))']) {
    assert.equal(problemsInTemplate(`<input style="background: ${fill}">`).length, 1, fill);
    assert.equal(problemsInStyles(`.note { background: ${fill}; }`, fieldsOf('<input class="note">')).length, 1, fill);
  }
  const hint = '.note { &::placeholder { color: #333; } }';
  assert.equal(problemsInStyles(hint, fieldsOf('<input class="note">')).length, 1);
});

test('el guardián deja pasar los tokens y lo que no es un campo de texto', () => {
  assert.deepEqual(problemsInTemplate('<input class="bg-surface text-text-primary"><input type="color" class="bg-[#fff]">'), []);
  for (const fill of ['var(--color-surface, #fff)', 'var(--dark-paper, #fff)', 'var(--no-existe, var(--color-surface, #fff))', 'var(--dark-paper, var(--color-input, #fff))', 'var(--no-existe, rgba(245, 158, 11, 0.04))']) {
    assert.deepEqual(problemsInTemplate(`<input style="background: ${fill}">`), [], fill);
  }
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

/* ── Barrido de contraste ── */

/**
 * Parejas que bajan de lo exigido y no son un fallo. Cada una dice por qué.
 * `ink` y `fill` son un trozo de la regla de donde sale el color.
 */
const BRAND = 'muestra de los colores que la persona está eligiendo para su marca';
const NEVER = 'estados que no se dan a la vez';
const EXCEPTIONS = [
  { file: 'private/modules/organization/config/application/application.component.ts', ink: '.brand-preview__mark', why: BRAND },
  { file: 'private/modules/organization/stores/components/store-create-modal/store-create-modal.component.ts', fill: 'style →', why: BRAND },
  { file: 'private/modules/super-admin/organizations/components/organization-edit-modal.component.html', fill: 'style →', why: BRAND },
  { file: 'private/modules/super-admin/stores/components/store-edit-modal.component.html', fill: 'style →', why: BRAND },
  { file: 'private/modules/store/settings/general/components/app-settings-form/app-settings-form.component.html', ink: '.palette-preview__', why: BRAND },
  { file: 'private/modules/store/analytics/pages/overview/overview-summary/overview-summary.component.html', ink: '.text-red-600', why: `${NEVER}: letra y fondo salen del mismo porcentaje` },
  { file: 'private/modules/store/apps/page-builder/vex-design-chat-panel.component.ts', ink: 'color-text-secondary', why: `${NEVER}: «está preparando» solo sale en mensajes de Vex` },
  { file: 'private/modules/store/workflows/editor/components/vex-flow-chat-panel.component.ts', ink: 'color-text-secondary', why: `${NEVER}: «está trabajando» solo sale en mensajes de Vex` },
  { file: 'private/modules/store/planillas-rutas/pages/planilla-route-view-page/planilla-route-view-page.component.ts', ink: '.text-gray-500', why: `${NEVER}: una parada cerrada no es la siguiente` },
  { file: 'private/modules/store/settings/print-formats/components/print-properties-panel/styles-panel.component.ts', fill: '.bg-primary-600', icon: true, why: `${NEVER}: la alineación elegida lleva su propia letra` },
  { file: 'private/modules/store/orders/pages/order-details/order-details-page.component.html', ink: '.oi-deliver--done', icon: true, why: `${NEVER}: entregado siempre lleva aria-disabled, que quita ese fondo` },
  { file: 'private/modules/store/settings/templates/print/print-paper-preview.component.ts', ink: '.ruler-label', why: 'el «fondo» son las rayitas de 1 px de la regla, al lado del número' },
  { file: 'private/modules/store/workflows/editor/components/simulator-panel.component.ts', ink: '.text-text-secondary\\/10', why: 'marca de agua, oculta a lectores de pantalla' },
  { file: 'public/ecommerce/pages/loyalty/loyalty-card-face.component.ts', fill: 'style →', why: BRAND },
];

/** Una pareja falla por debajo de 4,5 a 1; un ícono, por debajo de 3 a 1. */
const unreadable = (pair) => pair.ratio < (pair.icon ? 3 : 4.5);

const describe = (pair) => {
  const [ink, fill] = contrast.origin(pair.styled);
  return `${pair.file}:${pair.line} ${pair.ratio.toFixed(2)} letra ${pair.ink} (${ink}) sobre ${pair.fill} (${fill})`;
};

const exceptionOf = (pair) => {
  const [ink, fill] = contrast.origin(pair.styled);
  return EXCEPTIONS.find((e) => e.file === pair.file && (!e.icon || pair.icon) && ink.includes(e.ink ?? '') && fill.includes(e.fill ?? ''));
};

const usedExceptions = new Set();
/** Además de la marca de ejemplo, una oscura: el tema la aclara y cambia lo que se lee encima. */
const DARK_BRAND = '#1E3A8A';
const RUNS = [{ hover: false }, { hover: true }, { hover: false, primary: DARK_BRAND }];
for (const preset of contrast.PRESETS) {
  test(`toda la letra de la app se lee en oscuro: ${preset}`, async () => {
    for (const run of RUNS) {
      const { pairs } = await contrast.audit({ preset, ...run });
      assert.ok(pairs.length > 35000, `solo se midieron ${pairs.length} parejas: el barrido dejó de encontrarlas`);
      const failed = pairs.filter(unreadable).filter((pair) => {
        const exception = exceptionOf(pair);
        if (exception) usedExceptions.add(exception);
        return !exception;
      });
      assert.deepEqual(failed.map(describe), []);
    }
  });
}

test('cada excepción del barrido sigue haciendo falta', () => {
  assert.deepEqual(EXCEPTIONS.filter((e) => !usedExceptions.has(e)).map((e) => e.file), []);
});

/** Parejas ilegibles de una plantilla suelta con el CSS real de la app. */
async function unreadableIn(template, { css, ...options } = {}) {
  const { pairs } = await contrast.audit({ ...options, extra: { template, css } });
  assert.ok(pairs.length, 'la muestra no midió nada');
  return pairs.filter(unreadable).length;
}

/** El CSS de la app sin las reglas que nombran `name`: como estaba antes de arreglarlo. */
async function cssWithout(name) {
  const { css } = await contrast.prepare();
  const root = postcss.parse(css);
  root.walkRules((rule) => { if (rule.selector.includes('data-theme') && rule.selector.includes(name)) rule.remove(); });
  return root.toString();
}

test('el barrido reconoce una letra `dark:` que el tema ya había invertido', async () => {
  // POS, estado de la factura electrónica: `amber-300` en oscuro es café.
  const pos = (ink) => `<div class="bg-amber-50"><p class="${ink}">Factura pendiente</p></div>`;
  assert.equal(await unreadableIn(pos('text-amber-700/90 dark:text-amber-300/90')), 1);
  assert.equal(await unreadableIn(pos('text-amber-700/90')), 0);
  // Panel sin módulos y «¡Nivel desbloqueado!».
  assert.equal(await unreadableIn('<div class="bg-surface"><p class="text-amber-900 dark:text-amber-200">Sin módulos</p></div>'), 1);
  assert.equal(await unreadableIn('<div class="bg-surface"><p class="text-amber-900">Sin módulos</p></div>'), 0);
});

test('el barrido reconoce letra clara sobre un relleno o un degradado de color', async () => {
  // Valoración de inventario: el blanco está en el recuadro y la cifra, en un hijo.
  const total = '<div class="bg-gradient-to-r from-green-500 to-green-600 text-white"><p>Valor total</p></div>';
  assert.equal(await unreadableIn(total), 0);
  assert.equal(await unreadableIn(total, { globalCss: await cssWithout('from-green-500') }), 1);
  // Mi suscripción: aviso de tienda suspendida.
  const banner = (stop) => `<div style="background: linear-gradient(135deg, ${stop('#f87171')}, ${stop('#7f1d1d')})"><div class="bg-red-400/25"><span class="text-red-50">Suspendida</span></div></div>`;
  const dimmed = (color) => `color-mix(in srgb, ${color} var(--dark-fill-share, 100%), #0f172a)`;
  assert.equal(await unreadableIn(banner(dimmed)), 0);
  assert.equal(await unreadableIn(banner((color) => color)), 1);
  assert.equal(await unreadableIn(banner(dimmed), { globalCss: await cssWithout('bg-red-400/25') }), 1);
});

test('el barrido reconoce un fondo claro fijo y una variable que no existe', async () => {
  const card = (fill) => unreadableIn('<div class="card-x"><p class="text-text-primary">Hola</p></div>', { css: `.card-x { background: ${fill}; }` });
  assert.equal(await card('#fff'), 1);
  assert.equal(await card('var(--no-existe, #fff)'), 1);
  assert.equal(await card('var(--color-surface)'), 0);
  assert.equal(await card('var(--dark-paper, #fff)'), 0);
});

/** La insignia neutral tal como la escribe BadgeComponent, sobre una tarjeta. */
const neutralBadge = () => {
  const source = fs.readFileSync(path.join(APP, 'shared/components/badge/badge.component.ts'), 'utf8');
  const classes = source.match(/neutral:\s*'(bg-[^']+)'/)?.[1];
  assert.ok(classes, 'no se encontró la insignia neutral');
  return classes;
};

/** Lo menos que se distingue el fondo de la insignia del de su tarjeta, y su letra. */
async function badgeOnCard(classes, options) {
  let measured;
  await contrast.audit({
    ...options,
    extra: { template: `<div class="bg-surface"><span class="${classes}">Inactivo</span></div>` },
    onPair: ({ ratio, styled }) => {
      const shape = Math.min(...styled.fills.flatMap((fill) => styled.parent.fills.map((card) => contrast.contrast(fill, card))));
      measured = { ink: ratio, shape };
    },
  });
  return measured;
}

/** La insignia no lleva borde: por debajo de esto queda como texto suelto. */
const BADGE_SHAPE = 1.5;

for (const preset of contrast.PRESETS) {
  test(`la insignia neutral se distingue de la tarjeta en oscuro: ${preset}`, async () => {
    for (const primary of ['#2ECC71', DARK_BRAND]) {
      const { ink, shape } = await badgeOnCard(neutralBadge(), { preset, primary });
      assert.ok(shape >= BADGE_SHAPE, `${primary}: insignia contra tarjeta ${shape.toFixed(2)}`);
      assert.ok(ink >= 4.5, `${primary}: letra ${ink.toFixed(2)}`);
    }
    // Sin el arreglo, la insignia se funde con la tarjeta.
    const before = await badgeOnCard(neutralBadge(), { preset, globalCss: await cssWithout('vx-neutral-chip') });
    assert.ok(before.shape < BADGE_SHAPE, `sin el arreglo: ${before.shape.toFixed(2)}`);
  });
}

test('las páginas comerciales reciben los mismos colores en claro y en oscuro', async () => {
  const inks = async (mode) => {
    const { pairs } = await contrast.audit({ mode, use: ['marketing'] });
    return pairs.filter(unreadable).map((p) => `${p.file}:${p.line} ${p.ink} ${p.fill}`).sort();
  };
  assert.deepEqual(await inks('dark'), await inks('light'));
});
