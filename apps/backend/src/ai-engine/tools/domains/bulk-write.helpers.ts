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

/**
 * Todos los apartados, juntando los que comparten razón: con 100 elementos,
 * repetir la misma frase los volvería ilegibles.
 */
export function describeAside(aside: readonly SetAside[]): string {
  const byReason = new Map<string, string[]>();
  for (const row of aside) {
    byReason.set(row.reason, [...(byReason.get(row.reason) ?? []), row.label]);
  }
  return [...byReason]
    .map(([reason, labels]) => `${labels.join(', ')}: ${reason}`)
    .join('. ');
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
