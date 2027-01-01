import { Prisma } from '@prisma/client';
import { ENTRY_TOTAL_MAX } from '../../../accounting/journal-entries/journal-entries.service';
import { layawayStatusOf, type LayawayStatus } from '../../classify/cascade/layaway-status';
import type { ImportDecisionKind, ImportRowIssue, ImportStagingRow } from '../../contracts/imports-contract';
import { nameKey, textKey } from '../../match/import-existing.core';
import { parseDateCell, parseNumberCell } from '../../normalize/value-parsers';
import type { ImportTargetCard } from '../../staging/staging.types';
import { PARTY_TAX_ID_TOO_LONG, partyTaxId, partyTaxIdTooLong } from '../accounting/accounting-table-reader';
import { OPENING_VALUES, formatAmount, formatDay, isIsoDay, mappingError, markOf, type OpeningCutoff } from '../accounting/opening-balances.plan';
import {
  matchParty,
  missingPartiesCard,
  partyIndex,
  partyNameKey,
  type AnsweredRepeats,
  type PortfolioParty,
  type PortfolioTexts,
} from '../accounting/receivables-opening.import-target';

/**
 * Rules of the current layaway plans
 * (odd/tasks/importador-universal.md §18.3, §18.6.1, unit u6-10). Pure: no
 * database. The preview and the load decide with them.
 */

type Decimal = Prisma.Decimal;
const D = (value: Prisma.Decimal.Value): Decimal => new Prisma.Decimal(value);
const ZERO = D(0);
const cents = (value: Decimal): Decimal => value.toDecimalPlaces(2);
const sumOf = (values: readonly Decimal[]): Decimal => values.reduce((sum, v) => sum.plus(v), ZERO);

export const LAYAWAY_ADVANCE_LABEL = 'Anticipos de planes separe';
const PARTY: PortfolioTexts['party'] = { the: 'el cliente', one: 'cliente', many: 'clientes', where: 'Clientes' };
export const LAYAWAY_STOCK_KIND = 'layaway_stock' satisfies ImportDecisionKind;
export const LAYAWAY_DECISION_KINDS = ['fiscal_not_ready', 'period', 'relation', 'opening_double_count', LAYAWAY_STOCK_KIND] as const satisfies readonly ImportDecisionKind[];

/** Of a plan with something paid that began after the cut-off: with the advances in the books, it does not load. */
export const STARTED_AFTER_CUTOFF = 'started_after_cutoff';

/** More would be a typing mistake, not a plan. */
const MAX_INSTALLMENTS = 120;
const MAX_LISTED = 500;

/** What a plan may set aside: a product without variants, or one variant. */
export interface LayawayProduct {
  /** Of its stock: the same for every row that names it. */
  key: string;
  /** `null`: this import creates it. */
  product_id: number | null;
  variant_id: number | null;
  sku: string | null;
  name: string;
  variant_name: string | null;
  price: Decimal;
  tracks: boolean;
  /** «Insumo» or «Uso interno»: never sold, so never set aside. */
  never_sold: boolean;
  /** It is sold by variant: the row has to say which one. */
  by_variant: boolean;
  /** Its price covers several units of stock. */
  price_units: number;
}

/** A plan that may be the same one: of the store, or of another sheet of this import. */
export interface LayawayTwin {
  /** `null`: customer this import creates. */
  customer_id: number | null;
  /** {@link partyRef} of the customer of the file. */
  customer_ref: string | null;
  /** Number of the former system, when it came from an import. */
  number: string | null;
  total: Decimal;
  paid: Decimal;
  /** {@link LayawayProduct.key} of what it sets aside: without a number, another product is another plan. */
  products: readonly string[];
  /** «LAY-00012, de la importación #3». */
  label: string;
}

export interface LayawayItem {
  product: LayawayProduct;
  quantity: number;
  unit_price: Decimal;
  subtotal: Decimal;
}

export interface LayawayInstallment {
  amount: Decimal;
  date: string;
}

export interface LayawayDraft {
  /** Its rows, in the order of the file. The first one is its head. */
  row_ids: number[];
  number: string | null;
  label: string;
  customer_id: number | null;
  customer_ref: string;
  customer_name: string;
  customer_tax_id: string | null;
  items: LayawayItem[];
  total: Decimal;
  paid: Decimal;
  pending: Decimal;
  installments: LayawayInstallment[];
  start_date: string;
}

export interface LayawayOutcome {
  action: 'create' | 'skip' | 'error';
  issues: ImportRowIssue[];
}

export interface LayawayPlan {
  rows: Map<number, LayawayOutcome>;
  /** The plans that load. */
  drafts: LayawayDraft[];
  cards: ImportTargetCard[];
  pending: ImportTargetCard | null;
  /** Kinds of every card without a valid answer; `pending` is the first one. */
  unanswered: ImportTargetCard['kind'][];
  table_errors: string[];
  /** What the plans that load have paid; with `table_errors`, what they would. */
  total: Decimal;
  /** Of `total`, the plans that began after the cut-off ({@link STARTED_AFTER_CUTOFF}). */
  late: Decimal;
}

/** What of accounting is switched off in the store, for {@link layawayFlowOffMessage}. */
export interface LayawayFlowsOff {
  /** The whole automatic accounting: its area or the plan of the store. */
  automatic: boolean;
  /** «Plan separe»: its payments, its delivery and its cancellation. */
  layaway: boolean;
}

/** What will not be booked with what the store has switched off (PERLA-O6 e.9); `null` = everything is. */
export function layawayFlowOffMessage({ automatic, layaway }: LayawayFlowsOff): string | null {
  const then = 'los planes entran, pero sus abonos y su entrega no harán asiento y el anticipo quedará abierto en contabilidad';
  if (automatic) return `Tu tienda no tiene contabilidad automática: ${then}. Actívala o pídele a tu contador que lo ajuste`;
  return layaway ? `Tu tienda tiene apagado el flujo contable «Plan separe»: ${then}. Actívalo en Contabilidad → Flujos o pídele a tu contador que lo ajuste` : null;
}

export interface LayawayPlanInput {
  rows: readonly ImportStagingRow[];
  parties: readonly PortfolioParty[];
  products: readonly LayawayProduct[];
  /** Available units of each product, one figure per location that sells. */
  stock: ReadonlyMap<string, readonly number[]>;
  twins: readonly LayawayTwin[];
  /** Preview only: what the sheets of this import that load before set aside. */
  ahead?: readonly LayawayDraft[];
  decisions: Partial<Record<string, string>>;
  cutoff: OpeningCutoff;
  accounting_excluded: boolean;
  /** `false`: the books already bring these advances (`opening_includes_advances`). */
  posts: boolean;
  not_ready: readonly { code: string; message: string }[];
  without_chart?: boolean;
  broken_accounts: readonly { label: string; configured_code: string | null }[];
  /** Load only: rows the preview left out. */
  kept_out?: ReadonlySet<number>;
  /** Preview only: rows somebody took out of the table. */
  excluded_rows?: readonly ImportStagingRow[];
  answered_repeats?: AnsweredRepeats;
  /** Day of the store, `AAAA-MM-DD`: an installment is overdue from the day after. */
  today: string;
}

