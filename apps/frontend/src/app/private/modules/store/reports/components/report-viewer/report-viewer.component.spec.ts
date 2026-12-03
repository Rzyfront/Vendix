import { CUSTOM_ELEMENTS_SCHEMA, provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';

import { ReportViewerComponent } from './report-viewer.component';
import { ReportDefinition } from '../../interfaces/report.interface';
import { EmptyStateComponent } from '../../../../../../shared/components/empty-state/empty-state.component';

// Resumen de Nómina reducido: cuatro tarjetas de stats como en el QA.
const payrollReport: ReportDefinition = {
  id: 'payroll-summary',
  category: 'payroll',
  title: 'Resumen de Nómina',
  description: '',
  detailedDescription: '',
  icon: 'users',
  requiresDateRange: true,
  requiresFiscalPeriod: false,
  columns: [{ key: 'employee', header: 'Empleado', type: 'text' }],
  exportFilename: 'nomina',
  dataEndpoint: '/store/reports/payroll/summary',
  route: 'payroll-summary',
  stats: [
    { key: 'total_earnings', label: 'Total Devengado', type: 'currency', icon: 'dollar-sign' },
    { key: 'total_deductions', label: 'Deducciones', type: 'currency', icon: 'dollar-sign' },
    { key: 'total_employer_costs', label: 'Costos Patronales', type: 'currency', icon: 'dollar-sign' },
    { key: 'total_net', label: 'Total Neto', type: 'currency', icon: 'dollar-sign' },
  ],
};

describe('ReportViewerComponent — reporte sin permiso (QUI-699)', () => {
  let fixture: ComponentFixture<ReportViewerComponent>;
  let host: HTMLElement;

  beforeEach(async () => {
    // Hijos fuera de alcance como elementos desconocidos: el spec mide el orden
    // y la presencia de bloques del visor. El estado vacío sí se renderiza para
    // leer el texto que ve la persona.
    TestBed.overrideComponent(ReportViewerComponent, {
      set: { imports: [EmptyStateComponent], schemas: [CUSTOM_ELEMENTS_SCHEMA] },
    });
    await TestBed.configureTestingModule({
      imports: [ReportViewerComponent],
      providers: [provideZonelessChangeDetection()],
    }).compileComponents();

    fixture = TestBed.createComponent(ReportViewerComponent);
    host = fixture.nativeElement as HTMLElement;
    fixture.componentRef.setInput('report', payrollReport);
  });

  it('con 403 no pinta tarjetas y muestra «Acceso restringido» antes del cuerpo', async () => {
    fixture.componentRef.setInput('isForbidden', true);
    fixture.componentRef.setInput('data', null);
    await fixture.whenStable();

    expect(host.querySelectorAll('app-stats').length).toBe(0);
    expect(host.querySelector('.stats-container')).toBeNull();

    const notice = host.querySelector('[data-testid="report-forbidden"]');
    expect(notice).not.toBeNull();
    expect(notice!.textContent).toContain('Acceso restringido');
    expect(notice!.textContent).toContain('No tienes permisos para ver este reporte');

    // Primer bloque del visor: antes de la tarjeta de datos (filtros y cuerpo).
    const card = host.querySelector('app-card');
    if (card) {
      expect(notice!.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(card.contains(notice)).toBeFalse();
    }
  });

  it('sin 403 y con datos pinta las cuatro tarjetas y no el aviso', async () => {
    fixture.componentRef.setInput('isForbidden', false);
    fixture.componentRef.setInput('data', [{ employee: 'Ana' }]);
    fixture.componentRef.setInput('summaryData', {
      total_earnings: 1000,
      total_deductions: 100,
      total_employer_costs: 200,
      total_net: 900,
    });
    await fixture.whenStable();

    expect(host.querySelectorAll('app-stats').length).toBe(4);
    expect(host.querySelector('[data-testid="report-forbidden"]')).toBeNull();
    expect(host.querySelector('app-responsive-data-view')).not.toBeNull();
  });
});
