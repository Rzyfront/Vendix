import { signal } from '@angular/core';

import { ProductCreatePageComponent } from './product-create-page.component';
import { SaveRequirement } from '../../../../../../shared/components/save-requirements-modal/save-requirements.interface';
import { ReservationsPanelState } from '../../utils/reserved-inventory-change.util';

/**
 * QUI-575 (decisión 24A) — Como dueño de tienda en Editar producto, quiero
 * guardar el precio de un producto con un separado activo sin que el modal
 * «Stock reservado» me bloquee, y que solo me bloquee cuando cambio su stock o
 * su configuración de inventario, con el texto que dice qué hacer con cada
 * reserva.
 *
 * Se prueba la guarda real de la página (el payload que armaría `onSubmit()`
 * contra el producto cargado) sin montar el componente: sus dependencias no
 * aportan nada a esta regla.
 */
interface ReservedGuard {
  reservedInventoryChanges(formValue: Record<string, unknown>): string[];
  stockReservedRequirement(changedFields: string[]): SaveRequirement;
  withReleaseCtaForKnownReservations(rows: SaveRequirement[]): SaveRequirement[];
}

describe('ProductCreatePageComponent · guarda de reservas (QUI-575, decisión 24A)', () => {
  const loadedProduct = {
    stock_quantity: 5,
    track_inventory: true,
    stock_uom_id: 10,
    product_type: 'physical',
    requires_serial_numbers: false,
    state: 'active',
  };

  /** Form value of the loaded product, as Editar sends it on save. */
  const formEcho = (): Record<string, unknown> => ({
    usage_nature: 'sale',
    is_ingredient: false,
    is_sellable: true,
    track_inventory: true,
    stock_quantity: 5,
    stock_uom_id: 10,
    product_type: 'physical',
    requires_serial_numbers: false,
    state: 'active',
    base_price: 100,
    name: 'Bicicleta',
  });

  const build = (opts: {
    reservedUnits?: number;
    panel?: ReservationsPanelState | null;
    hadVariants?: boolean;
  }): ReservedGuard => {
    const page = Object.create(ProductCreatePageComponent.prototype) as object;
    const panelState = opts.panel === undefined
      ? { error: null, loaded: true, saleCount: 0, keptTypes: ['layaway'] }
      : opts.panel;
    Object.assign(page, {
      isEditMode: signal(true),
      product: loadedProduct,
      originalHadVariants: signal(opts.hadVariants ?? false),
      originalBaseStock: signal(5),
      hasVariants: opts.hadVariants ?? false,
      saleUnitState: signal(null),
      uomOptions: () => [],
      saleUnitTouched: signal(false),
      saleUnitOriginal: { pricing_type: 'unit', stock_uom_id: 10 },
      reservationsPanel: () =>
        panelState === null ? undefined : { panelState: () => panelState },
    });
    Object.defineProperty(page, 'isService', { value: false });
    Object.defineProperty(page, 'reservedIndicatorTotal', {
      value: opts.reservedUnits ?? 2,
    });
    return page as unknown as ReservedGuard;
  };

  it('guardar el precio con un separado activo: no hay requisito «Stock reservado»', () => {
    const guard = build({});

    expect(
      guard.reservedInventoryChanges({ ...formEcho(), base_price: 120, name: 'Bici' }),
    ).toEqual([]);
  });

  it('cambiar el stock con un separado: bloquea y pide entregar o anular el separado, sin «Liberar reservas»', () => {
    const guard = build({});

    const changes = guard.reservedInventoryChanges({ ...formEcho(), stock_quantity: 8 });
    expect(changes).toEqual(['stock_quantity']);

    const req = guard.stockReservedRequirement(changes);
    expect(req.label).toBe('Stock reservado');
    expect(req.reason).toContain('Este producto tiene 2 unidades reservadas y este cambio toca su inventario (stock).');
    expect(req.reason).toContain('Entrega o anula el separado que lo reserva');
    expect(req.action).toBeUndefined();
  });

  it('apagar el control de inventario o archivar también bloquea', () => {
    const guard = build({});

    expect(
      guard.reservedInventoryChanges({ ...formEcho(), track_inventory: false }),
    ).toEqual(['track_inventory']);
    expect(
      guard.reservedInventoryChanges({ ...formEcho(), state: 'archived' }),
    ).toEqual(['state']);
  });

  it('reservas mixtas: el requisito ofrece «Liberar reservas» y nombra el separado', () => {
    const guard = build({
      panel: { error: null, loaded: true, saleCount: 1, keptTypes: ['layaway'] },
    });

    const req = guard.stockReservedRequirement(['stock_quantity']);
    expect(req.reason).toContain('Libera las reservas de ventas y entrega o anula el separado');
    expect(req.action?.kind).toBe('release-reservations');
  });

  it('error al cargar las reservas: el requisito muestra el error y ofrece «Reintentar»', () => {
    const guard = build({
      panel: { error: 'No tienes permisos', loaded: false, saleCount: 0, keptTypes: [] },
    });

    const req = guard.stockReservedRequirement(['stock_quantity']);
    expect(req.reason).toContain('No tienes permisos');
    expect(req.action).toEqual({ label: 'Reintentar', kind: 'retry-reservations' });
  });

  it('sin reservas o en un producto con variantes la guarda local no aplica', () => {
    expect(
      build({ reservedUnits: 0 }).reservedInventoryChanges({ ...formEcho(), stock_quantity: 8 }),
    ).toEqual([]);
    expect(
      build({ hadVariants: true }).reservedInventoryChanges({ ...formEcho(), stock_quantity: 8 }),
    ).toEqual([]);
  });

  it('409 de otra puerta: «Liberar reservas» se quita si no hay ventas y pasa a «Reintentar» si la carga falló', () => {
    const row: SaveRequirement = {
      id: 'PROD_HAS_RESERVATIONS_001',
      label: 'Stock reservado',
      reason: 'x',
      severity: 'blocker',
      action: { label: 'Liberar reservas', kind: 'release-reservations' },
    };

    expect(build({}).withReleaseCtaForKnownReservations([row])[0].action).toBeUndefined();
    expect(
      build({
        panel: { error: 'Sin red', loaded: false, saleCount: 0, keptTypes: [] },
      }).withReleaseCtaForKnownReservations([row])[0].action,
    ).toEqual({ label: 'Reintentar', kind: 'retry-reservations' });
    expect(
      build({
        panel: { error: null, loaded: true, saleCount: 2, keptTypes: [] },
      }).withReleaseCtaForKnownReservations([row])[0].action?.kind,
    ).toBe('release-reservations');
  });
});
