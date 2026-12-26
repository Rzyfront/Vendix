import { Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'crypto';
import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { FiscalScopeService } from '@common/services/fiscal-scope.service';
import {
  isIncResponsible,
  isVatResponsible,
} from '@common/helpers/vat-responsibility.helper';
import {
  localDateString,
  resolveStoreTimezoneOrDefault,
} from '@common/utils/store-timezone.util';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { COMPLETED_SALE_STATES } from '../../analytics/analytics-metrics.contract';
import {
  type FiscalCategorySuggestion,
  OfficialFiscalQueryService,
} from '../../official-fiscal/official-fiscal-query.service';
import { SettingsService } from '../../settings/settings.service';
import { salesTaxTypeWhere } from '../../taxes/utils/sales-tax-type.util';
import { ProductsService } from '../products.service';
import {
  describeProductTaxState,
  PRODUCT_TAX_CHANGE_ACTION,
  type ProductTaxChangeVia,
  type ProductTaxState,
  parseProductTaxState,
  sameProductTaxState,
} from '../services/product-tax-change.util';
import { effectiveTaxType } from '../services/product-tax-combination.util';
import {
  fiscalCodeKind,
  matchTaxCategory,
  productKind,
  TAX_CONFIDENCES,
  type TaxConfidence,
} from './product-tax-match.util';
import {
  compareTax,
  currentTaxKey,
  findStoreTax,
  GENERAL_TAX_KEY,
  lowersTax,
  officialTaxKey,
  planTaxChange,
  type TaxPlanProduct,
  taxStateOf,
  taxUpdatePayload,
} from './product-tax-plan.util';
import {
  franchiseQuestion,
  NOT_VAT_RESPONSIBLE,
  type ProductTaxChange,
  type ProductTaxReviewItem,
  type StoreTaxCategory,
  TAX_REVIEW_MAX_PRODUCTS,
  TAX_REVIEW_SALES_DAYS,
  type TaxApplyItemResult,
  type TaxApplyResult,
  type TaxHistoryBatch,
  type TaxProposalInput,
  type TaxReviewInput,
  type TaxReviewResult,
  type TaxReviewStatus,
  type TaxTarget,
} from './product-tax-review.types';

/** Filas del registro que se leen para armar el historial reciente. */
const HISTORY_ROWS = 5000;
/** Detalle por lote que viaja a la pantalla; el conteo siempre es el total. */
const HISTORY_ITEMS = 100;
const HISTORY_BATCHES = 20;
const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export const isTaxBatchId = (value: unknown): value is string =>
  typeof value === 'string' && UUID.test(value);

const TAX_CATEGORY_SELECT = {
  id: true,
  store_id: true,
  name: true,
  tax_type: true,
  is_inclusive: true,
  archived_at: true,
  tax_rates: {
    select: { rate: true, store_id: true, is_inclusive: true },
    orderBy: { id: 'asc' as const },
  },
} satisfies Prisma.tax_categoriesSelect;

const PRODUCT_SELECT = {
  id: true,
  name: true,
  sku: true,
  product_type: true,
  base_price: true,
  sale_price: true,
  is_on_sale: true,
  iva_excluded: true,
  // Basta saber si alguna variante se vende con un precio distinto al base.
  product_variants: {
    where: {
      OR: [
        { price_override: { gt: 0 } },
        { is_on_sale: true, sale_price: { gt: 0 } },
      ],
    },
    select: { id: true },
    take: 1,
  },
  fiscal_category_code: true,
  brands: { select: { name: true } },
  product_categories: { select: { categories: { select: { name: true } } } },
  product_tax_assignments: {
    select: {
      is_inclusive: true,
      tax_categories: { select: TAX_CATEGORY_SELECT },
    },
    orderBy: { tax_category_id: 'asc' as const },
  },
} satisfies Prisma.productsSelect;

type ProductRow = Prisma.productsGetPayload<{ select: typeof PRODUCT_SELECT }>;

export interface TaxReviewProduct extends TaxPlanProduct {
  product_type: string;
  brand: string | null;
  categories: string[];
}

/** Lo que se consulta una sola vez por revisión, sin importar cuántos sean. */
export interface TaxReviewContext {
  store_id: number;
  official: FiscalCategorySuggestion[];
  taxes: StoreTaxCategory[];
  /** Los impuestos los administra la organización, no la tienda. */
  organization_taxes: boolean;
  restaurant: boolean;
  retail: boolean;
  charges_iva: boolean;
  charges_inc: boolean;
}

type Doubt = {
  text: string;
  for: 'contador' | 'tienda';
  /** Falta la respuesta sobre el negocio, que sirve para toda la carta. */
  business?: boolean;
  /** Esa respuesta basta: no hay nada propio de este producto por confirmar. */
  only_business?: boolean;
};

/**
 * QUI-1209 — revisar y asignar impuestos sobre la tabla oficial (QUI-1208).
 *
 * Revisar nunca escribe. Aplicar siempre pasa por `ProductsService.update`: las
 * mismas reglas del formulario, y la misma fila en el registro de cambios.
 */
@Injectable()
export class ProductTaxReviewService {
  private readonly logger = new Logger(ProductTaxReviewService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly productsService: ProductsService,
    private readonly officialFiscal: OfficialFiscalQueryService,
    private readonly settingsService: SettingsService,
    private readonly eventEmitter: EventEmitter2,
    private readonly fiscalScope: FiscalScopeService,
  ) {}

  // ─── Lectura ───────────────────────────────────────────────────────────

  async loadContext(): Promise<TaxReviewContext> {
    const store_id = this.requireStoreId();
    const [table, taxes, store, fiscal, owner] = await Promise.all([
      this.officialFiscal.getTable(),
      this.loadStoreTaxes(),
      this.prisma.stores.findUnique({
        where: { id: store_id },
        select: { industries: true },
      }),
      this.settingsService.getFiscalData(),
      this.taxOwner(),
    ]);
    const industries = (store?.industries ?? []).map(String);
    return {
      store_id,
      official: table.categories,
      taxes,
      organization_taxes: owner.by_organization,
      restaurant: industries.includes('restaurant'),
      retail: industries.includes('retail'),
      charges_iva: isVatResponsible(fiscal),
      charges_inc: isIncResponsible(fiscal),
    };
  }

  /**
   * Impuestos de venta activos que `ProductsService.update` acepta asignar. Con
   * alcance fiscal de organización son los de ella, igual que en
   * `TaxesService.findAll`: el filtro por tienda no los trae.
   */
  async loadStoreTaxes(): Promise<StoreTaxCategory[]> {
    const { organization_id, by_organization } = await this.taxOwner();
    const where: Prisma.tax_categoriesWhereInput = {
      archived_at: null,
      AND: [salesTaxTypeWhere()],
    };
    const page = { select: TAX_CATEGORY_SELECT, orderBy: { id: 'asc' as const } };
    return by_organization
      ? this.prisma.withoutScope().tax_categories.findMany({
          where: { ...where, organization_id, store_id: null },
          ...page,
        })
      : this.prisma.tax_categories.findMany({ where, ...page });
  }

  /** Fecha de hoy en la zona horaria de la tienda (`AAAA-MM-DD`). */
  async localToday(): Promise<string> {
    const timezone = await resolveStoreTimezoneOrDefault(
      this.prisma,
      RequestContextService.getStoreId(),
    );
    return localDateString(new Date(), timezone);
  }

  async loadProducts(
    where: Prisma.productsWhereInput,
    take?: number,
  ): Promise<TaxReviewProduct[]> {
    const rows = await this.prisma.products.findMany({
      where: { AND: [{ state: { not: 'archived' } }, where] },
      select: PRODUCT_SELECT,
      orderBy: { id: 'asc' },
      ...(take !== undefined && { take }),
    });
    return rows.map((row: ProductRow) => this.toProduct(row));
  }

  async review(input: TaxReviewInput = {}): Promise<TaxReviewResult> {
    const context = await this.loadContext();
    const limit = Math.min(
      Math.max(input.limit ?? TAX_REVIEW_MAX_PRODUCTS, 1),
      TAX_REVIEW_MAX_PRODUCTS,
    );
    const where = this.reviewWhere(input);
    const [total, page] = await Promise.all([
      this.prisma.products.count({
        where: { AND: [{ state: { not: 'archived' } }, where] },
      }),
      this.loadProducts(
        input.after_id ? { AND: [where, { id: { gt: input.after_id } }] } : where,
        limit + 1,
      ),
    ]);
    const products = page.slice(0, limit);
    const proposals = new Map(
      (input.proposals ?? []).map((row) => [row.product_id, row]),
    );
    const items = products.map((product) =>
      this.evaluate(product, context, proposals.get(product.id)),
    );
    await this.attachRecentSales(items);
    return {
      official_table_empty: context.official.length === 0,
      total,
      reviewed: products.length,
      next_after_id: page.length > limit ? products[limit - 1].id : null,
      franchise_question: askFranchise(context),
      items,
    };
  }

  /** Revisión de una categoría oficial ya elegida, para proponer o aplicar. */
  async evaluateProposals(
    proposals: TaxProposalInput[],
  ): Promise<{ items: ProductTaxReviewItem[]; missing: number[] }> {
    const ids = proposals.map((row) => row.product_id);
    const [context, products] = await Promise.all([
      this.loadContext(),
      this.loadProducts({ id: { in: ids } }),
    ]);
    const byId = new Map(products.map((product) => [product.id, product]));
    return {
      items: proposals.flatMap((proposal) => {
        const product = byId.get(proposal.product_id);
        return product ? [this.evaluate(product, context, proposal)] : [];
      }),
      missing: ids.filter((id) => !byId.has(id)),
    };
  }

  /** Compara un producto con la tabla. Pura: no consulta ni escribe nada. */
  evaluate(
    product: TaxReviewProduct,
    context: TaxReviewContext,
    proposal?: TaxProposalInput,
  ): ProductTaxReviewItem {
    const base = {
      product_id: product.id,
      name: product.name,
      product_type: product.product_type,
      current: describeProductTaxState(taxStateOf(product)),
      recent_sales: 0,
      condition_ok: proposal?.condition_ok === true,
      not_franchise: proposal?.not_franchise === true,
      vat_not_allowed: !context.charges_iva && chargesVat(product),
      lowers: false,
      name_extra: [],
    };
    const current = currentTaxKey(product, context.store_id);
    const found = this.suggest(product, context, current, proposal);
    if (!found) {
      return {
        ...base,
        status: 'sin_sugerencia',
        suggestion: null,
        confidence: null,
        reason: proposal
          ? 'Esa categoría no está vigente en la tabla oficial.'
          : 'El nombre no alcanza para saber en qué categoría de la tabla va.',
        doubt: null,
        doubt_for: null,
        asks_business: false,
        asks_product: false,
        change: null,
      };
    }

    const { suggestion, confidence, reason } = found;
    const wanted = officialTaxKey(suggestion.tax.data);
    const status = taxStatus(current, wanted);
    let doubt = this.doubtFor(product, context, found, current, proposal);
    let change: ProductTaxChange | null = null;
    if (status !== 'correcto' && !doubt) {
      const target = this.targetFor(suggestion, context, product);
      if (!target) {
        doubt = {
          for: 'tienda',
          text: context.organization_taxes
            ? `Tu organización no tiene creado el impuesto «${suggestion.tax.name}». Lo crea quien administra los impuestos de la organización.`
            : `Tu tienda no tiene creado el impuesto «${suggestion.tax.name}». Créalo en Impuestos y vuelve a revisar.`,
        };
      } else {
        change = planTaxChange(product, target, suggestion.category.code);
      }
    }
    return {
      ...base,
      lowers: lowersTax(current, wanted),
      name_extra: found.extra,
      status,
      suggestion: {
        code: suggestion.category.code,
        category: suggestion.category.name,
        tax: suggestion.tax.name,
        treatment: suggestion.tax.data.treatment,
        source: suggestion.category.source_ref ?? suggestion.tax.source_ref,
        condition: suggestion.category.data.condition,
      },
      confidence,
      reason,
      doubt: status === 'correcto' ? null : (doubt?.text ?? null),
      doubt_for: status === 'correcto' ? null : (doubt?.for ?? null),
      asks_business: status !== 'correcto' && doubt?.business === true,
      asks_product:
        status !== 'correcto' && !!doubt && doubt.only_business !== true,
      change,
    };
  }

  // ─── Escritura ─────────────────────────────────────────────────────────

  /**
   * Aplica producto por producto: si uno falla, los demás siguen y se informa
   * cuál. Cada cambio exige que el producto siga como se vio al aprobar.
   */
  async apply(
    changes: ProductTaxChange[],
    options: {
      via: Exclude<ProductTaxChangeVia, 'manual' | 'compra'>;
      batch_id?: string;
      reason?: string | null;
      reverts_batch_id?: string;
      signal?: AbortSignal;
    },
  ): Promise<TaxApplyResult> {
    const batch_id = options.batch_id ?? randomUUID();
    const results: TaxApplyItemResult[] = [];
    const applied: number[] = [];
    for (const change of changes) {
      const row = { product_id: change.product_id, name: change.name };
      if (change.unchanged) {
        results.push({ ...row, status: 'unchanged' });
        continue;
      }
      if (options.signal?.aborted) {
        results.push({
          ...row,
          status: 'skipped',
          message: 'No se alcanzó a aplicar: se interrumpió la operación.',
        });
        continue;
      }
      try {
        await this.productsService.update(
          change.product_id,
          taxUpdatePayload(change),
          {
            lean: true,
            skip_embedding_event: true,
            tax_change: {
              via: options.via,
              batch_id,
              reason: options.reason ?? null,
              reverts_batch_id: options.reverts_batch_id ?? null,
              expected: change.before,
            },
          },
        );
        applied.push(change.product_id);
        results.push({ ...row, status: 'applied' });
      } catch (error) {
        results.push({ ...row, status: 'error', message: errorText(error) });
      }
    }
    this.emitUpdated(applied);
    return {
      batch_id,
      applied: applied.length,
      unchanged: results.filter((row) => row.status === 'unchanged').length,
      failed: results.filter((row) =>
        ['error', 'skipped'].includes(row.status),
      ).length,
      results,
    };
  }

  /** Qué pasaría al deshacer un lote, sin escribir nada. */
  async planRevert(
    batch_id: string,
    product_ids?: number[],
  ): Promise<{ changes: ProductTaxChange[]; skipped: TaxApplyItemResult[] }> {
    if (!isTaxBatchId(batch_id)) throw batchNotFound();
    const rows = await this.prisma.audit_logs.findMany({
      where: {
        store_id: this.requireStoreId(),
        action: PRODUCT_TAX_CHANGE_ACTION,
        metadata: { path: ['batch_id'], equals: batch_id },
        ...(product_ids?.length && { resource_id: { in: product_ids } }),
      },
      select: {
        resource_id: true,
        old_values: true,
        new_values: true,
        metadata: true,
      },
      orderBy: { id: 'asc' },
    });
    if (!rows.length) throw batchNotFound();

    const byProduct = new Map<
      number,
      { first: ProductTaxState; last: ProductTaxState; name: string }
    >();
    for (const row of rows) {
      const before = parseProductTaxState(row.old_values);
      const after = parseProductTaxState(row.new_values);
      if (!row.resource_id || !before || !after) continue;
      const known = byProduct.get(row.resource_id);
      if (known) {
        // Entre dos pasadas del mismo lote alguien lo cambió a mano: se vuelve a
        // lo que dejó esa persona, no a lo que había antes.
        if (!sameProductTaxState(known.last, before)) known.first = before;
        known.last = after;
      } else {
        byProduct.set(row.resource_id, {
          first: before,
          last: after,
          name: metadataText(row.metadata, 'product_name') ?? '',
        });
      }
    }

    const [products, taxes] = await Promise.all([
      this.loadProducts({ id: { in: [...byProduct.keys()] } }),
      this.loadTaxesByIds(
        [...byProduct.values()].flatMap((row) =>
          row.first.assignments.map((tax) => tax.tax_category_id),
        ),
      ),
    ]);
    const current = new Map(products.map((product) => [product.id, product]));
    const fiscal = await this.settingsService.getFiscalData();
    const charges_iva = isVatResponsible(fiscal);
    const charges_inc = isIncResponsible(fiscal);
    const changes: ProductTaxChange[] = [];
    const skipped: TaxApplyItemResult[] = [];
    for (const [product_id, entry] of byProduct) {
      const skip = (message: string) =>
        skipped.push({
          product_id,
          name: entry.name,
          status: 'skipped',
          message,
        });
      const product = current.get(product_id);
      if (!product) {
        skip('El producto ya no está en el catálogo.');
        continue;
      }
      const now = taxStateOf(product);
      if (sameProductTaxState(now, entry.first)) {
        skipped.push({
          product_id,
          name: entry.name,
          status: 'unchanged',
          message: 'Ya tiene el impuesto que tenía antes.',
        });
        continue;
      }
      if (!sameProductTaxState(now, entry.last)) {
        skip('Su impuesto se cambió otra vez después; se deja como está.');
        continue;
      }
      if (entry.first.assignments.some((row) => !taxes.has(row.tax_category_id))) {
        skip('El impuesto que tenía antes ya no existe en la tienda.');
        continue;
      }
      const had = (type: string) =>
        entry.first.assignments.some(
          (row) =>
            effectiveTaxType(taxes.get(row.tax_category_id)?.tax_type) === type,
        );
      if (!charges_inc && had('inc')) {
        skip(
          'Antes tenía impuesto al consumo y tu tienda no figura como responsable de ese impuesto.',
        );
        continue;
      }
      if (!charges_iva && had('iva')) {
        skip('Antes tenía IVA y tu tienda ya no figura como responsable de IVA.');
        continue;
      }
      changes.push(this.restoreChange(product, entry.first, taxes));
    }
    return { changes, skipped };
  }

  async revertBatch(
    batch_id: string,
    options: {
      product_ids?: number[];
      /** Tanda: lo que falte vuelve en `remaining`. */
      limit?: number;
      signal?: AbortSignal;
    } = {},
  ): Promise<TaxApplyResult & { remaining: number }> {
    const { changes, skipped } = await this.planRevert(
      batch_id,
      options.product_ids,
    );
    const page = changes.slice(0, options.limit ?? changes.length);
    // Lo ya devuelto (por ejemplo, en la tanda anterior) no es una falla.
    const kept = skipped.filter((row) => row.status === 'skipped');
    const done = skipped.filter((row) => row.status === 'unchanged');
    const result = await this.apply(page, {
      via: 'revert',
      reverts_batch_id: batch_id,
      reason: 'Se deshizo un cambio de impuestos',
      signal: options.signal,
    });
    return {
      ...result,
      unchanged: result.unchanged + done.length,
      failed: result.failed + kept.length,
      results: [...result.results, ...kept, ...done],
      remaining: changes.length - page.length,
    };
  }

  /** Últimos cambios de impuesto, agrupados por aprobación. */
  async history(
    filter: { product_id?: number; batch_id?: string } = {},
  ): Promise<TaxHistoryBatch[]> {
    const base = {
      store_id: this.requireStoreId(),
      action: PRODUCT_TAX_CHANGE_ACTION,
      resource: 'products',
      ...(filter.product_id && { resource_id: filter.product_id }),
    };
    const rows = await this.prisma.audit_logs.findMany({
      where: {
        ...base,
        ...(filter.batch_id && {
          metadata: { path: ['batch_id'], equals: filter.batch_id },
        }),
      },
      select: {
        id: true,
        user_id: true,
        resource_id: true,
        created_at: true,
        old_values: true,
        new_values: true,
        metadata: true,
      },
      orderBy: { id: 'desc' },
      take: HISTORY_ROWS,
    });

    const batches = new Map<
      string,
      TaxHistoryBatch & {
        user_id: number | null;
        ids: Set<number>;
        undone: string | null;
      }
    >();
    const reverted = new Map<string, Set<number>>();
    // Un lote deshecho y vuelto a aplicar con el mismo id está vigente.
    const live = new Set<string>();
    for (const row of rows) {
      const undone = metadataText(row.metadata, 'reverts_batch_id');
      if (undone && row.resource_id) {
        const ids = reverted.get(undone) ?? new Set<number>();
        reverted.set(undone, ids.add(row.resource_id));
      }
      // Deshacer un lote grande va por tandas: en el historial es una sola fila.
      const batch_id = undone ? null : metadataText(row.metadata, 'batch_id');
      if (
        batch_id &&
        row.resource_id &&
        !reverted.get(batch_id)?.has(row.resource_id)
      ) {
        live.add(batch_id);
      }
      const key = undone ? `revert-${undone}` : (batch_id ?? `row-${row.id}`);
      let batch = batches.get(key);
      if (!batch) {
        batch = {
          batch_id,
          via: metadataText(row.metadata, 'via') ?? 'manual',
          approved_by: null,
          created_at: row.created_at,
          reason: metadataText(row.metadata, 'reason'),
          products: 0,
          reverted: false,
          items: [],
          user_id: row.user_id,
          ids: new Set(),
          undone,
        };
        batches.set(key, batch);
      }
      const from = parseProductTaxState(row.old_values);
      const to = parseProductTaxState(row.new_values);
      if (row.resource_id) batch.ids.add(row.resource_id);
      if (batch.items.length >= HISTORY_ITEMS) continue;
      batch.items.push({
        product_id: row.resource_id ?? 0,
        name: metadataText(row.metadata, 'product_name') ?? '',
        from: from ? describeProductTaxState(from) : '',
        to: to ? describeProductTaxState(to) : '',
      });
    }

    const recent = [...batches.values()].slice(0, HISTORY_BATCHES);
    const user_ids = [
      ...new Set(recent.flatMap((row) => (row.user_id ? [row.user_id] : []))),
    ];
    const users = user_ids.length
      ? await this.prisma.users.findMany({
          where: { id: { in: user_ids } },
          select: { id: true, first_name: true, last_name: true },
        })
      : [];
    const names = new Map(
      users.map((user) => [
        user.id,
        [user.first_name, user.last_name].filter(Boolean).join(' '),
      ]),
    );
    // Con la lectura llena, un lote grande puede venir a medias: se cuenta.
    const truncated = rows.length === HISTORY_ROWS;
    const countBy = (key: string, value: string) =>
      this.prisma.audit_logs.count({
        where: { ...base, metadata: { path: [key], equals: value } },
      });
    return Promise.all(
      recent.map(async ({ user_id, ids, undone, ...batch }) => {
        const { batch_id } = batch;
        let products = ids.size;
        // Con una parte sin deshacer, el resto todavía se puede deshacer.
        let is_reverted =
          batch_id !== null &&
          !live.has(batch_id) &&
          [...ids].every((id) => reverted.get(batch_id)?.has(id));
        if (truncated && undone) {
          products = await countBy('reverts_batch_id', undone);
        } else if (truncated && batch_id !== null) {
          products = await countBy('batch_id', batch_id);
          is_reverted =
            is_reverted &&
            (await countBy('reverts_batch_id', batch_id)) >= products;
        }
        return {
          ...batch,
          products,
          reverted: is_reverted,
          approved_by: user_id ? (names.get(user_id) ?? null) : null,
        };
      }),
    );
  }

  // ─── Reglas ────────────────────────────────────────────────────────────

  private suggest(
    product: TaxReviewProduct,
    context: TaxReviewContext,
    current: string,
    proposal?: TaxProposalInput,
  ): {
    suggestion: FiscalCategorySuggestion;
    confidence: TaxConfidence;
    reason: string;
    /** Otra categoría igual de parecida, con otro impuesto. */
    ambiguous: string[];
    /** Palabras del nombre que la tabla no explica. */
    extra: string[];
  } | null {
    const byCode = (code: string) =>
      context.official.find((row) => row.category.code === code) ?? null;
    // El Excel y la edición masiva cambian el impuesto y conservan la categoría:
    // si se contradicen, la categoría guardada deja de ser prueba suficiente.
    const savedConfidence = (row: FiscalCategorySuggestion): TaxConfidence =>
      current === 'ninguno' || current === officialTaxKey(row.tax.data)
        ? 'alta'
        : 'media';
    if (proposal) {
      const suggestion = byCode(proposal.fiscal_category_code);
      if (!suggestion) return null;
      // Quien propone no puede quitar una duda: el nombre se vuelve a comparar
      // con la tabla, salvo que el producto ya esté clasificado así.
      const match =
        product.fiscal_category_code === suggestion.category.code
          ? null
          : matchTaxCategory(product, context.official);
      const disputed =
        !!match &&
        (match.alternatives.length > 0 ||
          (match.exact_phrase &&
            match.suggestion.tax.code !== suggestion.tax.code));
      const same = match?.suggestion.category.code === suggestion.category.code;
      // «Alta» solo la da la tabla (o la clasificación guardada), no quien propone.
      const ceiling: TaxConfidence =
        product.fiscal_category_code === suggestion.category.code
          ? savedConfidence(suggestion)
          : match && (same || match.confidence === 'baja')
            ? match.confidence
            : 'media';
      const stated = proposal.confidence ?? 'media';
      return {
        suggestion,
        // `TAX_CONFIDENCES` va de más a menos: gana la más baja.
        confidence:
          TAX_CONFIDENCES[
            Math.max(
              TAX_CONFIDENCES.indexOf(ceiling),
              TAX_CONFIDENCES.indexOf(stated),
            )
          ],
        reason:
          proposal.reason?.trim() ||
          (match && same
            ? matchReason(match.matched)
            : `Es «${suggestion.category.name}».`),
        extra: match && same ? match.extra : [],
        ambiguous: disputed
          ? [match.suggestion.category.name, ...match.alternatives].filter(
              (name) => name !== suggestion.category.name,
            )
          : [],
      };
    }
    const saved = product.fiscal_category_code
      ? byCode(product.fiscal_category_code)
      : null;
    if (saved) {
      return {
        suggestion: saved,
        confidence: savedConfidence(saved),
        reason: `El producto ya está clasificado como «${saved.category.name}».`,
        ambiguous: [],
        extra: [],
      };
    }
    const match = matchTaxCategory(product, context.official);
    if (match) {
      return {
        suggestion: match.suggestion,
        confidence: match.confidence,
        reason: matchReason(match.matched),
        ambiguous: match.alternatives,
        extra: match.extra,
      };
    }
    if (product.product_type === 'prepared' && context.restaurant) {
      const suggestion = byCode('RESTAURANTE');
      if (suggestion) {
        return {
          suggestion,
          confidence: 'media',
          reason: 'Es un plato preparado en tu restaurante.',
          ambiguous: [],
          extra: [],
        };
      }
    }
    return null;
  }

  /** Lo que no se cambia solo, y quién debe resolverlo. */
  private doubtFor(
    product: TaxReviewProduct,
    context: TaxReviewContext,
    found: NonNullable<ReturnType<ProductTaxReviewService['suggest']>>,
    current: string,
    proposal?: TaxProposalInput,
  ): Doubt | null {
    const { suggestion, confidence } = found;
    const { category, tax } = suggestion;
    const accountant = (text: string): Doubt => ({ for: 'contador', text });
    const wantedKind = fiscalCodeKind(category.code);
    const kind = productKind(product.product_type);

    if (found.ambiguous.length) {
      return accountant(
        `También podría ser «${found.ambiguous.join('» o «')}», que paga otro impuesto.`,
      );
    }
    if (confidence === 'baja') {
      return accountant('El nombre solo coincide en parte con la tabla oficial.');
    }
    if (current === 'mixto') {
      return accountant(
        'Tiene más de un IVA o impuesto al consumo; hay que decidir cuál queda.',
      );
    }
    if ((wantedKind === 'service') !== (kind === 'service')) {
      return accountant(
        'La categoría y el producto no son de la misma naturaleza (servicio o artículo).',
      );
    }
    if (
      category.code === 'FRANQUICIA' ||
      (wantedKind === 'prepared' && (!context.restaurant || kind === 'good')) ||
      (wantedKind === 'good' && kind === 'prepared') ||
      (kind === 'good' && context.restaurant && !context.retail)
    ) {
      return accountant(
        'El impuesto cambia si se vende como comida o bebida de restaurante o como artículo de tienda.',
      );
    }
    if (officialTaxKey(tax.data) === null) {
      return accountant(
        `«${tax.name}» no es un porcentaje del precio y no se asigna desde aquí.`,
      );
    }
    if (tax.data.treatment !== 'excluido') {
      if (tax.data.tax_type === 'iva' && !context.charges_iva) {
        return accountant(NOT_VAT_RESPONSIBLE);
      }
      if (tax.data.tax_type === 'inc' && !context.charges_inc) {
        return accountant(
          'Tu tienda no figura como responsable del impuesto al consumo.',
        );
      }
    }
    const dish =
      wantedKind === 'prepared' &&
      kind === 'prepared' &&
      tax.data.tax_type === 'inc';
    const own = proposal?.condition_ok
      ? null
      : this.productDoubt(product, found, current, dish);
    // La franquicia cambia el impuesto de toda la carta, también de cafetería y
    // bar, cuya condición en la tabla no la nombra.
    const franchise =
      dish &&
      confidence !== 'alta' &&
      !proposal?.not_franchise &&
      !(proposal?.condition_ok && FRANCHISE.test(category.data.condition ?? ''));
    if (!franchise) return own;
    return own
      ? { ...own, business: true }
      : {
          for: 'tienda',
          text: askFranchise(context),
          business: true,
          only_business: true,
        };
  }

  /** Lo que solo la persona sabe de este producto y no de su negocio. */
  private productDoubt(
    product: TaxReviewProduct,
    found: NonNullable<ReturnType<ProductTaxReviewService['suggest']>>,
    current: string,
    dish: boolean,
  ): Doubt | null {
    const { suggestion, confidence } = found;
    const { category, tax } = suggestion;
    const condition = dish
      ? dishCondition(category.data.condition)
      : category.data.condition;
    const ask = (text: string): Doubt => ({
      for: 'tienda',
      text: [text, condition].filter(Boolean).join(' '),
    });
    const wanted = officialTaxKey(tax.data);
    // Una palabra de más puede sacar al producto de un trato especial, no de la
    // tarifa general. Un plato se reconoce por su tipo, no por cómo se llame.
    if (
      found.extra.length &&
      wanted !== GENERAL_TAX_KEY &&
      fiscalCodeKind(category.code) !== 'prepared'
    ) {
      return ask(
        `Su nombre también dice «${found.extra.join('», «')}». Confirma que es «${category.name}» antes de cambiarlo.`,
      );
    }
    if (confidence !== 'alta' && lowersTax(current, wanted)) {
      if (product.fiscal_category_code === category.code) {
        return ask(
          `Está clasificado como «${category.name}», pero hoy tiene otro impuesto y quizá alguien lo corrigió. Confirma que sí es «${category.name}» antes de bajárselo.`,
        );
      }
      // Un plato sin condición propia solo depende de la respuesta del negocio.
      if (!dish || condition) {
        return ask(
          `El cambio le baja el impuesto. Confirma que es «${category.name}» antes de hacerlo.`,
        );
      }
    }
    if (condition && (confidence !== 'alta' || /\buvt\b/i.test(condition))) {
      return ask('Confirma esto antes de cambiarlo:');
    }
    return null;
  }

  private targetFor(
    suggestion: FiscalCategorySuggestion,
    context: TaxReviewContext,
    product: TaxPlanProduct,
  ): TaxTarget | null {
    if (suggestion.tax.data.treatment === 'excluido') return { kind: 'excluded' };
    const category = findStoreTax(
      suggestion.tax.data,
      context.taxes,
      context.store_id,
      product.assignments.map((row) => row.category.id),
    );
    return category ? { kind: 'tax', category } : null;
  }

  // ─── Apoyo ─────────────────────────────────────────────────────────────

  private reviewWhere(input: TaxReviewInput): Prisma.productsWhereInput {
    if (input.product_ids?.length) return { id: { in: input.product_ids } };
    const terms = [
      ...new Set(
        [input.search ?? '', ...(input.search_terms ?? [])]
          .map((term) => term.trim())
          .filter((term) => term.length > 1)
          .flatMap((term) => [term, withoutAccents(term)]),
      ),
    ].slice(0, 40);
    return {
      // Los insumos no se venden: no llevan impuesto de venta.
      is_sellable: true,
      ...(terms.length && {
        OR: terms.flatMap((term): Prisma.productsWhereInput[] => [
          { name: { contains: term, mode: 'insensitive' } },
          {
            product_categories: {
              some: {
                categories: { name: { contains: term, mode: 'insensitive' } },
              },
            },
          },
        ]),
      }),
      ...(input.only_without_tax && {
        iva_excluded: false,
        product_tax_assignments: { none: {} },
      }),
    };
  }

  private toProduct(row: ProductRow): TaxReviewProduct {
    const sale = Number(row.sale_price ?? 0);
    return {
      id: row.id,
      name: row.name,
      sku: row.sku ?? null,
      product_type: String(row.product_type ?? 'physical'),
      iva_excluded: row.iva_excluded === true,
      fiscal_category_code: row.fiscal_category_code ?? null,
      brand: row.brands?.name ?? null,
      variant_prices: (row.product_variants ?? []).length > 0,
      price: row.is_on_sale && sale > 0 ? sale : Number(row.base_price ?? 0),
      categories: (row.product_categories ?? []).flatMap((link) =>
        link.categories?.name ? [link.categories.name] : [],
      ),
      assignments: (row.product_tax_assignments ?? []).map((link) => ({
        is_inclusive: link.is_inclusive === true,
        category: link.tax_categories,
      })),
    };
  }

  /** De la tienda, de su organización o generales; nunca de otra organización. */
  private async loadTaxesByIds(
    ids: number[],
  ): Promise<Map<number, StoreTaxCategory>> {
    if (!ids.length) return new Map();
    const { store_id, organization_id } = await this.taxOwner();
    const rows: StoreTaxCategory[] = await this.prisma
      .withoutScope()
      .tax_categories.findMany({
        where: {
          id: { in: [...new Set(ids)] },
          OR: [
            { store_id },
            { store_id: null, organization_id },
            { store_id: null, organization_id: null },
          ],
        },
        select: TAX_CATEGORY_SELECT,
      });
    return new Map(rows.map((row) => [row.id, row]));
  }

  /** De quién son los impuestos que usa la tienda. */
  private async taxOwner(): Promise<{
    store_id: number;
    organization_id: number;
    by_organization: boolean;
  }> {
    const store_id = this.requireStoreId();
    const organization_id =
      RequestContextService.getOrganizationId() ??
      (
        await this.prisma.stores.findUnique({
          where: { id: store_id },
          select: { organization_id: true },
        })
      )?.organization_id;
    if (!organization_id) {
      throw new VendixHttpException(ErrorCodes.ORG_CONTEXT_001);
    }
    const scope = await this.fiscalScope.requireFiscalScope(organization_id);
    return {
      store_id,
      organization_id,
      by_organization: scope === 'ORGANIZATION',
    };
  }

  private restoreChange(
    product: TaxReviewProduct,
    state: ProductTaxState,
    taxes: Map<number, StoreTaxCategory>,
  ): ProductTaxChange {
    return compareTax(product, {
      ...product,
      iva_excluded: state.iva_excluded,
      fiscal_category_code: state.fiscal_category_code,
      assignments: state.assignments.flatMap((row) => {
        const category = taxes.get(row.tax_category_id);
        return category ? [{ category, is_inclusive: row.is_inclusive }] : [];
      }),
    });
  }

  /** Ventas completadas recientes: a esas facturas no las toca el cambio. */
  private async attachRecentSales(items: ProductTaxReviewItem[]): Promise<void> {
    const ids = items
      .filter((item) => item.status !== 'correcto')
      .map((item) => item.product_id);
    if (!ids.length) return;
    const since = new Date(Date.now() - TAX_REVIEW_SALES_DAYS * 86_400_000);
    const rows = await this.prisma.order_items.groupBy({
      by: ['product_id'],
      where: {
        product_id: { in: ids },
        orders: {
          state: { in: [...COMPLETED_SALE_STATES] },
          created_at: { gte: since },
        },
      },
      _count: { _all: true },
    });
    const counts = new Map<number, number>(
      rows.map((row): [number, number] => [
        Number(row.product_id),
        Number(row._count._all),
      ]),
    );
    for (const item of items) {
      item.recent_sales = counts.get(item.product_id) ?? 0;
    }
  }

  /** Un solo evento por lote para la búsqueda; nunca rompe la respuesta. */
  private emitUpdated(product_ids: number[]): void {
    const store_id = RequestContextService.getStoreId();
    const organization_id = RequestContextService.getOrganizationId();
    if (!product_ids.length || !store_id || !organization_id) return;
    try {
      this.eventEmitter.emit('products.bulk_updated', {
        store_id,
        organization_id,
        product_ids,
      });
    } catch (error) {
      this.logger.warn(
        `No se pudo emitir products.bulk_updated: ${errorText(error)}`,
      );
    }
  }

  private requireStoreId(): number {
    const store_id = RequestContextService.getStoreId();
    if (!store_id) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    return store_id;
  }
}

function taxStatus(current: string, wanted: string | null): TaxReviewStatus {
  if (current === wanted) return 'correcto';
  if (current === 'ninguno') return 'sin_impuesto';
  const zero = ['excluido', 'iva:0', 'excluido_como_cero'];
  return wanted !== null && zero.includes(current) && zero.includes(wanted)
    ? 'excluido_vs_exento'
    : 'no_corresponde';
}

const FRANCHISE = /franquicia/i;

/**
 * La condición de un plato sin lo que no depende del producto: la franquicia se
 * pregunta aparte, una vez, y si la tienda cobra consumo ya se comprobó.
 */
function dishCondition(condition: string | null): string | null {
  const own = (condition ?? '')
    .split(/(?<=\.)\s+/)
    .filter(
      (sentence) =>
        !FRANCHISE.test(sentence) && !/responsable del?\b.*consumo/i.test(sentence),
    )
    .join(' ')
    .trim();
  return own || null;
}

const askFranchise = ({ official }: TaxReviewContext) =>
  franchiseQuestion(
    official.find((row) => row.category.code === 'FRANQUICIA')?.tax.name ?? null,
  );

/** Tiene un IVA mayor que cero: la misma señal que rechaza la venta. */
const chargesVat = (product: TaxPlanProduct) =>
  product.assignments.some(
    ({ category }) =>
      (category.tax_type ?? '').toLowerCase() === 'iva' &&
      category.tax_rates.some((row) => Number(row.rate) > 0),
  );

const matchReason = (phrase: string) =>
  `Coincide con «${phrase}» de la tabla oficial.`;

function withoutAccents(text: string): string {
  return text.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

function metadataText(metadata: unknown, key: string): string | null {
  if (!metadata || typeof metadata !== 'object') return null;
  const value = (metadata as Record<string, unknown>)[key];
  return typeof value === 'string' && value ? value : null;
}

function batchNotFound(): VendixHttpException {
  return new VendixHttpException(
    ErrorCodes.SYS_NOT_FOUND_001,
    'No se encontró ese cambio de impuestos en esta tienda.',
  );
}

function errorText(error: unknown): string {
  if (error instanceof VendixHttpException) {
    const body = error.getResponse() as { message?: string };
    return body?.message ?? error.message;
  }
  return error instanceof Error ? error.message : 'Error desconocido';
}
