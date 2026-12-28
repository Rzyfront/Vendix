import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ReportDataAdapterService } from './report-data-adapter.service';
import { getReportById } from '../config/report-registry';
import { NestedReportComponent } from '../components/nested-report/nested-report.component';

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
  // QUI-627 — «Ver reporte» de Adquisición: el endpoint responde
  // `{ summary, channels, acquisition_basis }`. La tabla sale de `channels` y
  // las tarjetas de `summary` del MISMO endpoint.
  const acquisitionPayload = () => ({
    success: true,
    data: {
      summary: {
        total_customers: 120,
        total_new_customers: 7,
        total_orders: 8,
        total_revenue: 400000,
        balances: { total_customers: 120 },
        flows: {
          new_customers: 7,
          previous_new_customers: 4,
          new_customers_growth: 75,
          acquired_customers: 4,
          linked_without_purchase: 4,
          orders: 8,
          revenue: 400000,
        },
        dominant_channel: 'ecommerce',
      },
      channels: [
        { channel: 'ecommerce', customers: 3, orders: 5, revenue: 300000, customers_percentage: 37.5, orders_percentage: 62.5, revenue_percentage: 75, percentage: 37.5 },
        { channel: 'pos', customers: 1, orders: 3, revenue: 100000, customers_percentage: 12.5, orders_percentage: 37.5, revenue_percentage: 25, percentage: 12.5 },
        { channel: 'no_purchase', customers: 4, orders: 0, revenue: 0, customers_percentage: 50, orders_percentage: 0, revenue_percentage: 0, percentage: 50 },
      ],
      acquisition_basis: {
        method: 'first_completed_sale',
        approximation: true,
        note: 'Canal de la primera compra (aproximación): no hay campo de origen del cliente',
      },
    },
  });

  it('QUI-627: customer-acquisition pinta una fila por canal y las stats del summary del mismo endpoint', () => {
    const report = getReportById('customer-acquisition')!;
    const result = adapter.adapt(acquisitionPayload(), report);

    expect(result.data.map((r) => r['channel'])).toEqual([
      'ecommerce',
      'pos',
      'no_purchase',
    ]);
    for (const col of report.columns) {
      expect(result.data[0][col.key]).withContext(col.key).toBeDefined();
    }
    expect(result.summaryData?.['total_new_customers']).toBe(7);
    expect(result.summaryData?.['total_customers']).toBe(120);
    expect(result.summaryData?.['total_orders']).toBe(8);
    expect(result.summaryData?.['total_revenue']).toBe(400000);
    for (const stat of report.stats ?? []) {
      expect(result.summaryData?.[stat.key]).withContext(stat.key).toBeDefined();
    }
  });

  it('QUI-627: customer-acquisition sin clientes rinde tabla vacía y stats en cero', () => {
    const report = getReportById('customer-acquisition')!;
    const payload = acquisitionPayload();
    payload.data.channels = [];
    payload.data.summary = {
      ...payload.data.summary,
      total_customers: 0,
      total_new_customers: 0,
      total_orders: 0,
      total_revenue: 0,
    };

    const result = adapter.adapt(payload, report);

    expect(result.data).toEqual([]);
    expect(result.summaryData?.['total_new_customers']).toBe(0);
    expect(result.summaryData?.['total_revenue']).toBe(0);
  });

  it('reviews-trend: rowsPath sigue tomando las filas de `series`', () => {
    const report = getReportById('reviews-trend')!;
    const series = [
      { period: '2026-07-01', product_count: 2, product_avg: 4.5, experience_count: 1, experience_avg: 5 },
      { period: '2026-07-02', product_count: 0, product_avg: null, experience_count: 0, experience_avg: null },
    ];
    const result = adapter.adapt(
      {
        success: true,
        data: {
          series,
          totals: { product: { count: 2 }, experience: { count: 1 } },
          rating_distribution: { product: [], experience: [] },
        },
      },
      report,
    );

    expect(result.data.map((r) => r['period'])).toEqual([
      '2026-07-01',
      '2026-07-02',
    ]);
    expect(result.data[0]['product_count']).toBe(2);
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

describe('Encabezados de los reportes por grupos (QUI-1418)', () => {
  beforeEach(() => {
    TestBed.configureTestingModule({
      imports: [NestedReportComponent],
      providers: [provideZonelessChangeDetection(), ReportDataAdapterService],
    });
  });

  const render = (reportId: string, data: unknown) => {
    const report = getReportById(reportId)!;
    const adapted = TestBed.inject(ReportDataAdapterService).adapt({ data }, report);
    const fixture = TestBed.createComponent(NestedReportComponent);
    fixture.componentRef.setInput('data', adapted.data);
    fixture.componentRef.setInput('columns', report.columns);
    const totals = Object.fromEntries(
      fixture.componentInstance.sections().map((section) => [section.name, section.total]),
    );
    return { adapted, totals };
  };

  it('Ingresos y Costos dicen lo mismo que las tarjetas y conservan sus filas', () => {
    const { adapted, totals } = render('profit-loss', {
      revenue: { gross_revenue: 170000, discounts: 0, shipping_revenue: 0, net_revenue: 170000 },
      costs: { cost_of_goods_sold: 90000, gross_profit: 80000, gross_margin: 47.06 },
      refunds: { total_refunds: 0 },
      operating_expenses: 5000,
      bottom_line: { net_profit: 75000, net_margin: 44.12 },
    });

    expect(totals).toEqual({
      Ingresos: 170000,
      Costos: 90000,
      'Gastos Operativos': 5000,
      'Resultado Final': 75000,
    });
    expect(adapted.summaryData).toEqual(
      jasmine.objectContaining({ gross_revenue: 170000, cogs: 90000, net_profit: 75000 }),
    );
    expect(adapted.data.map((row) => row.concept)).toEqual([
      'Ingresos Brutos',
      'Descuentos',
      'Envios',
      'Ingresos Netos',
      'Costo de Mercancía Vendida',
      'Utilidad Bruta',
      'Gastos Operativos',
      'Utilidad Neta',
    ]);
  });

  it('los reportes contables que usan la misma pieza no cambian', () => {
    const { totals } = render('income-statement', {
      revenue: { accounts: [{ account_code: '4135', account_name: 'Ventas', balance: 100 }], total: 100 },
      expenses: { accounts: [], total: 0 },
      net_income: 100,
    });

    expect(totals).toEqual({ Ingresos: 200, Gastos: 0, Resultado: 100 });
  });
});
