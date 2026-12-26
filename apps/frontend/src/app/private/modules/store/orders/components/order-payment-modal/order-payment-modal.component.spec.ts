import { provideZonelessChangeDetection, signal } from '@angular/core';
import { provideHttpClient } from '@angular/common/http';
import { TestBed } from '@angular/core/testing';
import type { PaymentSubmit } from '../../../../../../shared/components';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { OrderPaymentModalComponent } from './order-payment-modal.component';
import type { Payment } from '../../interfaces/order.interface';
import { of, Subject } from 'rxjs';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency';
import { ServiceStationsService } from '../../../reservations/components/service-stations/service-stations.service';

describe('OrderPaymentModalComponent credit abonos', () => {
  const payment = (amount: number): PaymentSubmit => ({
    amount,
    storePaymentMethodId: 2,
    methodType: 'bank_transfer',
    mode: 'contado',
    method: {
      id: '2',
      name: 'Transferencia',
      type: 'bank_transfer',
      icon: 'banknote',
      enabled: true,
    },
  });

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [OrderPaymentModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: StoreSettingsFacade, useValue: { tipPolicy: signal(null), pos: signal(null) } },
      ],
    })
      .overrideComponent(OrderPaymentModalComponent, {
        set: { template: '', imports: [] },
      })
      .compileComponents();
  });

  it('blocks an excess abono locally, but accepts the exact outstanding amount', () => {
    const fixture = TestBed.createComponent(OrderPaymentModalComponent);
    fixture.componentRef.setInput('isCreditOrder', true);
    fixture.componentRef.setInput('remainingBalance', 18000);
    fixture.detectChanges();
    const component = fixture.componentInstance;
    const emitted: PaymentSubmit[] = [];
    component.paymentSubmitted.subscribe((value) => emitted.push(value));

    expect(component.creditAmountExceedsBalance(18000.01)).toBeTrue();
    component.submitPayment(payment(18000.01));
    expect(emitted).toHaveSize(0);
    component.submitPayment(payment(18000));
    expect(emitted).toHaveSize(1);
    expect(emitted[0].amount).toBe(18000);
    fixture.destroy();
  });

  it('QUI-1362: al volver a cobrar, la propina que trae la orden se reemplaza (no en crédito)', () => {
    const fixture = TestBed.createComponent(OrderPaymentModalComponent);
    fixture.componentRef.setInput('order', { id: 5, grand_total: 110000, tip_amount: '10000.00', payments: [] });
    fixture.detectChanges();
    const replaceable = () => (fixture.componentInstance as unknown as { replaceableTip: () => number }).replaceableTip();
    expect(replaceable()).toBe(10000);
    // Con abonos vigentes puede estar pagada; en una cuenta `draft` (estaciones), no.
    fixture.componentRef.setInput('manualPaymentPending', true);
    expect(replaceable()).toBe(0);
    fixture.componentRef.setInput('order', { id: 5, state: 'draft', grand_total: 110000, tip_amount: '10000.00', payments: [] });
    expect(replaceable()).toBe(10000);
    fixture.componentRef.setInput('isCreditOrder', true);
    expect(replaceable()).toBe(0);
    fixture.destroy();
  });

  it('does not fall back to the grand total once a credit is fully paid', () => {
    const fixture = TestBed.createComponent(OrderPaymentModalComponent);
    fixture.componentRef.setInput('isCreditOrder', true);
    fixture.componentRef.setInput('remainingBalance', 0);
    fixture.detectChanges();
    expect(fixture.componentInstance.chargeAmount()).toBe(0);
    expect(fixture.componentInstance.creditAmountExceedsBalance(1)).toBeTrue();
    fixture.destroy();
  });

  it('QUI-1287: aparta del saldo el pago en línea por confirmar y no deja cobrarlo dos veces', () => {
    const fixture = TestBed.createComponent(OrderPaymentModalComponent);
    fixture.componentRef.setInput('isCreditOrder', true);
    fixture.componentRef.setInput('remainingBalance', 100000);
    fixture.componentRef.setInput('order', {
      id: 5,
      customer_id: 77,
      payments: [
        { state: 'pending', amount: 30000, gateway_response: { credit_payment_leg: true } },
      ],
    });
    fixture.detectChanges();
    const component = fixture.componentInstance;
    expect(component.pendingOnlineAbono()).toBe(30000);
    expect(component.creditBalance()).toBe(70000);
    expect(component.creditAmountExceedsBalance(70001)).toBeTrue();
    expect(component.creditAmountExceedsBalance(70000)).toBeFalse();
    expect(component.abonoCustomer()).toEqual({ id: 77 });

    fixture.componentRef.setInput('isCreditOrder', false);
    fixture.detectChanges();
    expect(component.creditBalance()).toBe(100000);
    expect(component.abonoCustomer()).toBeNull();
    fixture.destroy();
  });

  it('does not apply the credit cap to a contado payment', () => {
    const fixture = TestBed.createComponent(OrderPaymentModalComponent);
    fixture.componentRef.setInput('isCreditOrder', false);
    fixture.componentRef.setInput('remainingBalance', 100);
    fixture.detectChanges();
    const emitted: PaymentSubmit[] = [];
    fixture.componentInstance.paymentSubmitted.subscribe((value) => emitted.push(value));
    expect(fixture.componentInstance.creditAmountExceedsBalance(200)).toBeFalse();
    fixture.componentInstance.submitPayment(payment(200));
    expect(emitted).toHaveSize(1);
    fixture.destroy();
  });
});

