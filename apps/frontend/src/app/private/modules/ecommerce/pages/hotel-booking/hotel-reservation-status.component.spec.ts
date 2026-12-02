import { TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { ActivatedRoute, Router, convertToParamMap, provideRouter } from '@angular/router';
import { of } from 'rxjs';

import { HotelReservationStatusComponent } from './hotel-reservation-status.component';
import { HotelBookingService, HotelReservation } from '../../services/hotel-booking.service';
import { StoreUiService } from '../../services/store-ui.service';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency/currency.pipe';

/** QUI-1063 — the traveler's status page after paying on the store's payment page. */
describe('HotelReservationStatusComponent (QUI-1063)', () => {
  const base: HotelReservation = {
    id: 40,
    reservation_number: 'H-0040',
    status: 'tentative',
    arrival_date: '2026-11-20',
    departure_date: '2026-11-23',
    nights: 3,
    room_type: 'Doble',
    adults: 2,
    children: 0,
    total_amount: '750000.00',
    amount_due: '225000.00',
    paid_amount: '0.00',
    payment_status: 'pending',
    // Far in the future: the hold is still open.
    hold_expires_at: '2099-01-01T00:00:00.000Z',
    checkout_url: null,
    can_resume: true,
    rejection_reason: null,
    timezone: 'America/Bogota',
  };

  async function render(reservation: HotelReservation) {
    const getReservation = jasmine.createSpy('getReservation').and.returnValue(of(reservation));
    const resumePayment = jasmine
      .createSpy('resumePayment')
      .and.returnValue(of({ payment_path: '/pagar/tok-2' }));
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        { provide: HotelBookingService, useValue: { getReservation, resumePayment } },
        { provide: ActivatedRoute, useValue: { snapshot: { paramMap: convertToParamMap({ id: '40' }) } } },
        { provide: StoreUiService, useValue: { openLoginModal: jasmine.createSpy('openLoginModal') } },
        { provide: AuthFacade, useValue: { isAuthenticated$: of(true) } },
        {
          provide: CurrencyFormatService,
          useValue: { loadCurrency: () => undefined, format: (v: number) => `$${v}` },
        },
      ],
    });
    const router = TestBed.inject(Router);
    const navigate = spyOn(router, 'navigateByUrl').and.resolveTo(true);
    const fixture = TestBed.createComponent(HotelReservationStatusComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    const buttons = () => Array.from(el.querySelectorAll('button')) as HTMLButtonElement[];
    return { fixture, el, navigate, buttons, getReservation, resumePayment };
  }

  afterEach(() => TestBed.resetTestingModule());

  it('«Pagar» pide el enlace (POST) y lleva a la página de pago con el regreso a la reserva', async () => {
    const { el, navigate, buttons, fixture, resumePayment } = await render(base);
    expect(el.querySelector('[data-testid="hotel-status-label"]')?.textContent?.trim()).toBe('Pendiente de pago');
    // Reading the status asks for no link.
    expect(resumePayment).not.toHaveBeenCalled();
    const pay = buttons().find((b) => b.textContent?.trim() === 'Pagar');
    expect(pay).withContext('botón Pagar').toBeTruthy();
    pay!.click();
    expect(resumePayment).toHaveBeenCalledOnceWith(40);
    expect(navigate).toHaveBeenCalledWith('/pagar/tok-2?volver=%2Fhotel%2Freserva%2F40');
    fixture.destroy();
  });

  it('con el comprobante rechazado muestra el motivo del hotel', async () => {
    const { el, fixture } = await render({ ...base, rejection_reason: 'La referencia no coincide' });
    expect(el.querySelector('[data-testid="hotel-receipt-rejected"]')?.textContent?.trim()).toBe(
      'El hotel rechazó tu comprobante: La referencia no coincide',
    );
    fixture.destroy();
  });

  it('QUI-1063c: rechazado con plazo para reenviar, dice hasta cuándo y ofrece «Pagar»', async () => {
    const { el, buttons, fixture } = await render({ ...base, rejection_reason: 'No se ve el valor' });
    expect(el.querySelector('[data-testid="hotel-receipt-resend"]')?.textContent?.trim()).toMatch(
      /^Envía un nuevo comprobante con «Pagar» antes del .+ \(hora del hotel\)\. Si no, la habitación se libera\.$/,
    );
    expect(el.querySelector('[data-testid="hotel-hold-until"]')).toBeNull();
    expect(buttons().some((b) => (b.textContent ?? '').trim() === 'Pagar')).toBeTrue();
    fixture.destroy();
  });

  it('sin rechazo sigue diciendo «Paga antes de»', async () => {
    const { el, fixture } = await render(base);
    expect(el.querySelector('[data-testid="hotel-hold-until"]')?.textContent?.trim()).toMatch(/^Paga antes del .+ \(hora del hotel\)$/);
    expect(el.querySelector('[data-testid="hotel-receipt-resend"]')).toBeNull();
    fixture.destroy();
  });

  it('QUI-1063c (P3-3): sin la zona horaria del API no dice «(hora del hotel)»', async () => {
    const { el, fixture } = await render({ ...base, timezone: undefined });
    const text = el.querySelector('[data-testid="hotel-hold-until"]')?.textContent?.trim() ?? '';
    expect(text).toMatch(/^Paga antes del .+$/);
    expect(text).not.toContain('hora del hotel');
    fixture.destroy();
  });

  it('QUI-1063c (P3-6): la hora límite lleva el día y sale en la zona horaria del hotel, no la del navegador', async () => {
    // 2099-01-01 00:00 UTC is still 31-dic at 7 p. m. in Bogotá.
    const { el, fixture } = await render({
      ...base,
      rejection_reason: 'No se ve el valor',
      timezone: 'America/Bogota',
    });
    const text = el.querySelector('[data-testid="hotel-receipt-resend"]')?.textContent?.replace(/\s+/g, ' ').trim();
    expect(text).toMatch(/antes del miércoles, 31 de diciembre, 07:00 p\. m\. \(hora del hotel\)/);
    fixture.destroy();
  });

  it('con el comprobante en revisión lo dice, no ofrece pagar ni da la reserva por vencida', async () => {
    const { el, buttons, fixture } = await render({
      ...base,
      payment_status: 'awaiting_confirmation',
      can_resume: false,
      // The hold time already ran out: the receipt under review keeps it.
      hold_expires_at: '2020-01-01T00:00:00.000Z',
    });
    expect(el.querySelector('[data-testid="hotel-status-label"]')?.textContent?.trim()).toBe(
      'Comprobante en revisión',
    );
    expect(el.querySelector('[data-testid="hotel-receipt-in-review"]')?.textContent?.trim()).toBe(
      'Comprobante en revisión: el hotel confirmará tu reserva. Mientras lo revisa, tu reserva no vence.',
    );
    expect(el.querySelector('[data-testid="hotel-hold-until"]')).toBeNull();
    expect(buttons().some((b) => /Pagar|Ir a pagar/.test(b.textContent ?? ''))).toBeFalse();
    fixture.destroy();
  });

  it('un hold anterior a QUI-1063 conserva su link Wompi («Ir a pagar»)', async () => {
    const { buttons, fixture } = await render({
      ...base,
      can_resume: false,
      checkout_url: 'https://checkout.wompi.co/l/abc',
    });
    expect(buttons().some((b) => b.textContent?.trim() === 'Ir a pagar')).toBeTrue();
    fixture.destroy();
  });
});
