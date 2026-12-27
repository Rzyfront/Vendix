import { provideZonelessChangeDetection } from '@angular/core';
import { DeferBlockBehavior, DeferBlockState, TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { ActivatedRoute, convertToParamMap } from '@angular/router';
import { of } from 'rxjs';

import { OrgPayablesComponent } from './payables.component';
import { AccountPayable } from '../../../../store/accounting/interfaces/cartera.interface';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import { DialogService, ToastService } from '../../../../../../shared/components/index';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';

/**
 * QUI-1422 — como dueño en Organización → Cartera → Cuentas por pagar, quiero
 * que «Registrar Pago» me avise la retención de la compra, para no pagarle de
 * más al proveedor.
 */
describe('OrgPayablesComponent — aviso de retención al pagar', () => {
  async function openPayment(source_type: string) {
    const params = convertToParamMap({ store_id: '20' });
    TestBed.configureTestingModule({
      imports: [OrgPayablesComponent],
      deferBlockBehavior: DeferBlockBehavior.Manual,
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        {
          provide: CurrencyFormatService,
          useValue: {
            format: (v: number) => `$${v}`,
            loadCurrency: () => Promise.resolve(),
            currentCurrency: () => null,
            currencySymbol: () => '$',
            currencyCode: () => 'COP',
            currencyPosition: () => 'before',
            currencyFormatStyle: () => 'comma_dot',
            currencyDecimals: () => 0,
          },
        },
        { provide: AuthFacade, useValue: { hasPermission: () => false } },
        { provide: DialogService, useValue: {} },
        { provide: ToastService, useValue: {} },
        {
          provide: ActivatedRoute,
          useValue: { queryParamMap: of(params), snapshot: { queryParamMap: params } },
        },
      ],
    });
    const fixture = TestBed.createComponent(OrgPayablesComponent);
    await fixture.whenStable();
    // Mientras carga, la tabla agrega su propio `@defer` antes de los modales.
    const http = TestBed.inject(HttpTestingController);
    http
      .expectOne((r) => r.url.endsWith('/organization/accounts-payable'))
      .flush({ data: [], meta: { total: 0, page: 1, limit: 10, totalPages: 0 } });
    await fixture.whenStable();
    fixture.componentInstance.openPaymentModal({
      id: 50,
      source_type,
      source_id: 3,
      balance: 2380000,
    } as AccountPayable);
    await fixture.whenStable();
    // El modal de pago es el segundo `@defer` (el primero es el detalle).
    const [, paymentModal] = await fixture.getDeferBlocks();
    await paymentModal.render(DeferBlockState.Complete);
    await fixture.whenStable();
    return fixture;
  }

  const answer = (path: string, data: object) => {
    const request = TestBed.inject(HttpTestingController).expectOne((r) =>
      r.url.endsWith(`/organization/accounts-payable/${path}`),
    );
    expect(request.request.params.get('store_id')).toBe('20');
    request.flush({ data });
  };
  const notice = () =>
    document.querySelector('[data-testid="purchase-withholding-notice"]')?.textContent ?? '';

  it('la cuenta de una compra avisa la retención y no cambia el monto', async () => {
    const fixture = await openPayment('purchase_order');
    answer('purchase-notice/3', {
      status: 'estimated',
      amount: 107000,
      paid_on_document: 0,
      paid_on_order: 0,
      purchase_balance: 2380000,
      payment_deductions: [],
      has_adjustments: false,
      only_withholding_left: false,
    });
    await fixture.whenStable();
    expect(notice()).toContain('Retención estimada de toda la compra: $107000');
    expect(fixture.componentInstance.payment_form.value.amount).toBe(2380000);
  });

  it('sin retención propia, avisa las aplazadas del proveedor', async () => {
    const fixture = await openPayment('purchase_order');
    answer('purchase-notice/3', {
      status: 'none',
      amount: 0,
      paid_on_document: 0,
      paid_on_order: 0,
      purchase_balance: 2380000,
      payment_deductions: [{ amount: 50000, own: false }],
      has_adjustments: false,
      only_withholding_left: false,
    });
    await fixture.whenStable();
    expect(notice()).toContain('se descuentan $50000 en total y salen $2330000');
    // Con otro monto, el aviso dice lo que descuenta ese pago.
    fixture.componentInstance.payment_form.controls.amount.setValue(100000);
    await fixture.whenStable();
    expect(notice()).toContain('si registras $100000, se descuentan $50000 en total y salen $50000');
  });

  it('la del documento soporte avisa lo ya pagado en la orden', async () => {
    const fixture = await openPayment('support_document');
    answer('support-document-notice/3', {
      status: 'paid_on_order',
      amount: 2273000,
      paid_on_document: 0,
      paid_on_order: 0,
      purchase_balance: 2380000,
      payment_deductions: [],
      has_adjustments: false,
      only_withholding_left: false,
    });
    await fixture.whenStable();
    expect(notice()).toContain('ya se pagaron $2273000 en la orden de compra');
  });
});