describe('OrderPaymentModalComponent Fase 2 (paso 8) — cobro manual', () => {
  const payment = (amount: number): PaymentSubmit => ({
    amount,
    storePaymentMethodId: 1,
    methodType: 'cash',
    mode: 'contado',
    method: {
      id: '1',
      name: 'Efectivo',
      type: 'cash',
      icon: 'banknote',
      enabled: true,
    },
  });

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [OrderPaymentModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: StoreSettingsFacade, useValue: { tipPolicy: signal(null), pos: signal(null) } },
      ],
    })
      .overrideComponent(OrderPaymentModalComponent, {
        set: { template: '', imports: [] },
      })
      .compileComponents();
  });

  function setup(
    remaining: number,
    grandTotal: number,
    payments: Array<Pick<Payment, 'state' | 'amount' | 'withheld_amount'>> = [],
  ): OrderPaymentModalComponent {
    const fixture = TestBed.createComponent(OrderPaymentModalComponent);
    fixture.componentRef.setInput('isCreditOrder', false);
    fixture.componentRef.setInput('manualPaymentPending', true);
    fixture.componentRef.setInput('remainingBalance', remaining);
    fixture.componentRef.setInput('order', { grand_total: grandTotal, payments } as never);
    fixture.detectChanges();
    return fixture.componentInstance;
  }

  it('sugiere el saldo, bloquea el exceso y deja pasar el parcial', () => {
    const component = setup(100000, 100000);
    expect(component.chargeAmount()).toBe(100000);
    expect(component.collectorRemaining()).toBe(100000);
    expect(component.manualAmountExceedsBalance(100000.01)).toBeTrue();
    expect(component.manualAmountExceedsBalance(100000)).toBeFalse();
    expect(component.manualAmountExceedsBalance(60000)).toBeFalse();
    expect(component.manualRemainingAfter(60000)).toBe(40000);
    expect(component.manualRemainingAfter(100000)).toBe(0);
    expect(component.submitLabel()).toBe('Registrar Pago');

    const emitted: PaymentSubmit[] = [];
    component.paymentSubmitted.subscribe((value) => emitted.push(value));
    component.submitPayment(payment(100000.01));
    expect(emitted).toHaveSize(0);
    component.submitPayment(payment(60000));
    expect(emitted).toHaveSize(1);
    expect(emitted[0].amount).toBe(60000);
  });

  it('cae al gran total cuando el saldo aún no está computado', () => {
    const component = setup(0, 85000);
    expect(component.chargeAmount()).toBe(85000);
    expect(component.collectorRemaining()).toBe(85000);
    expect(component.manualAmountExceedsBalance(85001)).toBeTrue();
    expect(component.manualAmountExceedsBalance(85000)).toBeFalse();
  });

  it('acota el saldo previo a cancelar y bloquea el envío del monto viejo', () => {
    const component = setup(156000, 38000, [{ state: 'pending', amount: 156000 }]);
    expect(component.chargeAmount()).toBe(38000);
    expect(component.collectorRemaining()).toBe(38000);
    expect(component.manualAmountExceedsBalance(38000.01)).toBeTrue();
    expect(component.manualRemainingAfter(10000)).toBe(28000);

    const emitted: PaymentSubmit[] = [];
    component.paymentSubmitted.subscribe((value) => emitted.push(value));
    component.submitPayment(payment(156000));
    expect(emitted).toHaveSize(0);
    component.submitPayment(payment(38000));
    expect(emitted).toHaveSize(1);
    expect(emitted[0].amount).toBe(38000);
  });

  it('descuenta todos los estados liquidados e ignora las promesas de pago', () => {
    const component = setup(156000, 38000, [
      { state: 'succeeded', amount: 10000 },
      { state: 'captured', amount: 5000 },
      { state: 'partially_refunded', amount: 2000 },
      { state: 'refunded', amount: 1000 },
      { state: 'pending', amount: 156000 },
      { state: 'authorized', amount: 156000 },
      { state: 'failed', amount: 156000 },
      { state: 'cancelled', amount: 156000 },
    ]);
    expect(component.chargeAmount()).toBe(20000);
    expect(component.collectorRemaining()).toBe(20000);
  });

  it('QUI-1376: lo que la ruta no entregó no se cobra con el datáfono', () => {
    const component = setup(0, 100000, [
      {
        state: 'pending',
        amount: 60000,
        gateway_response: { route_undelivered: [{ stop_id: 1, amount: 40000 }] },
      } as never,
    ]);
    expect(component.chargeAmount()).toBe(60000);
    expect(component.manualAmountExceedsBalance(100000)).toBeTrue();
  });

  it('usa el saldo real con centavos si el saldo persistido aún no está computado', () => {
    const component = setup(0, 38000.01, [{ state: 'succeeded', amount: 10000.02 }]);
    expect(component.chargeAmount()).toBe(27999.99);
    expect(component.collectorRemaining()).toBe(27999.99);
  });

  it('M1 — la retención practicada por el cliente salda la orden: no se sugiere cobrarla', () => {
    // Venta de 100.000 a un agente retenedor: cobró 97.500 netos y retuvo 2.500.
    const saldada = setup(2500, 100000, [
      { state: 'succeeded', amount: 97500, withheld_amount: '2500.00' },
    ]);
    expect(saldada.chargeAmount()).toBe(0);
    expect(saldada.collectorRemaining()).toBe(0);

    // Abono parcial con retención: solo queda lo que falta tras neto + retención.
    const parcial = setup(0, 100000, [
      { state: 'succeeded', amount: 47500, withheld_amount: 2500 },
    ]);
    expect(parcial.chargeAmount()).toBe(50000);
  });

  it('conserva un saldo persistido menor al máximo real', () => {
    expect(setup(12000, 38000).chargeAmount()).toBe(12000);
  });

  it('no vuelve a sugerir cobro cuando los pagos ya cubren el total', () => {
    const component = setup(156000, 38000, [{ state: 'captured', amount: 40000 }]);
    expect(component.chargeAmount()).toBe(0);
    expect(component.collectorRemaining()).toBe(0);
    expect(component.manualAmountExceedsBalance(1)).toBeTrue();
  });

  it('recalcula la sugerencia cuando el total cambia después de cancelar un ítem', () => {
    const fixture = TestBed.createComponent(OrderPaymentModalComponent);
    fixture.componentRef.setInput('manualPaymentPending', true);
    fixture.componentRef.setInput('remainingBalance', 156000);
    fixture.componentRef.setInput('order', { grand_total: 156000 });
    fixture.detectChanges();
    expect(fixture.componentInstance.chargeAmount()).toBe(156000);

    fixture.componentRef.setInput('order', { grand_total: 38000 });
    fixture.detectChanges();
    expect(fixture.componentInstance.chargeAmount()).toBe(38000);
    fixture.destroy();
  });

  it('mantiene intacto el saldo de crédito aunque supere el total sin intereses', () => {
    const fixture = TestBed.createComponent(OrderPaymentModalComponent);
    fixture.componentRef.setInput('isCreditOrder', true);
    fixture.componentRef.setInput('remainingBalance', 156000);
    fixture.componentRef.setInput('order', { grand_total: 38000 });
    fixture.detectChanges();
    expect(fixture.componentInstance.chargeAmount()).toBe(156000);
    expect(fixture.componentInstance.collectorRemaining()).toBe(156000);
    fixture.destroy();
  });

  it('QUI-1360: de contado con un cobro anulado muestra solo lo que falta', () => {
    const fixture = TestBed.createComponent(OrderPaymentModalComponent);
    const show = (remaining: number, grandTotal: number, payments: Array<Pick<Payment, 'state' | 'amount'>>) => {
      fixture.componentRef.setInput('remainingBalance', remaining);
      fixture.componentRef.setInput('order', { grand_total: grandTotal, payments } as never);
      fixture.detectChanges();
      return fixture.componentInstance.chargeAmount();
    };
    const voided = { state: 'cancelled', amount: 40000 } as const;
    expect(show(40000, 100000, [{ state: 'succeeded', amount: 60000 }, voided])).toBe(40000);
    // Devueltos 50.000 antes de entregar: la tienda conserva 10.000 de 50.000.
    expect(show(40000, 50000, [{ state: 'partially_refunded', amount: 60000 }, voided])).toBe(40000);
    // Sin dinero vigente, o sin saldo informado (POS), sigue el total.
    expect(show(100000, 100000, [voided])).toBe(100000);
    expect(show(0, 100000, [{ state: 'succeeded', amount: 60000 }])).toBe(100000);
    fixture.destroy();
  });

  it('un cobro devuelto sin quitar productos se vuelve a cobrar', () => {
    const fixture = TestBed.createComponent(OrderPaymentModalComponent);
    fixture.componentRef.setInput('remainingBalance', 70000);
    fixture.componentRef.setInput('order', {
      grand_total: 100000,
      payments: [{ id: 1, state: 'succeeded', amount: 30000 }, { id: 2, state: 'succeeded', amount: 30000 }],
      refunds: [{ state: 'completed', amount: 30000, payment_id: 1, refund_items: [] }],
    } as never);
    for (const manual of [false, true]) {
      fixture.componentRef.setInput('manualPaymentPending', manual);
      fixture.detectChanges();
      expect(fixture.componentInstance.chargeAmount()).toBe(70000);
    }
    fixture.destroy();
  });

  it('no vuelve a cobrar lo que la ruta condonó por no entregado', () => {
    const fixture = TestBed.createComponent(OrderPaymentModalComponent);
    const order = {
      grand_total: 130000,
      written_off_amount: 30000,
      payments: [{ id: 1, state: 'succeeded', amount: 30000 }, { id: 2, state: 'succeeded', amount: 70000 }],
      refunds: [{ state: 'completed', amount: 30000, payment_id: 1, refund_items: [] }],
    };
    const show = (extra: object, remaining: number) => {
      fixture.componentRef.setInput('remainingBalance', remaining);
      fixture.componentRef.setInput('order', { ...order, ...extra } as never);
      fixture.detectChanges();
      return fixture.componentInstance.chargeAmount();
    };
    expect(show({}, 30000)).toBe(30000);
    // Sin condonación, un saldo guardado viejo no baja lo que se cobra.
    expect(show({ written_off_amount: 0 }, 30000)).toBe(60000);
    // Con datáfono el mismo valor viene además en el pago: se resta una sola vez.
    const gateway_response = { route_undelivered: [{ stop_id: 1, amount: 30000 }] };
    expect(show({ refunds: [], payments: [{ id: 3, state: 'cancelled', amount: 0, gateway_response }] }, 0)).toBe(100000);
    fixture.destroy();
  });

  it('no aplica el tope manual fuera del contexto manual', () => {
    const fixture = TestBed.createComponent(OrderPaymentModalComponent);
    fixture.componentRef.setInput('isCreditOrder', false);
    fixture.componentRef.setInput('manualPaymentPending', false);
    fixture.componentRef.setInput('remainingBalance', 100);
    fixture.detectChanges();
    const component = fixture.componentInstance;
    expect(component.manualAmountExceedsBalance(200)).toBeFalse();
    expect(component.submitLabel()).toBe('Cobrar');
    fixture.destroy();
  });
});

