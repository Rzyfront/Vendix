import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';
import { ToastService } from '../../../../../../../shared/components';
import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import { ReservationsService } from '../../../services/reservations.service';
import type { ProviderSchedule, ServiceProvider } from '../../../interfaces/reservation.interface';
import { CalendarContainerComponent } from './calendar-container.component';

/** QUI-977 criterio 2 — el calendario conoce el horario propio de los profesionales. */
describe('CalendarContainerComponent — horarios de profesionales (QUI-977)', () => {
  const block = (provider_id: number, start_time: string, end_time: string): ProviderSchedule => ({
    id: provider_id * 10,
    provider_id,
    day_of_week: 1,
    start_time,
    end_time,
    is_active: true,
  });

  function setup(providers: Partial<ServiceProvider>[], failFor: number[] = []) {
    const service = {
      getCalendar: jasmine.createSpy('getCalendar').and.returnValue(of({})),
      getAvailability: jasmine.createSpy('getAvailability').and.returnValue(of([])),
      getBookableServices: jasmine.createSpy('getBookableServices').and.returnValue(of([])),
      getProviders: jasmine.createSpy('getProviders').and.returnValue(of(providers)),
      getProviderSchedule: jasmine
        .createSpy('getProviderSchedule')
        .and.callFake((id: number) =>
          failFor.includes(id) ? throwError(() => new Error('boom')) : of([block(id, '06:00', '12:00')]),
        ),
    };
    TestBed.configureTestingModule({
      imports: [CalendarContainerComponent],
      providers: [
        { provide: ReservationsService, useValue: service },
        { provide: ToastService, useValue: { error: jasmine.createSpy('error') } },
        { provide: StoreSettingsFacade, useValue: { pos: signal(null) } },
      ],
    });
    const fixture = TestBed.createComponent(CalendarContainerComponent);
    fixture.detectChanges();
    return { fixture, component: fixture.componentInstance, service };
  }

  it('carga solo el horario propio de profesionales activos que no usan el horario de la tienda', () => {
    const { component, service } = setup([
      { id: 1, is_active: true, uses_store_hours: false },
      { id: 2, is_active: true, uses_store_hours: true },
      { id: 3, is_active: false, uses_store_hours: false },
      { id: 4, is_active: true }, // API antigua: sin el campo = horario de la tienda
    ]);
    expect(service.getProviderSchedule.calls.allArgs()).toEqual([[1]]);
    expect(component.providerSchedules()).toEqual([block(1, '06:00', '12:00')]);
  });

  it('si falla el horario de un profesional, conserva el de los demás', () => {
    const { component } = setup(
      [
        { id: 1, is_active: true, uses_store_hours: false },
        { id: 5, is_active: true, uses_store_hours: false },
      ],
      [5],
    );
    expect(component.providerSchedules()).toEqual([block(1, '06:00', '12:00')]);
  });

  it('pasa los horarios a la vista semana y la grilla se amplía', () => {
    const { fixture } = setup([{ id: 1, is_active: true, uses_store_hours: false }]);
    fixture.componentInstance.currentDate.set(new Date(2026, 11, 8, 12, 0));
    fixture.detectChanges();
    const first = (fixture.nativeElement as HTMLElement)
      .querySelector('.week-body .time-label')
      ?.textContent?.trim();
    expect(first).toMatch(/^0?6:00/);
  });
});
