import { convertToParamMap } from '@angular/router';
import {
  defaultPaymentsFilterState,
  queryParamsToState,
  stateToQuery,
  stateToQueryParams,
} from './payments-filters.util';
import { PaymentsReportService } from '../services/payments-report.service';
import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { collectorLabel } from '../../reports/pages/payments/payments-report-page.component';

describe('payments filters QUI-1284', () => {
  it('lleva vendedor y cobrador de estado a URL, de URL a estado y a la consulta', () => {
    const state = { ...defaultPaymentsFilterState(), seller_user_id: [4, 5], collected_by_user_id: [9] };
    const params = stateToQueryParams(state);
    expect(params['seller_user_id']).toBe('4,5');
    expect(params['collected_by_user_id']).toBe('9');
    const back = queryParamsToState(convertToParamMap(params));
    expect(back.seller_user_id).toEqual([4, 5]);
    expect(back.collected_by_user_id).toEqual([9]);
    const query = stateToQuery(back, 1, 25);
    expect(query.seller_user_id).toEqual([4, 5]);
    expect(query.collected_by_user_id).toEqual([9]);
  });

  it('envía los filtros de persona en lista, resumen y exportación', () => {
    TestBed.configureTestingModule({ providers: [provideHttpClient(), provideHttpClientTesting()] });
    const service = TestBed.inject(PaymentsReportService);
    const http = TestBed.inject(HttpTestingController);
    const query = { seller_user_id: [4], collected_by_user_id: [9, 10] };
    service.getPayments(query).subscribe();
    service.getSummary(query).subscribe();
    service.exportPayments(query).subscribe();
    for (const suffix of ['/store/analytics/payments', '/store/analytics/payments/summary', '/store/analytics/payments/export']) {
      const req = http.expectOne((r) => r.url.endsWith(suffix));
      expect(req.request.params.get('seller_user_id')).toBe('4');
      expect(req.request.params.get('collected_by_user_id')).toBe('9,10');
    }
    http.verify();
  });

  it('muestra quién cobró: persona, En línea, Sin registro o vacío', () => {
    expect(collectorLabel({ kind: 'user', user_id: 1, name: 'Ana Ruiz' })).toBe('Ana Ruiz');
    expect(collectorLabel({ kind: 'online', user_id: null, name: null })).toBe('En línea');
    expect(collectorLabel({ kind: 'unrecorded', user_id: null, name: null })).toBe('Sin registro');
    expect(collectorLabel(null)).toBe('');
  });
});