describe('OrderPaymentModalComponent — QUI-1169 r2 held anticipo', () => {
  let stations: jasmine.SpyObj<{ getSession: (id: number) => unknown }>;

  beforeEach(async () => {
    stations = jasmine.createSpyObj('ServiceStationsService', ['getSession']);
    await TestBed.configureTestingModule({
      imports: [OrderPaymentModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: StoreSettingsFacade, useValue: { tipPolicy: signal(null), pos: signal(null) } },
        { provide: ServiceStationsService, useValue: stations },
      ],
    })
      .overrideComponent(OrderPaymentModalComponent, { set: { template: '', imports: [] } })
      .compileComponents();
  });

  const create = (inputs: Record<string, unknown>) => {
    const fixture = TestBed.createComponent(OrderPaymentModalComponent);
    for (const [key, value] of Object.entries(inputs)) fixture.componentRef.setInput(key, value);
    fixture.detectChanges();
    return fixture;
  };

  it('charges the balance net of the anticipo given by the host, without the abono mode', () => {
    const fixture = create({ isOpen: true, order: { id: 9, grand_total: 500000, payments: [] }, heldDeposit: 200000 });
    const c = fixture.componentInstance;
    expect(c.chargeAmount()).toBe(300000);
    expect(c.collectorRemaining()).toBeUndefined();
    expect(c.submitLabel()).toBe('Cobrar');
    expect(c.depositCoversAll()).toBeFalse();
    expect(stations.getSession).not.toHaveBeenCalled();
    fixture.destroy();
  });

  it('with the anticipo covering the whole account shows balance 0 and blocks «Cobrar»', () => {
    const fixture = create({ isOpen: true, order: { id: 9, grand_total: 300000, payments: [] }, heldDeposit: 300000 });
    const c = fixture.componentInstance;
    const emitted: unknown[] = [];
    c.paymentSubmitted.subscribe((v) => emitted.push(v));
    expect(c.chargeAmount()).toBe(0);
    expect(c.depositCoversAll()).toBeTrue();
    expect(c.submitLabel()).toBe('Sin saldo por cobrar');
    c.submitPayment({ amount: 300000 } as never);
    expect(emitted.length).toBe(0);
    fixture.destroy();
  });

  it('Orders/POS: reads the anticipo of the order session and shows it as already paid', () => {
    stations.getSession.and.returnValue(
      of({
        order_id: 9,
        settled_at: null,
        charge: { deposit_held: 200000, lines: [{ order_id: null, label: 'Anticipo', method: 'Efectivo', amount: 200000, pending: true }] },
      }),
    );
    const fixture = create({ isOpen: true, order: { id: 9, service_session_id: 30, grand_total: 500000, payments: [] } });
    const c = fixture.componentInstance;
    expect(stations.getSession).toHaveBeenCalledOnceWith(30);
    expect(c.chargeAmount()).toBe(300000);
    expect(c.effectivePaidLines()).toEqual([{ label: 'Anticipo', method: 'Efectivo', amount: 200000 }]);
    fixture.destroy();
  });

  it('no regression: an order without session charges its total and never asks for a session', () => {
    const fixture = create({ isOpen: true, order: { id: 9, grand_total: 500000, payments: [] } });
    expect(fixture.componentInstance.chargeAmount()).toBe(500000);
    expect(fixture.componentInstance.effectivePaidLines()).toEqual([]);
    expect(stations.getSession).not.toHaveBeenCalled();
    fixture.destroy();
  });

  it('r3: blocks confirming while the session anticipo is read, and after a failed read', () => {
    const pending = new Subject<unknown>();
    stations.getSession.and.returnValue(pending);
    const fixture = create({ isOpen: true, order: { id: 9, service_session_id: 30, grand_total: 500000, payments: [] } });
    const c = fixture.componentInstance;
    const emitted: unknown[] = [];
    c.paymentSubmitted.subscribe((v) => emitted.push(v));
    expect(c.sessionChargeStatus()).toBe('loading');
    c.submitPayment({ amount: 500000 } as never);
    expect(emitted.length).toBe(0);
    pending.error(new Error('network'));
    expect(c.sessionChargeStatus()).toBe('error');
    c.submitPayment({ amount: 500000 } as never);
    expect(emitted.length).toBe(0);
    fixture.destroy();
  });

  it('no regression: an order without session confirms without waiting for any read', () => {
    const fixture = create({ isOpen: true, order: { id: 9, grand_total: 500000, payments: [] } });
    const c = fixture.componentInstance;
    const emitted: unknown[] = [];
    c.paymentSubmitted.subscribe((v) => emitted.push(v));
    expect(c.depositLookupBlocks()).toBeFalse();
    c.submitPayment({ amount: 500000 } as never);
    expect(emitted.length).toBe(1);
    fixture.destroy();
  });

  it('r4: a role without access to the session (403) can still charge, with a notice and no discount', () => {
    const denied = new Subject<unknown>();
    stations.getSession.and.returnValue(denied);
    const fixture = create({ isOpen: true, order: { id: 9, service_session_id: 30, grand_total: 500000, payments: [] } });
    const c = fixture.componentInstance;
    const emitted: unknown[] = [];
    c.paymentSubmitted.subscribe((v) => emitted.push(v));
    denied.error({ status: 403 });
    expect(c.sessionChargeStatus()).toBe('forbidden');
    expect(c.depositLookupBlocks()).toBeFalse();
    expect(c.chargeAmount()).toBe(500000);
    c.submitPayment({ amount: 500000 } as never);
    expect(emitted.length).toBe(1);
    fixture.destroy();
  });

  it('r4: a credit abono of a session order defaults to the balance net of the anticipo', () => {
    stations.getSession.and.returnValue(of({ order_id: 9, settled_at: null, charge: { deposit_held: 20000, lines: [] } }));
    const fixture = create({
      isOpen: true,
      isCreditOrder: true,
      remainingBalance: 60000,
      order: { id: 9, service_session_id: 30, grand_total: 100000, payments: [] },
    });
    const c = fixture.componentInstance;
    expect(stations.getSession).toHaveBeenCalledOnceWith(30);
    expect(c.chargeAmount()).toBe(40000);
    expect(c.collectorRemaining()).toBe(40000);
    expect(c.creditAmountExceedsBalance(50000)).toBeTrue();
    fixture.destroy();
  });

  it('no regression: the separate rental order of the session is charged in full', () => {
    stations.getSession.and.returnValue(of({ order_id: 10, settled_at: null, charge: { deposit_held: 200000, lines: [] } }));
    const fixture = create({ isOpen: true, order: { id: 9, service_session_id: 30, grand_total: 500000, payments: [] } });
    expect(fixture.componentInstance.chargeAmount()).toBe(500000);
    fixture.destroy();
  });
});

