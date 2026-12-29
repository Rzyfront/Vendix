import type {
  LoyaltyEarnRules,
  LoyaltyReason,
  LoyaltySaleFacts,
  LoyaltySource,
} from './loyalty-rules.types';
import { qualifyingAmount, qualifyingUnits } from './sale-base';

/** El momento de una venta: hora de pago y, si empatan, su número. */
export interface LoyaltySaleMoment {
  paid_at: Date;
  source: LoyaltySource;
}

export interface LoyaltyEarnContext {
  /** Las otras ventas de la tarjeta que hoy dan sello. */
  stamped: readonly LoyaltySaleMoment[];
  /** 2 con «doble sello». */
  multiplier: number;
  /** El programa termina al completar y la tarjeta ya se completó. */
  card_full: boolean;
}

export interface LoyaltyOwedStamps {
  stamps: number;
  reason: LoyaltyReason | null;
  qualifying_amount: number;
}

const MINUTE = 60_000;
/** Centavos que separa el redondeo del impuesto por línea: no cuestan un sello. */
const ROUNDING = 0.05;

/** Negativo si `a` va antes que `b`. */
export function compareSales(a: LoyaltySaleMoment, b: LoyaltySaleMoment): number {
  return (
    a.paid_at.getTime() - b.paid_at.getTime() ||
    a.source.type.localeCompare(b.source.type) ||
    a.source.id - b.source.id
  );
}

/** ¿Una venta ANTERIOR dio sello hace menos de lo que pide la espera? */
export function isInCooldown(
  sale: LoyaltySaleMoment,
  stamped: readonly LoyaltySaleMoment[],
  cooldown_minutes: number,
): boolean {
  return stamped.some(
    (other) =>
      compareSales(other, sale) < 0 &&
      sale.paid_at.getTime() - other.paid_at.getTime() < cooldown_minutes * MINUTE,
  );
}

function earned(
  sale: LoyaltySaleFacts,
  rules: LoyaltyEarnRules,
  amount: number,
): { stamps: number; missing: LoyaltyReason } {
  switch (rules.earn_mode) {
    case 'amount':
      return {
        stamps: rules.amount_per_stamp
          ? Math.floor((amount + ROUNDING) / rules.amount_per_stamp)
          : 0,
        missing: 'below_amount',
      };
    case 'product':
      return { stamps: qualifyingUnits(sale), missing: 'no_products' };
    default:
      return { stamps: 1, missing: 'below_minimum' };
  }
}

/** Sellos que le corresponden HOY a una venta. Con los mismos hechos, lo mismo. */
export function owedStamps(
  sale: LoyaltySaleFacts,
  source: LoyaltySource,
  rules: LoyaltyEarnRules,
  context: LoyaltyEarnContext,
): LoyaltyOwedStamps {
  const amount = sale.void ? 0 : qualifyingAmount(sale);
  const none = (reason: LoyaltyReason): LoyaltyOwedStamps => ({
    stamps: 0,
    reason,
    qualifying_amount: amount,
  });
  if (sale.void) return none('sale_void');
  if (sale.balance_due > 0.01) return none('not_paid');
  if (amount <= 0) return none('zero_sale');
  if (!sale.paid_at) return none('not_paid');
  if (amount + ROUNDING < rules.min_purchase) return none('below_minimum');
  const { stamps, missing } = earned(sale, rules, amount);
  if (stamps <= 0) return none(missing);
  if (isInCooldown({ paid_at: sale.paid_at, source }, context.stamped, rules.cooldown_minutes)) {
    return none('cooldown');
  }
  if (context.card_full) return none('card_full');
  return {
    stamps: Math.min(stamps, rules.max_stamps_per_sale) * context.multiplier,
    reason: null,
    qualifying_amount: amount,
  };
}
