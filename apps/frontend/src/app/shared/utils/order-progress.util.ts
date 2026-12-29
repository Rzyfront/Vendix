import { Signal, computed, linkedSignal } from '@angular/core';

/**
 * QUI-1486 — avance del pedido que ve el cliente. Lo calcula el servidor
 * (`customer-order-progress.util.ts`); aquí solo se lee y se pinta.
 */
export type OrderProgressStage =
  | 'confirmed'
  | 'preparing'
  | 'ready'
  | 'on_the_way'
  | 'completed'
  | 'cancelled';

export interface OrderProgress {
  /** Restaurante con algo que cocinar: único caso en que se nombra la cocina. */
  kitchen: boolean;
  fulfillment: 'delivery' | 'pickup';
  stage: OrderProgressStage;
}

const STAGES: readonly OrderProgressStage[] = [
  'confirmed',
  'preparing',
  'ready',
  'on_the_way',
  'completed',
  'cancelled',
];

/** Orden del recorrido; `cancelled` queda fuera a propósito. */
export function orderStageRank(stage: OrderProgressStage): number {
  return STAGES.indexOf(stage);
}

/** Lee el avance que llega por la red; `null` si no trae la forma esperada. */
export function parseOrderProgress(raw: unknown): OrderProgress | null {
  const value = raw as Partial<OrderProgress> | null | undefined;
  if (!value || !STAGES.includes(value.stage as OrderProgressStage)) return null;
  return {
    kitchen: value.kitchen === true,
    fulfillment: value.fulfillment === 'delivery' ? 'delivery' : 'pickup',
    stage: value.stage as OrderProgressStage,
  };
}

/** Avance mínimo según el estado, para una respuesta que aún no lo trae. */
export function orderProgressFromState(
  state: string,
  delivery: boolean,
): OrderProgress {
  const stages: Record<string, OrderProgressStage> = {
    processing: 'preparing',
    pending_delivery: 'preparing',
    shipped: delivery ? 'on_the_way' : 'ready',
    delivered: 'completed',
    finished: 'completed',
    cancelled: 'cancelled',
    refunded: 'cancelled',
  };
  return {
    kitchen: false,
    fulfillment: delivery ? 'delivery' : 'pickup',
    stage: stages[state] ?? 'confirmed',
  };
}

/**
 * Lo que ya vio el cliente no retrocede (p. ej. cocina deshace un «Listo»),
 * salvo cancelación o devolución.
 */
export function keepOrderProgress(
  previous: OrderProgress | null | undefined,
  next: OrderProgress | null,
): OrderProgress | null {
  if (!next || !previous) return next;
  if (previous.stage === 'cancelled' || next.stage === 'cancelled') return next;
  return orderStageRank(previous.stage) > orderStageRank(next.stage)
    ? { ...next, stage: previous.stage }
    : next;
}

/** Avance que se muestra mientras la página siga abierta en la misma orden. */
export function shownOrderProgress(
  source: () => { order: string | number; next: OrderProgress } | null,
): Signal<OrderProgress | null> {
  const shown = linkedSignal<
    { order: string | number; next: OrderProgress } | null,
    { order: string | number; value: OrderProgress | null } | null
  >({
    source,
    computation: (current, previous) => {
      if (!current) return null;
      const before =
        previous?.value?.order === current.order ? previous.value.value : null;
      return { order: current.order, value: keepOrderProgress(before, current.next) };
    },
  });
  return computed(() => shown()?.value ?? null);
}
