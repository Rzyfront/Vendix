import { parseApiError } from '../../../../../core/utils/parse-api-error';
import type { ConfirmData } from '../../../../../shared/components/dialog/dialog.service';

/** Producto (o variante) con el control de inventario apagado. */
export interface InventoryControlOffItem {
  product_id: number;
  product_variant_id: number | null;
  name: string;
  /** `false`: servicio, combo, preparado… no lleva existencias propias. */
  can_enable: boolean;
  reason: string | null;
}

export type InventoryControlPrompt =
  | { blocked: string }
  | { confirm: ConfirmData; declined: string };

const MAX_NAMES = 10;

/** Productos apagados que reporta el backend; vacío si es otro error. */
export function readInventoryControlOff(
  error: unknown,
): InventoryControlOffItem[] {
  const parsed = parseApiError(error);
  if (parsed.errorCode !== 'INV_ADJ_CONTROL_OFF_001') return [];
  const items: unknown = parsed.details?.items;
  return Array.isArray(items) ? (items as InventoryControlOffItem[]) : [];
}

function joinNames(names: string[]): string {
  const more = names.length - MAX_NAMES;
  return (
    names.slice(0, MAX_NAMES).join(', ') + (more > 0 ? ` y ${more} más` : '')
  );
}

/** Qué se le dice a la persona: pedir permiso para encender, o qué quitar. */
export function buildInventoryControlPrompt(
  off: InventoryControlOffItem[],
): InventoryControlPrompt {
  const blocked = off.filter((item) => !item.can_enable);
  if (blocked.length) {
    const list = blocked
      .slice(0, MAX_NAMES)
      .map((item) => (item.reason ? `${item.name} ${item.reason}` : item.name))
      .join('. ');
    return {
      blocked: `No se aplicó ningún ajuste. ${list}. Quítalo de la lista para continuar.`,
    };
  }
  const names = joinNames(off.map((item) => item.name));
  const one = off.length === 1;
  return {
    confirm: {
      title: one
        ? 'Este producto no maneja inventario'
        : `${off.length} productos no manejan inventario`,
      message:
        `${names}. Para guardar ${one ? 'su cantidad' : 'sus cantidades'} hay que encender el control de inventario. ` +
        'Desde ahí cada venta descuenta existencias y, al agotarse, no se podrá vender, salvo que la tienda permita vender sin existencias.',
      confirmText: 'Encender y guardar',
      cancelText: 'Cancelar',
    },
    declined:
      'No se aplicó ningún ajuste: el control de inventario sigue apagado.',
  };
}

/** El mismo lote, encendiendo el control solo en los productos reportados. */
export function withInventoryControlEnabled<
  T extends {
    items: Array<{
      product_id: number;
      product_variant_id?: number | null;
      enable_inventory_control?: boolean;
    }>;
  },
>(dto: T, off: InventoryControlOffItem[]): T {
  const key = (productId: number, variantId?: number | null) =>
    `${productId}:${variantId ?? ''}`;
  const keys = new Set(
    off.map((item) => key(item.product_id, item.product_variant_id)),
  );
  return {
    ...dto,
    items: dto.items.map((item) =>
      keys.has(key(item.product_id, item.product_variant_id))
        ? { ...item, enable_inventory_control: true }
        : item,
    ),
  };
}
