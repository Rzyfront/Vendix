import type {
  InventoryAdjustmentsService,
  StockControlState,
} from '../../../domains/store/inventory/adjustments/inventory-adjustments.service';
import { STOCK_CONTROL_ON_EFFECT } from '../../../domains/store/inventory/adjustments/stock-control.policy';
import { ToolPreview } from '../interfaces/tool.interface';

/**
 * Lo que una escritura que mueve existencias (compra, traslado) debe saber y
 * decir de los productos que tienen apagado el control de inventario: con él
 * apagado no se mueve ni una unidad.
 */

export type StockControlReader = Pick<
  InventoryAdjustmentsService,
  'loadStockControlForAgent' | 'enableInventoryControl'
>;

export interface StockControlPlan {
  /** Se encienden en la misma aprobación. */
  enable: StockControlState[];
  /** Siguen apagados: sus existencias no van a cambiar. */
  off: StockControlState[];
}

const EMPTY: StockControlPlan = { enable: [], off: [] };

export async function planStockControl(
  service: StockControlReader | undefined,
  lines: ReadonlyArray<{
    product_id: unknown;
    product_variant_id?: unknown;
  }>,
  wantsEnable = true,
): Promise<StockControlPlan> {
  const targets = lines
    .map((line) => ({
      product_id: Number(line.product_id),
      product_variant_id: line.product_variant_id
        ? Number(line.product_variant_id)
        : null,
    }))
    .filter((line) => Number.isInteger(line.product_id) && line.product_id > 0);
  if (!service || !targets.length) return EMPTY;
  const states = await service.loadStockControlForAgent(targets);
  const untracked = states.filter((state) => !state.manages_inventory);
  return {
    enable: wantsEnable ? untracked.filter((state) => state.can_enable) : [],
    off: wantsEnable
      ? untracked.filter((state) => !state.can_enable)
      : untracked,
  };
}

export async function applyStockControl(
  service: StockControlReader | undefined,
  plan: StockControlPlan,
): Promise<void> {
  if (!service) return;
  for (const state of plan.enable) {
    await service.enableInventoryControl(state);
  }
}

function names(states: readonly StockControlState[]): string {
  const shown = states
    .slice(0, 10)
    .map((state) => state.name)
    .join(', ');
  return states.length > 10 ? `${shown} y ${states.length - 10} más` : shown;
}

export function stockControlChanges(
  plan: StockControlPlan,
): ToolPreview['changes'] {
  if (!plan.enable.length) return [];
  return [
    {
      field: 'track_inventory',
      label: 'Control de inventario',
      from: 'Apagado',
      to: `Encendido en ${names(plan.enable)}`,
    },
  ];
}

/** Frase para la tarjeta de aprobación; vacía cuando todo maneja inventario. */
export function stockControlMessage(plan: StockControlPlan): string {
  return [
    plan.enable.length
      ? `${names(plan.enable)} no ${plan.enable.length === 1 ? 'maneja' : 'manejan'} inventario: al aprobar también se enciende el control. ${STOCK_CONTROL_ON_EFFECT} Las cantidades que ya tenían guardadas vuelven a contar.`
      : '',
    plan.off.length ? describeOff(plan.off) : '',
  ]
    .filter(Boolean)
    .join(' ');
}

export function describeOff(off: readonly StockControlState[]): string {
  const detail = off
    .slice(0, 10)
    .map((state) =>
      state.reason ? `${state.name} (${state.reason})` : state.name,
    )
    .join('; ');
  const more = off.length > 10 ? ` y ${off.length - 10} más` : '';
  return `No manejan inventario y sus existencias NO cambian: ${detail}${more}.`;
}

/** Cómo lograr que cuenten; vacía si a ninguno se le puede encender. */
export function offNextStep(off: readonly StockControlState[]): string {
  const possible = off.filter((state) => state.can_enable);
  return possible.length
    ? `Para que ${names(possible)} ${possible.length === 1 ? 'cuente' : 'cuenten'}, se carga su cantidad real con adjust_stock: esa misma aprobación enciende el control.`
    : '';
}

/** Si una línea es de un producto (o variante) que sigue apagado. */
export function isOff(
  plan: StockControlPlan,
  line: { product_id: unknown; product_variant_id?: unknown },
): boolean {
  return plan.off.some(
    (state) =>
      state.product_id === Number(line.product_id) &&
      (state.product_variant_id ?? null) ===
        (line.product_variant_id ? Number(line.product_variant_id) : null),
  );
}

/** Campos explícitos para el resultado de la herramienta. */
export function stockControlResult(plan: StockControlPlan) {
  return {
    manages_inventory: plan.off.length === 0,
    ...(plan.enable.length && {
      control_encendido: plan.enable.map((state) => state.name),
    }),
    ...(plan.off.length && {
      sin_control_de_inventario: plan.off.map((state) => ({
        product_id: state.product_id,
        product_variant_id: state.product_variant_id,
        nombre: state.name,
        motivo: state.reason,
      })),
      aviso: describeOff(plan.off),
    }),
  };
}
