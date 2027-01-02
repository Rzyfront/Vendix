import { headerKey } from '@common/ai-ingest/sheets/column-mapper';

/**
 * The taxes a file names.
 *
 * Como dueño que trae sus productos de Siigo, quiero que «19» en «Porcentaje
 * IVA» quede como el IVA 19 % de mi tienda, para no vender sin impuesto ni
 * tener que corregir fila por fila.
 *
 * The name goes first. A cell that is only a rate takes the tax of the store
 * with that rate, and the row says it when there is any doubt.
 */
export interface NamedTax {
  id: number;
  name: string;
  store_id: number | null;
  tax_type: string | null;
  tax_rates?: readonly { rate: unknown; store_id?: number | null }[];
}

/** «19», «19%», «19,00 %», «0,19», «IVA 19%», «19% IVA». */
const RATE = /^(?:(iva|inc|impoconsumo|impuesto al consumo)\s*)?(\d{1,3}(?:[.,]\d+)?)\s*(?:%|por ciento)?\s*(?:(iva|inc|impoconsumo)\s*)?$/i;

interface Rate {
  percent: number;
  kind: 'iva' | 'inc' | null;
}

function rateOf(text: string): Rate | null {
  const found = RATE.exec(text.trim());
  if (!found) return null;
  const value = Number(found[2].replace(',', '.'));
  const said = (found[1] ?? found[3])?.toLowerCase();
  // A cell with the format of a percentage keeps «0,19»; no tax of a product is under 1 %.
  const percent = value > 0 && value < 1 && !text.includes('%') ? value * 100 : value;
  if (percent > 100) return null;
  return { percent: Number(percent.toFixed(3)), kind: said ? (said === 'iva' ? 'iva' : 'inc') : null };
}

/** Names of a comma separated cell. «19,00» is one rate, not two taxes. */
export function taxNames(value: unknown): string[] {
  const text = String(value ?? '').trim();
  if (!text) return [];
  return rateOf(text) ? [text] : text.split(',').map((name) => name.trim()).filter(Boolean);
}

/** Some tax of the cell is only a rate: its name has to be looked up. */
export const saysRate = (value: unknown): boolean => taxNames(value).some((name) => rateOf(name) !== null);

export interface TaxReading<T> {
  tax: T | null;
  /** Why there is no tax: the row cannot load with it. */
  error?: string;
  /** What the person should know of the one that is taken, or of none. */
  notice?: string;
}

const shown = (percent: number): string => `${percent.toLocaleString('es-CO', { maximumFractionDigits: 3 })} %`;
const typeOf = (tax: NamedTax): string => tax.tax_type ?? 'iva';

const hasRate = (tax: NamedTax, percent: number): boolean => {
  const rates = tax.tax_rates ?? [];
  return rates.length > 0 && rates.every(({ rate }) => Math.abs(Number(rate) * 100 - percent) < 0.001);
};

/** Reads each name of the file as a tax of the store; `found`: the ones its products may take. */
export function taxReader<T extends NamedTax>(found: readonly T[]): (name: string) => TaxReading<T> {
  // An ICA is never charged in the price: a rate alone does not mean it.
  const own = [...found].sort((a, b) => Number(b.store_id !== null) - Number(a.store_id !== null));
  const byName = new Map<string, T>();
  for (const tax of own) if (!byName.has(headerKey(tax.name))) byName.set(headerKey(tax.name), tax);
  return (name) => {
    const exact = byName.get(headerKey(name));
    if (exact) return { tax: exact };
    const rate = rateOf(name);
    if (!rate) return { tax: null, error: `El impuesto «${name}» no existe en la tienda: créalo en Impuestos o corrige el nombre.` };
    let same = own.filter((tax) => typeOf(tax) !== 'ica' && hasRate(tax, rate.percent) && (!rate.kind || typeOf(tax) === rate.kind));
    for (const better of [(tax: T) => typeOf(tax) === 'iva', (tax: T) => tax.store_id !== null]) {
      if (same.some(better)) same = same.filter(better);
    }
    if (same.length === 1) {
      const [tax] = same;
      if (rate.percent === 0) return { tax, notice: `El archivo dice «${name}»: se usa «${tax.name}». Si el producto está excluido de IVA, cámbialo.` };
      return { tax, ...(typeOf(tax) === 'iva' || rate.kind ? {} : { notice: `El archivo dice «${name}»: se usa el impuesto «${tax.name}» de tu tienda. Cámbialo si es otro.` }) };
    }
    if (rate.percent === 0) {
      return { tax: null, notice: `El archivo dice «${name}» de impuesto: un producto nuevo entra sin impuesto y uno que ya tienes conserva el suyo.` };
    }
    return {
      tax: null,
      error: same.length
        ? `Tu tienda tiene varios impuestos del ${shown(rate.percent)}: ${same.map((tax) => `«${tax.name}»`).join(', ')}. Escribe el nombre del que va.`
        : `Tu tienda no tiene un impuesto del ${shown(rate.percent)}: créalo en Impuestos o escribe el nombre del que va.`,
    };
  };
}

/** The row says which tax was taken for a rate. */
export const TAX_READ_CODE = 'tax_read_by_rate';
