/**
 * QUI-1414: calcula, sin navegador, el contraste entre la letra y el fondo de TODAS
 * las plantillas de `src/app` con la cascada real: `styles.scss` (que carga
 * `ui-volume.scss`), Tailwind, la hoja de cada componente y los tonos que escribe
 * ThemeService en cada estilo.
 *
 * Uso: `node apps/frontend/scripts/dark-contrast.cjs [--csv] [--mode=light]`.
 * Lo que NO ve: fotos de fondo, el brillo de Aura y de Vidrio, `opacity`, y el fondo
 * que un componente recibe de quien lo contiene (se asume la superficie del tema).
 */
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');

const ROOT = path.join(__dirname, '..');
const SRC = path.join(ROOT, 'src');
const APP = path.join(SRC, 'app');
const load = createRequire(path.join(ROOT, 'package.json'));
const postcss = load('postcss');
const tailwind = load('tailwindcss');
const sass = load('sass');
const ts = load('typescript');
const selectorParser = createRequire(load.resolve('tailwindcss/package.json'))('postcss-selector-parser');

/* ── Colores ── */
const NAMED = {
  white: [255, 255, 255, 1], black: [0, 0, 0, 1], transparent: [0, 0, 0, 0], red: [255, 0, 0, 1],
  green: [0, 128, 0, 1], blue: [0, 0, 255, 1], gray: [128, 128, 128, 1], grey: [128, 128, 128, 1],
  orange: [255, 165, 0, 1], yellow: [255, 255, 0, 1],
};

/** Parte por `sep` solo fuera de paréntesis. */
function split(text, sep) {
  const out = [];
  let depth = 0;
  let from = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '(') depth++;
    else if (text[i] === ')') depth--;
    else if (!depth && (sep === ' ' ? /\s/.test(text[i]) : text[i] === sep)) {
      out.push(text.slice(from, i));
      from = i + 1;
    }
  }
  out.push(text.slice(from));
  return out.map((part) => part.trim()).filter(Boolean);
}

function number(text, percentOf = 1) {
  const calc = text.match(/^calc\((.*)\)$/s)?.[1];
  if (calc !== undefined) {
    if (!/^[\d.\s+*/()%-]+$/.test(calc)) return NaN;
    return Function(`return (${calc.replace(/([\d.]+)%/g, '($1/100)')})`)();
  }
  return text.endsWith('%') ? (parseFloat(text) / 100) * percentOf : parseFloat(text);
}

