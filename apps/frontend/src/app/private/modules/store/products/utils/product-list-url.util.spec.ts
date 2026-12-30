import { DEFAULT_READING_PREFERENCES, panelReading } from '../../../../../shared/utils/panel-reading.util';
import { ProductState } from '../interfaces';
import {
  ProductListUrlState,
  readProductListParams,
  readProductListReturnParams,
  toProductListMergeParams,
  toProductListParams,
  toProductListReturnParams,
} from './product-list-url.util';

describe('product-list-url.util (QUI-1331)', () => {
  const full: ProductListUrlState = {
    search: 'pan & café + 100%',
    filters: {
      state: ProductState.INACTIVE,
      category_id: 7,
      brand_id: 4,
      product_type: 'service',
      is_lodging: false,
      usage_nature: 'supply',
    },
    page: 3,
    limit: 25,
  };

  it('sin parámetros abre la lista de siempre: Venta, página 1, y la URL queda limpia', () => {
    const state = readProductListParams({});
    expect(state).toEqual({
      search: '',
      filters: { usage_nature: 'sale' },
      page: 1,
      limit: 10,
    });
    expect(toProductListParams(state)).toEqual({});
  });

  it('QUI-1395: sin `limit` arranca con la cantidad de la persona; el enlace manda', () => {
    panelReading.set({ ...DEFAULT_READING_PREFERENCES, page_size: 50 });
    try {
      expect(readProductListParams({}).limit).toBe(50);
      expect(readProductListParams({ limit: '25' }).limit).toBe(25);
      // «Página 3» de un enlace de antes sigue mostrando lo mismo.
      expect(readProductListParams({ page: '3' }).limit).toBe(10);
      for (const [page, limit] of [[1, 50], [1, 10], [3, 50], [3, 10]]) {
        const state = { ...full, page, limit };
        expect(readProductListParams(toProductListParams(state))).toEqual(state);
        // Y al salir a editar un producto y volver.
        const back = readProductListReturnParams(toProductListReturnParams(state))!;
        expect(readProductListParams(back)).toEqual(state);
      }
    } finally {
      panelReading.set(DEFAULT_READING_PREFERENCES);
    }
  });

  it('e2-11: la importación viaja en la URL, vuelve de la ficha y se quita; un valor inventado se ignora', () => {
    const import_run = '0b9f3c1e-6f0a-4d5e-9a3b-2c1d4e5f6a7b';
    const state = { ...full, filters: { ...full.filters, import_run } };
    expect(toProductListParams(state)['import_run']).toBe(import_run);
    expect(readProductListParams(toProductListParams(state))).toEqual(state);
    expect(readProductListReturnParams(toProductListReturnParams(state))!['import_run']).toBe(import_run);
    expect(toProductListMergeParams(full)['import_run']).toBeNull();
    expect(readProductListParams({ import_run: '12' }).filters.import_run).toBeUndefined();
    // La forma de un uuid, pero ninguno que el servidor acepte: daría 400.
    expect(readProductListParams({ import_run: '0b9f3c1e-6f0a-0d5e-9a3b-2c1d4e5f6a7b' }).filters.import_run).toBeUndefined();
  });

  it('todos los filtros sobreviven la ida y vuelta por la URL', () => {
    expect(readProductListParams(toProductListParams(full))).toEqual(full);
  });

  it('la pestaña «Todos» no se confunde con «Venta»', () => {
    const params = toProductListParams({ ...full, filters: {} });
    expect(params['usage_nature']).toBe('all');
    expect(readProductListParams(params).filters).toEqual({});
  });

  it('ignora valores inválidos de una URL editada a mano', () => {
    expect(
      readProductListParams({
        state: 'archived',
        category_id: 'abc',
        brand_id: '-1',
        product_type: 'x',
        usage_nature: 'x',
        is_lodging: 'x',
        page: '0',
        limit: '5000',
      }),
    ).toEqual(readProductListParams({}));
  });

  it('al quitar un filtro lo borra de la URL', () => {
    const params = toProductListMergeParams(readProductListParams({ search: 'pan' }));
    expect(params['search']).toBe('pan');
    expect(params['category_id']).toBeNull();
    expect(params['page']).toBeNull();
  });

  it('la edición recibe los filtros sin chocar con sus propios parámetros y los devuelve al volver', () => {
    const toEdit = toProductListReturnParams(full);
    expect(Object.keys(toEdit)).toEqual(['fromPage', 'fromFilters']);
    expect(readProductListParams(readProductListReturnParams(toEdit)!)).toEqual(full);
  });

  it('sin filtros solo viaja la página, y sin venir del listado no hay a dónde restaurar', () => {
    expect(toProductListReturnParams(readProductListParams({ page: '2' }))).toEqual({
      fromPage: 2,
    });
    expect(readProductListReturnParams({ is_combo: 'true' })).toBeUndefined();
  });
});
