import { localDateString } from '@common/utils/store-timezone.util';
import { formatMoney } from '../../documents/templates/template-tokens';
import type { LoyaltyEarnMode } from '../rules/loyalty-rules.types';

export type LoyaltyRewardType = 'product' | 'percent' | 'fixed' | 'store_credit';

/** Las reglas de una versión, como las llena la pantalla. */
export interface LoyaltyProgramRules {
  earn_mode: LoyaltyEarnMode;
  min_purchase: number;
  amount_per_stamp: number | null;
  max_stamps_per_sale: number;
  stamps_required: number;
  welcome_stamps: number;
  cooldown_minutes: number;
  inactivity_months: number | null;
  reward_type: LoyaltyRewardType;
  reward_product_id: number | null;
  reward_variant_id: number | null;
  reward_value: number | null;
  reward_max_discount: number | null;
  claim_days: number;
  on_complete: 'restart' | 'stop';
  terms_text: string | null;
  earn_product_ids: number[];
  earn_category_ids: number[];
}

export interface LoyaltyDesign {
  bg_color: string;
  fg_color: string;
  accent_color: string;
}

/** El ejemplo con que se abre la pantalla. Solo falta escoger el producto. */
export const EXAMPLE_RULES: LoyaltyProgramRules = {
  earn_mode: 'purchase',
  min_purchase: 15_000,
  amount_per_stamp: null,
  max_stamps_per_sale: 1,
  stamps_required: 8,
  welcome_stamps: 1,
  cooldown_minutes: 240,
  inactivity_months: null,
  reward_type: 'product',
  reward_product_id: null,
  reward_variant_id: null,
  reward_value: null,
  reward_max_discount: null,
  claim_days: 30,
  on_complete: 'restart',
  terms_text: null,
  earn_product_ids: [],
  earn_category_ids: [],
};

const ids = (list: number[]) => [...new Set(list)].sort((a, b) => a - b);

/**
 * Deja en blanco lo que el modo o el premio elegido no usa: así un campo que quedó
 * escrito en la pantalla no cuenta como cambio de reglas ni se guarda sin sentido.
 */
export function cleanRules(rules: LoyaltyProgramRules): LoyaltyProgramRules {
  const by_product = rules.earn_mode === 'product';
  const free_product = rules.reward_type === 'product';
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
    earn_product_ids: by_product ? ids(rules.earn_product_ids) : [],
    earn_category_ids: by_product ? ids(rules.earn_category_ids) : [],
  };
}

/** Compara dos reglas ya limpias. */
export const sameRules = (a: LoyaltyProgramRules, b: LoyaltyProgramRules): boolean =>
  JSON.stringify(cleanRules(a)) === JSON.stringify(cleanRules(b));

export const sameReward = (a: LoyaltyProgramRules, b: LoyaltyProgramRules): boolean =>
  a.reward_type === b.reward_type &&
  a.reward_product_id === b.reward_product_id &&
  a.reward_variant_id === b.reward_variant_id;

export const sameEarnItems = (a: LoyaltyProgramRules, b: LoyaltyProgramRules): boolean =>
  a.earn_mode === b.earn_mode &&
  a.earn_product_ids.join() === b.earn_product_ids.join() &&
  a.earn_category_ids.join() === b.earn_category_ids.join();

/** Lo que nunca puede guardarse, ni en borrador. `null`: bien. */
export function invalidRule(rules: LoyaltyProgramRules): string | null {
  if (rules.welcome_stamps > rules.stamps_required - 2) {
    return 'El sello de regalo debe dejar al menos dos compras por hacer.';
  }
  if (rules.reward_type === 'percent' && (rules.reward_value ?? 0) > 100) {
    return 'El descuento no puede pasar de 100 %.';
  }
  return null;
}

/** Lo que falta para poder activar. `null`: completa. */
export function missingRule(rules: LoyaltyProgramRules): string | null {
  const invalid = invalidRule(rules);
  if (invalid) return invalid;
  if (rules.earn_mode === 'amount' && !rules.amount_per_stamp) {
    return 'Escribe cada cuánto dinero se suma un sello.';
  }
  if (rules.earn_mode === 'product' && !rules.earn_product_ids.length && !rules.earn_category_ids.length) {
    return 'Escoge los productos o categorías que suman sello.';
  }
  if (rules.reward_type === 'product') {
    return rules.reward_product_id ? null : 'Escoge el producto que se gana.';
  }
  return rules.reward_value ? null : 'Escribe el valor del premio.';
}

// ── Colores ──────────────────────────────────────────────────────────────────

export const MIN_CONTRAST = 4.5;
const HEX = /^#[0-9a-f]{6}$/i;

