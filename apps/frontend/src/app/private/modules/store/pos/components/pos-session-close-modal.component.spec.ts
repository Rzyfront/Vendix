import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { PosSessionCloseModalComponent } from './pos-session-close-modal.component';
import { CashSessionPendingOrder, PosCashRegisterService } from '../services/pos-cash-register.service';
import { CashSessionReportPrintService } from '../services/cash-session-report-print.service';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { PaymentMethodsService } from '../../settings/payments/services/payment-methods.service';

/**
 * QUI-920 (devuelto por QA, H1/H2): una orden anulada nunca se puede
 * seleccionar para «Completar» y los textos del aviso respetan el plural.
 */
describe('PosSessionCloseModalComponent — órdenes pendientes (QUI-920)', () => {
  let component: PosSessionCloseModalComponent;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [PosSessionCloseModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: PosCashRegisterService, useValue: {} },
        { provide: CashSessionReportPrintService, useValue: {} },
        { provide: ToastService, useValue: { warning: () => undefined, error: () => undefined } },
        { provide: PaymentMethodsService, useValue: {} },
      ],
    })
      .overrideComponent(PosSessionCloseModalComponent, {
        set: { template: '', imports: [] },
      })
      .compileComponents();

    component = TestBed.createComponent(PosSessionCloseModalComponent).componentInstance;
  });

  const order = (state: string, version: string | null = '2026-12-03T10:00:00.000Z'): CashSessionPendingOrder => ({
    id: 1,
    order_number: 'POS-2026-0034',
    state,
    remaining_balance: 8000,
    reasons: ['balance'],
    version,
    fingerprint: 'f'.repeat(64),
  });

  const checkboxEvent = () => {
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.checked = true;
    return { event: { currentTarget: input } as unknown as Event, input };
  };

  it('no permite seleccionar una orden cancelada o reembolsada', () => {
    expect(component.isPendingOrderSelectable(order('cancelled'))).toBeFalse();
    expect(component.isPendingOrderSelectable(order('refunded'))).toBeFalse();
    expect(component.isPendingOrderSelectable(order('finished'))).toBeTrue();
    expect(component.isPendingOrderSelectable(order('processing', null))).toBeFalse();

    const { event, input } = checkboxEvent();
    component.onPendingSelectionChange(event, order('cancelled'));
    expect(input.checked).toBeFalse();
    expect(component.selectedPendingOrders().length).toBe(0);
  });

  it('sigue permitiendo seleccionar una orden finalizada con saldo', () => {
    const { event } = checkboxEvent();
    component.onPendingSelectionChange(event, order('finished'));
    expect(component.selectedPendingOrders().length).toBe(1);
  });

  it('usa singular con 1 y plural con el resto', () => {
    expect(component.pluralOrders(1, 'orden pendiente', 'órdenes pendientes')).toBe('1 orden pendiente');
    expect(component.pluralOrders(3, 'orden pendiente', 'órdenes pendientes')).toBe('3 órdenes pendientes');
    expect(component.pluralOrders(1, 'orden seleccionada', 'órdenes seleccionadas')).toBe('1 orden seleccionada');
    expect(component.pluralOrders(1, 'orden', 'órdenes')).toBe('1 orden');
    expect(component.pluralOrders(0, 'orden', 'órdenes')).toBe('0 órdenes');
  });
});
