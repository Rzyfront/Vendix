import { Injectable } from '@nestjs/common';
import { RequestContextService } from '@common/context/request-context.service';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import {
  type LoyaltyCouponSale,
  quoteLoyaltyCoupon,
} from '../loyalty/rewards/loyalty-coupon.validation';
import { loadCategoryIdsByProduct } from '../promotions/open-order-promotion.util';
import {
  CreateCouponDto,
  UpdateCouponDto,
  CouponQueryDto,
  ValidateCouponDto,
  CouponDiscountType,
  CouponAppliesTo,
} from './dto';

/** Respuesta de `CouponsService.validate`. */
export interface CouponValidation {
  valid: true;
  coupon_id: number;
  code: string;
  name: string;
  discount_type: string;
  discount_value: number;
  discount_amount: number;
  min_purchase_amount: number | null;
  max_discount_amount: number | null;
  kept_inactive?: true;
  /**
   * Lo que descuenta en cada ítem recibido (mismo orden de `items`), ya limitado
   * a lo que le deja la promoción; suma `discount_amount`. Ausente = el cupón se
   * reparte entre toda la venta. Solo lo llena un premio de producto (QUI-1492).
   */
  discount_by_line?: number[];
  /** Es un premio de fidelidad: quien guarda la venta debe apartarlo. */
  loyalty_reward_id?: number;
}

/** Las columnas de fidelidad no salen en las respuestas de cupones: aquí se piden. */
const WITH_LOYALTY = { loyalty_reward_id: false, max_units: false } as const;
/** Los premios de fidelidad son personales: no se listan ni se editan como cupones. */
const STORE_COUPONS = { loyalty_reward_id: null } as const;

@Injectable()
export class CouponsService {
  constructor(private prisma: StorePrismaService) {}

  async create(dto: CreateCouponDto) {
    const context = RequestContextService.getContext();
    const store_id = context?.store_id;

    if (!store_id) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }

    // Validate: percentage <= 100
    if (
      dto.discount_type === CouponDiscountType.PERCENTAGE &&
      dto.discount_value > 100
    ) {
      throw new VendixHttpException(ErrorCodes.CPN_VALIDATE_001);
    }

    // Validate: valid_from < valid_until
    if (new Date(dto.valid_from) >= new Date(dto.valid_until)) {
      throw new VendixHttpException(ErrorCodes.CPN_VALIDATE_001);
    }

    this.validateTargetSelection(
      dto.applies_to ?? CouponAppliesTo.ALL_PRODUCTS,
      dto.product_ids,
      dto.category_ids,
    );

    // Check unique code in store
    const existing = await this.prisma.coupons.findFirst({
      where: { code: dto.code },
    });
    if (existing) {
      throw new VendixHttpException(ErrorCodes.CPN_DUP_001);
    }
    await this.assertCodeNotUsedByPromotion(dto.code);