const text = (value: unknown): string | null => {
  const out = value === null || value === undefined ? '' : String(value).trim();
  return out === '' ? null : out;
};
const issue = (field: string | undefined, code: string, message: string, severity: 'error' | 'warning' = 'error'): ImportRowIssue => ({
  ...(field ? { field } : {}),
  code,
  message,
  severity,
});
const list = (names: readonly string[], max = 5): string => `${names.slice(0, max).join(', ')}${names.length > max ? ` y ${names.length - max} más` : ''}`;
const money = (value: Decimal): string => `$${formatAmount(value)}`;

/** The customer as the file writes them: the same in the preview and in the load. */
export const partyRef = (tax_id: string | null, name: string | null): string => partyTaxId(tax_id).digits || partyNameKey(name ?? '');

type Step = { days: number } | { months: number };
/** What is written of how often it is paid; `null` = it is not understood. */
function stepOf(raw: string | null): Step | null {
  const written = nameKey(raw) ?? '';
  if (/^(diari|cada dia)/.test(written)) return { days: 1 };
  if (/^(seman|cada semana|cada 8 dias)/.test(written)) return { days: 7 };
  if (/^(quincen|catorcen|cada quince|cada 15)/.test(written)) return { days: 15 };
  if (/^(mensual|mes|cada mes|cada 30)/.test(written)) return { months: 1 };
  if (/^(bimes|cada dos meses|cada 2 meses)/.test(written)) return { months: 2 };
  if (/^(trimes|cada tres meses|cada 3 meses)/.test(written)) return { months: 3 };
  return null;
}

/** `times` steps after `iso`; the 31st of a short month is its last day. */
function stepAfter(iso: string, step: Step, times: number): string {
  const date = new Date(`${iso}T00:00:00Z`);
  if ('days' in step) {
    date.setUTCDate(date.getUTCDate() + step.days * times);
  } else {
    const day = date.getUTCDate();
    date.setUTCDate(1);
    date.setUTCMonth(date.getUTCMonth() + step.months * times);
    const last = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
    date.setUTCDate(Math.min(day, last));
  }
  return date.toISOString().slice(0, 10);
}

/** `total` by `weights`, to the cent; the last one takes what is left. */
function share(total: Decimal, weights: readonly Decimal[]): Decimal[] {
  const whole = sumOf(weights);
  let left = total;
  return weights.map((weight, i) => {
    const part = i === weights.length - 1 ? left : cents(whole.isZero() ? total.div(weights.length) : total.times(weight).div(whole));
    left = left.minus(part);
    return part;
  });
}

/** One row as it is written. */
interface Line {
  row: ImportStagingRow;
  issues: ImportRowIssue[];
  number: string | null;
  tax_id: string | null;
  name: string | null;
  sku: string | null;
  product: string | null;
  quantity: Decimal | null;
  unit_price: Decimal | null;
  total: Decimal | null;
  paid: Decimal | null;
  pending: Decimal | null;
  part: { number: string | null; date: string | null; amount: Decimal | null; paid: Decimal | null };
  count: Decimal | null;
  frequency: string | null;
  start: string | null;
  /** As it is written, and what it says ({@link layawayStatusOf}). */
  written_status: string | null;
  status: LayawayStatus;
}

const isStated = (line: Line): boolean => line.status.kind !== 'none';
/** «Cancelado» and «Anulado» open no plan although the row brings a balance. */
const isCancelled = (line: Line): boolean => line.status.kind === 'cancelled';
const isOver = (line: Line): boolean => line.status.kind === 'over';
const hasEnded = (line: Line): boolean => isCancelled(line) || isOver(line);

function readLine(row: ImportStagingRow): Line {
  const data = row.data ?? {};
  const issues: ImportRowIssue[] = [];
  const figure = (key: string, label: string, exact = true): Decimal | null => {
    const written = text(data[key]);
    if (written === null) return null;
    const raw = data[key];
    const value = typeof raw === 'number' ? raw : parseNumberCell(written);
    if (value === null || !Number.isFinite(value)) {
      issues.push(issue(key, 'invalid_amount', `«${written}» no es un número en ${label}.`));
      return null;
    }
    if (value < 0) {
      issues.push(issue(key, 'amount_negative', `${label} no puede ser negativo.`));
      return null;
    }
    const full = D(String(value));
    if (full.gt(ENTRY_TOTAL_MAX)) {
      issues.push(issue(key, 'amount_too_large', `${label} supera el máximo permitido (9.999.999.999,99).`));
      return null;
    }
    if (!exact) return full;
    const amount = cents(full);
    if (!amount.eq(full)) issues.push(issue(key, 'amounts_rounded', `${label} se redondea a dos decimales: ${money(amount)}.`, 'warning'));
    return amount;
  };
  const day = (key: string, label: string): string | null => {
    const raw = text(data[key]);
    if (!raw) return null;
    const read = isIsoDay(raw) ? raw : parseDateCell(raw, 'dmy', false);
    if (isIsoDay(read)) return read;
    issues.push(issue(key, 'invalid_date', `«${raw}» no es una fecha en ${label}.`));
    return null;
  };
  const tax_id = text(data.party_tax_id);
  if (partyTaxIdTooLong(tax_id)) issues.push(issue('party_tax_id', 'invalid_document', `${PARTY_TAX_ID_TOO_LONG[0].toUpperCase()}${PARTY_TAX_ID_TOO_LONG.slice(1)}: corrígelo o deja la celda vacía.`));
  return {
    row,
    issues,
    number: text(data.plan_number)?.slice(0, 60) ?? null,
    tax_id,
    name: text(data.party_name),
    sku: text(data.product_sku),
    product: text(data.product_name),
    quantity: figure('quantity', 'Cantidad', false),
    unit_price: figure('unit_price', 'Precio unitario'),
    total: figure('total', 'Total del plan'),
    paid: figure('paid', 'Abonado'),
    pending: figure('pending', 'Saldo del plan'),
    part: {
      number: text(data.installment_number),
      date: day('installment_date', 'Fecha de la cuota'),
      amount: figure('installment_amount', 'Valor de la cuota'),
      paid: figure('installment_paid', 'Abonado de la cuota'),
    },
    count: figure('installments_pending', 'Cuotas pendientes', false),
    frequency: text(data.frequency),
    start: day('start_date', 'Fecha del plan'),
    written_status: text(data.status),
    status: layawayStatusOf(data.status),
  };
}

const failed = (lines: readonly Line[]): boolean => lines.some((l) => l.issues.some((i) => i.severity === 'error'));

/** The products by SKU and by exact name. */
function productIndex(products: readonly LayawayProduct[]) {
  const bySku = new Map<string, LayawayProduct>();
  const byName = new Map<string, LayawayProduct[]>();
  for (const product of products) {
    const sku = textKey(product.sku);
    if (sku && !bySku.has(sku)) bySku.set(sku, product);
    // A variant is only named by its SKU: its product alone does not say which one.
    if (product.variant_name !== null) continue;
    const name = partyNameKey(product.name);
    byName.set(name, [...(byName.get(name) ?? []), product]);
  }
  return { bySku, byName };
}