/** QUI-1312: the method the customer agreed in the chat arrives chosen. */
describe('OrderPaymentModalComponent — método acordado en el chat', () => {
  const methods = [
    { id: 1, display_name: 'Efectivo', state: 'enabled', system_payment_method: { type: 'cash' } },
    { id: 7, display_name: 'Nequi', state: 'enabled', system_payment_method: { type: 'bank_transfer' } },
  ];

  function preferred(inputs: Record<string, unknown>) {
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      imports: [OrderPaymentModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: StoreSettingsFacade, useValue: { tipPolicy: signal(null), pos: signal(null) } },
      ],
    }).overrideComponent(OrderPaymentModalComponent, { set: { template: '', imports: [] } });
    const fixture = TestBed.createComponent(OrderPaymentModalComponent);
    fixture.componentRef.setInput('paymentMethods', methods);
    for (const [name, value] of Object.entries(inputs)) fixture.componentRef.setInput(name, value);
    return fixture.componentInstance.preferredMethod();
  }

  it('arrives chosen when paying the order', () => {
    expect(preferred({ agreedMethodId: 7 })).toEqual({ id: '7' });
    expect(preferred({ agreedMethodId: 7, manualPaymentPending: true })).toEqual({ id: '7' });
  });

  it('the pending online payment wins, with its bank account', () => {
    const pendingPayment = { store_payment_method_id: 7, bank_account_id: 4 };
    expect(preferred({ agreedMethodId: 1, manualPaymentPending: true, pendingPayment })).toEqual({
      id: '7',
      bankAccountId: 4,
    });
  });

  it('without a usable agreement the collector picks the usual method', () => {
    expect(preferred({})).toBeNull();
    expect(preferred({ agreedMethodId: 99, manualPaymentPending: true })).toBeNull();
    expect(preferred({ agreedMethodId: 7, isCreditOrder: true })).toBeNull();
  });
});

