import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { EventEmitter2 } from '@nestjs/event-emitter';
import type { FiscalScopeService } from '@common/services/fiscal-scope.service';
import type { StorePrismaService } from '../prisma/services/store-prisma.service';
import type {
  FiscalCategorySuggestion,
  OfficialFiscalQueryService,
} from '../domains/store/official-fiscal/official-fiscal-query.service';
import type { SettingsService } from '../domains/store/settings/settings.service';
import type { ProductsService } from '../domains/store/products/products.service';
import {
  PRODUCT_TAX_CHANGE_ACTION,
  type ProductTaxChangeOptions,
  type ProductTaxState,
  productTaxConflict,
  productTaxStateJson,
  sameProductTaxState,
} from '../domains/store/products/services/product-tax-change.util';
import { ProductTaxReviewService } from '../domains/store/products/tax-review/product-tax-review.service';
import type { StoreTaxCategory } from '../domains/store/products/tax-review/product-tax-review.types';

/** La tabla real que carga la migración de QUI-1208, como si estuviera activa. */
export function officialTable(): FiscalCategorySuggestion[] {
  const sql = readFileSync(
    join(
      __dirname,
      '../../prisma/migrations/20270426120830_official_tax_rates_and_categories/migration.sql',
    ),
    'utf8',
  );
  const rows = [
    ...sql.matchAll(
      /\('(tax_rate|product_category)', '([^']+)', '([^']+)',\s*'(\{.*?\})'::jsonb,\s*DATE '([\d-]+)', 'draft', (?:true|false), '([^']+)'/g,
    ),
  ].map((m, id) => ({
    id,
    kind: m[1],
    code: m[2],
    name: m[3],
    data: JSON.parse(m[4]),
    effective_from: m[5],
    source_ref: m[6],
    source_url: null,
  }));
  const taxes = new Map(
    rows.filter((r) => r.kind === 'tax_rate').map((r) => [r.code, r]),
  );
  return rows
    .filter((r) => r.kind === 'product_category')
    .map((category) => ({
      category,
      tax: taxes.get(category.data.tax_rate_code),
    })) as unknown as FiscalCategorySuggestion[];
}

export const STORE_ID = 7;
export const USER_ID = 3;
export const ORGANIZATION_ID = 1;

export const storeTax = (
  id: number,
  name: string,
  tax_type: string,
  rate: number,
  is_inclusive = true,
): StoreTaxCategory =>
  ({
    id,
    store_id: STORE_ID,
    name,
    tax_type,
    is_inclusive,
    archived_at: null,
    tax_rates: [{ rate, store_id: STORE_ID, is_inclusive }],
  }) as unknown as StoreTaxCategory;

/** Impuesto de una organización: sin tienda, como lo guarda `TaxesService`. */
export const organizationTax = (
  id: number,
  name: string,
  rate: number,
  organization_id = ORGANIZATION_ID,
): StoreTaxCategory =>
  ({
    ...storeTax(id, name, 'iva', rate),
    store_id: null,
    organization_id,
    tax_rates: [{ rate, store_id: null, is_inclusive: true }],
  }) as unknown as StoreTaxCategory;

export const IVA_19 = storeTax(19, 'IVA 19 %', 'iva', 0.19);
export const IVA_5 = storeTax(5, 'IVA 5 %', 'iva', 0.05);
export const EXENTO = storeTax(10, 'Exento', 'iva', 0);
export const INC_8 = storeTax(8, 'Consumo 8 %', 'inc', 0.08);

export interface FakeProduct {
  id: number;
  name: string;
  sku: string | null;
  state: string;
  is_sellable: boolean;
  product_type: string;
  base_price: number;
  sale_price: number | null;
  is_on_sale: boolean;
  iva_excluded: boolean;
  fiscal_category_code: string | null;
  product_categories: Array<{ categories: { name: string } }>;
  product_tax_assignments: Array<{
    is_inclusive: boolean;
    tax_categories: StoreTaxCategory;
  }>;
  product_variants: Array<{ id: number }>;
}

export function product(
  id: number,
  name: string,
  tax: StoreTaxCategory | null = null,
  over: Partial<FakeProduct> & { inclusive?: boolean } = {},
): FakeProduct {
  const { inclusive = true, ...rest } = over;
  return {
    id,
    name,
    sku: `SKU-${id}`,
    state: 'active',
    is_sellable: true,
    product_type: 'physical',
    base_price: 11900,
    sale_price: null,
    is_on_sale: false,
    iva_excluded: false,
    fiscal_category_code: null,
    product_categories: [],
    product_tax_assignments: tax
      ? [{ is_inclusive: inclusive, tax_categories: tax }]
      : [],
    product_variants: [],
    ...rest,
  };
}

type Where = Record<string, any>;

/** Los filtros de Prisma que usa la revisión, sobre filas en memoria. */
function matches(row: FakeProduct, where: Where): boolean {
  return Object.entries(where).every(([key, cond]) => {
    if (key === 'AND') return cond.every((c: Where) => matches(row, c));
    if (key === 'OR') return cond.some((c: Where) => matches(row, c));
    if (key === 'product_tax_assignments') {
      return row.product_tax_assignments.length === 0;
    }
    if (key === 'product_categories') {
      const text = cond.some.categories.name.contains.toLowerCase();
      return row.product_categories.some((c) =>
        c.categories.name.toLowerCase().includes(text),
      );
    }
    const value = row[key as keyof FakeProduct] as any;
    if (cond === null || typeof cond !== 'object') return value === cond;
    if ('in' in cond) return cond.in.includes(value);
    if ('gt' in cond) return value > cond.gt;
    if ('not' in cond) return value !== cond.not;
    if ('contains' in cond) {
      return value.toLowerCase().includes(cond.contains.toLowerCase());
    }
    throw new Error(`Filtro sin soporte en la prueba: ${key}`);
  });
}

