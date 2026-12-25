import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import { ShippingTaxService } from '../shipping/services/shipping-tax.service';
import { resolveCatalogInclusiveDefault } from '../products/dto/bulk-edit-products.dto';
import {
  buildPlanCharge,
  toPlanTaxBreakdown,
  type PlanCharge,
  type PlanTaxBreakdown,
  type PlanTaxFields,
} from './utils/plan-charge.util';
import {
  CreateMembershipPlanDto,
  UpdateMembershipPlanDto,
  MembershipPlanQueryDto,
} from './dto';

/**
 * MembershipPlansService
 *
 * Store-scoped CRUD for membership plans (`membership_plans`). A plan is a
 * dynamic tariff: price, optional tax (`tax_category_id`), billing period
 * (`duration_days`), optional feature flags, and an optional backing catalog
 * product used at renewal/checkout.
 *
 * Per-period caps (`access_limit_per_period`, `class_limit_per_period`) are NOT
 * dedicated columns — they live inside the `features` Json blob so any industry
 * can carry its own limits without a schema change. The DTO still accepts them
 * as flat fields for convenience and the service folds them into `features`.
 *
 * Tenant scope:
 *   The `membership_plans` model is registered in `store_scoped_models`. This
 *   service reaches the base client via `withoutScope()` and adds an EXPLICIT
 *   `store_id` predicate to every read/write so cross-store access is
 *   impossible.
 */
@Injectable()
export class MembershipPlansService {
  constructor(
    private prisma: StorePrismaService,
    private readonly shippingTax: ShippingTaxService,
  ) {}

  // ------------------------------------------------------------------ Helpers