describe('OrderPaymentModalComponent — cuándo se ofrece «Pago Contra Entrega»', () => {
  const method = (id: string, type: string, processing_mode?: string) => ({
    id,
    display_name: type,
    state: 'enabled',
    system_payment_method: { type, processing_mode },
  });
  const offered = (order: Record<string, unknown>, credit = false) => {
    const fixture = TestBed.createComponent(OrderPaymentModalComponent);
    fixture.componentRef.setInput('order', { id: 5, grand_total: 595, payments: [], ...order });
    fixture.componentRef.setInput('isCreditOrder', credit);
    fixture.componentRef.setInput('paymentMethods', [
      method('1', 'cash', 'DIRECT'),
      method('2', 'bank_transfer', 'DIRECT'),
      // El catálogo del Punto de Venta no trae `processing_mode`.
      method('9', 'cash_on_delivery'),
    ]);
    fixture.detectChanges();
    const ids = fixture.componentInstance.collectorMethods().map((m) => m.id);
    fixture.destroy();
    return ids;
  };

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [OrderPaymentModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: StoreSettingsFacade, useValue: { tipPolicy: signal(null), pos: signal(null) } },
      ],
    })
      .overrideComponent(OrderPaymentModalComponent, { set: { template: '', imports: [] } })
      .compileComponents();
  });

  it('en un domicilio sin despachar, con o sin abono', () => {
    const abono = { state: 'succeeded', amount: 100 };
    expect(offered({ state: 'created', delivery_type: 'home_delivery' })).toEqual(['1', '2', '9']);
    expect(
      offered({ state: 'created', delivery_type: 'home_delivery', payments: [abono] }),
    ).toEqual(['1', '2', '9']);
  });

  it('no donde el servidor lo rechaza: recoger, mostrador, ya enviada o con un pago por confirmar', () => {
    const rejected = [
      { state: 'created', delivery_type: 'pickup' },
      { state: 'created', delivery_type: 'direct_delivery' },
      { state: 'shipped', delivery_type: 'home_delivery' },
      { state: 'pending_payment', delivery_type: 'home_delivery', payments: [{ state: 'pending' }] },
    ];
    for (const order of rejected) expect(offered(order)).toEqual(['1', '2']);
  });

  it('el abono a crédito conserva los métodos de siempre', () => {
    expect(offered({ state: 'pending_payment', payment_form: '2' }, true)).toEqual(['1', '2', '9']);
  });
});

