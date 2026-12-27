import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { RequestContextService } from '../../../common/context/request-context.service';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import { CreatePromotionDto } from './dto/create-promotion.dto';
import { UpdatePromotionDto } from './dto/update-promotion.dto';
import { QueryPromotionsDto } from './dto/query-promotions.dto';
import { QuantityTierDto } from './dto/quantity-tier.dto';
import { resolveTimezoneCascade } from '../../../common/utils/store-timezone.util';
import {
  PromotionClock,
  buildPromotionClock,
  isPromotionEnded,
  isPromotionActiveOnWeekday,
  isPromotionInDateWindow,
  normalizeActiveWeekdays,
  promotionCandidateWindowWhere,
  promotionDateWindowWhere,
} from './promotion-schedule.util';
import { countCustomerPromotionUsage } from './promotion-usage.util';
import { normalizePromotionDate } from './utils/promotion-date.util';

/**
 * Tipo de regla de promoción. Alias local (igual que en
 * promotion-engine.service.ts): 'flat' = descuento único; 'quantity_tiered' =
 * cortes por volumen definidos en quantity_tiers.
 */
type PromotionRuleType = 'flat' | 'quantity_tiered';

export interface PromotionDraftTargets {
  /** Productos o categorías que sí entran, según el alcance. */
  targets: Array<{ id: number; name: string }>;
  /** Los que se apartan y por qué. */
  skipped: Array<{ item: string; reason: string }>;
  code_problem: string | null;
}

@Injectable()
export class PromotionsService {
  constructor(private readonly prisma: StorePrismaService) {}

  /**
   * Reloj de la tienda (fecha, hora y día local). Mismo criterio que el motor
   * de promociones: `stores.timezone` primero, luego el JSON legado.
   */
  private async getStoreClock(now: Date = new Date()): Promise<PromotionClock> {
    try {
      const row = await this.prisma.store_settings.findFirst({
        select: { stores: { select: { timezone: true } } },
      });
      const column = row?.stores?.timezone;
      if (column && resolveTimezoneCascade(column) === column) {
        return buildPromotionClock(now, column);
      }
      // Sin zona válida en la tienda: la del JSON, que es grande y casi nunca
      // hace falta traer.
      const legacy = await this.prisma.store_settings.findFirst({
        select: { settings: true },
      });
      const settings = legacy?.settings as
        | { general?: { timezone?: string | null } }
        | null
        | undefined;
      return buildPromotionClock(now, settings?.general?.timezone);
    } catch {
      return buildPromotionClock(now, null);
    }
  }

  /**
   * Estado efectivo para mostrar: no existe un job que pase las promociones a
   * `scheduled`/`expired`, así que el listado lo deriva de las fechas (en la
   * zona de la tienda). No toca la columna `state`.
   */
  private effectiveState(
    promo: { state: string; start_date: Date; end_date: Date | null },
    clock: PromotionClock,
  ): string {
    if (promo.state !== 'active' && promo.state !== 'scheduled') {
      return promo.state;
    }
    if (isPromotionEnded(promo.end_date, clock)) return 'expired';
    if (new Date(promo.start_date) > clock.wall_now) return 'scheduled';
    return 'active';
  }

  private getContext() {
    const context = RequestContextService.getContext();
    if (!context) {
      throw new Error('No request context found');
    }
    return context;
  }