type ProductIndex = ReturnType<typeof productIndex>;
const candidatesOf = (line: Line, { bySku, byName }: ProductIndex): LayawayProduct[] => {
  if (line.sku) return [bySku.get(textKey(line.sku) as string) ?? []].flat();
  return line.product ? byName.get(partyNameKey(line.product)) ?? [] : [];
};

/** What a row names, also when Vendix does not have it; `null` = no product. */
const namedBy = (line: Line, index: ProductIndex): string | null =>
  candidatesOf(line, index)[0]?.key ?? (line.sku ? `s:${textKey(line.sku)}` : line.product ? `n:${partyNameKey(line.product)}` : null);

/** The product of a row, or why it has none. */
function productOf(line: Line, index: ProductIndex): LayawayProduct | null {
  const fail = (code: string, message: string): null => {
    line.issues.push(issue(line.sku ? 'product_sku' : 'product_name', code, message));
    return null;
  };
  const label = line.sku ?? (line.product as string);
  const named = candidatesOf(line, index);
  const found = named.length === 1 ? named[0] : undefined;
  if (!found) {
    if (named.length > 1) return fail('product_ambiguous', `Hay ${named.length} productos que se llaman «${label}»: escribe el SKU.`);
    return fail('product_missing', `El producto «${label}» no existe en Vendix: agrega la hoja de productos a esta importación, o créalo en Productos.`);
  }
  if (found.by_variant) return fail('variant_required', `«${found.name}» se vende por variantes: escribe el SKU de la que está apartada.`);
  if (found.never_sold) return fail('product_not_for_sale', `«${found.name}» es un insumo o de uso interno: no se puede apartar.`);
  return found;
}

type Part = Line['part'];
const hasPart = ({ part }: Line): boolean => !!(part.number || part.date || part.amount);

/**
 * Both rows speak of the same installment. The number and the date say which
 * one it is; its value only when neither has them.
 */
function sameInstallment(a: Part, b: Part): boolean {
  const number = a.number && b.number ? nameKey(a.number) === nameKey(b.number) : null;
  const date = a.date && b.date ? a.date === b.date : null;
  if (number !== null || date !== null) return number !== false && date !== false;
  return !(a.number || a.date || b.number || b.date) && !!a.amount && !!b.amount && a.amount.eq(b.amount);
}

/** The rows of each installment; the ones without any go apart. */
function byInstallment(lines: readonly Line[]): { parts: Line[][]; loose: Line[] } {
  const parts: Line[][] = [];
  const loose: Line[] = [];
  for (const line of lines) {
    if (!hasPart(line)) loose.push(line);
    else {
      const known = parts.find((rows) => rows.some((l) => sameInstallment(l.part, line.part)));
      if (known) known.push(line);
      else parts.push([line]);
    }
  }
  return { parts, loose };
}

/**
 * A unit cancelled beside others leaves in its installment only the ones that
 * go on there: one more of that product anywhere else may be the cancelled
 * one. Returns those rows, all of them of the same product as `out`.
 */
function mayBeCancelled(out: Line, whole: readonly Line[], index: ProductIndex): Line[] {
  const product = namedBy(out, index);
  if (product === null) return [];
  const { parts, loose } = byInstallment(whole);
  const of = (rows: readonly Line[]): Line[] => rows.filter((l) => !isCancelled(l) && !isOver(l) && namedBy(l, index) === product);
  const units = (rows: readonly Line[]): Decimal => sumOf(rows.map((l) => l.quantity ?? D(1)));
  const more = (rows: readonly Line[], than: readonly Line[]): boolean => rows.length > than.length || units(rows).gt(units(than));
  const own = parts.find((rows) => rows.includes(out));
  // Only a number, or nothing: it is of no installment, and what counts is the one that says most.
  const by_installment = !!own && !!(out.part.date || out.part.amount);
  const sure = by_installment
    ? of(own as Line[]).filter(isStated)
    : parts.map((rows) => of(rows).filter(isStated)).reduce<Line[]>((most, rows) => (more(rows, most) ? rows : most), []);
  // Without installment, a row is another unit: it is in doubt only when it does not say its status.
  return [...parts.map(of).filter((rows) => more(rows, sure)).flat(), ...of(loose).filter((l) => !isStated(l))];
}

/** One thing that is set aside, as its rows write it. */
interface Article {
  line: Line;
  /** Every row that names it. */
  rows: Line[];
  product: LayawayProduct;
  quantity: Decimal | null;
  unit_price: Decimal | null;
}

const equal = (a: Decimal | null, b: Decimal | null): boolean => (a === null || b === null ? a === b : a.eq(b));
const fits = (a: Decimal | null, b: Decimal | null): boolean => a === null || b === null || a.eq(b);

/**
 * The articles of one product. Rows of DIFFERENT installments repeat the same
 * thing, also with the quantity or the price only in the first one; two rows
 * of the same installment, or one without installment, are two of them. Where
 * the file does not let it be known, the row says how it was read.
 */
function articlesOf(rows: readonly Article[], total: Decimal): Article[] {
  const known = new Map(rows.map((r) => [r.line, r]));
  const { parts, loose } = byInstallment(rows.map((r) => r.line));
  const out: Article[] = [];
  const doubts: Line[] = [];
  for (const part of parts) {
    const free = new Set(out);
    let left = part.map((line) => known.get(line)!);
    // The one written the same first, then the one with an empty cell, then the one that says something else.
    const ways: ((a: Article, b: Article) => boolean)[] = [
      (a, b) => equal(a.quantity, b.quantity) && equal(a.unit_price, b.unit_price),
      (a, b) => fits(a.quantity, b.quantity) && fits(a.unit_price, b.unit_price),
      () => true,
    ];
    ways.forEach((matches, way) => {
      left = left.filter((row) => {
        const same = [...free].find((a) => matches(a, row));
        if (!same) return true;
        free.delete(same);
        // What is still here is what the row that goes on says, not the one that ended.
        const [first, then] = same.rows.every(hasEnded) && !hasEnded(row.line) ? [row, same] : [same, row];
        [same.quantity, same.unit_price] = [first.quantity ?? then.quantity, first.unit_price ?? then.unit_price];
        same.rows = [...same.rows, row.line];
        if (way === 2) doubts.push(row.line);
        return false;
      });
    });
    out.push(...left.map((row) => ({ ...row })));
  }
  const articles = [...out, ...loose.map((line) => ({ ...known.get(line)! }))];
  const units = sumOf(articles.map((a) => a.quantity ?? D(1)));
  const { name } = rows[0].product;
  const say = (line: Line, why: string, otherwise: string): void => {
    line.issues.push(issue('product_sku', 'items_repeated', `${why}: del plan se ${units.eq(1) ? 'aparta 1 unidad' : `apartan ${units.toNumber().toLocaleString('es-CO')} unidades`} de «${name}». ${otherwise}`, 'warning'));
  };
  const worth = (list: readonly Article[]): Decimal | null =>
    list.every((a) => a.unit_price) ? sumOf(list.map((a) => (a.unit_price as Decimal).times(a.quantity ?? 1))) : null;
  if (doubts.length > 0) {
    say(doubts[0], `«${name}» se repite en otra cuota con otra cantidad u otro precio, y lo tomamos como el mismo artículo`, 'Si son artículos distintos, escríbelos en la misma cuota.');
  } else if (articles.length < rows.length && worth(rows)?.eq(total) && !worth(articles)?.eq(total)) {
    say(rows.find((r) => !articles.some((a) => a.line === r.line))!.line, `«${name}» se repite en varias cuotas y lo tomamos como el mismo artículo, pero sumando cada fila da el total del plan`, 'Si son artículos distintos, escríbelos en la misma cuota.');
  } else if (loose.length > 0 && parts.length > 1) {
    say(loose[0], `«${name}» viene en una fila sin cuota y también en las cuotas, y lo tomamos como artículos distintos`, 'Si es el mismo, quita el producto de la fila sin cuota.');
  } else {
    // Two rows written the same are two units; one that only lacks a cell may be the same one again.
    const written = articles.map((a) => known.get(a.line)!);
    const cells = (a: Article): number => [a.quantity, a.unit_price].filter(Boolean).length;
    const again = written.find((a) => written.some((b) => cells(a) < cells(b) && fits(a.quantity, b.quantity) && fits(a.unit_price, b.unit_price)));
    if (again) say(again.line, `«${name}» se repite en una fila que no trae su cantidad o su precio, y lo tomamos como otro artículo`, 'Si es el mismo, quita esta fila.');
  }
  return articles;
}

