import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import { TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection, signal } from '@angular/core';
import { of } from 'rxjs';
import { ServicePlanItineraryComponent } from './service-plan-itinerary.component';
import { ServicePlansService } from '../../services/service-plans.service';
import { ReservationsService } from '../../../reservations/services/reservations.service';
import { SuppliersService } from '../../../inventory/services/suppliers.service';
import { DialogService, ToastService } from '../../../../../../shared/components';

describe('ServicePlanItineraryComponent (QUI-1090 F7)', () => {
  function create(durationDays: number | null) {
    TestBed.configureTestingModule({
      imports: [ServicePlanItineraryComponent],
      providers: [
        provideZonelessChangeDetection(),
        {
          provide: CurrencyFormatService,
          useValue: {
            currencyFormatStyle: signal('dot_comma'),
            currencyDecimals: signal(0),
            loadCurrency: () => undefined,
            format: (v: number) => String(v),
          },
        },
        { provide: ServicePlansService, useValue: jasmine.createSpyObj('ServicePlansService', ['createActivity']) },
        { provide: ReservationsService, useValue: { getProviders: () => of([]) } },
        { provide: SuppliersService, useValue: { getSuppliers: () => of({ data: [] }) } },
        { provide: DialogService, useValue: jasmine.createSpyObj('DialogService', ['confirm']) },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['success', 'error']) },
      ],
    });
    const fixture = TestBed.createComponent(ServicePlanItineraryComponent);
    fixture.componentRef.setInput('productId', 7);
    fixture.componentRef.setInput('durationDays', durationDays);
    fixture.detectChanges();
    return fixture;
  }

  it('a new activity is born with «crear tarea» checked and explains it', () => {
    const fixture = create(2);
    fixture.componentInstance.startCreate(1);
    fixture.detectChanges();
    expect(fixture.componentInstance.draft().creates_task).toBeTrue();
    expect((fixture.nativeElement as HTMLElement).textContent).toContain(
      'Crea una tarea en la agenda del responsable al confirmar la reserva',
    );
  });

  it('without package days it explains what to do instead of failing', () => {
    const fixture = create(null);
    expect((fixture.nativeElement as HTMLElement).textContent).toContain('Este paquete aún no tiene días');
  });
});
