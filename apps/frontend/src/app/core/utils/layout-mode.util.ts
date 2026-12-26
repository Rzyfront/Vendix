import type { LayoutMode } from '../models/store-settings.interface';

/**
 * QUI-1224 — vista con la que abre el punto de venta. Solo `'table'` cambia la
 * pantalla: ausente, `null` o un valor desconocido deja la vista gráfica.
 */
export function resolvePosLayout(
  pos: { layout_mode?: LayoutMode | null } | null | undefined,
): LayoutMode {
  return pos?.layout_mode === 'table' ? 'table' : 'graphic';
}

/**
 * QUI-1224 (35A) — vista del punto de compra. Al revés que el POS: ausente o
 * desconocido es la tabla, y solo `'graphic'` devuelve el catálogo con fotos.
 */
export function resolvePurchaseLayout(
  inventory: { purchase_layout_mode?: LayoutMode | null } | null | undefined,
): LayoutMode {
  return inventory?.purchase_layout_mode === 'graphic' ? 'graphic' : 'table';
}
