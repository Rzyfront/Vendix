import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of } from 'rxjs';

import { OrgLocationsComponent } from './locations.component';
import { OrgInventoryService } from '../../services/org-inventory.service';
import { OrganizationStoresService } from '../../../stores/services/organization-stores.service';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import {
  DialogService,
  ToastService,
} from '../../../../../../shared/components/index';

/** QUI-1269: elegir una bodega abre su modal o explica por qué no. */
describe('OrgLocationsComponent · abrir una bodega (QUI-1269)', () => {
  const row = { id: 4, name: 'Bodega Norte' };
  let warning: jasmine.Spy;

  function create(permissions: string[]): OrgLocationsComponent {
    warning = jasmine.createSpy('warning');
    TestBed.configureTestingModule({
      imports: [OrgLocationsComponent],
      providers: [
        {
          provide: OrgInventoryService,
          useValue: { getLocations: () => of({ success: true, data: [row] }) },
        },
        {
          provide: OrganizationStoresService,
          useValue: { getStores: () => of({ data: [] }) },
        },
        { provide: ToastService, useValue: { warning } },
        { provide: DialogService, useValue: {} },
        {
          provide: AuthFacade,
          useValue: {
            hasPermission: (p: string) => permissions.includes(p),
            operatingScope: signal('ORGANIZATION'),
          },
        },
      ],
    });
    TestBed.overrideComponent(OrgLocationsComponent, {
      set: { template: '', imports: [] },
    });
    return TestBed.createComponent(OrgLocationsComponent).componentInstance;
  }

  it('con permiso abre el modal con los datos de la bodega', () => {
    const component = create(['organization:inventory:locations:update']);
    component.onRowClick(row);

    expect(component.is_modal_open()).toBeTrue();
    expect(component.selected_item()).toEqual(row);
    expect(warning).not.toHaveBeenCalled();
  });

  it('sin permiso no abre el modal y lo indica', () => {
    const component = create([]);
    component.onRowClick(row);

    expect(component.is_modal_open()).toBeFalse();
    expect(warning).toHaveBeenCalledOnceWith(
      jasmine.stringContaining('No tienes permiso para abrir la ubicación'),
    );
  });
});
