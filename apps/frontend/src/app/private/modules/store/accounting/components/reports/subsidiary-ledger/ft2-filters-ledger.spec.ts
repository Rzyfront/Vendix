import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';

import { SubsidiaryLedgerComponent } from './subsidiary-ledger.component';
import { JournalEntryAdvancedFiltersComponent } from '../../journal-entries/journal-entry-advanced-filters/journal-entry-advanced-filters.component';
import {
  EMPTY_ADVANCED_FILTERS,
  JournalEntryAdvancedFilters,
  advancedFiltersToQuery,
  countAdvancedFilters,
} from '../../journal-entries/journal-entry-advanced-filters/journal-entry-advanced-filters.model';
import { ThirdPartyPickerComponent } from '../../shared/third-party-picker/third-party-picker.component';
import { accountingReducer } from '../../../state/reducers/accounting.reducer';
import { initialAccountingState } from '../../../state/accounting.state';
import * as AccountingActions from '../../../state/actions/accounting.actions';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency/currency.pipe';
import { AuxiliaryLedgerReport } from '../../../interfaces/accounting.interface';

/**
 * FT2 · TT2.2/TT2.4 (RT2.1, RT4.1): filtros de asientos por tercero (NIT o
 * nombre), cuenta, número de documento, fechas y montos; libro auxiliar por
 * cuenta y por tercero con saldo inicial, movimientos con documento enlazado
 * y saldo final. Ningún id en pantalla ni en los campos (DT-68).
 */
const currency = { format: (v: number) => `$${Number(v).toFixed(2)}`, loadCurrency: () => undefined };

function configure() {
  TestBed.configureTestingModule({
    providers: [
      provideZonelessChangeDetection(),
      provideRouter([]),
      provideHttpClient(),
      provideHttpClientTesting(),
      { provide: CurrencyFormatService, useValue: currency },
    ],
  });
}

describe('FT2 · filtros de asientos (RT2.1)', () => {
  beforeEach(configure);

  it('el panel emite los filtros al aplicar y cuenta los activos', async () => {
    const fixture = TestBed.createComponent(JournalEntryAdvancedFiltersComponent);
    fixture.componentRef.setInput('filters', { ...EMPTY_ADVANCED_FILTERS, account_code: '1305' });
    fixture.detectChanges();
    await fixture.whenStable();
    const emitted: JournalEntryAdvancedFilters[] = [];
    fixture.componentInstance.filtersChange.subscribe((f) => emitted.push(f));

    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('[data-testid="advanced-filters-toggle"]')!.textContent).toContain('1');
    (el.querySelector('[data-testid="advanced-filters-toggle"]') as HTMLButtonElement).click();
    fixture.detectChanges();

    const number = el.querySelector('[data-testid="filter-document-number"]') as HTMLInputElement;
    number.value = 'FE-1045';
    number.dispatchEvent(new Event('input'));
    fixture.componentInstance.patch('third_party', '900123456');
    fixture.componentInstance.apply();

    expect(emitted[0]).toEqual({
      ...EMPTY_ADVANCED_FILTERS,
      account_code: '1305',
      source_document_number: 'FE-1045',
      third_party: '900123456',
    });
    // Ningún campo pide un id.
    expect(el.textContent).not.toMatch(/\bID\b/);
  });

  it('solo los filtros con valor llegan a la API', () => {
    expect(
      advancedFiltersToQuery({ ...EMPTY_ADVANCED_FILTERS, third_party: ' ACME ', amount_min: '100' }),
    ).toEqual({ third_party: 'ACME', amount_min: '100' });
    expect(countAdvancedFilters(EMPTY_ADVANCED_FILTERS)).toBe(0);
  });

  it('el estado guarda los filtros, toma las fechas y vuelve a la página 1; limpiar los borra', () => {
    const filters = { ...EMPTY_ADVANCED_FILTERS, third_party: 'ACME', date_from: '2026-01-01', date_to: '2026-06-30' };
    let state = accountingReducer({ ...initialAccountingState, page: 4 }, AccountingActions.setAdvancedFilters({ filters }));
    state = accountingReducer(state, AccountingActions.setEntryTypeFilter({ entry_type_filter: 'manual' }));
    expect(state.advanced_filters).toEqual(filters);
    expect(state.date_from).toBe('2026-01-01');
    expect(state.date_to).toBe('2026-06-30');
    expect(state.entry_type_filter).toBe('manual');
    expect(state.page).toBe(1);
    const cleared = accountingReducer(state, AccountingActions.clearFilters());
    expect(cleared.advanced_filters).toEqual(EMPTY_ADVANCED_FILTERS);
    expect(cleared.entry_type_filter).toBe('');
  });

  it('el buscador de terceros pide por NIT o nombre y guarda el NIT, nunca un id', async () => {
    const http = TestBed.inject(HttpTestingController);
    const fixture = TestBed.createComponent(ThirdPartyPickerComponent);
    fixture.detectChanges();
    const values: Array<string | null> = [];
    fixture.componentInstance.value.subscribe((v) => values.push(v));

    fixture.componentInstance.search$.next('acme');
    await new Promise((r) => setTimeout(r, 300));
    const req = http.expectOne((r) => r.url.endsWith('/store/accounting/third-parties'));
    expect(req.request.params.get('search')).toBe('acme');
    req.flush({
      data: [
        { value: '900123456', name: 'ACME S.A.S.', tax_id: '900123456', display: 'ACME S.A.S. · NIT 900123456-7', type_label: 'Cliente', origins: ['Contabilidad'] },
      ],
    });
    expect(fixture.componentInstance.options()[0].label).toBe('ACME S.A.S. · NIT 900123456-7');

    fixture.componentInstance.onChange('900123456');
    expect(values).toEqual(['900123456']);
    // Texto libre (no está en la lista) → nada elegido.
    fixture.componentInstance.onChange('42');
    expect(values).toEqual(['900123456', null]);
    http.verify();
  });
});

