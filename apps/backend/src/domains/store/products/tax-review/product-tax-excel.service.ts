import { Injectable } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { Workbook } from 'exceljs';
import * as XLSX from 'xlsx';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { effectiveTaxType } from '../services/product-tax-combination.util';
import type { ApplyTaxExcelDto } from './dto/product-tax-excel.dto';
import {
  findStoreTax,
  mainTaxesOf,
  planTaxChange,
  taxFingerprint,
  taxStateOf,
} from './product-tax-plan.util';
import {
  ProductTaxReviewService,
  type TaxReviewContext,
  type TaxReviewProduct,
} from './product-tax-review.service';
import type {
  ProductTaxChange,
  StoreTaxCategory,
  TaxApplyResult,
  TaxTarget,
} from './product-tax-review.types';

export const TAX_EXCEL_COLUMNS = {
  id: 'ID',
  sku: 'SKU',
  name: 'Producto',
  category: 'Categoría',
  current: 'Impuesto actual (no editar)',
  next: 'Impuesto nuevo',
} as const;

export const EXCLUDED_LABEL = 'Excluido de IVA';
export const NO_TAX_LABEL = 'Sin impuesto';

const PRODUCTS_SHEET = 'Productos';
const TAXES_SHEET = 'Impuestos disponibles';
const CHUNK = 1000;

export interface TaxExcelChange {
  product_id: number;
  name: string;
  sku: string | null;
  from: string;
  to: string;
  price: string;
  price_changes: boolean;
  tax_category_id: number | null;
  excluded: boolean;
  fingerprint: string;
}

export interface TaxExcelIssue {
  row: number;
  name: string;
  message: string;
}

export interface TaxExcelPreview {
  batch_id: string;
  rows: number;
  unchanged: number;
  changes: TaxExcelChange[];
  issues: TaxExcelIssue[];
}

type ParsedRow = {
  row: number;
  id: number | null;
  sku: string;
  name: string;
  current: string;
  next: unknown;
};

/**
 * QUI-1209 (vía B) — cambiar impuestos con un Excel: se descarga con el impuesto
 * de hoy, se edita la columna «Impuesto nuevo» y solo cambian las filas donde
 * las dos columnas difieren. Nada se guarda hasta aprobar el resumen.
 */
@Injectable()
export class ProductTaxExcelService {
  constructor(private readonly review: ProductTaxReviewService) {}

  async exportWorkbook(): Promise<Buffer> {
    const [taxes, products] = await Promise.all([
      this.review.loadStoreTaxes(),
      this.loadCatalog(),
    ]);
    const labels = taxLabels(taxes);
    const options = [EXCLUDED_LABEL, NO_TAX_LABEL, ...labels.keys()];

    const workbook = new Workbook();
    const sheet = workbook.addWorksheet(PRODUCTS_SHEET, {
      views: [{ state: 'frozen', ySplit: 1 }],
    });
    sheet.columns = [
      { header: TAX_EXCEL_COLUMNS.id, width: 10 },
      { header: TAX_EXCEL_COLUMNS.sku, width: 18, style: { numFmt: '@' } },
      { header: TAX_EXCEL_COLUMNS.name, width: 44 },
      { header: TAX_EXCEL_COLUMNS.category, width: 28 },
      { header: TAX_EXCEL_COLUMNS.current, width: 32 },
      { header: TAX_EXCEL_COLUMNS.next, width: 32 },
    ];
    sheet.getRow(1).font = { bold: true };
    const list = workbook.addWorksheet(TAXES_SHEET);
    list.getColumn(1).width = 40;
    options.forEach((option) => list.addRow([option]));

    for (const product of products) {
      const current = currentLabel(product, labels);
      const row = sheet.addRow([
        product.id,
        product.sku ?? '',
        product.name,
        product.categories.join(', '),
        current,
        current,
      ]);
      row.getCell(6).dataValidation = {
        type: 'list',
        allowBlank: true,
        formulae: [`'${TAXES_SHEET}'!$A$1:$A$${options.length}`],
        showErrorMessage: true,
        errorTitle: 'Impuesto no disponible',
        error: 'Elige un impuesto de la lista.',
      };
    }
    const out = await workbook.xlsx.writeBuffer();
    return Buffer.from(out as ArrayBuffer);
  }