  async findAll(query: QueryPromotionsDto) {
    const {
      page = 1,
      limit = 10,
      search,
      sort_by = 'created_at',
      sort_order = 'desc',
      state,
      type,
      scope,
    } = query;

    const skip = (page - 1) * limit;

    const where: Prisma.promotionsWhereInput = {
      ...(search && {
        OR: [
          { name: { contains: search, mode: 'insensitive' as const } },
          { code: { contains: search, mode: 'insensitive' as const } },
        ],
      }),
      ...(state && { state: state as any }),
      ...(type && { type: type as any }),
      ...(scope && { scope: scope as any }),
    };

    const [data, total] = await Promise.all([
      this.prisma.promotions.findMany({
        where,
        skip,
        take: limit,
        orderBy: { [sort_by]: sort_order },
        include: {
          promotion_quantity_tiers: {
            orderBy: { sort_order: 'asc' },
          },
          _count: {
            select: {
              promotion_products: true,
              promotion_categories: true,
            },
          },
        },
      }),
      this.prisma.promotions.count({ where }),
    ]);

    const clock = await this.getStoreClock();
    return {
      data: data.map((promo) => ({
        ...promo,
        effective_state: this.effectiveState(promo, clock),
      })),
      meta: {
        total,
        page,
        limit,
        total_pages: Math.ceil(total / limit),
      },
    };
  }

  async findOne(id: number) {
    const promotion = await this.prisma.promotions.findFirst({
      where: { id },
      include: {
        promotion_quantity_tiers: {
          orderBy: { sort_order: 'asc' },
        },
        promotion_products: {
          include: {
            products: {
              select: { id: true, name: true, sku: true, base_price: true },
            },
          },
        },
        promotion_categories: {
          include: {
            categories: {
              select: { id: true, name: true },
            },
          },
        },
        _count: {
          select: {
            // Aplicaciones reales: las filas en 0 dejaron de aplicar.
            order_promotions: { where: { discount_amount: { gt: 0 } } },
          },
        },
      },
    });

    if (!promotion) {
      throw new VendixHttpException(ErrorCodes.SYS_NOT_FOUND_001);
    }

    return promotion;
  }

  async getSummary() {
    const clock = await this.getStoreClock();

    const [total_active, total_scheduled, usage_agg, discount_agg] =
      await Promise.all([
        // "Activas" = vigentes hoy en la zona de la tienda, incluidas las
        // programadas cuya fecha ya llegó (el motor ya las aplica).
        this.prisma.promotions.count({
          where: {
            state: { in: ['active', 'scheduled'] },
            ...promotionDateWindowWhere(clock),
          },
        }),
        this.prisma.promotions.count({
          where: {
            state: { in: ['active', 'scheduled'] },
            start_date: { gt: clock.wall_now },
          },
        }),
        this.prisma.promotions.aggregate({
          where: { state: { in: ['active', 'paused', 'expired'] } },
          _sum: { usage_count: true },
        }),
        this.prisma.order_promotions.aggregate({
          _sum: { discount_amount: true },
        }),
      ]);

    return {
      total_active,
      total_scheduled,
      total_usage: usage_agg._sum.usage_count || 0,
      total_discount_given: Number(discount_agg._sum.discount_amount || 0),
    };
  }

  /**
   * Promociones que el POS puede aplicar HOY: vigentes en la zona de la
   * tienda, en su día de la semana y con cupo de usos. Orden del motor
   * (menor `priority` gana, luego la más antigua).
   */
  async getActive() {
    const now = new Date();
    // QUI-1396 — el reloj de la tienda y las promociones se piden juntos: la
    // consulta trae un margen de días y la vigencia exacta la decide el reloj.
    const [clock, rows] = await Promise.all([
      this.getStoreClock(now),
      this.prisma.promotions.findMany({
        where: {
          state: { in: ['active', 'scheduled'] },
          ...promotionCandidateWindowWhere(now),
        },
        include: {
          promotion_quantity_tiers: {
            orderBy: { sort_order: 'asc' },
          },
          promotion_products: true,
          promotion_categories: true,
        },
        orderBy: [{ priority: 'asc' }, { id: 'asc' }],
      }),
    ]);

    return rows.filter(
      (promo) =>
        isPromotionInDateWindow(promo, clock) &&
        isPromotionActiveOnWeekday(promo, clock.weekday) &&
        !(promo.usage_limit && promo.usage_count >= promo.usage_limit),
    );
  }

