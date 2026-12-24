import { Type, provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router, convertToParamMap } from '@angular/router';
import { of } from 'rxjs';

import { AuthFacade } from '../../../core/store/auth/auth.facade';
import { DialogService, ToastService } from '../../../shared/components/index';
import { CurrencyFormatService } from '../../../shared/pipes/currency';
import { ListUrlStateService } from '../../../shared/services/list-url-state.service';
import { ContractsService } from './contracts/services/contracts.service';
import { DispatchNoteListComponent } from './dispatch-notes/components/dispatch-note-list/dispatch-note-list.component';
import { DispatchNotePrintService } from './dispatch-notes/services/dispatch-note-print.service';
import { DispatchNotesService } from './dispatch-notes/services/dispatch-notes.service';
import { SuppliersService } from './inventory/services';
import { SuppliersComponent } from './inventory/suppliers/suppliers.component';
import { MemberBulkScannerService } from './memberships/members/services/member-bulk-scanner.service';
import { MembershipMembersListPageComponent } from './memberships/members/pages/members-list-page/members-list-page.component';
import { MembershipsService } from './memberships/members/services';
import { PlanillasListComponent } from './planillas-rutas/components/planillas-list/planillas-list.component';
import { PlanillasRutasService } from './planillas-rutas/services/planillas-rutas.service';
import { QuotationsComponent } from './quotations/quotations.component';
import { QuotationsService } from './quotations/services/quotations.service';

/** QUI-1331 — abrir un detalle y volver deja la lista como estaba. */
const LISTS: Array<{
  name: string;
  path: string;
  component: Type<unknown>;
  service: Type<unknown>;
  method: string;
  url: Record<string, string>;
  query: Record<string, unknown>;
}> = [
  { name: 'cotizaciones', path: '/admin/orders/quotations', component: QuotationsComponent, service: QuotationsService, method: 'getQuotations', url: { status: 'sent' }, query: { status: 'sent' } },
  { name: 'remisiones', path: '/admin/orders/dispatch-notes', component: DispatchNoteListComponent, service: DispatchNotesService, method: 'getDispatchNotes', url: { status: 'draft', reason: 'loan' }, query: { status: 'draft', reason: 'loan' } },
  { name: 'rutas', path: '/admin/orders/rutas', component: PlanillasListComponent, service: PlanillasRutasService, method: 'list', url: { status: 'closed', pending_close: 'true' }, query: { status: 'closed', pending_close: true } },
  { name: 'proveedores', path: '/admin/inventory/suppliers', component: SuppliersComponent, service: SuppliersService, method: 'getSuppliers', url: { state: 'archived' }, query: { state: 'archived' } },
  { name: 'miembros', path: '/admin/memberships/members', component: MembershipMembersListPageComponent, service: MembershipsService, method: 'listPaginated', url: { status: 'frozen' }, query: { status: 'frozen' } },
];

describe('Los filtros se conservan al volver del detalle', () => {
  for (const list of LISTS) {
    const open = (queryParams: Record<string, string>) => {
      const load = jasmine.createSpy(list.method).and.returnValue(
        of({ data: [], meta: { total: 0 }, pagination: { page: 1, limit: 10, total: 0, totalPages: 1 } }),
      );
      const router = {
        navigate: jasmine.createSpy('navigate').and.resolveTo(true),
        routerState: { snapshot: { root: { queryParams } } },
      };
      TestBed.overrideComponent(list.component, { set: { template: '', imports: [] } });
      TestBed.configureTestingModule({
        providers: [
          provideZonelessChangeDetection(),
          { provide: Router, useValue: router },
          { provide: ActivatedRoute, useValue: { queryParamMap: of(convertToParamMap({})) } },
          ...[ContractsService, DispatchNotePrintService, MemberBulkScannerService, DialogService, ToastService, CurrencyFormatService].map(
            (provide) => ({ provide, useValue: { loadCurrency: () => undefined, format: String } }),
          ),
          {
            provide: AuthFacade,
            useValue: {
              operatingScope: () => 'STORE',
              storeIndustries: () => [],
              userPermissions: () => [],
              userRoles: () => [],
              hasAnyPermission: () => false,
              hasPermission: () => false,
            },
          },
          { provide: list.service, useValue: { [list.method]: load, getQuotationStats: () => of({}) } },
        ],
      });
      const fixture = TestBed.createComponent(list.component);
      fixture.detectChanges();
      return { load };
    };

    it(`${list.name}: abre con los filtros, la búsqueda y la página de la URL`, () => {
      const { load } = open({ ...list.url, search: 'ana', page: '3' });
      expect(load).toHaveBeenCalledTimes(1);
      expect(load.calls.mostRecent().args[0]).toEqual(
        jasmine.objectContaining({ ...list.query, search: 'ana', page: 3 }),
      );
      expect(TestBed.inject(ListUrlStateService).returnParams(list.path)).toEqual({
        ...list.url,
        search: 'ana',
        page: '3',
      });
    });

    it(`${list.name}: sin filtros en la URL abre limpia`, () => {
      const { load } = open({});
      const query = load.calls.mostRecent().args[0];
      expect(query.page).toBe(1);
      expect(query.search).toBeUndefined();
      for (const key of Object.keys(list.query)) expect(query[key]).toBeUndefined();
      expect(TestBed.inject(ListUrlStateService).returnParams(list.path)).toBeUndefined();
    });
  }
});
