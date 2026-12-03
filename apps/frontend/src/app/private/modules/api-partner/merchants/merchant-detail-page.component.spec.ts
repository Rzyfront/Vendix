import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { ActivatedRoute, Router, convertToParamMap, provideRouter } from '@angular/router';
import { of, throwError } from 'rxjs';
import { PartnerMerchantDetailPageComponent } from './merchant-detail-page.component';
import { PartnerMerchantsService } from '../services/partner-merchants.service';
import { PartnerOffboardingService } from '../services/partner-offboarding.service';
import { DialogService, ToastService } from '../../../../shared/components/index';
import { CurrencyFormatService } from '../../../../shared/pipes/currency/currency.pipe';
import type { MerchantDetail } from '../interfaces/partner.interface';
import { expiryNotice, merchantStatus } from './merchant-status.util';

const currencyStub = {
  format: (n: number) => String(n),
  loadCurrency: () => Promise.resolve(null),
  resolution: () => 'resolved',
} as unknown as CurrencyFormatService;

const DAY = 86_400_000;

function merchant(sub: MerchantDetail['subscription'], requires_payment: boolean): MerchantDetail {
  return {
    id: 11,
    name: 'Panadería Sol',
    slug: 'panaderia-sol',
    is_active: true,
    fiscal: {
      nit: '900123456',
      dv: '7',
      nit_type: 'NIT',
      legal_name: 'Panadería Sol SAS',
      tax_regime: 'COMUN',
      email: 'sol@panaderia.co',
      phone: '3001234567',
      municipality_code: null,
      ciiu_code: null,
    },
    subscription: sub,
    status_label: sub?.state ?? 'sin plan',
    requires_payment,
  } as MerchantDetail;
}

