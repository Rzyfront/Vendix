import { RequestContextService } from '@common/context/request-context.service';

/**
 * Qué productos pueden manejar existencias propias, y por qué los demás no.
 *
 * Solo decide si se puede ENCENDER el control de inventario: un producto que
 * ya lo tiene encendido se sigue ajustando como siempre, sea del tipo que sea.
 */

export interface StockControlProduct {
  state?: string | null;
  product_type?: string | null;
  is_combo?: boolean | null;
  is_batch_produced?: boolean | null;
  track_inventory?: boolean | null;
}

export type StockControlBlockReason =
  | 'archived'
  | 'service'
  | 'combo'
  | 'prepared';

export interface StockControlBlock {
  reason: StockControlBlockReason;
  message: string;
}

/** Selección mínima de `products` para evaluar estas reglas. */
export const STOCK_CONTROL_PRODUCT_SELECT = {
  id: true,
  name: true,
  state: true,
  product_type: true,
  is_combo: true,
  is_batch_produced: true,
  track_inventory: true,
} as const;

/** Permiso para encender el control: es editar la ficha del producto. */
export const ENABLE_STOCK_CONTROL_PERMISSION = 'store:products:update';

/** Lo que la persona debe saber antes de aprobar el encendido. */
export const STOCK_CONTROL_ON_EFFECT =
  'Con el control de inventario encendido, cada venta descuenta existencias y el producto se puede agotar.';

/** El override de la variante manda; sin él, hereda del producto. */
export function managesInventory(
  product: { track_inventory?: boolean | null },
  variant?: { track_inventory_override?: boolean | null } | null,
): boolean {
  return (
    (variant?.track_inventory_override ?? product.track_inventory) === true
  );
}

/** `null` cuando el producto puede manejar existencias propias. */
export function stockControlBlock(
  product: StockControlProduct,
): StockControlBlock | null {
  if (product.state === 'archived') {
    return {
      reason: 'archived',
      message: 'está eliminado: no se le cargan existencias',
    };
  }
  if (product.product_type === 'service') {
    return {
      reason: 'service',
      message: 'es un servicio: no lleva existencias',
    };
  }
  if (product.is_combo === true) {
    return {
      reason: 'combo',
      message:
        'es un combo: no lleva existencias propias, se descuentan los productos que lo componen',
    };
  }
  if (
    product.product_type === 'prepared' &&
    product.is_batch_produced !== true
  ) {
    return {
      reason: 'prepared',
      message:
        'es un preparado: su inventario son los insumos de la receta. Si en realidad se compra listo para vender, cámbiale primero el tipo a producto físico',
    };
  }
  return null;
}

/**
 * Misma regla que el resto de permisos del agente: las claves de permiso del
 * usuario o, si la sesión no las trae, sus roles.
 */
export function canEnableStockControl(): boolean {
  const context = RequestContextService.getContext();
  if (!context) return false;
  if (context.is_super_admin) return true;
  const held = context.permissions?.length
    ? context.permissions
    : (context.roles ?? []);
  return held.includes(ENABLE_STOCK_CONTROL_PERMISSION);
}
