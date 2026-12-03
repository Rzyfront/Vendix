import { TestBed } from '@angular/core/testing';
import { of } from 'rxjs';
import { PlanPublicInfoComponent } from './plan-public-info.component';
import { CatalogService } from '../../services/catalog.service';
import { TenantFacade } from '../../../../../core/store/tenant/tenant.facade';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency';

describe('PlanPublicInfoComponent — precio y contacto secundario (S14)', () => {
  const sheet = (extra: Record<string, unknown> = {}) => ({
    product_id: 5,
    duration_days: 2,
    duration_nights: 1,
    departure_mode: 'both',
    min_pax: 2,
    max_pax: 10,
    includes: null,
    excludes: null,
    recommendations: null,
    pax_prices: [{ min_pax: 1, max_pax: 2, price: 1 }],
    price_mode: 'per_group',
    base_price: 850000,
    is_multi_day: true,
    duration_minutes: 2880,
    duration_unit: 'day',
    departures: [{ id: 1, departure_date: '2030-01-20', departure_time: '08:00', seats_available: 3, price: null }],
    itinerary: [],
    ...extra,
  });

  const render = (plan: Record<string, unknown>, whatsapp = '', email: string | null = null) => {
    TestBed.configureTestingModule({
      imports: [PlanPublicInfoComponent],
      providers: [
        {
          provide: CatalogService,
          useValue: {
            getServicePlan: () => of(plan),
            getPublicConfig: () =>
              of({ success: true, data: { ecommerce: { footer: { store_info: { support_email: email } } } } }),
          },
        },
        {
          provide: TenantFacade,
          useValue: {
            domainConfig: () => ({
              store_name: 'Tienda',
              customConfig: { ecommerce: { checkout: { whatsapp_number: whatsapp } } },
            }),
          },
        },
        { provide: CurrencyFormatService, useValue: { format: (v: number) => `$${v}`, currencyCode: () => 'COP' } },
      ],
    });
    const fixture = TestBed.createComponent(PlanPublicInfoComponent);
    fixture.componentRef.setInput('productId', 5);
    fixture.detectChanges();
    return fixture;
  };

  it('por paquete muestra el precio con el rango de personas y no pinta tramos', () => {
    const fixture = render(sheet());
    const el = fixture.nativeElement as HTMLElement;

    expect(fixture.componentInstance.priceText()).toBe('$850000 el paquete, de 2 a 10 personas');
    expect(el.textContent).not.toContain('Precio por tamaño de grupo');
  });

  it('por persona muestra «por persona»', () => {
    const fixture = render(sheet({ price_mode: 'per_person' }));
    expect(fixture.componentInstance.priceText()).toBe('$850000 por persona');
  });

  it('las fechas muestran la hora de salida cuando existe', () => {
    const fixture = render(sheet());
    const dep = (fixture.nativeElement as HTMLElement).querySelector('[data-testid="plan-departure"]');
    expect(dep?.textContent).toContain('08:00');
  });

  it('sin WhatsApp ni correo no hay bloque de contacto', () => {
    const fixture = render(sheet(), '', null);
    expect((fixture.nativeElement as HTMLElement).querySelector('[data-testid="plan-contact"]')).toBeNull();
  });

  it('con WhatsApp muestra «¿Dudas?» como contacto secundario', () => {
    const fixture = render(sheet(), '573001112233');
    const contact = (fixture.nativeElement as HTMLElement).querySelector('[data-testid="plan-contact"]');
    expect(contact?.textContent).toContain('¿Dudas?');
    expect(contact?.textContent).not.toContain('Este plan se reserva');
  });
});
