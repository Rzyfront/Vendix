import { TestBed, ComponentFixture } from '@angular/core/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { ActivatedRoute, convertToParamMap } from '@angular/router';
import { of, BehaviorSubject } from 'rxjs';

import { OrgIcaComponent, buildReportCsv } from './ica.component';
import { OrgIcaService, IcaReportResponse } from './services/org-ica.service';
import { ApiErrorService } from '../../../../../../core/services/api-error.service';

/** F7-R19 (T7.6): the organization ICA screen shows one row per municipality with the stores inside. */
describe('OrgIcaComponent — ICA por municipio (F7-R19)', () => {
  let fixture: ComponentFixture<OrgIcaComponent>;
  let service: jasmine.SpyObj<OrgIcaService>;

  const report: IcaReportResponse = {
    scope: 'ORGANIZATION',
    period: '2026',
    total_base: 1700,
    total_ica: 16.42,
    invoice_count: 4,
    ica_not_applicable: false,
    note: null,
    pending: [
      {
        code: 'establishment.municipality',
        store_name: 'Oriente',
        message: 'La tienda Oriente no tiene municipio fiscal; complétalo para calcular su ICA',
      },
    ],
    municipalities: [
      {
        municipality_code: '05001',
        municipality: 'Medellín',
        rate_per_mil: 9.66,
        base: 1500,
        ica_amount: 14.49,
        invoice_count: 3,
        stores: [
          { store_name: 'Norte', base: 1000, ica_amount: 9.66, rate_per_mil: 9.66, invoice_count: 2 },
          { store_name: 'Sur', base: 500, ica_amount: 4.83, rate_per_mil: 9.66, invoice_count: 1 },
        ],
      },
      {
        municipality_code: '11001',
        municipality: 'Bogotá',
        rate_per_mil: 9.66,
        base: 200,
        ica_amount: 1.93,
        invoice_count: 1,
        stores: [{ store_name: 'Centro', base: 200, ica_amount: 1.93, rate_per_mil: 9.66, invoice_count: 1 }],
      },
    ],
  };

  beforeEach(async () => {
    service = jasmine.createSpyObj<OrgIcaService>('OrgIcaService', ['getRates', 'resolveRate', 'calculateIca', 'getReport']);
    service.getRates.and.returnValue(of({ success: true, data: [], meta: { total: 0 } }) as never);
    service.resolveRate.and.returnValue(of({ success: true, data: { scope: 'ORGANIZATION', stores: [] } }) as never);
    service.getReport.and.returnValue(of({ success: true, data: report }) as never);
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: OrgIcaService, useValue: service },
        { provide: ApiErrorService, useValue: { humanize: (_e: unknown, f: string) => f } },
        { provide: ActivatedRoute, useValue: { queryParamMap: new BehaviorSubject(convertToParamMap({})) } },
      ],
    });
    fixture = TestBed.createComponent(OrgIcaComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  });

  const text = () => (fixture.nativeElement as HTMLElement).textContent ?? '';

  it('pinta una fila por municipio con las tiendas por nombre', () => {
    const rows = fixture.nativeElement.querySelectorAll('[data-testid="ica-report-row"]');
    expect(rows.length).toBe(2);
    const stores = Array.from(fixture.nativeElement.querySelectorAll('[data-testid="ica-report-store"]')).map(
      (el) => (el as HTMLElement).textContent?.trim().split(':')[0],
    );
    expect(stores).toEqual(['Norte', 'Sur', 'Centro']);
  });

  it('la tienda sin municipio se avisa con su nombre', () => {
    expect(text()).toContain('La tienda Oriente no tiene municipio fiscal; complétalo para calcular su ICA');
  });

  it('el filtro de municipio vuelve a pedir el reporte con municipality_code', () => {
    fixture.componentInstance.onMunicipalityChange('11001');
    expect(service.getReport.calls.mostRecent().args[1]).toEqual(
      jasmine.objectContaining({ municipality_code: '11001' }),
    );
  });

  it('el CSV exporta las filas visibles por tienda, sin ids', () => {
    const csv = buildReportCsv(report.municipalities!);
    const lines = csv.split('\n');
    expect(lines.length).toBe(4);
    expect(lines[1]).toContain('"Norte"');
    expect(csv).not.toContain('store_id');
  });
});
