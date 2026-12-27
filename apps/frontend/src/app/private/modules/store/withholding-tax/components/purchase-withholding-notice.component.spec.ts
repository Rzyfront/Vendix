import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Subject, of, throwError } from 'rxjs';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency/currency.pipe';
import { CarteraService } from '../../accounting/services/cartera.service';
import { PayablePaymentModalComponent } from '../../accounting/components/payables/payable-payment-modal.component';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { PurchaseWithholdingNotice } from '../interfaces/withholding.interface';
import { WithholdingTaxService } from '../services/withholding-tax.service';
import { PurchaseWithholdingNoticeComponent } from './purchase-withholding-notice.component';

describe('Aviso de retención al pagar una compra (QUI-1422)', () => {
  let get: jasmine.Spy;
  const notice = (over: Partial<PurchaseWithholdingNotice>): PurchaseWithholdingNotice => ({
    status: 'practiced',
    amount: 107000,
    paid_on_document: 0,
    paid_on_order: 0,
    purchase_balance: 0,
    has_adjustments: false,
    only_withholding_left: false,
    payment_deductions: [],
    ...over,
  });

  beforeEach(() => {
    get = jasmine.createSpy('getPurchaseNotice').and.returnValue(of(notice({})));
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: WithholdingTaxService, useValue: { getPurchaseNotice: get } },
        {
          provide: CurrencyFormatService,
          useValue: {
            format: (v: number) => `$${v}`,
            loadCurrency: () => undefined,
            currencyFormatStyle: () => 'comma_dot',
            currencyDecimals: () => 2,
          },
        },
        { provide: CarteraService, useValue: {} },
        { provide: ToastService, useValue: {} },
      ],
    });
  });

  const text = (fixture: ComponentFixture<unknown>): string =>
    fixture.nativeElement
      .querySelector('[data-testid="purchase-withholding-notice"]')
      ?.textContent.trim() ?? '';

  const render = async (balance: number | string = 2380000, payment: number | null = null) => {
    const fixture = TestBed.createComponent(PurchaseWithholdingNoticeComponent);
    fixture.componentRef.setInput('sourceId', 3);
    fixture.componentRef.setInput('balance', balance);
    fixture.componentRef.setInput('payment', payment);
    await fixture.whenStable();
    return fixture;
  };

  it('practicada: dice cuánto pagarle al proveedor de lo que queda', async () => {
    const fixture = await render('2380000.00');
    expect(text(fixture)).toContain('ya se practicó una retención de $107000');
    expect(text(fixture)).toContain('págale $2273000 al proveedor');
    // Pagado el neto, lo que queda es la retención.
    fixture.componentRef.setInput('balance', 107000);
    await fixture.whenStable();
    expect(text(fixture)).toContain('ya no le debes nada al proveedor');
  });

  it('cuenta lo pagado en el documento soporte y no calcula con notas de ajuste', async () => {
    get.and.returnValue(of(notice({ paid_on_document: 1000000 })));
    expect(text(await render())).toContain('págale $1273000 al proveedor');
    get.and.returnValue(of(notice({ has_adjustments: true })));
    const adjusted = text(await render());
    expect(adjusted).toContain('Tiene notas de ajuste');
    expect(adjusted).not.toContain('págale');
  });

  it('recepción parcial: no le resta al saldo la retención de toda la compra', async () => {
    get.and.returnValue(of(notice({ purchase_balance: 2380000 })));
    for (const received of [238000, 50000]) {
      const message = text(await render(received));
      expect(message).toContain('este saldo es solo de una parte');
      expect(message).toContain('por la compra completa faltan $2273000');
      expect(message).not.toContain('págale');
      expect(message).not.toContain('ya no le debes nada');
    }
  });

  it('con una parte castigada, el saldo es el de toda la compra', async () => {
    get.and.returnValue(of(notice({ purchase_balance: 1380000 })));
    const message = text(await render(1380000));
    expect(message).toContain('págale $1273000 al proveedor');
    expect(message).not.toContain('solo de una parte');
  });

  it('con aplazadas de otras compras: dice el dinero que de verdad sale', async () => {
    const other = { amount: 50000, own: false };
    const own = { amount: 107000, own: true };
    get.and.returnValue(of(notice({ status: 'late', payment_deductions: [other, own] })));
    const fixture = await render();
    expect(text(fixture)).toContain('se descuentan $157000 en total y salen $2223000');
    expect(text(fixture)).not.toContain('Entrégale');
    // Va primero la más antigua: la de esta compra ya no cabe.
    fixture.componentRef.setInput('balance', 120000);
    await fixture.whenStable();
    expect(text(fixture)).toContain('que este pago no alcanza a descontar');
    expect(text(fixture)).toContain('se descuentan $50000 en total y salen $70000');

    // Ya practicada: el pago sugerido también descuenta la aplazada.
    get.and.returnValue(of(notice({ payment_deductions: [other] })));
    const practiced = text(await render());
    expect(practiced).toContain('registra un pago de $2273000');
    expect(practiced).toContain('se descuentan $50000 en total y salen $2223000');
    expect(practiced).not.toContain('págale');
    get.and.returnValue(of(notice({ status: 'estimated', payment_deductions: [other] })));
    expect(text(await render())).toContain('se descuentan $50000 en total y salen $2330000');

    // Una aplazada que no cabe en el pago no cambia nada.
    get.and.returnValue(
      of(notice({ status: 'late', payment_deductions: [own, { amount: 3000000, own: false }] })),
    );
    expect(text(await render())).toContain('Entrégale al proveedor el monto del pago menos ese valor');
  });

  it('sin aviso propio: igual dice las aplazadas que el pago descuenta', async () => {
    const payment_deductions = [{ amount: 50000, own: false }];
    for (const status of ['none', 'unknown'] as const) {
      get.and.returnValue(of(notice({ status, amount: 0, payment_deductions })));
      expect(text(await render(500000))).toContain(
        'si registras $500000, se descuentan $50000 en total y salen $450000',
      );
      // No cabe en el pago: no se descuenta ni se anuncia.
      expect(text(await render(40000))).not.toContain('aplazadas');
    }
    // Lo que queda es la retención de esta compra: el pago también las descuenta.
    for (const settled of [
      notice({ status: 'estimated', only_withholding_left: true, payment_deductions }),
      notice({ payment_deductions }),
    ]) {
      get.and.returnValue(of(settled));
      expect(text(await render(107000))).toContain('se descuentan $50000 en total y salen $57000');
    }
  });

  it('al pagar una cuota: calcula con el monto escrito, no con todo el saldo', async () => {
    const own = { amount: 107000, own: true };
    const other = { amount: 50000, own: false };
    get.and.returnValue(of(notice({ status: 'late', payment_deductions: [other, own] })));
    const fixture = await render(2380000, 100000);
    expect(text(fixture)).toContain('retención pendiente de $107000 que este pago no alcanza a descontar');
    expect(text(fixture)).toContain('Se descuenta en un pago posterior que la cubra');
    expect(text(fixture)).toContain('si registras $100000, se descuentan $50000 en total y salen $50000');
    expect(text(fixture)).not.toContain('se descuenta sola');
    // Cambia al escribir; sin un monto válido vuelve al saldo.
    fixture.componentRef.setInput('payment', 200000);
    await fixture.whenStable();
    expect(text(fixture)).toContain('se descuentan $157000 en total y salen $43000');
    fixture.componentRef.setInput('payment', 0);
    await fixture.whenStable();
    expect(text(fixture)).toContain('se descuentan $157000 en total y salen $2223000');

    // Solo la propia: la cuota no la cubre y al proveedor se le entrega completa.
    get.and.returnValue(of(notice({ status: 'late', payment_deductions: [own] })));
    const quota = text(await render(2380000, 100000));
    expect(quota).toContain('no alcanza a descontar');
    expect(quota).toContain('Entrégale al proveedor el mismo valor que registres');
    expect(quota).not.toContain('se descuenta sola');
    // Lo que queda después tampoco la cubriría.
    expect(text(await render(150000, 100000))).toContain('confirma con tu contador');

    // Practicada: lo sugerido sigue siendo del saldo completo.
    get.and.returnValue(of(notice({ payment_deductions: [other] })));
    const practiced = text(await render(2380000, 100000));
    expect(practiced).toContain('Del saldo completo, registra un pago de $2273000');
    expect(practiced).toContain('si registras $100000, se descuentan $50000 en total y salen $50000');
    // Una cuota que no descuenta la aplazada no convierte ese pago en entrega completa.
    const small = text(await render(2380000, 40000));
    expect(small).toContain('si registras $2273000, se descuentan $50000 en total y salen $2223000');
    expect(small).not.toContain('págale');
  });

  it('cuando el pago no alcanza para todas, solo anuncia las que descuenta', async () => {
    const own = { amount: 107000, own: true };
    const other = { amount: 50000, own: false };
    // La propia es más antigua: para la aplazada ya no queda.
    get.and.returnValue(of(notice({ status: 'late', payment_deductions: [own, other] })));
    const message = text(await render(120000));
    expect(message).toContain('se descuenta sola la retención pendiente de esta compra: $107000');
    expect(message).toContain('Entrégale al proveedor el monto del pago menos ese valor');
    expect(message).not.toContain('aplazadas');

    // De dos aplazadas solo cabe una.
    get.and.returnValue(
      of(notice({ status: 'none', payment_deductions: [other, { amount: 80000, own: false }] })),
    );
    expect(text(await render(100000))).toContain(
      'también descuenta las que alcanza a cubrir: si registras $100000, se descuentan $50000 en total y salen $50000',
    );
    expect(text(await render(500000))).toContain('que el pago también descuenta: si registras $500000');
  });

  it('abono del plan: no promete descuentos que el abono no hace', async () => {
    const own = { amount: 107000, own: true };
    const other = { amount: 50000, own: false };
    const advance = async (over: Partial<PurchaseWithholdingNotice>) => {
      get.and.returnValue(of(notice(over)));
      const fixture = await render();
      fixture.componentRef.setInput('advance', true);
      await fixture.whenStable();
      const message = text(fixture);
      expect(message).not.toContain('se descuenta sola');
      expect(message).not.toContain('se descuentan');
      expect(message).not.toContain('menos ese valor');
      return message;
    };
    const full = 'entrégale al proveedor el mismo valor que registres';

    const late = await advance({ status: 'late', payment_deductions: [own] });
    expect(late).toContain(`retención pendiente de $107000. Este abono no la descuenta: ${full}`);
    expect(late).not.toContain('aplazadas');
    expect(await advance({ status: 'late', amount: 0 })).toContain('falta la UVT del año');

    for (const status of ['late', 'none', 'unknown', 'estimated', 'practiced'] as const) {
      expect(await advance({ status, payment_deductions: [other] })).toContain(
        `aplazadas de otras compras. Este abono no las descuenta: ${full}`,
      );
    }
    expect(await advance({ status: 'none' })).toBe('');
  });

  it('estimada: es de toda la compra y dice dónde se practica', async () => {
    get.and.returnValue(of(notice({ status: 'estimated' })));
    const message = text(await render());
    expect(message).toContain('Retención estimada de toda la compra: $107000');
    expect(message).toContain('no la descuenta');
    expect(message).toContain('«Documento soporte»');
  });

  it('estimada y ya pagado el neto: lo que queda es la retención', async () => {
    get.and.returnValue(of(notice({ status: 'estimated', only_withholding_left: true })));
    const message = text(await render(107000));
    expect(message).toContain('lo que queda corresponde a esa retención, no al proveedor');
    expect(message).not.toContain('El valor propuesto');
  });

  it('tardía: dice si este pago la descuenta', async () => {
    get.and.returnValue(of(notice({ status: 'late' })));
    const fixture = await render();
    expect(text(fixture)).toContain('se descuenta sola la retención pendiente de esta compra: $107000');
    fixture.componentRef.setInput('balance', 50000);
    await fixture.whenStable();
    expect(text(fixture)).toContain('mayor que el saldo. Este pago no la descuenta');
    get.and.returnValue(of(notice({ status: 'late', amount: 0 })));
    expect(text(await render())).toContain('falta la UVT del año');
  });

  it('tardía o sin retención: dice lo ya pagado en el documento soporte', async () => {
    get.and.returnValue(of(notice({ status: 'late', paid_on_document: 2380000 })));
    const late = text(await render());
    expect(late).toContain('se descuenta sola la retención pendiente de esta compra: $107000');
    expect(late).toContain('ya se pagaron $2380000 en la cuenta del documento soporte');
    get.and.returnValue(of(notice({ status: 'paid_on_document', amount: 2380000 })));
    expect(text(await render())).toContain(
      'ya se pagaron $2380000 en la cuenta del documento soporte',
    );
  });

  it('distingue «falló» de «no hay retención»', async () => {
    get.and.returnValue(throwError(() => ({ status: 500 })));
    expect(text(await render())).toContain('No pudimos confirmar la retención');
    get.and.returnValue(of(notice({ status: 'none' })));
    expect(text(await render())).toBe('');
  });

  it('una respuesta vieja no reemplaza a la de otra compra', async () => {
    const old = new Subject<PurchaseWithholdingNotice>();
    get.and.callFake((_source: string, id: number) => (id === 3 ? old : of(notice({ amount: 5 }))));
    const fixture = await render();
    expect(text(fixture)).toBe('');
    expect(fixture.nativeElement.textContent).toContain('Consultando la retención…');
    fixture.componentRef.setInput('sourceId', 4);
    await fixture.whenStable();
    old.next(notice({}));
    await fixture.whenStable();
    expect(text(fixture)).toContain('retención de $5.');
    expect(fixture.nativeElement.textContent).not.toContain('Consultando');
  });

  it('Cuentas por Pagar avisa en la cuenta de una compra y no cambia el monto', async () => {
    const open = async (source_type: string) => {
      const fixture = TestBed.createComponent(PayablePaymentModalComponent);
      fixture.componentRef.setInput('payable', { id: 1, source_type, source_id: 3, balance: 2380000 });
      fixture.componentRef.setInput('isOpen', true);
      await fixture.whenStable();
      return fixture;
    };
    const purchase = await open('purchase_order');
    expect(get).toHaveBeenCalledOnceWith('purchase_order', 3);
    expect(text(purchase)).toContain('págale $2273000 al proveedor');
    expect(purchase.componentInstance.form.value.amount).toBe(2380000);

    // El aviso sigue el monto escrito.
    get.and.returnValue(
      of(notice({ status: 'none', payment_deductions: [{ amount: 50000, own: false }] })),
    );
    const typed = await open('purchase_order');
    typed.componentInstance.form.controls.amount.setValue(100000);
    await typed.whenStable();
    expect(text(typed)).toContain('si registras $100000, se descuentan $50000 en total y salen $50000');

    // La del documento soporte ya viene neta, pero no descuenta lo pagado en la orden.
    get.calls.reset();
    get.and.returnValue(of(notice({ status: 'paid_on_order', amount: 2273000 })));
    expect(text(await open('support_document'))).toContain('ya se pagaron $2273000 en la orden');
    expect(get).toHaveBeenCalledOnceWith('support_document', 3);

    // Con la retención tardía, el pago de esa cuenta no la descuenta.
    get.and.returnValue(of(notice({ status: 'late', paid_on_order: 50000 })));
    const late = text(await open('support_document'));
    expect(late).toContain('retención pendiente de $107000. El pago de esta cuenta no la descuenta');
    expect(late).toContain('ya se pagaron $50000 en la orden de compra');
    expect(late).not.toContain('se descuenta sola');

    // Las que no son de una compra no consultan nada.
    get.calls.reset();
    expect(text(await open('expense'))).toBe('');
    expect(get).not.toHaveBeenCalled();
  });
});
