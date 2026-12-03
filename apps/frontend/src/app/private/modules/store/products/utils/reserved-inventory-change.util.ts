import { SaveRequirement } from '../../../../../shared/components/save-requirements-modal/save-requirements.interface';
import type { ProductReservationRefType } from '../../inventory/interfaces';

/**
 * QUI-575 (decision 24A) — a product with active reservations (a sale, a
 * layaway, a transfer or a dispatch note) can be saved as long as the change
 * does not touch its inventory. Mirrors the backend predicate
 * `findReservedInventoryChanges` (products/services/reserved-inventory-change.util.ts):
 * the editor sends the whole form, so a field only counts when the value that
 * would be sent differs from the loaded product.
 */
export type ReservedInventoryField =
  | 'stock_quantity'
  | 'track_inventory'
  | 'stock_uom_id'
  | 'product_type'
  | 'requires_serial_numbers'
  | 'variants'
  | 'state';

/** Inventory fields as the save payload sends them (or the product holds them). */
export interface InventoryFieldsSnapshot {
  /** `undefined` when inventory is not tracked (the payload omits it). */
  stock_quantity: number | undefined;
  track_inventory: boolean;
  stock_uom_id: number | null;
  product_type: string;
  requires_serial_numbers: boolean;
  has_variants: boolean;
  state: string;
}

const ARCHIVED = 'archived';

/** Fields of `sent` that would change the inventory of the `loaded` product. */
export function findReservedInventoryChanges(
  sent: InventoryFieldsSnapshot,
  loaded: InventoryFieldsSnapshot,
): ReservedInventoryField[] {
  const changes: ReservedInventoryField[] = [];
  if (
    sent.stock_quantity !== undefined &&
    Number(sent.stock_quantity) !== Number(loaded.stock_quantity ?? 0)
  ) {
    changes.push('stock_quantity');
  }
  if (sent.track_inventory !== loaded.track_inventory) {
    changes.push('track_inventory');
  }
  // Same "changed" test as the backend: assigning the first unit converts
  // nothing.
  if (
    loaded.stock_uom_id != null &&
    Number(sent.stock_uom_id) !== Number(loaded.stock_uom_id)
  ) {
    changes.push('stock_uom_id');
  }
  if (sent.product_type !== loaded.product_type) {
    changes.push('product_type');
  }
  if (sent.requires_serial_numbers !== loaded.requires_serial_numbers) {
    changes.push('requires_serial_numbers');
  }
  if (sent.has_variants !== loaded.has_variants) {
    changes.push('variants');
  }
  if (sent.state === ARCHIVED && loaded.state !== ARCHIVED) {
    changes.push('state');
  }
  return changes;
}

const FIELD_LABELS: Record<ReservedInventoryField, string> = {
  stock_quantity: 'stock',
  track_inventory: 'control de inventario',
  stock_uom_id: 'unidad de stock',
  product_type: 'tipo de producto',
  requires_serial_numbers: 'seriales',
  variants: 'variantes',
  state: 'archivarlo',
};

/** Reservations that are not released from the product, as the owner names them. */
const KEPT_TYPE_LABELS: Record<Exclude<ProductReservationRefType, 'order'>, string> = {
  layaway: 'el separado',
  transfer: 'el traslado',
  dispatch_note: 'la remisión',
  adjustment: 'el ajuste',
};

const KEPT_TYPE_ORDER: ReadonlyArray<Exclude<ProductReservationRefType, 'order'>> = [
  'layaway',
  'transfer',
  'dispatch_note',
  'adjustment',
];

/** What the reservations panel knows about the product's reservations. */
export interface ReservationsPanelState {
  /** Message of the last load error, `null` when it loaded fine. */
  error: string | null;
  /** True once the per-reservation detail is loaded. */
  loaded: boolean;
  /** Sale reservations «Liberar reservas» can release (decision 12C). */
  saleCount: number;
  /** Types of the reservations kept (not released from the product). */
  keptTypes: ReadonlyArray<ProductReservationRefType>;
}

const joinOr = (parts: string[]): string =>
  parts.length <= 1
    ? (parts[0] ?? '')
    : `${parts.slice(0, -1).join(', ')} o ${parts[parts.length - 1]}`;

const GENERIC_KEPT = 'el separado/traslado/remisión';

/**
 * Row of the save-requirements modal for a product whose inventory change is
 * blocked by its reservations. The «Liberar reservas» CTA only shows when
 * there are sale reservations to release; layaways, transfers and dispatch
 * notes are delivered or voided from their own document.
 */
export function buildStockReservedRequirement(input: {
  reservedUnits: number;
  changedFields: ReadonlyArray<ReservedInventoryField>;
  reservations: ReservationsPanelState;
}): SaveRequirement {
  const { reservedUnits, changedFields, reservations } = input;
  const units = `${reservedUnits} ${reservedUnits === 1 ? 'unidad reservada' : 'unidades reservadas'}`;
  const touched =
    changedFields.length > 0
      ? ` y este cambio toca su inventario (${changedFields.map((f) => FIELD_LABELS[f]).join(', ')})`
      : '';
  const head = `Este producto tiene ${units}${touched}.`;
  const keepOthers =
    ' Para guardar los demás cambios (precio, nombre, impuestos…), deja el inventario como estaba.';

  const base = {
    id: 'stock-reserved',
    label: 'Stock reservado',
    severity: 'blocker' as const,
  };

  if (reservations.error !== null) {
    return {
      ...base,
      reason:
        `${head} No se pudo cargar el detalle de reservas (${reservations.error}), así que no ` +
        `se sabe si son de ventas o de ${GENERIC_KEPT}. Reintenta la carga.` +
        keepOthers,
      action: { label: 'Reintentar', kind: 'retry-reservations' },
    };
  }

  const keptPhrase = joinOr(
    KEPT_TYPE_ORDER.filter((t) => reservations.keptTypes.includes(t)).map(
      (t) => KEPT_TYPE_LABELS[t],
    ),
  );

  if (!reservations.loaded || (reservations.saleCount === 0 && !keptPhrase)) {
    return {
      ...base,
      reason:
        `${head} Libera las reservas de ventas, o entrega o anula ${GENERIC_KEPT} ` +
        'que lo reserva, antes de cambiar el inventario.' +
        keepOthers,
    };
  }

  if (reservations.saleCount === 0) {
    return {
      ...base,
      reason:
        `${head} Entrega o anula ${keptPhrase} que lo reserva: esas reservas no se ` +
        'liberan desde el producto.' +
        keepOthers,
    };
  }

  const release = { label: 'Liberar reservas', kind: 'release-reservations' as const };
  if (keptPhrase) {
    return {
      ...base,
      reason:
        `${head} Libera las reservas de ventas y entrega o anula ${keptPhrase} que ` +
        'reserva el resto antes de cambiar el inventario.' +
        keepOthers,
      action: release,
    };
  }
  return {
    ...base,
    reason: `${head} Libera las reservas de ventas antes de cambiar el inventario.${keepOthers}`,
    action: release,
  };
}
