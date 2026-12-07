import { TestBed } from '@angular/core/testing';
import { of } from 'rxjs';
import { EcommerceScheduledOrdersService } from '../../services/ecommerce-scheduled-orders.service';
import { FulfillmentSlotPickerComponent } from './fulfillment-slot-picker.component';

/**
 * QUI-1015 — aviso de la política de cancelación del anticipo bajo el
 * selector de franja, solo si la tienda lo muestra en línea.
 */
describe('FulfillmentSlotPickerComponent — política de cancelación', () => {
  const day = {
    date: '2026-12-10',
    day_of_week: 4,
    blocked_reason: null,
    day_capacity: null,
    day_taken: 0,
    slots: [
      {
        start: '2026-12-10T15:00:00.000Z',
        end: '2026-12-10T17:00:00.000Z',
        local_start: '10:00',
        local_end: '12:00',
        capacity: 3,
        taken: 0,
        available: true,
        blocked_reason: null,
      },
    ],
  };

  function render(policy: string | null): HTMLElement {
    TestBed.configureTestingModule({
      imports: [FulfillmentSlotPickerComponent],
      providers: [
        {
          provide: EcommerceScheduledOrdersService,
          useValue: {
            getAvailability: () => of([day]),
            getCancellationPolicyText: () => of(policy),
          },
        },
      ],
    });
    const fixture = TestBed.createComponent(FulfillmentSlotPickerComponent);
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  }

  it('muestra el aviso cuando la tienda activó la política en línea', () => {
    const el = render('Se retiene el 50 % del anticipo si cancelas.');
    const note = el.querySelector('.fsp__policy');
    expect(note?.textContent).toContain('Se retiene el 50 % del anticipo si cancelas.');
  });

  it('sin política no pinta el aviso y el selector queda igual', () => {
    const el = render(null);
    expect(el.querySelector('.fsp__policy')).toBeNull();
    expect(el.querySelector('.fsp')).not.toBeNull();
  });
});
