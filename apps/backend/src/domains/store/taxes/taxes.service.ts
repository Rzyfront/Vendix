import {
  Injectable,
  NotFoundException,
  ForbiddenException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';

import {
  CreateTaxCategoryDto,
  UpdateTaxCategoryDto,
  TaxCategoryQueryDto,
  TaxFiscalType,
} from './dto';
import { RequestContextService } from '@common/context/request-context.service';
import {
  resolveLineTotals as resolveLineTotalsPure,
  type ResolvedLineTotals,
  type TaxRateForResolution,
} from './utils/tax-inclusive-math.util';
import {
  buildCategoryUpdateData,
  buildRateUpdateData,
  computeTaxStats,
  archiveFilter,
} from './utils/tax-category-persistence.util';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import {
  assertSalesTaxType,
  assertLegacyWithholdingUpdate,
  salesTaxTypeWhere,
  LEGACY_WITHHOLDING_NAME_CONFLICT_MESSAGE,
  SALES_TAX_NAME_CONFLICT_MESSAGE,
} from './utils/sales-tax-type.util';
import {
  FiscalScopeService,
  OrganizationFiscalScope,
} from '@common/services/fiscal-scope.service';

/**
 * Tipo explícito del retorno de `calculateProductTaxes` (F-065/ERR-23,
 * CP-pos-exclusive-tax-double-charge). Existe SOLO para poder declarar
 * `has_tax_assignment` como OPCIONAL en la superficie de tipos: sin esta
 * anotación, TS infiere el campo como obligatorio (está presente en todo
 * literal que retorna el método) y `CalculatedTaxInfo`/`CatalogTaxInfo`/
 * `DeclaredGrossTaxInfo` en `payments.service.ts` — derivados vía
 * `Awaited<ReturnType<TaxesService['calculateProductTaxes']>>` — dejan de
 * compilar en cada objeto construido a mano que todavía no lo declara
 * (archivo prohibido en este cambio; ver BLOCKER REPORT de la ejecución).
 * `resolved_from` se mantiene `string` (no el literal `'catalog'`) a
 * propósito: es la misma razón documentada más abajo por la que el método
 * nunca tuvo tipo de retorno explícito — un literal ahí colapsaría la
 * intersección con `{ resolved_from: 'declared_gross' }` a `never`.
 */
interface CalculateProductTaxesResult {
  total_rate: number;
  total_tax_amount: number;
  base: number;
  total: number;
  taxes: {
    tax_rate_id: number;
    name: string;
    rate: number;
    tax_type: TaxFiscalType;
    is_inclusive: boolean;
    amount: number;
    base: number;
  }[];
  unclosed_residual_cents: number;
  invalid_inputs: unknown[];
  /** F-065/ERR-23 — ver docblock de `calculateProductTaxes` más abajo. */
  has_tax_assignment?: boolean;
  resolved_from: string;
}

const PRODUCT_TAX_ASSIGNMENT_INCLUDE = {
  tax_categories: {
    include: {
      tax_rates: {
        where: {
          // In a multi-tenant environment, rates should belong to the store or be global.
          // StorePrismaService filters by store_id automatically.
        },
      },
    },
  },
} satisfies Prisma.product_tax_assignmentsInclude;

type ProductTaxAssignment = Prisma.product_tax_assignmentsGetPayload<{
  include: typeof PRODUCT_TAX_ASSIGNMENT_INCLUDE;
}>;

@Injectable()
export class TaxesService {
  constructor(
    private prisma: StorePrismaService,
    private fiscalScope: FiscalScopeService,
  ) {}

  private async getFiscalContext(): Promise<{
    organization_id: number;
    store_id: number;
    fiscal_scope: OrganizationFiscalScope;
  }> {
    const context = RequestContextService.getContext();
    const store_id = context?.store_id;
    let organization_id = context?.organization_id;

    if (!store_id) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }

    if (!organization_id) {
      const store = await this.prisma.withoutScope().stores.findUnique({
        where: { id: store_id },
        select: { organization_id: true },
      });
      organization_id = store?.organization_id;
    }

    if (!organization_id) {
      throw new VendixHttpException(ErrorCodes.ORG_CONTEXT_001);
    }

    const fiscal_scope =
      await this.fiscalScope.requireFiscalScope(organization_id);
    return { organization_id, store_id, fiscal_scope };
  }

  /**
   * Calculates taxes for a product based on its assignments.
   *
   * Semántica (A.3 / ADR-02 + F-005): `basePrice` es el precio FINAL ya
   * resuelto (sale/tier/override, F-011) — nunca `base_price` crudo. Lo
   * inclusivo NO crece el total: se despeja `B = G / (1 + Σ r_incl)` con
   * truncado DIAN (misma matemática que invoice-calculator.resolveTaxableBase,
   * ver `utils/tax-inclusive-math.util.ts`); lo agregado suma sobre la base
   * neta. Agregado puro = fórmula idéntica a la histórica salvo el truncado a
   * centavos que exige F-005 (solo difiere en fracciones de centavo).
   *
   * `options.client` permite pasar el cliente de una transacción en curso. Sin
   * él, la consulta sale por `this.prisma`, o sea por OTRA conexión del pool:
   * llamado desde dentro de un `$transaction` eso toma una segunda conexión
   * mientras la primera sostiene locks, y con suficientes cobros concurrentes el
   * pool (`new Pool(...)` sin `max` ⇒ 10 conexiones) se queda sin ninguna libre y
   * nadie avanza. Los llamadores que ya están en una transacción deben pasar su
   * `tx`. Es opcional para no romper a quienes llaman fuera de transacción.
   *
   * `options.store_id` es OBLIGATORIO en la práctica cuando se pasa `client`:
   * `$transaction` sale del `baseClient` (`base-prisma.service.ts:43-45`), no del
   * `scoped_client`, así que el `tx` NO lleva el scoping de la extensión y el
   * filtro de tenant que `product_tax_assignments` tenía automáticamente
   * (`store-prisma.service.ts:436` → `{ products: { store_id } }`) hay que
   * reponerlo a mano. Sin `client`, el scoping automático sigue aplicando y el
   * filtro extra es redundante pero inocuo.
   *
   * `has_tax_assignment` (F-065, ERR-23 — CP-pos-exclusive-tax-double-charge):
   * `true` si el producto tiene al menos una fila viva en
   * `product_tax_assignments` (aunque esa asignación resuelva a una tasa de
   * 0 %); `false` cuando NO hay ninguna. Antes de este campo, «sin
   * impuestos asignados» y «con impuestos resueltos a cero» eran
   * indistinguibles: ambos devolvían `{ total_tax_amount: 0, taxes: [] }`.
   * Caso real: la purga de productos de Roma Motos borró asignaciones
   * fiscales de productos con líneas de mesa abiertas; al cerrar la cuenta,
   * la normalización tomaba el retorno como «producto exento» y emitía el
   * documento con base inflada e IVA cero (sub-declaración DIAN invisible).
   * ADR-10: esta bandera describe solo el catálogo ACTUAL. No demuestra
   * que una línea nueva perdió un impuesto ni justifica bloquear su cobro.
   * Una línea previamente gravada se conserva por su snapshot persistido;
   * diagnosticar una pérdida real exige evidencia histórica independiente.
   * El resolver no lanza ni cambia su comportamiento por defecto.
   */
  // CAVEAT (QUI-772 / 2026-08-31). Este resolver SUMA todas las tasas de
  // todas las categorías. El otro camino,
  // `OrdersService.resolveLineTaxesForOrder` (venta fresca POS), elige
  // UNA y descarta el resto (`break` + `take: 1`). Para el mismo producto
  // multi-impuesto los dos persisten `order_item_taxes` distintos y este
  // cobra más. Antes de tocar la política de acá, mirá el CAVEAT de allá:
  // cambiar uno solo ensancha la grieta. Ver QUI-772.
  async calculateProductTaxes(
    productId: number,
    basePrice: number,
    options?: {
      client?: { product_tax_assignments: { findMany: (args: any) => any } };
      store_id?: number;
      /** Filas ya leídas con {@link loadProductTaxAssignments}. */
      assignments?: ProductTaxAssignment[];
    },
  ): Promise<CalculateProductTaxesResult> {
    const db = options?.client ?? this.prisma;
    const assignments =
      options?.assignments ??
      (await db.product_tax_assignments.findMany({
        where: {
          product_id: productId,
          ...(options?.store_id != null
            ? { products: { store_id: options.store_id } }
            : {}),
        },
        include: PRODUCT_TAX_ASSIGNMENT_INCLUDE,
      }));

    const rows: {
      tax_rate_id: number;
      name: string;
      rate: number;
      tax_type: TaxFiscalType;
      is_inclusive: boolean;
    }[] = [];

    for (const assignment of assignments) {
      if (assignment.tax_categories?.tax_rates) {
        // Fiscal type is owned by the category (source of truth) and carried
        // down to each rate row so the downstream breakdown stays typed.
        const taxType =
          (assignment.tax_categories.tax_type as TaxFiscalType | null) ??
          TaxFiscalType.IVA;
        // Verdad por asignación (ADR-01): la fila de `product_tax_assignments`
        // manda; la tasa aporta el default canónico (categoría→tasa→false,
        // F-012) cuando la asignación no lo trae.
        const assignmentInclusive =
          (assignment as { is_inclusive?: boolean | null }).is_inclusive ??
          undefined;
        for (const rate of assignment.tax_categories.tax_rates) {
          const rateVal = Number(rate.rate);
          const rateInclusive =
            (rate as { is_inclusive?: boolean | null }).is_inclusive ?? false;
          rows.push({
            tax_rate_id: rate.id,
            name: rate.name,
            rate: Number.isFinite(rateVal) && rateVal > 0 ? rateVal : 0,
            tax_type: taxType,
            is_inclusive: assignmentInclusive ?? rateInclusive,
          });
        }
      }
    }

    // Dueño único del despeje (F-003): la misma función pura que consumen
    // POS/vitrina/checkout/orders, así ningún canal reimplementa la fórmula.
    const resolved = this.resolveLineTotals(basePrice, rows);

    const taxes = rows.map((row, index) => ({
      ...row,
      amount: resolved.taxes[index].amount,
      base: resolved.taxes[index].base,
    }));

    return {
      total_rate: resolved.total_rate,
      total_tax_amount: resolved.total_tax_amount,
      base: resolved.base,
      total: resolved.total,
      taxes,
      // ADR-10/B.3 (ERR-03): el kernel (`resolveLineTotalsPure`) YA calcula
      // estos dos campos; antes de este cambio el `return` los tiraba y el
      // único aviso del carril del dinero (`payments.service.ts`,
      // `invertDeclaredGross`) quedaba gateado en un valor que nunca podía
      // llegar. Se propagan tal cual, sin recomputar nada.
      unclosed_residual_cents: resolved.unclosed_residual_cents,
      invalid_inputs: resolved.invalid_inputs,
      // F-065/ERR-23: discrimina «sin impuestos asignados» de «impuestos
      // resueltos a cero» — ver docblock de la función. Aditivo: un
      // consumidor que lo ignore sigue funcionando igual que antes.
      has_tax_assignment: assignments.length > 0,
      // Discriminante de procedencia (ADR-03/ADR-10): ÉSTE es el único sitio
      // donde nace un desglose SIN invertir. No se anota un tipo de retorno
      // explícito a propósito: dejar que TS infiera `resolved_from: string`
      // (en vez de fijar aquí el literal `'catalog'`) es lo que permite que
      // `CatalogTaxInfo` y `DeclaredGrossTaxInfo`, en `payments.service.ts`,
      // sigan siendo intersecciones válidas y NO colapsen a `never` — ver el
      // comentario en `payments.service.ts` junto a `catalogTaxInfo`.
      resolved_from: 'catalog',
    };
  }

  /** Asignaciones de impuesto de varios productos, en una sola lectura. */
  async loadProductTaxAssignments(
    productIds: number[],
    options?: {
      client?: { product_tax_assignments: { findMany: (args: any) => any } };
      store_id?: number;
    },
  ): Promise<Map<number, ProductTaxAssignment[]>> {
    const db = options?.client ?? this.prisma;
    const rows: ProductTaxAssignment[] =
      await db.product_tax_assignments.findMany({
        where: {
          product_id: { in: productIds },
          ...(options?.store_id != null
            ? { products: { store_id: options.store_id } }
            : {}),
        },
        include: PRODUCT_TAX_ASSIGNMENT_INCLUDE,
        orderBy: [{ product_id: 'asc' }, { tax_category_id: 'asc' }],
      });
    const byProduct = new Map<number, ProductTaxAssignment[]>();
    for (const row of rows) {
      const own = byProduct.get(row.product_id) ?? [];
      own.push(row);
      byProduct.set(row.product_id, own);
    }
    return byProduct;
  }

  /**
   * Dueño único del despeje por línea (F-003): checkout/POS/orders consumen
   * ESTA función en vez de reimplementar subtotal+impuesto. Síncrona y pura
   * por delegación (sin DB): `finalPrice` es el precio FINAL resuelto
   * (sale/tier/override, F-011), `rates` las tasas con su flag.
   */
  resolveLineTotals(
    finalPrice: number,
    rates: TaxRateForResolution[],
  ): ResolvedLineTotals {
    return resolveLineTotalsPure(finalPrice, rates);
  }

  async create(createTaxCategoryDto: CreateTaxCategoryDto, user: any) {
    const context = await this.getFiscalContext();
    if (context.fiscal_scope === 'ORGANIZATION') {
      throw new VendixHttpException(ErrorCodes.TAX_MANAGED_BY_ORGANIZATION_001);
    }
    // A3/A5: withholdings are not sales taxes (also guards Vex and the wizard).
    assertSalesTaxType(createTaxCategoryDto.tax_type);

    // Idempotent upsert-by-(store_id, name). The fiscal wizard's "use Colombian
    // defaults" and manual creation can both target the same category name;
    // an unconditional create() duplicated categories. Uniqueness is enforced
    // via partial unique indexes that Prisma cannot model as a compound
    // unique, so we emulate the upsert with a scope-safe findFirst (mirrors
    // DefaultTaxesSeederService). Only reachable for fiscal_scope=STORE — the
    // ORGANIZATION rejection above still stands.
    // H4: only sales taxes can be «re-created»; a hidden legacy withholding with
    // the same name must never be rewritten by this upsert.
    const existing = await this.prisma.tax_categories.findFirst({
      where: {
        name: createTaxCategoryDto.name,
        store_id: context.store_id,
        AND: [salesTaxTypeWhere()],
      },
      select: { id: true },
    });
    if (!existing) {
      // (store_id, name) is unique in the DB, so a new row cannot coexist with a
      // hidden legacy withholding of the same name: fail clearly, touch nothing.
      const legacy = await this.prisma.tax_categories.findFirst({
        where: { name: createTaxCategoryDto.name, store_id: context.store_id },
        select: { id: true },
      });
      if (legacy) {
        throw new VendixHttpException(
          ErrorCodes.SYS_CONFLICT_001,
          LEGACY_WITHHOLDING_NAME_CONFLICT_MESSAGE,
        );
      }
    }

    const is_inclusive = createTaxCategoryDto.is_inclusive ?? false;

    if (existing) {
      // The upsert is the "edit" path of the fiscal wizard / manual re-create:
      // percentage, kind and «Incluido» must be persisted, not silently dropped.
      // «Incluido» only when it comes in the payload (P2-3): re-creating by
      // name without it must not reset an «Incluido» category to «Agregado».
      const inclusive_patch =
        createTaxCategoryDto.is_inclusive !== undefined
          ? { is_inclusive: createTaxCategoryDto.is_inclusive }
          : {};
      const updated = await this.prisma.tax_categories.update({
        where: { id: existing.id },
        data: {
          description: createTaxCategoryDto.description,
          tax_type: createTaxCategoryDto.tax_type ?? TaxFiscalType.IVA,
          ...inclusive_patch,
          // Re-creating an archived category brings it back (RQ5.8).
          archived_at: null,
        },
        include: {
          tax_rates: true,
        },
      });
      await this.prisma.tax_rates.updateMany({
        where: { tax_category_id: existing.id },
        data: buildRateUpdateData({
          rate: createTaxCategoryDto.rate,
          is_compound: createTaxCategoryDto.is_compound,
          sort_order: createTaxCategoryDto.sort_order,
          is_inclusive: createTaxCategoryDto.is_inclusive,
        }),
      });
      return updated;
    }

    try {
      return await this.createCategory(
        createTaxCategoryDto,
        context.store_id,
        is_inclusive,
      );
    } catch (error) {
      // The findFirst + create pair is not atomic: a concurrent create with the
      // same name hits the unique index. Same 409 as the organization service.
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw new VendixHttpException(
          ErrorCodes.SYS_CONFLICT_001,
          SALES_TAX_NAME_CONFLICT_MESSAGE,
        );
      }
      throw error;
    }
  }

  private createCategory(
    createTaxCategoryDto: CreateTaxCategoryDto,
    store_id: number,
    is_inclusive: boolean,
  ) {
    return this.prisma.tax_categories.create({
      data: {
        name: createTaxCategoryDto.name,
        description: createTaxCategoryDto.description,
        tax_type: createTaxCategoryDto.tax_type ?? TaxFiscalType.IVA,
        is_inclusive,
        store_id,
        tax_rates: {
          create: {
            name: createTaxCategoryDto.name,
            rate: Number(createTaxCategoryDto.rate) / 100,
            store_id,
            is_compound: createTaxCategoryDto.is_compound || false,
            priority: createTaxCategoryDto.sort_order || 0,
            is_inclusive,
          },
        },
      },
      include: {
        tax_rates: true,
      },
    });
  }

  /**
   * KPI counts over every category of the store (or organization, when the
   * fiscal scope is ORGANIZATION) — never just the current page.
   */
  async getStats() {
    const context = await this.getFiscalContext();
    const categories =
      context.fiscal_scope === 'ORGANIZATION'
        ? await this.prisma.withoutScope().tax_categories.findMany({
            where: {
              organization_id: context.organization_id,
              store_id: null,
              AND: [salesTaxTypeWhere()],
            },
            include: { tax_rates: true },
          })
        : await this.prisma.tax_categories.findMany({
            where: { AND: [salesTaxTypeWhere()] },
            include: { tax_rates: true },
          });
    return computeTaxStats(categories);
  }

  async findAll(query: TaxCategoryQueryDto) {
    const context = await this.getFiscalContext();
    const { page = 1, limit = 10, search, status } = query;
    const skip = (page - 1) * limit;
    // A4: legacy withholding categories are kept but no longer listed.
    const where: Prisma.tax_categoriesWhereInput = {
      ...archiveFilter(status),
      AND: [salesTaxTypeWhere()],
    };

    if (search)
      where.OR = [{ name: { contains: search, mode: 'insensitive' } }];

    // ✅ BYPASS MANUAL ELIMINADO - ahora usa scoping automático de PrismaService
    // El filtro store_id se aplica automáticamente según el contexto del usuario
    // Los usuarios solo pueden ver tax_categories de su store actual

    if (context.fiscal_scope === 'ORGANIZATION') {
      where.organization_id = context.organization_id;
      where.store_id = null;
      const [taxCategories, total] = await Promise.all([
        this.prisma.withoutScope().tax_categories.findMany({
          where,
          skip,
          take: limit,
          include: { tax_rates: true },
        }),
        this.prisma.withoutScope().tax_categories.count({ where }),
      ]);

      return {
        data: taxCategories,
        meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
      };
    }

    const rows = this.prisma.tax_categories.findMany({
      where,
      skip,
      take: limit,
      include: { tax_rates: true },
    });
    // Los selectores piden la lista completa (100 o más por página): si cabe en
    // la primera página, contarla aparte repite la misma lectura.
    const wholeList = skip === 0 && limit >= 100 ? await rows : null;
    const [taxCategories, total] =
      wholeList && wholeList.length < limit
        ? [wholeList, wholeList.length]
        : await Promise.all([
            wholeList ?? rows,
            this.prisma.tax_categories.count({ where }),
          ]);

    return {
      data: taxCategories,
      meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
    };
  }

  async findOne(id: number, user: any) {
    const context = await this.getFiscalContext();
    if (context.fiscal_scope === 'ORGANIZATION') {
      const taxCategory = await this.prisma
        .withoutScope()
        .tax_categories.findFirst({
          where: {
            id,
            organization_id: context.organization_id,
            store_id: null,
          },
          include: { tax_rates: true },
        });
      if (!taxCategory) throw new VendixHttpException(ErrorCodes.CAT_FIND_001);
      return taxCategory;
    }

    // Auto-scoped by StorePrismaService
    const taxCategory = await this.prisma.tax_categories.findFirst({
      where: { id },
      include: { tax_rates: true },
    });
    if (!taxCategory) throw new VendixHttpException(ErrorCodes.CAT_FIND_001);

    return taxCategory;
  }

  async update(
    id: number,
    updateTaxCategoryDto: UpdateTaxCategoryDto,
    user: any,
  ) {
    const context = await this.getFiscalContext();
    if (context.fiscal_scope === 'ORGANIZATION') {
      throw new VendixHttpException(ErrorCodes.TAX_MANAGED_BY_ORGANIZATION_001);
    }
    const current = await this.findOne(id, user);
    assertSalesTaxType(updateTaxCategoryDto.tax_type, current.tax_type);
    assertLegacyWithholdingUpdate(current.tax_type, updateTaxCategoryDto);

    // `rate`, `is_compound` and `sort_order` are NOT columns of
    // `tax_categories`: they live on `tax_rates`. `is_inclusive` lives on both.
    const updated = await this.prisma.tax_categories.update({
      where: { id },
      data: buildCategoryUpdateData(
        updateTaxCategoryDto,
      ) as Prisma.tax_categoriesUpdateInput,
      include: { tax_rates: true },
    });

    const rateData = buildRateUpdateData(updateTaxCategoryDto);
    if (Object.keys(rateData).length > 0) {
      await this.prisma.tax_rates.updateMany({
        where: { tax_category_id: id },
        data: rateData,
      });
      return this.findOne(id, user);
    }
    return updated;
  }

  /**
   * FQ5 (RQ5.8 · I-08): «Archivar» no borra. La categoría deja de ofrecerse en
   * los selectores (la lista por defecto solo trae activas) y se puede
   * restaurar. Los productos que ya la tienen asignada la conservan: archivar
   * no cambia lo que cobra el POS ni rompe las FKs de tarifas de envío.
   */
  async remove(id: number, user: any) {
    const context = await this.getFiscalContext();
    if (context.fiscal_scope === 'ORGANIZATION') {
      throw new VendixHttpException(ErrorCodes.TAX_MANAGED_BY_ORGANIZATION_001);
    }
    await this.findOne(id, user);
    return this.prisma.tax_categories.update({
      where: { id },
      data: { archived_at: new Date() },
      include: { tax_rates: true },
    });
  }

  /** FQ5 (RQ5.8): devuelve una categoría archivada al catálogo activo. */
  async restore(id: number, user: any) {
    const context = await this.getFiscalContext();
    if (context.fiscal_scope === 'ORGANIZATION') {
      throw new VendixHttpException(ErrorCodes.TAX_MANAGED_BY_ORGANIZATION_001);
    }
    await this.findOne(id, user);
    return this.prisma.tax_categories.update({
      where: { id },
      data: { archived_at: null },
      include: { tax_rates: true },
    });
  }
}
