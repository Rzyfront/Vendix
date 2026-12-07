import { REPORT_DEFINITIONS } from './report-registry';
import {
  STOCK_WITHOUT_COST_LABEL,
  formatStockMoneyCell,
} from './report-formatters';

describe('formatStockMoneyCell (QUI-1086)', () => {
  it('formats a costed value as store money', () => {
    expect(formatStockMoneyCell(36, { has_cost: true })).toBe(
      '$' + (36).toLocaleString('es-CO'),
    );
    expect(formatStockMoneyCell(1234567, { has_cost: true })).toBe(
      '$' + (1234567).toLocaleString('es-CO'),
    );
  });

  it('warns instead of showing $0 for stock without a recorded cost', () => {
    expect(formatStockMoneyCell(0, { has_cost: false })).toBe(
      STOCK_WITHOUT_COST_LABEL,
    );
  });

  it('keeps the known value and marks it when only part of the stock has a cost', () => {
    expect(formatStockMoneyCell(80, { has_cost: false })).toBe(
      '$' + (80).toLocaleString('es-CO') + ' (costo parcial)',
    );
  });

  it('keeps the previous rendering for rows without the flag (older responses)', () => {
    expect(formatStockMoneyCell(0)).toBe('$0');
    expect(formatStockMoneyCell(null)).toBe('—');
  });

  it('is wired to the money columns of Info de Stock and Stock Bajo', () => {
    const column = (reportId: string, key: string) =>
      REPORT_DEFINITIONS.find((r) => r.id === reportId)?.columns.find(
        (c) => c.key === key,
      );
    expect(column('inventory-stock-info', 'cost_per_unit')?.transform).toBe(
      formatStockMoneyCell,
    );
    expect(column('inventory-stock-info', 'total_value')?.transform).toBe(
      formatStockMoneyCell,
    );
    expect(column('inventory-low-stock', 'stock_value_at_risk')?.transform).toBe(
      formatStockMoneyCell,
    );
  });
});