const deliveredIssue = (name: string): ImportRowIssue =>
  issue('status', 'plan_line_delivered', `Esta fila dice que ya terminó o se entregó, pero el plan ${name} sigue vigente: quítala y deja en el plan solo lo que falta por entregar, o corrige su estado.`);

/** What is set aside, adding up to the total of the plan. */
function itemsOf(lines: readonly Line[], total: Decimal, index: ProductIndex, name: string): LayawayItem[] {
  const known = lines.filter((l) => l.sku || l.product);
  if (known.length === 0) {
    lines[0].issues.push(issue('product_sku', 'required', 'Falta el producto apartado: escribe su SKU o su nombre.'));
    return [];
  }
  const byProduct = new Map<string, Article[]>();
  for (const line of known) {
    const product = productOf(line, index);
    if (!product) continue;
    const { quantity, unit_price } = line;
    if (quantity && (!quantity.isInteger() || quantity.lte(0) || quantity.gt(2_147_483_647))) {
      line.issues.push(issue('quantity', 'invalid_quantity', 'La cantidad debe ser un número entero mayor que cero.'));
      continue;
    }
    byProduct.set(product.key, [...(byProduct.get(product.key) ?? []), { line, rows: [line], product, quantity, unit_price }]);
  }
  const articles = [...byProduct.values()].flatMap((rows) => articlesOf(rows, total));
  // A unit that only rows already ended name is not here any more: it is never set aside without asking.
  // With another error in the plan, that one goes first.
  for (const { line, product } of failed(lines) ? [] : articles.filter((a) => a.rows.every(hasEnded))) {
    if (isOver(line)) line.issues.push(deliveredIssue(name));
    else {
      const only = articles.every((a) => a.rows.every(hasEnded));
      line.issues.push(issue('status', 'plan_status_unclear', only
        ? `«${product.name}» solo viene en esta fila cancelada del plan ${name}: si solo se canceló la cuota, escribe «Pagada» o repite el producto en la cuota que sigue; si se canceló el producto, quita la fila y escribe en las demás el que sigue apartado.`
        : `«${product.name}» viene aparte en esta fila cancelada del plan ${name}: si se canceló el producto, quita la fila; si solo es la cuota, déjala sin producto.`));
    }
  }
  const items = articles
    .sort((a, b) => lines.indexOf(a.line) - lines.indexOf(b.line))
    .map(({ line, product, quantity, unit_price }) => ({ line, product, quantity: quantity?.toNumber() ?? 1, unit_price }));
  for (const { line, product, quantity } of items) {
    if (product.price_units <= 1) continue;
    line.issues.push(issue('quantity', 'stock_unit_quantity', `El precio de «${product.name}» cubre ${product.price_units.toLocaleString('es-CO')} unidades de inventario: se apartan ${quantity.toLocaleString('es-CO')} unidades de inventario. Revisa la cantidad.`, 'warning'));
  }
  if (items.length === 0) return [];
  const priced = items.map((i) => (i.unit_price ?? i.product.price).times(i.quantity));
  const written = items.every((i) => i.unit_price !== null);
  const subtotals = share(total, priced);
  if (written && !sumOf(priced).eq(total)) {
    lines[0].issues.push(issue('total', 'items_total', `Los productos suman ${money(sumOf(priced))} y el plan ${money(total)}: se respeta el total del plan.`, 'warning'));
  }
  if (!written && items.length > 1) {
    lines[0].issues.push(issue('unit_price', 'items_shared', 'Falta el precio de algún producto: el total del plan se reparte según el precio de cada uno en Vendix.', 'warning'));
  }
  return items.map(({ product, quantity, unit_price }, i) => ({
    product,
    quantity,
    unit_price: written ? (unit_price as Decimal) : cents(subtotals[i].div(quantity)),
    subtotal: subtotals[i],
  }));
}

