import { NO_ERRORS_SCHEMA, provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of } from 'rxjs';

import { OrgPayrollEmployeesComponent } from './org-payroll-employees.component';
import { OrgPayrollOpsService, OrgEmployee } from '../services/org-payroll-ops.service';
import { OrganizationStoresService } from '../../stores/services/organization-stores.service';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { ApiErrorService } from '../../../../../core/services/api-error.service';
import { ToastService } from '../../../../../shared/components/index';

/** F7b · F7-R6, F7-R17: «Tienda» column by NAME, filter by establishment, gated writes. */
describe('OrgPayrollEmployeesComponent (F7b)', () => {
  const employee = (id: number, store: string | null): OrgEmployee => ({
    id,
    first_name: 'Ana',
    last_name: `Pérez ${id}`,
    document_type: 'CC',
    document_number: `100${id}`,
    status: 'active',
    base_salary: 1500000,
    primary_store: store ? { id: id * 10, name: store } : null,
    store_name: store,
  });

  function setup(permissions: string[]) {
    const api = jasmine.createSpyObj<OrgPayrollOpsService>('OrgPayrollOpsService', [
      'listEmployees',
      'createEmployee',
      'assignPrimaryStore',
    ]);
    api.listEmployees.and.returnValue(
      of({ success: true, data: [employee(1, 'Norte'), employee(2, null)], meta: { total: 2, total_pages: 1 } }),
    );
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: OrgPayrollOpsService, useValue: api },
        {
          provide: OrganizationStoresService,
          useValue: { getStores: () => of({ data: [{ id: 10, name: 'Norte' }, { id: 20, name: 'Sur' }] }) },
        },
        { provide: AuthFacade, useValue: { hasPermission: (p: string) => permissions.includes(p) } },
        { provide: ApiErrorService, useValue: { humanize: (_e: unknown, m: string) => m } },
        { provide: ToastService, useValue: { success: () => undefined, error: () => undefined } },
      ],
    });
    TestBed.overrideComponent(OrgPayrollEmployeesComponent, {
      set: { imports: [], schemas: [NO_ERRORS_SCHEMA] },
    });
    const fixture = TestBed.createComponent(OrgPayrollEmployeesComponent);
    fixture.detectChanges();
    return { fixture, api, component: fixture.componentInstance };
  }

  it('shows the store NAME in the «Tienda» column, never an id', () => {
    const { component } = setup([]);
    const column = component.columns.find((c) => c.label === 'Tienda')!;
    expect(column.key).toBe('store_name');
    expect(component.employees().map((e) => e.store_name)).toEqual(['Norte', null]);
    expect(component.withoutStoreCount()).toBe(1);
    expect(JSON.stringify(component.columns)).not.toContain('store_id');
  });

  it('filters by establishment on the server', () => {
    const { component, api } = setup([]);
    component.onFilterChange({ store_id: '20' });
    expect(api.listEmployees).toHaveBeenCalledWith(jasmine.objectContaining({ store_id: '20' }));
    const filter = component.filterConfigs().find((f) => f.key === 'store_id')!;
    expect(filter.options!.map((o) => o.label)).toEqual(['Todos', 'Norte', 'Sur']);
  });

  it('hides the write actions without the organization write permissions', () => {
    const { component } = setup(['organization:payroll:employees:read']);
    expect(component.canCreate()).toBeFalse();
    expect(component.actions()).toEqual([]);
  });

  it('offers creating and assigning the store with the write permissions', () => {
    const { component } = setup([
      'organization:payroll:employees:create',
      'organization:payroll:employees:update',
    ]);
    expect(component.canCreate()).toBeTrue();
    expect(component.actions().map((a) => a.label)).toEqual(['Asignar tienda']);
  });
});