export const stateOf = (row: FakeProduct): ProductTaxState => ({
  assignments: row.product_tax_assignments.map((a) => ({
    tax_category_id: a.tax_categories.id,
    name: a.tax_categories.name,
    is_inclusive: a.is_inclusive,
  })),
  iva_excluded: row.iva_excluded,
  fiscal_category_code: row.fiscal_category_code,
});

/**
 * Tienda en memoria. `update` guarda y registra con el mismo contrato que
 * `ProductsService.update` (probado en `products.service.spec.ts`).
 */
export function fakeStore(
  products: FakeProduct[],
  options: {
    taxes?: StoreTaxCategory[];
    industries?: string[];
    responsibilities?: string[];
    official?: FiscalCategorySuggestion[];
    fiscal_scope?: 'STORE' | 'ORGANIZATION';
  } = {},
) {
  const taxes = options.taxes ?? [IVA_19, IVA_5, EXENTO, INC_8];
  const fiscal = {
    tax_responsibilities: options.responsibilities ?? ['O-48', 'O-33'],
  };
  const logs: Array<Record<string, any>> = [];
  const update = jest.fn(
    async (
      id: number,
      dto: Record<string, any>,
      opts: { tax_change: ProductTaxChangeOptions },
    ) => {
      const row = products.find((p) => p.id === id);
      if (!row) throw new Error('No existe');
      const before = stateOf(row);
      const change = opts.tax_change;
      if (change.expected && !sameProductTaxState(before, change.expected)) {
        throw productTaxConflict();
      }
      row.iva_excluded = dto.iva_excluded;
      row.fiscal_category_code = dto.fiscal_category_code;
      row.product_tax_assignments = dto.tax_category_ids.map(
        (tax_id: number) => ({
          is_inclusive: dto.tax_inclusive_map[String(tax_id)],
          tax_categories: taxes.find((t) => t.id === tax_id),
        }),
      );
      logs.push({
        id: logs.length + 1,
        store_id: STORE_ID,
        user_id: USER_ID,
        action: PRODUCT_TAX_CHANGE_ACTION,
        resource: 'products',
        resource_id: id,
        created_at: new Date('2026-12-24T10:00:00Z'),
        old_values: productTaxStateJson(before),
        new_values: productTaxStateJson(stateOf(row)),
        metadata: {
          via: change.via,
          batch_id: change.batch_id ?? randomUUID(),
          reason: change.reason ?? null,
          ...(change.reverts_batch_id && {
            reverts_batch_id: change.reverts_batch_id,
          }),
          product_name: row.name,
        },
      });
    },
  );
  const taxMatches = (tax: StoreTaxCategory, where: Where): boolean => {
    const row = { organization_id: null, ...tax } as Where;
    return (
      (!where.id || where.id.in.includes(tax.id)) &&
      (where.archived_at === undefined || !tax.archived_at) &&
      ['store_id', 'organization_id'].every(
        (key) => where[key] === undefined || row[key] === where[key],
      ) &&
      (!where.OR || where.OR.some((c: Where) => taxMatches(tax, c)))
    );
  };
  const logMatches = (row: Where, where: Where): boolean =>
    row.store_id === where.store_id &&
    row.action === where.action &&
    (!where.metadata ||
      row.metadata[where.metadata.path[0]] === where.metadata.equals) &&
    (where.resource_id === undefined ||
      (where.resource_id.in ?? [where.resource_id]).includes(row.resource_id));
  const prisma = {
    withoutScope: () => ({
      tax_categories: {
        findMany: async ({ where }: { where: Where }) =>
          taxes.filter((tax) => taxMatches(tax, where)),
      },
    }),
    products: {
      findMany: async ({ where, take }: { where: Where; take?: number }) =>
        structuredClone(
          products.filter((p) => matches(p, where)).slice(0, take),
        ),
      count: async ({ where }: { where: Where }) =>
        products.filter((p) => matches(p, where)).length,
    },
    tax_categories: {
      findMany: async ({ where }: { where: Where }) =>
        // El filtro automático real: solo los de la tienda.
        taxes.filter(
          (tax) => tax.store_id === STORE_ID && taxMatches(tax, where),
        ),
    },
    stores: {
      findUnique: async () => ({ industries: options.industries ?? ['retail'] }),
    },
    order_items: { groupBy: jest.fn().mockResolvedValue([]) },
    users: {
      findMany: async () => [
        { id: USER_ID, first_name: 'Ana', last_name: 'Prueba' },
      ],
    },
    audit_logs: {
      findMany: async ({
        where,
        orderBy,
        take,
      }: {
        where: Where;
        orderBy: any;
        take?: number;
      }) => {
        const found = logs.filter((row) => logMatches(row, where));
        return (orderBy.id === 'desc' ? found.reverse() : found).slice(0, take);
      },
      count: async ({ where }: { where: Where }) =>
        logs.filter((row) => logMatches(row, where)).length,
    },
  };
  const official = {
    getTable: async () => ({
      on_date: '2026-12-24',
      tax_rates: [],
      categories: options.official ?? officialTable(),
    }),
  };
  const emit = jest.fn();
  const review = new ProductTaxReviewService(
    prisma as unknown as StorePrismaService,
    { update } as unknown as ProductsService,
    official as unknown as OfficialFiscalQueryService,
    {
      getFiscalData: async () => fiscal,
    } as unknown as SettingsService,
    { emit } as unknown as EventEmitter2,
    {
      requireFiscalScope: async () => options.fiscal_scope ?? 'STORE',
    } as unknown as FiscalScopeService,
  );
  return { review, prisma, update, logs, emit, official, products, fiscal };
}