  /** Lee el archivo y dice qué cambiaría. No escribe nada. */
  async preview(file: Buffer): Promise<TaxExcelPreview> {
    const parsed = parseSheet(file);
    const context = await this.review.loadContext();
    const labels = taxLabels(context.taxes);
    const products = await this.loadRows(parsed);
    const issues: TaxExcelIssue[] = [];
    const changes: TaxExcelChange[] = [];
    const seen = new Set<number>();
    let unchanged = 0;

    for (const row of parsed) {
      const issue = (message: string) =>
        issues.push({ row: row.row, name: row.name, message });
      const typed = cellText(row.next);
      // Celda vacía o igual a la actual: la persona no la editó.
      if (!typed || sameText(typed, row.current)) {
        unchanged++;
        continue;
      }
      const product =
        row.id !== null
          ? products.byId.get(row.id)
          : products.bySku.get(row.sku.toLowerCase());
      if (!product) {
        issue('No encontramos este producto en tu catálogo.');
        continue;
      }
      if (seen.has(product.id)) {
        issue('El producto está repetido en el archivo.');
        continue;
      }
      seen.add(product.id);
      const target = readTarget(row.next, labels, context);
      if ('error' in target) {
        issue(target.error);
        continue;
      }
      const now = currentLabel(product, labels);
      const change = planTaxChange(product, target);
      if (change.unchanged) {
        unchanged++;
        continue;
      }
      if (!sameText(row.current, now)) {
        issue(
          `Su impuesto cambió después de descargar el archivo: ahora es «${now}». Descarga uno nuevo.`,
        );
        continue;
      }
      changes.push(toExcelChange(change, target));
    }
    return {
      batch_id: randomUUID(),
      rows: parsed.length,
      unchanged,
      changes,
      issues,
    };
  }

  /** Aplica una tanda aprobada; todas las tandas comparten `batch_id`. */
  async apply(dto: ApplyTaxExcelDto): Promise<TaxApplyResult> {
    const context = await this.review.loadContext();
    const products = new Map(
      (
        await this.review.loadProducts({
          id: { in: dto.items.map((item) => item.product_id) },
        })
      ).map((product) => [product.id, product]),
    );
    const taxes = new Map(context.taxes.map((tax) => [tax.id, tax]));
    const changes: ProductTaxChange[] = [];
    const rejected: TaxApplyResult['results'] = [];
    for (const item of dto.items) {
      const product = products.get(item.product_id);
      const reject = (message: string) =>
        rejected.push({
          product_id: item.product_id,
          name: product?.name ?? '',
          status: 'skipped',
          message,
        });
      if (!product) {
        reject('El producto ya no está en el catálogo.');
        continue;
      }
      if (taxFingerprint(taxStateOf(product)) !== item.fingerprint) {
        reject('Su impuesto cambió después de revisar el archivo.');
        continue;
      }
      let target: TaxTarget = { kind: item.excluded ? 'excluded' : 'none' };
      if (!item.excluded && item.tax_category_id != null) {
        const category = taxes.get(item.tax_category_id);
        const problem = category
          ? chargeProblem(category, context)
          : 'Ese impuesto ya no está disponible en tu tienda.';
        if (!category || problem) {
          reject(problem ?? '');
          continue;
        }
        target = { kind: 'tax', category };
      }
      changes.push(planTaxChange(product, target));
    }
    const result = await this.review.apply(changes, {
      via: 'excel',
      batch_id: dto.batch_id,
      reason: 'Cambio de impuestos con Excel',
    });
    return {
      ...result,
      failed: result.failed + rejected.length,
      results: [...result.results, ...rejected],
    };
  }

  private async loadCatalog(): Promise<TaxReviewProduct[]> {
    const all: TaxReviewProduct[] = [];
    for (let after = 0; ; ) {
      const page = await this.review.loadProducts(
        { is_sellable: true, id: { gt: after } },
        CHUNK,
      );
      all.push(...page);
      if (page.length < CHUNK) return all;
      after = page[page.length - 1].id;
    }
  }

