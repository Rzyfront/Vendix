import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of } from 'rxjs';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import { ToastService } from '../../../../../../../shared/components/index';
import { HOME_PANEL_ID } from '../../../../dashboard/home-panels/home-panel-memory.service';
import { LodgingReservationsService } from '../../services/lodging-reservations.service';
import { UnitTypesService } from '../../../rooms/services/unit-types.service';
import { HospitalityRackPageComponent } from './rack-page.component';

describe('HospitalityRackPageComponent en el Panel principal', () => {
  it('al volver conserva búsqueda, tipo, ventana y fecha; «Hoy» no queda fijado', () => {
    const rack = jasmine.createSpy('rack').and.returnValue(of({ types: [] }));
    spyOn(window, 'matchMedia').and.returnValue({
      matches: true,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    } as unknown as MediaQueryList);
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: HOME_PANEL_ID, useValue: 'occupancy' },
        {
          provide: AuthFacade,
          useValue: {
            ownerFlag: () => false,
            hasPermission: () => false,
            userStore: signal({ id: 5 }),
            userId: signal(1),
          },
        },
        { provide: LodgingReservationsService, useValue: { rack } },
        { provide: StoreSettingsFacade, useValue: { timezone: () => 'America/Bogota' } },
        { provide: ToastService, useValue: {} },
        { provide: UnitTypesService, useValue: {} },
      ],
    });
    // Solo importa el estado: sin plantilla ni modales.
    TestBed.overrideComponent(HospitalityRackPageComponent, { set: { template: '', imports: [] } });
    const open = () => {
      const fixture = TestBed.createComponent(HospitalityRackPageComponent);
      fixture.detectChanges();
      return fixture;
    };

    const first = open();
    first.componentInstance.searchTerm.set('suite');
    first.componentInstance.onFilterChange({ unit_type_id: '3', days: '30' });
    first.componentInstance.goTo('2027-01-10');
    first.detectChanges();
    first.destroy();
    rack.calls.reset();

    const second = open();
    expect(rack.calls.allArgs()).toEqual([['2027-01-10', '2027-02-09']]);
    expect(second.componentInstance.searchTerm()).toBe('suite');
    expect(second.componentInstance.filterValues()['unit_type_id']).toBe('3');
    second.componentInstance.goToday();
    second.detectChanges();
    second.destroy();

    expect(open().componentInstance['pickedFrom']()).toBeNull();
  });
});