/** What is still owed, by its dates: it adds up to `pending`, or says why it does not. */
function installmentsOf(lines: readonly Line[], pending: Decimal, paid: Decimal): LayawayInstallment[] {
  if (pending.isZero()) return [];
  const [head] = lines;
  const wrong = (line: Line, field: string, code: string, message: string): [] => {
    line.issues.push(issue(field, code, message));
    return [];
  };
  const parts = new Map<string, Line>();
  for (const line of lines) {
    const { number, date, amount } = line.part;
    if (!date && !amount) continue;
    // The same installment beside each product of the plan.
    parts.set(`${number ?? ''}|${date ?? ''}|${amount ?? ''}`, line);
  }
  const listed = [...parts.values()];
  if (listed.length === 0) return wrong(head, 'installment_date', 'required', `Falta la fecha de la próxima cuota: el plan debe ${money(pending)}.`);

  const count = lines.find((l) => l.count)?.count ?? null;
  if (count && (!count.isInteger() || count.lte(0) || count.gt(MAX_INSTALLMENTS))) {
    return wrong(head, 'installments_pending', 'invalid_quantity', `Las cuotas pendientes deben ser un número entero entre 1 y ${MAX_INSTALLMENTS}.`);
  }
  if (listed.length === 1) {
    const [line] = listed;
    const { date, amount, paid: own } = line.part;
    if (!date) return wrong(line, 'installment_date', 'required', 'Falta la fecha de la cuota.');
    const each = amount?.gt(0) ? amount : null;
    const rest = each ? each.minus(own ?? ZERO) : null;
    // Paid whole: the next one is the one after it.
    const settled = !!rest?.isZero();
    const first = settled ? each : rest;
    if (first?.isNegative()) return wrong(line, 'installment_paid', 'installment_overpaid', 'Lo abonado de la cuota es más que su valor.');
    // «Valor cuota» $60.000 and $180.000 owed are three of them.
    const many = count?.toNumber() ?? (each && each.lt(pending) ? pending.minus(first?.gt(0) ? first : ZERO).div(each).ceil().plus(first?.gt(0) ? 1 : 0).toNumber() : 1);
    if (many > MAX_INSTALLMENTS) return wrong(line, 'installment_amount', 'too_many_installments', `Con cuotas de ${money(each as Decimal)} serían ${many} para pagar ${money(pending)}: revisa el valor de la cuota.`);
    const written = lines.find((l) => l.frequency)?.frequency ?? null;
    const step = stepOf(written);
    if (many > 1 && !step) {
      line.issues.push(issue('frequency', 'frequency_monthly', `${written ? `No entendimos «${written}»` : 'No dice cada cuánto se paga'}: las ${many} cuotas quedan mensuales desde el ${formatDay(date)}. Puedes cambiarlas en el plan.`, 'warning'));
    }
    const dates = Array.from({ length: many }, (_, i) => stepAfter(date, step ?? { months: 1 }, i + (settled ? 1 : 0)));
    let amounts: Decimal[] | null = null;
    if (each && many > 1) {
      const before = [first as Decimal, ...Array.from({ length: many - 2 }, () => each)];
      const last = pending.minus(sumOf(before));
      if (last.gt(0) && last.lte(each)) amounts = [...before, last];
      else line.issues.push(issue('installment_amount', 'installments_shared', `${many} cuotas de ${money(each)} no suman ${money(pending)}: lo que debe se reparte en partes iguales.`, 'warning'));
    } else if (each && !(first as Decimal).eq(pending)) {
      line.issues.push(issue('installment_amount', 'installments_shared', `La cuota se ajusta a lo que debe el plan: ${money(pending)}.`, 'warning'));
    }
    amounts ??= share(pending, Array.from({ length: many }, () => D(1)));
    return dates.map((d, i) => ({ date: d, amount: amounts[i] })).filter((i) => i.amount.gt(0));
  }

  const own: LayawayInstallment[] = [];
  for (const line of listed) {
    const { date, amount, paid: settled } = line.part;
    // Its row says it is paid or cancelled, not the plan: the other ones are current.
    if (['paid', 'cancelled', 'over'].includes(line.status.kind)) continue;
    if (!amount) return wrong(line, 'installment_amount', 'required', 'Falta el valor de la cuota.');
    const left = amount.minus(settled ?? ZERO);
    if (left.isNegative()) return wrong(line, 'installment_paid', 'installment_overpaid', 'Lo abonado de la cuota es más que su valor.');
    if (left.isZero()) continue;
    if (!date) return wrong(line, 'installment_date', 'required', 'Falta la fecha de la cuota.');
    own.push({ date, amount: left });
  }
  own.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  let over = sumOf(own.map((i) => i.amount)).minus(pending);
  if (over.isNegative()) {
    return wrong(head, 'installment_amount', 'installments_total', `Las cuotas que faltan suman ${money(sumOf(own.map((i) => i.amount)))} y el plan debe ${money(pending)}: corrige las cuotas o el saldo.`);
  }
  if (over.gt(paid)) {
    return wrong(head, 'installment_amount', 'installments_total', `Las cuotas suman ${money(over.plus(pending))}: son más que lo que debe el plan (${money(pending)}) y lo ya abonado no explica la diferencia.`);
  }
  // The file lists them whole: what is paid takes the first ones down.
  if (over.gt(0)) head.issues.push(issue('installment_amount', 'installments_paid_first', `Las cuotas suman ${money(over.plus(pending))} y el plan debe ${money(pending)}: lo abonado cubre las primeras y entra lo que falta.`, 'warning'));
  return own.flatMap((i) => {
    const taken = Prisma.Decimal.min(over, i.amount);
    over = over.minus(taken);
    return i.amount.gt(taken) ? [{ ...i, amount: i.amount.minus(taken) }] : [];
  });
}

/** The figure every row of the plan writes, once. */
function oneFigure(lines: readonly Line[], key: 'total' | 'paid' | 'pending', label: string, name: string): Decimal | null {
  const written = lines.filter((l) => l[key] !== null);
  const other = written.find((l) => !(l[key] as Decimal).eq(written[0][key] as Decimal));
  if (!other) return written[0]?.[key] ?? null;
  other.issues.push(issue(key, 'plan_figures_differ', `Las filas del plan ${name} no tienen el mismo valor en ${label}: escribe en todas el del plan completo.`));
  return written[0][key];
}

