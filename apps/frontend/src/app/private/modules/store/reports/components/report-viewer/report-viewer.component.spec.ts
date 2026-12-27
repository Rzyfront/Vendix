import { CUSTOM_ELEMENTS_SCHEMA, provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';

import { ReportViewerComponent } from './report-viewer.component';
import { ReportDefinition } from '../../interfaces/report.interface';
import { getReportById } from '../../config/report-registry';
import { EmptyStateComponent } from '../../../../../../shared/components/empty-state/empty-state.component';

describe('ReportViewerComponent preview (QUI-543)', () => {
  beforeEach(() => {
    TestBed.configureTestingModule({
      imports: [ReportViewerComponent],
      providers: [provideZonelessChangeDetection(), provideRouter([])],
    });
  });

  afterEach(() => TestBed.resetTestingModule());

  const ROW = {
    opened_at: '2026-07-08T15:30:00Z',
    register_name: 'Caja 1',
    opened_by_name: 'Ana Ruiz',
    total_sales: 50000,
    total_expenses: 2000,
    expected_closing_amount: 48000,
    actual_closing_amount: 47000,
    difference: -1000,
    payment_methods: [
      { method: 'cash', label: 'Efectivo', count: 2, total: 20000 },
      { method: 'card', label: 'Tarjeta', count: 1, total: 30000 },
    ],
  };

  function render(reportId: string, summaryData: Record<string, unknown> | null) {
    const fixture = TestBed.createComponent(ReportViewerComponent);
    fixture.componentRef.setInput('report', getReportById(reportId)!);
    fixture.componentRef.setInput('data', [ROW]);
    fixture.componentRef.setInput('summaryData', summaryData);
    fixture.componentRef.setInput('totalItems', 1);
    fixture.detectChanges();
    return fixture;
  }

  it('la tabla en pantalla usa las columnas reducidas del arqueo', () => {
    const fixture = render('cash-sessions', null);
    const labels = fixture.componentInstance.tableColumns().map((c) => c.label);
    expect(labels).toEqual([
      'Apertura', 'Caja', 'Abrió', 'Ventas', 'Métodos', 'Cierre Esperado', 'Cierre Real', 'Diferencia',
    ]);
    expect(labels).not.toContain('Cerró');
    expect(labels).not.toContain('Estado');
  });

  it('el footer muestra los totales del rango, no los de la página', () => {
    const fixture = render('cash-sessions', {
      total_sales: 900000, total_expenses: 15000, expected_closing_amount: 700000,
      actual_closing_amount: 690000, difference: -10000, opening_amount: 100000,
    });
    const footer: HTMLElement = fixture.nativeElement.querySelector('[data-testid="report-preview-footer"]');
    expect(footer).not.toBeNull();
    const text = footer.textContent!.replace(/\s+/g, ' ');
    expect(text).toContain('Ventas: $900.000');
    expect(text).toContain('Cierre Esperado: $700.000');
    expect(text).toContain('Cierre Real: $690.000');
    expect(text).toContain('Diferencia: $-10.000');
  });

  it('un reporte sin previewColumns muestra todas sus columnas y no pinta footer', () => {
    const report = getReportById('expenses-summary')!;
    const fixture = render('expenses-summary', { total_amount: 1 });
    expect(fixture.componentInstance.tableColumns().length).toBe(report.columns.length);
    expect(fixture.nativeElement.querySelector('[data-testid="report-preview-footer"]')).toBeNull();
  });
});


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

describe('ReportViewerComponent — acciones, error de carga y enlaces (FQ3)', () => {
  let fixture: ComponentFixture<ReportViewerComponent>;
  let host: HTMLElement;

  const base: ReportDefinition = {
    ...payrollReport,
    id: 'payroll-summary-test',
    exportEndpoint: undefined,
    pdfEndpoint: undefined,
    dataFilters: undefined,
  };

  beforeEach(async () => {
    TestBed.overrideComponent(ReportViewerComponent, {
      set: { imports: [EmptyStateComponent], schemas: [CUSTOM_ELEMENTS_SCHEMA] },
    });
    await TestBed.configureTestingModule({
      imports: [ReportViewerComponent],
      providers: [provideZonelessChangeDetection()],
    }).compileComponents();

    fixture = TestBed.createComponent(ReportViewerComponent);
    host = fixture.nativeElement as HTMLElement;
  });

  afterEach(() => TestBed.resetTestingModule());

  it('sin acciones ni filtros no pinta el botón «Acciones»', async () => {
    fixture.componentRef.setInput('report', base);
    fixture.componentRef.setInput('data', [{ employee: 'Ana' }]);
    await fixture.whenStable();

    expect(fixture.componentInstance.exportActions()).toEqual([]);
    expect(host.querySelector('app-options-dropdown')).toBeNull();
  });

  it('con exportación declara XLSX y PDF y los emite por separado', async () => {
    fixture.componentRef.setInput('report', {
      ...base,
      exportEndpoint: 'store/reports/payroll/summary/export',
      pdfEndpoint: 'store/reports/payroll/summary/export-pdf',
    });
    fixture.componentRef.setInput('data', [{ employee: 'Ana' }]);
    await fixture.whenStable();

    const comp = fixture.componentInstance;
    // El Excel tiene su botón a la vista; el menú solo lleva el PDF.
    expect(comp.exportActions().map((a) => a.label)).toEqual(['Exportar PDF']);
    const excel = host.querySelector('vendix-export-button');
    expect(excel).not.toBeNull();
    expect(host.querySelector('app-options-dropdown')).not.toBeNull();

    const xlsx = jasmine.createSpy('xlsx');
    const pdf = jasmine.createSpy('pdf');
    comp.exportClick.subscribe(xlsx);
    comp.exportPdfClick.subscribe(pdf);
    comp.onActionsDropdownClick('export-pdf');
    expect(pdf).toHaveBeenCalledTimes(1);
    expect(xlsx).not.toHaveBeenCalled();
    excel!.dispatchEvent(new CustomEvent('export'));
    expect(xlsx).toHaveBeenCalledTimes(1);
  });

  it('una carga fallida pinta el banner con «Reintentar», nunca «Sin datos», y reintenta', async () => {
    fixture.componentRef.setInput('report', base);
    fixture.componentRef.setInput('data', null);
    fixture.componentRef.setInput('error', 'Error al cargar el reporte');
    await fixture.whenStable();

    const banner = host.querySelector('[data-testid="report-load-error"]');
    expect(banner).not.toBeNull();
    expect(banner!.textContent).toContain('Reintentar');
    expect(host.querySelector('app-responsive-data-view')).toBeNull();
    expect(host.textContent).not.toContain('Sin datos');
    expect(host.querySelectorAll('app-stats').length).toBe(0);

    const retry = jasmine.createSpy('retry');
    fixture.componentInstance.retryClick.subscribe(retry);
    const button = Array.from(host.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Reintentar'),
    )!;
    button.click();
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it('sin error muestra la tabla y no el banner', async () => {
    fixture.componentRef.setInput('report', base);
    fixture.componentRef.setInput('data', [{ employee: 'Ana' }]);
    fixture.componentRef.setInput('error', null);
    await fixture.whenStable();

    expect(host.querySelector('[data-testid="report-load-error"]')).toBeNull();
    expect(host.querySelector('app-responsive-data-view')).not.toBeNull();
  });

  it('«Ver nómina» navega a la corrida por query param y solo existe si la fila trae su id', async () => {
    fixture.componentRef.setInput('report', {
      ...base,
      rowAction: { label: 'Ver nómina', icon: 'eye', route: '/admin/payroll/runs', idKey: 'run_id', queryParam: 'run' },
    });
    fixture.componentRef.setInput('data', [{ run_id: 7 }]);
    await fixture.whenStable();

    const router = TestBed.inject(Router);
    const navigate = spyOn(router, 'navigate').and.resolveTo(true);
    const [action] = fixture.componentInstance.rowActions()!;
    expect(action.label).toBe('Ver nómina');
    expect(action.show!({ run_id: 7 })).toBeTrue();
    expect(action.show!({})).toBeFalse();
    action.action({ run_id: 7 });
    expect(navigate).toHaveBeenCalledWith(['/admin/payroll/runs'], { queryParams: { run: 7 } });
  });

  it('el registro de nómina expone los 3 reportes con XLSX y PDF, y «Resumen» con estado, frecuencia, pago y enlace', () => {
    for (const id of ['payroll-summary', 'payroll-by-employee', 'payroll-provisions']) {
      const def = getReportById(id)!;
      expect(def.exportEndpoint).toBe(`${def.dataEndpoint}/export`);
      expect(def.pdfEndpoint).toBe(`${def.dataEndpoint}/export-pdf`);
      expect(def.defaultRangeMonthsBack).toBe(1);
    }
    const keys = (id: string) => getReportById(id)!.columns.map((c) => c.key);
    expect(keys('payroll-summary')).toEqual(
      jasmine.arrayContaining(['status_label', 'frequency_label', 'payment_date']),
    );
    expect(keys('payroll-summary')).not.toContain('status');
    expect(getReportById('payroll-summary')!.rowAction!.label).toBe('Ver nómina');
    expect(keys('payroll-by-employee')).toEqual(jasmine.arrayContaining(['payroll_period', 'worked_days']));
    // Ningún id interno como columna visible.
    for (const id of ['payroll-summary', 'payroll-by-employee', 'payroll-provisions']) {
      expect(keys(id).some((k) => k === 'id' || k.endsWith('_id'))).toBeFalse();
    }
  });
});
