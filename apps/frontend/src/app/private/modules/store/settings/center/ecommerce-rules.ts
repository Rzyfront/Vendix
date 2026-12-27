import {
  DEFAULT_CROSS_SELL_MAX_ITEMS,
  DEFAULT_CROSS_SELL_TITLE,
  MAX_CROSS_SELL_ITEMS,
} from '../../../../../shared/utils/checkout-cross-sell.util';
import type { EcommerceRules, EcommerceSettings } from '../../ecommerce/interfaces';

/**
 * QUI-1228 · The operating rules every sales app of the store shares, by their
 * path in `store_settings.settings.ecommerce`: the same data Tienda en línea
 * edits.
 *
 * The value here is what applies today to a store that never saved that rule
 * (what cart, checkout and catalog do without it), so the screen never shows a
 * limit the customer does not have.
 */
const RULES_WHEN_ABSENT = {
  'general.store_available': true as boolean,
  'general.unavailable_message': '',
  'general.currency': 'COP',
  'general.locale': 'es-CO',
  'general.timezone': 'America/Bogota',
  'catalog.products_per_page': 12 as number | null,
  'catalog.show_out_of_stock': false as boolean,
  'catalog.allow_reviews': true as boolean,
  'catalog.show_variants': true as boolean,
  'catalog.show_related_products': false as boolean,
  'catalog.enable_filters': false as boolean,
  'catalog.enable_quick_filters': false as boolean,
  'catalog.enable_sale_unit_selector': false as boolean,
  'catalog.show_preparation_time': false as boolean,
  'cart.cart_expiration_hours': 0 as number | null,
  'cart.max_quantity_per_item': 0 as number | null,
  'checkout.require_registration': false as boolean,
  'checkout.allow_guest_booking': false as boolean,
  'checkout.whatsapp_checkout': false as boolean,
  'checkout.whatsapp_number': '',
  'checkout.require_payment_receipt': false as boolean,
  'checkout.show_tax_breakdown': false as boolean,
  'checkout.cross_sell.enabled': false as boolean,
  'checkout.cross_sell.title': DEFAULT_CROSS_SELL_TITLE as string,
  'checkout.cross_sell.max_items': DEFAULT_CROSS_SELL_MAX_ITEMS as number | null,
  'checkout.cross_sell.category_ids': [] as readonly number[],
  'checkout.cross_sell.product_ids': [] as readonly number[],
  'orders.hide_prep_eta': false as boolean,
  'orders.hide_tracking_progress': false as boolean,
};

export type Rules = typeof RULES_WHEN_ABSENT;
export type RuleKey = keyof Rules;
/** Rules whose value is a `T`. */
export type RuleKeyOf<T> = { [K in RuleKey]: Rules[K] extends T ? K : never }[RuleKey];

export const RULE_KEYS = Object.keys(RULES_WHEN_ABSENT) as RuleKey[];

function at(config: unknown, path: string): unknown {
  return path
    .split('.')
    .reduce<unknown>((node, key) => (node as Record<string, unknown> | null | undefined)?.[key], config);
}

function effective(stored: unknown, absent: Rules[RuleKey]): Rules[RuleKey] {
  if (typeof absent === 'boolean') return absent ? stored !== false : stored === true;
  if (typeof absent === 'number') return Number(stored) || absent;
  if (typeof absent === 'string') return typeof stored === 'string' && stored ? stored : absent;
  return Array.isArray(stored) ? stored.map(Number).filter((id) => Number.isInteger(id) && id > 0) : absent;
}

/** What applies today in the store. */
export function readRules(config: EcommerceSettings | null | undefined): Rules {
  return Object.fromEntries(
    RULE_KEYS.map((key) => [key, effective(at(config, key), RULES_WHEN_ABSENT[key])]),
  ) as Rules;
}

const SUGGESTION_KEYS = [
  'checkout.cross_sell.title',
  'checkout.cross_sell.max_items',
  'checkout.cross_sell.category_ids',
  'checkout.cross_sell.product_ids',
] as const;

/** What would be saved: a field hidden by its switch goes back to its saved value. */
export function settle(stored: Rules, draft: Rules): Rules {
  const hidden: RuleKey[] = [
    ...(draft['general.store_available'] ? (['general.unavailable_message'] as const) : []),
    ...(draft['checkout.whatsapp_checkout'] ? [] : (['checkout.whatsapp_number'] as const)),
    ...(draft['checkout.cross_sell.enabled'] ? [] : SUGGESTION_KEYS),
  ];
  const kept = Object.fromEntries(hidden.map((key) => [key, stored[key]])) as Partial<Rules>;
  const phone = draft['checkout.whatsapp_number'];
  const settled: Rules = { ...draft, ...kept };
  // An old number without its code also gets it when the rule is switched on.
  const switchedOn = draft['checkout.whatsapp_checkout'] && !stored['checkout.whatsapp_checkout'];
  if (
    settled['checkout.whatsapp_number'] === phone &&
    (switchedOn || phone !== stored['checkout.whatsapp_number'])
  ) {
    settled['checkout.whatsapp_number'] = withCountryCode(phone);
  }
  return settled;
}

