import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { ReportViewerComponent } from './report-viewer.component';
import { getReportById } from '../../config/report-registry';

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