  /**
   * QUI-1404 — promociones que este cliente ya usó hasta su límite: el motor no
   * se las aplica al cobrar, así que la caja tampoco debe mostrarlas.
   */
  async getExhaustedForCustomer(
    customerId: number,
    excludeOrderId?: number | null,
  ): Promise<number[]> {
    const limited = await this.prisma.promotions.findMany({
      where: {
        state: { in: ['active', 'scheduled'] },
        per_customer_limit: { gt: 0 },
        ...promotionCandidateWindowWhere(new Date()),
      },
      select: { id: true, per_customer_limit: true },
    });
    const usage = await countCustomerPromotionUsage(
      this.prisma,
      limited.map((promo) => promo.id),
      customerId,
      excludeOrderId,
    );
    return limited
      .filter((promo) => (usage.get(promo.id) ?? 0) >= Number(promo.per_customer_limit))
      .map((promo) => promo.id);
  }

  /**
   * Lo que impediría o recortaría crear esta promoción, sin escribir nada: los
   * productos o categorías del alcance por su nombre, los que se apartan y por
   * qué, y si el código ya está en uso. Solo mira la tienda actual.
   */
  async resolveDraftTargets(dto: {
    scope?: string;
    product_ids?: number[];
    category_ids?: number[];
    code?: string | null;
  }): Promise<PromotionDraftTargets> {
    let code_problem: string | null = null;
    try {
      await this.assertCodeAvailable(dto.code);
    } catch (error) {
      if (!(error instanceof VendixHttpException)) throw error;
      code_problem = `El código «${String(dto.code).trim()}» ya lo usa otra promoción o un cupón de la tienda.`;
    }

    const byProduct = dto.scope === 'product';
    if (!byProduct && dto.scope !== 'category') {
      return { targets: [], skipped: [], code_problem };
    }
    const ids = this.sanitizeIds(byProduct ? dto.product_ids : dto.category_ids);
    const query = {
      where: { id: { in: ids } },
      select: { id: true, name: true, state: true },
    };
    const rows: Array<{ id: number; name: string; state: string }> = !ids.length
      ? []
      : byProduct
        ? await this.prisma.products.findMany(query)
        : await this.prisma.categories.findMany(query);
    const byId = new Map(rows.map((row) => [row.id, row]));

    const targets: PromotionDraftTargets['targets'] = [];
    const skipped: PromotionDraftTargets['skipped'] = [];
    const noun = byProduct ? 'producto' : 'categoría';
    for (const id of ids) {
      const row = byId.get(id);
      if (!row) {
        skipped.push({ item: `${noun} #${id}`, reason: 'no existe en esta tienda' });
      } else if (row.state === 'archived') {
        skipped.push({
          item: row.name,
          reason: byProduct ? 'está archivado' : 'está archivada',
        });
      } else {
        targets.push({ id: row.id, name: row.name });
      }
    }
    return { targets, skipped, code_problem };
  }

  /**
   * En qué quedaría una promoción con estas fechas si se activara ya: `active`,
   * `scheduled` (empieza después) o `expired` (ya terminó). No escribe nada.
   */
  async previewActivation(dto: {
    start_date: string;
    end_date?: string;
  }): Promise<string> {
    const clock = await this.getStoreClock();
    return this.effectiveState(
      {
        state: 'active',
        start_date: normalizePromotionDate(
          dto.start_date,
          'start',
          clock.timezone,
        ),
        end_date: dto.end_date
          ? normalizePromotionDate(dto.end_date, 'end', clock.timezone)
          : null,
      },
      clock,
    );
  }

