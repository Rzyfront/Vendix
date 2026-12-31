import { Injectable } from '@nestjs/common';
import { ErrorCodes, VendixHttpException } from '../../../../common/errors';
import { PromotionalApplyService } from '../../../store/subscriptions/services/promotional-apply.service';

const REASONS: Record<string, string> = {
  not_found: 'No existe un cupón con ese código.',
  expired: 'Ese cupón ya venció o todavía no empieza.',
  already_used: 'Ese cupón ya se usó.',
  not_eligible: 'Esta tienda no cumple las condiciones del cupón.',
  invalid_state: 'Ese cupón no está activo.',
};

const longDate = new Intl.DateTimeFormat('es-CO', {
  dateStyle: 'long',
  timeZone: 'America/Bogota',
});

/** QUI-1531 — a coupon added to a store by the super admin. */
@Injectable()
export class StoreCouponService {
  constructor(private readonly promotional: PromotionalApplyService) {}

  /** What the coupon gives, or a clear reason why it cannot be used. */
  async check(storeId: number, code: string) {
    const result = await this.promotional.validateCoupon(storeId, code);
    if (!result.valid) {
      throw new VendixHttpException(
        ErrorCodes.PROMO_001,
        REASONS[result.reason ?? ''] ?? 'No se puede usar ese cupón.',
      );
    }
    const current = await this.promotional.couponInTheWay(
      storeId,
      result.plan!.promo_priority,
    );
    if (current) {
      throw new VendixHttpException(
        ErrorCodes.PROMO_001,
        `Esta tienda ya tiene el cupón «${current.name}»${
          current.until ? `, vigente hasta el ${longDate.format(current.until)}` : ''
        }. Mientras siga vigente, este cupón no lo reemplaza.`,
      );
    }
    return {
      name: result.plan!.name,
      description: result.plan!.description ?? null,
      duration_days: result.duration_days ?? null,
      expires_at: result.expires_at ?? null,
      ...(await this.promotional.datesWithCoupon(storeId, result.plan!.id)),
    };
  }

  async apply(storeId: number, code: string, userId: number | null) {
    const coupon = await this.check(storeId, code);
    await this.promotional.applyCoupon(storeId, code, userId, {
      keepPaidPeriod: true,
      keepRenewalChoice: true,
      rejectOpenInvoice: true,
    });
    return coupon;
  }
}
