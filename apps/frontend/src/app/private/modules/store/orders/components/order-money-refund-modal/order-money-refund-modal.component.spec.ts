import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { of, Subject, throwError } from 'rxjs';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import type { MoneyRefundOptions, MoneyRefundPreview } from '../../interfaces/order.interface';
import { StoreOrdersService } from '../../services/store-orders.service';
import {
  MoneyRefundOutcome,
  OrderMoneyRefundModalComponent,
} from './order-money-refund-modal.component';

/**
 * QUI-1397 — Como dueño o cajero, al devolver dinero sin producto quiero elegir si el
 * cliente lo sigue debiendo o si queda como descuento, viendo antes total, pagado y saldo.
 */
describe('OrderMoneyRefundModalComponent — QUI-1397', () => {
  const METHODS = [
    { value: 'original_payment' as const, label: 'Pago original', icon: 'rotate-ccw', available: true },
    { value: 'cash' as const, label: 'Efectivo', icon: 'banknote', available: true },
  ];
  const OPTIONS: MoneyRefundOptions = {
    now: { total: 100000, paid: 100000, balance: 0 },
    payments: [
      { id: 7, label: 'Efectivo', available: 100000, original_whole_only: false, methods: METHODS },
    ],
    blocked_reason: null,
    debts: [],
  };
  const PREVIEW: MoneyRefundPreview = {
    now: { total: 100000, paid: 100000, balance: 0 },
    owed: { total: 100000, paid: 80000, balance: 20000 },
    discount: { total: 80000, paid: 80000, balance: 0 },
    cash: 20000,
    discount_blocked_reason: null,
    discount_closes_order: false,
  };

  let fixture: ComponentFixture<OrderMoneyRefundModalComponent>;
  let api: {
    getMoneyRefundOptions: jasmine.Spy;
    previewMoneyRefund: jasmine.Spy;
    refundMoney: jasmine.Spy;
    markRefundAsDiscount: jasmine.Spy;
  };
  let outcomes: MoneyRefundOutcome[];

  beforeEach(async () => {
    jasmine.clock().install();
    api = {
      getMoneyRefundOptions: jasmine.createSpy().and.returnValue(of(OPTIONS)),
      previewMoneyRefund: jasmine.createSpy().and.returnValue(of(PREVIEW)),
      refundMoney: jasmine.createSpy().and.returnValue(of({ id: 1 })),
      markRefundAsDiscount: jasmine.createSpy().and.returnValue(of({ refund_id: 9, discount: 20000 })),
    };
    await TestBed.configureTestingModule({
      imports: [OrderMoneyRefundModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: StoreOrdersService, useValue: api },
        {
          provide: CurrencyFormatService,
          useValue: {
            format: (n: number) => `$ ${n}`,
            loadCurrency: () => Promise.resolve(null),
            currencyDecimals: () => 0,
            currencyFormatStyle: () => 'standard',
          },
        },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(OrderMoneyRefundModalComponent);
    outcomes = [];
    fixture.componentInstance.finished.subscribe((outcome) => outcomes.push(outcome));
  });

  afterEach(() => {
    fixture.destroy();
    jasmine.clock().uninstall();
  });

  const open = (debt: { refund_id: number; amount: number } | null = null) => {
    fixture.componentRef.setInput('orderId', 42);
    fixture.componentRef.setInput('debt', debt);
    fixture.componentRef.setInput('isOpen', true);
    fixture.detectChanges();
    fixture.detectChanges();
    return fixture.componentInstance;
  };
  const type = (raw: string) => {
    fixture.componentInstance.onAmountChange(raw);
    jasmine.clock().tick(301);
    fixture.detectChanges();
  };
  const option = (value: 'owed' | 'discount') =>
    (fixture.nativeElement as HTMLElement).querySelector<HTMLButtonElement>(
      `[data-testid="money-refund-effect-${value}"]`,
    )!;

  it('ninguna opción viene marcada y no se confirma sin elegir', () => {
    const modal = open();
    type('20000');
    modal.method.set('cash');
    modal.reason.set('Demora');
    fixture.detectChanges();
    expect(option('owed').getAttribute('aria-checked')).toBe('false');
    expect(option('discount').getAttribute('aria-checked')).toBe('false');
    expect(modal.canSubmit()).toBeFalse();
    option('discount').click();
    fixture.detectChanges();
    expect(option('discount').getAttribute('aria-checked')).toBe('true');
    expect(modal.canSubmit()).toBeTrue();
  });

  it('antes de confirmar cada opción muestra total, pagado y saldo', () => {
    open();
    type('20000');
    const text = (value: 'owed' | 'discount') => option(value).textContent!.replace(/\s+/g, '');
    expect(text('owed')).toContain('Total$100000Pagado$80000Saldo$20000');
    expect(text('discount')).toContain('Total$80000Pagado$80000Saldo$0');
  });

  it('envía lo elegido con lo pagado que vio la persona, y una sola vez', () => {
    const answer = new Subject<{ pending?: boolean }>();
    api.refundMoney.and.returnValue(answer);
    const modal = open();
    type('20000');
    modal.method.set('cash');
    modal.orderEffect.set('owed');
    modal.reason.set('Demora');
    modal.submit();
    modal.submit();
    expect(api.refundMoney).toHaveBeenCalledOnceWith('42', {
      amount: 20000, payment_id: 7, refund_method: 'cash', order_effect: 'owed',
      reason: 'Demora', expected_paid: 100000,
    });
    modal.close();
    answer.next({ pending: true });
    expect(outcomes).toEqual(['pending']);
    expect(modal.isOpen()).toBeFalse();
  });

  it('con otro valor no se confirma hasta ver sus números', () => {
    const modal = open();
    type('20000');
    modal.method.set('cash');
    modal.orderEffect.set('discount');
    modal.reason.set('Demora');
    expect(modal.canSubmit()).toBeTrue();
    modal.onAmountChange('30000');
    expect(modal.preview()).toBeNull();
    expect(modal.canSubmit()).toBeFalse();
    type('100001');
    expect(modal.amountError()).toContain('Supera');
    expect(modal.canSubmit()).toBeFalse();
  });

  it('si el valor no cabe como descuento, esa opción se desmarca y dice por qué', () => {
    const modal = open();
    modal.orderEffect.set('discount');
    api.previewMoneyRefund.and.returnValue(
      of({ ...PREVIEW, discount_blocked_reason: 'Supera el valor de los productos.' }),
    );
    type('90000');
    expect(modal.orderEffect()).toBeNull();
    expect(option('discount').disabled).toBeTrue();
    expect(option('discount').textContent).toContain('Supera el valor de los productos.');
  });

  it('un pago por Wompi no se devuelve por partes con «Pago original»', () => {
    api.getMoneyRefundOptions.and.returnValue(
      of({ ...OPTIONS, payments: [{ ...OPTIONS.payments[0], original_whole_only: true }] }),
    );
    const modal = open();
    type('20000');
    modal.method.set('original_payment');
    modal.orderEffect.set('owed');
    modal.reason.set('Demora');
    expect(modal.wholeOnlyWarning()).toBeTrue();
    expect(modal.canSubmit()).toBeFalse();
    type('100000');
    expect(modal.canSubmit()).toBeTrue();
  });

  it('si el pedido cambió, avisa y vuelve a leer los valores', () => {
    api.refundMoney.and.returnValue(throwError(() => new Error('El pedido cambió')));
    const modal = open();
    type('20000');
    modal.method.set('cash');
    modal.orderEffect.set('owed');
    modal.reason.set('Demora');
    modal.submit();
    expect(modal.submitError()).toBeTruthy();
    expect(modal.isOpen()).toBeTrue();
    expect(api.getMoneyRefundOptions).toHaveBeenCalledTimes(2);
    expect(outcomes).toEqual([]);
  });

  describe('si se pierde la respuesta', () => {
    const lost = () => Object.assign(new Error('Sin conexión'), { cause: { status: 0 } });
    const refused = () => Object.assign(new Error('El pedido cambió'), { cause: { status: 409 } });
    const after = { total: 100000, paid: 80000, balance: 20000 };
    const ready = () => {
      const modal = open();
      type('20000');
      modal.method.set('cash');
      modal.orderEffect.set('owed');
      modal.reason.set('Demora');
      return modal;
    };
    const send = (modal: OrderMoneyRefundModalComponent, error: Error) => {
      api.refundMoney.and.returnValue(throwError(() => error));
      modal.submit();
      jasmine.clock().tick(1);
      fixture.detectChanges();
    };
    const optionsPaid = () =>
      api.getMoneyRefundOptions.and.returnValue(of({ ...OPTIONS, now: after }));
    const previewPaid = () =>
      api.previewMoneyRefund.and.returnValue(of({ ...PREVIEW, now: after }));

    it('y el dinero sí salió, avisa y otro clic no devuelve otra vez', () => {
      const modal = ready();
      optionsPaid();
      previewPaid();
      send(modal, lost());
      expect(modal.submitError()).toContain('pudo haberse hecho');
      expect(modal.submitError()).toContain('$ 100000 a $ 80000');
      expect(modal.orderEffect()).toBeNull();
      modal.submit();
      expect(api.refundMoney).toHaveBeenCalledTimes(1);
    });

    it('también si el cambio solo se ve al calcular los valores', () => {
      const modal = ready();
      previewPaid();
      send(modal, lost());
      expect(modal.submitError()).toContain('pudo haberse hecho');
      expect(modal.canSubmit()).toBeFalse();
    });

    it('y el primer intento termina antes que el segundo, avisa al rechazarse el segundo', () => {
      const modal = ready();
      send(modal, lost());
      expect(modal.submitError()).toBe('Sin conexión');
      expect(modal.canSubmit()).toBeTrue();
      optionsPaid();
      previewPaid();
      send(modal, refused());
      expect(modal.submitError()).toContain('pudo haberse hecho');
      expect(modal.canSubmit()).toBeFalse();
    });

    it('un rechazo claro no dice que pudo haberse hecho', () => {
      const modal = ready();
      optionsPaid();
      previewPaid();
      send(modal, refused());
      expect(modal.submitError()).toBe('El pedido cambió');
      expect(modal.orderEffect()).toBe('owed');
    });
  });

  it('dejar como descuento una devolución anterior solo pide el motivo', () => {
    const modal = open({ refund_id: 9, amount: 20000 });
    expect(api.getMoneyRefundOptions).not.toHaveBeenCalled();
    expect(option('owed')).toBeNull();
    expect(modal.canSubmit()).toBeFalse();
    modal.reason.set('Se lo perdoné');
    modal.submit();
    expect(api.markRefundAsDiscount).toHaveBeenCalledOnceWith('42', 9, 'Se lo perdoné');
    expect(api.refundMoney).not.toHaveBeenCalled();
    expect(outcomes).toEqual(['discounted']);
  });

  it('avisa si una devolución vieja queda pendiente de contabilidad', () => {
    api.markRefundAsDiscount.and.returnValue(
      of({ refund_id: 9, discount: 20000, accounting_review: true }),
    );
    const modal = open({ refund_id: 9, amount: 20000 });
    modal.reason.set('Se lo perdoné');
    modal.submit();
    expect(outcomes).toEqual(['accounting_review']);
  });

  it('avisa si el descuento ya no cabía y el cliente lo sigue debiendo', () => {
    api.refundMoney.and.returnValue(of({ pending: false, left_owed: true }));
    const modal = open();
    type('20000');
    modal.method.set('cash');
    modal.orderEffect.set('discount');
    modal.reason.set('Demora');
    modal.submit();
    expect(outcomes).toEqual(['left_owed']);
  });

  const ANSWERS: [string, object, MoneyRefundOutcome][] = [
    ['el saldo no entró a la billetera', { wallet_credited: false, left_owed: false }, 'wallet_failed'],
    ['la salida no quedó en la caja', { cash_movement: { status: 'pending' } }, 'cash_pending'],
    ['la salida quedó en la caja', { cash_movement: { status: 'recorded' } }, 'done'],
    ['la tienda no usa caja', { cash_movement: { status: 'skipped' } }, 'done'],
  ];
  for (const [name, answer, expected] of ANSWERS) {
    it(`${name}: ${expected}`, () => {
      api.refundMoney.and.returnValue(of(answer));
      const modal = open();
      type('20000');
      modal.method.set('cash');
      modal.orderEffect.set('owed');
      modal.reason.set('Demora');
      modal.submit();
      expect(outcomes).toEqual([expected]);
    });
  }
});
