import { TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { of } from 'rxjs';
import { CurrencyFormatService } from '../../shared/pipes/currency';
import { PaymentRequestPageComponent } from './payment-request-page.component';
import {
  PaymentRequestService,
  PaymentRequestStatus,
  PublicPaymentRequest,
} from './payment-request.service';

const TOKEN = 'a'.repeat(43);

function request(status: PaymentRequestStatus): PublicPaymentRequest {
  return {
    amount: 225000,
    currency: 'COP',
    timezone: 'America/Bogota',
    description: 'Depósito reserva H-0040',
    status,
    expires_at: null,
    paid_at: null,
    rejection_reason: null,
    has_receipt: false,
    methods: [],
  };
}

async function render(status: PaymentRequestStatus, volver: string | null) {
  await TestBed.configureTestingModule({
    imports: [PaymentRequestPageComponent],
    providers: [
      provideZonelessChangeDetection(),
      provideRouter([]),
      {
        provide: ActivatedRoute,
        useValue: {
          snapshot: {
            paramMap: convertToParamMap({ token: TOKEN }),
            queryParamMap: convertToParamMap(volver ? { volver } : {}),
          },
        },
      },
      { provide: PaymentRequestService, useValue: { get: () => of(request(status)) } },
      { provide: CurrencyFormatService, useValue: { format: (value: number) => String(value) } },
    ],
  }).compileComponents();
  const fixture = TestBed.createComponent(PaymentRequestPageComponent);
  fixture.detectChanges();
  await fixture.whenStable();
  fixture.detectChanges();
  return fixture.nativeElement as HTMLElement;
}

describe('PaymentRequestPageComponent — «Ver mi reserva» (QUI-1063)', () => {
  for (const status of ['paid', 'awaiting_confirmation', 'expired', 'cancelled'] as const) {
    it(`en «${status}» el viajero puede volver a su reserva`, async () => {
      const page = await render(status, '/hotel/reserva/40');
      const link = page.querySelector<HTMLAnchorElement>('[data-testid="payment-return-link"]');
      expect(link?.textContent?.trim()).toBe('Ver mi reserva');
      expect(link?.getAttribute('href')).toBe('/hotel/reserva/40');
    });
  }

  it('sin una ruta de retorno permitida no muestra el enlace', async () => {
    const page = await render('expired', 'https://evil.example/hotel/reserva/40');
    expect(page.querySelector('[data-testid="payment-return-link"]')).toBeNull();
  });
});