export function planLayaways(input: LayawayPlanInput): LayawayPlan {
  const { decisions, cutoff } = input;
  const cards: ImportTargetCard[] = [];
  const table_errors: string[] = [];
  const rows = new Map<number, LayawayOutcome>();
  let drafts: LayawayDraft[] = [];
  let unseen: ImportTargetCard | null = null;
  const leaveOut = (ids: readonly number[], code: string, message: string, field?: string): void => {
    ids.forEach((id) => rows.set(id, { action: 'skip', issues: [issue(field, code, message, 'warning')] }));
  };
  /** The outcome of the rows of a plan: one that is wrong stops the others. */
  const settle = (lines: readonly Line[], name: string): boolean => {
    const wrong = failed(lines);
    for (const line of lines) {
      const rest = wrong && !line.issues.some((i) => i.severity === 'error');
      rows.set(line.row.id, {
        action: wrong ? 'error' : 'create',
        issues: rest ? [...line.issues, issue(undefined, 'plan_incomplete', `El plan ${name} no se carga: tiene un error en otra de sus filas.`)] : line.issues,
      });
    }
    return wrong;
  };
  const finish = (): LayawayPlan => {
    const total = sumOf(drafts.map((d) => d.paid));
    if (table_errors.length > 0) {
      const live = [...rows.values()].filter((r) => r.action !== 'skip');
      const loading = live.filter((r) => r.action === 'create');
      for (const row of loading.length > 0 ? loading : live.slice(0, 1)) {
        row.issues.push(...table_errors.map((m) => issue(undefined, 'opening_table', m)));
        row.action = 'error';
      }
    }
    const open = cards.filter((c) => c === unseen || !c.options.some((o) => o.value === decisions[c.kind]));
    const late = sumOf(drafts.filter((d) => d.start_date > cutoff.date).map((d) => d.paid));
    return { rows, drafts: table_errors.length > 0 ? [] : drafts, cards, pending: open[0] ?? null, unanswered: open.map((c) => c.kind), table_errors, total, late };
  };
  if (input.accounting_excluded) {
    leaveOut(input.rows.map((r) => r.id), 'excluded_by_decision', 'No se carga: elegiste no cargar las tablas contables de esta importación.');
    return finish();
  }

  const plans = new Map<string, Line[]>();
  for (const row of input.rows) {
    if (input.kept_out?.has(row.id)) {
      leaveOut([row.id], 'excluded_by_decision', 'No se carga: quedó por fuera al revisar la importación.');
      continue;
    }
    const line = readLine(row);
    const key = line.number ? `n:${partyNameKey(line.number)}` : `r:${row.id}`;
    plans.set(key, [...(plans.get(key) ?? []), line]);
  }
  /** Rows somebody took out of each plan: without a number, a row is a plan by itself. */
  const taken_out = new Map<string, number[]>();
  for (const { data, row_number } of input.excluded_rows ?? []) {
    const number = text(data?.plan_number)?.slice(0, 60);
    if (number) taken_out.set(partyNameKey(number), [...(taken_out.get(partyNameKey(number)) ?? []), row_number]);
  }

  const { byDigits, byName } = partyIndex(input.parties);
  const index = productIndex(input.products);
  const missing = new Map<string, { label: string; rows: number[] }>();
  for (const whole of plans.values()) {
    const ids = whole.map((l) => l.row.id);
    const stated = whole.filter(isStated);
    const unstated = whole.filter((l) => !isStated(l));
    const is_part = (l: Line): boolean => !!(l.part.date || l.part.amount);
    const beside = (l: Line, others: readonly Line[]): boolean => others.some((o) => sameInstallment(o.part, l.part));
    // An installment with no status beside another that has it: the status is of that row, not of the plan.
    const by_row = unstated.some((l) => is_part(l) && !beside(l, stated));
    const name = whole[0].number ? `«${whole[0].number}»` : 'de esta fila';
    const owes = whole.some((l) => l.pending?.gt(0) || (l.total && l.paid && l.total.gt(l.paid)));
    if (stated.length > 0 && stated.every(isCancelled) && !(by_row && owes)) {
      if (unstated.length === 0) {
        leaveOut(ids, 'plan_cancelled', `No se carga: el plan está ${/anul/i.test(stated[0].written_status ?? '') ? 'anulado' : 'cancelado'}${owes ? ', aunque traiga saldo' : ''}. Solo entran los planes vigentes.`, 'status');
        continue;
      }
      // The plan, or only that row? Nobody leaves out a current plan by guessing.
      unstated.forEach((l) => l.issues.push(issue('status', 'plan_status_unclear', `El plan ${name} tiene ${stated.length === 1 ? 'una fila cancelada' : 'filas canceladas'} y esta no trae estado: escribe «Vigente» si sigue, o «Cancelado» si todo el plan lo está.`)));
      settle(whole, name);
      continue;
    }
    // The same, installment by installment: in a file with one row for each, the doubt is of the rows that share it.
    const [cancelled, over, current] = [whole.filter(isCancelled), whole.filter(isOver), stated.filter((l) => !isCancelled(l) && !isOver(l))];
    const unclear = (l: Line, was: 'cancelada' | 'entregada o terminada'): void => {
      l.issues.push(issue('status', 'plan_status_unclear', `El plan ${name} tiene una fila ${was} y esta no trae estado: escribe «Vigente» si sigue apartado, o «${was === 'cancelada' ? 'Cancelado' : 'Entregado'}» si también lo está.`));
    };
    const doubtful = unstated.filter((l) => !beside(l, current) && beside(l, [...cancelled, ...over]));
    if (doubtful.length > 0) {
      doubtful.forEach((l) => unclear(l, beside(l, cancelled) ? 'cancelada' : 'entregada o terminada'));
      settle(whole, name);
      continue;
    }
    // A cancelled product of a plan that goes on: neither it nor its figures count. In its own installment, what is cancelled is the installment.
    const live = whole.filter((l) => !isCancelled(l));
    const out = whole.filter((l) => isCancelled(l) && (!is_part(l) || beside(l, live.filter(isStated))));
    leaveOut(out.map((l) => l.row.id), 'plan_line_cancelled', 'No se carga: esta fila está cancelada o anulada; el resto del plan sí entra.', 'status');
    // What was left out comes back with no status, or that row had no installment and may speak of the whole plan: nobody guesses.
    const again = out.map((o) => ({ o, rows: mayBeCancelled(o, whole, index) })).filter(({ rows: found }) => found.length > 0);
    const back = unstated.filter((l) => again.some(({ rows: found }) => found.includes(l)) || (current.length === 0 && out.some((o) => !is_part(o))));
    if (back.length > 0 || again.length > 0) {
      for (const l of back) {
        const elsewhere = again.some(({ o, rows: found }) => is_part(o) && hasPart(l) && found.includes(l) && !sameInstallment(o.part, l.part));
        if (!elsewhere) unclear(l, 'cancelada');
        else l.issues.push(issue('status', 'plan_status_unclear', `El plan ${name} tiene «${l.product ?? l.sku}» cancelado en otra cuota y esta fila no trae estado: escribe «Vigente» en las dos si sigue apartado, o «Cancelado» si también lo está.`));
      }
      // Every row says its status and they do not agree.
      for (const { o, rows: found } of again.filter(({ rows: all }) => all.every(isStated))) {
        o.issues.push(issue('status', 'plan_status_unclear', `«${o.product ?? o.sku}» está cancelado en esta fila, pero otra cuota del plan ${name} trae más unidades vigentes (fila ${list(found.map((l) => String(l.row.row_number)))}): escribe «Cancelado» también allá, o «Vigente» aquí si sigue apartado.`));
      }
      out.forEach((l) => rows.delete(l.row.id));
      settle(whole, name);
      continue;
    }
    const lines = whole.filter((l) => !out.includes(l));
    const named = new Set(live.flatMap((l) => candidatesOf(l, index)).map((p) => p.key));
    for (const line of lines.filter(isCancelled)) {
      const [product] = candidatesOf(line, index);
      if (!product || named.size === 0 || named.has(product.key)) continue;
      line.issues.push(issue('status', 'plan_status_unclear', `«${product.name}» solo viene en filas canceladas del plan ${name}: si se canceló el producto, quita esta fila; si solo es la cuota, escribe «Pagada».`));
    }
    const [head] = lines;
    const own = lines.map((l) => l.row.id);

    const total = oneFigure(lines, 'total', 'Total del plan', name);
    let paid = oneFigure(lines, 'paid', 'Abonado', name);
    let pending = oneFigure(lines, 'pending', 'Saldo del plan', name);
    if (!total && !failed(lines)) head.issues.push(issue('total', 'required', 'Falta el total del plan.'));
    else if (total?.isZero()) head.issues.push(issue('total', 'invalid_amount', 'El total del plan debe ser mayor que cero.'));
    if (total && !failed(lines)) {
      if (paid === null && pending === null) head.issues.push(issue('paid', 'required', 'Falta lo abonado o el saldo del plan. Si no ha pagado nada, escribe 0.'));
      else if ((paid ?? ZERO).gt(total)) head.issues.push(issue('paid', 'paid_over_total', `Lo abonado (${money(paid as Decimal)}) es más que el total del plan (${money(total)}).`));
      else if ((pending ?? ZERO).gt(total)) head.issues.push(issue('pending', 'pending_over_total', `El saldo (${money(pending as Decimal)}) es más que el total del plan (${money(total)}).`));
      else if (paid && pending && !paid.plus(pending).eq(total)) {
        head.issues.push(issue('pending', 'plan_total', `Lo abonado (${money(paid)}) y el saldo (${money(pending)}) suman ${money(paid.plus(pending))}, no el total del plan (${money(total)}).`));
      }
    }
    paid ??= total && pending ? total.minus(pending) : ZERO;
    pending ??= total ? total.minus(paid) : ZERO;

    // Delivered or finished: it goes to the archive, unless it still owes.
    const states = lines.filter(isStated);
    if (states.length > 0 && states.every(isOver) && !(by_row && pending.gt(0))) {
      // Another installment of what was handed over says nothing new; another product may still be here.
      const handed = (l: Line): boolean => states.some((o) => namedBy(o, index) === namedBy(l, index) && hasPart(o) && hasPart(l));
      lines.filter((l) => !isStated(l) && namedBy(l, index) !== null && !handed(l)).forEach((l) => unclear(l, 'entregada o terminada'));
      if (!failed(lines) && pending.isZero()) {
        leaveOut(own, 'plan_ended', 'No se carga: el plan ya terminó. Solo entran los planes vigentes.', 'status');
        continue;
      }
      if (pending.gt(0)) head.issues.push(issue('status', 'plan_ended_owing', `El plan dice que ya terminó, pero debe ${money(pending)}: corrige el estado o el saldo.`));
    } else {
      // Already handed over beside what is still set aside: setting it aside again would take a unit that is gone.
      const going = states.filter((l) => !isOver(l));
      const here = new Set(live.filter((l) => !isOver(l)).map((l) => namedBy(l, index)).filter((key) => key !== null));
      const gone = (l: Line): boolean => here.size > 0 && namedBy(l, index) !== null && !here.has(namedBy(l, index) as string);
      for (const line of states.filter(isOver)) {
        if (gone(line) || !is_part(line) || beside(line, going)) line.issues.push(deliveredIssue(name));
        else line.issues.push(issue('status', 'plan_line_delivered', `Esta cuota dice que ya terminó o se entregó, pero otra del plan ${name} sigue: el plan entra como vigente y aparta su producto. Si ya se entregó, escribe «Entregado» en todas sus filas o quítalas.`, 'warning'));
      }
    }

    const who = lines.find((l) => l.tax_id || l.name);
    const tax_id = lines.find((l) => l.tax_id)?.tax_id ?? null;
    const called = lines.find((l) => l.name)?.name ?? null;
    const ref = partyRef(tax_id, called);
    const other = lines.find((l) => (l.tax_id && partyRef(l.tax_id, null) !== partyRef(tax_id, null)) || (!l.tax_id && !tax_id && l.name && partyRef(null, l.name) !== ref));
    if (other) other.issues.push(issue('party_name', 'plan_two_customers', `El plan ${name} tiene dos clientes distintos: revisa el número del plan.`));
    const found = matchParty(tax_id, called, byDigits, byName);
    if (!who) head.issues.push(issue('party_tax_id', 'required', 'Falta el cliente: escribe su documento o su nombre.'));
    else if (found.length > 1) {
      head.issues.push(issue('party_name', 'party_ambiguous', tax_id
        ? `Hay ${found.length} clientes con ese dato: revisa en Clientes cuál es y corrige el documento del otro.`
        : `Hay ${found.length} clientes con ese dato: escribe el documento.`));
    }
    const items = total ? itemsOf(lines, total, index, name) : [];
    const installments = failed(lines) ? [] : installmentsOf(lines, pending, paid);
    const start = lines.find((l) => l.start)?.start ?? null;
    if (start && start > cutoff.date && paid.gt(0)) {
      const later = `el plan empezó el ${formatDay(start)}, después del corte (${formatDay(cutoff.date)})`;
      if (!input.posts && !failed(lines)) {
        leaveOut(own, STARTED_AFTER_CUTOFF, `No se carga: ${later}, y tu contabilidad a esa fecha no puede incluir lo abonado. Corrige la fecha de corte.`, 'start_date');
        continue;
      }
      head.issues.push(issue('start_date', STARTED_AFTER_CUTOFF, `Ojo: ${later}. Su asiento queda con la fecha de corte.`, 'warning'));
    }

    for (const line of lines.filter((l) => !l.status.known)) {
      line.issues.push(issue('status', 'status_unknown', `No reconocimos el estado «${line.written_status}»: el plan entra como vigente y aparta su producto. Si ya no lo está, escribe «Entregado» o «Cancelado», o quita la fila.`, 'warning'));
    }
    const gone = head.number ? taken_out.get(partyNameKey(head.number)) ?? [] : [];
    if (gone.length > 0) {
      head.issues.push(issue('plan_number', 'plan_rows_left_out', `${gone.length === 1 ? `La fila ${gone[0]} del plan ${name} quedó por fuera` : `${gone.length} filas del plan ${name} quedaron por fuera (${list(gone.map(String))})`}: el plan entra con su total completo y solo con los productos y las cuotas de las demás filas.`, 'warning'));
    }
    if (settle(lines, name)) continue;
    const late = installments.filter((i) => i.date < input.today).length;
    if (late > 0) head.issues.push(issue('installment_date', 'installments_overdue', `${late === 1 ? '1 cuota ya venció: entra vencida' : `${late} cuotas ya vencieron: entran vencidas`}, sin avisarle al cliente.`, 'warning'));
    if (pending.isZero()) head.issues.push(issue('pending', 'plan_paid', 'El plan ya está pagado y falta entregarlo: termínalo con «Completar» en Planes separe.', 'warning'));
    if (found.length === 0) {
      const known = missing.get(ref) ?? { label: called ?? (tax_id as string), rows: [] };
      known.rows.push(...own);
      missing.set(ref, known);
    }
    const [party] = found;
    const customer_name = called ?? party?.names.find((n) => n.trim()) ?? '';
    drafts.push({
      row_ids: own,
      number: head.number,
      label: `${head.number ? `«${head.number}» de ` : 'el de '}${customer_name || tax_id}`,
      customer_id: party?.id ?? null,
      customer_ref: ref,
      customer_name,
      customer_tax_id: party?.tax_id ?? tax_id,
      items,
      total: total as Decimal,
      paid,
      pending,
      installments,
      start_date: start ?? cutoff.date,
    });
  }

  // The keys always count: each payment and the delivery move that account (PERLA-O6 a).
  if (!input.without_chart) table_errors.push(...input.broken_accounts.map((a) => mappingError(a.label, a.configured_code)));
  // Without entries neither the period nor its date are used.
  if (input.posts && drafts.some((d) => d.paid.gt(0))) {
    if (input.not_ready.length > 0) {
      const why = input.not_ready.map((m) => m.message);
      cards.push({ kind: 'fiscal_not_ready', impact: 'high', message: `Antes de cargar contabilidad: ${why.join(' ')}`, options: [], details: { missing: why } });
    }
    if (cutoff.error) table_errors.push(cutoff.error);
    if (cutoff.card) cards.push(cutoff.card);
  }

  const stillLoads = () => { drafts = drafts.filter((d) => d.row_ids.every((id) => rows.get(id)?.action === 'create')); };
  if (missing.size > 0) {
    cards.push(missingPartiesCard(missing, rows, decisions.relation, PARTY, 'planes', (issues) => ({ action: 'skip', issues })));
    stillLoads();
  }
  loadedBefore(input, drafts, cards, leaveOut, (card) => { unseen = card; });
  stillLoads();
  withoutStock(input, drafts, rows, cards, leaveOut);
  stillLoads();
  return finish();
}