  async create(dto: CreatePromotionDto) {
    const scope = dto.scope || 'order';
    const rule_type: PromotionRuleType = dto.rule_type || 'flat';
    const { product_ids, category_ids, quantity_tiers, ...promotionData } = dto;

    // Normalize payload: only keep IDs that match the configured scope.
    const normalizedProductIds =
      scope === 'product' ? this.sanitizeIds(product_ids) : [];
    const normalizedCategoryIds =
      scope === 'category' ? this.sanitizeIds(category_ids) : [];

    this.validateScopeSelection(scope, normalizedProductIds, normalizedCategoryIds);
    this.validateRuleTypeShape(rule_type, quantity_tiers);
    await this.assertCodeAvailable(dto.code);
    const { timezone } = await this.getStoreClock();

    const data: any = {
      ...promotionData,
      rule_type,
      scope,
      // Defaults applied explicitly here (NOT via DTO initializers) so that
      // UpdatePromotionDto (PartialType) does not inherit phantom values that
      // would clobber existing rows on a partial PATCH.
      is_auto_apply: dto.is_auto_apply ?? false,
      priority: dto.priority ?? 0,
      active_weekdays: normalizeActiveWeekdays(dto.active_weekdays),
      start_date: normalizePromotionDate(dto.start_date, 'start', timezone),
      end_date: dto.end_date
        ? normalizePromotionDate(dto.end_date, 'end', timezone)
        : null,
      state: 'draft',
      usage_count: 0,
    };

    // Nested create for product associations (only when scope === 'product')
    if (normalizedProductIds.length) {
      data.promotion_products = {
        create: normalizedProductIds.map((product_id) => ({ product_id })),
      };
    }

    // Nested create for category associations (only when scope === 'category')
    if (normalizedCategoryIds.length) {
      data.promotion_categories = {
        create: normalizedCategoryIds.map((category_id) => ({ category_id })),
      };
    }

    // Persist the promotion + tiers atomically so a failure mid-write
    // doesn't leave orphan tiers pointing at a missing parent row.
    // `tx` exposes `promotion_quantity_tiers` (the un-scoped transaction
    // client does; the scoped StorePrismaService property does NOT — hence
    // routing through $transaction instead of `this.prisma` directly).
    const created = await this.prisma.$transaction(async (tx) => {
      const promo = await tx.promotions.create({
        data,
        include: {
          promotion_products: true,
          promotion_categories: true,
        },
      });

      if (rule_type === 'quantity_tiered' && quantity_tiers?.length) {
        await this.persistQuantityTiersOnTx(tx, promo.id, quantity_tiers);
      }

      return promo;
    });

    // Re-read so the response carries the persisted tiers when relevant.
    if (rule_type === 'quantity_tiered') {
      return this.findOne(created.id);
    }
    return created;
  }