/** S4, S6 — ficha of a comercio: fiscal data, subscription, K9 and K6. */
describe('PartnerMerchantDetailPageComponent', () => {
  let service: jasmine.SpyObj<PartnerMerchantsService>;
  let offboarding: jasmine.SpyObj<PartnerOffboardingService>;
  let dialog: jasmine.SpyObj<DialogService>;
  const ACTIVE_STATUS = { store_id: 11, cancel_at: null, offboarded_at: null, auto_renew: true, subscription_state: 'active', active_keys: 2 };

  function render(data: MerchantDetail | { status: number }, status: any = ACTIVE_STATUS) {
    offboarding = jasmine.createSpyObj('PartnerOffboardingService', ['status', 'offboard', 'documentsZip']);
    offboarding.status.and.returnValue(of({ success: true, data: status }));
    dialog = jasmine.createSpyObj('DialogService', ['confirm']);
    dialog.confirm.and.resolveTo(true);
    service = jasmine.createSpyObj('PartnerMerchantsService', ['get']);
    service.get.and.returnValue(
      'status' in data && !('id' in data)
        ? throwError(() => ({ status: data.status, error: { message: 'Not found' } }))
        : of({ success: true, data } as any),
    );
    TestBed.configureTestingModule({
      imports: [PartnerMerchantDetailPageComponent],
      providers: [
        provideRouter([]),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: CurrencyFormatService, useValue: currencyStub },
        { provide: PartnerMerchantsService, useValue: service },
        { provide: PartnerOffboardingService, useValue: offboarding },
        { provide: DialogService, useValue: dialog },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['error', 'info', 'success']) },
        {
          provide: ActivatedRoute,
          useValue: { snapshot: { paramMap: convertToParamMap({ id: '11' }) } },
        },
      ],
    });
    const fixture = TestBed.createComponent(PartnerMerchantDetailPageComponent);
    fixture.detectChanges();
    return fixture;
  }

  const q = (el: HTMLElement, id: string) =>
    el.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;

  it('without payment: «Paga este comercio para empezar a emitir» and «Pagar suscripción» (K9)', () => {
    const fixture = render(merchant(null, true));
    const el: HTMLElement = fixture.nativeElement;
    expect(service.get).toHaveBeenCalledWith(11);
    expect(q(el, 'merchant-pay-notice')?.textContent).toContain(
      'Paga este comercio para empezar a emitir.',
    );
    expect(q(el, 'merchant-pay-button')?.textContent).toContain('Pagar suscripción');
    expect(q(el, 'merchant-fiscal')?.textContent).toContain('900123456-7');
    expect(q(el, 'merchant-cutoff')?.textContent?.trim()).toBe('—');
  });

  it('paid with 3 days left: cut-off date and time, expiry notice, no pay action (K6, P31)', () => {
    const end = new Date(Date.now() + 2.5 * DAY).toISOString();
    const fixture = render(
      merchant(
        { state: 'active', plan_id: 1, plan_name: 'Vendix Factura API', current_period_start: null, current_period_end: end } as any,
        false,
      ),
    );
    const el: HTMLElement = fixture.nativeElement;
    expect(q(el, 'merchant-pay-notice')).toBeNull();
    expect(q(el, 'merchant-expiry-notice')?.textContent).toContain('La suscripción vence en 3 días');
    expect(q(el, 'merchant-cutoff')?.textContent?.trim()).toMatch(/^\d{2}\/\d{2}\/\d{4} \d{2}:\d{2}$/);
    expect(q(el, 'merchant-pay-button')).toBeNull();
    expect(q(el, 'merchant-renew-later')?.textContent).toContain('La renovación se habilita aquí al llegar el corte');
  });

  it('active and paid: no action moves the subscription to pending_payment', () => {
    const end = new Date(Date.now() + 30 * DAY).toISOString();
    const fixture = render(
      merchant({ state: 'active', plan_id: 1, plan_name: 'Vendix Factura API', current_period_start: null, current_period_end: end } as any, false),
    );
    const el: HTMLElement = fixture.nativeElement;
    expect(q(el, 'merchant-pay-button')).toBeNull();
    expect(q(el, 'merchant-retry-pay-button')).toBeNull();
    expect(fixture.componentInstance.canPay()).toBeFalse();
    const buttons = Array.from(q(el, 'merchant-subscription')?.querySelectorAll('button') ?? []);
    expect(buttons.length).toBe(0);
    expect(fixture.componentInstance.payOpen()).toBeFalse();
  });

  it('active past its cut-off reads «Vencido» and can renew', () => {
    const end = new Date(Date.now() - DAY).toISOString();
    const fixture = render(
      merchant({ state: 'active', plan_id: 1, plan_name: 'Vendix Factura API', current_period_start: null, current_period_end: end } as any, false),
    );
    expect(q(fixture.nativeElement, 'merchant-pay-button')?.textContent).toContain('Renovar suscripción');
  });

  it('paid with more than 7 days left shows no expiry notice', () => {
    const end = new Date(Date.now() + 30 * DAY).toISOString();
    const fixture = render(
      merchant({ state: 'active', plan_id: 1, plan_name: 'Vendix Factura API', current_period_start: null, current_period_end: end } as any, false),
    );
    expect(q(fixture.nativeElement, 'merchant-expiry-notice')).toBeNull();
  });

  const sub = (state: string, end: string | null) =>
    ({ state, plan_id: 1, plan_name: 'Vendix Factura API', current_period_start: null, current_period_end: end }) as any;

  it('pending payment: K9 notice and a button to retry the payment', () => {
    const fixture = render(merchant(sub('pending_payment', null), true));
    const el: HTMLElement = fixture.nativeElement;
    expect(q(el, 'merchant-pay-notice')?.textContent).toContain(
      'Paga este comercio para empezar a emitir.',
    );
    expect(q(el, 'merchant-retry-pay-button')?.textContent).toContain('Reintentar el pago');
    expect(q(el, 'merchant-expiry-notice')).toBeNull();
    q(el, 'merchant-retry-pay-button')?.querySelector('button')?.click();
    expect(fixture.componentInstance.payOpen()).toBeTrue();
  });

  for (const state of ['grace_soft', 'grace_hard', 'expired', 'suspended']) {
    it(`${state}: «Vencido», clear notice that it does not emit and «Renovar»`, () => {
      const end = new Date(Date.now() - 2 * DAY).toISOString();
      const fixture = render(merchant(sub(state, end), true));
      const el: HTMLElement = fixture.nativeElement;
      expect(q(el, 'merchant-subscription')?.textContent).toContain('Vencido');
      expect(q(el, 'merchant-expiry-notice')?.textContent).toContain(
        'Este comercio no emite documentos',
      );
      expect(q(el, 'merchant-pay-button')?.textContent).toContain('Renovar suscripción');
    });
  }

  it('a 404 shows an error state with a link back to «Comercios»', () => {
    const fixture = render({ status: 404 });
    fixture.detectChanges();
    const el: HTMLElement = fixture.nativeElement;
    expect(q(el, 'merchant-load-error')?.textContent).toContain(
      'No encontramos este comercio en tu cuenta.',
    );
    expect(q(el, 'merchant-back-link')?.getAttribute('href')).toBe('/admin/merchants');
    expect(q(el, 'merchant-subscription')).toBeNull();
  });

  it('«Ver llaves» opens the keys of this comercio (S5)', () => {
    const fixture = render(merchant(null, true));
    const router = TestBed.inject(Router);
    spyOn(router, 'navigate').and.resolveTo(true);
    fixture.componentInstance.openKeys();
    expect(router.navigate).toHaveBeenCalledWith(['/admin/keys'], { queryParams: { store: 11 } });
    expect(q(fixture.nativeElement, 'merchant-keys-link')).not.toBeNull();
  });

  it('«Dar de baja» confirms, does not renew and revokes the keys; documents stay (C6)', async () => {
    const end = new Date(Date.now() + 30 * DAY).toISOString();
    const fixture = render(
      merchant({ state: 'active', plan_id: 1, plan_name: 'Vendix Factura API', current_period_start: null, current_period_end: end } as any, false),
    );
    expect(q(fixture.nativeElement, 'merchant-offboard')).not.toBeNull();
    offboarding.offboard.and.returnValue(
      of({ success: true, data: { store_id: 11, cancel_at: end, offboarded_at: new Date().toISOString(), auto_renew: false, subscription_state: 'active', active_keys: 0, keys_revoked: 2 } }),
    );
    await fixture.componentInstance.offboard();
    fixture.detectChanges();
    expect(dialog.confirm).toHaveBeenCalledWith(jasmine.objectContaining({ confirmText: 'Dar de baja' }));
    expect((dialog.confirm.calls.mostRecent().args[0] as any).message).toContain('Sus documentos se conservan');
    expect(offboarding.offboard).toHaveBeenCalledWith(11);
    const el: HTMLElement = fixture.nativeElement;
    expect(q(el, 'merchant-offboarded')?.textContent).toContain('no se renueva');
    expect(q(el, 'merchant-offboard')).toBeNull();
    expect(q(el, 'merchant-pay-button')).toBeNull();
    expect(q(el, 'merchant-zip')).not.toBeNull();
    // Coherent notice: no «sigue pagado y emitiendo», no keys link.
    expect(q(el, 'merchant-offboarded-notice')?.textContent).toContain('ya no emite');
    expect(q(el, 'merchant-renew-later')).toBeNull();
    expect(el.textContent).not.toContain('sigue pagado y emitiendo');
    expect(q(el, 'merchant-keys-link')).toBeNull();
    expect(q(el, 'merchant-keys-offboarded')?.textContent).toContain('no se pueden crear nuevas');
  });

  it('offboarded without a paid period (pending payment): no «Dar de baja», no «Pagar», baja notice', () => {
    const fixture = render(merchant(sub('pending_payment', null), true), {
      store_id: 11,
      cancel_at: null,
      offboarded_at: '2026-12-03T15:00:00Z',
      auto_renew: true,
      subscription_state: 'pending_payment',
      active_keys: 0,
    });
    const el: HTMLElement = fixture.nativeElement;
    expect(q(el, 'merchant-offboard')).toBeNull();
    expect(q(el, 'merchant-pay-button')).toBeNull();
    expect(q(el, 'merchant-retry-pay-button')).toBeNull();
    expect(q(el, 'merchant-pay-notice')).toBeNull();
    expect(q(el, 'merchant-offboarded-notice')).not.toBeNull();
    expect(q(el, 'merchant-offboarded')?.textContent).toContain('Dado de baja');
    expect(q(el, 'merchant-subscription-offboarded')).not.toBeNull();
    expect(q(el, 'merchant-keys-link')).toBeNull();
  });

  it('a comercio that was not offboarded keeps «Ver llaves», «Dar de baja» and no baja notice', () => {
    const end = new Date(Date.now() + 30 * DAY).toISOString();
    const fixture = render(merchant(sub('active', end), false));
    const el: HTMLElement = fixture.nativeElement;
    expect(q(el, 'merchant-keys-link')).not.toBeNull();
    expect(q(el, 'merchant-offboard')).not.toBeNull();
    expect(q(el, 'merchant-offboarded-notice')).toBeNull();
    expect(q(el, 'merchant-renew-later')).not.toBeNull();
  });

  it('cancelling the confirmation does nothing', async () => {
    const fixture = render(merchant(null, true));
    dialog.confirm.and.resolveTo(false);
    await fixture.componentInstance.offboard();
    expect(offboarding.offboard).not.toHaveBeenCalled();
  });

  it('downloads the ZIP of this comercio (P30 = A)', () => {
    const fixture = render(merchant(null, true));
    offboarding.documentsZip.and.returnValue(of(new Blob(['zip'])));
    spyOn(URL, 'createObjectURL').and.returnValue('blob:zip');
    spyOn(URL, 'revokeObjectURL');
    spyOn(HTMLAnchorElement.prototype, 'click');
    jasmine.clock().install();
    try {
      fixture.componentInstance.downloadZip();
      expect(offboarding.documentsZip).toHaveBeenCalledWith(11);
      expect(HTMLAnchorElement.prototype.click).toHaveBeenCalled();
      // Revoked later, not right after click() (Safari/Firefox cut the download).
      expect(URL.revokeObjectURL).not.toHaveBeenCalled();
      jasmine.clock().tick(1000);
      expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:zip');
    } finally {
      jasmine.clock().uninstall();
    }
  });

  it('shows no AI', () => {
    const fixture = render(merchant(null, true));
    const text: string = fixture.nativeElement.textContent.toLowerCase();
    expect(text).toContain('datos fiscales');
    expect(text).not.toMatch(/\bvex|\bia\b|inteligencia artificial/);
  });
});

