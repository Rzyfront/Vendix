import type { OrderForcedTransition } from '../../interfaces/order.interface';

/**
 * QUI-578 — text of the "Estado forzado" indicator on the order detail.
 * Only transitions that skipped the state machine (`forced === true`) are
 * flagged; legal moves through the manual lane are ordinary history.
 * Returns null when there is nothing to show.
 */
export function forcedTransitionTooltip(
  trace: OrderForcedTransition | null | undefined,
  stateLabel: (state: string) => string,
  formatDate: (iso: string) => string,
): string | null {
  if (!trace?.forced) return null;
  const who = trace.user_name || (trace.user_id != null ? `usuario #${trace.user_id}` : 'el sistema');
  const parts = [
    `Cambio manual de «${stateLabel(trace.from)}» a «${stateLabel(trace.to)}» fuera del flujo normal`,
    `Por: ${who}`,
  ];
  if (trace.at) parts.push(`Fecha: ${formatDate(trace.at)}`);
  if (trace.reason) parts.push(`Motivo: ${trace.reason}`);
  return parts.join(' · ');
}
