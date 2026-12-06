import { ProductState } from '../dto/product-enums';

/**
 * QUI-575 (decision 24A) — a product with active stock reservations (a sale,
 * a layaway, a transfer or a dispatch note) can still be saved as long as the
 * change does not touch its inventory: price, name, description, taxes,
 * images and the rest go through. Only a change to the stock or to the
 * inventory configuration is rejected while the reservations are active.
 *
 * Each field below mirrors what `ProductsService.update()` actually does with
 * it, so an echo of the current value (the editor always sends the whole form)
 * never counts as a change:
 * - `stock_quantity` / `stock_by_location`: an inventory adjustment.
 * - `track_inventory`: the reserved stock stops being tracked.
 * - `stock_uom_id`: `convertStockUom` rewrites every quantity, reserved
 *   included (same "changed" test as `resolveStockUomChange`).
 * - `product_type`: physical / prepared / service change what stock means.
 * - `requires_serial_numbers` / `requires_batch_tracking`: the reserved units
 *   carry no serial or batch.
 * - `variants`: simple ↔ variants moves the base stock its reservations hold.
 * - `state` → archived: archiving retires the reserved stock.
 */
export type ReservedInventoryField =
  | 'stock_quantity'
  | 'stock_by_location'
  | 'track_inventory'
  | 'stock_uom_id'
  | 'product_type'
  | 'requires_serial_numbers'
  | 'requires_batch_tracking'
  | 'variants'
  | 'state';

export interface ReservedInventoryChangeInput {
  /** The (sanitized) update payload. */
  dto: {
    stock_quantity?: number | null;
    stock_by_location?: ReadonlyArray<{
      location_id: number;
      quantity: number;
    }> | null;
    track_inventory?: boolean | null;
    stock_uom_id?: number | null;
    product_type?: string | null;
    requires_serial_numbers?: boolean | null;
    requires_batch_tracking?: boolean | null;
    variants?: ReadonlyArray<unknown> | null;
    state?: string | null;
  };
  /** The persisted product. */
  existing: {
    stock_quantity?: number | null;
    track_inventory?: boolean | null;
    stock_uom_id?: number | null;
    product_type?: string | null;
    requires_serial_numbers?: boolean | null;
    requires_batch_tracking?: boolean | null;
    state?: string | null;
  };
  /** Variants the product has today. */
  existingVariantCount: number;
  /**
   * `quantity_available` of the product's base `stock_levels` rows by
   * location. Without it a non-empty `stock_by_location` counts as a change.
   */
  baseAvailableByLocation?: ReadonlyMap<number, number>;
}

/** Spanish message of the 409 (`PROD_HAS_RESERVATIONS_001`) of decision 24A. */
export const RESERVED_INVENTORY_CHANGE_MESSAGE =
  'Este producto tiene reservas activas: mientras existan no se puede cambiar su inventario (stock, unidad, control de inventario, variantes ni archivarlo). Libera las reservas de ventas, o entrega o anula el separado, traslado o remisión que lo reserva. El precio, el nombre y los demás datos sí se pueden guardar.';

const changedFlag = (
  sent: boolean | null | undefined,
  persisted: boolean | null | undefined,
): boolean =>
  sent !== undefined && sent !== null && Boolean(sent) !== Boolean(persisted);

/**
 * Fields of the payload that would change the inventory of the product.
 * Empty when the update leaves the inventory as it is.
 */
export function findReservedInventoryChanges(
  input: ReservedInventoryChangeInput,
): ReservedInventoryField[] {
  const { dto, existing } = input;
  const changes: ReservedInventoryField[] = [];

  const byLocation = dto.stock_by_location ?? [];
  if (byLocation.length > 0) {
    // `update()` adjusts each location by `quantity - quantity_available`.
    const available = input.baseAvailableByLocation;
    const moves = byLocation.some((row) =>
      available
        ? Number(row.quantity) - Number(available.get(row.location_id) ?? 0) !==
          0
        : true,
    );
    if (moves) changes.push('stock_by_location');
  } else if (
    dto.stock_quantity !== undefined &&
    // `update()` adjusts by `stock_quantity - existing.stock_quantity`
    // (null reads as 0 in that subtraction).
    Number(dto.stock_quantity) !== Number(existing.stock_quantity ?? 0)
  ) {
    changes.push('stock_quantity');
  }

  if (changedFlag(dto.track_inventory, existing.track_inventory)) {
    changes.push('track_inventory');
  }

  if (
    dto.stock_uom_id !== undefined &&
    existing.stock_uom_id != null &&
    Number(dto.stock_uom_id) !== Number(existing.stock_uom_id)
  ) {
    changes.push('stock_uom_id');
  }

  if (
    dto.product_type !== undefined &&
    dto.product_type !== null &&
    dto.product_type !== existing.product_type
  ) {
    changes.push('product_type');
  }

  if (
    changedFlag(dto.requires_serial_numbers, existing.requires_serial_numbers)
  ) {
    changes.push('requires_serial_numbers');
  }
  if (
    changedFlag(dto.requires_batch_tracking, existing.requires_batch_tracking)
  ) {
    changes.push('requires_batch_tracking');
  }

  // A simple product saved with `variants: []` keeps its base stock as is.
  if (
    Array.isArray(dto.variants) &&
    (dto.variants.length > 0 || input.existingVariantCount > 0)
  ) {
    changes.push('variants');
  }

  if (
    dto.state === ProductState.ARCHIVED &&
    existing.state !== ProductState.ARCHIVED
  ) {
    changes.push('state');
  }

  return changes;
}
