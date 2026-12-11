/**
 * C3 — accounts the setup wizard proposes per type of business, on top of the
 * system defaults (`default-account-mappings.data.ts`). Only the concepts
 * whose correct PUC auxiliary depends on the activity change: operating
 * revenue (PUC 41xx by economic activity) and cost of sales (61xx). Every
 * code is an auxiliary of the standard PUC (`colombia-puc.data.ts`); the
 * wizard shows the proposal, lets the merchant review and change it, and
 * the save path rejects grouping accounts.
 *
 * Retail keeps the system defaults (413505 / 613505). Manufacturing goes to
 * the generic auxiliary of 4120 / 6120 (412095 / 612095), not to a product
 * line such as 412005 Alimentos the merchant did not choose.
 */
import { DEFAULT_ACCOUNT_MAPPINGS } from './default-account-mappings.data';

export type PresetIndustry =
  | 'retail'
  | 'restaurant'
  | 'manufacturing'
  | 'service'
  | 'gym'
  | 'construction'
  | 'hospitality'
  | 'administration';

/** Operating revenue of a sale (invoice, POS without invoice, credit…). */
export const SALES_REVENUE_KEYS = [
  'invoice.validated.revenue',
  'payment.received.revenue',
  'credit_sale.created.revenue',
  'refund.completed.revenue',
  'layaway.completed.revenue',
  'wallet.debit.revenue',
] as const;

/** Cost of what was sold (order, kitchen, delivered dispatch notes). */
export const COST_OF_SALES_KEYS = [
  'order.completed.cogs',
  'kitchen.fired.cogs',
  'order_item.prepared_disposition.cogs',
  'dispatch_note.delivered.cogs',
  'dispatch_note.return.cogs',
] as const;

interface IndustryPreset {
  label: string;
  revenue: string;
  cost_of_sales: string;
}

export const INDUSTRY_ACCOUNT_PRESETS: Record<PresetIndustry, IndustryPreset> = {
  retail: { label: 'Comercio', revenue: '413505', cost_of_sales: '613505' },
  manufacturing: { label: 'Manufactura', revenue: '412095', cost_of_sales: '612095' },
  restaurant: { label: 'Restaurante', revenue: '414010', cost_of_sales: '614010' },
  hospitality: { label: 'Hotelería', revenue: '414005', cost_of_sales: '614005' },
  service: { label: 'Servicios', revenue: '417005', cost_of_sales: '617005' },
  gym: { label: 'Servicios (gimnasio)', revenue: '417005', cost_of_sales: '617005' },
  administration: { label: 'Servicios (administración)', revenue: '417005', cost_of_sales: '617005' },
  construction: { label: 'Construcción', revenue: '413005', cost_of_sales: '613005' },
};

/**
 * A store can declare several industries. The proposal follows the first
 * one that changes the accounts, so a «retail + restaurant» store gets the
 * restaurant accounts (its revenue is mostly restaurant service); a pure
 * retail store keeps the defaults.
 */
export function pickPresetIndustry(
  industries: ReadonlyArray<string> | null | undefined,
): PresetIndustry {
  const known = (industries ?? []).filter(
    (i): i is PresetIndustry => i in INDUSTRY_ACCOUNT_PRESETS,
  );
  const specific = known.find(
    (i) => INDUSTRY_ACCOUNT_PRESETS[i].revenue !== INDUSTRY_ACCOUNT_PRESETS.retail.revenue,
  );
  return specific ?? known[0] ?? 'retail';
}

/** mapping_key → proposed auxiliary code for the industry (every key). */
export function industryMappingProposal(
  industry: PresetIndustry,
): Record<string, string> {
  const preset = INDUSTRY_ACCOUNT_PRESETS[industry];
  const proposal: Record<string, string> = {};
  for (const [key, def] of Object.entries(DEFAULT_ACCOUNT_MAPPINGS)) {
    proposal[key] = def.code;
  }
  for (const key of SALES_REVENUE_KEYS) proposal[key] = preset.revenue;
  for (const key of COST_OF_SALES_KEYS) proposal[key] = preset.cost_of_sales;
  return proposal;
}
