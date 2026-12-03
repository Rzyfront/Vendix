import {
  buildStockReservedRequirement,
  findReservedInventoryChanges,
  InventoryFieldsSnapshot,
  ReservationsPanelState,
} from './reserved-inventory-change.util';

/**
 * QUI-575 (decisión 24A) — Como dueño de tienda en Editar producto, quiero
 * guardar el precio, el nombre o los impuestos de un producto con un separado,
 * un traslado o una remisión activa, para no tener que entregarlos o anularlos
 * antes de corregir datos que no tocan su inventario. Si el cambio sí toca el
 * stock, el aviso dice qué hacer con cada reserva y solo ofrece «Liberar
 * reservas» cuando hay reservas de ventas.
 */
describe('reserved-inventory-change.util (QUI-575, decisión 24A)', () => {
  const loaded: InventoryFieldsSnapshot = {
    stock_quantity: 5,
    track_inventory: true,
    stock_uom_id: 10,
    product_type: 'physical',
    requires_serial_numbers: false,
    has_variants: false,
    state: 'active',
  };

  const panel = (over: Partial<ReservationsPanelState>): ReservationsPanelState => ({
    error: null,
    loaded: true,
    saleCount: 0,
    keptTypes: [],
    ...over,
  });

  describe('findReservedInventoryChanges', () => {
    it('guardar el precio con un separado activo: el formulario reenvía el inventario igual y no hay cambio', () => {
      // El payload de Editar siempre lleva stock, control, unidad y tipo: es eco.
      expect(findReservedInventoryChanges({ ...loaded }, loaded)).toEqual([]);
      // Desactivar (no archivar) tampoco toca el inventario.
      expect(
        findReservedInventoryChanges({ ...loaded, state: 'inactive' }, loaded),
      ).toEqual([]);
    });

    it('cambiar el stock, el control, la unidad, el tipo, los seriales, las variantes o archivar sí es cambio', () => {
      expect(findReservedInventoryChanges({ ...loaded, stock_quantity: 8 }, loaded)).toEqual([
        'stock_quantity',
      ]);
      expect(
        findReservedInventoryChanges(
          { ...loaded, track_inventory: false, stock_quantity: undefined },
          loaded,
        ),
      ).toEqual(['track_inventory']);
      expect(findReservedInventoryChanges({ ...loaded, stock_uom_id: 11 }, loaded)).toEqual([
        'stock_uom_id',
      ]);
      expect(
        findReservedInventoryChanges({ ...loaded, product_type: 'service' }, loaded),
      ).toEqual(['product_type']);
      expect(
        findReservedInventoryChanges({ ...loaded, requires_serial_numbers: true }, loaded),
      ).toEqual(['requires_serial_numbers']);
      expect(findReservedInventoryChanges({ ...loaded, has_variants: true }, loaded)).toEqual([
        'variants',
      ]);
      expect(findReservedInventoryChanges({ ...loaded, state: 'archived' }, loaded)).toEqual([
        'state',
      ]);
    });

    it('asignar la primera unidad de stock no convierte existencias (mismo criterio que el backend)', () => {
      expect(
        findReservedInventoryChanges(
          { ...loaded, stock_uom_id: 11 },
          { ...loaded, stock_uom_id: null },
        ),
      ).toEqual([]);
    });
  });

  describe('buildStockReservedRequirement', () => {
    it('cambiar el stock con un separado: bloquea, pide entregar o anular el separado y no ofrece «Liberar reservas»', () => {
      const req = buildStockReservedRequirement({
        reservedUnits: 2,
        changedFields: ['stock_quantity'],
        reservations: panel({ keptTypes: ['layaway'] }),
      });

      expect(req.id).toBe('stock-reserved');
      expect(req.label).toBe('Stock reservado');
      expect(req.severity).toBe('blocker');
      expect(req.reason).toContain(
        'Este producto tiene 2 unidades reservadas y este cambio toca su inventario (stock).',
      );
      expect(req.reason).toContain('Entrega o anula el separado que lo reserva');
      expect(req.reason).toContain(
        'Para guardar los demás cambios (precio, nombre, impuestos…), deja el inventario como estaba.',
      );
      expect(req.action).toBeUndefined();
    });

    it('traslado y remisión se nombran juntos y tampoco ofrecen «Liberar reservas»', () => {
      const req = buildStockReservedRequirement({
        reservedUnits: 1,
        changedFields: ['track_inventory'],
        reservations: panel({ keptTypes: ['dispatch_note', 'transfer'] }),
      });

      expect(req.reason).toContain('1 unidad reservada');
      expect(req.reason).toContain('(control de inventario)');
      expect(req.reason).toContain('Entrega o anula el traslado o la remisión que lo reserva');
      expect(req.action).toBeUndefined();
    });

    it('reservas mixtas: libera las de ventas (con CTA) y entrega o anula el separado', () => {
      const req = buildStockReservedRequirement({
        reservedUnits: 5,
        changedFields: ['stock_quantity'],
        reservations: panel({ saleCount: 2, keptTypes: ['layaway'] }),
      });

      expect(req.reason).toContain(
        'Libera las reservas de ventas y entrega o anula el separado que reserva el resto',
      );
      expect(req.action).toEqual({ label: 'Liberar reservas', kind: 'release-reservations' });
    });

    it('solo reservas de ventas: ofrece «Liberar reservas»', () => {
      const req = buildStockReservedRequirement({
        reservedUnits: 3,
        changedFields: ['stock_quantity'],
        reservations: panel({ saleCount: 1 }),
      });

      expect(req.reason).toContain('Libera las reservas de ventas antes de cambiar el inventario.');
      expect(req.action).toEqual({ label: 'Liberar reservas', kind: 'release-reservations' });
    });

    it('error al cargar las reservas: muestra el error real y ofrece reintentar, no «Liberar reservas»', () => {
      const req = buildStockReservedRequirement({
        reservedUnits: 3,
        changedFields: ['stock_quantity'],
        reservations: panel({ error: 'No tienes permisos', loaded: false }),
      });

      expect(req.reason).toContain('No se pudo cargar el detalle de reservas (No tienes permisos)');
      expect(req.reason).not.toContain('No hay reservas de ventas');
      expect(req.action).toEqual({ label: 'Reintentar', kind: 'retry-reservations' });
    });

    it('detalle aún sin cargar: texto genérico de 24A, sin CTA', () => {
      const req = buildStockReservedRequirement({
        reservedUnits: 3,
        changedFields: ['stock_quantity'],
        reservations: panel({ loaded: false }),
      });

      expect(req.reason).toContain(
        'Libera las reservas de ventas, o entrega o anula el separado/traslado/remisión que lo reserva',
      );
      expect(req.action).toBeUndefined();
    });
  });
});
