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

/**
 * Cost of a send in USD (QUI-1482), always an estimate of Vendix: no provider
 * tells what it charged. Until it ends it is the confirmed one; once it ended,
 * only the part of what left, so a failed or cancelled send does not show
 * money that was not spent. Messages that may have been charged without being
 * delivered (bounced, or never confirmed by the provider) count too.
 */
export function sendCost(row: SendCostRow): number | null {
  const ended = ['sent', 'failed', 'cancelled'].includes(row.status);
  if (!ended || row.recipients_pending > 0) return row.estimated_cost;
  if (row.recipients_total === 0) return row.status === 'sent' ? row.estimated_cost : 0;
  if (row.estimated_cost === null) return row.charged_cost;
  const share = row.estimated_cost / row.recipients_total;
  const left = row.charged_cost ?? share * row.recipients_sent;
  return Number((left + share * row.recipients_maybe_charged).toFixed(4));
}