const luminance = (hex: string): number => {
  const [r, g, b] = [1, 3, 5].map((at) => {
    const channel = parseInt(hex.slice(at, at + 2), 16) / 255;
    return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};

export function contrast(a: string, b: string): number {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (light + 0.05) / (dark + 0.05);
}

/** `null`: la tarjeta se lee bien. */
export function unreadableDesign(design: LoyaltyDesign): string | null {
  if (contrast(design.fg_color, design.bg_color) < MIN_CONTRAST) {
    return 'El texto no se lee sobre ese fondo: escoge un color con más contraste.';
  }
  return contrast(design.accent_color, design.bg_color) < MIN_CONTRAST
    ? 'Los sellos no se distinguen sobre ese fondo: escoge un color con más contraste.'
    : null;
}

/** Los colores de la marca, con un texto que siempre se lee encima. */
export function exampleDesign(brand_color: string | null | undefined): LoyaltyDesign {
  const bg_color = brand_color && HEX.test(brand_color) ? brand_color.toUpperCase() : '#1F2937';
  const text = contrast('#FFFFFF', bg_color) >= MIN_CONTRAST ? '#FFFFFF' : '#000000';
  return { bg_color, fg_color: text, accent_color: text };
}

// ── Condiciones ──────────────────────────────────────────────────────────────

const day = (date: Date, timezone: string) =>
  localDateString(date, timezone).split('-').reverse().join('/');
const count = (value: number, one: string, many: string) => `${value} ${value === 1 ? one : many}`;

export function waiting(minutes: number): string {
  if (minutes % 1440 === 0) return count(minutes / 1440, 'día', 'días');
  return minutes % 60 === 0 ? count(minutes / 60, 'hora', 'horas') : count(minutes, 'minuto', 'minutos');
}

/** «Café · Grande». `null`: el premio no es un producto. */
export function rewardProductName(
  product: { name: string } | null | undefined,
  variant?: { name: string | null; sku: string | null } | null,
  max_length = Infinity,
): string | null {
  if (!product) return null;
  const option = variant?.name || variant?.sku;
  // Si no cabe se acorta el producto: la presentación es lo que se prometió.
  const suffix = option ? ` · ${option}`.slice(0, max_length / 2) : '';
  return product.name.slice(0, max_length - suffix.length) + suffix;
}

/** `currency`: la de la tienda que lo muestra. */
export function rewardLabel(
  rules: Pick<LoyaltyProgramRules, 'reward_type' | 'reward_value' | 'reward_max_discount'>,
  product_name: string | null,
  currency: string,
): string {
  const value = rules.reward_value ?? 0;
  const money = (amount: number) => formatMoney(amount, currency);
  switch (rules.reward_type) {
    case 'product':
      return `${product_name ?? 'Un producto'} gratis`;
    case 'percent':
      return `${value} % de descuento${rules.reward_max_discount ? `, hasta ${money(rules.reward_max_discount)}` : ''}`;
    case 'fixed':
      return `${money(value)} de descuento`;
    case 'store_credit':
      return `${money(value)} de saldo a favor`;
  }
}

/**
 * Las condiciones que ve el cliente. Llevan la fecha de inicio y, si la hay, la de fin
 * (Ley 1480 de 2011, art. 33).
 */
export function programConditions(
  rules: LoyaltyProgramRules,
  about: {
    reward_name: string | null;
    starts_at: Date | null;
    ends_at: Date | null;
    timezone: string;
    currency: string;
  },
): string[] {
  const money = (amount: number) => formatMoney(amount, about.currency);
  const minimum = rules.min_purchase > 0 ? ` de ${money(rules.min_purchase)} o más` : '';
  const at_most = `, hasta ${count(rules.max_stamps_per_sale, 'sello', 'sellos')} por compra`;
  const earn =
    rules.earn_mode === 'purchase'
      ? `Sumas 1 sello por cada compra pagada${minimum}.`
      : rules.earn_mode === 'amount'
        ? `Sumas 1 sello por cada ${money(rules.amount_per_stamp ?? 0)} en una compra pagada${minimum}${at_most}.`
        : `Sumas 1 sello por cada producto participante en una compra pagada${minimum}${at_most}.`;
  const lines = [
    earn,
    `Con ${rules.stamps_required} sellos ganas: ${rewardLabel(rules, about.reward_name, about.currency)}.`,
  ];
  if (rules.welcome_stamps > 0) {
    lines.push(`Empiezas con ${count(rules.welcome_stamps, 'sello', 'sellos')} de regalo, una sola vez.`);
  }
  if (rules.cooldown_minutes > 0) {
    lines.push(`Entre un sello y otro deben pasar ${waiting(rules.cooldown_minutes)}.`);
  }
  lines.push(
    rules.reward_type === 'store_credit'
      ? 'El saldo a favor no vence.'
      : `Tienes ${count(rules.claim_days, 'día', 'días')} para reclamar el premio después de ganarlo.`,
  );
  if (rules.inactivity_months) {
    lines.push(
      `Los sellos vencen si pasas ${count(rules.inactivity_months, 'mes', 'meses')} sin comprar.`,
    );
  }
  lines.push(
    rules.on_complete === 'stop'
      ? 'Al completar la tarjeta, el programa termina para ti.'
      : 'Al completar la tarjeta empiezas otra.',
    'Si devuelves una compra, se quitan los sellos que te dio.',
  );
  if (about.starts_at) lines.push(`Vigente desde el ${day(about.starts_at, about.timezone)}.`);
  if (about.ends_at) {
    lines.push(
      `Termina el ${day(about.ends_at, about.timezone)}. Los premios ganados valen hasta su fecha.`,
    );
  }
  if (rules.terms_text) lines.push(rules.terms_text);
  return lines;
}

// ── Costo ────────────────────────────────────────────────────────────────────

export interface RewardCostFacts {
  /** Lo que paga en promedio quien llega a la compra mínima. `null`: sin ventas todavía. */
  average_sale: number | null;
  /** Precio promedio de los productos que dan sello. */
  average_item: number | null;
  reward: { cost: number | null; price: number } | null;
}

export interface RewardEstimate {
  reward_cost: number;
  /** `price`: el producto no tiene costo y se usó su precio de venta. */
  cost_basis: 'cost' | 'price' | 'value';
  /** Lo que se vende antes de entregar un premio. */
  sales_per_reward: number | null;
  /** `minimum`: sin ventas de donde sacar el promedio, se usó la compra mínima. */
  sales_basis: 'history' | 'rules' | 'minimum' | null;
  percent: number | null;
}

/** Cuánto cuesta cada premio. `null` si todavía falta algo por llenar. */
export function estimateReward(
  rules: LoyaltyProgramRules,
  facts: RewardCostFacts,
): RewardEstimate | null {
  if (missingRule(rules)) return null;
  const minimum = rules.min_purchase > 0 ? rules.min_purchase : null;
  const sale = facts.average_sale ?? minimum;
  const paid_stamps = rules.stamps_required - rules.welcome_stamps;

  let per_stamp = sale;
  let sales_basis: RewardEstimate['sales_basis'] =
    sale == null ? null : facts.average_sale == null ? 'minimum' : 'history';
  if (rules.earn_mode === 'amount') {
    per_stamp = rules.amount_per_stamp;
    sales_basis = 'rules';
  } else if (rules.earn_mode === 'product') {
    per_stamp = facts.average_item;
    sales_basis = per_stamp == null ? null : 'rules';
  }

  let reward_cost: number;
  let cost_basis: RewardEstimate['cost_basis'] = 'value';
  if (rules.reward_type === 'product') {
    if (!facts.reward) return null;
    const { cost, price } = facts.reward;
    reward_cost = cost ?? price;
    cost_basis = cost == null ? 'price' : 'cost';
  } else if (rules.reward_type === 'percent') {
    if (sale == null) return null;
    const discount = (sale * (rules.reward_value ?? 0)) / 100;
    reward_cost = Math.min(discount, rules.reward_max_discount ?? discount);
  } else {
    reward_cost = rules.reward_value ?? 0;
  }

  const sales_per_reward = per_stamp ? Math.round(per_stamp * paid_stamps) : null;
  return {
    reward_cost: Math.round(reward_cost),
    cost_basis,
    sales_per_reward,
    sales_basis,
    percent: sales_per_reward ? Math.round((reward_cost / sales_per_reward) * 1000) / 10 : null,
  };
}

/**
 * Todo lo que una persona aprueba de su tarjeta, para saber si cambió antes de guardar.
 * Es un texto porque la base reordena las llaves de un objeto.
 */
export const loyaltyProgramState = (program: {
  id: number;
  status: string;
  version: number;
  ends_at: Date | null;
  design: LoyaltyDesign & { name: string; card_title: string | null; icon: string };
  rules: LoyaltyProgramRules;
}): string => {
  const { name, card_title, bg_color, fg_color, accent_color, icon } = program.design;
  return JSON.stringify([
    program.id,
    program.status,
    program.version,
    program.ends_at,
    [name, card_title, bg_color, fg_color, accent_color, icon],
    cleanRules(program.rules),
  ]);
};
