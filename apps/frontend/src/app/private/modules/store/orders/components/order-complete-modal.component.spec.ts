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

  describe('QUI-1160 pulido — rótulo «Sin costo» solo para órdenes de $0 de servicios', () => {
    const service = { products: { product_type: 'service' } };
    const physical = { products: { product_type: 'physical' } };
    const paymentStep = (c: OrderCompleteModalComponent) =>
      c.workflowSteps().find((step) => step.key === 'payment')!;

    it('orden de $0 solo de servicios: «Sin costo»', () => {
      const c = setup({ grand_total: '0.00', order_items: [service] });
      expect(c.isFreeServiceOrder()).toBe(true);
      expect(paymentStep(c).label).toBe('Sin costo');
      expect(paymentStep(c).detail).toBe('Orden de $0: no requiere cobro');
    });

    it('orden de producto con cupón del 100 %: rótulo de antes, no «Sin costo»', () => {
      const c = setup({ grand_total: 0, order_items: [physical] });
      expect(c.isFreeServiceOrder()).toBe(false);
      expect(paymentStep(c).label).toBe('Pago registrado');
      expect(paymentStep(c).detail).toBe('El pago ya está registrado');
    });

    it('orden mixta, sin líneas cargadas o con valor: no es «Sin costo»', () => {
      expect(setup({ grand_total: 0, order_items: [service, physical] }).isFreeServiceOrder()).toBe(false);
      expect(setup({ grand_total: 0 }).isFreeServiceOrder()).toBe(false);
      expect(setup({ grand_total: 0, order_items: [{}] }).isFreeServiceOrder()).toBe(false);
      expect(setup({ grand_total: 35000, order_items: [service] }).isFreeServiceOrder()).toBe(false);
    });

    it('un producto cancelado no impide el «Sin costo» del servicio vivo', () => {
      const c = setup({
        grand_total: 0,
        order_items: [service, { ...physical, cancelled_at: '2026-12-05T10:00:00Z' }],
      });
      expect(c.isFreeServiceOrder()).toBe(true);
    });
  });

  describe('QUI-1368 — la orden se relee con la ventana abierta', () => {
    const base = {
      id: 1, order_number: 'ORD-1', state: 'processing', grand_total: 100000, remaining_balance: 100000,
      payment_form: '1', delivery_type: 'home_delivery', shipping_method_id: 3, shipping_cost: 0, payments: [],
      order_items: [{ delivered_at: null }],
    };

    function open() {
      const fixture = TestBed.createComponent(OrderCompleteModalComponent);
      fixture.componentRef.setInput('paymentMethods', [{ id: 9, display_name: 'Efectivo', state: 'enabled' }]);
      const reread = (over: object = {}) => {
        fixture.componentRef.setInput('order', { ...base, ...over });
        fixture.detectChanges();
      };
      fixture.componentRef.setInput('isOpen', true);
      reread();
      const c = fixture.componentInstance;
      c.paymentMethodId.set('9');
      c.reference.set('REF-1');
      c.carrier.set('Servientrega');
      c.trackingNumber.set('GUIA-1');
      c.shippingNotes.set('Portería');
      c.confirmDelivery.set(true);
      c.deliveredTo.set('Ana');
      return { c, reread, fixture };
    }
    const typed = (c: OrderCompleteModalComponent) => [
      c.paymentMethodId(), c.reference(), c.carrier(), c.trackingNumber(), c.shippingNotes(), c.deliveredTo(),
    ];
    const kept = ['9', 'REF-1', 'Servientrega', 'GUIA-1', 'Portería', 'Ana'];

    it('conserva lo escrito', () => {
      const { c, reread } = open();
      reread();
      expect(typed(c)).toEqual(kept);
      expect(c.confirmDelivery()).toBeTrue();
      expect(c.amount()).toBe(100000);
    });

    it('si cambió el saldo, el monto se pone al día y lo demás se conserva', () => {
      const { c, reread } = open();
      reread({ grand_total: 120000, remaining_balance: 120000 });
      expect(c.amount()).toBe(120000);
      expect(typed(c)).toEqual(kept);
      expect(c.canSubmit()).toBeTrue();
    });

    it('si otro equipo asigna el envío sin costo, el monto deja de sumar el valor escrito', () => {
      const { c, reread } = open();
      reread({ shipping_method_id: null });
      c.shippingMethodId.set(4);
      c.onShippingCostChange(5000);
      expect(c.amount()).toBe(105000);
      reread({ shipping_method_id: null });
      expect(c.amount()).toBe(105000);
      reread();
      expect(c.amount()).toBe(100000);
      expect(c.canSubmit()).toBeTrue();
      expect(typed(c)).toEqual(kept);
    });

    it('si vuelve a faltar la entrega, no queda confirmada sola', () => {
      const { c, reread } = open();
      reread({ order_items: [{ delivered_at: '2026-12-23T10:00:00Z' }] });
      reread({ order_items: [{ delivered_at: '2026-12-23T10:00:00Z' }, { delivered_at: null }] });
      expect(c.confirmDelivery()).toBeFalse();
    });

    it('otra orden, o cerrar y volver a abrir, empieza en blanco', () => {
      const { c, reread, fixture } = open();
      reread({ id: 2 });
      expect(typed(c)).toEqual(['', '', '', '', '', '']);
      c.reference.set('REF-2');
      fixture.componentRef.setInput('isOpen', false);
      fixture.detectChanges();
      fixture.componentRef.setInput('isOpen', true);
      fixture.detectChanges();
      expect(c.reference()).toBe('');
    });
  });
});
