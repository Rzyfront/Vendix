import { provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { Router } from '@angular/router';
import { Subject, of, throwError } from 'rxjs';

import {
  ProductReservationsComponent,
  resolveReservedIndicator,
} from './product-reservations.component';
import { InventoryService } from '../../../inventory/services/inventory.service';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { DialogService, ToastService } from '../../../../../../shared/components';
import type {
  ProductReservationRow,
  ProductReservationsResult,
} from '../../../inventory/interfaces';

/**
 * QUI-575 — Como operador de inventario, en el detalle del producto veo
 * «Tienes N unidades reservadas en M órdenes», abro el detalle por orden y
 * libero UNA reserva (con confirmación) sin tocar las demás.
 */
describe('ProductReservationsComponent (QUI-575)', () => {
  const row = (over: Partial<ProductReservationRow>): ProductReservationRow => ({
    id: 1,
    product_id: 100,
    product_variant_id: null,
    variant_name: null,
    location_id: 5,
    location_name: 'Bodega principal',
    quantity: 1,
    created_at: '2026-12-01T15:00:00.000Z',
    expires_at: null,
    reserved_for_type: 'order',
    reserved_for_id: 11,
    reference_number: 'ORD-11',
    customer_name: null,
    ...over,
  });

  const result = (rows: ProductReservationRow[]): ProductReservationsResult => {
    const refs = new Set(rows.map((r) => `${r.reserved_for_type}:${r.reserved_for_id}`));
    return {
      rows,
      summary: {
        total_quantity: rows.reduce((s, r) => s + r.quantity, 0),
        reservation_count: rows.length,
        reference_count: refs.size,
        order_count: [...refs].filter((k) => k.startsWith('order:')).length,
      },
    };
  };

  const A = row({ id: 1, reserved_for_id: 11, reference_number: 'ORD-11', quantity: 2, customer_name: 'Ana Pérez' });
  const B = row({ id: 2, reserved_for_id: 12, reference_number: 'ORD-12', quantity: 3 });
  const C = row({ id: 3, reserved_for_id: 13, reference_number: 'ORD-13', quantity: 4 });

  let inventory: jasmine.SpyObj<InventoryService>;
  let dialog: jasmine.SpyObj<DialogService>;
  let toast: jasmine.SpyObj<ToastService>;

  const settle = async (fixture: ComponentFixture<unknown>): Promise<void> => {
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  };

  const mount = async (rows: ProductReservationRow[]) => {
    inventory.getProductReservations.and.returnValue(
      of({ success: true, data: result(rows) } as any),
    );
    const fixture = TestBed.createComponent(ProductReservationsComponent);
    fixture.componentRef.setInput('productId', 100);
    await settle(fixture);
    return fixture;
  };

  const text = (fixture: ComponentFixture<unknown>, testId: string): string =>
    (fixture.nativeElement as HTMLElement)
      .querySelector(`[data-testid="${testId}"]`)
      ?.textContent?.replace(/\s+/g, ' ')
      .trim() ?? '';

  beforeEach(() => {
    inventory = jasmine.createSpyObj<InventoryService>('InventoryService', [
      'getProductReservations',
      'releaseReservation',
      'releaseReservationsByProduct',
    ]);
    dialog = jasmine.createSpyObj<DialogService>('DialogService', ['confirm']);
    toast = jasmine.createSpyObj<ToastService>('ToastService', ['success', 'error', 'warning', 'info']);

    TestBed.configureTestingModule({
      imports: [ProductReservationsComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        { provide: InventoryService, useValue: inventory },
        { provide: DialogService, useValue: dialog },
        { provide: ToastService, useValue: toast },
        { provide: StoreSettingsFacade, useValue: { timezone: signal('America/Bogota') } },
      ],
    });
  });

  it('sin reservas activas no aparece la mini sección', async () => {
    const fixture = await mount([]);

    expect(
      (fixture.nativeElement as HTMLElement).querySelector(
        '[data-testid="product-reservations-summary"]',
      ),
    ).toBeNull();
    expect(inventory.getProductReservations).toHaveBeenCalledWith(100);
  });

  it('reservas en 3 órdenes: la mini sección y el total del modal cuadran', async () => {
    const fixture = await mount([A, B, C]);

    expect(text(fixture, 'product-reservations-summary')).toContain(
      'Tienes 9 unidades reservadas en 3 órdenes',
    );

    fixture.componentInstance.openDetail();
    await settle(fixture);

    const total = text(fixture, 'product-reservations-total');
    expect(total).toContain('Total reservado');
    expect(total).toContain('9 unidades');
    const cmp = fixture.componentInstance;
    expect(cmp.rows().map((r) => cmp.partyLabel(r))).toEqual([
      'Ana Pérez',
      'Venta anónima',
      'Venta anónima',
    ]);
  });

  it('liberar la reserva de la orden A: confirma con la semántica real, libera solo A y refresca', async () => {
    const fixture = await mount([A, B, C]);
    const changed = jasmine.createSpy('changed');
    fixture.componentInstance.changed.subscribe(changed);
    dialog.confirm.and.resolveTo(true);
    inventory.releaseReservation.and.returnValue(of({ success: true, data: {} } as any));
    inventory.getProductReservations.and.returnValue(
      of({ success: true, data: result([B, C]) } as any),
    );

    await fixture.componentInstance.releaseOne(A);
    await settle(fixture);

    const message = dialog.confirm.calls.mostRecent().args[0].message;
    expect(message).toContain('Quedarán disponibles para otras ventas');
    expect(message).toContain('La orden NO se cancela');
    expect(message).toContain('igual descontará estas unidades del inventario');
    expect(message).not.toContain('no se consumirá');
    expect(message).toContain(
      'Si la orden aún es borrador o no está pagada, al promoverla o cobrarla el sistema vuelve a reservar lo que falte',
    );
    expect(inventory.releaseReservation).toHaveBeenCalledOnceWith(1);
    expect(fixture.componentInstance.summary().total_quantity).toBe(7);
    expect(text(fixture, 'product-reservations-summary')).toContain(
      'Tienes 7 unidades reservadas en 2 órdenes',
    );
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it('si se cancela la confirmación no libera nada', async () => {
    const fixture = await mount([A]);
    dialog.confirm.and.resolveTo(false);

    await fixture.componentInstance.releaseOne(A);

    expect(inventory.releaseReservation).not.toHaveBeenCalled();
  });

  it('reservas transfer/layaway se muestran con su tipo, sin acción individual', async () => {
    const transfer = row({ id: 4, reserved_for_type: 'transfer', reserved_for_id: 31, reference_number: 'TR-31' });
    const layaway = row({ id: 5, reserved_for_type: 'layaway', reserved_for_id: 41, reference_number: null });
    const fixture = await mount([A, transfer, layaway]);
    fixture.componentInstance.openDetail();
    await settle(fixture);

    const cmp = fixture.componentInstance;
    expect(cmp.partyLabel(transfer)).toBe('Transferencia');
    expect(cmp.referenceLabel(transfer)).toBe('Transferencia TR-31');
    expect(cmp.referenceLabel(layaway)).toBe('Separado #41');
    expect(cmp.actions[0].show!(transfer)).toBeFalse();
    expect(cmp.actions[0].show!(A)).toBeTrue();
    expect(text(fixture, 'product-reservations-summary')).toContain(
      'Tienes 4 unidades reservadas en 3 referencias',
    );
  });

  // QUI-575 (decisión 12C) — «Liberar todas» libera SOLO las reservas de
  // ventas; separados, transferencias y remisiones nunca se liberan desde el
  // producto.
  it('«Liberar todas» con ventas y un separado confirma solo las ventas, cuántas son, y libera por producto', async () => {
    const layaway = row({ id: 5, reserved_for_type: 'layaway', reserved_for_id: 41, quantity: 2 });
    const fixture = await mount([A, B, layaway]);
    const changed = jasmine.createSpy('changed');
    fixture.componentInstance.changed.subscribe(changed);
    dialog.confirm.and.resolveTo(true);
    inventory.releaseReservationsByProduct.and.returnValue(
      of({ success: true, data: { released_count: 2, total_quantity: 5 } } as any),
    );
    inventory.getProductReservations.and.returnValue(
      of({ success: true, data: result([layaway]) } as any),
    );

    await fixture.componentInstance.releaseAll();
    await settle(fixture);

    const confirm = dialog.confirm.calls.mostRecent().args[0];
    expect(confirm.message).toContain(
      'Se liberarán solo las reservas de ventas: 2 reservas (5 unidades) de 2 órdenes.',
    );
    expect(confirm.message).toContain('Las órdenes NO se cancelan');
    expect(confirm.message).toContain(
      'Las 2 unidades reservadas por separados, transferencias o remisiones se conservan',
    );
    expect(confirm.message).not.toContain('también se liberan');
    expect(inventory.releaseReservationsByProduct).toHaveBeenCalledOnceWith(100);
    expect(toast.success).toHaveBeenCalledWith(
      '2 reservas de ventas liberadas (5 unidades)',
    );
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it('«Liberar todas» solo con ventas no menciona reservas conservadas', async () => {
    const fixture = await mount([A, B]);
    dialog.confirm.and.resolveTo(false);

    await fixture.componentInstance.releaseAll();

    const message = dialog.confirm.calls.mostRecent().args[0].message;
    expect(message).toContain('2 reservas (5 unidades) de 2 órdenes');
    expect(message).not.toContain('se conservan');
    expect(inventory.releaseReservationsByProduct).not.toHaveBeenCalled();
  });

  it('sin reservas de ventas «Liberar todas» queda deshabilitado con su explicación y no libera', async () => {
    const layaway = row({ id: 5, reserved_for_type: 'layaway', reserved_for_id: 41, quantity: 2 });
    const transfer = row({ id: 6, reserved_for_type: 'transfer', reserved_for_id: 31, quantity: 1 });
    const fixture = await mount([layaway, transfer]);
    fixture.componentInstance.openDetail();
    await settle(fixture);

    const button = (fixture.nativeElement as HTMLElement).querySelector(
      '[data-testid="product-reservations-release-all"] button',
    ) as HTMLButtonElement;
    expect(button.disabled).toBeTrue();
    expect(text(fixture, 'product-reservations-release-all-hint')).toContain(
      'No hay reservas de ventas para liberar',
    );

    await fixture.componentInstance.releaseAll();

    expect(dialog.confirm).not.toHaveBeenCalled();
    expect(inventory.releaseReservationsByProduct).not.toHaveBeenCalled();
    expect(toast.warning).toHaveBeenCalledTimes(1);
  });

  it('producto con variantes muestra la variante; el simple muestra «—»', async () => {
    const variantRow = row({ id: 6, product_variant_id: 7, variant_name: 'Talla M' });
    const fixture = await mount([A, variantRow]);

    const variantColumn = fixture.componentInstance
      .columns()
      .find((c) => c.key === 'variant_name')!;
    expect(variantColumn.transform!(variantRow.variant_name, variantRow)).toBe('Talla M');
    expect(variantColumn.transform!(A.variant_name, A)).toBe('—');
    const expiresColumn = fixture.componentInstance
      .columns()
      .find((c) => c.key === 'expires_at')!;
    expect(expiresColumn.transform!(null, A)).toBe('Sin vencimiento');
  });
  it('el indicador «Reservado» de la página muestra el mismo total que la mini sección y el modal', async () => {
    inventory.getProductReservations.and.returnValue(
      of({ success: true, data: result([A, B, C]) } as any),
    );
    const fixture = TestBed.createComponent(ProductReservationsComponent);
    const totals: (number | null)[] = [];
    fixture.componentInstance.totalChange.subscribe((t) => totals.push(t));
    fixture.componentRef.setInput('productId', 100);
    await settle(fixture);
    fixture.componentInstance.openDetail();
    await settle(fixture);

    // stock_levels.quantity_reserved desfasado (7) frente a las filas reales (9).
    const indicator = resolveReservedIndicator(totals[totals.length - 1], 7);
    expect(indicator).toBe(9);
    expect(text(fixture, 'product-reservations-summary')).toContain(`Tienes ${indicator} unidades`);
    expect(text(fixture, 'product-reservations-total')).toContain(`${indicator} unidades`);
    // Mientras carga (null) el indicador conserva el respaldo de stock_levels.
    expect(resolveReservedIndicator(null, 7)).toBe(7);
  });

  it('links por tipo: orden, separado y remisión enlazan su detalle; la tarjeta móvil también', async () => {
    const layaway = row({ id: 5, reserved_for_type: 'layaway', reserved_for_id: 41 });
    const dispatch = row({ id: 6, reserved_for_type: 'dispatch_note', reserved_for_id: 51 });
    const transfer = row({ id: 7, reserved_for_type: 'transfer', reserved_for_id: 61 });
    const fixture = await mount([A, layaway, dispatch, transfer]);
    const cmp = fixture.componentInstance;

    expect(cmp.referenceRoute(A)).toEqual(['/admin/orders', 11]);
    expect(cmp.referenceRoute(layaway)).toEqual(['/admin/orders/layaway', 41]);
    expect(cmp.referenceRoute(dispatch)).toEqual(['/admin/orders/dispatch-notes', 51]);
    expect(cmp.referenceRoute(transfer)).toBeNull();

    const view = cmp.mobileActions.find((a) => a.label === 'Ver documento')!;
    expect(view.show!(layaway)).toBeTrue();
    expect(view.show!(transfer)).toBeFalse();
    const navigate = spyOn(TestBed.inject(Router), 'navigate').and.resolveTo(true);
    view.action(dispatch);
    expect(navigate).toHaveBeenCalledWith(['/admin/orders/dispatch-notes', 51]);
    expect(cmp.mobileActions.some((a) => a.label === 'Liberar reserva')).toBeTrue();
  });

  it('si by-product falla, avisa en línea, limpia las filas viejas y el indicador vuelve al respaldo', async () => {
    const fixture = await mount([A, B]);
    const totals: (number | null)[] = [];
    fixture.componentInstance.totalChange.subscribe((t) => totals.push(t));
    inventory.getProductReservations.and.returnValue(
      throwError(() => 'No tienes permisos'),
    );

    fixture.componentInstance.openDetail();
    await settle(fixture);

    const cmp = fixture.componentInstance;
    expect(cmp.rows()).toEqual([]);
    expect(cmp.loading()).toBeFalse();
    expect(text(fixture, 'product-reservations-error')).toContain(
      'No se pudo cargar el detalle de reservas: No tienes permisos',
    );
    expect(totals).toEqual([null]);
  });

  it('error al cargar: muestra el error real con «Reintentar» y reintentar vuelve a cargar', async () => {
    inventory.getProductReservations.and.returnValue(
      throwError(() => 'No tienes permisos'),
    );
    const fixture = TestBed.createComponent(ProductReservationsComponent);
    fixture.componentRef.setInput('productId', 100);
    await settle(fixture);

    const cmp = fixture.componentInstance;
    expect(cmp.panelState()).toEqual({
      error: 'No tienes permisos',
      loaded: false,
      saleCount: 0,
      keptTypes: [],
    });
    expect(text(fixture, 'product-reservations-error')).toContain(
      'No se pudo cargar el detalle de reservas: No tienes permisos',
    );
    const retry = (fixture.nativeElement as HTMLElement).querySelector(
      '[data-testid="product-reservations-retry"]',
    ) as HTMLButtonElement;
    expect(retry.textContent).toContain('Reintentar');

    inventory.getProductReservations.and.returnValue(
      of({ success: true, data: result([A]) } as any),
    );
    retry.click();
    await settle(fixture);

    expect(inventory.getProductReservations).toHaveBeenCalledTimes(2);
    expect(cmp.loadError()).toBeNull();
    expect(cmp.panelState()).toEqual({
      error: null,
      loaded: true,
      saleCount: 1,
      keptTypes: [],
    });
  });

  it('«Liberar todas» con error de carga no dice «No hay reservas de ventas»: muestra el error y reintenta', async () => {
    inventory.getProductReservations.and.returnValue(
      throwError(() => 'Tiempo de espera agotado'),
    );
    const fixture = TestBed.createComponent(ProductReservationsComponent);
    fixture.componentRef.setInput('productId', 100);
    await settle(fixture);

    await fixture.componentInstance.releaseAll();

    expect(toast.warning).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith(
      'No se pudo cargar el detalle de reservas: Tiempo de espera agotado. Se reintenta la carga.',
      undefined,
      5000,
    );
    expect(inventory.getProductReservations).toHaveBeenCalledTimes(2);
    expect(dialog.confirm).not.toHaveBeenCalled();
    expect(inventory.releaseReservationsByProduct).not.toHaveBeenCalled();
  });

  it('reservas mixtas: el estado para la página cuenta las ventas y nombra los tipos conservados', async () => {
    const layaway = row({ id: 5, reserved_for_type: 'layaway', reserved_for_id: 41, quantity: 2 });
    const fixture = await mount([A, layaway]);

    expect(fixture.componentInstance.panelState()).toEqual({
      error: null,
      loaded: true,
      saleCount: 1,
      keptTypes: ['layaway'],
    });
  });

  it('una respuesta tardía de otro producto no deja «loading» en true ni pisa las filas', async () => {
    const late = new Subject<any>();
    inventory.getProductReservations.and.returnValue(late.asObservable());
    const fixture = TestBed.createComponent(ProductReservationsComponent);
    fixture.componentRef.setInput('productId', 100);
    await settle(fixture);
    expect(fixture.componentInstance.loading()).toBeTrue();

    fixture.componentRef.setInput('productId', null);
    await settle(fixture);
    late.next({ success: true, data: result([A]) });
    await settle(fixture);

    expect(fixture.componentInstance.loading()).toBeFalse();
    expect(fixture.componentInstance.rows()).toEqual([]);
  });
});
