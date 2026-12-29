import type { BadgeVariant } from '../../../../../shared/components/badge/badge.component';
import {
  BAND_LABELS,
  CHANNEL_LABELS,
  METHOD_TYPE_LABELS,
  NOT_ARRIVED_LABEL,
  PaymentCenterItem,
  STATE_LABELS,
  UNCONNECTED_LABEL,
  VALIDATED_BY_ASSISTANT_LABEL,
  VALIDATION_LABELS,
  VALIDATION_VARIANTS,
  originLabel,
} from '../interfaces/payment-center.interface';

/** Color de token (sin hex) para los badges de la tabla compartida. */
export const VARIANT_COLOR: Record<BadgeVariant, string> = {
  success: 'var(--color-success)',
  warning: 'var(--color-warning)',
  error: 'var(--color-error)',
  info: 'var(--color-info)',
  primary: 'var(--color-primary)',
  neutral: 'var(--color-text-secondary)',
  service: 'var(--color-primary)',
};

export function stateLabel(state: string | null | undefined): string {
  return state ? (STATE_LABELS[state] ?? state) : '—';
}

export function stateVariant(state: string | null | undefined): BadgeVariant {
  switch (state) {
    case 'succeeded':
    case 'captured':
      return 'success';
    case 'pending':
    case 'authorized':
      return 'warning';
    case 'failed':
    case 'cancelled':
      return 'error';
    default:
      return 'neutral';
  }
}

export function methodLabel(item: Pick<PaymentCenterItem, 'method'>): string {
  const method = item.method;
  if (!method) return '—';
  return method.name || (method.type ? (METHOD_TYPE_LABELS[method.type] ?? method.type) : '—');
}

export function channelLabel(channel: string | null | undefined): string {
  return channel ? (CHANNEL_LABELS[channel] ?? channel) : '—';
}

export function bankAccountLabel(item: Pick<PaymentCenterItem, 'bank_account'>): string {
  const account = item.bank_account;
  if (!account) return '—';
  return account.last4 ? `${account.name} ···${account.last4}` : account.name;
}

export function validationLabel(
  item: Pick<PaymentCenterItem, 'validation_state' | 'validation_source' | 'collected' | 'bank_connected'>,
): string {
  if (item.validation_state === 'validated' && item.validation_source === 'assistant') return VALIDATED_BY_ASSISTANT_LABEL;
  if (item.validation_state === 'pending' && item.bank_connected === false) return UNCONNECTED_LABEL;
  if (item.validation_state === 'rejected') return item.collected ? NOT_ARRIVED_LABEL : 'Rechazado';
  return VALIDATION_LABELS[item.validation_state] ?? item.validation_state;
}

export function validationColor(item: Pick<PaymentCenterItem, 'validation_state'>): string {
  return VARIANT_COLOR[VALIDATION_VARIANTS[item.validation_state] ?? 'neutral'];
}

export { originLabel };

/** Assistant suggestion of a row: «Verificado · 92», or «Sin aviso». */
export function matchText(match: PaymentCenterItem['match']): string {
  if (!match) return 'Sin aviso';
  return `${BAND_LABELS[match.band]} · ${match.score}`;
}

/** List column «Asistente»: only pending rows have a suggestion; the rest show a dash. */
export function listMatchText(item: Pick<PaymentCenterItem, 'validation_state' | 'match'>): string {
  return item.validation_state === 'pending' ? matchText(item.match) : '—';
}
