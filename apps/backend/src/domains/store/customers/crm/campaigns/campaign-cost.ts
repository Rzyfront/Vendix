/** What the cost of a send is read from. */
export interface SendCostRow {
  status: string;
  estimated_cost: number | null;
  charged_cost: number | null;
  recipients_total: number;
  recipients_sent: number;
  recipients_pending: number;
  recipients_maybe_charged: number;
}

/** What the send cost when it left, and for how many: the segment may have changed since the confirmation. */
export interface DispatchedCost {
  cost: number;
  recipients: number;
}

interface DispatchReader {
  audit_logs: {
    findMany: (args: {
      where: { store_id: number; resource: string; resource_id: { in: number[] } };
      orderBy: { id: 'desc' };
      select: { resource_id: true; metadata: true };
    }) => Promise<Array<{ resource_id: number | null; metadata: unknown }>>;
  };
}

/** Cost of each send when it left, from its audit trail; without it, only the confirmed one is known. */
export async function dispatchedCosts(
  prisma: DispatchReader,
  storeId: number,
  campaignIds: number[],
): Promise<Map<number, DispatchedCost>> {
  const costs = new Map<number, DispatchedCost>();
  if (!campaignIds.length) return costs;
  const logs = await prisma.audit_logs.findMany({
    where: { store_id: storeId, resource: 'crm_campaigns', resource_id: { in: campaignIds } },
    orderBy: { id: 'desc' },
    select: { resource_id: true, metadata: true },
  });
  for (const { resource_id, metadata } of logs) {
    const row = (metadata ?? {}) as {
      reason?: unknown;
      estimated_cost?: unknown;
      estimated_recipients?: unknown;
      recipients?: unknown;
    };
    if (!resource_id || row.reason !== 'crm_campaign_dispatched' || costs.has(resource_id)) continue;
    const cost = row.estimated_cost;
    // Sends before QUI-1482 only kept how many went out.
    const recipients = row.estimated_recipients ?? row.recipients;
    if (typeof cost !== 'number' || typeof recipients !== 'number' || recipients <= 0) continue;
    costs.set(resource_id, { cost, recipients });
  }
  return costs;
}

/**
 * Cost of a send in USD (QUI-1482), always an estimate of Vendix: no provider
 * tells what it charged. Until it ends it is the confirmed one; once it ended,
 * only the part of what left, so a failed or cancelled send does not show
 * money that was not spent. Messages that may have been charged without being
 * delivered (bounced, or never confirmed by the provider) count too. Each
 * message is worth what it cost when it left (`dispatched`), if that is known.
 */
export function sendCost(row: SendCostRow, dispatched?: DispatchedCost): number | null {
  const ended = ['sent', 'failed', 'cancelled'].includes(row.status);
  if (!ended || row.recipients_pending > 0) return row.estimated_cost;
  // Also the ones closed as «sent» before QUI-1482 with nobody left to send to.
  if (row.recipients_total === 0) return 0;
  if (row.estimated_cost === null) return row.charged_cost;
  const share = dispatched
    ? dispatched.cost / dispatched.recipients
    : row.estimated_cost / row.recipients_total;
  const left = row.charged_cost ?? share * row.recipients_sent;
  return Number((left + share * row.recipients_maybe_charged).toFixed(4));
}
