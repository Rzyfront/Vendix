import { headerKey } from '@common/ai-ingest/sheets/column-mapper';
import type { ImportDocumentAdjustmentKind } from '../../contracts/imports-contract';
import { printedAmount } from './document-figures';

/** What a printed label names: the total, a charge, a number of units. */

// ─── Labels of a total ──────────────────────────────────────────────────────

export type SummaryKind = 'total' | 'subtotal' | 'count' | ImportDocumentAdjustmentKind;

export const CARRIED =
  /^((van|vienen?|pasan?)( (a|de|en))?( la)?( (pagina|hoja|folio))?( (anterior|siguiente))?|sumas? y siguen?|suman y siguen|sumas? (anterior(es)?|que (vienen?|pasan?)))$/;

const SUMMARY_LABELS: readonly [SummaryKind, RegExp][] = [
  [
    'count',
    /^(total|numero|cantidad|cant)( total)?( de)? (unidades|unds?|cantidad(es)?|items?|articulos|lineas|productos|referencias|registros|piezas|cajas|bultos|paquetes|kilos|kg|peso)$/,
  ],
  // What a page carries to the next one: it is already in the lines above it.
  ['count', CARRIED],
  ['subtotal', /^(sub ?total( general)?|(total|valor) bruto|base gravable|((valor|gran) )?(total|neto)( \w+)? (antes de|sin) (iva|impuestos?))$/],
  ['tax', /^((total|valor|vr) )?(iva|inc|impuestos?|impoconsumo|impuesto al consumo|ibua|icui|(impuesto|inc|impoconsumo)( (a|de|al consumo de))?( las?)? bolsas?( plasticas?)?)$/],
  // What was already paid is taken off the total to pay, as a discount is.
  ['discount', /^((total|valor|vr) )?((descuentos?|dcto|dto)( (comercial(es)?|global(es)?|general(es)?|total(es)?))?|(menos )?(anticipos?|abonos?|pagos)( recibidos?| aplicados?| anteriores)?)$/],
  ['freight', /^((total|valor|vr) )?(fletes?|transporte|envio|domicilio)$/],
  // The debt of before, which «Total a pagar» adds to the invoice.
  ['charge', /^((total|valor|vr|mas) )?(saldo|deuda|cartera) (pendiente )?(anterior|vencid[oa])$/],
  ['charge', /^((total|valor|vr) )?(propinas?( (voluntaria|sugerida|incluida))?|servicio( voluntario)?|(cargo|recargo)( por| de)?( servicio| financiero)?|(otros )?cargos|recargos|seguro|empaques?|bolsas?|(ajuste|redondeo)( (al|a|por|de))?( la)?( peso| decena| centena| redondeo)?)$/],
  ['withholding', /^((total|valor|vr) )?(retenciones|retencion( en la fuente)?|rete ?(fuente|iva|ica)|retencion (de )?(iva|ica))$/],
];

/** «con IVA», «IVA incluido»: says how the total was made, not that it is another figure. */
const TAX_INCLUDED = /\b(con|mas|incluidos?|incluye|incl) (el )?(iva|impuestos?)\b|\b(iva|impuestos?) (incluidos?|incl)\b/g;
/** Words that name an amount. */
const AMOUNT_WORDS = new Set('gran grand total totales neto valor vr vlr v monto importe precio costo suma amount'.split(' '));
/** Words around them that still speak of the whole document. */
const DOCUMENT_WORDS = new Set(
  (
    'a al de del el en la las los por general final pagar cancelar facturado factura facturas venta ventas compra compras documento doc remision equivalente soporte invoice ' +
    'cuenta cobro recibo tiquete ticket orden pedido cotizacion operacion electronica no nro cop peso pesos colombianos moneda legal corriente m cte mcte'
  ).split(' '),
);
const PAYABLE = /\b(pagar|cancelar|due)\b/;
/** «Cuota a pagar», «Total a pagar USD», «IVA a pagar»: to pay, but not what the document is worth. */
const PAYS_ANOTHER = /\b(usd|dolar(es)?|eur|euros?|cuotas?|minimo|mora|interes(es)?|iva|inc|ica|impuestos?|rete\w*|proxim[oa])\b/;
/** «Total clientes», «Total descuentos especiales»: a total of something else than the lines. */
const COUNTS_ANOTHER =
  /\b(impoconsumo|descuentos?|dctos?|anticipos?|abon\w+|pagad[oa]s?|recibido|cambio|unidades|unds?|cantidad(es)?|items?|articulos|lineas|productos|referencias|registros|clientes|proveedores|empleados|personas|kilos|kg|puntos|horas|dias|cajas|bultos|piezas|paquetes|fletes?|envios?|domicilios?|transporte|propinas?|servicios?|seguro|cargos|debitos?|creditos?|paginas?|hojas?)\b/;

export const labelKey = (label: string): string =>
  headerKey(label.replace(/\d+(?:[.,]\d+)?\s*%/g, ' ').replace(/\+/g, ' mas ')).replace(/\b\d+\b/g, ' ').replace(/\s+/g, ' ').trim();

