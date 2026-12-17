import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { NO_ERRORS_SCHEMA, provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router, convertToParamMap } from '@angular/router';
import { Store } from '@ngrx/store';
import { NEVER, Observable, of, throwError } from 'rxjs';

import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../core/store/store-settings/store-settings.facade';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency';
import {
  StoreUserLookupService,
  StoreUserOption,
} from '../../../../../shared/services/store-user-lookup.service';
import { PaymentsReportService } from '../../shared/services/payments-report.service';
import { PEOPLE_FILTER_ERROR } from '../../shared/utils/payments-filters.util';
import { ReportViewerComponent } from '../components/report-viewer/report-viewer.component';
import { getReportById } from '../config/report-registry';
import { ReportExportService } from '../services/report-export.service';
import { ReportsDataService } from '../services/reports-data.service';
import { selectSelectedReport } from '../state/reports.selectors';
import { GenericReportPageComponent } from './generic-report-page/generic-report-page.component';
import { PaymentsReportPageComponent } from './payments/payments-report-page.component';

/**
 * QUI-1284 · «Vendedor» y «Cobrado por» en los reportes. El gerente no tiene
 * `store:users:read`: las opciones salen de la lista propia de los reportes, y
 * una falla al cargarla se dice en el filtro en vez de verse como «no hay nadie».
 */
describe('filtros por persona de los reportes', () => {
  const PEOPLE: StoreUserOption[] = [
    { id: 2, name: 'Ana Ruiz' },
    { id: 3, name: 'Juan Paz' },
  ];
  const PERSON_FILTERS = ['seller_user_id', 'collected_by_user_id'];
  let reportPeople: jasmine.Spy<() => Observable<StoreUserOption[]>>;

  beforeEach(() => {
    reportPeople = jasmine.createSpy('reportPeople');
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: StoreUserLookupService, useValue: { reportPeople } },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['error', 'success']) },
        { provide: Router, useValue: { navigate: () => Promise.resolve(true) } },
        {
          provide: ActivatedRoute,
          useValue: { snapshot: { data: {} }, queryParamMap: of(convertToParamMap({})) },
        },
      ],
    });
  });

  describe('Pagos', () => {
    function renderPage() {
      TestBed.configureTestingModule({
        providers: [
          {
            provide: PaymentsReportService,
            useValue: {
              getPayments: () => NEVER,
              getSummary: () => NEVER,
              getStorePaymentMethods: () => of([]),
            },
          },
          { provide: AuthFacade, useValue: { userStore: signal(null) } },
          { provide: StoreSettingsFacade, useValue: { timezone: () => 'America/Bogota' } },
          { provide: CurrencyFormatService, useValue: { format: String } },
          { provide: ReportExportService, useValue: {} },
        ],
      });
      TestBed.overrideComponent(PaymentsReportPageComponent, {
        set: { template: '', imports: [], schemas: [NO_ERRORS_SCHEMA] },
      });
      return TestBed.createComponent(PaymentsReportPageComponent).componentInstance;
    }
    const personFilters = (page = renderPage()) =>
      page.filterConfigs().filter((f) => PERSON_FILTERS.includes(f.key));

    it('ofrece a todo el personal en los dos filtros', () => {
      reportPeople.and.returnValue(of(PEOPLE));
      const filters = personFilters();
      expect(filters.length).toBe(2);
      for (const filter of filters) {
        expect(filter.options?.map((o) => o.label)).toEqual(['Ana Ruiz', 'Juan Paz']);
        expect(filter.helpText).toBeUndefined();
      }
    });

    it('si la lista falla, los dos filtros lo dicen', () => {
      reportPeople.and.returnValue(throwError(() => new Error('403')));
      expect(personFilters().map((f) => f.helpText)).toEqual([
        PEOPLE_FILTER_ERROR,
        PEOPLE_FILTER_ERROR,
      ]);
    });

    it('«Actualizar» vuelve a pedir la lista solo si había fallado', () => {
      reportPeople.and.returnValue(throwError(() => new Error('403')));
      const page = renderPage();
      expect(page.dropdownActions().map((a) => a.action)).toContain('refresh');

      reportPeople.and.returnValue(of(PEOPLE));
      page.onActionClick('refresh');
      for (const filter of personFilters(page)) {
        expect(filter.options?.length).toBe(2);
        expect(filter.helpText).toBeUndefined();
      }
      page.onActionClick('refresh');
      expect(reportPeople).toHaveBeenCalledTimes(2);
    });
  });

  describe('reportes del registro', () => {
    function renderPage() {
      const report = getReportById('payments-by-collector')!;
      TestBed.configureTestingModule({
        providers: [
          {
            provide: Store,
            useValue: {
              dispatch: () => undefined,
              select: (selector: unknown) =>
                selector === selectSelectedReport ? of(report) : NEVER,
            },
          },
          { provide: ReportsDataService, useValue: { clearCache: () => undefined } },
        ],
      });
      TestBed.overrideComponent(GenericReportPageComponent, {
        set: { template: '', imports: [] },
      });
      const fixture = TestBed.createComponent(GenericReportPageComponent);
      fixture.detectChanges();
      return fixture.componentInstance;
    }

    it('ofrece a todo el personal', () => {
      reportPeople.and.returnValue(of(PEOPLE));
      const page = renderPage();
      expect(page.staffOptions().map((o) => o.label)).toEqual(['Ana Ruiz', 'Juan Paz']);
      expect(page.staffOptionsFailed()).toBeFalse();
    });

    it('si la lista falla lo marca, y «Actualizar» la vuelve a pedir', () => {
      reportPeople.and.returnValue(throwError(() => new Error('403')));
      const page = renderPage();
      expect(page.staffOptionsFailed()).toBeTrue();

      reportPeople.and.returnValue(of(PEOPLE));
      page.onRefresh();
      expect(page.staffOptionsFailed()).toBeFalse();
      expect(page.staffOptions().length).toBe(2);
    });

    it('el visor pone el aviso en «Vendedor» y «Cobrado por»', () => {
      TestBed.overrideComponent(ReportViewerComponent, { set: { template: '', imports: [] } });
      const fixture = TestBed.createComponent(ReportViewerComponent);
      fixture.componentRef.setInput('report', getReportById('payments-by-collector')!);
      const helpTexts = () =>
        fixture.componentInstance
          .filterConfigs()
          .filter((f) => PERSON_FILTERS.includes(f.key))
          .map((f) => f.helpText);

      expect(helpTexts()).toEqual([undefined, undefined]);
      fixture.componentRef.setInput('staffOptionsFailed', true);
      expect(helpTexts()).toEqual([PEOPLE_FILTER_ERROR, PEOPLE_FILTER_ERROR]);
    });
  });
});