  private requireStoreId(): number {
    const storeId = RequestContextService.getContext()?.store_id;
    if (!storeId) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }
    return storeId;
  }

  /** Base-client delegate for membership_plans (manual store_id scoping applies). */
  private get membershipPlans() {
    return this.prisma.withoutScope().membership_plans;
  }

  /** Base-client delegate for memberships (referential integrity checks). */
  private get memberships() {
    return this.prisma.withoutScope().memberships;
  }

  /**
   * Fold the flat per-period caps into the `features` Json blob. Returns a plain
   * object suitable for a Prisma Json write, or `Prisma.JsonNull` when there is
   * nothing to persist. `base` seeds the merge (existing features on update).
   */
  private buildFeatures(
    dto: {
      features?: Record<string, any>;
      access_limit_per_period?: number;
      class_limit_per_period?: number;
      access_schedule?: Array<{
        day_of_week: number;
        start_time: string;
        end_time: string;
      }>;
    },
    base?: Prisma.JsonValue | null,
  ): Prisma.InputJsonValue | typeof Prisma.JsonNull {
    const seed =
      dto.features !== undefined
        ? { ...(dto.features ?? {}) }
        : base && typeof base === 'object' && !Array.isArray(base)
          ? { ...(base as Record<string, any>) }
          : {};
    if (dto.access_limit_per_period !== undefined) {
      seed['access_limit_per_period'] = dto.access_limit_per_period;
    }
    if (dto.class_limit_per_period !== undefined) {
      seed['class_limit_per_period'] = dto.class_limit_per_period;
    }
    // Access schedule (opening hours) lives inside `features` as an array of
    // windows. Folded here as a flat convenience field so the admin form can
    // send it top-level, mirroring the per-period caps. When provided flat it
    // wins over any `access_schedule` carried inside `dto.features`.
    if (dto.access_schedule !== undefined) {
      seed['access_schedule'] = dto.access_schedule as unknown as Prisma.InputJsonValue;
    }
    return Object.keys(seed).length > 0
      ? (seed as Prisma.InputJsonValue)
      : Prisma.JsonNull;
  }

  /**
   * Read-side inverse of {@link buildFeatures}: surface the per-period caps that
   * live inside `features` as flat top-level fields so the admin form can
   * prefill them on edit (the columns were dropped in the generalization). The
   * `features` blob is left intact.
   */
  private unfoldCaps<T extends { features?: Prisma.JsonValue | null }>(plan: T) {
    const features =
      plan.features && typeof plan.features === 'object' && !Array.isArray(plan.features)
        ? (plan.features as Record<string, any>)
        : {};
    return {
      ...plan,
      access_limit_per_period: features['access_limit_per_period'] ?? null,
      class_limit_per_period: features['class_limit_per_period'] ?? null,
      access_schedule: Array.isArray(features['access_schedule'])
        ? features['access_schedule']
        : [],
    };
  }

  // ------------------------------------------------------------------ Tax

  /**
   * Lo que se cobra por un plan con impuesto: precio, impuesto y total. `null`
   * cuando no lleva impuesto (o ya no se puede cobrar): se cobra `price`.
   *
   * `amount` es un total escrito a mano: se cobra ese total y el impuesto sale
   * de adentro. Igual al total del plan no cambia nada.
   */
  async chargeFor(
    plan: PlanTaxFields,
    amount?: number | null,
  ): Promise<PlanCharge | null> {
    if (!plan.tax_category_id) return null;
    const [row] = await this.shippingTax.taxRowsForCategory(null, {
      tax_category_id: plan.tax_category_id,
      tax_is_inclusive: plan.tax_is_inclusive ?? false,
      store_id: this.requireStoreId(),
    });
    return row ? buildPlanCharge(Number(plan.price ?? 0), row, amount) : null;
  }

  /** Agrega `tax_breakdown` a los planes con impuesto; los demás quedan igual. */
  async withTax<T extends PlanTaxFields>(
    plans: T[],
  ): Promise<Array<T & { tax_breakdown?: PlanTaxBreakdown | null }>> {
    if (!plans.some((plan) => plan.tax_category_id)) return plans;
    // Una lista entera lee la tienda una vez, y cada impuesto una vez.
    const store_id = this.requireStoreId();
    const issuer = await this.shippingTax.issuerContext(store_id);
    const rows = new Map<string, ReturnType<ShippingTaxService['taxRowsForCategory']>>();
    const rowFor = (tax_category_id: number, tax_is_inclusive: boolean) => {
      const key = `${tax_category_id}:${tax_is_inclusive}`;
      const known =
        rows.get(key) ??
        this.shippingTax.taxRowsForCategory(null, {
          tax_category_id,
          tax_is_inclusive,
          store_id,
          issuer,
        });
      rows.set(key, known);
      return known;
    };
    return Promise.all(
      plans.map(async (plan) => {
        if (!plan.tax_category_id) return plan;
        const [row] = await rowFor(plan.tax_category_id, plan.tax_is_inclusive ?? false);
        const charge = row ? buildPlanCharge(Number(plan.price ?? 0), row) : null;
        return { ...plan, tax_breakdown: toPlanTaxBreakdown(charge) };
      }),
    );
  }

  /** Impuestos propios del servicio de respaldo, para avisar si son otros. */
  async productTaxes(
    product_id: number,
  ): Promise<Array<{ id: number; name: string }>> {
    const rows = await this.prisma
      .withoutScope()
      .product_tax_assignments.findMany({
        where: { product_id, products: { store_id: this.requireStoreId() } },
        select: { tax_categories: { select: { id: true, name: true } } },
      });
    return rows.map((row) => row.tax_categories).filter(Boolean);
  }

  /** Nombres de los impuestos de la tienda (o los que comparte su organización). */
  async taxNames(ids: number[]): Promise<Map<number, string>> {
    const { categories } = await this.shippingTax.getRateTaxOptions();
    return new Map(
      categories.filter(({ id }) => ids.includes(id)).map(({ id, name }) => [id, name]),
    );
  }

  /** Falla con la razón si el impuesto no se puede usar en un plan. */
  assertTaxAssignable(tax_category_id: number): Promise<void> {
    return this.shippingTax.assertCategoryAssignable(
      tax_category_id,
      'membership_plan',
    );
  }

  /** La regla de la tienda para ese impuesto: ¿el precio ya lo trae? */
  async defaultInclusive(tax_category_id: number): Promise<boolean> {
    const category = await this.prisma.withoutScope().tax_categories.findFirst({
      where: { id: tax_category_id },
      select: { is_inclusive: true, tax_rates: { select: { is_inclusive: true } } },
    });
    return category ? resolveCatalogInclusiveDefault(category) : false;
  }

  // ------------------------------------------------------------------ CRUD

  async create(dto: CreateMembershipPlanDto) {
    const storeId = this.requireStoreId();

    // Unique (store_id, code).
    const dup = await this.membershipPlans.findFirst({
      where: { store_id: storeId, code: dto.code },
      select: { id: true },
    });
    if (dup) {
      throw new VendixHttpException(
        ErrorCodes.SYS_CONFLICT_001,
        `Ya existe un plan con el código "${dto.code}" en esta tienda`,
      );
    }

    // Optional backing product must belong to the same store.
    if (dto.product_id != null) {
      await this.assertProductInStore(dto.product_id, storeId);
    }

    const tax_is_inclusive = dto.tax_category_id
      ? await this.resolveTaxMode(dto.tax_category_id, dto.tax_is_inclusive)
      : false;

    try {
      return await this.membershipPlans.create({
        data: {
          store_id: storeId,
          code: dto.code,
          name: dto.name,
          description: dto.description ?? null,
          price: new Prisma.Decimal(dto.price ?? 0),
          currency: dto.currency ?? 'COP',
          duration_days: dto.duration_days ?? 30,
          features: this.buildFeatures(dto),
          product_id: dto.product_id ?? null,
          tax_category_id: dto.tax_category_id ?? null,
          tax_is_inclusive,
          is_active: dto.is_active ?? true,
          sort_order: dto.sort_order ?? 0,
        },
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw new VendixHttpException(
          ErrorCodes.SYS_CONFLICT_001,
          `Ya existe un plan con el código "${dto.code}" en esta tienda`,
        );
      }
      throw error;
    }
  }

  async findAll(query: MembershipPlanQueryDto) {
    const storeId = this.requireStoreId();
    const { page = 1, limit = 10, search, is_active } = query ?? {};
    const skip = (page - 1) * limit;

    const where: Prisma.membership_plansWhereInput = {
      store_id: storeId,
      ...(is_active !== undefined && { is_active }),
      ...(search && {
        OR: [
          { code: { contains: search, mode: 'insensitive' } },
          { name: { contains: search, mode: 'insensitive' } },
        ],
      }),
    };

    const [data, total] = await Promise.all([
      this.membershipPlans.findMany({
        where,
        skip,
        take: limit,
        orderBy: [{ sort_order: 'asc' }, { id: 'desc' }],
      }),
      this.membershipPlans.count({ where }),
    ]);

    return {
      data: (await this.withTax(data)).map((plan) => this.unfoldCaps(plan)),
      meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
    };
  }

  async findOne(id: number) {
    const storeId = this.requireStoreId();
    const plan = await this.membershipPlans.findFirst({
      where: { id, store_id: storeId },
    });
    if (!plan) {
      throw new VendixHttpException(
        ErrorCodes.SYS_NOT_FOUND_001,
        'Plan de membresía no encontrado',
      );
    }
    const [[taxed], product_taxes] = await Promise.all([
      this.withTax([plan]),
      plan.product_id != null ? this.productTaxes(plan.product_id) : [],
    ]);
    return { ...this.unfoldCaps(taxed), product_taxes };
  }

  async update(id: number, dto: UpdateMembershipPlanDto) {
    const storeId = this.requireStoreId();
    const existing = await this.findOne(id);

    // Re-check uniqueness only when the code actually changes.
    if (dto.code !== undefined && dto.code !== existing.code) {
      const dup = await this.membershipPlans.findFirst({
        where: { store_id: storeId, code: dto.code, id: { not: id } },
        select: { id: true },
      });
      if (dup) {
        throw new VendixHttpException(
          ErrorCodes.SYS_CONFLICT_001,
          `Ya existe un plan con el código "${dto.code}" en esta tienda`,
        );
      }
    }

    if (dto.product_id != null && dto.product_id !== existing.product_id) {
      await this.assertProductInStore(dto.product_id, storeId);
    }

    // Solo se valida un impuesto NUEVO: el que el plan ya tenía no impide editar
    // lo demás. Sin modo explícito, el impuesto nuevo trae la regla de la tienda.
    const newTax =
      dto.tax_category_id != null &&
      dto.tax_category_id !== existing.tax_category_id
        ? dto.tax_category_id
        : null;
    const taxMode = newTax
      ? await this.resolveTaxMode(newTax, dto.tax_is_inclusive)
      : dto.tax_is_inclusive;

    // Per-period caps + free-form features all live in the `features` Json.
    // Recompute only when any of them is provided, merging onto the existing
    // blob so a partial update never clobbers unrelated feature keys.
    const featuresChanged =
      dto.features !== undefined ||
      dto.access_limit_per_period !== undefined ||
      dto.class_limit_per_period !== undefined ||
      dto.access_schedule !== undefined;
    const featuresUpdate = featuresChanged
      ? this.buildFeatures(dto, existing.features)
      : undefined;

    const data: Prisma.membership_plansUncheckedUpdateManyInput = {
      ...(dto.code !== undefined && { code: dto.code }),
      ...(dto.name !== undefined && { name: dto.name }),
      ...(dto.description !== undefined && { description: dto.description }),
      ...(dto.price !== undefined && { price: new Prisma.Decimal(dto.price) }),
      ...(dto.currency !== undefined && { currency: dto.currency }),
      ...(dto.duration_days !== undefined && {
        duration_days: dto.duration_days,
      }),
      ...(featuresUpdate !== undefined && { features: featuresUpdate }),
      ...(dto.product_id !== undefined && { product_id: dto.product_id }),
      ...(dto.tax_category_id !== undefined && {
        tax_category_id: dto.tax_category_id,
      }),
      ...(taxMode != null && { tax_is_inclusive: taxMode }),
      ...(dto.is_active !== undefined && { is_active: dto.is_active }),
      ...(dto.sort_order !== undefined && { sort_order: dto.sort_order }),
    };

    // Guarded write: tenant filter kept in the predicate via updateMany.
    await this.membershipPlans.updateMany({ where: { id, store_id: storeId }, data });
    return this.findOne(id);
  }

  /**
   * Delete a plan. Soft-delete (`is_active=false`) when memberships reference
   * it; hard-delete only when no membership points to the plan.
   */
  async remove(id: number) {
    const storeId = this.requireStoreId();
    await this.findOne(id);

    const referencing = await this.memberships.count({
      where: { store_id: storeId, plan_id: id },
    });

    if (referencing > 0) {
      await this.membershipPlans.updateMany({
        where: { id, store_id: storeId },
        data: { is_active: false },
      });
      return {
        deleted: false,
        deactivated: true,
        referencing_memberships: referencing,
      };
    }

    await this.membershipPlans.deleteMany({ where: { id, store_id: storeId } });
    return { deleted: true, deactivated: false, referencing_memberships: 0 };
  }

  // ------------------------------------------------------------------ Internals

  private async resolveTaxMode(
    tax_category_id: number,
    asked?: boolean | null,
  ): Promise<boolean> {
    await this.assertTaxAssignable(tax_category_id);
    return asked ?? this.defaultInclusive(tax_category_id);
  }

  private async assertProductInStore(productId: number, storeId: number) {
    const product = await this.prisma.withoutScope().products.findFirst({
      where: { id: productId, store_id: storeId },
      select: { id: true, product_type: true, track_inventory: true },
    });
    if (!product) {
      throw new VendixHttpException(
        ErrorCodes.SYS_NOT_FOUND_001,
        'El producto asociado al plan no existe en esta tienda',
      );
    }
    // A membership is an intangible entitlement delivered on payment. Its
    // backing product must NOT deduct stock, so it must be a service (or a
    // product that does not track inventory). Otherwise finalizing the renewal
    // order would wrongly discount inventory for an intangible.
    if (product.product_type !== 'service' && product.track_inventory === true) {
      throw new VendixHttpException(
        ErrorCodes.SYS_VALIDATION_001,
        'El producto de un plan de membresía debe ser un servicio o un producto sin control de inventario',
      );
    }
  }
}
