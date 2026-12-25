import { getReportById } from './report-registry';
import { formatCollectorMethods } from './report-formatters';
import { aggregateStat } from '../components/report-viewer/aggregate-stat';

describe('report-registry QUI-1284', () => {
  it('Por vendedor agrega Devuelto y Neto y los filtros de persona', () => {
    const report = getReportById('sales-by-user')!;
    const keys = report.columns.map((c) => c.key);
    expect(keys.indexOf('refunded_total')).toBe(keys.indexOf('grand_total') + 1);
    expect(keys.indexOf('net_total')).toBe(keys.indexOf('grand_total') + 2);
    expect(report.columns.find((c) => c.key === 'net_total')?.footer).toBe('sum');
    expect(report.dataFilters?.map((f) => f.key)).toEqual(['seller_user_id', 'collected_by_user_id']);
    expect(report.dataFilters?.every((f) => f.optionsSource === 'staff')).toBeTrue();
  });

  it('Ticket y propina promedio se ponderan, no suman los promedios por persona', () => {
    const stat = (id: string, key: string) => getReportById(id)!.stats!.find((s) => s.key === key)!;
    expect(
      aggregateStat(
        [{ avg_order: 100, orders_count: 3 }, { avg_order: 500, orders_count: 1 }],
        stat('sales-by-user', 'avg_order'),
      ),
    ).toBeCloseTo(200);
    expect(
      aggregateStat(
        [{ avg_tip: 10, tipped_orders_count: 1 }, { avg_tip: 20, tipped_orders_count: 3 }],
        stat('sales-tips-by-waiter', 'avg_tip'),
      ),
    ).toBeCloseTo(17.5);
  });

  it('registra Cobros por usuario con los endpoints del catálogo', () => {
    const report = getReportById('payments-by-collector')!;
    expect(report.category).toBe('payments');
    expect(report.title).toBe('Cobros por usuario');
    expect(report.dataEndpoint).toBe('store/analytics/payments/by-collector');
    expect(report.exportEndpoint).toBe('store/analytics/payments/by-collector/export');
    expect(report.columns.map((c) => c.header)).toEqual(['Cobrado por', 'Pagos', 'Total cobrado', 'Métodos']);
  });

  it('registra Detalle de ventas y cobros paginado en servidor', () => {
    const report = getReportById('payments-sales-detail')!;
    expect(report.category).toBe('payments');
    expect(report.serverPagination).toBeTrue();
    expect(report.dataEndpoint).toBe('store/analytics/payments/detail');
    expect(report.exportEndpoint).toBe('store/analytics/payments/detail/export');
    expect(report.columns.map((c) => c.key)).toEqual([
      'order_number', 'effective_date', 'seller_name', 'collector_name', 'register_name', 'method_name', 'amount',
    ]);
  });

  it('formatea los métodos de cobro con collected_amount', () => {
    expect(formatCollectorMethods([{ display_name: 'Efectivo', count: 1, collected_amount: 20000 }]))
      .toContain('Efectivo $');
    expect(formatCollectorMethods([])).toBe('—');
  });
});
