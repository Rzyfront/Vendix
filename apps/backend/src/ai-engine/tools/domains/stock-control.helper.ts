import type {
  InventoryAdjustmentsService,
  StockControlState,
} from '../../../domains/store/inventory/adjustments/inventory-adjustments.service';

/**
 * Lo que una escritura que mueve existencias (compra, traslado, producción,
 * devolución) debe saber y decir de los productos que tienen apagado el control
 * de inventario: con él apagado no se mueve ni una unidad.
 *
 * Solo informa, nunca enciende: esas operaciones no dicen cuánto hay en total y
 * corren en su propia transacción. Si fallaran después de encender, el producto
 * quedaría agotado. Encender es de `adjust_stock`, con la cantidad real.
 */

export type StockControlReader = Pick<
  InventoryAdjustmentsService,
  'loadStockControlForAgent'
>;

export interface StockControlPlan {
  /** Tienen el control apagado: sus existencias no van a cambiar. */
  off: StockControlState[];
}

export async function planStockControl(
  service: StockControlReader | undefined,
  lines: ReadonlyArray<{
    product_id: unknown;
    product_variant_id?: unknown;
  }>,
): Promise<StockControlPlan> {
  const targets = lines
    .map((line) => ({
      product_id: Number(line.product_id),
      product_variant_id: line.product_variant_id
        ? Number(line.product_variant_id)
        : null,
    }))
    .filter((line) => Number.isInteger(line.product_id) && line.product_id > 0);
  if (!service || !targets.length) return { off: [] };
  const states = await service.loadStockControlForAgent(targets);
  return { off: states.filter((state) => !state.manages_inventory) };
}

function names(states: readonly StockControlState[]): string {
  const shown = states
    .slice(0, 10)
    .map((state) => state.name)
    .join(', ');
  return states.length > 10 ? `${shown} y ${states.length - 10} más` : shown;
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
