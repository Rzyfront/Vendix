import type { TemplateTokenResolver } from '../../../template-flows/template-token-resolver.service';

/**
 * QUI-1132 / QUI-1199 · Tokens a campaign message is rendered with: the store
 * data, the send date and the campaign coupon (`{store.phone}`,
 * `{promotion.code}`), once per campaign.
 */
export async function campaignStoreTokens(
  resolver: TemplateTokenResolver,
  storeId: number,
  couponId?: number | null,
): Promise<Record<string, string>> {
  const data = await resolver.resolve(storeId, couponId ? { coupon_id: couponId } : {});
  const flat: Record<string, string> = {};
  for (const group of ['store', 'promotion', 'extra'] as const) {
    const values = (data[group] ?? {}) as Record<string, unknown>;
    for (const [key, value] of Object.entries(values)) {
      if (typeof value === 'string' && value) flat[`${group}.${key}`] = value;
    }
  }
  return flat;
}

/**
 * QUI-1199 · E-W2 · `customer.*` of each recipient (document, balance, email)
 * and the campaign segment. With several segments the recipient's own segment
 * is unknown, so `customer.segment` keeps its fallback instead of naming the
 * first one to all.
 */
export async function campaignCustomerTokens(
  resolver: TemplateTokenResolver,
  storeId: number,
  customerIds: number[],
  segmentIds: number[],
  segmentName: (segmentId: number) => Promise<string | null>,
): Promise<Map<number, Record<string, string>>> {
  const tokens = await resolver.customerTokens(storeId, customerIds);
  const unique = [...new Set(segmentIds)];
  const name = unique.length === 1 ? await segmentName(unique[0]) : null;
  if (name) {
    for (const id of customerIds) {
      tokens.set(id, { ...(tokens.get(id) ?? {}), 'customer.segment': name });
    }
  }
  return tokens;
}

/**
 * Store and customer tokens merged per recipient, exactly as a WhatsApp
 * campaign sends them. Used by the dispatcher and by the sample the owner
 * confirms, so both show the same message.
 */
export async function campaignRecipientTokens(
  resolver: TemplateTokenResolver,
  storeId: number,
  options: {
    couponId?: number | null;
    segmentIds: number[];
    customerIds: number[];
    segmentName: (segmentId: number) => Promise<string | null>;
  },
): Promise<Map<number, Record<string, string>>> {
  const [store, customers] = await Promise.all([
    campaignStoreTokens(resolver, storeId, options.couponId).catch(() => ({}) as Record<string, string>),
    campaignCustomerTokens(resolver, storeId, options.customerIds, options.segmentIds, options.segmentName).catch(
      () => new Map<number, Record<string, string>>(),
    ),
  ]);
  const merged = new Map<number, Record<string, string>>();
  for (const id of options.customerIds) merged.set(id, { ...store, ...(customers.get(id) ?? {}) });
  return merged;
}
