import { getReportById } from './report-registry';
import { formatCollectorMethods } from './report-formatters';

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