  private async loadRows(rows: ParsedRow[]) {
    const byId = new Map<number, TaxReviewProduct>();
    const bySku = new Map<string, TaxReviewProduct>();
    const edited = rows.filter((row) => {
      const typed = cellText(row.next);
      return typed && !sameText(typed, row.current);
    });
    for (let i = 0; i < edited.length; i += CHUNK) {
      const chunk = edited.slice(i, i + CHUNK);
      const ids = chunk.flatMap((row) => (row.id !== null ? [row.id] : []));
      const skus = chunk.flatMap((row) =>
        row.id === null && row.sku ? [row.sku] : [],
      );
      const found = await this.review.loadProducts({
        OR: [{ id: { in: ids } }, { sku: { in: skus } }],
      });
      for (const product of found) {
        byId.set(product.id, product);
        if (product.sku) bySku.set(product.sku.toLowerCase(), product);
      }
    }
    return { byId, bySku };
  }
}

/** Por qué la tienda no puede cobrar ese impuesto; `null` si puede. */
function chargeProblem(
  category: StoreTaxCategory,
  context: TaxReviewContext,
): string | null {
  const type = effectiveTaxType(category.tax_type);
  if (type === 'iva' && !context.charges_iva) {
    return 'Tu tienda no figura como responsable de IVA, así que no puede cobrarlo.';
  }
  if (type === 'inc' && !context.charges_inc) {
    return 'Tu tienda no figura como responsable del impuesto al consumo.';
  }
  return null;
}

/** Nombre visible de cada IVA o consumo; los repetidos llevan su número. */
function taxLabels(taxes: StoreTaxCategory[]): Map<string, StoreTaxCategory> {
  const usable = taxes.filter(
    (tax) =>
      ['iva', 'inc'].includes(effectiveTaxType(tax.tax_type)) &&
      tax.tax_rates.length > 0,
  );
  const count = new Map<string, number>();
  for (const tax of usable) {
    const key = normalize(tax.name);
    count.set(key, (count.get(key) ?? 0) + 1);
  }
  return new Map(
    usable.map((tax) => [
      (count.get(normalize(tax.name)) ?? 0) > 1
        ? `${tax.name} (#${tax.id})`
        : tax.name,
      tax,
    ]),
  );
}

function currentLabel(
  product: TaxReviewProduct,
  labels: Map<string, StoreTaxCategory>,
): string {
  const names = mainTaxesOf(product).map(
    ({ category }) =>
      [...labels].find(([, tax]) => tax.id === category.id)?.[0] ??
      category.name,
  );
  if (names.length) return names.join(' + ');
  return product.iva_excluded ? EXCLUDED_LABEL : NO_TAX_LABEL;
}

function toExcelChange(
  change: ProductTaxChange,
  target: TaxTarget,
): TaxExcelChange {
  return {
    product_id: change.product_id,
    name: change.name,
    sku: change.sku,
    from: change.from,
    to: change.to,
    price: change.price.text,
    price_changes: change.price.changes,
    tax_category_id: target.kind === 'tax' ? target.category.id : null,
    excluded: target.kind === 'excluded',
    fingerprint: taxFingerprint(change.before),
  };
}

/**
 * Entiende la lista desplegable y lo que la gente escribe a mano («19%»,
 * «IVA 5», «exento»). Exento (IVA 0 %) y excluido nunca se confunden, y una
 * retención no es un impuesto del producto.
 */