const keysOf = (draft: LayawayDraft): string[] => draft.items.map((i) => i.product.key);
const sameKeys = (a: readonly string[], b: readonly string[]): boolean => new Set(a).size === new Set([...a, ...b]).size && new Set(b).size === new Set(a).size;

/** Plans the store already has, or two of the file: only a typed answer loads them again. */
function loadedBefore(input: LayawayPlanInput, drafts: readonly LayawayDraft[], cards: ImportTargetCard[], leaveOut: (ids: readonly number[], code: string, message: string) => void, mark: (card: ImportTargetCard) => void): void {
  const twins: LayawayTwin[] = [
    ...input.twins,
    ...(input.ahead ?? []).map((d) => ({ ...d, products: keysOf(d), label: 'viene en otra hoja de esta importación' })),
  ];
  const again: { draft: LayawayDraft; twin: string }[] = [];
  const own: LayawayTwin[] = [];
  for (const draft of drafts) {
    const same = [...twins, ...own].find((t) => {
      const customer = t.customer_id !== null && draft.customer_id !== null ? t.customer_id === draft.customer_id : t.customer_ref === draft.customer_ref;
      if (!customer) return false;
      if (t.number && draft.number) return partyNameKey(t.number) === partyNameKey(draft.number);
      return t.total.eq(draft.total) && t.paid.eq(draft.paid) && sameKeys(t.products, keysOf(draft));
    });
    if (same) again.push({ draft, twin: same.label });
    own.push({ ...draft, products: keysOf(draft), label: 'viene en otra fila del archivo' });
  }
  if (again.length === 0) return;
  // As the file writes them: the customer of the preview may not exist yet, and has their id at the load.
  const keys = [...new Set(again.map(({ draft: d }) => markOf([d.customer_ref, d.number ?? '', d.total.toFixed(2), d.paid.toFixed(2), d.items[0]?.product.sku ?? ''])))].sort();
  const one = again.length === 1;
  const card: ImportTargetCard = {
    kind: 'opening_double_count',
    impact: 'high',
    message: `${one ? '1 plan separe parece repetido' : `${again.length} planes separe parecen repetidos`}: ${list(again.map(({ draft, twin }) => `${draft.label} (${twin})`), 3)}. Cargarlo${one ? '' : 's'} aparta los productos y suma lo abonado dos veces`,
    options: [
      { value: OPENING_VALUES.exclude, label: one ? 'No cargar el repetido' : 'No cargar los repetidos', description: 'Lo que ya está queda como está; el resto de la tabla se carga.' },
      { value: OPENING_VALUES.load_anyway, label: 'Cargar igual', description: `Entiendo que ${one ? 'ese plan quedará' : 'esos planes quedarán'} dos veces.` },
    ],
    details: { accounts: keys.slice(0, MAX_LISTED), count: keys.length, plans: again.length },
    subject: markOf(keys),
  };
  cards.push(card);
  const seen = input.answered_repeats;
  const changed = !!seen && seen.mark !== card.subject && (keys.some((k) => !seen.keys.includes(k)) || seen.count > seen.keys.length);
  if (changed) mark(card);
  if (changed || input.decisions.opening_double_count !== OPENING_VALUES.exclude) return;
  for (const { draft, twin } of again) leaveOut(draft.row_ids, 'excluded_by_decision', `No se carga: ${draft.label} parece repetido (${twin}) y elegiste no cargar los repetidos.`);
}

