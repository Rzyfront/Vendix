import { TestBed } from '@angular/core/testing';
import { HttpHeaders, HttpResponse } from '@angular/common/http';
import { of } from 'rxjs';
import { PayrollSettlementAuditComponent } from './payroll-settlement-audit.component';
import { PayrollSettlementAuditApiService } from './services/payroll-settlement-audit-api.service';
import { CurrencyFormatService } from '../../../../shared/pipes/currency/currency.pipe';
import { ToastService } from '../../../../shared/components/index';
import { SettlementDifferencesReport } from './interfaces/settlement-differences.interface';

describe('PayrollSettlementAuditComponent (QUI-1126)', () => {
  const report: SettlementDifferencesReport = {
    rows: [
      {
        settlement_id: 1,
        settlement_number: 'LIQ-0001',
        status: 'paid',
        status_label: 'Pagada',
        organization_id: 7,
        organization_name: 'Acme SAS',
        store_name: 'Centro',
        employee_id: 11,
        employee_name: 'Ana Pérez',
        employee_document: 'CC 123',
        termination_date: '2026-06-30T00:00:00.000Z',
        termination_reason_label: 'Renuncia voluntaria',
        salary_type_label: 'Ordinario',
        base_salary: 1_423_500,
        enjoyed_vacation_days: 0,
        paid: { severance: 1, severance_interest: 1, bonus: 1, vacation: 1, indemnification: 0, total: 4 },
        expected: { severance: 1, severance_interest: 1, bonus: 1, vacation: 1, indemnification: 0, total: 206_004 },
        difference: { severance: 0, severance_interest: 0, bonus: 0, vacation: 0, indemnification: 0, total: 206_000 },
        direction: 'owed',
        direction_label: 'A favor del empleado',
        defects: ['Auxilio de transporte en la base'],
        defects_label: 'Auxilio de transporte en la base',
      },
    ],
    by_employee: [],
    summary: {
      settlements: 1,
      employees: 1,
      with_difference: 1,
      owed_count: 1,
      owed_total: 206_000,
      overpaid_count: 0,
      overpaid_total: 0,
      paid_total: 4,
      expected_total: 206_004,
      net_difference: 206_000,
      truncated: false,
    },
  };

  let api: jasmine.SpyObj<PayrollSettlementAuditApiService>;

  beforeEach(() => {
    api = jasmine.createSpyObj('PayrollSettlementAuditApiService', ['getDifferences', 'exportFile']);
    api.getDifferences.and.returnValue(of({ success: true, data: report }));

    TestBed.configureTestingModule({
      imports: [PayrollSettlementAuditComponent],
      providers: [
        { provide: PayrollSettlementAuditApiService, useValue: api },
        { provide: CurrencyFormatService, useValue: { format: (v: number) => `$${v}` } },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['error']) },
      ],
    });
  });

  it('loads approved and paid settlements on open and exposes the summary', () => {
    const fixture = TestBed.createComponent(PayrollSettlementAuditComponent);
    fixture.componentInstance.ngOnInit();

    expect(api.getDifferences).toHaveBeenCalledWith({
      date_from: undefined,
      date_to: undefined,
      include_pending: false,
    });
    expect(fixture.componentInstance.rows().length).toBe(1);
    expect(fixture.componentInstance.summary().owed_total).toBe(206_000);
  });

  it('sends the date filters and the pending switch to the report and the downloads', () => {
    const fixture = TestBed.createComponent(PayrollSettlementAuditComponent);
    const component = fixture.componentInstance;
    component.filters.setValue({ from: '2026-01-01', to: '2026-06-30' });
    component.onIncludePendingChange(true);

    const expected = { date_from: '2026-01-01', date_to: '2026-06-30', include_pending: true };
    expect(api.getDifferences).toHaveBeenCalledWith(expected);

    api.exportFile.and.returnValue(
      of(
        new HttpResponse<Blob>({
          body: new Blob(['x']),
          headers: new HttpHeaders({ 'Content-Disposition': 'attachment; filename="d.xlsx"' }),
        }),
      ),
    );
    const click = spyOn(HTMLAnchorElement.prototype, 'click');
    component.onActionClick('xlsx');

    expect(api.exportFile).toHaveBeenCalledWith(expected, 'xlsx');
    expect(click).toHaveBeenCalled();
    expect(component.isExporting()).toBeFalse();
  });
});
