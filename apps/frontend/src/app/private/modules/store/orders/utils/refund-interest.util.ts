type Money = number | string | null | undefined;

/** QUI-1398 — lo que se decidió con los intereses, en la fila del reembolso o en su evento. */
export interface DecidedRefundInterest {
  interest_refund?: Money;
  interest_forgiven?: Money;
  interest_kept_owed?: Money;
  interest_kept_paid?: Money;
}

/** «Intereses: $30.000 quitados, $20.000 devueltos». `null`: no había nada que decidir. */
export function refundInterestText(
  row: DecidedRefundInterest,
  format: (value: number) => string,
): string | null {
  const parts = (
    [
      [row.interest_forgiven, 'quitados'],
      [row.interest_kept_owed, 'los sigue debiendo'],
      [row.interest_refund, 'devueltos'],
      [row.interest_kept_paid, 'los conserva la tienda'],
    ] as const
  ).flatMap(([value, text]) => (Number(value) > 0 ? [`${format(Number(value))} ${text}`] : []));
  return parts.length > 0 ? `Intereses: ${parts.join(', ')}` : null;
}

/** El mismo texto desde el `payload.interest` de un evento `refund_created`. */
export function refundEventInterestText(
  payload: Record<string, unknown> | null | undefined,
  format: (value: number) => string,
): string | null {
  const interest = payload?.['interest'] as Record<string, Money> | undefined;
  if (!interest) return null;
  return refundInterestText(
    {
      interest_refund: interest['refunded'],
      interest_forgiven: interest['forgiven'],
      interest_kept_owed: interest['kept_owed'],
      interest_kept_paid: interest['kept_paid'],
    },
    format,
  );
}
