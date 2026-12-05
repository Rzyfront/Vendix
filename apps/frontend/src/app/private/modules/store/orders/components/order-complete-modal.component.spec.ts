import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of } from 'rxjs';
import {
  OrderCompleteModalComponent,
  OrderCompletionSummary,
} from './order-complete-modal.component';
import { ShippingMethodsService } from '../../settings/shipping/services/shipping-methods.service';
import { PaymentMethodsService } from '../../settings/payments/services/payment-methods.service';

/**
 * M1 (review del release #1505, viene de #1480/QUI-576) — venta a un cliente
 * agente retenedor: se cobró el neto y la retención salda el resto. El modal
 * de completar no debe pedir cobrar la retención y muestra el neto recibido
 * aparte de la retención.
 */
describe('OrderCompleteModalComponent — retención practicada por el cliente (M1)', () => {
  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [OrderCompleteModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: ShippingMethodsService, useValue: { getStoreShippingMethods: () => of([]) } },
        { provide: PaymentMethodsService, useValue: {} },
      ],
    })
      .overrideComponent(OrderCompleteModalComponent, {
        set: { template: '', imports: [] },
      })
      .compileComponents();
  });

  function setup(order: Partial<OrderCompletionSummary>): OrderCompleteModalComponent {
    const fixture = TestBed.createComponent(OrderCompleteModalComponent);
    fixture.componentRef.setInput('order', {
      id: 1,
      order_number: 'ORD-1',
      state: 'processing',
      grand_total: 100000,
      payment_form: '1',
      ...order,
    });
    fixture.detectChanges();
    return fixture.componentInstance;
  }

  it('saldada con retención: saldo 0, neto recibido y retención por separado', () => {
    const component = setup({
      remaining_balance: 2500,
      payments: [{ state: 'succeeded', amount: '97500.00', withheld_amount: '2500.00' }],
    });
    expect(component.balance()).toBe(0);
    expect(component.settledPaymentTotal()).toBe(97500);
    expect(component.settledWithheldTotal()).toBe(2500);
  });

  it('retención parcial: el saldo es el persistido por el backend', () => {
    const component = setup({
      remaining_balance: 50000,
      payments: [{ state: 'succeeded', amount: 47500, withheld_amount: 2500 }],
    });
    expect(component.balance()).toBe(50000);
  });

  it('sin retención: igual que antes', () => {
    const component = setup({
      remaining_balance: 2500,
      payments: [{ state: 'succeeded', amount: 97500 }],
    });
    expect(component.balance()).toBe(2500);
    expect(component.settledPaymentTotal()).toBe(97500);
    expect(component.settledWithheldTotal()).toBe(0);
  });

  it('QUI-920 H3: muestra «Cancelada» y «Reembolsada» en español', () => {
    expect(setup({ state: 'cancelled' }).stateLabel()).toBe('Cancelada');
    expect(setup({ state: 'refunded' }).stateLabel()).toBe('Reembolsada');
  });

  it('QUI-920 H2: resumen del proceso en singular con 1 y plural con el resto', () => {
    const fixture = TestBed.createComponent(OrderCompleteModalComponent);
    fixture.componentRef.setInput('completed', 1);
    fixture.componentRef.setInput('failures', ['POS-1: falta pago']);
    const component = fixture.componentInstance;
    expect(component.completedSummaryText()).toBe('1 orden finalizada');
    expect(component.failuresSummaryText()).toBe('1 orden quedó pendiente');

    fixture.componentRef.setInput('completed', 2);
    fixture.componentRef.setInput('failures', ['a', 'b']);
    expect(component.completedSummaryText()).toBe('2 órdenes finalizadas');
    expect(component.failuresSummaryText()).toBe('2 órdenes quedaron pendientes');
  });
});
