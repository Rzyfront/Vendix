import { HttpException } from '@nestjs/common';
import { APPROVED_STATE_ARG, ToolPreview } from '../interfaces/tool.interface';

/**
 * Lo común de las herramientas que cambian una lista entera con UNA aprobación
 * (`set_prices`, `create_purchase_orders`, `create_recipes`): lo dudoso se
 * aparta con su razón antes de aprobar y no frena a los demás.
 */

/** Hasta cuántos productos caben en una aprobación. */
export const MAX_BULK_ITEMS = 100;

/** Elemento que no entra, con la razón que se le muestra a la persona. */
export interface SetAside {
  label: string;
  reason: string;
}

export function toolError(message: string, nextStep?: string): string {
  return JSON.stringify({
    error: message,
    ...(nextStep && { next_step: nextStep }),
  });
}

/**
 * Rechazo en el que se SABE que no se guardó nada. El código es lo que lo
 * distingue: sin él, una escritura fallida se cuenta como «no pude confirmar
 * si se aplicó» y frena el resto de la conversación.
 */
export function notApplied(message: string, nextStep?: string): string {
  return JSON.stringify({
    error: message,
    error_code: 'NOT_APPLIED',
    ...(nextStep && { next_step: nextStep }),
  });
}

/** ¿El servicio rechazó el dato (4xx)? Una caída a mitad de camino no lo es. */
export function isRefusal(error: unknown): boolean {
  return error instanceof HttpException && error.getStatus() < 500;
}

export function toNumberOrNull(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export const plural = (count: number, one: string, many: string): string =>
  `${count} ${count === 1 ? one : many}`;

const quantityFormat = new Intl.NumberFormat('es-CO', {
  maximumFractionDigits: 4,
});
export const quantityText = (value: number): string =>
  quantityFormat.format(value);

const pesosFormat = new Intl.NumberFormat('es-CO', {
  maximumFractionDigits: 2,
});
export const pesos = (value: number): string => `$${pesosFormat.format(value)}`;

/** Cuántos nombres se escriben por razón, y cuántas razones distintas. */
const MAX_LABELS = 20;
const MAX_REASONS = 20;

/** Los primeros nombres y cuántos faltan. */
export const listLabels = (labels: readonly string[]): string =>
  labels.length > MAX_LABELS
    ? `${labels.slice(0, MAX_LABELS).join(', ')} y ${labels.length - MAX_LABELS} más`
    : labels.join(', ');

/**
 * Los apartados, juntando los que comparten razón y con tope de texto: lo que
 * está por agotarse puede traer miles sin proveedor.
 */
export function describeAside(aside: readonly SetAside[]): string {
  const byReason = new Map<string, string[]>();
  for (const row of aside) {
    byReason.set(row.reason, [...(byReason.get(row.reason) ?? []), row.label]);
  }
  const reasons = [...byReason];
  const left = reasons
    .slice(MAX_REASONS)
    .reduce((sum, [, labels]) => sum + labels.length, 0);
  return [
    ...reasons
      .slice(0, MAX_REASONS)
      .map(([reason, labels]) => `${listLabels(labels)}: ${reason}`),
    ...(left ? [`Y ${left} más por otras razones`] : []),
  ].join('. ');
}

export const asideNote = (aside: readonly SetAside[]): string | null =>
  aside.length
    ? `No se incluyen (${aside.length}): ${describeAside(aside)}.`
    : null;

export function bulkPreviewError(
  target: string,
  domain: string,
  message: string,
): ToolPreview {
  return { status: 'error', target, changes: [], message, domain };
}

/** Lo que mostró la tarjeta, firmado por el registro; `null` si no hubo. */
export function approvedState<T>(args: Record<string, any>): T | null {
  return (args?.[APPROVED_STATE_ARG] as T | undefined) ?? null;
}

export const INTERRUPTED =
  'no se alcanzó a aplicar porque se interrumpió la operación';
