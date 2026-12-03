import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ReportDataAdapterService } from './report-data-adapter.service';
import { getReportById } from '../config/report-registry';

describe('ReportDataAdapterService summary adaptation', () => {
  let adapter: ReportDataAdapterService;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [provideZonelessChangeDetection(), ReportDataAdapterService],
    });
    adapter = TestBed.inject(ReportDataAdapterService);
  });

  afterEach(() => {
    TestBed.resetTestingModule();
  });

  const purchaseSummaryReport = () => getReportById('purchase-summary')!;

  const purchasesPayload = (overrides = {}) => ({
    data: {
      total_orders: 3,
      total_spent: 1750000,
      pending_orders: 0,
      completed_orders: 3,
      total_items_ordered: 10,
      total_items_received: 10,
      pending_units: 0,
      total_tax_amount: 332500,
      deductible_tax_amount: 332500,
      capitalized_tax_amount: 0,
      average_order_value: 583333.33,
      total_spent_growth: 12.5,
      total_orders_growth: null,
      average_order_value_growth: null,
      orders_by_status: { received: 3 },
      committed_states: ['approved', 'partial', 'received'],
      store_scope: 'location',
      ...overrides,
    },
  });

  it('QUI-696: el detalle por orden alimenta la tabla y las cards leen los escalares', () => {
    const orders = [
      {
        order_number: 'PO-20260919-172',
        supplier_name: 'Test',
        created_by_name: 'Ana Ríos',
        order_day: '2026-09-18',
        status: 'received',
        net_amount: 20000,
        iva_amount: 3800,
        total_with_iva: 23800,
      },
      {
        order_number: 'PO-20260906-146',
        supplier_name: 'Test',
        created_by_name: 'Ana Ríos',
        order_day: '2026-09-06',
        status: 'received',
        net_amount: 200000,
        iva_amount: 0,
        total_with_iva: 200000,
      },
    ];
    const result = adapter.adapt(
      purchasesPayload({ orders, orders_total: 2, orders_truncated: false }),
      purchaseSummaryReport(),
    );

    expect(result.isSummary).toBeTrue();
    expect(result.data).toEqual(orders);
    expect(result.summaryData).toEqual(
      jasmine.objectContaining({
        total_spent: 1750000,
        total_orders: 3,
        completed_orders: 3,
        average_order_value: 583333.33,
      }),
    );
  });

  it('QUI-696: período sin compras rinde tabla vacía y cards en cero', () => {
    const result = adapter.adapt(
      purchasesPayload({
        total_orders: 0,
        total_spent: 0,
        completed_orders: 0,
        average_order_value: 0,
        total_tax_amount: 0,
        deductible_tax_amount: 0,
        total_spent_growth: null,
        orders_by_status: {},
        orders: [],
        orders_total: 0,
        orders_truncated: false,
      }),
      purchaseSummaryReport(),
    );

    expect(result.data).toEqual([]);
    expect(result.summaryData).toEqual(
      jasmine.objectContaining({ total_spent: 0, total_orders: 0 }),
    );
  });

  it('QUI-696: sin orders ignora committed_states (strings) y pinta 1 fila resumen', () => {
    const result = adapter.adapt(purchasesPayload(), purchaseSummaryReport());

    expect(result.data.length).toBe(1);
    expect(result.data[0]).toEqual(
      jasmine.objectContaining({
        total_spent: 1750000,
        total_orders: 3,
        completed_orders: 3,
        average_order_value: 583333.33,
      }),
    );
  });

  it('trial-balance: el desglose de objetos (accounts) sigue alimentando la tabla', () => {
    const report = getReportById('trial-balance')!;
    const accounts = [
      { account_id: 1, account_code: '1105', total_debit: 100, total_credit: 0, balance: 100 },
      { account_id: 2, account_code: '2205', total_debit: 0, total_credit: 100, balance: -100 },
    ];
    const result = adapter.adapt(
      { data: { fiscal_period: '2026-09', accounts, totals: { total_debit: 100, total_credit: 100 } } },
      report,
    );

    expect(result.data).toEqual(accounts);
  });

  it('trial-balance sin movimientos: arreglo vacío rinde tabla vacía', () => {
    const report = getReportById('trial-balance')!;
    const result = adapter.adapt(
      { data: { fiscal_period: '2026-09', accounts: [], totals: { total_debit: 0, total_credit: 0 } } },
      report,
    );

    expect(result.data).toEqual([]);
  });

  it('tax-summary: el breakdown de objetos sigue alimentando la tabla', () => {
    const report = getReportById('tax-summary')!;
    const breakdown = [
      { tax_type: 'IVA', total_tax: 500 },
      { tax_type: 'INC', total_tax: 80 },
    ];
    const result = adapter.adapt(
      { data: { total_tax_collected: 580, net_tax: 580, breakdown } },
      report,
    );

    expect(result.data).toEqual(breakdown);
  });

  describe('QUI-543 arqueo de caja: preview reducido y footer', () => {
    const cashSessions = () => getReportById('cash-sessions')!;

    it('la tabla en pantalla usa previewColumns en su orden; el registry conserva todas las columnas', () => {
      const report = cashSessions();
      expect(adapter.previewColumns(report).map((c) => c.key)).toEqual([
        'opened_at',
        'register_name',
        'opened_by_name',
        'total_sales',
        'payment_methods',
        'expected_closing_amount',
        'actual_closing_amount',
        'difference',
      ]);
      // Export intacto: las 12 columnas del XLSX siguen en el registry.
      const allKeys = report.columns.map((c) => c.key);
      for (const key of ['closed_at', 'closed_by_name', 'opening_amount', 'total_expenses', 'status']) {
        expect(allKeys).toContain(key);
      }
      expect(report.exportEndpoint).toBe('store/analytics/financial/cash-sessions/export');
    });

    it('un reporte sin previewColumns muestra todas sus columnas', () => {
      const report = getReportById('expenses-summary')!;
      expect(report.previewColumns).toBeUndefined();
      expect(adapter.previewColumns(report)).toEqual(report.columns);
    });

    it('footer sum en saldo inicial, ventas, salidas, esperado, contado y diferencia', () => {
      const footers = Object.fromEntries(
        cashSessions().columns.filter((c) => c.footer).map((c) => [c.key, c.footer]),
      );
      expect(footers).toEqual({
        opening_amount: 'sum',
        total_sales: 'sum',
        total_expenses: 'sum',
        expected_closing_amount: 'sum',
        actual_closing_amount: 'sum',
        difference: 'sum',
      });
      const salidas = cashSessions().columns.find((c) => c.key === 'total_expenses')!;
      expect(salidas.header).toBe('Salidas de caja');
    });

    it('el footer del preview lee los totales del rango (meta.totals), no la suma de la página', () => {
      const report = cashSessions();
      const adapted = adapter.adapt(
        {
          success: true,
          data: [
            { opened_at: '2026-07-08T15:30:00Z', total_sales: 100, expected_closing_amount: 50, actual_closing_amount: 50, difference: 0, payment_methods: [] },
          ],
          meta: {
            total: 30, page: 1, limit: 10,
            totals: { opening_amount: 900, total_sales: 5000, total_expenses: 120, expected_closing_amount: 4000, actual_closing_amount: 3990, difference: -10 },
          },
        },
        report,
      );
      const footer = adapter.previewFooter(report, adapted.summaryData ?? null);
      expect(footer.map((f) => [f.key, f.value])).toEqual([
        ['total_sales', 5000],
        ['expected_closing_amount', 4000],
        ['actual_closing_amount', 3990],
        ['difference', -10],
      ]);
    });

    it('la columna Métodos resume el desglose por método de la sesión', () => {
      const col = cashSessions().columns.find((c) => c.key === 'payment_methods')!;
      expect(col.header).toBe('Métodos');
      expect(col.footer).toBeUndefined();
      expect(
        col.transform!([
          { method: 'cash', label: 'Efectivo', count: 2, total: 20000 },
          { method: 'card', label: 'Tarjeta', count: 1, total: 30000 },
        ]),
      ).toBe('Efectivo $20.000 · Tarjeta $30.000');
      expect(col.transform!([])).toBe('—');
    });
  });
});
