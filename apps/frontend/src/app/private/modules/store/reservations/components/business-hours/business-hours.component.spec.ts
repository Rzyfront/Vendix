import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { of } from 'rxjs';

import { ToastService } from '../../../../../../shared/components';
import { StoreSettingsService } from '../../../settings/general/services/store-settings.service';
import { ReservationsService } from '../../services/reservations.service';
import { BusinessHoursComponent } from './business-hours.component';

/** QUI-1228 — the link promises «Horarios»: the old address must name them. */
describe('Agenda › Horario: enlace a Configuración', () => {
  it('lleva a los horarios de la tienda', async () => {
    TestBed.configureTestingModule({
      imports: [BusinessHoursComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        { provide: ReservationsService, useValue: { getBusinessHours: () => of([]), getProviders: () => of([]) } },
        { provide: StoreSettingsService, useValue: {} },
        { provide: ToastService, useValue: {} },
      ],
    });
    const fixture = TestBed.createComponent(BusinessHoursComponent);
    await fixture.whenStable();

    const link = (fixture.nativeElement as HTMLElement).querySelector('[data-testid="sales-settings-link"]');
    expect(link?.getAttribute('href')).toBe('/admin/settings/general/venta#section-hours');
  });
});