  async update(id: number, dto: UpdatePromotionDto) {
    const existing = await this.prisma.promotions.findFirst({
      where: { id },
      include: {
        promotion_products: true,
        promotion_categories: true,
        promotion_quantity_tiers: true,
      },
    });

    if (!existing) {
      throw new VendixHttpException(ErrorCodes.SYS_NOT_FOUND_001);
    }

    const { product_ids, category_ids, quantity_tiers, ...updateData } = dto;
    const effectiveScope = (dto.scope || existing.scope) as
      | 'order'
      | 'product'
      | 'category';
    const effectiveRuleType: PromotionRuleType =
      dto.rule_type || (existing.rule_type as PromotionRuleType) || 'flat';

    // Resolve effective ID arrays after merging with existing values.
    const mergedProductIds =
      product_ids ?? existing.promotion_products.map((pp) => pp.product_id);
    const mergedCategoryIds =
      category_ids ?? existing.promotion_categories.map((pc) => pc.category_id);

    // Normalize: ignore IDs that do not belong to the effective scope.
    const normalizedProductIds =
      effectiveScope === 'product' ? this.sanitizeIds(mergedProductIds) : [];
    const normalizedCategoryIds =
      effectiveScope === 'category' ? this.sanitizeIds(mergedCategoryIds) : [];

    // Cross-field rule: when the client sent quantity_tiers it is treated as
    // the authoritative new list. Absent field + rule_type unchanged means
    // tiers are kept as-is (no rewrite).
    const tiersExplicitlyProvided = quantity_tiers !== undefined;
    const effectiveTiers: QuantityTierDto[] | undefined = tiersExplicitlyProvided
      ? quantity_tiers
      : existing.promotion_quantity_tiers.map((t) => ({
          min_quantity: t.min_quantity,
          max_quantity: t.max_quantity ?? undefined,
          type: t.type as 'percentage' | 'fixed_amount',
          value: Number(t.value),
          sort_order: t.sort_order,
        }));

    this.validateScopeSelection(
      effectiveScope,
      normalizedProductIds,
      normalizedCategoryIds,
    );
    this.validateRuleTypeShape(effectiveRuleType, effectiveTiers);
    if (dto.code) {
      await this.assertCodeAvailable(dto.code, id);
    }

    // Prepare date conversions
    const data: any = { ...updateData };
    if (dto.scope) data.scope = effectiveScope;
    if (dto.rule_type) data.rule_type = effectiveRuleType;
    if (dto.start_date || dto.end_date) {
      const { timezone } = await this.getStoreClock();
      if (dto.start_date) {
        data.start_date = normalizePromotionDate(
          dto.start_date,
          'start',
          timezone,
        );
      }
      if (dto.end_date) {
        data.end_date = normalizePromotionDate(dto.end_date, 'end', timezone);
      }
    }
    if (dto.end_date !== undefined && !dto.end_date) data.end_date = null;
    if (dto.active_weekdays !== undefined) {
      data.active_weekdays = normalizeActiveWeekdays(dto.active_weekdays);
    }

    // Decide whether to rewrite each association table.
    // - If user sent the field explicitly, replace with normalized value.
    // - If user changed scope away from product/category, clear the now-orphan IDs.
    const shouldRewriteProducts =
      product_ids !== undefined || effectiveScope !== 'product';
    const shouldRewriteCategories =
      category_ids !== undefined || effectiveScope !== 'category';

    // Rewrite tiers ONLY when the client sent `quantity_tiers` (or switched
    // rule_type to flat, in which case we purge any leftover rows). When the
    // client simply updates other fields of a tiered promotion, the existing
    // tiers are preserved untouched.
    const shouldRewriteTiers =
      tiersExplicitlyProvided || effectiveRuleType !== existing.rule_type;

    return this.prisma.$transaction(async (tx) => {
      if (shouldRewriteProducts) {
        await tx.promotion_products.deleteMany({
          where: { promotion_id: id },
        });
        if (normalizedProductIds.length) {
          await tx.promotion_products.createMany({
            data: normalizedProductIds.map((product_id) => ({
              promotion_id: id,
              product_id,
            })),
          });
        }
      }

      if (shouldRewriteCategories) {
        await tx.promotion_categories.deleteMany({
          where: { promotion_id: id },
        });
        if (normalizedCategoryIds.length) {
          await tx.promotion_categories.createMany({
            data: normalizedCategoryIds.map((category_id) => ({
              promotion_id: id,
              category_id,
            })),
          });
        }
      }

      if (shouldRewriteTiers) {
        await tx.promotion_quantity_tiers.deleteMany({
          where: { promotion_id: id },
        });
        if (
          effectiveRuleType === 'quantity_tiered' &&
          effectiveTiers &&
          effectiveTiers.length > 0
        ) {
          await tx.promotion_quantity_tiers.createMany({
            data: effectiveTiers.map((tier) => ({
              promotion_id: id,
              min_quantity: tier.min_quantity,
              max_quantity: tier.max_quantity ?? null,
              type: tier.type,
              value: tier.value,
              sort_order: tier.sort_order ?? 0,
            })),
          });
        }
      }

      return tx.promotions.update({
        where: { id },
        data,
        include: {
          promotion_products: true,
          promotion_categories: true,
          promotion_quantity_tiers: true,
        },
      });
    });
  }