describe('FT2 · libro auxiliar (RT4.1)', () => {
  beforeEach(configure);

  const report: AuxiliaryLedgerReport = {
    account: { code: '1305', name: 'Clientes' },
    third_party: { name: 'ACME S.A.S.', tax_id: '900123456', display: 'ACME S.A.S. · NIT 900123456' },
    date_from: '2026-01-01',
    date_to: '2026-06-30',
    accounts: [
      {
        account_code: '130505',
        account_name: 'Clientes nacionales',
        nature: 'debit',
        nature_label: 'Débito',
        opening_balance: 1000,
        total_debit: 500,
        total_credit: 300,
        closing_balance: 1200,
        lines: [
          {
            entry_id: 11,
            entry_number: 'AS-0011',
            entry_date: '2026-02-10T00:00:00.000Z',
            entry_description: 'Venta',
            line_description: null,
            source: {
              status: 'linked',
              display: 'Factura FE-1045',
              label: 'Factura',
              operation: 'Factura',
              reference: 'FE-1045',
              document_type: 'invoice',
              document_id: 502,
              third_party: null,
              route: { path: '/admin/invoicing/invoices', query_params: { invoiceId: '502' } },
              reversal_of_entry_number: null,
            },
            third_party_name: 'ACME S.A.S.',
            third_party_tax_id: '900123456',
            third_party_display: 'ACME S.A.S. · NIT 900123456',
            store_name: 'Centro',
            debit_amount: 500,
            credit_amount: 0,
            running_balance: 1500,
          },
          {
            entry_id: 12,
            entry_number: 'AS-0012',
            entry_date: '2026-03-05T00:00:00.000Z',
            entry_description: 'Pago cliente',
            line_description: null,
            source: null,
            third_party_name: 'ACME S.A.S.',
            third_party_tax_id: '900123456',
            third_party_display: 'ACME S.A.S. · NIT 900123456',
            store_name: 'Centro',
            debit_amount: 0,
            credit_amount: 300,
            running_balance: 1200,
          },
        ],
      },
    ],
    totals: { opening_balance: 1000, total_debit: 500, total_credit: 300, closing_balance: 1200 },
    lines_truncated: true,
    line_limit: 10000,
  };

  it('consulta por cuenta y tercero (NIT) y pinta inicial, movimientos con documento y final', async () => {
    const http = TestBed.inject(HttpTestingController);
    const fixture = TestBed.createComponent(SubsidiaryLedgerComponent);
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;

    expect(fixture.componentInstance.canQuery()).toBeFalse();
    // Ya no existe el campo «ID del tercero».
    expect(el.textContent).not.toContain('ID del tercero');

    fixture.componentInstance.accountCode.set('1305');
    fixture.componentInstance.thirdParty.set('900123456');
    fixture.componentInstance.dateFrom.set('2026-01-01');
    fixture.componentInstance.dateTo.set('2026-06-30');
    const done = fixture.componentInstance.loadReport();

    const req = http.expectOne((r) => r.url.endsWith('/store/accounting/reports/auxiliary-ledger'));
    expect(req.request.params.get('account_code')).toBe('1305');
    expect(req.request.params.get('third_party')).toBe('900123456');
    expect(req.request.params.get('date_from')).toBe('2026-01-01');
    expect(req.request.params.get('date_to')).toBe('2026-06-30');
    expect(req.request.params.has('third_party_id')).toBeFalse();
    req.flush({ success: true, data: report });
    await done;
    fixture.detectChanges();

    expect(el.querySelector('[data-testid="ledger-opening"]')!.textContent).toContain('$1000.00');
    expect(el.querySelector('[data-testid="ledger-closing"]')!.textContent).toContain('$1200.00');
    const text = el.textContent ?? '';
    expect(text).toContain('Factura FE-1045');
    expect(text).toContain('ACME S.A.S. · NIT 900123456');
    expect(text).toContain('Centro');
    expect(text).toContain('Naturaleza: Débito');
    expect(el.querySelector('[data-testid="ledger-truncated"]')!.textContent).toContain('10.000');
    expect(el.querySelector('[data-testid="ledger-heading"]')!.textContent).toContain('Cuenta: 1305');
    // Componentes de la casa: campos `app-input` y movimientos en tabla/tarjetas.
    expect(el.querySelectorAll('app-input').length).toBe(3);
    expect(el.querySelectorAll('app-responsive-data-view').length).toBe(1);
    expect(text).toContain('AS-0012');
    expect(text).toContain('Pago cliente');
    // Ningún id interno en pantalla (DT-68).
    expect(text).not.toContain('502');
    // FV6 fix1: el filtro de centro de costo pide los centros de la tienda.
    http.expectOne((r) => r.url.endsWith('/store/payroll/cost-centers')).flush({ success: true, data: [] });
    http.verify();
  });

  it('un error del servidor se muestra con su mensaje', async () => {
    const http = TestBed.inject(HttpTestingController);
    const fixture = TestBed.createComponent(SubsidiaryLedgerComponent);
    fixture.detectChanges();
    fixture.componentInstance.accountCode.set('9999');
    const done = fixture.componentInstance.loadReport();
    http
      .expectOne((r) => r.url.endsWith('/store/accounting/reports/auxiliary-ledger'))
      .flush({ message: 'No existe la cuenta 9999 en el plan de cuentas.' }, { status: 404, statusText: 'Not Found' });
    await done;
    fixture.detectChanges();
    expect((fixture.nativeElement as HTMLElement).textContent).toContain('No existe la cuenta 9999');
  });
});

