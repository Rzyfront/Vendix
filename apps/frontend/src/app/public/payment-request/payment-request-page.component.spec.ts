import { TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { of } from 'rxjs';
import { CurrencyFormatService } from '../../shared/pipes/currency';
import { PaymentRequestPageComponent } from './payment-request-page.component';
import {
  PaymentRequestService,
  PaymentRequestStatus,
  PublicBankAccount,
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

async function render(
  status: PaymentRequestStatus,
  volver: string | null,
  extra: Partial<PublicPaymentRequest> = {},
  accounts: PublicBankAccount[] = [],
) {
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
      { provide: PaymentRequestService, useValue: { get: () => of({ ...request(status), ...extra }), bankAccounts: () => of(accounts) } },
      { provide: CurrencyFormatService, useValue: { format: (value: number) => String(value), loadCurrency: () => Promise.resolve() } },
    ],
  }).compileComponents();
  const fixture = TestBed.createComponent(PaymentRequestPageComponent);
  fixture.detectChanges();
  await fixture.whenStable();
  fixture.detectChanges();
  return fixture.nativeElement as HTMLElement;
}

describe('PaymentRequestPageComponent — Addi (QUI-1406)', () => {
  it('con Addi ya aprobado dice que está en proceso y no ofrece otro cobro', async () => {
    const page = await render('pending', null, {
      methods: [{ kind: 'wompi', name: 'Wompi', logo_url: null }],
      addi: { waiting: true, approved: true, message: null, checkout_url: null },
    });
    expect(page.textContent).toContain('Pago en proceso');
    expect(page.textContent).toContain('No pagues de nuevo');
    expect(page.querySelector('app-button')).toBeNull();
  });

  it('si Addi aprobó otro valor, pide no pagar de nuevo y no ofrece otro cobro', async () => {
    const page = await render('pending', null, {
      methods: [{ kind: 'wompi', name: 'Wompi', logo_url: null }],
      addi: { waiting: true, review: true, message: 'Addi aprobó un valor distinto al de la compra.', checkout_url: null },
    });
    expect(page.textContent).toContain('no pagues de nuevo');
    expect(page.textContent).not.toContain('Disponible hasta');
    expect(page.querySelector('app-button')).toBeNull();
  });
});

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

describe('PaymentRequestPageComponent — leyenda del anticipo (QUI-1283)', () => {
  const legendOf = (page: HTMLElement) =>
    page.querySelector('[data-testid="station-deposit-legend"]')?.textContent?.replace(/\s+/g, ' ').trim();

  it('explica el anticipo consumible con el valor del enlace', async () => {
    const page = await render('pending', null, {
      amount: 50000,
      station_deposit: {
        mode: 'consumable',
        optional: false,
        leftover_policy: 'refund_or_credit',
        accumulates_consumption: true,
      },
    });
    expect(legendOf(page)).toContain('Anticipo consumible: 50000 para reservar');
    expect(legendOf(page)).toContain('si sobra, se te devuelve o queda a tu favor');
  });

  it('en una reserva con precio dice si queda saldo', async () => {
    const page = await render('pending', null, {
      amount: 30000,
      station_deposit: { mode: 'rental', total_amount: 100000, balance_after: 70000 },
    });
    expect(legendOf(page)).toContain('Anticipo obligatorio: 30000 para reservar');
    expect(legendOf(page)).toContain('el saldo lo pagas después');
  });

  it('otros cobros no muestran leyenda', async () => {
    expect(legendOf(await render('pending', null, { station_deposit: null }))).toBeUndefined();
  });

describe('PaymentRequestPageComponent — llave Bre-B (QUI-1461)', () => {
  it('se ve junto al número solo en la cuenta que la tiene', async () => {
    const account = { name: 'Tienda', bank_name: 'Nequi', image_url: null };
    const page = await render('pending', null, { methods: [{ id: 5, kind: 'transfer', name: 'Transferencia', logo_url: null }] }, [
      { ...account, id: 1, account_number: '000-1', bre_b_key: '@mitienda' },
      { ...account, id: 2, account_number: '000-2', bre_b_key: null },
    ]);
    const [withKey, without] = Array.from(page.querySelectorAll('li')).filter((li) => li.textContent?.includes('000-'));
    expect(withKey.textContent).toContain('000-1');
    expect(withKey.textContent).toContain('@mitienda');
    expect(without.textContent).not.toContain('Llave Bre-B');
  });
});
});
