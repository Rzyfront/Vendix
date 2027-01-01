import { PRODUCT_NOT_PLAN_WHERE } from '../../../products/services/product-plan.util';
import { NEVER_SELLABLE_WHERE } from '../../../products/services/product-usage-nature.util';

/**
 * What can be sold from a WhatsApp chat, by a person («Crear orden») or by the
 * AI of a flow: active products and services, published online or not. Never
 * supplies nor internal use; plans and lodging are sold in their own screens.
 */
export const CHAT_SELLABLE_WHERE = {
  state: 'active' as const,
  NOT: NEVER_SELLABLE_WHERE,
  AND: [PRODUCT_NOT_PLAN_WHERE],
  lodging_unit_type: { is: null },
};