/**
 * «Valor total neto a pagar COP»: each document names its total its own way,
 * so it is recognized by its words, whatever their order. One word that is
 * not of the document («Total cartera», «Total papelería») and it is not.
 */
function namesTotal(key: string): boolean {
  // «Subtotal + IVA» is the total.
  const words = key.replace(/^sub ?total (?=(con|mas) (el )?(iva|impuestos?)$)/, 'total ').replace(TAX_INCLUDED, ' ').split(' ').filter(Boolean);
  // «Saldo a pagar» is a total; «Saldo total» may be all that a customer owes.
  const payable = words.some((w) => PAYABLE.test(w));
  const isAmount = (w: string): boolean => AMOUNT_WORDS.has(w) || (payable && (w === 'saldo' || w === 'balance'));
  if (!words.some(isAmount) || !words.every((w) => isAmount(w) || w === 'due' || DOCUMENT_WORDS.has(w))) return false;
  if (words.some((w) => /^totale?s?$/.test(w) || PAYABLE.test(w))) return true;
  return words.some((w) => /^(valor|vr|vlr|monto|importe)$/.test(w)) && words.some((w) => /^(neto|factura|facturado|documento)$/.test(w));
}

/** «IVA (19%):» → `tax`; `null` when the text does not name a total. */
export function summaryKind(label: string): SummaryKind | null {
  if (!label || label.length > 80) return null;
  const key = labelKey(label);
  return SUMMARY_LABELS.find(([, pattern]) => pattern.test(key))?.[0] ?? (namesTotal(key) ? 'total' : null);
}

interface LabelFigure {
  label: string;
  amount: number;
  /** «15», without colon, currency or separators: a number of something, or part of the name. */
  loose: boolean;
  /** «Total: 120», see {@link PrintedTotal.bare}. */
  bare: boolean;
}

/** «Total: $ 1.250.000», «TOTAL $ 1.250.000» written in one cell → the label and its figure. */
export function labelFigure(text: string): LabelFigure | null {
  if (text.length > 120) return null;
  // Not the end of a date («Total a 31/12/2026») nor of another figure.
  const match = /^(.*?\p{L}.*?)(?<![\d/.,]|\d-)((?:\bcop\s*)?\$?\s*(?:(?<!\p{L})-)?\(?(?:\d{1,3}(?: \d{3})+(?:,\d+)?|\d[\d.,'’´`]*)\)?(?:\s?-{1,2}(?=\s*$))?\s*(?:\bcop|\bpesos(?:\s+m\s*\/?\s*cte)?|m\s*\/?\s*cte)?\.?)$/iu.exec(text);
  if (!match) return null;
  const said = match[2].trim();
  const amount = printedAmount(said.replace(/(\d) (?=\d{3})/g, '$1').replace(/\.$/, ''));
  if (amount === null) return null;
  const plain = /^\d+$/.test(said);
  return { label: match[1].replace(/[\s:=-]+$/, ''), amount, loose: plain && !/[:=]\s*$/.test(match[1]), bare: /^\d{1,3}$/.test(said) };
}

/** The total the document asks to pay, over any other it prints. */
export const isPayable = (label: string): boolean => PAYABLE.test(labelKey(label));

/** Named like a total although {@link summaryKind} cannot tell of what: never passed over in silence. */
export const soundsLikeTotal = (label: string): boolean =>
  label.length <= 80 && summaryKind(label) === null && (/^((gran|valor|vr|vlr|monto|neto|importe|saldo) )?totale?s?\b|\b(pagar|cancelar)$/.test(labelKey(label)) || asksToPay(label));

/** «Total a pagar cliente», «Total a pagar con descuento»: whatever else it says, it is what the document asks to pay. */
export function asksToPay(label: string): boolean {
  const key = labelKey(label).replace(TAX_INCLUDED, ' ');
  return label.length <= 80 && PAYABLE.test(key) && !PAYS_ANOTHER.test(key) && key.split(' ').some((w) => w === 'saldo' || w === 'balance' || AMOUNT_WORDS.has(w));
}

/** «Total bodega norte»: the total of the document when it prints no other (see {@link printedOf}). */
export const maybeDocumentTotal = (label: string): boolean => {
  const key = labelKey(label).replace(TAX_INCLUDED, ' ');
  return summaryKind(label) === null && label.length <= 80 && /\btotale?s?\b/.test(key) && !PAYABLE.test(key) && !PAYS_ANOTHER.test(key) && !COUNTS_ANOTHER.test(key);
};

export interface HeaderPair {
  key: string;
  label: string;
  value: string;
}

/** The same among the data of the document, where a «Valor…» is not a line. */
export const pairSoundsLikeTotal = ({ key, label }: HeaderPair): boolean =>
  [key, label].every((text) => summaryKind(text) === null) &&
  [key, label].some(
    (text) => soundsLikeTotal(text) || maybeDocumentTotal(text) || (/^(valor|vr|vlr|monto|neto|importe)\b/.test(labelKey(text)) && !/\b(unitario|unidad)\b/.test(labelKey(text))),
  );