  async activate(id: number) {
    const promotion = await this.prisma.promotions.findFirst({
      where: { id },
    });

    if (!promotion) {
      throw new VendixHttpException(ErrorCodes.SYS_NOT_FOUND_001);
    }

    // Una promoción cancelada es definitiva (su historial queda en órdenes):
    // reactivarla debía hacerse creando otra. Antes `activate` la revivía.
    if (promotion.state === 'cancelled') {
      throw new VendixHttpException(
        ErrorCodes.PROMOTION_STATE_001,
        'Una promoción cancelada no se puede reactivar; crea una nueva',
      );
    }

    const clock = await this.getStoreClock();
    const new_state =
      new Date(promotion.start_date) > clock.wall_now ? 'scheduled' : 'active';

    return this.prisma.promotions.update({
      where: { id },
      data: { state: new_state },
    });
  }

  async pause(id: number) {
    const promotion = await this.prisma.promotions.findFirst({
      where: { id },
    });

    if (!promotion) {
      throw new VendixHttpException(ErrorCodes.SYS_NOT_FOUND_001);
    }

    return this.prisma.promotions.update({
      where: { id },
      data: { state: 'paused' },
    });
  }

  async cancel(id: number) {
    const promotion = await this.prisma.promotions.findFirst({
      where: { id },
    });

    if (!promotion) {
      throw new VendixHttpException(ErrorCodes.SYS_NOT_FOUND_001);
    }

    return this.prisma.promotions.update({
      where: { id },
      data: { state: 'cancelled' },
    });
  }