/** V5 — junto al botón apagado se dice qué falta; la referencia nunca falta. */
describe('OrderPaymentModalComponent — qué falta para registrar el pago', () => {
  const methods = [
    { id: 1, display_name: 'Efectivo', state: 'enabled', system_payment_method: { type: 'cash' } },
    {
      id: 7,
      display_name: 'Transferencia Bancaria',
      state: 'enabled',
      system_payment_method: { type: 'bank_transfer' },
      custom_config: {
        accounts: [{ bank_account_id: 3, bank_name: 'Banco', account_number: '123' }],
      },
    },
  ];

  it('abono por transferencia: llega listo con su cuenta; nombra la cuenta si falta y nunca la referencia', async () => {
    TestBed.configureTestingModule({
      imports: [OrderPaymentModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        { provide: StoreSettingsFacade, useValue: { tipPolicy: signal(null), pos: signal(null) } },
        {
          provide: CurrencyFormatService,
          useValue: {
            currencySymbol: signal('$'),
            currencyDecimals: signal(0),
            currencyFormatStyle: signal('dot_comma'),
            loadCurrency: () => undefined,
            format: (v: number | null | undefined) => `$${Number(v ?? 0)}`,
          },
        },
      ],
    });
    const fixture = TestBed.createComponent(OrderPaymentModalComponent);
    const inputs = {
      isOpen: true,
      isCreditOrder: true,
      remainingBalance: 13000,
      paymentMethods: methods,
      order: { id: 5, customer_id: 77, grand_total: 18000, payments: [] },
    };
    for (const [name, value] of Object.entries(inputs)) fixture.componentRef.setInput(name, value);
    fixture.detectChanges();
    await fixture.whenStable();

    const hint = () =>
      document.querySelector('[data-testid="payment-missing"]')?.textContent?.trim() ?? null;
    const collector = (
      fixture.componentInstance as unknown as {
        collector: () => import('../../../../../../shared/components').PaymentCollectorComponent;
      }
    ).collector();

    expect(collector.selectedMethod()?.type).toBe('cash');
    expect(collector.canSubmit()).toBeTrue();
    expect(hint()).toBeNull();
    collector.selectMethod(collector.resolvedMethods().find((m) => m.type === 'bank_transfer')!);
    fixture.detectChanges();
    expect(collector.selectedBankAccountKey()).toBe('id:3');
    expect(collector.canSubmit()).toBeTrue();
    expect(hint()).toBeNull();
    collector.selectedBankAccountKey.set(null);
    fixture.detectChanges();
    expect(hint()).toBe('Selecciona la cuenta bancaria de destino.');

    // Cerrar y volver a abrir empieza de cero, otra vez con un método listo.
    fixture.componentRef.setInput('isOpen', false);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.componentRef.setInput('isOpen', true);
    fixture.detectChanges();
    await fixture.whenStable();
    expect(collector.selectedMethod()?.type).toBe('cash');
    expect(collector.canSubmit()).toBeTrue();
    fixture.destroy();
  });
});