/** A plan sets aside what it has: without enough units it waits for an answer, never a negative stock. */
function withoutStock(input: LayawayPlanInput, drafts: readonly LayawayDraft[], rows: ReadonlyMap<number, LayawayOutcome>, cards: ImportTargetCard[], leaveOut: (ids: readonly number[], code: string, message: string) => void): void {
  const left = new Map([...input.stock].map(([key, units]) => [key, [...units]]));
  /** Like the reservation: each line whole, from the location that has most. */
  const take = (items: readonly LayawayItem[]): { item: LayawayItem; available: number } | null => {
    const taken: [number[], number, number][] = [];
    for (const item of items) {
      if (!item.product.tracks) continue;
      const units = left.get(item.product.key) ?? [];
      const best = units.length === 0 ? 0 : Math.max(...units);
      if (best < item.quantity) {
        for (const [from, at, quantity] of taken) from[at] += quantity;
        return { item, available: Math.max(best, 0) };
      }
      const at = units.indexOf(best);
      units[at] -= item.quantity;
      taken.push([units, at, item.quantity]);
    }
    return null;
  };
  for (const { items } of input.ahead ?? []) take(items);
  const short = drafts.flatMap((draft) => {
    const lack = take(draft.items);
    return lack ? [{ draft, ...lack }] : [];
  });
  if (short.length === 0) return;
  const one = short.length === 1;
  const lacks = ({ item, available }: (typeof short)[number]): string => `aparta ${item.quantity.toLocaleString('es-CO')} de «${item.product.variant_name ?? item.product.name}» y hay ${available.toLocaleString('es-CO')} en una bodega de venta`;
  const leave = OPENING_VALUES.leave_out(short.map(({ draft, item, available }) => [draft.customer_ref, draft.number ?? '', item.product.sku ?? item.product.name, item.quantity, available].join('|')).sort());
  cards.push({
    kind: LAYAWAY_STOCK_KIND,
    impact: 'high',
    message: `No hay inventario para ${one ? '1 plan separe' : `${short.length} planes separe`}: ${list(short.map((s) => `${s.draft.label} ${lacks(s)}`), 3)}`,
    options: [
      { value: OPENING_VALUES.fix, label: 'Voy a corregir el inventario', description: 'Agrega la hoja de inventario a esta importación, o ajusta las existencias en Inventario y vuelve a revisar.' },
      { value: leave, label: one ? 'Dejar fuera ese plan' : 'Dejar fuera esos planes', description: 'No se cargan; el resto de la tabla sí. Nunca se aparta lo que no hay.' },
    ],
    details: { count: short.length, rows: short.reduce((n, s) => n + s.draft.row_ids.length, 0) },
  });
  for (const lack of short) {
    if (input.decisions[LAYAWAY_STOCK_KIND] === leave) {
      leaveOut(lack.draft.row_ids, 'excluded_by_decision', `No se carga: ${lacks(lack)}, y elegiste dejarlo fuera.`);
      continue;
    }
    for (const id of lack.draft.row_ids) rows.get(id)!.action = 'error';
    rows.get(lack.draft.row_ids[0])!.issues.push(issue('quantity', 'layaway_stock', `Sin inventario suficiente: el plan ${lacks(lack)}.`));
  }
}
