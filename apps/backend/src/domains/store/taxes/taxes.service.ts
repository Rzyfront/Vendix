import {
  Injectable,
  NotFoundException,
  ForbiddenException,
} from '@nestjs/common';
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
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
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
    },
  ): Promise<CalculateProductTaxesResult> {
    const db = options?.client ?? this.prisma;
    const assignments = await db.product_tax_assignments.findMany({
      where: {
        product_id: productId,
        ...(options?.store_id != null
          ? { products: { store_id: options.store_id } }
          : {}),
      },
      include: {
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
      },
    });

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

    // Idempotent upsert-by-(store_id, name). The fiscal wizard's "use Colombian
    // defaults" and manual creation can both target the same category name;
    // an unconditional create() duplicated categories. Uniqueness is enforced
    // via partial unique indexes that Prisma cannot model as a compound
    // unique, so we emulate the upsert with a scope-safe findFirst (mirrors
    // DefaultTaxesSeederService). Only reachable for fiscal_scope=STORE — the
    // ORGANIZATION rejection above still stands.
    const existing = await this.prisma.tax_categories.findFirst({
      where: { name: createTaxCategoryDto.name, store_id: context.store_id },
      select: { id: true },
    });

    if (existing) {
      return this.prisma.tax_categories.update({
        where: { id: existing.id },
        data: {
          description: createTaxCategoryDto.description,
          tax_type: createTaxCategoryDto.tax_type ?? TaxFiscalType.IVA,
        },
        include: {
          tax_rates: true,
        },
      });
    }

    return this.prisma.tax_categories.create({
      data: {
        name: createTaxCategoryDto.name,
        description: createTaxCategoryDto.description,
        tax_type: createTaxCategoryDto.tax_type ?? TaxFiscalType.IVA,
        store_id: context.store_id,
        tax_rates: {
          create: {
            name: createTaxCategoryDto.name,
            rate: Number(createTaxCategoryDto.rate) / 100,
            store_id: context.store_id,
            is_compound: createTaxCategoryDto.is_compound || false,
            priority: createTaxCategoryDto.sort_order || 0,
          },
        },
      },
      include: {
        tax_rates: true,
      },
    });
  }

  async findAll(query: TaxCategoryQueryDto) {
    const context = await this.getFiscalContext();
    const { page = 1, limit = 10, search } = query;
    const skip = (page - 1) * limit;
    const where: any = {};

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

    const [taxCategories, total] = await Promise.all([
      this.prisma.tax_categories.findMany({
        where,
        skip,
        take: limit,
        include: { tax_rates: true },
      }),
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
      const taxCategory =
        await this.prisma.withoutScope().tax_categories.findFirst({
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
    await this.findOne(id, user);
    return this.prisma.tax_categories.update({
      where: { id },
      data: updateTaxCategoryDto,
    });
  }

  async remove(id: number, user: any) {
    const context = await this.getFiscalContext();
    if (context.fiscal_scope === 'ORGANIZATION') {
      throw new VendixHttpException(ErrorCodes.TAX_MANAGED_BY_ORGANIZATION_001);
    }
    await this.findOne(id, user);

    // `shipping_rates.tax_category_id` es FK RESTRICT: sin este chequeo el
    // borrado revienta con un error de FK opaco. Se cuenta sin scoping de
    // tienda a propósito: la FK bloquea igual si la usa cualquier tarifa.
    const shipping_rates_in_use = await this.prisma
      .withoutScope()
      .shipping_rates.count({ where: { tax_category_id: id } });
    if (shipping_rates_in_use > 0) {
      throw new VendixHttpException(
        ErrorCodes.SYS_CONFLICT_001,
        `No se puede eliminar la categoría: la usan ${shipping_rates_in_use} tarifa(s) de envío. Quita el impuesto de esas tarifas primero.`,
        { tax_category_id: id, shipping_rates_in_use },
      );
    }

    // FQ2 (RQ2.3): las asignaciones producto-impuesto son FK sin cascada;
    // se avisa con un 409 claro en vez de dejar escapar el error de la base.
    const products_in_use = await this.prisma.product_tax_assignments.count({
      where: { tax_category_id: id },
    });
    if (products_in_use > 0) {
      throw new VendixHttpException(ErrorCodes.TAX_CATEGORY_IN_USE_001);
    }

    return this.prisma.tax_categories.delete({ where: { id } });
  }
}
