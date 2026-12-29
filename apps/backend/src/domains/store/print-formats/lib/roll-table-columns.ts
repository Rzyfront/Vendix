/**
 * Ancho de las columnas de una tabla en rollo (T150): ningún número ni palabra
 * de un título se parte en dos renglones («$26.00/0», «PRECI/O»).
 *
 * Las tablas del tiquete son de ancho fijo, así que una columna más angosta que
 * su contenido lo parte por letras. Aquí se mide el contenido: si todo cabe,
 * los anchos configurados quedan intactos; si no, la descripción cede lo justo
 * y, solo cuando no alcanza (58 mm con muchas columnas), baja la letra de la
 * tabla: primero los títulos, después los números y, de último, los títulos
 * otra vez hasta `MIN_TITLE_PT`.
 */
export interface RollTableColumn {
  width_percent: number;
  /** Tal como se imprime (en mayúsculas si el papel lo pone así). */
  title: string;
  /** Textos que no se pueden partir; en la descripción va vacío. */
  values: string[];
}

export interface RollTableFit {
  widths: number[];
  title_pt: number;
  body_pt: number;
}

const PT_TO_MM = 0.3528;
/** Letra más pequeña que admite el editor de formatos. */
const MIN_PT = 6;
/** Último recurso para no partir un título; es lo que ya mide con la letra base en 6 pt. */
const MIN_TITLE_PT = 5;
const STEP_PT = 0.5;
/** La descripción conserva al menos esta parte de la tabla (o lo suyo, si es menos). */
const MIN_DESCRIPTION_SHARE = 0.3;
/** Relleno lateral de la celda (2 px por lado) más holgura. */
const CELL_PADDING_MM = 1.2;
/** Holgura del redondeo de cada letra a puntos del cabezal. */
const ROUNDING = 1.01;

/** Avances de Arial negrita (la letra del rollo), en milésimas de em. */
const ADVANCES: Array<[number, string]> = [
  [278, ' .,/Iijl'],
  [333, '-:;()ft'],
  [389, 'r*'],
  [500, 'z'],
  [556, '0123456789$#aceksvxyJ'],
  [584, '+×='],
  [611, 'FLTZbdghnopqu'],
  [667, 'EPSVXY'],
  [722, 'ABCDHKNRU'],
  [778, 'GOQw'],
  [833, 'M'],
  [889, 'm%'],
  [944, 'W'],
];
const ADVANCE_OF = new Map(
  ADVANCES.flatMap(([advance, chars]) => [...chars].map((ch) => [ch, advance] as const)),
);

const wordEm = (word: string): number =>
  [...word.normalize('NFD').replace(/[\u0300-\u036f]/g, '')].reduce(
    (sum, ch) => sum + (ADVANCE_OF.get(ch) ?? 889),
    0,
  ) / 1000;

/** El espacio normal sí es un corte válido («1.500 g»); el de no separación, no. */
const widestEm = (texts: string[]): number =>
  Math.max(0, ...texts.flatMap((text) => text.split(/[ \t\n]+/)).map(wordEm));

/**
 * `null` = todo cabe con los anchos y la letra configurados. Con
 * `descriptionIndex` -1 (la tienda apagó la descripción) cede la columna a la
 * que le sobre ancho.
 */
export function fitRollTableColumns(
  columns: RollTableColumn[],
  descriptionIndex: number,
  table: { content_width_mm: number; title_pt: number; body_pt: number },
): RollTableFit | null {
  const widths = columns.map((c) => Number(c.width_percent) || 0);
  const total = widths.reduce((sum, w) => sum + w, 0);
  if (total <= 0) return null;
  const hasDescription = !!columns[descriptionIndex];

  const ems = columns.map((c) => ({
    title: widestEm([c.title]),
    value: widestEm(c.values),
  }));
  const needsAt = (titlePt: number, bodyPt: number): number[] =>
    ems.map(
      ({ title, value }) =>
        ((Math.max(title * titlePt, value * bodyPt) * PT_TO_MM * ROUNDING + CELL_PADDING_MM) /
          table.content_width_mm) *
        total,
    );

  let title_pt = table.title_pt;
  let body_pt = table.body_pt;
  let needs = needsAt(title_pt, body_pt);
  if (needs.every((need, i) => need <= widths[i])) return null;

  const isDescription = (_: unknown, i: number) => i === descriptionIndex;
  const sumOthers = (list: number[]) =>
    list.reduce((sum, n, i) => (isDescription(n, i) ? sum : sum + n), 0);
  const descriptionFloor = () =>
    hasDescription
      ? Math.max(
          needs[descriptionIndex],
          Math.min(widths[descriptionIndex], total * MIN_DESCRIPTION_SHARE),
        )
      : 0;
  while (sumOthers(needs) + descriptionFloor() > total && (title_pt > MIN_TITLE_PT || body_pt > MIN_PT)) {
    if (title_pt > MIN_PT) title_pt = Math.max(MIN_PT, title_pt - STEP_PT);
    else if (body_pt > MIN_PT) body_pt = Math.max(MIN_PT, body_pt - STEP_PT);
    else title_pt = Math.max(MIN_TITLE_PT, title_pt - STEP_PT);
    needs = needsAt(title_pt, body_pt);
  }

  // Si ni con la letra mínima cabe todo, los números van antes que la descripción.
  const floor = Math.min(
    descriptionFloor(),
    Math.max((total * MIN_DESCRIPTION_SHARE) / 2, total - sumOthers(needs)),
  );
  const available = total - floor;
  const wanted = widths.map((w, i) => Math.max(w, needs[i]));
  const slack = sumOthers(wanted) - sumOthers(needs);
  const excess = Math.max(0, sumOthers(wanted) - available);
  const fromSlack = slack > 0 ? Math.min(1, excess / slack) : 0;
  const shrink = Math.min(1, available / Math.max(sumOthers(needs), Number.EPSILON));
  const fitted = wanted.map((w, i) => (w - (w - needs[i]) * fromSlack) * shrink);
  const round = (n: number) => Math.round(n * 100) / 100;
  const result = fitted.map(round);
  if (hasDescription) result[descriptionIndex] = round(total - sumOthers(result));
  return { widths: result, title_pt, body_pt };
}