function parseColor(raw, current) {
  const value = raw.trim().toLowerCase();
  if (NAMED[value]) return NAMED[value];
  if (value === 'currentcolor') return current;
  const hex = value.match(/^#([0-9a-f]{3,8})$/)?.[1];
  if (hex) {
    const full = hex.length < 6 ? hex.replace(/./g, '$&$&') : hex;
    const at = (i) => parseInt(full.slice(i, i + 2), 16);
    return [at(0), at(2), at(4), full.length > 6 ? at(6) / 255 : 1];
  }
  const fn = value.match(/^([a-z-]+)\((.*)\)$/s);
  if (!fn) return undefined;
  if (/^rgba?$/.test(fn[1])) {
    const parts = split(fn[2].replace(/,/g, ' ').replace(/\//g, (m, at) => (fn[2].slice(0, at).includes('calc(') ? m : ' ')), ' ');
    if (parts.length < 3) return undefined;
    const color = [...parts.slice(0, 3).map((p) => number(p, 255)), parts[3] ? Math.min(1, number(parts[3])) : 1];
    return color.some(Number.isNaN) ? undefined : color;
  }
  if (/^hsla?$/.test(fn[1])) {
    const [h, s, l, a = '1'] = split(fn[2].replace(/[,/]/g, ' '), ' ');
    const [sat, light] = [number(s), number(l)];
    const f = (n) => {
      const k = (n + parseFloat(h) / 30) % 12;
      return 255 * (light - sat * Math.min(light, 1 - light) * Math.max(-1, Math.min(k - 3, 9 - k, 1)));
    };
    return [f(0), f(8), f(4), number(a)];
  }
  if (fn[1] === 'color-mix') {
    // Los `in oklab` (dos bordes) se aproximan en sRGB.
    const [, one, two] = split(fn[2], ',');
    if (!two) return undefined;
    const side = (text) => {
      const parts = split(text, ' ');
      const percent = parts.find((p) => /^[\d.]+%$/.test(p));
      return [parseColor(parts.filter((p) => p !== percent).join(' '), current), percent && parseFloat(percent) / 100];
    };
    const [[a, wa], [b, wb]] = [side(one), side(two)];
    if (!a || !b) return undefined;
    let pa = wa ?? (wb === undefined ? 0.5 : 1 - wb);
    let pb = wb ?? 1 - pa;
    const total = pa + pb;
    pa /= total;
    pb /= total;
    const alpha = a[3] * pa + b[3] * pb;
    if (!alpha) return NAMED.transparent;
    return [0, 1, 2].map((i) => (a[i] * a[3] * pa + b[i] * b[3] * pb) / alpha).concat(alpha * Math.min(1, total));
  }
  return undefined;
}

const over = (top, base) => [0, 1, 2].map((i) => top[i] * top[3] + base[i] * (1 - top[3])).concat(1);
const luminance = (color) => {
  const [r, g, b] = color.slice(0, 3).map((c) => {
    const v = c / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a, b) => {
  const [x, y] = [luminance(a), luminance(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
};
const toHex = (c) => '#' + c.slice(0, 3).map((v) => Math.round(v).toString(16).padStart(2, '0')).join('');

/* ── Hojas ── */
/** Fuera de un navegador solo cuentan pantalla y ancho. */
function mediaMatches(params, width) {
  return params.split(',').some((query) => {
    if (/\bprint\b/.test(query)) return /not\s+print/.test(query);
    if (/prefers-|forced-colors|display-mode|orientation|-height|aspect/.test(query)) return false;
    const px = (m) => parseFloat(m[1]) * (m[2] === 'px' ? 1 : 16);
    const min = query.match(/min-width:\s*([\d.]+)(px|r?em)/);
    const max = query.match(/max-width:\s*([\d.]+)(px|r?em)/);
    return (!min || width >= px(min)) && (!max || width <= px(max));
  });
}

/** Estados que se dan por ciertos según lo que se revise (`hover`) o que no aplican. */
const FALSE_STATES = new Set(['active', 'disabled', 'checked', 'target', 'visited', 'read-only', 'invalid', 'indeterminate', 'empty', 'autofill', '-webkit-autofill', 'placeholder-shown', 'fullscreen', 'popover-open', 'open']);
const TRUE_STATES = new Set(['enabled', 'link', 'any-link', 'read-write', 'valid', 'defined']);

function compileSelector(node) {
  const compounds = [[]];
  const links = [];
  for (const part of node.nodes) {
    if (part.type === 'comment') continue;
    if (part.type === 'combinator') {
      const value = part.value.trim() || ' ';
      if (!compounds.at(-1).length) {
        if (compounds.length > 1) { links[links.length - 1] = value; }
        else { compounds[0].push({ kind: 'scope' }); links.push(value); compounds.push([]); }
      } else {
        links.push(value);
        compounds.push([]);
      }
      continue;
    }
    if (part.type === 'nesting') { compounds.at(-1).push({ kind: 'scope' }); continue; }
    if (part.type === 'universal') { compounds.at(-1).push({ kind: 'any' }); continue; }
    if (part.type === 'tag') compounds.at(-1).push({ kind: 'tag', name: part.value.toLowerCase() });
    else if (part.type === 'class') compounds.at(-1).push({ kind: 'class', name: part.value });
    else if (part.type === 'id') compounds.at(-1).push({ kind: 'id', name: part.value });
    else if (part.type === 'attribute') {
      compounds.at(-1).push({ kind: 'attr', name: part.attribute, op: part.operator, value: part.value });
    } else if (part.type === 'pseudo') {
      const name = part.value.replace(/^::?/, '').toLowerCase();
      if (part.value.startsWith('::') || /^(before|after|first-line|first-letter)$/.test(name)) return null;
      const args = part.nodes?.length && /^(is|where|not|has|matches|-webkit-any)$/.test(name)
        ? part.nodes.map(compileSelector).filter(Boolean)
        : undefined;
      compounds.at(-1).push({ kind: 'pseudo', name, args, raw: part.nodes?.map(String).join(',') });
    }
  }
  while (compounds.length > 1 && !compounds.at(-1).length) { compounds.pop(); links.pop(); }
  return { compounds, links };
}

function specificity({ compounds }) {
  const sum = [0, 0, 0];
  const add = (s) => s.forEach((v, i) => (sum[i] += v));
  for (const compound of compounds) {
    for (const part of compound) {
      if (part.kind === 'id') sum[0]++;
      else if (part.kind === 'class' || part.kind === 'attr') sum[1]++;
      else if (part.kind === 'tag') sum[2]++;
      else if (part.kind === 'pseudo' && part.name !== 'where') {
        if (part.args) add(part.args.map(specificity).sort((a, b) => b[0] - a[0] || b[1] - a[1] || b[2] - a[2])[0] ?? [0, 0, 0]);
        else sum[1]++;
      }
    }
  }
  return sum;
}

const attribute = (el, name) => (name === 'class' ? [...el.classes].join(' ') : el.attrs.get(name));

function matchPart(el, part, state) {
  switch (part.kind) {
    case 'any': return true;
    case 'scope': return el === state.scope;
    case 'tag': return el.tag === part.name;
    case 'class': return el.classes.has(part.name);
    case 'id': return el.attrs.get('id') === part.name;
    case 'attr': {
      const value = attribute(el, part.name);
      if (value === undefined) return false;
      if (!part.op) return true;
      const want = part.value ?? '';
      if (part.op === '=') return value === want;
      if (part.op === '~=') return value.split(/\s+/).includes(want);
      if (part.op === '*=') return value.includes(want);
      if (part.op === '^=') return value.startsWith(want);
      if (part.op === '$=') return value.endsWith(want);
      return value === want || value.startsWith(`${want}-`);
    }
    default:
  }
  const { name, args } = part;
  if (args) {
    if (name === 'not') return !args.some((s) => matches(el, s, state));
    if (name === 'has') return args.some((s) => (el.node?.descendants?.() ?? []).some((d) => matches(d, s, { ...state, scope: el })));
    return args.some((s) => matches(el, s, state));
  }
  if (name === 'root') return el.tag === 'html';
  if (name === 'host') return !!el.host;
  if (name === 'hover' || name === 'focus' || name === 'focus-within' || name === 'focus-visible') {
    return state.hover && (name === 'hover' || el.field === true);
  }
  if (FALSE_STATES.has(name)) return name === 'disabled' && el.attrs.has('disabled');
  if (TRUE_STATES.has(name)) return true;
  if (name === 'first-child') return el.index === 0;
  if (name === 'last-child') return !!el.last;
  if (name === 'only-child') return el.index === 0 && !!el.last;
  if (/^nth-/.test(name)) return false;
  return false;
}

function matches(el, selector, state, at = selector.compounds.length - 1) {
  if (!selector.compounds[at].every((part) => matchPart(el, part, state))) return false;
  if (!at) return true;
  const link = selector.links[at - 1];
  if (link === '>') return !!el.parent && matches(el.parent, selector, state, at - 1);
  if (link === '+') return !!el.before?.length && matches(el.before.at(-1), selector, state, at - 1);
  if (link === '~') return (el.before ?? []).some((b) => matches(b, selector, state, at - 1));
  for (let up = el.parent; up; up = up.parent) if (matches(up, selector, state, at - 1)) return true;
  return false;
}

const RELEVANT = /^(color|background|background-color|background-image|-webkit-text-fill-color|-webkit-background-clip|background-clip|--.+)$/;

/** Reglas de una hoja ya compilada, indexadas por la clase o etiqueta de su último elemento. */
class Sheet {
  constructor(css, { scoped = false, width = 1280, order = 0 } = {}) {
    this.index = new Map();
    this.parents = new Set();
    let at = order;
    postcss.parse(css).walkRules((rule) => {
      for (let up = rule.parent; up; up = up.parent) {
        if (up.type !== 'atrule') continue;
        if (/keyframes$/.test(up.name)) return;
        if (up.name === 'media' && !mediaMatches(up.params, width)) return;
      }
      const decls = [];
      rule.each((node) => {
        if (node.type === 'decl' && RELEVANT.test(node.prop)) decls.push({ prop: node.prop, value: node.value, important: !!node.important });
      });
      if (!decls.length) return;
      const text = scoped
        ? rule.selector.replace(/:host-context\(((?:[^()]|\([^()]*\))*)\)/g, '$1 :host').replace(/:host\s+:host/g, ':host')
          .replace(/:host\(((?:[^()]|\([^()]*\))*)\)/g, ':host$1').replace(/::ng-deep|>>>|\/deep\//g, ' ')
        : rule.selector;
      let ast;
      try { ast = selectorParser().astSync(text); } catch { return; }
      for (const node of ast.nodes) {
        const selector = compileSelector(node);
        if (!selector || !selector.compounds.at(-1).length) continue;
        const weight = specificity(selector);
        // Angular agrega un atributo a cada elemento del selector.
        if (scoped) weight[1] += selector.compounds.length;
        const entry = { selector, decls, weight: weight[0] * 1e6 + weight[1] * 1e3 + weight[2], order: at++, text: String(node).trim() };
        for (const compound of selector.compounds.slice(0, -1)) this.collect(compound);
        for (const part of selector.compounds.at(-1)) if (part.args) part.args.forEach((s) => s.compounds.slice(0, -1).forEach((c) => this.collect(c)));
        for (const key of this.keys(selector)) {
          if (!this.index.has(key)) this.index.set(key, []);
          this.index.get(key).push(entry);
        }
      }
    });
    this.next = at;
  }

  collect(compound) {
    for (const part of compound) {
      if (part.kind === 'class') this.parents.add(part.name);
      if (part.kind === 'attr' && part.name === 'class' && part.value) this.parents.add(`*${part.value}`);
      part.args?.forEach((s) => s.compounds.forEach((c) => this.collect(c)));
    }
  }

  keys(selector) {
    const last = selector.compounds.at(-1);
    const cls = last.find((p) => p.kind === 'class');
    if (cls) return [`.${cls.name}`];
    const tag = last.find((p) => p.kind === 'tag');
    if (tag) return [tag.name];
    const any = last.find((p) => p.kind === 'pseudo' && p.args && p.name !== 'not' && p.name !== 'has');
    if (any) return [...new Set(any.args.flatMap((s) => this.keys(s)))];
    const token = last.find((p) => p.kind === 'attr' && p.name === 'class' && p.op === '~=');
    return token ? [`.${token.value}`] : ['*'];
  }

  match(el, state, out = []) {
    const seen = new Set();
    for (const key of ['*', el.tag, ...[...el.classes].map((c) => `.${c}`)]) {
      for (const entry of this.index.get(key) ?? []) {
        if (!seen.has(entry) && matches(el, entry.selector, state)) { seen.add(entry); out.push(entry); }
      }
    }
    return out;
  }
}

/* ── Cascada de un elemento ── */
class Styled {
  constructor(el, parent, entries, inline) {
    this.el = el;
    this.parent = parent;
    const won = new Map();
    const put = (d, weight, order, from) => {
      const rank = [d.important ? 1 : 0, weight, order];
      const props = d.prop === 'background' ? ['background-color', 'background-image'] : [d.prop];
      for (const prop of props) {
        const old = won.get(prop);
        if (!old || rank[0] - old.rank[0] || rank[1] - old.rank[1] || rank[2] - old.rank[2]) {
          const wins = !old || rank[0] > old.rank[0] || (rank[0] === old.rank[0] && (rank[1] > old.rank[1] || (rank[1] === old.rank[1] && rank[2] > old.rank[2])));
          if (wins) won.set(prop, { value: d.value, rank, from });
        } else won.set(prop, { value: d.value, rank, from });
      }
    };
    for (const entry of entries) entry.decls.forEach((d, i) => put(d, entry.weight, entry.order + i / 100, entry.text));
    inline.forEach((d, i) => put(d, 1e12, i, 'style'));
    this.won = won;
    this.vars = new Map();
  }

  variable(name) {
    if (this.vars.has(name)) return this.vars.get(name);
    this.vars.set(name, undefined); // un ciclo no vale nada
    const own = this.won.get(name);
    const value = own && own.value.trim() !== 'inherit' ? this.substitute(own.value) : this.parent?.variable(name);
    this.vars.set(name, value === 'initial' ? undefined : value);
    return this.vars.get(name);
  }

  substitute(text) {
    let out = text;
    for (let at = out.lastIndexOf('var('); at >= 0; at = out.lastIndexOf('var(')) {
      let depth = 0;
      let end = at + 3;
      for (; end < out.length; end++) {
        if (out[end] === '(') depth++;
        else if (out[end] === ')' && !--depth) break;
      }
      const inside = out.slice(at + 4, end);
      const comma = inside.indexOf(',');
      const name = (comma < 0 ? inside : inside.slice(0, comma)).trim();
      const value = this.variable(name) ?? (comma < 0 ? undefined : inside.slice(comma + 1).trim());
      if (value === undefined) return undefined;
      out = out.slice(0, at) + value + out.slice(end + 1);
    }
    return out;
  }

  get ink() {
    if (this.inkValue) return this.inkValue;
    const inherited = this.parent?.ink ?? [0, 0, 0, 1];
    const read = (prop) => {
      const own = this.won.get(prop);
      const text = own && this.substitute(own.value)?.trim();
      return !text || /^(inherit|unset|currentcolor|revert(-layer)?)$/i.test(text) ? undefined : parseColor(text, inherited);
    };
    this.inkValue = read('-webkit-text-fill-color') ?? read('color') ?? inherited;
    return this.inkValue;
  }

  /** Fondos posibles bajo la letra: uno, o uno por parada del degradado. */
  get fills() {
    if (this.fillValues) return this.fillValues;
    let under = this.parent ? this.parent.fills : [[255, 255, 255, 1]];
    const zones = this.parent?.zones;
    if (zones) under = STRIP.some((c) => this.el.classes.has(c)) ? zones.strip : zones.rest;
    this.photo = !!this.parent?.photo;
    const layer = (prop) => {
      const own = this.won.get(prop);
      return own && this.substitute(own.value)?.trim();
    };
    const plain = layer('background-color');
    let color;
    if (plain) {
      color = parseColor(plain, this.ink)
        ?? split(plain.replace(/(url|(repeating-)?(linear|radial|conic)-gradient)\((?:[^()]|\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\))*\)/g, ' '), ' ')
          .map((part) => parseColor(part, this.ink)).find(Boolean);
    }
    if (color) {
      if (color[3] >= 0.99) this.photo = false;
      under = under.map((base) => over(color, base));
    }
    const image = layer('background-image');
    if (image && /url\(/.test(image)) this.photo = true;
    if (image && /gradient\(/.test(image) && !this.el.decor?.(this)) {
      if (this.won.get('background-clip')?.value === 'text' || this.won.get('-webkit-background-clip')?.value === 'text') {
        this.clip = stopsOf(image, this.ink);
      } else {
        const stops = stopsOf(image, this.ink);
        if (ZONED.some((c) => this.el.classes.has(c))) {
          // Tarjeta de mesa: la franja del número es la capa de abajo; los datos, la de arriba.
          const [data, strip] = split(image, ',').filter((l) => /gradient\(/.test(l)).map((l) => stopsOf(l, this.ink));
          const rest = data.filter((s) => s[3] >= 0.99);
          if (strip?.length && rest.length) this.zones = { strip, rest };
        }
        if (stops.length && stops.every((s) => s[3] >= 0.99)) this.photo = false;
        if (stops.length) under = under.flatMap((base) => stops.map((stop) => over(stop, base)));
      }
    }
    const unique = new Map(under.map((fill) => [toHex(fill), fill]));
    this.fillValues = [...unique.values()];
    return this.fillValues;
  }
}

/** Tarjetas con una franja de color a la izquierda y los datos sobre otro fondo. */
const ZONED = ['table-cell', 'tile'];
const STRIP = ['cell-strip', 'strip'];

function stopsOf(image, ink) {
  const stops = [];
  for (const layer of split(image, ',')) {
    const inside = layer.match(/^(?:repeating-)?(?:linear|radial|conic)-gradient\((.*)\)$/s)?.[1];
    if (!inside) continue;
    for (const stop of split(inside, ',')) {
      const color = split(stop, ' ').map((part) => parseColor(part, ink)).find(Boolean);
      if (color) stops.push(color);
    }
  }
  return stops;
}

/* ── TypeScript: componentes y textos de clases ── */
const sources = new Map();
function sourceOf(file) {
  if (!sources.has(file)) {
    const text = fs.readFileSync(file, 'utf8');
    sources.set(file, ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true));
  }
  return sources.get(file);
}

const literalText = (node) => {
  if (!node) return undefined;
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isTemplateExpression(node)) return node.head.text + node.templateSpans.map((s) => ` ${s.literal.text}`).join('');
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const [a, b] = [literalText(node.left), literalText(node.right)];
    return a === undefined || b === undefined ? undefined : a + b;
  }
  return undefined;
};

function resolveImport(file, spec) {
  if (!spec.startsWith('.')) return undefined;
  const base = path.resolve(path.dirname(file), spec);
  return [`${base}.ts`, path.join(base, 'index.ts'), base].find((f) => f.endsWith('.ts') && fs.existsSync(f));
}

/** Declaraciones con nombre de un archivo: métodos, propiedades, constantes y claves. */
const declared = new Map();
function declarationsOf(file) {
  if (declared.has(file)) return declared.get(file);
  const names = new Map();
  const imports = new Map();
  declared.set(file, { names, imports });
  const add = (name, node) => { if (!names.has(name)) names.set(name, []); names.get(name).push(node); };
  const visit = (node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && node.importClause?.namedBindings && ts.isNamedImports(node.importClause.namedBindings)) {
      const target = resolveImport(file, node.moduleSpecifier.text);
      if (target) for (const el of node.importClause.namedBindings.elements) imports.set(el.name.text, [target, (el.propertyName ?? el.name).text]);
      return;
    }
    if ((ts.isMethodDeclaration(node) || ts.isPropertyDeclaration(node) || ts.isVariableDeclaration(node) || ts.isFunctionDeclaration(node) || ts.isGetAccessor(node) || ts.isPropertyAssignment(node)) && node.name && (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name))) {
      add(node.name.text, node);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceOf(file));
  return declared.get(file);
}

/** Rótulo del `case`, de la clave o del `if (x === 'a')` que rodea un texto: une letra y fondo del mismo estado. */
function labelOf(node, top) {
  for (let at = node, up = node.parent; up && at !== top; at = up, up = up.parent) {
    if (ts.isCaseClause(up)) {
      const first = literalText(up.expression);
      return first;
    }
    if (ts.isDefaultClause(up)) return undefined;
    if (ts.isPropertyAssignment(up) && up.initializer === at && (ts.isIdentifier(up.name) || ts.isStringLiteral(up.name))) return up.name.text;
    if (ts.isIfStatement(up) && up.thenStatement === at && ts.isBinaryExpression(up.expression) && /^={2,3}$/.test(up.expression.operatorToken.getText())) {
      return literalText(up.expression.right);
    }
  }
  return undefined;
}

/** Textos que puede devolver `name` en este archivo, siguiendo constantes propias e importadas. */
function stringsOfName(file, name, depth = 0, seen = new Set()) {
  const key = `${file}#${name}`;
  if (seen.has(key) || depth > 3) return [];
  seen.add(key);
  const { names, imports } = declarationsOf(file);
  if (!names.has(name)) {
    const target = imports.get(name);
    return target ? stringsOfName(target[0], target[1], depth + 1, seen) : [];
  }
  const out = [];
  // El color pasa por una mezcla que lo apaga en oscuro (aquí o en la función que llama).
  const calls = (node) => [...node.getText().matchAll(/this\.(\w+)\(/g)].flatMap((m) => names.get(m[1]) ?? []);
  const dims = names.get(name).some((node) => [node, ...calls(node)].some((n) => n.getText().includes('var(--dark-fill-share')));
  for (const node of names.get(name)) {
    const top = node;
    const visit = (at) => {
      if (ts.isConditionalExpression(at.parent ?? {}) && at.parent.condition === at) return;
      if (at.type === undefined || !ts.isTypeNode(at)) {
        const own = ts.isTemplateExpression(at) && !at.head.text && at.templateSpans.length === 1 && at.templateSpans[0].expression;
        const called = own && (ts.isCallExpression(own) ? own.expression : own);
        if (called && ts.isPropertyAccessExpression(called) && called.expression.kind === ts.SyntaxKind.ThisKeyword) {
          // `${this.color(x)}26`: el color de otra función con transparencia pegada.
          const inner = stringsOfName(file, called.name.text, depth + 1, new Set(seen));
          if (inner.length) { out.push(...inner.map((s) => ({ ...s, text: s.text + at.templateSpans[0].literal.text, object: undefined }))); return; }
        }
        if (ts.isArrayLiteralExpression(at) && ts.isPropertyAccessExpression(at.parent) && at.parent.name.text === 'join') {
          // `[...base, 'a', 'b'].join(' ')`: una sola lista de clases.
          const parts = at.elements.filter(ts.isStringLiteralLike);
          if (parts.length) out.push({ text: parts.map((p) => p.text).join(' '), label: labelOf(at, top) });
          for (const el of at.elements) if (!ts.isStringLiteralLike(el)) visit(el);
          return;
        }
        const text = literalText(at);
        if (text !== undefined) {
          const skip = ts.isCaseClause(at.parent) || (ts.isBinaryExpression(at.parent) && /^[!=]==?$/.test(at.parent.operatorToken.getText())) || (ts.isPropertyAssignment(at.parent) && at.parent.name === at);
          if (!skip) out.push({ text, label: labelOf(at, top), object: ts.isPropertyAssignment(node) ? `${file}:${node.parent.pos}` : undefined });
        } else if (ts.isIdentifier(at) && at !== node.name && !(ts.isPropertyAssignment(at.parent) && at.parent.name === at) && !(ts.isParameter(at.parent)) && /^[A-Z_]{3,}|Class|Color|Tone|Badge|Style|_color$|[Gg]radient|Background|Palette/.test(at.text) && !ts.isTypeReferenceNode(at.parent)) {
          out.push(...stringsOfName(file, at.text, depth + 1, seen).map((s) => ({ ...s, object: undefined })));
        }
      }
      ts.forEachChild(at, visit);
    };
    if (node.initializer) visit(node.initializer);
    if (node.body) visit(node.body);
  }
  if (dims) {
    for (const s of out) if (/^(#[0-9a-f]{3,8}|var\(--[^()]+\))$/i.test(s.text)) s.text = `color-mix(in srgb, ${s.text} var(--dark-fill-share, 100%), #0f172a)`;
  }
  return out;
}

function componentsIn(file) {
  const out = [];
  const source = sourceOf(file);
  const base = path.dirname(file);
  const visit = (node) => {
    if (ts.isDecorator(node) && ts.isCallExpression(node.expression) && node.expression.expression.getText() === 'Component') {
      const meta = node.expression.arguments[0];
      if (meta && ts.isObjectLiteralExpression(meta)) {
        const prop = (name) => meta.properties.find((p) => ts.isPropertyAssignment(p) && p.name.getText() === name)?.initializer;
        const texts = (init) => (!init ? [] : ts.isArrayLiteralExpression(init) ? init.elements.map(literalText) : [literalText(init)]).filter((t) => t !== undefined);
        const url = literalText(prop('templateUrl'));
        const inlineNode = prop('template');
        let template = literalText(inlineNode);
        let templateFile = file;
        let line = 0;
        if (url) {
          templateFile = path.join(base, url);
          template = fs.existsSync(templateFile) ? fs.readFileSync(templateFile, 'utf8') : '';
        } else if (template !== undefined) line = source.getLineAndCharacterOfPosition(inlineNode.getStart()).line;
        else if (inlineNode && ts.isIdentifier(inlineNode)) {
          const target = declarationsOf(file).imports.get(inlineNode.text);
          const from = target?.[0] ?? file;
          const node2 = declarationsOf(from).names.get(target?.[1] ?? inlineNode.text)?.[0];
          template = literalText(node2?.initializer);
          templateFile = from;
          if (template !== undefined) line = sourceOf(from).getLineAndCharacterOfPosition(node2.initializer.getStart()).line;
        }
        const styles = [
          ...[...texts(prop('styleUrls')), ...texts(prop('styleUrl'))].map((ref) => path.join(base, ref)).filter((f) => fs.existsSync(f)).map((f) => ({ file: f })),
          ...texts(prop('styles')).map((css) => ({ css, file })),
        ];
        const host = prop('host');
        const hostAttrs = host && ts.isObjectLiteralExpression(host)
          ? host.properties.filter((p) => ts.isPropertyAssignment(p)).map((p) => [p.name.text ?? p.name.getText(), literalText(p.initializer) ?? ''])
          : [];
        if (template !== undefined) {
          out.push({ file, templateFile, template, line, styles, selector: literalText(prop('selector')) ?? 'ng-component', host: hostAttrs });
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return out;
}

/** Archivos que la app carga de verdad, desde `main.ts`. */
function reachable(skipDynamicOf = new Set()) {
  const seen = new Set();
  const queue = [path.join(SRC, 'main.ts')];
  while (queue.length) {
    const file = queue.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    const text = fs.readFileSync(file, 'utf8');
    const clean = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    const specs = [...clean.matchAll(/(?:\bfrom\s*|\bimport\s+)['"]([^'"]+)['"]/g)].map((m) => m[1]);
    if (!skipDynamicOf.has(path.relative(APP, file).replaceAll('\\', '/'))) {
      specs.push(...[...clean.matchAll(/\bimport\(\s*['"]([^'"]+)['"]/g)].map((m) => m[1]));
    }
    for (const spec of specs) {
      const target = resolveImport(file, spec);
      if (target) queue.push(target);
    }
  }
  return seen;
}

/* ── Expresiones de plantilla: clases posibles y condiciones que las atan ── */
const strip = (text) => text.replace(/\s+/g, ' ').trim();

/** Agrega lo que implica `node` cierto o falso. `false` si contradice lo ya sabido. */
function assume(facts, node, truth, src) {
  const kind = node.constructor.name;
  if (kind === 'ASTWithSource') return assume(facts, node.ast, truth, src);
  if (kind === 'ParenthesizedExpression') return assume(facts, node.expression, truth, src);
  if (kind === 'PrefixNot') return assume(facts, node.expression, !truth, src);
  if (kind === 'Binary') {
    if ((node.operation === '&&' && truth) || (node.operation === '||' && !truth)) {
      const left = assume(facts, node.left, truth, src);
      return left && assume(left, node.right, truth, src);
    }
    if (/^[!=]==?$/.test(node.operation) && node.right.constructor.name.startsWith('Literal')) {
      const key = `=${strip(src(node.left))}`;
      const value = String(node.right.value);
      const equal = node.operation.startsWith('=') === truth;
      const known = facts.get(key);
      if (equal) {
        if (known !== undefined && known !== value) return false;
        if (facts.get(`${key}!${value}`)) return false;
        return new Map(facts).set(key, value);
      }
      if (known === value) return false;
      return new Map(facts).set(`${key}!${value}`, true);
    }
  }
  let key = strip(src(node));
  // `a !== b` es lo contrario de `a === b`, y `a < b` de `a >= b`.
  const opposite = kind === 'Binary' && { '!==': '===', '!=': '==', '<': '>=', '<=': '>' }[node.operation];
  if (opposite) {
    key = strip(`${src(node.left)} ${opposite} ${src(node.right)}`);
    truth = !truth;
  } else if (kind === 'Binary') key = strip(`${src(node.left)} ${node.operation} ${src(node.right)}`);
  if (facts.has(key)) return facts.get(key) === truth ? facts : false;
  return new Map(facts).set(key, truth);
}

function fix(facts, key, value) {
  if (value === undefined) return facts;
  if (facts.has(key)) return facts.get(key) === value ? facts : false;
  return new Map(facts).set(key, value);
}

/** Como `fix`, para lo que devuelve una función por estado. Lo que no tiene rótulo es
    «cualquier otro»: vale con todo estado que esa función no nombre. */
function fixLabel(facts, key, label, labels) {
  const known = facts.get(key);
  const others = `${key}!otros`;
  if (label !== undefined) return facts.get(others)?.includes(label) ? false : fix(facts, key, label);
  if (known !== undefined) return labels.includes(known) ? false : facts;
  return new Map(facts).set(others, [...(facts.get(others) ?? []), ...labels]);
}

/** [{ text, facts }] que puede valer una expresión. */
function values(node, facts, ctx) {
  if (!node) return [];
  const kind = node.constructor.name;
  if (kind === 'ASTWithSource') return values(node.ast, facts, ctx);
  if (kind === 'ParenthesizedExpression') return values(node.expression, facts, ctx);
  if (kind === 'LiteralPrimitive') return [{ text: node.value == null ? '' : String(node.value), facts }];
  if (kind === 'Conditional') {
    const yes = assume(facts, node.condition, true, ctx.src);
    const no = assume(facts, node.condition, false, ctx.src);
    return [...(yes ? values(node.trueExp, yes, ctx) : []), ...(no ? values(node.falseExp, no, ctx) : [])];
  }
  if (kind === 'Binary') {
    if (node.operation === '+') return join([node.left, node.right], facts, ctx, '');
    if (node.operation === '||' || node.operation === '??') return [...values(node.left, facts, ctx), ...values(node.right, facts, ctx)];
    if (node.operation === '&&') return values(node.right, facts, ctx);
    return [];
  }
  if (kind === 'Interpolation' || kind === 'TemplateLiteral') {
    const strings = node.strings ?? node.elements.map((e) => e.text);
    let out = [{ text: strings[0] ?? '', facts }];
    (node.expressions ?? []).forEach((expression, i) => {
      out = out.flatMap((head) => {
        const options = values(expression, head.facts, ctx);
        return (options.length ? options : [{ text: '', facts: head.facts }]).map((o) => ({ text: head.text + o.text + (strings[i + 1] ?? ''), facts: o.facts }));
      }).slice(0, 48);
    });
    return out;
  }
  if (kind === 'LiteralArray') return join(node.expressions, facts, ctx, ' ');
  if (kind === 'NonNullAssert' || kind === 'TypeofExpression') return values(node.expression, facts, ctx);
  if (kind === 'BindingPipe') return values(node.exp, facts, ctx);
  // Método, señal, mapa o propiedad del componente.
  let target = node;
  let args = '';
  if (/Call$/.test(kind)) { target = node.receiver; args = node.args.map(ctx.src).join(','); }
  let key;
  if (/KeyedRead$/.test(target.constructor.name)) { args = ctx.src(target.key); target = target.receiver; }
  if (!target.name) return [];
  const self = /ImplicitReceiver|ThisReceiver/.test(target.receiver?.constructor.name ?? '');
  const alias = self && ctx.lets?.get(target.name);
  if (alias && !args) return values(alias, facts, ctx);
  const found = stringsOfName(ctx.file, target.name);
  key = self ? args : ctx.src(target.receiver).replace(/[?!]$/, '');
  const labels = [...new Set(found.map((f) => f.label).filter((l) => l !== undefined))].sort();
  // Sin argumento, dos funciones hablan del mismo estado si nombran los mismos.
  const about = key ? `=${strip(key)}` : `=()${labels}`;
  return found.flatMap(({ text, label, object }) => {
    const bound = self ? (labels.length ? fixLabel(facts, about, label, labels) : facts) : fix(facts, `@${strip(key)}`, object);
    return bound ? [{ text, facts: bound }] : [];
  });
}

function join(nodes, facts, ctx, glue) {
  let out = [{ text: '', facts }];
  for (const node of nodes) {
    out = out.flatMap((head) => {
      const options = values(node, head.facts, ctx);
      return (options.length ? options : [{ text: '', facts: head.facts }]).map((o) => ({ text: `${head.text}${glue}${o.text}`, facts: o.facts }));
    }).slice(0, 48);
  }
  return out;
}

/* ── Recorrido de una plantilla ── */
const VARIANTS = 64;
const ENVS = 40;
const COLOR_STYLE = /^(color|background|background-color|backgroundColor|background-image|backgroundImage|--.+)$/;
const cssName = (name) => (name.startsWith('--') ? name : name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`));

/** Variantes de un elemento: clases fijas y las que dependen de una condición. */
function variantsOf(node, facts, ctx) {
  const classes = [];
  const inline = [];
  const attrs = new Map();
  for (const attr of node.attributes ?? []) {
    attrs.set(attr.name, attr.value);
    if (attr.name === 'class') classes.push(...attr.value.split(/\s+/));
    if (attr.name === 'style') inline.push(...declarations(attr.value));
    if (attr.name === 'color' && node.name === 'app-icon' && attr.value !== 'currentColor') inline.push({ prop: 'color', value: attr.value });
  }
  let out = [{ facts, classes, inline }];
  const branch = (options, apply) => {
    if (!options.length) return;
    const next = out.flatMap((head) => options(head.facts).map((o) => apply(head, o)));
    if (!next.length) return;
    // Demasiadas combinaciones: se queda con un cambio a la vez.
    out = next.length > VARIANTS ? next.filter((_, i) => i % Math.ceil(next.length / VARIANTS) === 0).concat(options(facts).map((o) => apply({ facts, classes, inline }, o))) : next;
  };
  const toggle = (value, classNames) => {
    branch((f) => [true, false].flatMap((t) => { const next = assume(f, value, t, ctx.src); return next ? [{ on: t, facts: next }] : []; }),
      (head, o) => ({ ...head, facts: o.facts, classes: o.on ? [...head.classes, ...classNames] : head.classes }));
  };
  for (const input of node.inputs ?? []) {
    const value = input.value?.ast ?? input.value;
    // type: 0 propiedad, 1 atributo, 2 clase, 3 estilo.
    if (input.type === 2) toggle(value, [input.name]);
    else if (input.type === 3 && COLOR_STYLE.test(input.name)) {
      const prop = cssName(input.name);
      // Un fondo que llega de los datos no se puede medir: cuenta como una foto.
      const known = !prop.startsWith('background') || values(value, facts, ctx).some((o) => /[(#]|^(white|black|transparent|none|inherit)$/.test(o.text));
      if (!known) out = out.map((head) => ({ ...head, inline: [...head.inline, { prop: 'background-image', value: 'url(datos)' }] }));
      else branch((f) => values(value, f, ctx).filter((o) => o.text), (head, o) => ({ ...head, facts: o.facts, inline: [...head.inline, { prop, value: o.text }] }));
    } else if (input.name === 'color' && node.name === 'app-icon') {
      branch((f) => values(value, f, ctx).filter((o) => o.text), (head, o) => ({ ...head, facts: o.facts, inline: [...head.inline, { prop: 'color', value: o.text }] }));
    } else if (/^(class|className|ngClass)$/.test(input.name)) {
      const map = value?.constructor.name === 'LiteralMap' ? value : undefined;
      if (map) map.keys.forEach((k, i) => toggle(map.values[i], String(k.key).split(/\s+/)));
      else branch((f) => values(value, f, ctx), (head, o) => ({ ...head, facts: o.facts, classes: [...head.classes, ...o.text.split(/\s+/)] }));
    } else if (/^(ngStyle|style)$/.test(input.name) && value?.constructor.name === 'LiteralMap') {
      value.keys.forEach((k, i) => {
        if (COLOR_STYLE.test(k.key)) branch((f) => values(value.values[i], f, ctx).filter((o) => o.text), (head, o) => ({ ...head, facts: o.facts, inline: [...head.inline, { prop: cssName(k.key), value: o.text }] }));
      });
    } else if (input.type === 1) attrs.set(input.name, '');
  }
  return { attrs, options: out };
}

function declarations(text) {
  return split(text, ';').map((d) => d.match(/^([\w-]+)\s*:\s*(.*?)\s*(!important)?$/s)).filter((m) => m && RELEVANT.test(m[1]))
    .map(([, prop, value, important]) => ({ prop, value, important: !!important }));
}

function childrenOf(node, facts, ctx) {
  const kind = node.constructor.name;
  if (kind.startsWith('IfBlock')) {
    let rest = facts;
    return node.branches.flatMap((branch) => {
      if (!rest) return [];
      if (!branch.expression) return [[branch.children, rest]];
      const yes = assume(rest, branch.expression, true, ctx.src);
      rest = assume(rest, branch.expression, false, ctx.src);
      return yes ? [[branch.children, yes]] : [];
    });
  }
  if (kind.startsWith('SwitchBlock')) {
    const key = `=${strip(ctx.src(node.expression))}`;
    return (node.cases ?? node.groups).flatMap((c) => {
      const next = c.expression ? fix(facts, key, literalOf(c.expression)) : facts;
      return next ? [[c.children, next]] : [];
    });
  }
  if (kind.startsWith('ForLoopBlock')) return [[node.children, facts], ...(node.empty ? [[node.empty.children, facts]] : [])];
  if (kind.startsWith('DeferredBlock')) {
    return [node, node.placeholder, node.loading, node.error].filter(Boolean).map((n) => [n.children, facts]);
  }
  if (kind === 'Template') {
    const guard = [...(node.templateAttrs ?? []), ...(node.inputs ?? [])].find((a) => a.name === 'ngIf' && typeof a.value === 'object');
    const next = guard ? assume(facts, guard.value.ast ?? guard.value, true, ctx.src) : facts;
    return next ? [[node.children, next]] : [];
  }
  return [[node.children ?? [], facts]];
}
const literalOf = (node) => {
  const ast = node.ast ?? node;
  return ast.constructor.name === 'LiteralPrimitive' ? String(ast.value) : undefined;
};

const FIELD = new Set(['input', 'textarea', 'select']);
const NOT_TYPED = new Set(['checkbox', 'radio', 'range', 'file', 'color', 'hidden', 'image']);

function auditTemplate(component, html, theme, compiler, report) {
  const { template, templateFile, line } = component;
  const parsed = compiler.parseTemplate(template, templateFile, { preserveWhitespaces: false });
  if (parsed.errors?.length && !parsed.nodes.length) return;
  const lets = new Map();
  const src = (node) => {
    const at = node.ast ?? node;
    return at.sourceSpan ? template.slice(at.sourceSpan.start, at.sourceSpan.end) : '';
  };
  const collectLets = (nodes) => nodes.forEach((n) => {
    if (n.constructor.name.startsWith('LetDeclaration')) lets.set(n.name, n.value.ast ?? n.value);
    for (const list of [n.children, ...(n.branches ?? []).map((b) => b.children), ...(n.cases ?? []).map((c) => c.children), n.empty?.children]) if (list) collectLets(list);
  });
  collectLets(parsed.nodes);
  const ctx = { file: component.file, src, lets };
  const { sheets, state } = theme;
  const parents = theme.parents;
  const isParentClass = (name) => parents.some((p) => p.has(name)) || theme.partials.some((p) => name.includes(p));

  const style = (el, parent, inline) => {
    const entries = [];
    for (const sheet of sheets) sheet.match(el, state, entries);
    return new Styled(el, parent, entries, inline);
  };

  const hostEl = { tag: component.selector.match(/^[\w-]+/)?.[0] ?? 'ng-component', classes: new Set(), attrs: new Map(), host: true, parent: html.el, before: [], index: 0, last: true };
  for (const [name, value] of component.host) {
    if (name === 'class') value.split(/\s+/).forEach((c) => c && hostEl.classes.add(c));
    else if (!/^[[(]/.test(name)) hostEl.attrs.set(name, value);
  }
  const surface = theme.backdrop;
  const host = style(hostEl, surface, component.host.filter(([n]) => n === 'style').flatMap(([, v]) => declarations(v)));

  const check = (styled, node, facts, icon = false) => {
    const inks = styled.fills && styled.clip ? styled.clip : [styled.ink];
    const fills = styled.clip ? (styled.parent?.fills ?? styled.fills) : styled.fills;
    if (styled.photo) return report.photo();
    if (inks[0][3] < 0.05) return;
    let worst;
    for (const fill of fills) for (const ink of inks) {
      const flat = over(ink, fill);
      const ratio = contrast(flat, fill);
      if (!worst || ratio < worst.ratio) worst = { ratio, ink: toHex(flat), fill: toHex(fill) };
    }
    if (!worst) throw new Error(`Sin fondo que medir en ${templateFile}:${line + node.sourceSpan.start.line + 1}`);
    report.pair({
      file: path.relative(APP, templateFile).replaceAll('\\', '/'),
      line: line + node.sourceSpan.start.line + 1,
      ...worst,
      icon,
      styled,
    });
  };

  const walk = (nodes, envs, siblings = []) => {
    let index = siblings.length;
    const elements = nodes.filter((n) => n.constructor.name.startsWith('Element'));
    for (const node of nodes) {
      const kind = node.constructor.name.replace(/\$\d+$/, '');
      if (kind === 'Text' || kind === 'BoundText') {
        const text = kind === 'Text' ? node.value : node.value.ast?.strings?.join('') + 'x';
        if (/[\p{L}\p{N}]/u.test(text)) for (const env of envs) check(env.styled, node, env.facts);
        continue;
      }
      if (kind === 'Element' || kind === 'Component') {
        const next = new Map();
        const mine = [];
        for (const env of envs) {
          const { attrs, options } = variantsOf(node, env.facts, ctx);
          for (const option of options) {
            const el = { tag: (node.name ?? 'x').toLowerCase(), classes: new Set(option.classes.filter(Boolean)), attrs, parent: env.styled.el, before: siblings.concat(mine.slice(0, 0)), index, last: node === elements.at(-1), node };
            el.field = FIELD.has(el.tag) && !NOT_TYPED.has(attrs.get('type'));
            const styled = style(el, env.styled, option.inline);
            if (el.field && attrs.get('type') !== 'submit') check(styled, node, option.facts);
            const context = option.classes.filter(isParentClass).sort().join(' ');
            const sign = `${styled.ink}|${styled.fills}|${styled.photo}|${context}|${env.sign ?? ''}|${[...option.facts].flat()}`;
            if (!next.has(sign)) next.set(sign, { styled, facts: option.facts, sign: `${env.sign ?? ''}/${context}` });
          }
        }
        let list = [...next.values()];
        if (list.length > ENVS) { report.cut(); list = list.filter((_, i) => i % Math.ceil(list.length / ENVS) === 0); }
        if (list.length && node.name === 'app-icon') for (const env of list) check(env.styled, node, env.facts, true);
        if (list.length) {
          siblings = siblings.concat(list[0].styled.el);
          index++;
          walk(node.children ?? [], list);
        }
        continue;
      }
      const groups = new Map();
      for (const env of envs) {
        childrenOf(node, env.facts, ctx).forEach(([children, facts]) => {
          if (!groups.has(children)) groups.set(children, []);
          groups.get(children).push({ ...env, facts });
        });
      }
      for (const [children, list] of groups) walk(children, list, siblings);
    }
  };
  walk(parsed.nodes, [{ styled: host, facts: new Map() }]);
}

/* ── Temas ── */
const PRESETS = ['default', 'aura', 'monocromo', 'glass'];

/** Ejecuta el ThemeService real sobre un `<html>` simulado y devuelve lo que escribe en línea. */
function themeVariables({ mode, preset, primary, marketing }, computed) {
  const inline = new Map();
  const cache = new Map();
  const run = (file) => {
    if (cache.has(file)) return cache.get(file);
    const module = { exports: {} };
    cache.set(file, module.exports);
    const { outputText } = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, experimentalDecorators: true },
    });
    const noop = () => () => undefined;
    const stub = new Proxy({}, {
      get: (_, name) => {
        if (name === 'signal') return (value) => { const s = () => value; s.set = (v) => (value = v); s.asReadonly = () => s; return s; };
        if (name === 'inject') return () => ({ onDestroy() {} });
        if (name === 'toObservable') return () => ({});
        if (name === 'isPlatformBrowser') return () => false;
        return noop;
      },
    });
    new Function('require', 'module', 'exports', outputText)((spec) => {
      const target = resolveImport(file, spec);
      return target ? run(target) : stub;
    }, module, module.exports);
    cache.set(file, module.exports);
    return module.exports;
  };
  const style = {
    setProperty: (k, v) => inline.set(k, v), removeProperty: (k) => inline.delete(k), getPropertyValue: (k) => inline.get(k) ?? '',
  };
  const documentElement = { style, setAttribute() {}, removeAttribute() {}, getAttribute: () => null, hasAttribute: (name) => marketing && name === 'data-ui-marketing' };
  const document = { documentElement, body: { style: { setProperty() {}, removeProperty() {} } }, head: { appendChild() {} } };
  const { ThemeService } = run(path.join(APP, 'core/services/theme.service.ts'));
  const service = Object.create(ThemeService.prototype);
  Object.assign(service, {
    document, isBrowser: true, activeMode: mode, activePreset: preset, loadedFonts: new Set(), injectedStyleElements: new Map(),
    currentBranding: { colors: { primary, secondary: '#2F6F4E', accent: '#FFFFFF', background: '#F4F4F4', surface: '#FFFFFF', text: { primary: '#0F172A', secondary: '#94A3B8', muted: '#CBD5E1' } } },
  });
  const before = globalThis.getComputedStyle;
  globalThis.getComputedStyle = () => ({ getPropertyValue: (name) => computed(inline).variable(name) ?? '' });
  try { service.applyStylePreset(preset); } finally { globalThis.getComputedStyle = before; }
  return inline;
}

/** Las muestras de la prueba usan clases que la app ya no tiene; Tailwind solo genera las que encuentra. */
const SAMPLES = path.join(__dirname, 'dark-fields.test.cjs');

async function compileGlobal() {
  const { css } = sass.compile(path.join(SRC, 'styles.scss'), {
    loadPaths: [SRC, ...module_paths()], silenceDeprecations: ['import'], logger: sass.Logger.silent,
  });
  const config = load('./tailwind.config.js');
  const result = await postcss([tailwind({ ...config, content: [path.join(APP, '**/!(*.spec).{ts,html}'), path.join(SRC, 'index.html'), SAMPLES] })]).process(css, { from: undefined });
  return result.css;
}
const module_paths = () => [path.join(ROOT, 'node_modules'), path.join(ROOT, '../../node_modules')];

async function compileComponent({ css, file }) {
  const scssFile = css === undefined ? file : undefined;
  let text = css ?? fs.readFileSync(file, 'utf8');
  if (!text.trim()) return '';
  if (/\.scss$/.test(file) || css !== undefined) {
    try {
      text = sass.compileString(text, {
        url: require('node:url').pathToFileURL(scssFile ?? file.replace(/\.ts$/, '.scss')), loadPaths: [path.dirname(file), ...module_paths()], silenceDeprecations: ['import'], logger: sass.Logger.silent,
      }).css;
    } catch (error) {
      if (css === undefined) throw error;
    }
  }
  if (/@apply|theme\(/.test(text)) {
    const config = load('./tailwind.config.js');
    text = (await postcss([tailwind({ ...config, content: [{ raw: '' }] })]).process(text, { from: undefined })).css;
  }
  return text;
}

/** Páginas comerciales de Vendix: siempre claras (`data-ui-marketing`). */
const MARKETING = /^public[\\/](landing|landing-page|tools|legal)[\\/]/;
const MARKETING_ROUTES = 'routes/public/vendix_landing.public.routes.ts';

function walkFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(file, out);
    else out.push(file);
  }
  return out;
}

let prepared;
/** Lo que no depende del tema: hojas compiladas y componentes. */
function prepare() {
  prepared ??= (async () => {
    const compiler = await import(require('node:url').pathToFileURL(resolveEsm('@angular/compiler')).href);
    const css = await compileGlobal();
    const all = reachable();
    const app = reachable(new Set([MARKETING_ROUTES]));
    const components = [];
    for (const file of walkFiles(APP).sort()) {
      if (!file.endsWith('.ts') || /\.spec\.ts$/.test(file) || !fs.readFileSync(file, 'utf8').includes('@Component(')) continue;
      for (const component of componentsIn(file)) {
        component.use = all.has(file) && MARKETING.test(path.relative(APP, file)) ? 'marketing' : app.has(file) ? 'app' : all.has(file) ? 'marketing' : 'sin uso';
        component.css = (await Promise.all(component.styles.map(compileComponent))).join('\n');
        components.push(component);
      }
    }
    return { compiler, css, components };
  })();
  return prepared;
}
function resolveEsm(name) {
  for (const base of module_paths()) {
    const file = path.join(base, name, 'package.json');
    if (!fs.existsSync(file)) continue;
    const exported = JSON.parse(fs.readFileSync(file, 'utf8')).exports['.'];
    return path.join(base, name, exported.default ?? exported);
  }
  throw new Error(`No se encontró ${name}`);
}

/**
 * Recorre los componentes con un tema. `extra` permite revisar una plantilla suelta
 * ({ template, css }) en vez de la app: así se prueba el propio guardián.
 */
async function audit({ mode = 'dark', preset = 'default', primary = '#2ECC71', hover = false, width = 1280, extra, use = ['app'], globalCss, onPair } = {}) {
  const { compiler, css, components } = await prepare();
  const key = `${width}|${globalCss?.length ?? ''}`;
  audit.sheets ??= new Map();
  if (!audit.sheets.has(key)) audit.sheets.set(key, new Sheet(globalCss ?? css, { width }));
  const global = audit.sheets.get(key);
  const state = { hover };
  // La letra del cuerpo y la superficie del tema, opaca, bajo cada componente.
  const stage = (marketing) => {
    const attrs = new Map([['data-theme', mode], ['data-theme-preset', preset], ...(marketing ? [['data-ui-marketing', '']] : [])]);
    const el = { tag: 'html', classes: new Set(), attrs, before: [], index: 0, last: true };
    const root = (inline) => new Styled(el, null, global.match(el, state), [...inline].map(([prop, value]) => ({ prop, value })));
    const html = root(themeVariables({ mode, preset, primary, marketing }, root));
    return { html, backdrop: new Styled(el, html, [], [{ prop: 'background-color', value: 'var(--color-surface)' }, { prop: 'color', value: 'var(--color-text-primary)' }]) };
  };
  const stages = { app: stage(false), marketing: stage(true) };

  const pairs = new Map();
  const totals = { textos: 0, foto: 0, recortes: 0, componentes: 0 };
  const sample = extra && { file: path.join(APP, 'x.ts'), templateFile: path.join(APP, 'x.html'), line: 0, selector: 'app-x', host: [], css: extra.css ?? '', template: extra.template, use: 'app' };
  for (const component of sample ? [sample] : components) {
    if (!use.includes(component.use)) continue;
    totals.componentes++;
    component.sheets ??= new Map();
    if (!component.sheets.has(width)) component.sheets.set(width, new Sheet(component.css, { scoped: true, width, order: 1e6 }));
    const local = component.sheets.get(width);
    const parents = [global.parents, local.parents];
    const { html, backdrop } = stages[component.use === 'marketing' ? 'marketing' : 'app'];
    const theme = { sheets: [global, local], state, backdrop, parents, partials: [...global.parents, ...local.parents].filter((p) => p[0] === '*').map((p) => p.slice(1)) };
    auditTemplate(component, html, theme, compiler, {
      photo: () => totals.foto++, cut: () => totals.recortes++,
      pair: (pair) => {
        totals.textos++;
        onPair?.(pair);
        const id = `${pair.file}:${pair.line}|${pair.ink}|${pair.fill}`;
        if (!pairs.has(id)) pairs.set(id, pair);
      },
    });
  }
  return { pairs: [...pairs.values()], totals };
}

/** De dónde salen la letra y el fondo de una pareja: «selector → valor». */
function origin(styled) {
  const find = (props) => {
    for (let at = styled; at; at = at.parent) for (const prop of props) {
      const own = at.won.get(prop);
      if (own && !/^(transparent|inherit|none|initial)$/.test(own.value)) return `${own.from.slice(0, 90)} → ${own.value.slice(0, 80)}`;
    }
    return '';
  };
  return [find(['color']), find(['background-image', 'background-color'])];
}

module.exports = { audit, origin, prepare, contrast, parseColor, PRESETS };

if (require.main === module) {
  const arg = (name) => process.argv.find((a) => a.startsWith(`--${name}=`))?.split('=')[1];
  (async () => {
    const presets = arg('preset')?.split(',') ?? PRESETS;
    const out = [];
    for (const preset of presets) {
      for (const hover of process.argv.includes('--hover') ? [false, true] : [false]) {
        const { pairs, totals } = await audit({ preset, hover, mode: arg('mode') ?? 'dark', primary: arg('primary') ?? '#2ECC71', width: Number(arg('width') ?? 1280), use: arg('use')?.split(',') ?? ['app'] });
        const bad = pairs.filter((p) => p.ratio < (p.icon ? 3 : 4.5));
        console.error(preset, hover ? 'hover' : '', JSON.stringify({ ...totals, parejas: pairs.length, fallan: bad.length }));
        for (const p of process.argv.includes('--all') ? pairs : bad) {
          const chain = [];
          for (let s = p.styled; s?.parent && chain.length < 5; s = s.parent) if (s.el.tag !== 'html') chain.push(`${s.el.tag}.${[...s.el.classes].filter((c) => /(^|:)(text|bg|from|via|to|dark)-|dark:/.test(c) || !/[-:]/.test(c) || /__|--/.test(c)).join('.')}`);
          out.push([preset + (p.icon ? ':icono' : '') + (hover ? ':hover' : ''), p.ratio.toFixed(2), p.ink, p.fill, `${p.file}:${p.line}`, [...p.styled.el.classes].filter((c) => /(^|:)(text|bg|from|via|to)-/.test(c)).join(' ') + ' <' + p.styled.el.tag, ...origin(p.styled), process.argv.includes('--chain') ? chain.join(' < ') : ''].join('\t'));
        }
      }
    }
    fs.writeFileSync(arg('out') ?? '/dev/stdout', out.join('\n') + '\n');
  })();
}
