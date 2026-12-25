/**
 * QUI-1229 — «Tamaño de la interfaz».
 *
 * Los `rem` siguen la escala porque `html[data-ui-scale]` cambia el tamaño de
 * letra raíz (ver styles.scss). Este paso hace que las medidas fijas en `px`
 * (hojas de componente y clases arbitrarias como `text-[11px]`) la sigan
 * también, sin reescribir cada pantalla: `12px` → `calc(12px*var(--ui-scale,1))`.
 * Sin `--ui-scale` (tienda en línea, páginas públicas, impresión) el valor
 * calculado es exactamente el original.
 *
 * Pisos (variables que solo existen dentro del panel):
 * - `--ui-font-min`: la letra no se achica por debajo de ese tamaño.
 * - `--ui-touch-min`: las medidas de 44 px o más de alto/ancho no bajan de ahí
 *   en pantallas táctiles.
 *
 * Un comentario `! ui-scale: off` en una hoja la deja en su tamaño original (sus `rem`
 * pasan a px): para geometrías cuyas posiciones calcula TypeScript en px.
 * Si la hoja usa también `--ui-scale` por dentro, fija `--ui-scale: 1` en el host.
 *
 * Angular solo admite postcss por JSON, con los plugins resueltos desde
 * `node_modules/@angular/build`; por eso la ruta relativa de
 * `postcss.config.json`. Con esa configuración Angular deja de cargar Tailwind
 * solo, así que se ejecuta aquí, con su misma regla (solo si la hoja lo usa).
 */
const path = require('node:path');

const ROOT_PX = 16;
/** Factor del nivel más pequeño («Más pequeño», UI_SCALE_OPTIONS): decide qué medidas necesitan piso. */
const SMALLEST = 0.75;
/** Mayor piso de letra posible (celular): por encima no hace falta `max()`. */
const FONT_FLOOR_MAX = 12;
const TOUCH_MIN = 44;
/** Por debajo son líneas y ajustes ópticos, no tamaños. */
const HAIRLINE_PX = 2;
/** Radios «pastilla» y similares. */
const HUGE_PX = 999;

const OFF_MARK = /ui-scale:\s*off/;
const TAILWIND_KEYWORDS = /@tailwind|@layer|@apply|@config|theme\(|screen\(|@screen/;

const SCALED_PROP =
  /^(font|font-size|line-height|(min-|max-)?(width|height|inline-size|block-size)|(padding|margin)(-.+)?|(row-|column-|grid-)?gap|top|right|bottom|left|inset(-.+)?|border(-[a-z]+)*-radius|grid-(template|auto)(-(columns|rows))?|flex|flex-basis|background-size|background-position|transform|translate|text-indent)$/;
const CUSTOM_PROP_SKIP = /^--(tw-|ui-|.*(shadow|blur|border-width|ring|halo|scan))/;
const FONT_PROP = /^(font-size|--fs-.+)$/;
const BOX_PROP = /^(min-)?(width|height)$/;

const PX = /(?<![\w.#-])(-?(?:\d+\.?\d*|\.\d+))px\b/g;
const REM = /(?<![\w.#-])(-?(?:\d+\.?\d*|\.\d+))rem\b/g;
const SINGLE = /^(-?(?:\d+\.?\d*|\.\d+))(px|rem)$/;
/** Trozos de valor que no se tocan: cadenas y url(). */
const OPAQUE = /("[^"]*"|'[^']*'|url\([^)]*\))/;

const num = (n) => String(Number(n.toFixed(4)));

function mapOutsideOpaque(value, fn) {
  return value
    .split(OPAQUE)
    .map((part, i) => (i % 2 ? part : fn(part)))
    .join('');
}

function isScaled(prop) {
  return prop.startsWith('--')
    ? !CUSTOM_PROP_SKIP.test(prop)
    : SCALED_PROP.test(prop);
}

function scalePx(value) {
  return mapOutsideOpaque(value, (part) =>
    part.replace(PX, (match, raw) => {
      const abs = Math.abs(Number(raw));
      return abs <= HAIRLINE_PX || abs >= HUGE_PX
        ? match
        : `calc(${raw}px*var(--ui-scale,1))`;
    }),
  );
}

/** Menor medida positiva en px o rem de un valor compuesto, o null. */
function smallestLength(value) {
  let smallest = null;
  mapOutsideOpaque(value, (part) => {
    for (const re of [PX, REM]) {
      for (const [, raw] of part.matchAll(re)) {
        const px = Number(raw) * (re === REM ? ROOT_PX : 1);
        if (px > 0 && (smallest === null || px < smallest)) smallest = px;
      }
    }
    return part;
  });
  return smallest;
}

/** Nuevo valor de una declaración, o el mismo si no le toca escalar. */
function scaleValue(prop, value) {
  if (!isScaled(prop)) return value;
  const scaled = scalePx(value);
  const single = SINGLE.exec(value.trim());
  if (!single) {
    // `clamp()`, `min()`, `calc()`…: el piso usa la menor medida escrita, así
    // nunca sube la letra por encima de lo que el autor permitió.
    const smallest = FONT_PROP.test(prop) ? smallestLength(value) : null;
    return smallest !== null && smallest * SMALLEST < FONT_FLOOR_MAX
      ? `max(min(${num(smallest)}px,var(--ui-font-min,0px)),${scaled})`
      : scaled;
  }

  const px = Number(single[1]) * (single[2] === 'rem' ? ROOT_PX : 1);
  if (FONT_PROP.test(prop) && px > 0 && px * SMALLEST < FONT_FLOOR_MAX) {
    return `max(min(${num(px)}px,var(--ui-font-min,0px)),${scaled})`;
  }
  if (BOX_PROP.test(prop) && px >= TOUCH_MIN && px * SMALLEST < TOUCH_MIN) {
    return `max(var(--ui-touch-min,0px),${scaled})`;
  }
  return scaled;
}

/** `rem` → px para las hojas con `ui-scale: off`. */
function freezeValue(value) {
  return mapOutsideOpaque(value, (part) =>
    part.replace(REM, (_, raw) => `${num(Number(raw) * ROOT_PX)}px`),
  );
}

function isPrintOrPage(node) {
  for (let p = node.parent; p; p = p.parent) {
    if (p.type !== 'atrule') continue;
    if (p.name === 'page' || p.name === 'font-face') return true;
    if (p.name === 'media' && /\bprint\b/.test(p.params)) return true;
  }
  return false;
}

function scaleRoot(root) {
  let off = false;
  root.walkComments((c) => {
    if (OFF_MARK.test(c.text)) off = true;
  });
  root.walkDecls((decl) => {
    if (!/\d(px|rem)\b/.test(decl.value) || isPrintOrPage(decl)) return;
    const next = off ? freezeValue(decl.value) : scaleValue(decl.prop, decl.value);
    if (next !== decl.value) decl.value = next;
  });
}

const creator = () => {
  let tailwind;
  return {
    postcssPlugin: 'vendix-ui-scale',
    async Once(root, { result }) {
      if (TAILWIND_KEYWORDS.test(root.toString())) {
        tailwind ??= require('tailwindcss')({
          config: path.join(__dirname, '..', 'tailwind.config.js'),
        });
        for (const run of tailwind.plugins) await run(root, result);
      }
      const file = root.source?.input?.file ?? '';
      if (!file.includes('node_modules')) scaleRoot(root);
    },
  };
};
creator.postcss = true;

module.exports = creator;
module.exports.scaleValue = scaleValue;
module.exports.scaleRoot = scaleRoot;
