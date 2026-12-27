import { provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { DialogService, ToastService } from '../../../../../../shared/components';
import type { ReturnDecisionRecord, ReturnOptions } from '../../interfaces/order.interface';
import { StoreOrdersService } from '../../services/store-orders.service';
import { OrderReturnDecisionsComponent, returnDecisionLabel } from './order-return-decisions.component';

const row = (extra: object = {}) => ({
  id: 5, order_id: 3, order_item_id: 1, refund_id: null, decision: 'replace', quantity: 2,
  reason: 'Llegó roto', notes: null, inventory_action: 'write_off', replacement_status: 'pending',
  replacement_serials: null, replacement_at: null, created_at: '2026-12-25T15:00:00.000Z',
  order_items: { product_name: 'Vaso', variant_sku: null, variant_attributes: null },
  decided_by: { id: 9, first_name: 'Ana', last_name: 'Ríos' }, replaced_by: null, refunds: null, ...extra,
});

describe('Devoluciones del pedido (QUI-1402)', () => {
  let fixture: ComponentFixture<OrderReturnDecisionsComponent>;
  let orders: jasmine.SpyObj<StoreOrdersService>;
  let confirm: jasmine.Spy;

  async function open(rows: unknown[], line: object = {}) {
    orders = jasmine.createSpyObj('StoreOrdersService', [
      'getReturnDecisions', 'getReturnOptions', 'deliverReplacement', 'cancelReplacement',
    ]);
    orders.getReturnDecisions.and.returnValue(of(rows as ReturnDecisionRecord[]));
    orders.getReturnOptions.and.returnValue(
      of({ version: '0:0', is_open: true, lines: [{ order_item_id: 1, is_serialized: false, serials_per_unit: 0, available_serials: [], ...line }] } as unknown as ReturnOptions),
    );
    const delivered = of([row({ replacement_status: 'delivered' })] as unknown as ReturnDecisionRecord[]);
    orders.deliverReplacement.and.returnValue(delivered);
    orders.cancelReplacement.and.returnValue(of([row({ replacement_status: 'cancelled' })] as unknown as ReturnDecisionRecord[]));
    confirm = jasmine.createSpy('confirm').and.resolveTo(true);
    TestBed.configureTestingModule({
      imports: [OrderReturnDecisionsComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: StoreOrdersService, useValue: orders },
        { provide: DialogService, useValue: { confirm } },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['success', 'error']) },
        { provide: StoreSettingsFacade, useValue: { timezone: signal('America/Bogota') } },
      ],
    });
    fixture = TestBed.createComponent(OrderReturnDecisionsComponent);
    fixture.componentRef.setInput('orderId', 3);
    fixture.componentRef.setInput('canAct', true);
    await fixture.whenStable();
  }
  const text = () => (fixture.nativeElement as HTMLElement).textContent ?? '';
  const tap = async (id: string) => {
    fixture.nativeElement.querySelector(`[data-testid="${id}"] button`).click();
    await fixture.whenStable();
  };

  it('no ocupa espacio si el pedido no tiene devoluciones', async () => {
    await open([]);
    expect(text().trim()).toBe('');
  });

  it('dice qué se decidió, el motivo, quién y cuándo', async () => {
    await open([row({ decision: 'customer_assumes', replacement_status: null, inventory_action: 'no_return' })]);
    expect(text()).toContain('2 × Vaso');
    expect(text()).toContain('Lo asumió el cliente');
    expect(text()).toContain('Llegó roto · se lo quedó el cliente');
    expect(text()).toContain('Ana Ríos');
    expect(text()).toContain('2026');
    expect(fixture.nativeElement.querySelector('[data-testid="return-deliver"]')).toBeNull();
  });

  it('entrega lo que quedó por reponer con un toque', async () => {
    await open([row()]);
    await tap('return-deliver');
    expect(orders.deliverReplacement).toHaveBeenCalledOnceWith('3', 5, []);
    expect(text()).toContain('Se repuso');
  });

  it('con serial, primero se elige cuál se entrega', async () => {
    await open([row({ quantity: 1 })], {
      is_serialized: true, serials_per_unit: 1, available_serials: [{ id: 40, serial_number: 'SN-40' }],
    });
    await tap('return-deliver');
    expect(orders.deliverReplacement).not.toHaveBeenCalled();
    fixture.componentInstance.toggle(40, 1);
    const pick = fixture.componentInstance.picking()!;
    fixture.componentInstance.run(pick.row, fixture.componentInstance.picked());
    expect(orders.deliverReplacement).toHaveBeenCalledOnceWith('3', 5, [40]);
  });

  it('quitar lo pendiente pide confirmar', async () => {
    await open([row()]);
    confirm.and.resolveTo(false);
    await tap('return-cancel');
    expect(orders.cancelReplacement).not.toHaveBeenCalled();
    confirm.and.resolveTo(true);
    await tap('return-cancel');
    expect(orders.cancelReplacement).toHaveBeenCalledOnceWith('3', 5);
  });

  it('si falla la lectura conserva lo pendiente, lo dice y deja reintentar', async () => {
    await open([row()]);
    orders.getReturnDecisions.and.returnValue(throwError(() => new Error('sin red')));
    fixture.componentRef.setInput('tick', 1);
    await fixture.whenStable();
    expect(text()).toContain('No se pudo actualizar.');
    expect(fixture.nativeElement.querySelector('[data-testid="return-deliver"]')).not.toBeNull();

    // Otro pedido: no se muestra lo del anterior.
    fixture.componentRef.setInput('orderId', 4);
    await fixture.whenStable();
    expect(text()).toContain('No se pudo cargar.');
    expect(text()).not.toContain('Vaso');

    orders.getReturnDecisions.and.returnValue(of([]));
    await tap('return-retry');
    expect(text().trim()).toBe('');
  });

  it('cada decisión tiene su nombre', () => {
    const name = (decision: string, replacement_status: string | null = null, state = 'completed') =>
      returnDecisionLabel({ decision, replacement_status, refunds: { state } } as never);
    expect(new Set([
      name('refund'), name('partial_refund'), name('store_credit'), name('customer_assumes'),
      name('replace', 'pending'), name('replace', 'delivered'), name('replace', 'cancelled'),
    ]).size).toBe(7);
    expect(name('refund', null, 'processing')).toBe('Dinero en proceso');
    expect(name('refund', null, 'failed')).toBe('El dinero no salió');
    expect(returnDecisionLabel({ decision: 'partial_refund', replacement_status: null, refunds: null }))
      .toBe('El dinero no salió');
  });
});
