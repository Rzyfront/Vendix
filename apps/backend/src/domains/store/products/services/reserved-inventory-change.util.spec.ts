import { ProductState } from '../dto/product-enums';
import {
  findReservedInventoryChanges,
  ReservedInventoryChangeInput,
} from './reserved-inventory-change.util';

const existing: ReservedInventoryChangeInput['existing'] = {
  stock_quantity: 5,
  track_inventory: true,
  stock_uom_id: 10,
  product_type: 'physical',
  requires_serial_numbers: false,
  requires_batch_tracking: false,
  state: ProductState.ACTIVE,
};

const changesOf = (
  dto: ReservedInventoryChangeInput['dto'],
  extra: Partial<ReservedInventoryChangeInput> = {},
) =>
  findReservedInventoryChanges({
    dto,
    existing,
    existingVariantCount: 0,
    ...extra,
  });

describe('findReservedInventoryChanges (QUI-575, decisión 24A)', () => {
  it('precio, nombre, impuestos o estado activo/inactivo no tocan el inventario', () => {
    expect(
      changesOf({
        name: 'Otro',
        base_price: 99,
        tax_category_ids: [1],
        state: ProductState.INACTIVE,
      } as ReservedInventoryChangeInput['dto']),
    ).toEqual([]);
  });

  it('el eco del formulario entero (mismos valores) no es un cambio', () => {
    expect(
      changesOf({
        stock_quantity: 5,
        track_inventory: true,
        stock_uom_id: 10,
        product_type: 'physical',
        requires_serial_numbers: false,
        requires_batch_tracking: false,
        variants: [],
        state: ProductState.ACTIVE,
      }),
    ).toEqual([]);
  });

  it('cambiar el stock es un cambio de inventario', () => {
    expect(changesOf({ stock_quantity: 8 })).toEqual(['stock_quantity']);
    // `update()` resta `stock_quantity - existing`: null deja el stock en 0.
    expect(changesOf({ stock_quantity: null })).toEqual(['stock_quantity']);
  });

  it('stock por ubicación: solo cuenta si difiere del disponible', () => {
    const baseAvailableByLocation = new Map([[3, 5]]);
    expect(
      changesOf(
        { stock_by_location: [{ location_id: 3, quantity: 5 }] },
        { baseAvailableByLocation },
      ),
    ).toEqual([]);
    expect(
      changesOf(
        { stock_by_location: [{ location_id: 3, quantity: 6 }] },
        { baseAvailableByLocation },
      ),
    ).toEqual(['stock_by_location']);
    // Ubicación sin fila: se crea con la cantidad enviada.
    expect(
      changesOf(
        { stock_by_location: [{ location_id: 4, quantity: 1 }] },
        { baseAvailableByLocation },
      ),
    ).toEqual(['stock_by_location']);
    // Sin el mapa del disponible no se puede afirmar que es eco: bloquea.
    expect(
      changesOf({ stock_by_location: [{ location_id: 3, quantity: 5 }] }),
    ).toEqual(['stock_by_location']);
  });

  it('con stock por ubicación, `update()` ignora stock_quantity y la regla también', () => {
    expect(
      changesOf(
        {
          stock_quantity: 99,
          stock_by_location: [{ location_id: 3, quantity: 5 }],
        },
        { baseAvailableByLocation: new Map([[3, 5]]) },
      ),
    ).toEqual([]);
  });

  it('configuración de inventario: control, seriales, lotes y tipo', () => {
    expect(changesOf({ track_inventory: false })).toEqual(['track_inventory']);
    expect(changesOf({ requires_serial_numbers: true })).toEqual([
      'requires_serial_numbers',
    ]);
    expect(changesOf({ requires_batch_tracking: true })).toEqual([
      'requires_batch_tracking',
    ]);
    expect(changesOf({ product_type: 'service' })).toEqual(['product_type']);
  });

  it('unidad de stock: mismo criterio que resolveStockUomChange', () => {
    expect(changesOf({ stock_uom_id: 11 })).toEqual(['stock_uom_id']);
    expect(changesOf({ stock_uom_id: null })).toEqual(['stock_uom_id']);
    // Asignar la primera unidad no convierte existencias.
    expect(
      findReservedInventoryChanges({
        dto: { stock_uom_id: 11 },
        existing: { ...existing, stock_uom_id: null },
        existingVariantCount: 0,
      }),
    ).toEqual([]);
  });

  it('variantes: pasar a variantes o quitarlas mueve el stock base', () => {
    expect(changesOf({ variants: [{ sku: 'A' }] })).toEqual(['variants']);
    expect(changesOf({ variants: [] }, { existingVariantCount: 2 })).toEqual([
      'variants',
    ]);
    expect(changesOf({ variants: [] })).toEqual([]);
  });

  it('archivar sigue bloqueado con reservas', () => {
    expect(changesOf({ state: ProductState.ARCHIVED })).toEqual(['state']);
  });

  it('reporta todos los campos de inventario que cambian', () => {
    expect(
      changesOf({ stock_quantity: 2, track_inventory: false, base_price: 3 } as ReservedInventoryChangeInput['dto']),
    ).toEqual(['stock_quantity', 'track_inventory']);
  });
});
