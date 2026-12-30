import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { By } from '@angular/platform-browser';
import { Router, provideRouter } from '@angular/router';
import { NEVER, of, throwError } from 'rxjs';

import { AiTopupModalComponent } from './ai-topup-modal.component';
import {
  AiTopup,
  AiTopupOffer,
  AiTopupPaymentMethod,
  AiTopupService,
  AiTopupSummary,
} from '../../services/ai-topup.service';
import {
  WompiCheckoutCallbacks,
  WompiCheckoutService,
} from '../../../../../../core/services/wompi-checkout.service';
import { StoreSubscriptionService } from '../../services/store-subscription.service';
import { ModalComponent } from '../../../../../../shared/components/index';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';

const offer = (code: string, name: string, millions: number, price: number): AiTopupOffer => ({
  code,
  name,
  tokens: millions * 1_000_000,
  price,
  currency: 'COP',
  validity_days: 30,
  version: 3,
  better_plan: null,
});

const checkout = {
  public_key: 'pub_test_x',
  currency: 'COP',
  amount_in_cents: 2_500_000,
  reference: 'vendix_aitopup_1',
  signature_integrity: 'sig',
  redirect_url: 'https://tienda.example/admin/subscription?recarga=7',
  customer_email: 'persona@example.com',
};

/** Cuotas de IA T7 / QUI-1475 — credited only when the backend says paid. */
describe('AiTopupModalComponent', () => {
  let summary: AiTopupSummary;
  let service: jasmine.SpyObj<AiTopupService>;
  let wompi: jasmine.SpyObj<WompiCheckoutService>;
  let fixture: ComponentFixture<AiTopupModalComponent>;

  const topup = (state: AiTopup['state'], extra: Partial<AiTopup> = {}): AiTopup => ({
    id: 7,
    state,
    tokens_purchased: 100_000_000,
    tokens_used: 0,
    tokens_remaining: state === 'paid' ? 100_000_000 : 0,
    amount: 25_000,
    currency: 'COP',
    purchased_at: state === 'paid' ? '2026-12-02T12:00:00Z' : null,
    expires_at: state === 'paid' ? '2027-01-01T12:00:00Z' : null,
    created_at: '2026-12-02T12:00:00Z',
    failure_reason: null,
    validity_days: 30,
    payment_method: 'card',
    gateway_payment_method: null,
    expired: false,
    awaiting_payment: false,
    payment_unverified: false,
    idempotency_key: 'aitopup_prueba1',
    ...extra,
  });
  const unfinished = (extra: Partial<AiTopup> = {}) =>
    topup('pending', { payment_method: 'checkout', awaiting_payment: true, checkout, ...extra });
  const answer = (data: AiTopup) => of({ success: true, data });

  const text = () => (fixture.nativeElement as HTMLElement).textContent ?? '';
  const payButton = () =>
    Array.from<HTMLButtonElement>(fixture.nativeElement.querySelectorAll('button')).find((b) =>
      b.textContent?.trim().startsWith('Pagar'),
    )!;

  function create(topupId: number | null = null) {
    fixture = TestBed.createComponent(AiTopupModalComponent);
    fixture.componentRef.setInput('topupId', topupId);
    fixture.componentInstance.isOpen.set(true);
    fixture.detectChanges();
    fixture.detectChanges();
    return fixture.componentInstance;
  }

  function choose(method: AiTopupPaymentMethod, code = 'medium') {
    fixture.componentInstance.selectOffer(code);
    fixture.componentInstance.selectMethod(method);
    fixture.detectChanges();
  }

  /** Buys in Wompi's window and hands back what the window would call. */
  function buyInWindow(): WompiCheckoutCallbacks {
    service.purchase.and.returnValue(answer(unfinished()));
    choose('checkout');
    fixture.componentInstance.buy();
    return wompi.openWidget.calls.mostRecent().args[1];
  }

  beforeEach(() => {
    jasmine.clock().install();
    jasmine.clock().mockDate(new Date('2026-12-02T12:00:00Z'));
    summary = {
      offers: [
        offer('small', 'Pequeña', 40, 12_000),
        offer('medium', 'Mediana', 100, 25_000),
        offer('large', 'Grande', 250, 55_000),
      ],
      saved_card: { brand: 'VISA', last4: '4242' },
      balance: { tokens: 0, next_expires_at: null },
      topups: [],
    };
    service = jasmine.createSpyObj<AiTopupService>('AiTopupService', [
      'getSummary',
      'getHistory',
      'purchase',
      'confirm',
      'abandon',
      'unanswered',
      'unansweredId',
      'setUnanswered',
    ]);
    let lost: string | null = null;
    service.unanswered.and.callFake(() => lost);
    let lostId: number | null = null;
    service.unansweredId.and.callFake(() => lostId);
    service.setUnanswered.and.callFake((key, id = null) => {
      lost = key;
      lostId = id;
    });
    service.getSummary.and.callFake(() => of({ success: true, data: summary }));
    service.getHistory.and.returnValue(of({ data: [], meta: { total: 0 } }));
    wompi = jasmine.createSpyObj<WompiCheckoutService>('WompiCheckoutService', ['openWidget']);
    wompi.openWidget.and.resolveTo();
    TestBed.configureTestingModule({
      imports: [AiTopupModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([]),
        { provide: AiTopupService, useValue: service },
        { provide: WompiCheckoutService, useValue: wompi },
        { provide: StoreSubscriptionService, useValue: { getBillingProfile: () => NEVER } },
        {
          provide: CurrencyFormatService,
          useValue: { loadCurrency: () => undefined, format: (v: number) => `$${v}` },
        },
      ],
    });
  });

  afterEach(() => {
    fixture.destroy();
    jasmine.clock().uninstall();
  });

  it('shows the three sizes with messages, price and expiry, and none chosen', () => {
    const modal = create();

    expect(text()).toContain('Pequeña · 40 M tokens');
    expect(text()).toContain('~500 mensajes');
    expect(text()).toContain('$55000');
    expect(text()).toContain('Vence el 1 ');
    expect(modal.selected()).toBeNull();
    expect(modal.method()).toBeNull();
    expect(fixture.nativeElement.querySelectorAll('input:checked').length).toBe(0);
    expect(payButton().disabled).toBeTrue();

    modal.buy();
    expect(service.purchase).not.toHaveBeenCalled();
  });

  it('pays the chosen size with the saved card and emits it once credited', () => {
    service.purchase.and.returnValue(answer(topup('paid')));
    const modal = create();
    const emitted: AiTopup[] = [];
    modal.purchased.subscribe((t) => emitted.push(t));
    choose('card');

    expect(payButton().disabled).toBeFalse();
    modal.buy();
    fixture.detectChanges();

    const [key, sold, method] = service.purchase.calls.argsFor(0);
    expect(key).toMatch(/^aitopup_[A-Za-z0-9]{8,}/);
    expect([sold.code, sold.version, method]).toEqual(['medium', 3, 'card']);
    expect(modal.step()).toBe('paid');
    expect(text()).toContain('Sumaste 100 M tokens');
    expect(emitted.length).toBe(1);
  });

  it('without a saved card it can still pay with PSE or Nequi', () => {
    summary.saved_card = null;
    const modal = create();

    expect(text()).toContain('No tienes una tarjeta guardada');
    expect(
      fixture.nativeElement.querySelector('input[value="card"]').disabled,
    ).toBeTrue();

    buyInWindow();
    expect(service.purchase.calls.argsFor(0)[2]).toBe('checkout');
    expect(wompi.openWidget.calls.argsFor(0)[0]).toEqual(checkout);
    expect(modal.step()).not.toBe('paid');
  });

  it('what the window says is not enough: the backend decides', () => {
    const modal = create();
    const emitted: AiTopup[] = [];
    modal.purchased.subscribe((t) => emitted.push(t));
    const pending = topup('pending', { payment_method: 'checkout' });

    const window = buyInWindow();
    service.confirm.and.returnValue(answer(pending));
    window.onApproved({ id: 'tx-1', status: 'APPROVED' });
    expect(modal.step()).toBe('pending');
    expect(emitted.length).toBe(0);

    service.confirm.and.returnValue(answer(topup('paid', { payment_method: 'checkout' })));
    jasmine.clock().tick(4000);
    expect(modal.step()).toBe('paid');
    expect(emitted.length).toBe(1);
  });

  it('closing the window without paying adds nothing and lets the person go on or choose again', () => {
    const modal = create();
    const window = buyInWindow();
    service.confirm.and.returnValue(answer(unfinished()));
    window.onPending!({ status: '' });
    fixture.detectChanges();

    expect(modal.step()).toBe('unfinished');
    expect(text()).toContain('No se ha cobrado nada');

    modal.resumePayment();
    expect(wompi.openWidget).toHaveBeenCalledTimes(2);

    wompi.openWidget.calls.mostRecent().args[1].onPending!({ status: '' });
    service.abandon.and.returnValue(answer(topup('failed', { payment_method: 'checkout' })));
    modal.leavePayment();
    expect(modal.step()).toBe('offer');
  });

  it('a payment of another size already going on is shown, not opened', () => {
    service.purchase.and.returnValue(
      answer(unfinished({ tokens_purchased: 40_000_000, amount: 12_000 })),
    );
    const modal = create();
    choose('checkout');
    modal.buy();
    fixture.detectChanges();

    expect(wompi.openWidget).not.toHaveBeenCalled();
    expect(modal.step()).toBe('unfinished');
    expect(text()).toContain('40 M tokens');
  });

  it('a lost answer retries the same purchase with the same key; another choice gets a new one', () => {
    service.purchase.and.returnValue(throwError(() => ({ status: 0 })));
    const modal = create();
    choose('card');
    modal.buy();
    expect(modal.retryable()).toBeTrue();

    modal.retry();
    const keys = () => service.purchase.calls.allArgs().map((args) => args[0]);
    expect(keys()[1]).toBe(keys()[0]);

    modal.chooseAgain();
    choose('card', 'large');
    modal.buy();
    expect(keys()[2]).not.toBe(keys()[0]);
  });

  it('reopening after a lost answer shows the purchase that did go through', () => {
    service.purchase.and.returnValue(throwError(() => ({ status: 0 })));
    const modal = create();
    const emitted: AiTopup[] = [];
    modal.purchased.subscribe((t) => emitted.push(t));
    choose('card');
    modal.buy();
    summary.topups = [topup('paid', { idempotency_key: service.purchase.calls.argsFor(0)[0] })];

    modal.close();
    fixture.detectChanges();
    modal.isOpen.set(true);
    fixture.detectChanges();

    expect(modal.step()).toBe('paid');
    expect(emitted.length).toBe(1);
  });

  it('reopening after the bank approved with the modal closed says so once, before offering another', () => {
    const modal = create();
    const emitted: AiTopup[] = [];
    modal.purchased.subscribe((t) => emitted.push(t));
    const reopen = () => {
      modal.close();
      fixture.detectChanges();
      modal.isOpen.set(true);
      fixture.detectChanges();
      fixture.detectChanges();
    };
    const window = buyInWindow();
    service.confirm.and.returnValue(answer(topup('pending', { payment_method: 'checkout' })));
    window.onPending!({ id: 'tx-1', status: 'PENDING' });
    expect(modal.step()).toBe('pending');

    // The webhook or the cron credited it meanwhile: it comes back as paid.
    summary.topups = [topup('paid', { payment_method: 'checkout' })];
    summary.balance = { tokens: 100_000_000, next_expires_at: '2027-01-01T12:00:00Z' };
    reopen();
    expect(modal.step()).toBe('paid');
    expect(text()).toContain('Recarga activa');
    expect(emitted.length).toBe(1);

    reopen();
    expect(modal.step()).toBe('offer');
    expect(text()).toContain('Ya tienes 100 M tokens');
    expect(emitted.length).toBe(1);
  });

  it('reopening after the bank rejected with the modal closed says so once, over the sizes', () => {
    const modal = create();
    const reopen = () => {
      modal.close();
      fixture.detectChanges();
      modal.isOpen.set(true);
      fixture.detectChanges();
      fixture.detectChanges();
    };
    const window = buyInWindow();
    service.confirm.and.returnValue(answer(topup('pending', { payment_method: 'checkout' })));
    window.onPending!({ id: 'tx-1', status: 'PENDING' });
    expect(modal.step()).toBe('pending');

    // Could not be asked: nothing is said yet, and it is asked again.
    service.confirm.and.returnValue(throwError(() => ({ status: 0 })));
    reopen();
    expect(modal.step()).toBe('offer');
    expect(text()).not.toContain('no fue aprobado');

    service.confirm.and.returnValue(
      answer(topup('failed', { payment_method: 'checkout', failure_reason: 'Rechazada' })),
    );
    reopen();
    expect(service.confirm.calls.mostRecent().args).toEqual([7]);
    expect(modal.step()).toBe('offer');
    expect(text()).toContain('Tu pago anterior no fue aprobado. No se sumaron tokens.');
    choose('checkout');
    expect(modal.canPay()).toBeTrue();

    reopen();
    expect(text()).not.toContain('no fue aprobado');
  });

  it('a payment nobody made, closed later, is told as not completed, not as rejected', () => {
    const modal = create();
    const window = buyInWindow();
    service.confirm.and.returnValue(answer(unfinished()));
    window.onPending!({ status: '' });
    modal.close();
    fixture.detectChanges();

    service.confirm.and.returnValue(
      answer(
        topup('failed', { payment_method: 'checkout', failure_reason: 'no_gateway_transaction' }),
      ),
    );
    modal.isOpen.set(true);
    fixture.detectChanges();
    fixture.detectChanges();

    expect(modal.step()).toBe('offer');
    expect(text()).toContain('Tu pago anterior no se completó. No se sumaron tokens.');
    expect(text()).not.toContain('no fue aprobado');
  });

  it('a payment the person left is not told as rejected', () => {
    const modal = create();
    const window = buyInWindow();
    service.confirm.and.returnValue(answer(unfinished()));
    window.onPending!({ status: '' });
    service.confirm.calls.reset();
    service.abandon.and.returnValue(
      answer(topup('failed', { payment_method: 'checkout', failure_reason: 'abandoned' })),
    );
    modal.leavePayment();
    fixture.detectChanges();

    expect(service.confirm).not.toHaveBeenCalled();
    expect(modal.step()).toBe('offer');
    expect(text()).not.toContain('no fue aprobado');
  });

  it('cannot be closed while the charge is on its way', () => {
    service.purchase.and.returnValue(NEVER);
    const modal = create();
    choose('card');
    modal.buy();
    fixture.detectChanges();
    expect(modal.charging()).toBeTrue();
    expect(fixture.debugElement.query(By.directive(ModalComponent)).componentInstance.showCloseButton()).toBeFalse();
  });

  it('QUI-1475: while the bank works on a payment there is no way to pay another, only to ask again', () => {
    for (const payment_method of ['checkout', 'card'] as const) {
      summary.topups = [topup('pending', { payment_method })];
      const modal = create();
      expect(modal.step()).toBe('pending');
      expect(text()).toContain('Podrás hacer otra recarga cuando el banco apruebe o rechace este pago');
      expect(text()).toContain('3 días como máximo');
      expect(text()).not.toContain('ntentar de nuevo');
      expect(payButton()).toBeUndefined();

      service.confirm.and.returnValue(answer(topup('pending', { payment_method })));
      modal.checkAgain();
      fixture.detectChanges();
      expect(modal.step()).toBe('pending');
      expect(text()).toContain('Tu banco sigue procesando el pago');
      expect(service.abandon).not.toHaveBeenCalled();

      service.confirm.and.returnValue(answer(topup('failed', { payment_method })));
      modal.checkAgain();
      fixture.detectChanges();
      expect(modal.step()).toBe('failed');
      expect(text()).not.toContain('sigue procesando');
      fixture.destroy();
    }
  });

  it('QUI-1475: choosing another size when the bank already has the payment shows its status', () => {
    const modal = create();
    const window = buyInWindow();
    service.confirm.and.returnValue(answer(unfinished()));
    window.onPending!({ status: '' });
    service.abandon.and.returnValue(answer(topup('pending', { payment_method: 'checkout' })));
    modal.leavePayment();

    expect(service.abandon).toHaveBeenCalledOnceWith(7);
    expect(modal.step()).toBe('pending');
  });

  it('QUI-1475: a payment the bank never answered frees the store and says what happens if it is approved', () => {
    const expired = topup('failed', { payment_method: 'checkout', failure_reason: 'bank_timeout' });
    summary.topups = [topup('pending', { payment_method: 'checkout' })];
    const modal = create();
    service.confirm.and.returnValue(answer(expired));
    modal.checkAgain();
    fixture.detectChanges();

    expect(text()).toContain('Tu banco no respondió a tiempo');
    expect(text()).toContain('sus tokens se suman solos');
    summary.topups = [];
    modal.chooseAgain();
    expect(modal.step()).toBe('offer');
  });

  it('if the price changed meanwhile it charges nothing and asks to choose again', () => {
    service.purchase.and.returnValue(
      throwError(() => ({ status: 409, error: { error_code: 'AI_TOPUP_006' } })),
    );
    const modal = create();
    choose('card');
    modal.buy();

    expect(modal.step()).toBe('offer');
    expect(modal.selected()).toBeNull();
    expect(modal.errorMessage()).toContain('No se cobró nada');
    expect(service.getSummary).toHaveBeenCalledTimes(2);
  });

  it('shows the better plan before paying and still lets the person buy', () => {
    summary.offers[1].better_plan = {
      plan_code: 'pro',
      plan_name: 'Pro',
      billing_cycle: 'monthly',
      today_price: 24_660,
      extra_price: 20_000,
      extra_tokens: 150_000_000,
      price_saved: 340,
      tokens_gained: 50_000_000,
    };
    const modal = create();
    expect(text()).not.toContain('Te conviene más');

    choose('card');
    expect(text()).toContain('Te conviene más el plan Pro');
    expect(text()).toMatch(/Hoy pagas \$24660 y empieza\s+un mes nuevo; después, \$20000 más\s+al mes que ahora/);
    expect(text()).toContain('$340 menos que la recarga');
    expect(text()).toMatch(/50 M más que con esta\s+recarga/);
    expect(payButton().disabled).toBeFalse();

    const navigate = spyOn(TestBed.inject(Router), 'navigate').and.resolveTo(true);
    modal.goToPlan(modal.betterPlan()!);
    expect(navigate).toHaveBeenCalledWith(['/admin/subscription/plans'], {
      queryParams: { plan: 'pro', cycle: 'monthly' },
    });
  });

  it('never says the plan costs less when today it costs more than the top-up', () => {
    summary.offers[1].better_plan = {
      plan_code: 'pro',
      plan_name: 'Pro',
      billing_cycle: 'monthly',
      today_price: 54_950,
      extra_price: 20_000,
      extra_tokens: 200_000_000,
      price_saved: 0,
      tokens_gained: 100_000_000,
    };
    create();
    choose('card');

    expect(text()).toContain('También puedes subir al plan Pro');
    expect(text()).toContain('Hoy pagas $54950');
    expect(text()).not.toContain('Te conviene más');
    expect(text()).not.toContain('menos que la recarga');
  });

  it('if Wompi cannot be asked it does not say that nothing was charged', () => {
    const modal = create();
    const window = buyInWindow();
    service.confirm.and.returnValue(throwError(() => ({ status: 0 })));
    window.onPending!({ status: '' });
    fixture.detectChanges();

    expect(modal.step()).toBe('unverified');
    expect(text()).toContain('No pudimos confirmar el pago');
    expect(text()).not.toContain('No se ha cobrado nada');

    service.confirm.and.returnValue(
      answer(unfinished({ payment_unverified: true, checkout: undefined })),
    );
    modal.checkAgain();
    expect(modal.step()).toBe('unverified');

    service.confirm.and.returnValue(answer(unfinished()));
    modal.checkAgain();
    expect(modal.step()).toBe('unfinished');
    expect(wompi.openWidget).toHaveBeenCalledTimes(1);

    service.confirm.and.returnValue(answer(topup('paid', { payment_method: 'checkout' })));
    modal.checkAgain();
    expect(modal.step()).toBe('paid');
  });

  it('a card lost meanwhile asks to add one or pay another way', () => {
    service.purchase.and.returnValue(
      throwError(() => ({ status: 409, error: { error_code: 'AI_TOPUP_001' } })),
    );
    const modal = create();
    choose('card');
    modal.buy();
    expect(modal.step()).toBe('no_card');

    modal.payAnotherWay();
    expect(modal.step()).toBe('offer');
    expect(modal.method()).toBe('checkout');
  });

  it('a revoked card closes at once and asks to update the card (not «Pago en confirmación»)', () => {
    service.purchase.and.returnValue(
      answer(topup('failed', { failure_reason: 'payment_source_revoked' })),
    );
    const modal = create();
    choose('card');
    modal.buy();
    fixture.detectChanges();

    expect(modal.step()).toBe('no_card');
    expect(service.confirm).not.toHaveBeenCalled();
    expect(text()).toContain('Tu tarjeta guardada ya no es válida');
  });

  it('coming back from the bank opens on the outcome of that top-up', () => {
    service.confirm.and.returnValue(answer(topup('paid', { payment_method: 'checkout' })));
    const modal = create(7);

    expect(service.confirm).toHaveBeenCalledOnceWith(7);
    expect(modal.step()).toBe('paid');
  });

  it('reopening starts clean, with a new key', () => {
    service.purchase.and.returnValue(answer(topup('failed')));
    const modal = create();
    choose('card');
    modal.buy();

    modal.close();
    fixture.detectChanges();
    modal.isOpen.set(true);
    fixture.detectChanges();
    expect(modal.selected()).toBeNull();
    choose('card');
    modal.buy();

    expect(service.purchase.calls.argsFor(1)[0]).not.toBe(service.purchase.calls.argsFor(0)[0]);
  });

  describe('billing data for the invoice (QUI-1502)', () => {
    const profile = {
      legal_name: 'Empresa de Prueba SAS',
      tax_id: '900123456',
      document_type: '31',
      person_type: '1',
      email: 'facturas@example.com',
      address: { address_line1: 'Calle 1 # 2-3', city: 'Riohacha', municipality_code: '44001' },
    };
    const fillAndPay = (modal: AiTopupModalComponent) => {
      spyOn(modal.billingForm()!, 'submit').and.returnValue(profile);
      modal.saveBillingAndPay();
      fixture.detectChanges();
    };

    it('asks for the missing data before charging, and pays with it', () => {
      summary.billing_data_required = true;
      service.purchase.and.returnValue(answer(topup('paid')));
      const modal = create();
      choose('card');
      modal.buy();
      fixture.detectChanges();

      expect(modal.step()).toBe('billing');
      expect(text()).toContain('Datos para tu factura');
      expect(service.purchase).not.toHaveBeenCalled();

      modal.saveBillingAndPay();
      expect(service.purchase).not.toHaveBeenCalled();

      fillAndPay(modal);
      expect(service.purchase.calls.argsFor(0)[3]).toEqual(profile);
      expect(modal.step()).toBe('paid');
    });

    it('if the server finds data missing it charged nothing and asks for it', () => {
      service.purchase.and.returnValue(
        throwError(() => ({ status: 412, error: { error_code: 'SUBSCRIPTION_FISCAL_001' } })),
      );
      const modal = create();
      choose('card');
      modal.buy();
      fixture.detectChanges();

      expect(service.purchase.calls.argsFor(0)[3]).toBeUndefined();
      expect(modal.step()).toBe('billing');
      expect(modal.errorMessage()).toBeTruthy();
      modal.backToOffer();
      expect(modal.step()).toBe('offer');
      expect(modal.errorMessage()).toBeNull();
    });

    it('with the data complete nothing extra is asked', () => {
      summary.billing_data_required = false;
      service.purchase.and.returnValue(answer(topup('paid')));
      const modal = create();
      choose('card');
      modal.buy();
      expect(modal.step()).toBe('paid');
    });
  });

  it('with every size turned off it says so', () => {
    summary.offers = [];
    create();
    expect(text()).toContain('Por ahora no hay recargas disponibles');
  });
});