describe('FV6 fix1 · centro de costo en Asientos y Libro auxiliar (P-FV6.2 = A)', () => {
  beforeEach(configure);

  const CENTERS = [
    { id: 11, code: 'ADM', name: 'Administrativo', is_active: true },
    { id: 13, code: 'VEN', name: 'Ventas', is_active: true },
    { id: 14, code: 'BOD', name: 'Bodega', is_active: false },
  ];

  it('Asientos (tienda): el panel ofrece los centros por nombre y aplica su código, nunca el id', async () => {
    const http = TestBed.inject(HttpTestingController);
    const fixture = TestBed.createComponent(JournalEntryAdvancedFiltersComponent);
    fixture.detectChanges();
    const emitted: JournalEntryAdvancedFilters[] = [];
    fixture.componentInstance.filtersChange.subscribe((f) => emitted.push(f));
    const el = fixture.nativeElement as HTMLElement;
    (el.querySelector('[data-testid="advanced-filters-toggle"]') as HTMLButtonElement).click();
    fixture.detectChanges();

    const req = http.expectOne((r) => r.url.endsWith('/store/payroll/cost-centers'));
    expect(req.request.params.get('include_inactive')).toBe('true');
    req.flush({ success: true, data: CENTERS });
    fixture.detectChanges();
    await fixture.whenStable();

    const filter = fixture.debugElement.query(
      (d) => d.name === 'vendix-cost-center-filter',
    ).componentInstance;
    expect(filter.options().map((o: any) => o.label)).toEqual([
      'Todos los centros de costo',
      'Administrativo',
      'Ventas',
      'Bodega (inactivo)',
    ]);
    expect(filter.options().map((o: any) => o.value)).toEqual(['', 'ADM', 'VEN', 'BOD']);
    filter.emit('ven');
    fixture.componentInstance.apply();
    expect(emitted[0]).toEqual({ ...EMPTY_ADVANCED_FILTERS, cost_center: 'VEN' });
    expect(advancedFiltersToQuery(emitted[0])).toEqual({ cost_center: 'VEN' });
    http.verify();
  });

  it('Asientos (organización): no pide centros de una tienda', () => {
    const http = TestBed.inject(HttpTestingController);
    const fixture = TestBed.createComponent(JournalEntryAdvancedFiltersComponent);
    fixture.componentRef.setInput('scope', 'organization');
    fixture.detectChanges();
    (fixture.nativeElement.querySelector('[data-testid="advanced-filters-toggle"]') as HTMLButtonElement).click();
    fixture.detectChanges();
    http.expectNone((r) => r.url.endsWith('/store/payroll/cost-centers'));
    expect(fixture.nativeElement.querySelector('vendix-cost-center-filter')).toBeNull();
  });

  it('sin permiso para leer los centros cae a escribir el código', async () => {
    const http = TestBed.inject(HttpTestingController);
    const fixture = TestBed.createComponent(SubsidiaryLedgerComponent);
    fixture.detectChanges();
    http
      .expectOne((r) => r.url.endsWith('/store/payroll/cost-centers'))
      .flush({ message: 'Forbidden' }, { status: 403, statusText: 'Forbidden' });
    fixture.detectChanges();
    const input = fixture.nativeElement.querySelector('[data-testid="filter-cost-center-code"]') as HTMLInputElement;
    expect(input).not.toBeNull();
    input.value = 'ven';
    input.dispatchEvent(new Event('input'));
    expect(fixture.componentInstance.costCenter()).toBe('VEN');
  });

  it('Libro auxiliar: solo con el centro se puede consultar; manda su código y pinta su columna', async () => {
    const http = TestBed.inject(HttpTestingController);
    const fixture = TestBed.createComponent(SubsidiaryLedgerComponent);
    fixture.detectChanges();
    http.expectOne((r) => r.url.endsWith('/store/payroll/cost-centers')).flush({ success: true, data: CENTERS });
    const el = fixture.nativeElement as HTMLElement;

    expect(fixture.componentInstance.canQuery()).toBeFalse();
    fixture.componentInstance.costCenter.set('VEN');
    expect(fixture.componentInstance.canQuery()).toBeTrue();
    const done = fixture.componentInstance.loadReport();
    const req = http.expectOne((r) => r.url.endsWith('/store/accounting/reports/auxiliary-ledger'));
    expect(req.request.params.get('cost_center')).toBe('VEN');
    expect(req.request.params.has('account_code')).toBeFalse();
    req.flush({
      success: true,
      data: {
        account: null,
        third_party: null,
        cost_center: { code: 'VEN', name: 'Ventas' },
        date_from: null,
        date_to: null,
        accounts: [
          {
            account_code: '5205',
            account_name: 'Gastos de personal (ventas)',
            nature: 'debit',
            nature_label: 'Débito',
            opening_balance: 0,
            total_debit: 2500,
            total_credit: 0,
            closing_balance: 2500,
            lines: [
              {
                entry_id: 16,
                entry_number: 'AS-0016',
                entry_date: '2026-03-31T00:00:00.000Z',
                entry_description: 'Causación nómina',
                line_description: null,
                source: null,
                third_party_name: null,
                third_party_tax_id: null,
                third_party_display: null,
                store_name: 'Centro',
                cost_center_name: 'Ventas',
                debit_amount: 2500,
                credit_amount: 0,
                running_balance: 2500,
              },
            ],
          },
        ],
        totals: { opening_balance: 0, total_debit: 2500, total_credit: 0, closing_balance: 2500 },
        lines_truncated: false,
        line_limit: 10000,
      },
    });
    await done;
    fixture.detectChanges();

    expect(el.querySelector('[data-testid="ledger-heading"]')!.textContent).toContain('Centro de costo: Ventas');
    expect(fixture.componentInstance.lineColumns().map((c) => c.label)).toContain('Centro de costo');
    expect(el.textContent).toContain('Ventas');
    expect(el.textContent).not.toMatch(/\b13\b/);
    http.verify();
  });
});
