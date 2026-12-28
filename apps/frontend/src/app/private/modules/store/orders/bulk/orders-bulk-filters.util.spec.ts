import { EMPTY_BULK_ORDER_OPTIONS } from './orders-bulk.interface';
import {
  activeFilterValues,
  bulkOrderFilterConfigs,
  bulkOrderFilterQuery,
  hasInvertedTotals,
  overfilledFilter,
  parseSavedFilters,
  withSavedFilter,
} from './orders-bulk-filters.util';

describe('filtros de la edición masiva de órdenes (QUI-1412)', () => {
  it('traduce el panel a la consulta del listado', () => {
    expect(
      bulkOrderFilterQuery({
        status: ['created'],
        invoice_status: ['none', 'rejected'],
        delivery_type: ['pickup'],
        payment_method_ids: ['4', '9'],
        table_zones: ['Terraza, piso 2'],
        product: '  café ',
        min_total: '0',
        max_total: '50000',
        credit_balance: 'true',
        has_customer: 'false',
        date_from: '2026-12-01',
      }),
    ).toEqual({
      status: ['created'],
      invoice_status: ['none', 'rejected'],
      delivery_type: ['pickup'],
      payment_method_ids: [4, 9],
      table_zones: ['Terraza, piso 2'],
      product: 'café',
      min_total: 0,
      max_total: 50000,
      credit_balance: true,
      has_customer: false,
      date_from: '2026-12-01',
    });
  });

  it('no envía nada por los filtros vacíos o ilegibles', () => {
    expect(
      bulkOrderFilterQuery({
        status: [],
        staff_ids: null,
        product: '   ',
        min_total: '',
        max_total: '-5',
        credit_balance: '',
      }),
    ).toEqual({});
  });

  it('reconoce un rango de valor al revés', () => {
    expect(hasInvertedTotals({ min_total: '900', max_total: '100' })).toBeTrue();
    expect(hasInvertedTotals({ min_total: '100', max_total: '100' })).toBeFalse();
    expect(hasInvertedTotals({ min_total: '900', max_total: '' })).toBeFalse();
  });

  it('acepta un filtro de factura guardado con un solo valor', () => {
    expect(bulkOrderFilterQuery({ invoice_status: 'none' })).toEqual({
      invoice_status: ['none'],
    });
  });

  it('solo muestra las listas que la tienda usa', () => {
    const keys = (options = EMPTY_BULK_ORDER_OPTIONS) =>
      bulkOrderFilterConfigs(options).map((config) => config.key);

    expect(keys()).not.toContain('table_ids');
    expect(keys()).toContain('invoice_status');
    expect(
      keys({ ...EMPTY_BULK_ORDER_OPTIONS, tables: [{ id: 1, name: 'M1' }] }),
    ).toContain('table_ids');
  });

  it('avisa qué filtro pasa del tope de opciones', () => {
    const configs = bulkOrderFilterConfigs({
      ...EMPTY_BULK_ORDER_OPTIONS,
      categories: [{ id: 1, name: 'Bebidas' }],
    });
    const ids = Array.from({ length: 51 }, (_, i) => String(i + 1));

    expect(overfilledFilter({ category_ids: ids }, configs)).toBe(
      'Categoría que contiene',
    );
    expect(
      overfilledFilter({ category_ids: ids.slice(0, 50) }, configs),
    ).toBeNull();
  });

  it('guarda sin claves vacías y reemplaza el que tenga el mismo nombre', () => {
    const first = withSavedFilter([], ' Por facturar ', {
      invoice_status: ['none'],
      status: [],
      product: '',
    });
    expect(first).toEqual([
      { name: 'Por facturar', values: { invoice_status: ['none'] } },
    ]);

    const second = withSavedFilter(first, 'por facturar', { product: 'café' });
    expect(second).toEqual([
      { name: 'por facturar', values: { product: 'café' } },
    ]);
    expect(activeFilterValues({ a: null, b: [], c: 'x' })).toEqual({ c: 'x' });
  });

  it('ignora lo guardado que no se puede leer', () => {
    expect(parseSavedFilters(null)).toEqual([]);
    expect(parseSavedFilters('{roto')).toEqual([]);
    expect(parseSavedFilters('[{"name":1},null]')).toEqual([]);
    expect(
      parseSavedFilters('[{"name":"A","values":{"product":"té"}}]'),
    ).toEqual([{ name: 'A', values: { product: 'té' } }]);
  });
});
