import { payment_processing_mode_enum } from '@prisma/client';

/**
 * Processing modes a payment page (payment request) may offer: no
 * cash-on-delivery, because nobody is there to collect it.
 */
export const ONLINE_PAGE_PROCESSING_MODES: payment_processing_mode_enum[] = [
  payment_processing_mode_enum.DIRECT,
  payment_processing_mode_enum.ONLINE,
];

export interface PaymentMethodsFilterOptions {
  allowedModes: payment_processing_mode_enum[];
  /** `cash` is only exposed for pickup (QUI-850). */
  isPickup: boolean;
  /** `wallet` needs a logged-in customer (QUI-467). */
  isAuthenticated: boolean;
}

/**
 * `where` of the store payment methods a buyer may see. Shared by checkout and
 * by the public payment page so both apply the same exposure rules.
 * The `store_id` filter is added by the scoped prisma service.
 */
export function buildPaymentMethodsWhere(options: PaymentMethodsFilterOptions) {
  return {
    state: 'enabled' as const,
    AND: [
      { system_payment_method: { processing_mode: { in: options.allowedModes } } },
      ...(options.isPickup
        ? []
        : [{ system_payment_method: { type: { not: 'cash' } } }]),
      ...(options.isAuthenticated
        ? []
        : [{ system_payment_method: { NOT: { type: 'wallet' } } }]),
    ],
  };
}

/**
 * Returns a whitelisted subset of `custom_config` to expose publicly for
 * `bank_transfer` and `voucher` methods, or `null` when there is nothing to
 * expose (never an empty object).
 *
 *  - bank_transfer: bank_name, account_holder, account_number, account_type, instructions
 *  - voucher:       voucher_instructions, redemption_phone, notes
 */
export function buildPaymentInstructions(
  type: string,
  customConfig: unknown,
): Record<string, unknown> | null {
  if (type !== 'bank_transfer' && type !== 'voucher') return null;
  if (!customConfig || typeof customConfig !== 'object') return null;

  const config = customConfig as Record<string, unknown>;
  const whitelist: string[] =
    type === 'bank_transfer'
      ? [
          'bank_name',
          'account_holder',
          'account_number',
          'account_type',
          'instructions',
        ]
      : ['voucher_instructions', 'redemption_phone', 'notes'];

  const exposed: Record<string, unknown> = {};
  for (const key of whitelist) {
    if (Object.prototype.hasOwnProperty.call(config, key)) {
      const value = config[key];
      if (value !== null && value !== undefined && value !== '') {
        exposed[key] = value;
      }
    }
  }

  return Object.keys(exposed).length > 0 ? exposed : null;
}

interface StorePaymentMethodRow {
  id: number;
  display_name: string | null;
  min_amount: unknown;
  max_amount: unknown;
  custom_config: unknown;
  system_payment_method: {
    display_name: string;
    type: string;
    provider: string | null;
    processing_mode: string;
    logo_url: string | null;
  };
}

/** Public shape of a store payment method (with bank/voucher instructions). */
export function toPublicPaymentMethod(m: StorePaymentMethodRow) {
  const base: Record<string, unknown> = {
    id: m.id,
    name: m.display_name || m.system_payment_method.display_name,
    type: m.system_payment_method.type,
    provider: m.system_payment_method.provider,
    processing_mode: m.system_payment_method.processing_mode,
    logo_url: m.system_payment_method.logo_url,
    min_amount: m.min_amount,
    max_amount: m.max_amount,
  };
  const instructions = buildPaymentInstructions(
    m.system_payment_method.type,
    m.custom_config,
  );
  if (instructions) base.payment_instructions = instructions;
  return base;
}

/** How the payment page renders a method: pay with Wompi or Addi, send a transfer receipt, or read instructions. */
export type PublicMethodKind = 'wompi' | 'addi' | 'transfer' | 'info';

/** A method the payment page shows, ready to render. */
export interface OnlinePageMethod {
  /** Only transfers carry the id back (to say which account was paid). */
  id?: number;
  kind: PublicMethodKind;
  name: unknown;
  logo_url: unknown;
  payment_instructions?: Record<string, unknown>;
}

/** The slice of a prisma client the payment page method listing needs. */
export interface StorePaymentMethodsReader {
  store_payment_methods: { findMany(args: any): Promise<unknown[]> };
}

/**
 * Methods of the store's payment page (payment requests) for `amount`: online
 * ones only (no cash, wallet or cash-on-delivery), within each method's
 * min/max. Shared by the page and by flows that send the buyer to it (the
 * hotel booking engine), so both offer exactly the same methods.
 */
export async function listOnlinePageMethods(
  prisma: StorePaymentMethodsReader,
  amount: number,
): Promise<OnlinePageMethod[]> {
  const rows = (await prisma.store_payment_methods.findMany({
    where: buildPaymentMethodsWhere({
      allowedModes: ONLINE_PAGE_PROCESSING_MODES,
      isPickup: false,
      isAuthenticated: false,
    }),
    include: { system_payment_method: true },
    orderBy: { display_order: 'asc' },
  })) as Array<StorePaymentMethodRow>;
  const methods: OnlinePageMethod[] = [];
  for (const row of rows) {
    if (row.min_amount != null && amount < Number(row.min_amount)) continue;
    if (row.max_amount != null && amount > Number(row.max_amount)) continue;
    const m = toPublicPaymentMethod(row);
    const type = m.type as string;
    const instructions = m.payment_instructions as Record<string, unknown> | undefined;
    const kind: PublicMethodKind | null =
      type === 'wompi' || type === 'addi' ? type : type === 'bank_transfer' ? 'transfer' : instructions ? 'info' : null;
    if (!kind) continue;
    methods.push({
      ...(kind === 'transfer' ? { id: m.id as number } : {}),
      kind,
      name: m.name,
      logo_url: m.logo_url,
      ...(instructions ? { payment_instructions: instructions } : {}),
    });
  }
  return methods;
}

/**
 * True when the payment page can actually collect `amount`: it offers Wompi, Addi
 * or a bank transfer (an instructions-only method has nothing to submit, so
 * the payment could never be settled from the page).
 */
export function canCollectOnPage(methods: OnlinePageMethod[]): boolean {
  return methods.some((m) => m.kind !== 'info');
}

/** Same, but only Addi can: it has to be asked whether it takes the amount. */
export function onlyAddiCollects(methods: OnlinePageMethod[]): boolean {
  return canCollectOnPage(methods) && !methods.some((m) => m.kind === 'wompi' || m.kind === 'transfer');
}
