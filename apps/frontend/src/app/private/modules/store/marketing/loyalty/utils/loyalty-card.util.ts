import type { LoyaltyDesign, LoyaltyRules } from '../services/loyalty.service';

/** WCAG AA for normal text. */
export const MIN_CONTRAST = 4.5;
/** The server takes no more. */
export const MAX_TERMS = 1500;
const HEX = /^#[0-9a-f]{6}$/i;

export const rewardsLeft = (count: number): string =>
  count === 1 ? 'Hay 1 premio sin reclamar' : `Hay ${count} premios sin reclamar`;

const channels = (hex: string) => [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16));

function luminance(hex: string): number {
  const [r, g, b] = channels(hex).map((value) => {
    const channel = value / 255;
    return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** `0` when one of them is not a color yet. */
export function contrast(a: string, b: string): number {
  if (!HEX.test(a) || !HEX.test(b)) return 0;
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (light + 0.05) / (dark + 0.05);
}

const mix = (from: string, to: string, amount: number): string =>
  `#${channels(from)
    .map((value, index) => Math.round(value + (channels(to)[index] - value) * amount))
    .map((value) => value.toString(16).padStart(2, '0'))
    .join('')}`.toUpperCase();

/** The closest color that reads on that background: the same one, lighter or darker. */
export function readableOn(color: string, background: string): string {
  if (!HEX.test(color) || !HEX.test(background)) return color;
  for (let step = 0; step <= 50; step++) {
    for (const end of ['#FFFFFF', '#000000']) {
      const candidate = mix(color, end, step / 50);
      if (contrast(candidate, background) >= MIN_CONTRAST) return candidate;
    }
  }
  return color;
}

/** What the mode or the reward does not use stays empty, so it does not count as a change. */
export function cleanRules(rules: LoyaltyRules): LoyaltyRules {
  const by_product = rules.earn_mode === 'product';
  const free_product = rules.reward_type === 'product';
  const ids = (list: number[]) => (by_product ? [...new Set(list)].sort((a, b) => a - b) : []);
  return {
    earn_mode: rules.earn_mode,
    min_purchase: rules.min_purchase,
    amount_per_stamp: rules.earn_mode === 'amount' ? rules.amount_per_stamp : null,
    max_stamps_per_sale: rules.earn_mode === 'purchase' ? 1 : rules.max_stamps_per_sale,
    stamps_required: rules.stamps_required,
    welcome_stamps: rules.welcome_stamps,
    cooldown_minutes: rules.cooldown_minutes,
    inactivity_months: rules.inactivity_months || null,
    reward_type: rules.reward_type,
    reward_product_id: free_product ? rules.reward_product_id : null,
    reward_variant_id: free_product && rules.reward_product_id ? rules.reward_variant_id : null,
    reward_value: free_product ? null : rules.reward_value,
    reward_max_discount: rules.reward_type === 'percent' ? rules.reward_max_discount : null,
    claim_days: rules.claim_days,
    on_complete: rules.on_complete,
    terms_text: rules.terms_text?.trim() || null,
    earn_product_ids: ids(rules.earn_product_ids),
    earn_category_ids: ids(rules.earn_category_ids),
  };
}

export const sameRules = (a: LoyaltyRules, b: LoyaltyRules): boolean =>
  JSON.stringify(cleanRules(a)) === JSON.stringify(cleanRules(b));

/** The other stores keep their own product for the reward. */
export const sameReward = (a: LoyaltyRules, b: LoyaltyRules): boolean =>
  a.reward_type === b.reward_type &&
  a.reward_product_id === b.reward_product_id &&
  a.reward_variant_id === b.reward_variant_id;

/** The other stores keep their own products that earn. Both rules already clean. */
export const sameEarnItems = (a: LoyaltyRules, b: LoyaltyRules): boolean =>
  a.earn_mode === b.earn_mode &&
  a.earn_product_ids.join() === b.earn_product_ids.join() &&
  a.earn_category_ids.join() === b.earn_category_ids.join();

export const sameDesign = (a: LoyaltyDesign, b: LoyaltyDesign): boolean =>
  a.name.trim() === b.name.trim() &&
  (a.card_title?.trim() || null) === (b.card_title?.trim() || null) &&
  a.icon === b.icon &&
  (['bg_color', 'fg_color', 'accent_color'] as const).every(
    (key) => a[key].toUpperCase() === b[key].toUpperCase(),
  );

/** What must be fixed before saving, even a draft. */
export function invalidRule(rules: LoyaltyRules): string | null {
  const amounts = [rules.min_purchase, rules.amount_per_stamp, rules.reward_value, rules.reward_max_discount];
  if (amounts.some((value) => (value ?? 0) < 0)) return 'Los valores no pueden ser negativos.';
  if (rules.welcome_stamps > rules.stamps_required - 2) {
    return 'El sello de regalo debe dejar al menos dos compras por hacer.';
  }
  if (rules.reward_type === 'percent' && (rules.reward_value ?? 0) > 100) {
    return 'El descuento no puede pasar de 100 %.';
  }
  if (tooLong(rules.terms_text, MAX_TERMS)) {
    return `Acorta las condiciones adicionales: máximo ${MAX_TERMS} letras.`;
  }
  return null;
}

/** Says how much to take out of a text that does not fit. */
export function tooLong(text: string | null, max: number): string | undefined {
  const extra = (text?.trim().length ?? 0) - max;
  return extra > 0 ? `Máximo ${max} letras: sobran ${extra}.` : undefined;
}

/** What is missing before activating; the server checks the same. */
export function missingRule(rules: LoyaltyRules): string | null {
  const invalid = invalidRule(rules);
  if (invalid) return invalid;
  if (rules.earn_mode === 'amount' && !rules.amount_per_stamp) {
    return 'Escribe cada cuánto dinero se suma un sello.';
  }
  if (
    rules.earn_mode === 'product' &&
    !rules.earn_product_ids.length &&
    !rules.earn_category_ids.length
  ) {
    return 'Escoge los productos o categorías que suman sello.';
  }
  if (rules.reward_type === 'product') {
    return rules.reward_product_id ? null : 'Escoge el producto que se gana.';
  }
  return rules.reward_value ? null : 'Escribe el valor del premio.';
}

/** «0 de 8» also when the customer owes a stamp: the debt is said apart. */
export const progressText = (stamps: number, required: number): string =>
  `${Math.min(Math.max(stamps, 0), required)} de ${required}`;

export function debtText(stamps: number): string | null {
  if (stamps >= 0) return null;
  return stamps === -1
    ? 'Debe 1 sello por una devolución'
    : `Debe ${-stamps} sellos por devoluciones`;
}
