import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import { TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection, signal } from '@angular/core';
import { provideHttpClient } from '@angular/common/http';
import {
  HttpTestingController,
  provideHttpClientTesting,
} from '@angular/common/http/testing';
import { environment } from '../../../../../../../environments/environment';
import { IcaReportSectionComponent } from './ica-report-section.component';

describe('IcaReportSectionComponent — RQ5.4 (ICA)', () => {
  let http: HttpTestingController;
  const reportUrl = `${environment.apiUrl}/store/taxes/ica/report`;

  beforeEach(() => {
    TestBed.configureTestingModule({
      imports: [IcaReportSectionComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        {
          provide: CurrencyFormatService,
          useValue: {
            currencySymbol: signal('$'), currencyFormatStyle: () => 'comma_dot',
            currencyDecimals: () => 0, loadCurrency: () => {}, format: (v: number) => String(v),
          },
        },
      ],
    });
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => http.verify());

  const emptyReport = {
    period: '2026-B1',
    date_range: { start: '', end: '' },
    total_base: 0,
    total_ica: 0,
    invoice_count: 0,
    breakdown: [],
  };

  it('offers only bimonthly and annual periodicity and requests a bimester period', () => {
    const fixture = TestBed.createComponent(IcaReportSectionComponent);
    const component = fixture.componentInstance;
    const req = http.expectOne((r) => r.url === reportUrl);

    expect(component.periodTypeOptions.map((o) => o.label)).toEqual(['Bimestral', 'Anual']);
    expect(req.request.params.get('period')).toMatch(/^\d{4}-B[1-6]$/);
    req.flush({ data: emptyReport });
  });

  it('shows ICA_RATE_NOT_CONFIGURED as a warning, not as "Sin movimientos"', async () => {
    const fixture = TestBed.createComponent(IcaReportSectionComponent);
    http.expectOne((r) => r.url === reportUrl).flush({
      data: {
        ...emptyReport,
        warnings: [
          { code: 'ICA_RATE_NOT_CONFIGURED', store_id: 7, store_name: 'Tienda Norte' },
        ],
      },
    });
    await fixture.whenStable();
    const text: string = fixture.nativeElement.textContent;

    expect(text).toContain('No hay una tarifa ICA configurada');
    expect(text).toContain('Tienda Norte');
    expect(text).not.toContain('Sin movimientos ICA');
  });

  it('shows the SIMPLE regime note instead of figures', async () => {
    const fixture = TestBed.createComponent(IcaReportSectionComponent);
    http.expectOne((r) => r.url === reportUrl).flush({
      data: {
        ...emptyReport,
        ica_not_applicable: true,
        note: 'Pertenece al Régimen Simple de Tributación.',
        warnings: [],
      },
    });
    await fixture.whenStable();
    const text: string = fixture.nativeElement.textContent;

    expect(text).toContain('Pertenece al Régimen Simple de Tributación.');
    expect(text).not.toContain('Base Gravable');
  });

  it('shows an error state when the report fails to load', async () => {
    const fixture = TestBed.createComponent(IcaReportSectionComponent);
    http
      .expectOne((r) => r.url === reportUrl)
      .flush({ message: 'x' }, { status: 500, statusText: 'Server Error' });
    await fixture.whenStable();

    expect(fixture.nativeElement.textContent).toContain('No se pudo cargar el reporte ICA');
  });
});