function readTarget(
  value: unknown,
  labels: Map<string, StoreTaxCategory>,
  context: TaxReviewContext,
): TaxTarget | { error: string } {
  const text = cellText(value);
  const plain = normalize(text);
  if (/^exclui/.test(plain)) return { kind: 'excluded' };
  if (['sin impuesto', 'ninguno', 'no aplica'].includes(plain)) {
    return { kind: 'none' };
  }
  if (/rete|retencion|\bica\b/.test(plain)) {
    return {
      error: `«${text}» es una retención o un impuesto de la empresa, no del producto.`,
    };
  }
  const category =
    [...labels].find(([label]) => normalize(label) === plain)?.[1] ??
    findTyped(value, plain, context);
  if (!category) {
    return {
      error: /^0 ?%?$/.test(plain)
        ? 'Con 0 % hay dos opciones distintas: escribe «Exento» (IVA 0 %) o «Excluido de IVA».'
        : `«${text}» no está entre los impuestos de tu tienda.`,
    };
  }
  const problem = chargeProblem(category, context);
  return problem ? { error: problem } : { kind: 'tax', category };
}

function findTyped(
  value: unknown,
  plain: string,
  context: TaxReviewContext,
): StoreTaxCategory | null {
  const find = (tax_type: 'iva' | 'inc', rate: number) =>
    findStoreTax(
      {
        tax_type,
        rate,
        treatment: rate === 0 ? 'exento' : 'gravado',
        detail: null,
      },
      context.taxes,
      context.store_id,
    );
  if (/^(iva )?exento( de iva)?( 0 ?%?)?$/.test(plain) || /^iva 0 ?%?$/.test(plain)) {
    return find('iva', 0);
  }
  // Una celda con formato de porcentaje llega como fracción: 19 % ⇒ 0,19.
  const match =
    typeof value === 'number'
      ? ['', '', String(value > 0 && value < 1 ? value * 100 : value)]
      : /^(iva|inc|consumo|impoconsumo)? ?(\d+(?:[.,]\d+)?) ?%?$/.exec(plain);
  if (!match) return null;
  const rate = Number((Number(match[2].replace(',', '.')) / 100).toFixed(5));
  if (!(rate > 0)) return null;
  if (match[1] === 'iva') return find('iva', rate);
  if (match[1]) return find('inc', rate);
  return find('iva', rate) ?? find('inc', rate);
}

function parseSheet(file: Buffer): ParsedRow[] {
  const invalid = (message: string) =>
    new VendixHttpException(ErrorCodes.BULK_PROD_FILE_INVALID, message);
  let table: unknown[][];
  try {
    const book = XLSX.read(file, { type: 'buffer', raw: true });
    const sheet = book.Sheets[PRODUCTS_SHEET] ?? book.Sheets[book.SheetNames[0]];
    table = XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1 });
  } catch {
    throw invalid('No pudimos leer el archivo. Sube el Excel que descargaste.');
  }
  const header = Array.from(table[0] ?? [], (cell) => normalize(cellText(cell)));
  const at = (title: string) => header.indexOf(normalize(title));
  const col = {
    id: at(TAX_EXCEL_COLUMNS.id),
    sku: at(TAX_EXCEL_COLUMNS.sku),
    name: at(TAX_EXCEL_COLUMNS.name),
    current: at(TAX_EXCEL_COLUMNS.current),
    next: at(TAX_EXCEL_COLUMNS.next),
  };
  if ((col.id < 0 && col.sku < 0) || col.current < 0 || col.next < 0) {
    throw invalid(
      `Al archivo le faltan columnas: necesitamos «${TAX_EXCEL_COLUMNS.id}», «${TAX_EXCEL_COLUMNS.current}» y «${TAX_EXCEL_COLUMNS.next}».`,
    );
  }
  const rows: ParsedRow[] = [];
  table.slice(1).forEach((cells, index) => {
    const id = Number(cells[col.id]);
    const sku = cellText(cells[col.sku]);
    const valid = Number.isInteger(id) && id > 0;
    if (!valid && !sku) return;
    rows.push({
      row: index + 2,
      id: valid ? id : null,
      sku,
      name: cellText(cells[col.name]) || sku,
      current: cellText(cells[col.current]),
      next: cells[col.next],
    });
  });
  if (!rows.length) throw invalid('El archivo no tiene productos.');
  return rows;
}

function cellText(value: unknown): string {
  return typeof value === 'string' || typeof value === 'number'
    ? String(value).trim()
    : '';
}

function normalize(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

const sameText = (a: string, b: string) => normalize(a) === normalize(b);