  async remove(id: number) {
    const promotion = await this.prisma.promotions.findFirst({
      where: { id },
    });

    if (!promotion) {
      throw new VendixHttpException(ErrorCodes.SYS_NOT_FOUND_001);
    }

    if (!['draft', 'cancelled'].includes(promotion.state)) {
      throw new VendixHttpException(
        ErrorCodes.SYS_VALIDATION_001,
        'Solo se pueden eliminar promociones en estado borrador o cancelada',
      );
    }

    // Block deletion when the promotion has historical order_promotions
    // rows. order_promotions.promotions is onDelete: Cascade (schema.prisma),
    // so a hard delete would silently destroy accounting/audit history.
    // Before this guard only draft (no orders) promotions were deletable;
    // cancelled promotions with usage now require soft-delete (already the
    // case via the state check above) and removal via a separate
    // data-retention flow.
    const historicalUsage = await this.prisma.order_promotions.count({
      where: { promotion_id: id },
    });
    if (historicalUsage > 0) {
      throw new VendixHttpException(
        ErrorCodes.SYS_VALIDATION_001,
        `No se puede eliminar la promoción porque tiene ${historicalUsage} aplicación(es) histórica(s) en órdenes. Márcala como cancelada para conservar el historial de auditoría.`,
      );
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.promotion_products.deleteMany({
        where: { promotion_id: id },
      });
      await tx.promotion_categories.deleteMany({
        where: { promotion_id: id },
      });
      await tx.promotions.delete({ where: { id } });
    });
  }

  /**
   * El código de una promoción se escribe en la MISMA casilla que los cupones
   * (POS y checkout) y el cupón tiene prioridad: no puede repetirse con un
   * cupón ni con otra promoción de la tienda (sin distinguir mayúsculas).
   */
  private async assertCodeAvailable(code?: string | null, selfId?: number) {
    const normalized = String(code ?? '').trim();
    if (!normalized) return;
    const [coupon, promotion] = await Promise.all([
      this.prisma.coupons.findFirst({
        where: { code: { equals: normalized, mode: 'insensitive' } },
        select: { id: true },
      }),
      this.prisma.promotions.findFirst({
        where: {
          code: { equals: normalized, mode: 'insensitive' },
          ...(selfId != null ? { id: { not: selfId } } : {}),
        },
        select: { id: true },
      }),
    ]);
    if (coupon || promotion) {
      throw new VendixHttpException(
        ErrorCodes.PROMOTION_CODE_DUP_001,
        coupon
          ? 'Ya existe un cupón con ese código'
          : 'Ya existe otra promoción con ese código',
      );
    }
  }

  private validateScopeSelection(
    scope: 'order' | 'product' | 'category',
    productIds?: number[],
    categoryIds?: number[],
  ): void {
    if (scope === 'product' && (!productIds || productIds.length === 0)) {
      throw new VendixHttpException(
        ErrorCodes.SYS_VALIDATION_001,
        'Selecciona al menos un producto para esta promocion',
      );
    }

    if (scope === 'category' && (!categoryIds || categoryIds.length === 0)) {
      throw new VendixHttpException(
        ErrorCodes.SYS_VALIDATION_001,
        'Selecciona al menos una categoria para esta promocion',
      );
    }

    if (scope !== 'product' && scope !== 'category' && scope !== 'order') {
      throw new VendixHttpException(
        ErrorCodes.SYS_VALIDATION_001,
        'El alcance de la promocion no es valido',
      );
    }
  }

  /**
   * Sanitize a list of incoming IDs:
   * - drops null/undefined/NaN/<=0 entries
   * - coerces numeric strings to numbers
   * - removes duplicates preserving order
   */
  private sanitizeIds(ids?: Array<number | string | null | undefined>): number[] {
    if (!Array.isArray(ids)) return [];
    const seen = new Set<number>();
    const out: number[] = [];
    for (const raw of ids) {
      const n = Number(raw);
      if (!Number.isFinite(n) || n <= 0) continue;
      const intVal = Math.trunc(n);
      if (seen.has(intVal)) continue;
      seen.add(intVal);
      out.push(intVal);
    }
    return out;
  }

  /**
   * Cross-field rule tying `rule_type` to `quantity_tiers`:
   *   - rule_type === 'quantity_tiered' requires >= 1 tier.
   *   - rule_type === 'flat' (or omitted) requires tiers to be empty/absent.
   *
   * Per-element / adjacency rules already ran in the DTO via class-validator,
   * so this service-layer check only enforces presence.
   */
  private validateRuleTypeShape(
    ruleType: PromotionRuleType,
    tiers?: QuantityTierDto[],
  ): void {
    const hasTiers = Array.isArray(tiers) && tiers.length > 0;

    if (ruleType === 'quantity_tiered' && !hasTiers) {
      throw new VendixHttpException(
        ErrorCodes.SYS_VALIDATION_001,
        'Debes proporcionar al menos un tramo en quantity_tiers cuando rule_type es quantity_tiered',
      );
    }

    if (ruleType === 'flat' && hasTiers) {
      throw new VendixHttpException(
        ErrorCodes.SYS_VALIDATION_001,
        'quantity_tiers solo se permite cuando rule_type es quantity_tiered',
      );
    }
  }

  /**
   * Persist a flat list of tiers for a given promotion using the
   * caller-provided transaction client. Per-element shape is enforced
   * upstream by the DTO; this method assumes the list has already passed
   * validation and just writes the rows.
   *
   * MUST be invoked from inside `$transaction` because the scoped
   * StorePrismaService property `this.prisma.promotion_quantity_tiers`
   * is not registered (only the un-scoped transaction client exposes
   * the model).
   */
  private async persistQuantityTiersOnTx(
    tx: any,
    promotionId: number,
    tiers: QuantityTierDto[],
  ): Promise<void> {
    if (!tiers.length) return;

    await tx.promotion_quantity_tiers.createMany({
      data: tiers.map((tier) => ({
        promotion_id: promotionId,
        min_quantity: tier.min_quantity,
        max_quantity: tier.max_quantity ?? null,
        type: tier.type,
        value: tier.value,
        sort_order: tier.sort_order ?? 0,
      })),
    });
  }
}
