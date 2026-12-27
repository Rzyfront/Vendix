import { provideHttpClient } from '@angular/common/http';
import {
  HttpTestingController,
  provideHttpClientTesting,
} from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';

import {
  EMPTY_BULK_CUSTOMER_FILTERS,
  type BulkCustomerFilters,
} from './bulk-edit-customers.interface';
import {
  BULK_CUSTOMER_FILTER_DEFS,
  EMPTY_BULK_CUSTOMER_FILTER_CATALOGS,
  WITHOUT_VALUE,
  activeCustomerFilters,
  clearedCustomerFilters,
  customerFilterMatch,
  customerFilterValues,
  visibleCustomerFilterDefs,
  withCustomerFilterValues,
} from './bulk-customer-filters.util';
import { CustomersBulkEditService } from './customers-bulk-edit.service';

/** QUI-1411 — filtros combinables de la edición masiva de clientes. */
describe('Filtros de la edición masiva de clientes', () => {
  const catalogs = {
    ...EMPTY_BULK_CUSTOMER_FILTER_CATALOGS,
    tags: [
      { value: 1, label: 'VIP' },
      { value: 2, label: 'Mayorista' },
    ],
  };
  const def = (key: string) =>
    BULK_CUSTOMER_FILTER_DEFS.find((item) => item.key === key)!;
  const filters = (over: Partial<BulkCustomerFilters>): BulkCustomerFilters => ({
    ...EMPTY_BULK_CUSTOMER_FILTERS,
    ...over,
  });
  const labels = (value: BulkCustomerFilters) =>
    activeCustomerFilters(value, catalogs, (n) => `$${n}`).map((f) => f.label);

  it('elegir y volver a leer un filtro da lo mismo', () => {
    const next = withCustomerFilterValues(filters({}), def('price_tier_id'), [
      WITHOUT_VALUE,
      5,
    ]);
    expect(next.price_tier_id).toEqual([5]);
    expect(next.without_price_tier).toBe(true);
    expect(customerFilterValues(next, def('price_tier_id'))).toEqual([
      WITHOUT_VALUE,
      5,
    ]);
    expect(
      withCustomerFilterValues(filters({}), def('has_debt'), ['no']).has_debt,
    ).toBe(false);
  });

  it('alguno/todos solo se ofrece con dos valores o más', () => {
    expect(
      customerFilterMatch(filters({ tag_ids: [1] }), def('tag_ids')),
    ).toBeNull();
    expect(
      customerFilterMatch(filters({ tag_ids: [1, 2] }), def('tag_ids')),
    ).toBe('any');
    expect(
      customerFilterMatch(
        filters({ state: ['active', 'inactive'] }),
        def('state'),
      ),
    ).toBeNull();
  });

  it('todo lo activo se ve y se quita de a uno', () => {
    const value = filters({
      search: 'ana',
      tag_ids: [1, 2],
      tag_match: 'all',
      has_debt: true,
      spent_min: 100,
      created_from: '2026-11-25',
    });
    expect(labels(value)).toEqual([
      'Etiquetas (todos): VIP',
      'Etiquetas (todos): Mayorista',
      'Fecha de alta desde: 25/11/2026',
      'Debe',
      'Ha comprado desde $100',
    ]);
    const [vip] = activeCustomerFilters(value, catalogs, String);
    expect(vip.remaining.tag_ids).toEqual([2]);
    expect(clearedCustomerFilters(value)).toEqual(filters({ search: 'ana' }));
  });

  it('deuda y saldo a favor solo salen con permiso', () => {
    const keys = (over: object) =>
      visibleCustomerFilterDefs({ ...catalogs, ...over }).map(
        (d) => d.key as string,
      );
    expect(keys({})).not.toContain('has_debt');
    expect(keys({ canFilterDebt: true })).toContain('has_debt');
    expect(keys({ canFilterDebt: true })).not.toContain('has_credit');
  });

  describe('lo que viaja al servidor', () => {
    const paramsOf = (value: BulkCustomerFilters) => {
      TestBed.configureTestingModule({
        providers: [provideHttpClient(), provideHttpClientTesting()],
      });
      TestBed.inject(CustomersBulkEditService).getIds(value).subscribe();
      return TestBed.inject(HttpTestingController).expectOne((r) =>
        r.url.endsWith('/bulk-edit/ids'),
      ).request.params;
    };

    it('sin filtros no viaja nada', () => {
      expect(paramsOf(filters({})).keys()).toEqual([]);
    });

    it('ids en una lista, textos repetidos y el «no» también cuenta', () => {
      const params = paramsOf(
        filters({
          tag_ids: [1, 2],
          tag_match: 'all',
          city: ['Bogotá, D.C.', 'Cali'],
          has_purchases: false,
          spent_max: 0,
        }),
      );
      expect(params.keys().sort()).toEqual([
        'city',
        'has_purchases',
        'spent_max',
        'tag_ids',
        'tag_match',
      ]);
      expect(params.get('tag_ids')).toBe('1,2');
      expect(params.getAll('city')).toEqual(['Bogotá, D.C.', 'Cali']);
      expect(params.get('has_purchases')).toBe('false');
    });
  });
});
