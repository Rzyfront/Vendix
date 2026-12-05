import { TestBed, ComponentFixture } from '@angular/core/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { ActivatedRoute, Router, convertToParamMap, provideRouter } from '@angular/router';
import { HttpErrorResponse, provideHttpClient } from '@angular/common/http';
import { of, throwError } from 'rxjs';

import { OrgJournalEntriesComponent } from './journal-entries.component';
import { OrgAccountingService } from '../../services/org-accounting.service';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';

/**
 * FQ2 (RQ2.8, RQ2.9) — Libro diario: si la carga falla se ve el mensaje real
 * y «Reintentar»; nunca «Sin asientos» ni el texto crudo de la red.
 */
describe('OrgJournalEntriesComponent — fallo de carga (FQ2)', () => {
  let fixture: ComponentFixture<OrgJournalEntriesComponent>;
  let getEntries: jasmine.Spy;

  function setup(first: unknown, permissions: string[] = [], params: Record<string, string> = {}) {
    getEntries = jasmine.createSpy('getJournalEntries').and.returnValues(first, of({
      data: [],
      meta: { total: 0, page: 1, limit: 25, totalPages: 1 },
    }));
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        provideHttpClient(),
        {
          provide: OrgAccountingService,
          useValue: {
            getJournalEntries: getEntries,
            getSourceDocumentTypes: () => of({ data: [{ value: 'invoice', label: 'Factura' }] }),
          },
        },
        {
          provide: AuthFacade,
          useValue: { hasPermission: (p: string) => permissions.includes(p) },
        },
        {
          provide: CurrencyFormatService,
          useValue: { loadCurrency: () => undefined, format: (v: unknown) => String(v) },
        },
        {
          provide: ActivatedRoute,
          useValue: {
            queryParamMap: of(convertToParamMap(params)),
            snapshot: { queryParamMap: convertToParamMap(params) },
          },
        },
      ],
    });
    fixture = TestBed.createComponent(OrgJournalEntriesComponent);
    fixture.detectChanges();
  }

  const text = () => (fixture.nativeElement as HTMLElement).textContent ?? '';

  it('un error de red muestra «No pudimos cargar los asientos» con Reintentar, nunca «Sin asientos»', () => {
    setup(throwError(() => new HttpErrorResponse({ status: 0, error: new ProgressEvent('error') })));
    fixture.detectChanges();

    expect(text()).toContain('No pudimos cargar los asientos');
    expect(text()).toContain('Revisa tu conexión');
    expect(text()).not.toContain('Sin asientos');
    expect(text()).not.toContain('Http failure');
    expect(text()).toContain('Reintentar');
  });

  it('un 500 con número de soporte lo muestra en el estado de error', () => {
    setup(
      throwError(
        () =>
          new HttpErrorResponse({
            status: 500,
            error: { error_code: 'SYS_INTERNAL_001', request_id: 'req-88' },
          }),
      ),
    );
    fixture.detectChanges();

    expect(text()).toContain('req-88');
  });

  it('Reintentar vuelve a pedir los asientos y limpia el error', () => {
    setup(throwError(() => new HttpErrorResponse({ status: 409, error: { error_code: 'SYS_IN_USE_001' } })));
    fixture.detectChanges();
    expect(getEntries).toHaveBeenCalledTimes(1);

    const retry = Array.from(
      (fixture.nativeElement as HTMLElement).querySelectorAll('app-empty-state button'),
    ).find((b) => b.textContent?.includes('Reintentar')) as HTMLButtonElement;
    retry.click();
    fixture.detectChanges();

    expect(getEntries).toHaveBeenCalledTimes(2);
    expect(text()).not.toContain('No pudimos cargar los asientos');
  });

  it('el detalle del asiento muestra sus líneas: cuenta, descripción, débito y crédito (C-22)', () => {
    setup(
      of({
        data: [
          {
            id: 9,
            entry_number: 'AS-0009',
            total_debit: 500,
            total_credit: 500,
            accounting_entry_lines: [
              { id: 1, description: 'Venta de contado', debit_amount: 500, credit_amount: 0, account: { id: 3, code: '110505', name: 'Caja general' } },
              { id: 2, description: 'Ingreso por ventas', debit_amount: 0, credit_amount: 500, account: { id: 4, code: '413505', name: 'Ventas' } },
            ],
          },
        ],
        meta: { total: 1, page: 1, limit: 25, totalPages: 1 },
      }),
    );
    fixture.detectChanges();
    fixture.componentInstance.selectEntry(fixture.componentInstance.rows()[0]);
    fixture.detectChanges();

    const lines = (fixture.nativeElement as HTMLElement).querySelector('[data-testid="entry-lines"]');
    expect(lines).not.toBeNull();
    const t = lines!.textContent ?? '';
    expect(t).toContain('110505 · Caja general');
    expect(t).toContain('Venta de contado');
    expect(t).toContain('413505 · Ventas');
    expect(t).toContain('Ingreso por ventas');
  });

  it('«Nuevo asiento» solo se ve con organization:accounting:journal_entries:create (P3-4)', () => {
    const empty = of({ data: [], meta: { total: 0, page: 1, limit: 25, totalPages: 1 } });
    const button = () =>
      (fixture.nativeElement as HTMLElement).querySelector('[data-testid="journal-new-entry"]');

    setup(empty);
    expect(button()).toBeNull();

    TestBed.resetTestingModule();
    setup(empty, ['organization:accounting:journal_entries:create']);
    expect(button()).not.toBeNull();
  });

  // FT2 · TT2.2 (RT2.1): filtros por tercero, cuenta y documento origen.
  describe('filtros FT2', () => {
    const empty = () => of({ data: [], meta: { total: 0, page: 1, limit: 25, totalPages: 1 } });

    it('los filtros de la URL llegan a la API: tercero por NIT, cuenta, documento, fechas y montos', () => {
      setup(empty(), [], {
        third_party: '900123456',
        account_code: '1305',
        source_document_type: 'invoice',
        source_document_number: 'FE-1045',
        date_to: '2026-06-30',
        amount_min: '100',
        store_id: '71',
      });
      expect(getEntries).toHaveBeenCalledWith(
        jasmine.objectContaining({
          third_party: '900123456',
          account_code: '1305',
          source_document_type: 'invoice',
          source_document_number: 'FE-1045',
          date_to: '2026-06-30',
          amount_min: '100',
          store_id: '71',
        }),
      );
      expect(fixture.componentInstance.hasActiveFilters()).toBeTrue();
      expect(fixture.componentInstance.establishmentStoreId()).toBe(71);
    });

    it('«Más filtros» escribe los filtros en la URL y «Tipo» usa los tipos reales del asiento', () => {
      setup(empty());
      const router = TestBed.inject(Router);
      const navigate = spyOn(router, 'navigate').and.resolveTo(true);
      fixture.componentInstance.onAdvancedFiltersChange({
        date_from: '',
        date_to: '',
        third_party: 'ACME S.A.S.',
        account_code: '1305',
        source_document_number: '',
        amount_min: '',
        amount_max: '',
      });
      const query = navigate.calls.mostRecent().args[1]!.queryParams as Record<string, unknown>;
      expect(query).toEqual(
        jasmine.objectContaining({ third_party: 'ACME S.A.S.', account_code: '1305', source_document_number: null, page: 1 }),
      );

      const types = fixture.componentInstance.filterConfigs().find((f) => f.key === 'entry_type')!;
      const values = (types.options ?? []).map((o) => o.value);
      expect(values).toContain('auto_invoice');
      expect(values).not.toContain('automatic');
      const docs = fixture.componentInstance.filterConfigs().find((f) => f.key === 'source_document_type')!;
      expect((docs.options ?? []).map((o) => o.label)).toContain('Factura');
    });

    it('el panel «Más filtros» se abre y no muestra ids', () => {
      setup(empty());
      const el = fixture.nativeElement as HTMLElement;
      (el.querySelector('[data-testid="advanced-filters-toggle"]') as HTMLButtonElement).click();
      fixture.detectChanges();
      const panel = el.querySelector('[data-testid="advanced-filters-panel"]');
      expect(panel).not.toBeNull();
      expect(panel!.textContent).toContain('Cuenta (incluye subcuentas)');
      expect(panel!.textContent).toContain('Número de documento origen');
    });
  });
});