    return this.prisma.$transaction(async (tx: any) => {
      const coupon = await tx.coupons.create({
        data: {
          store_id,
          code: dto.code,
          name: dto.name,
          description: dto.description,
          discount_type: dto.discount_type,
          discount_value: dto.discount_value,
          min_purchase_amount: dto.min_purchase_amount,
          max_discount_amount: dto.max_discount_amount,
          max_uses: dto.max_uses,
          max_uses_per_customer: dto.max_uses_per_customer ?? 1,
          valid_from: new Date(dto.valid_from),
          valid_until: new Date(dto.valid_until),
          is_active: dto.is_active ?? true,
          applies_to: dto.applies_to ?? CouponAppliesTo.ALL_PRODUCTS,
        },
      });

      // Create junction table entries
      if (
        dto.applies_to === CouponAppliesTo.SPECIFIC_PRODUCTS &&
        dto.product_ids?.length
      ) {
        await tx.coupon_products.createMany({
          data: dto.product_ids.map((product_id) => ({
            coupon_id: coupon.id,
            product_id,
          })),
        });
      }

      if (
        dto.applies_to === CouponAppliesTo.SPECIFIC_CATEGORIES &&
        dto.category_ids?.length
      ) {
        await tx.coupon_categories.createMany({
          data: dto.category_ids.map((category_id) => ({
            coupon_id: coupon.id,
            category_id,
          })),
        });
      }

      return tx.coupons.findUnique({
        where: { id: coupon.id },
        include: {
          coupon_products: { include: { product: true } },
          coupon_categories: { include: { category: true } },
        },
      });
    });
  }

  /**
   * Cupones y promociones comparten la casilla de código del POS y del
   * checkout (el cupón gana). Un cupón no puede reutilizar el código de una
   * promoción de la tienda, o esa promoción quedaría inalcanzable.
   */
  private async assertCodeNotUsedByPromotion(code?: string | null) {
    const normalized = String(code ?? '').trim();
    if (!normalized) return;
    const promotion = await this.prisma.promotions.findFirst({
      where: { code: { equals: normalized, mode: 'insensitive' } },
      select: { id: true },
    });
    if (promotion) {
      throw new VendixHttpException(
        ErrorCodes.CPN_DUP_001,
        'Ya existe una promoción con ese código',
      );
    }
  }

  async findAll(query: CouponQueryDto) {
    const {
      page = 1,
      limit = 10,
      search,
      sort_by = 'created_at',
      sort_order = 'desc',
      is_active,
      discount_type,
    } = query;
    const skip = (page - 1) * limit;
    const where: any = { ...STORE_COUPONS };

    if (is_active !== undefined) where.is_active = is_active;
    if (discount_type) where.discount_type = discount_type;

    if (search) {
      where.OR = [
        { code: { contains: search, mode: 'insensitive' } },
        { name: { contains: search, mode: 'insensitive' } },
      ];
    }

    const [data, total] = await Promise.all([
      this.prisma.coupons.findMany({
        where,
        skip,
        take: limit,
        orderBy: { [sort_by]: sort_order },
        include: {
          coupon_products: {
            include: { product: { select: { id: true, name: true } } },
          },
          coupon_categories: {
            include: { category: { select: { id: true, name: true } } },
          },
          _count: { select: { coupon_uses: true } },
        },
      }),
      this.prisma.coupons.count({ where }),
    ]);

    return {
      data,
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  async findOne(id: number) {
    const coupon = await this.prisma.coupons.findFirst({
      where: { id, ...STORE_COUPONS },
      include: {
        coupon_products: {
          include: { product: { select: { id: true, name: true, sku: true } } },
        },
        coupon_categories: {
          include: { category: { select: { id: true, name: true } } },
        },
        _count: { select: { coupon_uses: true } },
      },
    });

    if (!coupon) {
      throw new VendixHttpException(ErrorCodes.CPN_FIND_001);
    }

    return coupon;
  }

  async update(id: number, dto: UpdateCouponDto) {
    const existing = await this.findOne(id);

    // Validate: percentage <= 100
    if (
      dto.discount_type === CouponDiscountType.PERCENTAGE &&
      dto.discount_value &&
      dto.discount_value > 100
    ) {
      throw new VendixHttpException(ErrorCodes.CPN_VALIDATE_001);
    }

    // Validate dates if both provided
    if (dto.valid_from && dto.valid_until) {
      if (new Date(dto.valid_from) >= new Date(dto.valid_until)) {
        throw new VendixHttpException(ErrorCodes.CPN_VALIDATE_001);
      }
    }

    this.validateTargetSelection(
      dto.applies_to ?? existing.applies_to,
      dto.product_ids ??
        existing.coupon_products?.map((cp: any) => cp.product_id) ??
        [],
      dto.category_ids ??
        existing.coupon_categories?.map((cc: any) => cc.category_id) ??
        [],
    );

    if (dto.code !== undefined && dto.code !== existing.code) {
      await this.assertCodeNotUsedByPromotion(dto.code);
    }

    return this.prisma.$transaction(async (tx: any) => {
      const updateData: any = {};
      if (dto.code !== undefined) updateData.code = dto.code;
      if (dto.name !== undefined) updateData.name = dto.name;
      if (dto.description !== undefined)
        updateData.description = dto.description;
      if (dto.discount_type !== undefined)
        updateData.discount_type = dto.discount_type;
      if (dto.discount_value !== undefined)
        updateData.discount_value = dto.discount_value;
      if (dto.min_purchase_amount !== undefined)
        updateData.min_purchase_amount = dto.min_purchase_amount;
      if (dto.max_discount_amount !== undefined)
        updateData.max_discount_amount = dto.max_discount_amount;
      if (dto.max_uses !== undefined) updateData.max_uses = dto.max_uses;
      if (dto.max_uses_per_customer !== undefined)
        updateData.max_uses_per_customer = dto.max_uses_per_customer;
      if (dto.valid_from !== undefined)
        updateData.valid_from = new Date(dto.valid_from);
      if (dto.valid_until !== undefined)
        updateData.valid_until = new Date(dto.valid_until);
      if (dto.is_active !== undefined) updateData.is_active = dto.is_active;
      if (dto.applies_to !== undefined) updateData.applies_to = dto.applies_to;

      await tx.coupons.update({
        where: { id },
        data: updateData,
      });

      // Replace junction tables if applies_to changed
      if (dto.applies_to !== undefined || dto.product_ids !== undefined) {
        await tx.coupon_products.deleteMany({ where: { coupon_id: id } });
        if (dto.product_ids?.length) {
          await tx.coupon_products.createMany({
            data: dto.product_ids.map((product_id) => ({
              coupon_id: id,
              product_id,
            })),
          });
        }
      }

      if (dto.applies_to !== undefined || dto.category_ids !== undefined) {
        await tx.coupon_categories.deleteMany({ where: { coupon_id: id } });
        if (dto.category_ids?.length) {
          await tx.coupon_categories.createMany({
            data: dto.category_ids.map((category_id) => ({
              coupon_id: id,
              category_id,
            })),
          });
        }
      }

      return tx.coupons.findUnique({
        where: { id },
        include: {
          coupon_products: {
            include: { product: { select: { id: true, name: true } } },
          },
          coupon_categories: {
            include: { category: { select: { id: true, name: true } } },
          },
        },
      });
    });
  }

  async remove(id: number) {
    await this.findOne(id);
    // Soft delete
    return this.prisma.coupons.update({
      where: { id },
      data: { is_active: false },
    });
  }

  /**
   * Vista previa del cupón sobre una orden YA guardada: su propio uso no
   * cuenta contra los límites. Mira además el estado de la orden, que el cobro no
   * usa. No consume usos.
   */
  async validateForOrder(dto: ValidateCouponDto, orderId?: number | null) {
    const order =
      orderId != null
        ? await this.prisma.orders.findFirst({
            where: { id: orderId },
            select: { id: true, coupon_id: true, state: true, customer_id: true },
          })
        : null;
    if (!order) return this.validate(dto, { loyalty: { customer_id: dto.customer_id ?? null } });
    return this.validate(dto, {
      loyalty: { customer_id: dto.customer_id ?? order.customer_id ?? null },
      excludeOrderId: order.id,
      orderCouponId: order.coupon_id ?? null,
      orderState: order.state,
      keepInactiveUsedByOrder: true,
    });
  }

  /**
   * `opts.excludeOrderId` (aditivo, SOLO uso interno — deliberadamente fuera
   * del DTO HTTP para que un cliente no pueda saltarse los límites): al
   * revalidar el cupón YA aplicado a una orden, los usos que esa misma orden
   * registró (`coupon_uses`/`current_uses`) no cuentan contra los límites
   * global ni por cliente. Sin la opción el comportamiento es el de siempre.
   */
  async validate(
    dto: ValidateCouponDto,
    opts: {
      excludeOrderId?: number;
      /**
       * Fecha de referencia para la ventana de vigencia (re-cotizar "a la
       * fecha de la orden"). Solo uso interno; nunca en el DTO HTTP.
       */
      asOf?: Date;
      /** Cupón y estado de la orden: el editor sube `current_uses` SIN crear fila `coupon_uses`. */
      orderCouponId?: number | null;
      orderState?: string;
      /**
       * QUI-650 — con `excludeOrderId`: un cupón desactivado (eliminar =
       * desactivar) que ESA orden ya tiene aplicado (`orders.coupon_id` o
       * fila `coupon_uses`) se cotiza igual y nunca bloquea: el descuento ya
       * quedó aplicado. Un porcentual se recalcula sobre el subtotal recibido.
       */
      keepInactiveUsedByOrder?: boolean;
      /**
       * Sin esto, un premio de fidelidad responde como un código que no existe. Como
       * función, solo se llama si el código es de un premio.
       */
      loyalty?: LoyaltyCouponSale | (() => Promise<LoyaltyCouponSale>);
    } = {},
  ): Promise<CouponValidation> {
    let coupon = await this.prisma.coupons.findFirst({
      where: { code: dto.code, is_active: true },
      include: {
        coupon_products: true,
        coupon_categories: true,
      },
      omit: WITH_LOYALTY,
    });
    if (coupon?.loyalty_reward_id != null) {
      return this.validateLoyalty(
        { ...coupon, loyalty_reward_id: coupon.loyalty_reward_id },
        dto,
        opts,
      );
    }

    let keptInactive = false;
    if (!coupon && opts.keepInactiveUsedByOrder && opts.excludeOrderId != null) {
      const inactive = await this.prisma.coupons.findFirst({
        where: { code: dto.code, is_active: false },
        include: {
          coupon_products: true,
          coupon_categories: true,
        },
        omit: WITH_LOYALTY,
      });
      const usedByOrder =
        !!inactive &&
        (opts.orderCouponId === inactive.id ||
          (await this.prisma.coupon_uses.count({
            where: { coupon_id: inactive.id, order_id: opts.excludeOrderId },
          })) > 0);
      if (usedByOrder) {
        coupon = inactive;
        keptInactive = true;
      }
    }

    if (!coupon) {
      throw new VendixHttpException(ErrorCodes.CPN_FIND_001);
    }

    // El cupón que la orden ya usó fue aceptado al aplicarse: vigencia, cupos
    // y compra mínima no se vuelven a exigir; solo se recalcula el monto.
    if (!keptInactive) {
      await this.assertCouponUsable(coupon, dto, opts);
    }

    const applicableSubtotal = this.getApplicableSubtotal(
      coupon,
      await this.withItemCategories(coupon, dto),
    );
    if (applicableSubtotal <= 0 && !keptInactive) {
      throw new VendixHttpException(ErrorCodes.CPN_APPLY_001);
    }

    // Calculate discount
    let discount_amount = 0;
    if (coupon.discount_type === 'PERCENTAGE') {
      discount_amount =
        (applicableSubtotal * Number(coupon.discount_value)) / 100;
      // Apply cap
      const maxDiscountAmount = Number(coupon.max_discount_amount);
      if (Number.isFinite(maxDiscountAmount) && maxDiscountAmount > 0) {
        discount_amount = Math.min(discount_amount, maxDiscountAmount);
      }
    } else {
      discount_amount = Number(coupon.discount_value);
    }

    // Discount cannot exceed subtotal
    discount_amount = Math.max(0, Math.min(discount_amount, applicableSubtotal));
    discount_amount = Math.round(discount_amount * 100) / 100;

    return {
      valid: true,
      coupon_id: coupon.id,
      code: coupon.code,
      name: coupon.name,
      discount_type: coupon.discount_type,
      discount_value: Number(coupon.discount_value),
      discount_amount,
      min_purchase_amount: coupon.min_purchase_amount
        ? Number(coupon.min_purchase_amount)
        : null,
      max_discount_amount: coupon.max_discount_amount
        ? Number(coupon.max_discount_amount)
        : null,
      ...(keptInactive ? { kept_inactive: true as const } : {}),
    };
  }

  private async validateLoyalty(
    coupon: {
      id: number;
      store_id: number;
      code: string;
      name: string;
      discount_type: string;
      discount_value: unknown;
      max_discount_amount: unknown;
      max_units: number | null;
      loyalty_reward_id: number;
    },
    dto: ValidateCouponDto,
    opts: {
      excludeOrderId?: number;
      loyalty?: LoyaltyCouponSale | (() => Promise<LoyaltyCouponSale>);
    },
  ): Promise<CouponValidation> {
    if (!opts.loyalty) throw new VendixHttpException(ErrorCodes.CPN_FIND_001);
    const sale = typeof opts.loyalty === 'function' ? await opts.loyalty() : opts.loyalty;
    const quote = await quoteLoyaltyCoupon(this.prisma.withoutScope(), coupon, {
      customer_id: sale.customer_id,
      items: sale.items ?? dto.items ?? [],
      subtotal: sale.subtotal ?? dto.cart_subtotal,
      order_id: opts.excludeOrderId ?? null,
    });
    return {
      valid: true,
      coupon_id: coupon.id,
      code: coupon.code,
      name: coupon.name,
      discount_type: coupon.discount_type,
      discount_value: Number(coupon.discount_value),
      min_purchase_amount: null,
      max_discount_amount:
        coupon.max_discount_amount == null ? null : Number(coupon.max_discount_amount),
      loyalty_reward_id: coupon.loyalty_reward_id,
      ...quote,
    };
  }

  /** Vigencia, cupos global/por cliente y compra mínima de un cupón activo. */
  private async assertCouponUsable(
    coupon: any,
    dto: ValidateCouponDto,
    opts: {
      excludeOrderId?: number;
      asOf?: Date;
      orderCouponId?: number | null;
      orderState?: string;
    },
  ): Promise<void> {
    const now = opts.asOf ?? new Date();

    // Check dates
    if (
      now < new Date(coupon.valid_from) ||
      now > new Date(coupon.valid_until)
    ) {
      throw new VendixHttpException(ErrorCodes.CPN_EXPIRED_001);
    }

    let ownUses =
      opts.excludeOrderId != null
        ? await this.prisma.coupon_uses.count({
            where: { coupon_id: coupon.id, order_id: opts.excludeOrderId },
          })
        : 0;
    // El editor sube `current_uses` al pasar de draft a created SIN crear fila
    // `coupon_uses`: si la orden ya tiene este cupón y no es draft, su uso
    // está en el contador aunque no haya fila que contar.
    if (
      opts.excludeOrderId != null &&
      ownUses === 0 &&
      opts.orderCouponId != null &&
      opts.orderCouponId === coupon.id &&
      opts.orderState &&
      opts.orderState !== 'draft'
    ) {
      ownUses = 1;
    }

    // Check global usage limit
    if (coupon.max_uses && coupon.current_uses - ownUses >= coupon.max_uses) {
      throw new VendixHttpException(ErrorCodes.CPN_LIMIT_001);
    }

    // Check per-customer usage
    if (dto.customer_id && coupon.max_uses_per_customer) {
      const customerUses = await this.prisma.coupon_uses.count({
        where: {
          coupon_id: coupon.id,
          customer_id: dto.customer_id,
        },
      });
      const ownCustomerUses =
        opts.excludeOrderId != null
          ? await this.prisma.coupon_uses.count({
              where: {
                coupon_id: coupon.id,
                customer_id: dto.customer_id,
                order_id: opts.excludeOrderId,
              },
            })
          : 0;
      if (customerUses - ownCustomerUses >= coupon.max_uses_per_customer) {
        throw new VendixHttpException(ErrorCodes.CPN_LIMIT_002);
      }
    }

    // Check minimum purchase
    if (
      coupon.min_purchase_amount &&
      dto.cart_subtotal < Number(coupon.min_purchase_amount)
    ) {
      throw new VendixHttpException(ErrorCodes.CPN_MIN_001);
    }
  }

  private validateTargetSelection(
    appliesTo: CouponAppliesTo | string,
    productIds?: number[],
    categoryIds?: number[],
  ): void {
    if (
      appliesTo === CouponAppliesTo.SPECIFIC_PRODUCTS &&
      (!productIds || productIds.length === 0)
    ) {
      throw new VendixHttpException(ErrorCodes.CPN_VALIDATE_001);
    }

    if (
      appliesTo === CouponAppliesTo.SPECIFIC_CATEGORIES &&
      (!categoryIds || categoryIds.length === 0)
    ) {
      throw new VendixHttpException(ErrorCodes.CPN_VALIDATE_001);
    }
  }

  /**
   * Las líneas de una orden guardada llegan sin categorías: sin completarlas,
   * un cupón de categoría se rechazaría sobre una venta que sí cumple.
   */
  private async withItemCategories(
    coupon: any,
    dto: ValidateCouponDto,
  ): Promise<ValidateCouponDto> {
    if (coupon.applies_to !== CouponAppliesTo.SPECIFIC_CATEGORIES) return dto;
    const missing = (dto.items ?? []).filter(
      (item) =>
        item.product_id && this.getCouponItemCategoryIds(item).length === 0,
    );
    if (missing.length === 0) return dto;
    const byProduct = await loadCategoryIdsByProduct(
      this.prisma,
      missing.map((item) => Number(item.product_id)),
    );
    return {
      ...dto,
      items: dto.items!.map((item) =>
        missing.includes(item)
          ? { ...item, category_ids: byProduct.get(Number(item.product_id)) ?? [] }
          : item,
      ),
    };
  }

  private getApplicableSubtotal(coupon: any, dto: ValidateCouponDto): number {
    const cartItems = dto.items || [];

    if (coupon.applies_to === CouponAppliesTo.SPECIFIC_PRODUCTS) {
      const couponProductIds = coupon.coupon_products.map((cp) =>
        Number(cp.product_id),
      );
      const matchingItems = cartItems.filter((item) =>
        couponProductIds.includes(Number(item.product_id)),
      );

      if (cartItems.length > 0) {
        return this.sumLineTotals(matchingItems);
      }

      const hasApplicable = (dto.product_ids || []).some((pid) =>
        couponProductIds.includes(Number(pid)),
      );
      return hasApplicable ? dto.cart_subtotal : 0;
    }

    if (coupon.applies_to === CouponAppliesTo.SPECIFIC_CATEGORIES) {
      const couponCategoryIds = coupon.coupon_categories.map((cc) =>
        Number(cc.category_id),
      );
      const matchingItems = cartItems.filter((item) =>
        this.getCouponItemCategoryIds(item).some((categoryId) =>
          couponCategoryIds.includes(categoryId),
        ),
      );

      if (cartItems.length > 0) {
        return this.sumLineTotals(matchingItems);
      }

      const hasApplicable = (dto.category_ids || []).some((cid) =>
        couponCategoryIds.includes(Number(cid)),
      );
      return hasApplicable ? dto.cart_subtotal : 0;
    }

    return dto.cart_subtotal;
  }

  private getCouponItemCategoryIds(item: any): number[] {
    const categoryIds = Array.isArray(item.category_ids)
      ? item.category_ids
      : item.category_id
        ? [item.category_id]
        : [];

    return categoryIds
      .map((categoryId: string | number) => Number(categoryId))
      .filter((categoryId: number) => Number.isFinite(categoryId));
  }

  private sumLineTotals(items: Array<{ line_total: number }>): number {
    return items.reduce((sum, item) => sum + Number(item.line_total || 0), 0);
  }

  async getStats() {
    const [total, active, usageStats] = await Promise.all([
      this.prisma.coupons.count({ where: STORE_COUPONS }),
      this.prisma.coupons.count({ where: { is_active: true, ...STORE_COUPONS } }),
      this.prisma.coupon_uses.aggregate({
        where: { coupon: STORE_COUPONS },
        _count: true,
        _sum: { discount_applied: true },
      }),
    ]);

    return {
      total_coupons: total,
      active_coupons: active,
      total_uses: usageStats._count || 0,
      total_discount_applied: Number(usageStats._sum?.discount_applied || 0),
    };
  }

  async registerUse(
    couponId: number,
    orderId: number,
    customerId: number | null,
    discountApplied: number,
  ) {
    return this.prisma.$transaction(async (tx: any) => {
      await tx.coupon_uses.create({
        data: {
          coupon_id: couponId,
          order_id: orderId,
          customer_id: customerId,
          discount_applied: discountApplied,
        },
      });

      await tx.coupons.update({
        where: { id: couponId },
        data: {
          current_uses: { increment: 1 },
        },
      });
    });
  }
}