describe('merchant-status.util', () => {
  const now = new Date('2027-12-01T12:00:00.000Z');

  it('alerts 7, 3 and 1 day before and on the cut-off day (P31 = A)', () => {
    const at = (days: number) => new Date(now.getTime() + days * DAY).toISOString();
    expect(expiryNotice('active', at(8), now)).toBeNull();
    expect(expiryNotice('active', at(7), now)).toContain('vence en 7 días');
    expect(expiryNotice('active', at(1), now)).toContain('vence en 1 día,');
    expect(expiryNotice('active', at(-0.1), now)).toContain('venció');
    expect(expiryNotice('expired', at(-1), now)).toContain('no emite documentos');
    expect(expiryNotice('suspended', null, now)).toContain('está vencida');
    expect(expiryNotice('pending_payment', at(3), now)).toBeNull();
  });

  it('status labels', () => {
    expect(merchantStatus(null).label).toBe('Sin pagar');
    expect(merchantStatus('pending_payment').label).toBe('Pago pendiente');
    expect(merchantStatus('grace_soft').label).toBe('Vencido');
    expect(merchantStatus('cancelled').label).toBe('Dado de baja');
    expect(merchantStatus('active', '2030-01-01T00:00:00Z', now).label).toBe('Pagado');
  });
});