/** T139 r1 — la propina de «Registrar Pago» se cobra: lo que dice el botón es lo que se envía. */
describe('OrderPaymentModalComponent — «Registrar Pago» con propina', () => {
  const methods = [
    { id: 1, display_name: 'Efectivo', state: 'enabled', system_payment_method: { type: 'cash' } },
    { id: 2, display_name: 'Tarjeta', state: 'enabled', system_payment_method: { type: 'card' } },
  ];
  type Collector = import('../../../../../../shared/components').PaymentCollectorComponent;
  const pos = signal<{ show_onscreen_keypad?: boolean } | null>(null);

  async function open(order: Record<string, unknown>, remainingBalance: number, extra: Record<string, unknown> = {}) {
    TestBed.configureTestingModule({
      imports: [OrderPaymentModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        {
          provide: StoreSettingsFacade,
          useValue: { tipPolicy: signal({ manualEnabled: true, suggested: null }), pos },
        },
        {
          provide: CurrencyFormatService,
          useValue: {
            currencySymbol: signal('$'),
            currencyDecimals: signal(0),
            currencyFormatStyle: signal('dot_comma'),
            loadCurrency: () => undefined,
            format: (v: number | null | undefined) => `$${Number(v ?? 0)}`,
          },
        },
      ],
    });
    const fixture = TestBed.createComponent(OrderPaymentModalComponent);
    const inputs = {
      isOpen: true,
      manualPaymentPending: true,
      remainingBalance,
      paymentMethods: methods,
      order: { id: 5, state: 'pending_payment', payments: [], ...order },
      ...extra,
    };
    for (const [name, value] of Object.entries(inputs)) fixture.componentRef.setInput(name, value);
    fixture.detectChanges();
    await fixture.whenStable();
    const collector = (fixture.componentInstance as unknown as { collector: () => Collector }).collector();
    const sent: PaymentSubmit[] = [];
    fixture.componentInstance.paymentSubmitted.subscribe((value) => sent.push(value));
    const button = () => document.querySelector<HTMLButtonElement>('.payment-actions-submit button')!;
    const cobrar = () => {
      fixture.detectChanges();
      const label = button().textContent ?? '';
      button().click();
      return label;
    };
    const split = (cash: number) => {
      collector.setMultiEnabled(true);
      collector.setLegAmount(0, cash);
      collector.addLeg(collector.resolvedMethods().find((m) => m.type === 'card')!);
    };
    return { fixture, collector, sent, cobrar, split };
  }
  const legsTotal = (submit: PaymentSubmit) => submit.legs!.reduce((sum, leg) => sum + leg.amount, 0);

  it('T143: el teclado sigue el ajuste de la tienda y cambia en la siguiente apertura, sin volver a entrar', async () => {
    pos.set(null);
    const { fixture } = await open({ grand_total: 50000 }, 50000);
    const keypad = () => document.querySelector('app-order-payment-modal .keypad, app-payment-collector .keypad');
    const reopen = async () => {
      for (const isOpen of [false, true]) {
        fixture.componentRef.setInput('isOpen', isOpen);
        fixture.detectChanges();
        await fixture.whenStable();
      }
    };
    expect(keypad()).withContext('sin guardar').not.toBeNull();
    pos.set({ show_onscreen_keypad: false });
    await reopen();
    expect(keypad()).withContext('apagado').toBeNull();
    pos.set({ show_onscreen_keypad: true });
    await reopen();
    expect(keypad()).withContext('encendido').not.toBeNull();
    fixture.destroy();
  });

  it('un método, saldo completo: envía la cuenta más la propina', async () => {
    const { fixture, collector, sent, cobrar } = await open({ grand_total: 50000 }, 50000);
    collector.tipControl.setValue(5000);
    expect(cobrar()).toContain('$55000');
    expect(sent).toEqual([jasmine.objectContaining({ amount: 55000, tip: 5000, amountReceived: 55000, change: 0 })]);
    fixture.destroy();
  });

  it('un método, cobro parcial: queda debiendo solo la cuenta que falta', async () => {
    const { fixture, collector, sent, cobrar } = await open({ grand_total: 50000 }, 50000);
    collector.amountOverrideControl.setValue(30000);
    collector.tipControl.setValue(5000);
    expect(cobrar()).toContain('$35000');
    expect(sent).toEqual([jasmine.objectContaining({ amount: 35000, tip: 5000 })]);
    fixture.destroy();
  });

  it('dos métodos, saldo completo y parcial: cobra, y los tramos suman lo enviado', async () => {
    for (const [override, total] of [[null, 55000], [30000, 35000]] as const) {
      TestBed.resetTestingModule();
      const { fixture, collector, sent, cobrar, split } = await open({ grand_total: 50000 }, 50000);
      if (override) collector.amountOverrideControl.setValue(override);
      collector.tipControl.setValue(5000);
      split(20000);
      expect(cobrar()).toContain(`$${total}`);
      expect(sent).toHaveSize(1);
      expect(sent[0].amount).toBe(total);
      expect(legsTotal(sent[0])).toBe(total);
      expect(sent[0].tip).toBe(5000);
      fixture.destroy();
    }
  });

  it('con centavos suma exacto', async () => {
    const { fixture, collector, sent, cobrar } = await open({ grand_total: 11933.33 }, 11933.33);
    collector.tipControl.setValue(1193.34);
    cobrar();
    expect(sent[0].amount).toBe(13126.67);
    fixture.destroy();
  });

  it('si un abono anterior ya trajo propina, envía la suma: el servidor guarda una sola', async () => {
    // Cuenta de 100.000 + propina 5.000; ya se pagaron 55.000 y faltan 50.000.
    const { fixture, collector, sent, cobrar } = await open(
      { grand_total: 105000, tip_amount: '5000.00', payments: [{ id: 1, state: 'succeeded', amount: 55000 }] },
      50000,
    );
    collector.tipControl.setValue(3000);
    expect(cobrar()).toContain('$53000');
    expect(sent).toEqual([jasmine.objectContaining({ amount: 53000, tip: 8000, tipType: 'fixed', tipValue: 8000 })]);
    fixture.destroy();
  });

  it('una propina que el saldo guardado aún no incluye se reemplaza, no se suma', async () => {
    // Un intento fallido dejó la propina en el total, pero el saldo sigue en 50.000.
    const { fixture, collector, sent, cobrar } = await open({ grand_total: 55000, tip_amount: '5000.00' }, 50000);
    collector.tipControl.setValue(5000);
    cobrar();
    expect(sent).toEqual([jasmine.objectContaining({ amount: 55000, tip: 5000 })]);
    fixture.destroy();
  });

  it('sin propina no cambia lo enviado, y sin propinas permitidas no se ofrece', async () => {
    const { fixture, collector, sent, cobrar } = await open({ grand_total: 50000 }, 50000, { allowTip: false });
    expect(collector.tipsOn()).toBeFalse();
    cobrar();
    expect(sent[0].amount).toBe(50000);
    expect(sent[0].tip).toBeUndefined();
    fixture.destroy();
  });
});
