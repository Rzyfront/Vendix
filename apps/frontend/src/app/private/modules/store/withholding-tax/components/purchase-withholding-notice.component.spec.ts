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
    has_adjustments: false,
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

  const render = async (balance: number | string = 2380000) => {
    const fixture = TestBed.createComponent(PurchaseWithholdingNoticeComponent);
    fixture.componentRef.setInput('purchaseOrderId', 3);
    fixture.componentRef.setInput('balance', balance);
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

  it('estimada: es de toda la compra y dice dónde se practica', async () => {
    get.and.returnValue(of(notice({ status: 'estimated' })));
    const message = text(await render());
    expect(message).toContain('Retención estimada de toda la compra: $107000');
    expect(message).toContain('no la descuenta');
    expect(message).toContain('«Documento soporte»');
  });

  it('distingue «falló» de «no hay retención»', async () => {
    get.and.returnValue(throwError(() => ({ status: 500 })));
    expect(text(await render())).toContain('No pudimos confirmar la retención');
    get.and.returnValue(of(notice({ status: 'none' })));
    expect(text(await render())).toBe('');
  });

  it('una respuesta vieja no reemplaza a la de otra compra', async () => {
    const old = new Subject<PurchaseWithholdingNotice>();
    get.and.callFake((id: number) => (id === 3 ? old : of(notice({ amount: 5 }))));
    const fixture = await render();
    expect(text(fixture)).toBe('');
    fixture.componentRef.setInput('purchaseOrderId', 4);
    await fixture.whenStable();
    old.next(notice({}));
    await fixture.whenStable();
    expect(text(fixture)).toContain('retención de $5.');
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
    expect(get).toHaveBeenCalledOnceWith(3);
    expect(text(purchase)).toContain('págale $2273000 al proveedor');
    expect(purchase.componentInstance.form.value.amount).toBe(2380000);

    // La del documento soporte ya viene neta.
    get.calls.reset();
    expect(text(await open('support_document'))).toBe('');
    expect(get).not.toHaveBeenCalled();
  });
});