function changedKeys(stored: Rules, draft: Rules): RuleKey[] {
  return RULE_KEYS.filter((key) => JSON.stringify(stored[key]) !== JSON.stringify(draft[key]));
}

/** The number as Tienda en línea stores it: always with the country code. */
export function withCountryCode(phone: string): string {
  const value = phone.trim();
  return !value || value.startsWith('+57') ? value : `+57${value.replace(/^\+?5?7?/, '')}`;
}

export const rulesDiffer = (stored: Rules, draft: Rules): boolean =>
  changedKeys(stored, settle(stored, draft)).length > 0;

/** Only what changed, nested as the API takes it: nothing else is sent. */
export function rulesPayload(stored: Rules, draft: Rules): EcommerceRules {
  const payload: Record<string, unknown> = {};
  const settled = settle(stored, draft);
  for (const key of changedKeys(stored, settled)) {
    const path = key.split('.');
    const last = path.pop()!;
    let node = payload;
    for (const step of path) node = (node[step] ??= {}) as Record<string, unknown>;
    node[last] = settled[key];
  }
  return payload as EcommerceRules;
}

/** Limits of the server (`EcommerceCrossSellDto`). */
const MAX_CATEGORIES = 50;
const MAX_PRODUCTS = 100;

const PHONE = /^\+57[\d+#*\s()-]*$/;
const inRange = (value: number | null, min: number, max = Number.MAX_SAFE_INTEGER): boolean =>
  value !== null && Number.isInteger(value) && value >= min && value <= max;

export type RuleErrors = Partial<Record<RuleKey | 'whatsapp_confirm', string>>;

/**
 * What stops saving. Only looks at what the person touched: an odd value saved
 * long ago does not block a change in another rule.
 */
export function ruleErrors(stored: Rules, edited: Rules, whatsappConfirm: string): RuleErrors {
  const draft = settle(stored, edited);
  const changed = new Set(changedKeys(stored, draft));
  const errors: RuleErrors = {};

  if (changed.has('catalog.products_per_page') && !inRange(draft['catalog.products_per_page'], 1, 100)) {
    errors['catalog.products_per_page'] = 'De 1 a 100';
  }
  for (const key of ['cart.cart_expiration_hours', 'cart.max_quantity_per_item'] as const) {
    if (changed.has(key) && !inRange(draft[key], 0)) errors[key] = 'Escribe 0 o más';
  }

  if (
    draft['checkout.whatsapp_checkout'] &&
    (changed.has('checkout.whatsapp_checkout') || changed.has('checkout.whatsapp_number'))
  ) {
    const phone = draft['checkout.whatsapp_number'];
    if (!PHONE.test(phone) || phone.replace(/\D/g, '').length < 9) {
      errors['checkout.whatsapp_number'] = 'Escribe tu número';
    } else if (
      edited['checkout.whatsapp_number'] !== stored['checkout.whatsapp_number'] &&
      phone !== withCountryCode(whatsappConfirm)
    ) {
      errors.whatsapp_confirm = 'Los números no coinciden';
    }
  }

  if (
    draft['checkout.cross_sell.enabled'] &&
    (changed.has('checkout.cross_sell.enabled') || changed.has('checkout.cross_sell.max_items')) &&
    !inRange(draft['checkout.cross_sell.max_items'], 1, MAX_CROSS_SELL_ITEMS)
  ) {
    errors['checkout.cross_sell.max_items'] = `De 1 a ${MAX_CROSS_SELL_ITEMS}`;
  }
  if (draft['checkout.cross_sell.enabled']) {
    const categories = draft['checkout.cross_sell.category_ids'];
    const products = draft['checkout.cross_sell.product_ids'];
    const touched = (['enabled', 'category_ids', 'product_ids'] as const).some((key) =>
      changed.has(`checkout.cross_sell.${key}`),
    );
    // Without any of them the step never shows.
    if (touched && !categories.length && !products.length) {
      errors['checkout.cross_sell.category_ids'] = 'Elige una categoría o un producto';
    } else if (changed.has('checkout.cross_sell.category_ids') && categories.length > MAX_CATEGORIES) {
      errors['checkout.cross_sell.category_ids'] = `Máximo ${MAX_CATEGORIES}`;
    }
    if (changed.has('checkout.cross_sell.product_ids') && products.length > MAX_PRODUCTS) {
      errors['checkout.cross_sell.product_ids'] = `Máximo ${MAX_PRODUCTS}`;
    }
  }
  return errors;
}
