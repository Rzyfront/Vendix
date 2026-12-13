/** Payment of a consumable deposit registered on an order (`SVC-<session>-ADVANCE-n` / `RSV-<booking>-ADVANCE-n`). */
export function isDepositAdvancePayment(transaction_id: string | null | undefined): boolean {
  return !!transaction_id && /^(SVC|RSV)-\d+-ADVANCE-\d+$/.test(transaction_id);
}
